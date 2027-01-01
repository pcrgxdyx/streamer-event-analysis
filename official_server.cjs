'use strict'
/**
 * 直播洞察看板 · 正式按人授权复盘服务（心光接入候选版入口）
 *
 * 与原 cloud_preview.cjs（整包下发+浏览器 #片段 解密+review Cookie）的根本区别：
 * - 服务端绝不向未登录或未获授权员工下发整包、原始表、个人明细或照片 token；无任何公开静态文件目录。
 * - 所有登录方式（心光飞书 SSO、绑定申请审批、首位管理员认领码）都进入同一套统一权限判断。
 * - 每次页面/接口读取都实时按 (app_id, open_id) 重查员工状态、角色、数据范围与权限版本 permVersion。
 * - 默认关闭旧入口：/enter、review Cookie 整包读取、旧 /data 全量接口、/calendar /analytics 等直链均返回 403。
 *   （回滚旧预览时通过服务端环境变量 LEGACY_PREVIEW_ENABLED=1 及配置 legacy key 恢复，不在浏览器提供任何开关。）
 */
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { AuthzStore, ROLES, sha256 } = require('./authz_store.cjs')
const { BatchDataSource, scopeForEmployee, buildSiteDashboard, canReadPhoto } = require('./insights_core.cjs')
const { createFeishuSso } = require('./feishu_sso.cjs')
const { createWorkspaceHandler } = require('./insights_workspace.cjs')

const MAX_JSON = 65536
const isPlainObj = v => !!v && typeof v === 'object' && !Array.isArray(v)

function baseHeaders() {
  return {
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'self'; form-action 'self'",
  }
}
function jsonRes(res, status, obj, extra = {}) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { ...baseHeaders(), 'Content-Type': 'application/json; charset=utf-8', ...extra })
  res.end(JSON.stringify(obj))
}
function htmlRes(res, status, html, extra = {}) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { ...baseHeaders(), 'Content-Type': 'text/html; charset=utf-8', ...extra })
  res.end(html)
}
async function readJsonBody(req, maxBytes = MAX_JSON) {
  if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
    throw Object.assign(new Error('需要 application/json'), { status: 400 })
  }
  let size = 0
  const chunks = []
  for await (const c of req) {
    size += c.length
    if (size > maxBytes) throw Object.assign(new Error('请求体过大'), { status: 400 })
    chunks.push(c)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch {
    throw Object.assign(new Error('JSON 格式错误'), { status: 400 })
  }
}

function computeSessionRevision(store, batch, emp, resolvedStatus) {
  const s = store.s
  return crypto.createHash('sha256').update(JSON.stringify([
    s.permVersion, resolvedStatus, emp ? emp.id : '', emp ? emp.updatedAt : '', emp ? emp.role : '',
    emp ? emp.staffName : '', emp ? emp.scopeOps : [], emp ? emp.groupNames : [], emp ? emp.hostAllow : [],
    batch ? batch.batchId : '', emp ? (emp.bindings || []).length : 0,
  ])).digest('hex').slice(0, 48)
}

