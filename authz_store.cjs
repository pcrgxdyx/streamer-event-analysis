'use strict'
/**
 * 直播洞察看板 · 员工身份绑定、角色权限、会话与审计持久化存储（纯 Node，零外部依赖）
 * 设计原则（对应心光完整接入指令第 03/04/05 节）：
 * 1. 员工身份唯一键为 (app_id, open_id) 组合；绝不按姓名、昵称、手机号自动合并或自动绑定。
 * 2. 会话仅保存经心光核验的 (app_id, open_id) 与过期时间；每次业务请求实时重查员工状态与权限。
 * 3. 未绑定、待审核、草稿未核验、停用、重复绑定冲突、多身份待确认时，一律不下发受限业务数据。
 * 4. 首位管理员只通过一次性「认领码」绑定激活，绝不按「首个登录者」自动成为管理员。
 * 5. 所有写操作先校验再变更，原子写盘（临时文件 + rename），每次授权变更递增 permVersion 并记审计。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const APP_ID_DEFAULT = 'cli_aacb72cf9b799cb6'
const ISSUER_DEFAULT = 'https://yaoxu-workbench.app.workbuddy.host'
const ROLES = Object.freeze({
  admin: '管理员',
  viewer: '管理层只读',
  lead: '团队负责人',
  operator: '运营',
  staff: '导师/服务师傅',
  streamer: '主播',
})
const VALID_ROLES = new Set(Object.keys(ROLES))
const VALID_STATUS = new Set(['active', 'disabled', 'draft'])
const VALID_STAFF_KIND = new Set(['operator', 'artist', 'tuner', 'mentor', ''])
const SESSION_TTL_MS = 8 * 3600 * 1000
const LOGIN_TX_TTL_MS = 10 * 60 * 1000

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex')
const nowIso = () => new Date().toISOString()
const clone = o => JSON.parse(JSON.stringify(o))

function cleanStr(v, max = 100) {
  if (v == null) return ''
  if (typeof v !== 'string') throw Object.assign(new Error('字段类型错误'), { status: 400 })
  const s = v.trim()
  if (s.length > max) throw Object.assign(new Error('字段过长'), { status: 400 })
  return s
}
function cleanArr(v, maxLen = 500, itemMax = 60) {
  if (v == null) return []
  if (!Array.isArray(v) || v.length > maxLen) throw Object.assign(new Error('列表格式错误或超长'), { status: 400 })
  const out = []
  for (const x of v) {
    const s = cleanStr(x, itemMax)
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

function defaultPerms(role) {
  if (role === 'admin') return { revenue: true, notes: true, photos: true, export: false, historyHosts: false }
  return { revenue: false, notes: false, photos: false, export: false, historyHosts: false }
}

function normalizePerms(input, role) {
  const d = defaultPerms(role)
  if (!input || typeof input !== 'object') return d
  const out = {}
  for (const k of Object.keys(d)) out[k] = input[k] === true
  // 主播、管理层只读、运营等角色的导出权限首期一律关闭（指令：未批准不开放导出）
  out.export = false
  return out
}

function createEmptyState(appId = APP_ID_DEFAULT) {
  return {
    schemaVersion: 2,
    meta: { appId, createdAt: nowIso(), bootstrap: { codeHash: null, empId: null, usedAt: null } },
    permVersion: 1,
    employees: {},
    groups: {},
    requests: {},
    sessions: {},
    loginTx: {},
    consumed: {},
    audit: [],
    seq: 0,
  }
}

function writeAtomic(file, text) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex'))
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

class AuthzStore {
  constructor({ file, appId = APP_ID_DEFAULT, nowFn = () => Date.now(), autoSave = true }) {
    this.file = file
    this.appId = appId
    this.now = nowFn
    this.autoSave = autoSave
    if (file && fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (raw.schemaVersion !== 2 || !raw.employees || !raw.meta) throw new Error('权限库版本或结构不兼容，拒绝启动')
      this.s = raw
    } else {
      this.s = createEmptyState(appId)
      if (file) this.save()
    }
    this._sweep()
  }

  save() { if (this.file && this.autoSave) writeAtomic(this.file, JSON.stringify(this.s)) }

  _audit(actor, action, target, summary) {
    this.s.seq++
    this.s.audit.push({ seq: this.s.seq, at: nowIso(), actor: cleanStr(actor, 80) || 'system', action, target: cleanStr(target, 80), summary: cleanStr(summary, 200) })
    if (this.s.audit.length > 5000) this.s.audit = this.s.audit.slice(-4000)
  }

  _touch(reason) { this.s.permVersion++ ; this._sweep(); this.save() }

  _sweep() {
    const t = this.now()
    for (const [k, v] of Object.entries(this.s.sessions)) if (!v || v.exp <= t) delete this.s.sessions[k]
    for (const [k, v] of Object.entries(this.s.loginTx)) if (!v || v.exp <= t) delete this.s.loginTx[k]
    for (const [k, exp] of Object.entries(this.s.consumed)) if (typeof exp !== 'number' || exp <= t) delete this.s.consumed[k]
  }

  // ---------- 一次性凭据防重（授权码 code / 工作台票据 ticket） ----------
  // 同步「检查后占位」：Node 单线程内首次 await 前完成，并发请求只有一个返回 true
  consumeOnce(kind, rawValue, ttlMs = 10 * 60 * 1000) {
    if (!rawValue) return false
    this._sweep()
    const key = kind + ':' + sha256(rawValue)
    if (this.s.consumed[key]) return false
    this.s.consumed[key] = this.now() + ttlMs
    this.save() // 立即持久化，服务重启后仍防重放
    return true
  }
  releaseCredential(kind, rawValue) {
    delete this.s.consumed[kind + ':' + sha256(rawValue)]
    this.save()
  }

  // ---------- 登录事务（state 绑定浏览器 nonce，verifier 只留服务端） ----------
  putLoginTx(state, verifier, browserNonce, returnTo = '/') {
    this._sweep()
    const cleanTo = (typeof returnTo === 'string' && returnTo.startsWith('/') && !returnTo.startsWith('//') && !returnTo.includes('\\')) ? returnTo.slice(0, 200) : '/'
    this.s.loginTx[sha256(state)] = {
      verifier,
      nonceHash: sha256(browserNonce),
      returnTo: cleanTo,
      createdAt: nowIso(),
      exp: this.now() + LOGIN_TX_TTL_MS,
    }
    this.save()
  }
  // 原子消费登录事务：一次性，取出后立即删除并落盘
  takeLoginTx(state, browserNonce) {
    this._sweep()
    const key = sha256(state || '')
    const tx = this.s.loginTx[key]
    if (!tx) return { ok: false, status: 400 }
    delete this.s.loginTx[key]
    this.save()
    if (tx.exp <= this.now()) return { ok: false, status: 400 }
    if (!browserNonce || sha256(browserNonce) !== tx.nonceHash) return { ok: false, status: 403 }
    return { ok: true, tx }
  }

  // ---------- 会话（只存已核验的 appId+openId，权限每次实时查库） ----------
  createSession(appId, openId) {
    this._sweep()
    const token = crypto.randomBytes(32).toString('base64url') // 43 chars
    const th = sha256(token)
    this.s.sessions[th] = { appId, openId, createdAt: nowIso(), exp: this.now() + SESSION_TTL_MS }
    this.save()
    return { token, maxAge: SESSION_TTL_MS / 1000 }
  }
  getSession(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
    const s = this.s.sessions[sha256(token)]
    if (!s) return null
    if (s.exp <= this.now()) { delete this.s.sessions[sha256(token)]; this.save(); return null }
    return s
  }
  destroySession(token) {
    if (token) delete this.s.sessions[sha256(token)]
    this.save()
  }
  destroySessionsForIdentity(appId, openId) {
    let n = 0
    for (const [k, v] of Object.entries(this.s.sessions)) {
      if (v.appId === appId && v.openId === openId) { delete this.s.sessions[k]; n++ }
    }
    if (n) this.save()
    return n
  }

  // ---------- 员工与身份匹配（统一权限入口） ----------
  getEmployee(id) { return this.s.employees[id] || null }

  findEmployeesByBinding(appId, openId) {
    return Object.values(this.s.employees).filter(e =>
      Array.isArray(e.bindings) && e.bindings.some(b => b.appId === appId && b.openId === openId))
  }

  hasPendingRequest(appId, openId) {
    return Object.values(this.s.requests).some(r => r.appId === appId && r.openId === openId && r.status === 'pending')
  }

  // 核心身份解析：返回 { status, emp?, code? }；status ∈ active|unbound|pending|disabled|conflict
  resolveIdentity(appId, openId) {
    if (typeof appId !== 'string' || appId !== this.s.meta.appId || typeof openId !== 'string' || !openId || openId.length > 128) {
      return { status: 'conflict', code: 'invalid_app_or_identity' }
    }
    const list = this.findEmployeesByBinding(appId, openId)
    if (list.length > 1) return { status: 'conflict', code: 'duplicate_binding' }
    if (list.length === 0) {
      return this.hasPendingRequest(appId, openId) ? { status: 'pending' } : { status: 'unbound' }
    }
    const emp = list[0]
    if (emp.identityConflict === true) return { status: 'conflict', code: 'manual_identity_conflict', empId: emp.id }
    if (emp.status !== 'active') return { status: 'disabled', code: emp.status === 'draft' ? 'draft_unverified' : 'disabled', empId: emp.id }
    return { status: 'active', emp }
  }

  _assertUniqueBinding(appId, openId, targetEmpId) {
    if (!appId || !openId || typeof openId !== 'string') throw Object.assign(new Error('身份字段不完整'), { status: 400 })
    if (appId !== this.s.meta.appId) throw Object.assign(new Error('仅允许绑定心光应用下的已核验身份'), { status: 400 })
    for (const e of Object.values(this.s.employees)) {
      if (e.id !== targetEmpId && (e.bindings || []).some(b => b.appId === appId && b.openId === openId)) {
        throw Object.assign(new Error('该飞书身份已绑定到其他员工档案，存在重复绑定冲突'), { status: 409, code: 'duplicate_binding' })
      }
    }
  }

  _normalizeEmpInput(input, existing = null) {
    const role = input.role != null ? input.role : (existing ? existing.role : null)
    if (!VALID_ROLES.has(role)) throw Object.assign(new Error('未知角色'), { status: 400 })
    const status = input.status != null ? input.status : (existing ? existing.status : 'active')
    if (!VALID_STATUS.has(status)) throw Object.assign(new Error('非法状态'), { status: 400 })
    const staffKind = input.staffKind != null ? cleanStr(input.staffKind, 20) : (existing ? existing.staffKind : (role === 'operator' ? 'operator' : role === 'staff' ? 'mentor' : ''))
    if (!VALID_STAFF_KIND.has(staffKind)) throw Object.assign(new Error('非法服务类型'), { status: 400 })
    return {
      name: input.name != null ? cleanStr(input.name, 60) : (existing ? existing.name : ''),
      role,
      status,
      staffName: input.staffName != null ? cleanStr(input.staffName, 60) : (existing ? existing.staffName : ''),
      staffKind,
      hostCode: input.hostCode != null ? cleanStr(input.hostCode, 30).replace(/\D/g, '') : (existing ? existing.hostCode : ''),
      scopeOps: input.scopeOps != null ? cleanArr(input.scopeOps, 300) : (existing ? existing.scopeOps : []),
      scopeSites: input.scopeSites != null ? cleanArr(input.scopeSites, 100) : (existing ? existing.scopeSites : []),
      groupNames: input.groupNames != null ? cleanArr(input.groupNames, 100) : (existing ? existing.groupNames : []),
      scopeAll: input.scopeAll != null ? input.scopeAll === true : (existing ? !!existing.scopeAll : false),
      groupAggregate: input.groupAggregate != null ? input.groupAggregate === true : (existing ? !!existing.groupAggregate : false),
      hostAllow: input.hostAllow != null ? cleanArr(input.hostAllow, 2000, 20) : (existing ? existing.hostAllow : []),
      hostDeny: input.hostDeny != null ? cleanArr(input.hostDeny, 2000, 20) : (existing ? existing.hostDeny : []),
      perms: normalizePerms(input.perms != null ? input.perms : (existing ? existing.perms : null), role),
      identityConflict: input.identityConflict != null ? input.identityConflict === true : (existing ? !!existing.identityConflict : false),
    }
  }

  addEmployee(input, actor = 'admin') {
    const norm = this._normalizeEmpInput(input)
    const id = 'emp_' + crypto.randomBytes(8).toString('hex')
    const now = nowIso()
    const emp = { id, ...norm, bindings: [], createdAt: now, updatedAt: now }
    this.s.employees[id] = emp
    this._audit(actor, 'employee.create', id, `新建员工档案 role=${norm.role} name=${norm.name || norm.staffName}`)
    this._touch('create')
    return clone(emp)
  }

  updateEmployee(id, patch, actor = 'admin') {
    const emp = this.s.employees[id]
    if (!emp) throw Object.assign(new Error('员工档案不存在'), { status: 404 })
    const norm = this._normalizeEmpInput(patch, emp)
    Object.assign(emp, norm, { updatedAt: nowIso() })
    // 若停用/改草稿，立即销毁该员工全部已绑定身份的会话
    if (emp.status !== 'active') for (const b of emp.bindings) this.destroySessionsForIdentity(b.appId, b.openId)
    this._audit(actor, 'employee.update', id, `更新角色=${norm.role} 状态=${norm.status} 范围数=${norm.scopeOps.length + norm.groupNames.length}`)
    this._touch('update')
    return clone(emp)
  }

  setEmployeeStatus(id, status, actor = 'admin') {
    return this.updateEmployee(id, { status }, actor)
  }

  bindIdentity(id, appId, openId, actor = 'admin') {
    const emp = this.s.employees[id]
    if (!emp) throw Object.assign(new Error('员工档案不存在'), { status: 404 })
    this._assertUniqueBinding(appId, openId, id)
    emp.bindings = (emp.bindings || []).filter(b => !(b.appId === appId && b.openId === openId))
    emp.bindings.push({ appId, openId, boundAt: nowIso(), by: actor })
    if (emp.status === 'draft') emp.status = 'active' // 管理员显式绑定即视为核验通过
    emp.updatedAt = nowIso()
    this.destroySessionsForIdentity(appId, openId) // 绑定关系变化后要求重新登录/建立干净会话
    this._audit(actor, 'employee.bind', id, `绑定身份 app_id=${appId}（open_id 已省略）`)
    this._touch('bind')
    return clone(emp)
  }

  unbindIdentity(id, appId, openId, actor = 'admin') {
    const emp = this.s.employees[id]
    if (!emp) throw Object.assign(new Error('员工档案不存在'), { status: 404 })
    emp.bindings = (emp.bindings || []).filter(b => !(b.appId === appId && b.openId === openId))
    emp.updatedAt = nowIso()
    this.destroySessionsForIdentity(appId, openId) // 解绑立即踢下线
    this._audit(actor, 'employee.unbind', id, '解绑一个飞书身份（立即生效并注销会话）')
    this._touch('unbind')
    return clone(emp)
  }

  revokeEmployeeSessions(id, actor = 'admin') {
    const emp = this.s.employees[id]
    if (!emp) throw Object.assign(new Error('员工档案不存在'), { status: 404 })
    let n = 0
    for (const b of emp.bindings) n += this.destroySessionsForIdentity(b.appId, b.openId)
    this._audit(actor, 'employee.revoke_sessions', id, `强制下线 ${n} 个会话`)
    this._touch('revoke')
    return { revoked: n }
  }

  // ---------- 首次登录绑定申请（管理员审批前绝不可访问受限内容） ----------
  submitBindingRequest(appId, openId, input) {
    if (this.resolveIdentity(appId, openId).status === 'active') throw Object.assign(new Error('当前身份已完成绑定，无需重复申请'), { status: 400 })
    const req = {
      staffName: cleanStr(input.staffName, 60),
      requestedRole: input.requestedRole ? cleanStr(input.requestedRole, 20) : '',
      note: cleanStr(input.note, 200),
    }
    if (req.requestedRole && !VALID_ROLES.has(req.requestedRole)) throw Object.assign(new Error('申请角色不合法'), { status: 400 })
    const existing = Object.values(this.s.requests).find(r => r.appId === appId && r.openId === openId && r.status === 'pending')
    if (existing) { existing.staffName = req.staffName; existing.requestedRole = req.requestedRole; existing.note = req.note; this.save(); return clone(existing) }
    const id = 'req_' + crypto.randomBytes(8).toString('hex')
    this.s.requests[id] = { id, appId, openId, ...req, status: 'pending', createdAt: nowIso(), resolvedAt: null, resolvedBy: null }
    this._audit('self:' + openId.slice(0, 6) + '***', 'request.submit', id, `提交绑定申请 role=${req.requestedRole || '未填'}`)
    this.save()
    return clone(this.s.requests[id])
  }

  listPendingRequests() {
    return Object.values(this.s.requests).filter(r => r.status === 'pending').map(r => ({
      id: r.id, appId: r.appId, openId: r.openId, staffName: r.staffName, requestedRole: r.requestedRole, note: r.note, createdAt: r.createdAt,
    }))
  }

  approveRequest(reqId, spec, actor = 'admin') {
    const r = this.s.requests[reqId]
    if (!r || r.status !== 'pending') throw Object.assign(new Error('申请不存在或已处理'), { status: 404 })
    this._assertUniqueBinding(r.appId, r.openId, spec.employeeId || '')
    let emp
    if (spec.employeeId) {
      emp = this.s.employees[spec.employeeId]
      if (!emp) throw Object.assign(new Error('目标员工档案不存在'), { status: 404 })
      if (spec.patch) {
        const norm = this._normalizeEmpInput(spec.patch, emp)
        Object.assign(emp, norm)
      }
      emp.bindings = (emp.bindings || []).concat([{ appId: r.appId, openId: r.openId, boundAt: nowIso(), by: actor }])
      emp.status = 'active'
      emp.updatedAt = nowIso()
    } else {
      const norm = this._normalizeEmpInput({ name: r.staffName || spec.name || '', role: spec.role || r.requestedRole || 'operator', staffName: (spec.staffName || r.staffName || ''), staffKind: spec.staffKind || ((spec.role || r.requestedRole) === 'operator' ? 'operator' : (spec.role === 'staff' ? 'mentor' : '')), status: 'active', scopeOps: spec.scopeOps || [], groupNames: spec.groupNames || [], hostCode: spec.hostCode || '' })
      const id = 'emp_' + crypto.randomBytes(8).toString('hex')
      emp = { id, ...norm, bindings: [{ appId: r.appId, openId: r.openId, boundAt: nowIso(), by: actor }], createdAt: nowIso(), updatedAt: nowIso() }
      this.s.employees[id] = emp
    }
    r.status = 'approved'; r.resolvedAt = nowIso(); r.resolvedBy = actor
    this._audit(actor, 'request.approve', reqId, `批准绑定申请 → 员工 ${emp.id} role=${emp.role}`)
    this._touch('approve')
    return clone(emp)
  }

  rejectRequest(reqId, actor = 'admin') {
    const r = this.s.requests[reqId]
    if (!r || r.status !== 'pending') throw Object.assign(new Error('申请不存在或已处理'), { status: 404 })
    r.status = 'rejected'; r.resolvedAt = nowIso(); r.resolvedBy = actor
    this._audit(actor, 'request.reject', reqId, '驳回绑定申请')
    this.save()
    return { ok: true }
  }

  // ---------- 运营小组配置（用于小组聚合与负责人范围） ----------
  saveGroup(name, ops, note, actor = 'admin') {
    name = cleanStr(name, 40)
    if (!name || name === '*') throw Object.assign(new Error('小组名称不合法'), { status: 400 })
    const cleanOps = cleanArr(ops, 200)
    this.s.groups[name] = { name, ops: cleanOps, note: cleanStr(note, 120), updatedAt: nowIso() }
    this._audit(actor, 'group.save', name, `保存小组（含 ${cleanOps.length} 个运营归属标签）`)
    this._touch('group')
    return clone(this.s.groups[name])
  }
  deleteGroup(name, actor = 'admin') {
    delete this.s.groups[name]
    this._audit(actor, 'group.delete', name, '删除小组')
    this._touch('groupdel')
  }

  // ---------- 首位管理员认领码（只存哈希，明文只生成一次交本机负责人） ----------
  ensureBootstrapAdmin() {
    const bs = this.s.meta.bootstrap
    if (bs.usedAt) return { empId: bs.empId, alreadyClaimed: true }
    let emp = bs.empId ? this.s.employees[bs.empId] : null
    if (!emp) {
      const id = 'emp_bootstrap_admin'
      emp = {
        id, name: '首位权限管理员（负责人指定）', role: 'admin', status: 'active', staffName: '', staffKind: '',
        hostCode: '', scopeOps: [], scopeSites: [], groupNames: [], scopeAll: true, groupAggregate: false,
        hostAllow: [], hostDeny: [], perms: defaultPerms('admin'), identityConflict: false,
        bindings: [], createdAt: nowIso(), updatedAt: nowIso(),
      }
      this.s.employees[id] = emp
      bs.empId = id
    }
    const code = 'LA-' + crypto.randomBytes(18).toString('base64url') // 一次性认领码
    bs.codeHash = sha256(code)
    this._audit('system', 'bootstrap.code_generated', emp.id, '生成一次性首位管理员认领码（未认领）')
    this.save()
    return { empId: emp.id, code, alreadyClaimed: false }
  }

  claimBootstrapAdmin(appId, openId, code) {
    const bs = this.s.meta.bootstrap
    if (bs.usedAt || !bs.codeHash || typeof code !== 'string' || !code.startsWith('LA-')) {
      throw Object.assign(new Error('认领码无效或已被使用'), { status: 403 })
    }
    const a = Buffer.from(sha256(code), 'utf8'), b = Buffer.from(bs.codeHash, 'utf8')
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw Object.assign(new Error('认领码不正确'), { status: 403 })
    if (this.findEmployeesByBinding(appId, openId).some(e => e.status === 'disabled')) {
      throw Object.assign(new Error('当前身份已被停用'), { status: 403 })
    }
    // 若该身份已绑定普通员工，先解绑旧关系避免双档案冲突
    for (const other of this.findEmployeesByBinding(appId, openId)) {
      other.bindings = other.bindings.filter(x => !(x.appId === appId && x.openId === openId))
    }
    const emp = this.s.employees[bs.empId]
    emp.bindings.push({ appId, openId, boundAt: nowIso(), by: 'bootstrap-claim' })
    emp.status = 'active'
    emp.updatedAt = nowIso()
    bs.usedAt = nowIso()
    bs.codeHash = null // 用后作废
    this.destroySessionsForIdentity(appId, openId)
    this._audit('bootstrap-claim', 'bootstrap.claimed', emp.id, '首位管理员凭一次性认领码完成身份绑定')
    this._touch('bootstrap')
    return clone(emp)
  }

  // ---------- 角色汇总核对（已绑定、未绑定、停用、冲突、草稿，按角色分组） ----------
  summaryByRole() {
    const byRole = {}
    for (const r of Object.keys(ROLES)) byRole[r] = { label: ROLES[r], active: 0, bound: 0, unbound: 0, disabled: 0, draft: 0, conflict: 0 }
    let conflictIdentities = 0
    for (const e of Object.values(this.s.employees)) {
      const b = byRole[e.role] || (byRole[e.role] = { label: e.role, active: 0, bound: 0, unbound: 0, disabled: 0, draft: 0, conflict: 0 })
      b.active++
      const nb = (e.bindings || []).length
      if (e.status === 'disabled') b.disabled++
      else if (e.status === 'draft') b.draft++
      else if (nb === 0) b.unbound++
      else b.bound++
      if (e.identityConflict) b.conflict++
    }
    // 统计被多个档案重复引用的 (appId,openId) 数量（直接改库或误操作产生的冲突）
    const seen = new Map()
    for (const e of Object.values(this.s.employees)) for (const bd of (e.bindings || [])) {
      const k = bd.appId + '|' + bd.openId
      seen.set(k, (seen.get(k) || 0) + 1)
    }
    for (const [k, n] of seen) if (n > 1) { conflictIdentities++; void k }
    return {
      permVersion: this.s.permVersion,
      totals: {
        employees: Object.keys(this.s.employees).length,
        activeWithBinding: Object.values(this.s.employees).filter(e => e.status === 'active' && (e.bindings || []).length > 0).length,
        unbound: Object.values(this.s.employees).filter(e => e.status === 'active' && (e.bindings || []).length === 0).length,
        disabled: Object.values(this.s.employees).filter(e => e.status === 'disabled').length,
        draft: Object.values(this.s.employees).filter(e => e.status === 'draft').length,
        conflictIdentities,
        pendingRequests: Object.values(this.s.requests).filter(r => r.status === 'pending').length,
        activeSessions: Object.keys(this.s.sessions).length,
      },
      byRole,
    }
  }

  // 管理页员工列表（管理员可见完整 open_id 以核对绑定；本输出绝不外发给心光或写日志）
  adminListEmployees(filter = {}) {
    const q = typeof filter.q === 'string' ? filter.q.trim() : ''
    const role = filter.role && VALID_ROLES.has(filter.role) ? filter.role : ''
    const status = filter.status && VALID_STATUS.has(filter.status) ? filter.status : ''
    return Object.values(this.s.employees)
      .filter(e => (!role || e.role === role) && (!status || e.status === status) && (!q || e.name.includes(q) || (e.staffName || '').includes(q) || e.id === q))
      .map(e => clone(e))
      .sort((a, b) => a.role.localeCompare(b.role) || (a.staffName || a.name).localeCompare(b.staffName || b.name, 'zh'))
      .slice(0, 3000)
  }
}

module.exports = { AuthzStore, ROLES, APP_ID_DEFAULT, SESSION_TTL_MS, sha256 }