function createOfficialServer(opts = {}) {
  const env = process.env
  const dataDir = path.resolve(opts.dataDir || env.OFFICIAL_DATA_DIR || path.join(__dirname, 'data'))
  const storeFile = opts.storeFile || env.OFFICIAL_AUTHZ_FILE || path.join(dataDir, 'authz.json')
  const mediaCacheDir = opts.mediaCacheDir || path.join(dataDir, 'private-cache')

  // 独立服务端开关（默认全部关闭，浏览器无法修改）
  const ssoEnabled = opts.ssoEnabled !== undefined ? opts.ssoEnabled === true : env.YAOXU_SSO_ENABLED === '1'
  const workspaceEnabled = opts.workspaceEnabled !== undefined ? opts.workspaceEnabled === true : env.YAOXU_WORKSPACE_ENABLED === '1'
  const workspaceAnonEnabled = opts.workspaceAnonEnabled !== undefined ? opts.workspaceAnonEnabled === true : env.YAOXU_WORKSPACE_ANON_ENABLED === '1'
  const legacyPreviewEnabled = opts.legacyPreviewEnabled !== undefined ? opts.legacyPreviewEnabled === true : env.LEGACY_PREVIEW_ENABLED === '1'
  const legacyKeyFile = opts.legacyKeyFile || path.join(dataDir, 'legacy-preview-key.local')

  const store = opts.store || new AuthzStore({ file: storeFile })
  const dataSource = opts.dataSource || new BatchDataSource({
    snapshotFile: opts.snapshotFile || path.join(dataDir, 'snapshot.json'),
    currentPointerFile: opts.currentPointerFile !== undefined ? opts.currentPointerFile : path.join(dataDir, 'current.json'),
    statusFile: opts.statusFile !== undefined ? opts.statusFile : path.join(dataDir, 'sync-status.json'),
  })

  const sso = createFeishuSso({
    enabled: ssoEnabled,
    store,
    authorizeUrl: opts.authorizeUrl,
    redeemUrl: opts.ssoRedeemUrl,
    sharecode: opts.sharecode,
    fetchImpl: opts.fetchImpl,
    allowHttpForTest: opts.allowHttpForTest === true,
    secureCookie: opts.secureCookie,
    timeoutMs: opts.ssoTimeoutMs !== undefined ? opts.ssoTimeoutMs : opts.timeoutMs,
  })

  const workspaceHandler = createWorkspaceHandler({
    enabled: workspaceEnabled,
    anonEnabled: workspaceAnonEnabled,
    allowSiteQuery: false, // 首期默认不开放场地查询与个人检索
    store,
    dataSource,
    redeemUrl: opts.wsRedeemUrl,
    sharecode: opts.sharecode,
    fetchImpl: opts.fetchImpl,
    allowHttpForTest: opts.allowHttpForTest === true,
    timeoutMs: opts.wsTimeoutMs !== undefined ? opts.wsTimeoutMs : opts.timeoutMs,
    limits: opts.limits || null,
  })

  function readLegacyKey() {
    try { return fs.readFileSync(legacyKeyFile, 'utf8').trim() } catch { return '' }
  }

  function getAuth(req) {
    const cookies = sso.parseCookies(req)
    const token = cookies[sso.SESSION_COOKIE]
    const sess = token ? store.getSession(token) : null
    if (!sess) return { loggedIn: false, legacy: legacyPreviewEnabled && !!cookies.review }
    const resolved = store.resolveIdentity(sess.appId, sess.openId)
    return { loggedIn: true, sess, appId: sess.appId, openId: sess.openId, resolved, cookies }
  }

  function actorLabel(auth) {
    return 'admin:' + sha256(auth.appId + '|' + auth.openId).slice(0, 8)
  }

  // 同源 CSRF 防护：写操作要求自定义头 X-Requested-With: li-web 且 Origin（若带）与 Host 一致
  function checkCsrf(req) {
    if (req.headers['x-requested-with'] !== 'li-web') return false
    const origin = req.headers.origin
    if (origin) {
      try {
        const o = new URL(origin)
        if (o.host !== req.headers.host) return false
      } catch { return false }
    }
    return true
  }

  function seedRoster(scopeOptions = {}) {
    const { seedRosterIntoStore } = require('./insights_core.cjs')
    return seedRosterIntoStore(store, dataSource.batch, { includeStaffDrafts: scopeOptions.includeStaffDrafts !== false })
  }

  async function handleAdminApi(req, res, action, auth, body) {
    if (!auth.loggedIn || auth.resolved.status !== 'active' || !auth.resolved.emp || auth.resolved.emp.role !== 'admin') {
      jsonRes(res, 403, { error: 'not_allowed' }); return
    }
    if (!checkCsrf(req)) { jsonRes(res, 403, { error: 'csrf_rejected' }); return }
    const actor = actorLabel(auth)
    const batch = dataSource.batch
    try {
      if (action === 'overview') {
        jsonRes(res, 200, {
          summary: store.summaryByRole(),
          pendingRequests: store.listPendingRequests(),
          groups: store.s.groups,
          audit: store.s.audit.slice(-120).reverse(),
          switches: { ssoEnabled, workspaceEnabled, workspaceAnonEnabled, legacyPreviewEnabled },
          batch: { batchId: batch.batchId, maxDate: batch.maxDate, minDate: batch.minDate, syncedAt: batch.syncedAt, state: batch.maintenance.state },
        })
        return
      }
      if (action === 'options') {
        const { currentPersonalOpsInArchive } = require('./insights_core.cjs')
        const ops = currentPersonalOpsInArchive(batch)
        const staffSet = new Set()
        for (const r of batch.serviceRows) if (r.person && r.person !== '未登记') staffSet.add(r.person)
        jsonRes(res, 200, { operatorLabels: ops, staffNames: [...staffSet].sort((a, b) => a.localeCompare(b, 'zh')).slice(0, 500), groups: store.s.groups, maxDate: batch.maxDate })
        return
      }
      if (action === 'employees') {
        jsonRes(res, 200, { list: store.adminListEmployees(body), summary: store.summaryByRole() }); return
      }
      if (action === 'seed-roster') {
        jsonRes(res, 200, { ok: true, result: seedRoster(body) }); return
      }
      if (action === 'create-employee') {
        jsonRes(res, 200, { ok: true, employee: store.addEmployee(body, actor) }); return
      }
      if (action === 'update-employee') {
        const { id, ...patch } = body
        jsonRes(res, 200, { ok: true, employee: store.updateEmployee(id, patch, actor) }); return
      }
      if (action === 'set-status') {
        jsonRes(res, 200, { ok: true, employee: store.setEmployeeStatus(body.id, body.status, actor) }); return
      }
      if (action === 'bind') {
        jsonRes(res, 200, { ok: true, employee: store.bindIdentity(body.id, body.appId || store.s.meta.appId, body.openId, actor) }); return
      }
      if (action === 'unbind') {
        jsonRes(res, 200, { ok: true, employee: store.unbindIdentity(body.id, body.appId || store.s.meta.appId, body.openId, actor) }); return
      }
      if (action === 'approve-request') {
        const { reqId, ...spec } = body
        jsonRes(res, 200, { ok: true, employee: store.approveRequest(reqId, spec, actor) }); return
      }
      if (action === 'reject-request') {
        jsonRes(res, 200, store.rejectRequest(body.reqId, actor)); return
      }
      if (action === 'save-group') {
        jsonRes(res, 200, { ok: true, group: store.saveGroup(body.name, body.ops, body.note, actor) }); return
      }
      if (action === 'delete-group') {
        store.deleteGroup(body.name, actor); jsonRes(res, 200, { ok: true }); return
      }
      if (action === 'revoke-sessions') {
        jsonRes(res, 200, { ok: true, result: store.revokeEmployeeSessions(body.id, actor) }); return
      }
      if (action === 'preview-effective') {
        const emp = store.getEmployee(body.id)
        if (!emp) { jsonRes(res, 404, { error: 'not_found' }); return }
        if (emp.status !== 'active') { jsonRes(res, 200, { status: emp.status, message: '非生效状态（停用或草稿），不会下发任何受限数据' }); return }
        const scopeInfo = scopeForEmployee(emp, store, batch)
        const sample = buildSiteDashboard(scopeInfo, emp, batch, store, { date: body.date, days: body.days || 7, view: 'metricsOnly' })
        jsonRes(res, 200, {
          status: 'active',
          role: emp.role, scopeLabel: scopeInfo.scopeLabel, visibleHostCount: scopeInfo.visibleUids.size,
          features: { canListHosts: scopeInfo.canListHosts, canViewServiceRecords: scopeInfo.canViewServiceRecords, canViewRevenue: scopeInfo.canViewRevenue, canWorkspace: scopeInfo.canWorkspace },
          effectiveMetrics: sample.core.metrics,
          effectiveViews: sample.core.reports.map(r => ({ title: r.title, value: r.value, unit: r.unit, note: r.note })),
        })
        return
      }
      jsonRes(res, 404, { error: 'not_found' })
    } catch (e) {
      const st = e && e.status ? e.status : 500
      jsonRes(res, st, { error: st === 409 ? 'conflict' : 'bad_request', message: String((e && e.message) || '操作失败').slice(0, 120), code: (e && e.code) || '' })
    }
  }

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'))
    const k = url.pathname

    try {
      if (typeof dataSource.maybeReload === 'function') dataSource.maybeReload()
      if (k === '/health') { res.writeHead(200, { 'Cache-Control': 'no-store' }); res.end('ok'); return }

      // 心光工作台 V2 接口（独立开关，服务端到服务端票据鉴权，不依赖 Cookie）
      if (k === '/api/yaoxu/workspace') {
        if (req.method !== 'POST') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
        await workspaceHandler(req, res)
        return
      }

      // 飞书 SSO 登录路由
      if (k === '/auth/yaoxu/start') {
        if (req.method !== 'GET') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
        sso.handleStart(req, res, url); return
      }
      if (k === '/auth/yaoxu/callback') {
        if (req.method !== 'GET') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
        await sso.handleCallback(req, res, url); return
      }
      if (k === '/auth/logout') {
        if (req.method !== 'POST') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
        sso.handleLogout(req, res); return
      }

      // 旧预览入口隔离：默认全部关闭；旧 review Cookie 不作为员工授权依据
      if (k === '/enter') {
        if (!legacyPreviewEnabled) { jsonRes(res, 403, { error: 'legacy_entry_disabled' }); return }
        if (req.method !== 'POST') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
        const key = (await readJsonBody(req, 4096).catch(() => null))?.key || ''
        const expected = readLegacyKey()
        if (!expected || !/^[\w-]{43}$/.test(key) || sha256(key) !== sha256(expected)) { jsonRes(res, 403, { error: 'invalid_key' }); return }
        res.writeHead(200, { ...baseHeaders(), 'Content-Type': 'application/json', 'Set-Cookie': `review=${key}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600` })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (['/data', '/api/analysis', '/media-api', '/tuner-data'].includes(k)) {
        // 旧整包数据接口：正式模式下全部关闭；仅在管理员显式开启 legacyPreviewEnabled 且持有效旧 Cookie 时开放
        if (!legacyPreviewEnabled) { jsonRes(res, 403, { error: 'legacy_data_disabled' }); return }
        const cookies = sso.parseCookies(req)
        const lk = readLegacyKey()
        if (!lk || cookies.review !== lk) { jsonRes(res, 403, { error: 'not_allowed' }); return }
        jsonRes(res, 410, { error: 'use_official_dashboard', message: '回滚兼容模式请使用旧版 server.cjs 恢复整包预览。' })
        return
      }
      if (['/calendar', '/analytics', '/archive', '/services', '/tuner', '/permissions', '/overview'].includes(k)) {
        // 旧直链页面默认关闭，统一回到按权限裁剪的新工作台外壳 /
        res.writeHead(302, { Location: '/', 'Cache-Control': 'private, no-store' }); res.end(); return
      }

      // 页面外壳（不含任何业务数据）
      if (k === '/' || k === '/official.html') {
        if (req.method !== 'GET') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
        htmlRes(res, 200, fs.readFileSync(path.join(__dirname, 'official.html'), 'utf8'))
        return
      }
      if (k === '/admin') {
        if (req.method !== 'GET') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
        const a = getAuth(req)
        if (!a.loggedIn || a.resolved.status !== 'active' || a.resolved.emp.role !== 'admin') {
          htmlRes(res, 403, '<!doctype html><meta charset="utf-8"><title>无权限</title><body style="font:15px Microsoft YaHei;padding:60px;color:#56252e;background:#f5f1ec"><h3>仅本站授权管理员可访问权限管理页</h3><p><a href="/">返回工作台</a></p></body>')
          return
        }
        htmlRes(res, 200, fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8'))
        return
      }
      if (k === '/favicon.ico') { res.writeHead(204, { 'Cache-Control': 'private, no-store' }); res.end(); return }

      const auth = getAuth(req)

      if (k === '/api/me') {
        if (req.method !== 'GET') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
        if (!auth.loggedIn) { jsonRes(res, 401, { error: 'login_required' }); return }
        const batch = dataSource.batch
        const st = auth.resolved.status
        const base = { status: st, ssoEnabled, dataInfo: { minDate: batch.minDate, maxDate: batch.maxDate, syncedAt: batch.syncedAt, state: batch.maintenance.state, note: batch.maintenance.note } }
        if (st === 'active') {
          const emp = auth.resolved.emp
          const scopeInfo = scopeForEmployee(emp, store, batch)
          jsonRes(res, 200, {
            ...base,
            me: { role: emp.role, roleLabel: ROLES[emp.role], name: emp.name, staffName: emp.staffName },
            features: { canListHosts: scopeInfo.canListHosts, canViewServiceRecords: scopeInfo.canViewServiceRecords, canViewPhotos: scopeInfo.canViewPhotos, canViewRevenue: scopeInfo.canViewRevenue, canAdmin: scopeInfo.canAdmin, canWorkspace: scopeInfo.canWorkspace, groupAggregate: !!scopeInfo.groupAggregateInfo },
            permVersion: store.s.permVersion,
            revision: computeSessionRevision(store, batch, emp, st),
          })
        } else {
          const msgMap = {
            unbound: '你的飞书身份尚未绑定本站员工档案。可提交绑定申请由本站管理员审批，审批通过前无法查看任何复盘数据。',
            pending: '你的绑定申请已提交，正在等待本站管理员审核。审核通过前无法查看任何复盘数据。',
            disabled: '你的本站账号当前为未激活草稿或已停用状态，请联系本站管理员核验。',
            conflict: '你的飞书身份存在重复绑定或待确认冲突，系统已暂停下发所有业务数据，请联系本站管理员处理。',
          }
          jsonRes(res, 200, { ...base, message: msgMap[st] || '当前身份不可用' })
        }
        return
      }

      if (k === '/api/authz/status') {
        if (req.method !== 'GET' && req.method !== 'POST') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
        const batch = dataSource.batch
        if (!auth.loggedIn) { jsonRes(res, 401, { error: 'login_required' }); return }
        const emp = auth.resolved.emp || null
        jsonRes(res, 200, { status: auth.resolved.status, permVersion: store.s.permVersion, revision: computeSessionRevision(store, batch, emp, auth.resolved.status), batchId: batch.batchId })
        return
      }

      // 严禁直接访问任何数据/配置/源码文件
      if (req.method === 'GET') { jsonRes(res, 404, { error: 'not_found' }); return }

      // 以下均为 POST 业务接口：统一要求会话与实时权限重查

      // 所有 POST 业务写/查接口要求 CSRF 自定义头（管理页与普通工作台 fetch 均携带）
      if (req.method !== 'POST') { jsonRes(res, 405, { error: 'method_not_allowed' }); return }
      if (!checkCsrf(req)) { jsonRes(res, 403, { error: 'csrf_rejected' }); return }
      let body
      try { body = await readJsonBody(req, MAX_JSON) } catch (e) { jsonRes(res, e.status || 400, { error: 'invalid_request' }); return }
      if (!isPlainObj(body)) { jsonRes(res, 400, { error: 'invalid_request' }); return }

      if (k === '/api/me/bind-request') {
        if (!auth.loggedIn) { jsonRes(res, 401, { error: 'login_required' }); return }
        if (auth.resolved.status === 'disabled') { jsonRes(res, 403, { error: 'not_allowed', message: '停用或未激活档案不能提交申请，请联系管理员' }); return }
        if (auth.resolved.status === 'conflict') { jsonRes(res, 409, { error: 'identity_conflict' }); return }
        try {
          const r = store.submitBindingRequest(auth.appId, auth.openId, body)
          jsonRes(res, 200, { ok: true, requestId: r.id, status: r.status })
        } catch (e) { jsonRes(res, e.status || 400, { error: 'invalid_request', message: String(e.message || '').slice(0, 100) }) }
        return
      }

      if (k === '/api/me/claim-admin') {
        if (!auth.loggedIn) { jsonRes(res, 401, { error: 'login_required' }); return }
        if (auth.resolved.status === 'conflict') { jsonRes(res, 409, { error: 'identity_conflict' }); return }
        try {
          store.claimBootstrapAdmin(auth.appId, auth.openId, body.code)
        } catch {
          jsonRes(res, 403, { error: 'invalid_bootstrap_code', message: '认领码无效或已被使用' }); return
        }
        // 认领成功后轮换全新会话 Cookie，不沿用认领前的会话状态
        if (auth.sess) store.destroySession(sso.parseCookies(req)[sso.SESSION_COOKIE])
        const fresh = store.createSession(auth.appId, auth.openId)
        jsonRes(res, 200, { ok: true }, {
          'Set-Cookie': sso.cookieStr(sso.SESSION_COOKIE, fresh.token, { maxAge: fresh.maxAge, path: '/', secure: sso.secureCookie }),
        })
        return
      }

      if (k === '/api/me/dashboard') {
        if (!auth.loggedIn) { jsonRes(res, 401, { error: 'login_required' }); return }
        if (auth.resolved.status !== 'active' || !auth.resolved.emp) { jsonRes(res, 403, { error: 'not_allowed', status: auth.resolved.status }); return }
        // 防身份/角色扩权参数注入：请求体携带角色或身份声明一律拒绝
        for (const bad of ['role', 'open_id', 'app_id', 'employee_id', 'user_id']) {
          if (Object.prototype.hasOwnProperty.call(body, bad)) { jsonRes(res, 400, { error: 'forged_identity_param' }); return }
        }
        const batch = dataSource.batch
        const scopeInfo = scopeForEmployee(auth.resolved.emp, store, batch)
        if (scopeInfo.status !== 'active') { jsonRes(res, 403, { error: 'not_allowed' }); return }
        // 单人下钻：必须先验证该主播在当前员工可见集合内，越权直接 403（不返回空或他人数据）
        if (body.view === 'hostDetail') {
          const h = String(body.host || '')
          if (!h || !scopeInfo.visibleUids.has(h)) { jsonRes(res, 403, { error: 'not_allowed' }); return }
          const singleInfo = { ...scopeInfo, visibleUids: new Set([h]) }
          const dash = buildSiteDashboard(singleInfo, auth.resolved.emp, batch, store, { date: body.date, days: body.days || 7, view: 'metricsOnly' })
          jsonRes(res, 200, { ok: true, host: h, nickname: batch.people[h] ? batch.people[h].nickname : '', dashboard: dash, canViewRevenue: scopeInfo.canViewRevenue })
          return
        }
        // 旧会话 revision 检查：客户端若携带 knownRevision 且与当前不一致，返回 409 提示刷新，防止旧页面继续按旧权限操作
        if (body.knownRevision && body.knownRevision !== computeSessionRevision(store, batch, auth.resolved.emp, 'active')) {
          jsonRes(res, 409, { error: 'permission_changed', message: '你的权限或数据版本已变更，正在按最新权限刷新' })
          return
        }
        jsonRes(res, 200, buildSiteDashboard(scopeInfo, auth.resolved.emp, batch, store, body))
        return
      }

      if (k === '/api/me/photo') {
        if (!auth.loggedIn) { jsonRes(res, 401, { error: 'login_required' }); return }
        if (auth.resolved.status !== 'active') { jsonRes(res, 403, { error: 'not_allowed' }); return }
        const batch = dataSource.batch
        const scopeInfo = scopeForEmployee(auth.resolved.emp, store, batch)
        const chk = canReadPhoto(scopeInfo, auth.resolved.emp, batch, String(body.id || ''), Number(body.index))
        if (!chk.ok) { jsonRes(res, chk.status, { error: 'not_allowed' }); return }
        const fn = path.join(mediaCacheDir, `${chk.row.id}_${body.index}_${chk.row.files[body.index]}`)
        if (!fs.existsSync(fn)) { jsonRes(res, 404, { error: 'photo_not_cached' }); return }
        const buf = fs.readFileSync(fn)
        if (buf.length > 8 * 1024 * 1024) { jsonRes(res, 413, { error: 'photo_too_large' }); return }
        const mime = buf[0] === 0xFF && buf[1] === 0xD8 ? 'image/jpeg' : 'image/webp'
        jsonRes(res, 200, { url: `data:${mime};base64,${buf.toString('base64')}` })
        return
      }

      if (k.startsWith('/api/admin/')) {
        await handleAdminApi(req, res, k.slice('/api/admin/'.length), auth, body)
        return
      }

      jsonRes(res, 404, { error: 'not_found' })
    } catch (e) {
      if (!res.writableEnded && !res.destroyed) {
        jsonRes(res, e && e.status ? e.status : 500, { error: 'internal_error' })
      }
    }
  }

  const server = http.createServer((req, res) => { handler(req, res) })
  return { server, handler, store, dataSource, sso, workspaceHandler, seedRoster }
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000)
  const bindHost = process.env.LOCAL_TEST ? '127.0.0.1' : '0.0.0.0'
  const app = createOfficialServer()
  app.server.listen(port, bindHost, () => {
    // 启动日志不含任何密钥、sharecode、员工身份或票据
    process.stdout.write(`official insights server listening on ${bindHost}:${port}\n`)
  })
}

module.exports = { createOfficialServer, computeSessionRevision }
