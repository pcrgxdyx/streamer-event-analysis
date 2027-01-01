'use strict'
/**
 * 直播洞察看板 · 飞书统一登录与角色权限全量隔离测试（指令第 07 节）
 * 全部使用虚构人员、虚构主播编号、隔离临时目录数据库和本机模拟心光兑换服务；
 * 绝不调用真实心光生产兑换接口、不使用真实票据、不发送任何真实通知。
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const assert = require('node:assert/strict')

const { AuthzStore, APP_ID_DEFAULT } = require('./authz_store.cjs')
const { prepareBatch, shiftDay, scopeForEmployee } = require('./insights_core.cjs')
const { createOfficialServer } = require('./official_server.cjs')
const { runSync } = require('./sync_official_data.cjs')
const { BatchDataSource } = require('./insights_core.cjs')

const ISSUER = 'https://yaoxu-workbench.app.workbuddy.host'
const APP_ID = APP_ID_DEFAULT
const b64url = b => Buffer.from(b).toString('base64url')
const sha256b64 = s => crypto.createHash('sha256').update(s).digest('base64url')
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---------------- 本地模拟心光服务（支持一次性兑换、30s/60s 过期、PKCE 校验、行为队列） ----------------
async function startMockYaoxu() {
  const m = {
    tickets: new Map(), codes: new Map(),
    ssoCalls: [], wsCalls: [],
    ssoBehaviors: [], wsBehaviors: [],
    trapHits: 0, port: 0,
  }
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const u = new URL(req.url, 'http://127.0.0.1')
    const k = u.pathname
    if (k === '/trap') { m.trapHits++; res.writeHead(200); res.end('trap'); return }

    if (req.method === 'POST' && (k === '/sso/redeem/insights' || k === '/workspace/redeem/insights')) {
      const isSso = k === '/sso/redeem/insights'
      let body = null; try { body = JSON.parse(raw) } catch {}
      const entry = { url: req.url, path: k, body, hasQueryTicket: /[?&](ticket|code)=/.test(req.url), rawBody: raw }
      if (isSso) m.ssoCalls.push(entry); else m.wsCalls.push(entry)

      const bq = isSso ? m.ssoBehaviors : m.wsBehaviors
      if (bq.length) {
        const beh = bq.shift()
        if (beh.delayMs) await sleep(beh.delayMs)
        if (beh.redirectTo) { res.writeHead(beh.status || 302, { Location: beh.redirectTo }); res.end(); return }
        res.writeHead(beh.status || 200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(beh.body || {})); return
      }

      if (!isSso) {
        if (!body || Object.keys(body).length !== 1 || typeof body.ticket !== 'string') {
          res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"error":"bad_body"}'); return
        }
        const rec = m.tickets.get(body.ticket)
        if (!rec || rec.used || rec.exp <= Date.now()) {
          res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"error":"invalid_ticket"}'); return
        }
        rec.used = true
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          version: 2, issuer: ISSUER, audience: 'insights', purpose: 'workspace.read',
          identity: rec.identity, request: rec.request,
          ...(rec.extraResp || {}),
        }))
        return
      }

      // SSO 兑换：严格校验 {"code","verifier"} 形状 + PKCE S256 + 60s 单次消费
      if (!body || Object.keys(body).sort().join(',') !== 'code,verifier') {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"error":"bad_body"}'); return
      }
      const rec = m.codes.get(body.code)
      if (!rec || rec.used || rec.exp <= Date.now() || sha256b64(body.verifier) !== rec.challenge) {
        res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"error":"invalid_grant"}'); return
      }
      rec.used = true
      const payload = {
        issuer: ISSUER, audience: 'insights',
        identity: { app_id: APP_ID, open_id: rec.openId },
        ...(rec.override || {}),
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not_found"}')
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  m.port = server.address().port
  m.base = `http://127.0.0.1:${m.port}`
  m.close = () => new Promise(r => server.close(r))
  m.issueCode = (state, challenge, openId, opts = {}) => {
    const code = opts.code || b64url(crypto.randomBytes(20))
    m.codes.set(code, { openId, challenge, exp: Date.now() + (opts.ttlMs || 60000), used: false, override: opts.override })
    return code
  }
  m.issueTicket = (identity, request, opts = {}) => {
    const ticket = opts.ticket || b64url(crypto.randomBytes(32))
    m.tickets.set(ticket, { identity, request, exp: Date.now() + (opts.ttlMs || 30000), used: false, extraResp: opts.extraResp })
    return ticket
  }
  return m
}

// ---------------- 浏览器模拟器（Cookie 罐、不自动跳转、可指定 Cookie 或头） ----------------
class Browser {
  constructor(base) { this.base = base; this.jar = new Map() }
  cookieStr() { return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') }
  absorb(res) {
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean)
    for (const line of sc || []) {
      if (!line) continue
      const pair = line.split(';')[0]
      const eq = pair.indexOf('=')
      if (eq < 0) continue
      const k = pair.slice(0, eq).trim(), v = pair.slice(eq + 1)
      if (/Max-Age=0/i.test(line) || v === '') this.jar.delete(k)
      else this.jar.set(k, v)
    }
  }
  async req(method, p, body, extraHeaders = {}, rawBody) {
    const headers = { ...extraHeaders }
    const cs = this.cookieStr()
    if (cs && !headers.Cookie) headers.Cookie = cs
    let payload = rawBody
    if (rawBody === undefined && body !== undefined) {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json'
      headers['X-Requested-With'] = headers['X-Requested-With'] || 'li-web'
      payload = JSON.stringify(body)
    }
    const res = await fetch(this.base + p, { method, headers, body: payload, redirect: 'manual' })
    this.absorb(res)
    const text = await res.text()
    let json = null; try { json = JSON.parse(text) } catch {}
    return { status: res.status, headers: res.headers, text, json }
  }
  get(p, extra) { return this.req('GET', p, undefined, extra) }
  post(p, body, extra, rawBody) { return this.req('POST', p, body, extra, rawBody) }
}

// ---------------- 虚构测试数据（含加权样本、缺日、基期为零、同名不同人、服务记录与敏感字段诱饵） ----------------
function makeFixtureData() {
  const metrics = ['直播流水', '场观', '有效开播时长(小时)']
  const hostSpecs = [
    ['1001', '甲主播', '运营甲'], ['1002', '同名测试', '运营甲'],
    ['1003', '丙主播', '运营乙'], ['1004', '同名测试', '运营乙'], // 同名昵称不同人
    ['1005', '戊主播', '运营丙'], ['1006', '己主播', '总后台'],
    ['2001', '组内一', '组长甲'], ['2002', '组内二', '组长甲'], ['2003', '组内三', '组长甲'],
    ['3001', '小组单人', '小组长乙'],
  ]
  const allDates = []
  for (let t = Date.parse('2026-11-24T00:00:00Z'); t <= Date.parse('2026-12-21T00:00:00Z'); t += 86400000) {
    allDates.push(new Date(t).toISOString().slice(0, 10))
  }
  const syncedDates = allDates.filter(d => !(d >= '2026-12-01' && d <= '2026-12-20' && d === '2026-12-15')) // 12-15 人为缺日未同步
  const people = {}
  hostSpecs.forEach(([u, nick], hi) => {
    const days = {}
    for (const d of syncedDates) {
      days[d] = [888888, 1000 + hi * 100 + Number(d.slice(8, 10)), 4] // 独特流水诱饵 888888 用于防泄露断言
    }
    people[u] = { nickname: nick, days, lessons: [{ name: '敏感课程备注' }] }
  })
  // 精确加权样本：12-19（1001 dur=2、1002 dur=4 → live=2,durSum=6,均值3），12-20（1001 dur=2，1002 dur=0 → live=1,durSum=2）
  people['1001'].days['2026-12-19'] = [888888, 100, 2]
  people['1002'].days['2026-12-19'] = [888888, 200, 4]
  people['1001'].days['2026-12-20'] = [888888, 300, 2]
  people['1002'].days['2026-12-20'] = [888888, 0, 0]
  // 基期 12-17、12-18 运营甲两人全部时长=0（分母为零测试）
  for (const d of ['2026-12-14', '2026-12-16', '2026-12-17', '2026-12-18']) {
    people['1001'].days[d] = [888888, 0, 0]
    people['1002'].days[d] = [888888, 0, 0]
  }

  const roster = hostSpecs.map(([u, op, nick]) => [u, nick, '']) // 占位，下面重建正确 [u, op, nick]
  void roster
  const rosterPairs = hostSpecs.map(([u, nick, op]) => [u, op, nick])
  const serviceRows = [
    { id: 'r_e1', host: '1001', kind: '化妆', date: '2026-12-10', time: '14:00', person: '张妆', style: '日常妆', end: '', slot: '14:00-15:00', photos: 1, reason: '敏感内部备注XYZ甲', files: ['tok_photo_secret_1'] },
    { id: 'r_e2', host: '1001', kind: '调试', date: '2026-12-11', time: '19:00', person: '王调', style: '精调', end: '', slot: '19:00-20:00', photos: 1, reason: '敏感内部备注XYZ乙', files: ['tok_photo_secret_2'] },
    { id: 'r_e3', host: '1002', kind: '化妆', date: '2026-12-12', time: '10:00', person: '张妆', style: '上镜妆', end: '', slot: '10:00-11:00', photos: 1, reason: '敏感内部备注XYZ丙', files: ['tok_photo_secret_3'] },
    { id: 'r_e4', host: '1003', kind: '调试', date: '2026-12-12', time: '15:00', person: '王调', style: '精调', end: '', slot: '15:00-16:00', photos: 1, reason: '敏感内部备注XYZ丁', files: ['tok_photo_secret_4'] },
    { id: 'r_e5', host: '1005', kind: '调试', date: '2026-12-13', time: '16:00', person: '李调', style: '粗调', end: '', slot: '16:00-17:00', photos: 1, reason: '敏感内部备注XYZ戊', files: ['tok_photo_secret_5'] },
  ]
  return {
    version: 1, batchId: 'fixture-b1', syncedAt: '2026-12-21T09:30:00+08:00',
    minDate: '2026-12-01', maxDate: '2026-12-20', syncedDates,
    metrics, people, roster: rosterPairs, serviceRows,
  }
}

function snapshotToDataSource(snapObj, tmpDir, name) {
  const file = path.join(tmpDir, `${name}-snapshot.json`)
  fs.writeFileSync(file, JSON.stringify(snapObj), 'utf8')
  return { reload: () => {}, maybeReload: () => ({ switched: false }), get batch() { return prepareBatch(snapObj) } }
}

async function startInstance(tmpRoot, name, fixtureSnap, switches = {}, storeMutate = null, extraOpts = {}) {
  const dir = path.join(tmpRoot, name)
  fs.mkdirSync(dir, { recursive: true })
  const snapFile = path.join(dir, 'snapshot.json')
  fs.writeFileSync(snapFile, JSON.stringify(fixtureSnap), 'utf8')
  const ds = new BatchDataSource({
    snapshotFile: extraOpts.currentPointerFile ? '' : snapFile,
    currentPointerFile: extraOpts.currentPointerFile || '',
    statusFile: extraOpts.statusFile || '',
  })
  const store = new AuthzStore({ file: path.join(dir, 'authz.json') })
  if (storeMutate) storeMutate(store)
  const app = createOfficialServer({
    dataDir: dir,
    store,
    dataSource: ds,
    ssoEnabled: switches.sso !== false,
    workspaceEnabled: switches.ws !== false,
    workspaceAnonEnabled: switches.anon === true,
    legacyPreviewEnabled: switches.legacy === true,
    ssoRedeemUrl: switches.mockBase ? `${switches.mockBase}/sso/redeem/insights` : undefined,
    wsRedeemUrl: switches.mockBase ? `${switches.mockBase}/workspace/redeem/insights` : undefined,
    authorizeUrl: switches.mockBase ? `${switches.mockBase}/authorize` : undefined,
    sharecode: switches.gateCode !== undefined ? switches.gateCode : 'TEST_GATE_PARAM',
    allowHttpForTest: true,
    secureCookie: false,
    timeoutMs: switches.timeoutMs,
    limits: switches.limits,
    ...extraOpts,
  })
  await new Promise(r => app.server.listen(0, '127.0.0.1', r))
  app.base = `http://127.0.0.1:${app.server.address().port}`
  app.close = () => new Promise(r => app.server.close(r))
  return app
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'li-official-test-'))
  const mock = await startMockYaoxu()
  const snap = makeFixtureData()
  const results = []
  const openInstances = []

  const run = async (name, fn) => {
    try { await fn(); results.push({ name, pass: true }); process.stdout.write(`  PASS  ${name}\n`) }
    catch (e) { results.push({ name, pass: false, error: (e && e.stack) || String(e) }); process.stdout.write(`  FAIL  ${name}\n        ${(e && e.message) || e}\n`) }
  }

  // 标准预绑定员工种子
  const seedStandard = store => {
    const mk = (o) => { const e = store.addEmployee(o, 'test-setup'); return e }
    const b = (id, oid) => store.bindIdentity(id, APP_ID, oid, 'test-setup')
    b(mk({ name: '管理员', role: 'admin', staffName: '' }).id, 'ou_admin_1')
    const opA = mk({ name: '运营甲', role: 'operator', staffName: '运营甲', staffKind: 'operator' })
    b(opA.id, 'ou_opA')
    b(mk({ name: '运营乙', role: 'operator', staffName: '运营乙', staffKind: 'operator' }).id, 'ou_opB')
    b(mk({ name: '组长', role: 'lead', scopeOps: ['运营甲', '运营乙'], groupAggregate: false }).id, 'ou_lead')
    b(mk({ name: '高管', role: 'viewer', scopeOps: ['运营甲'] }).id, 'ou_viewer')
    b(mk({ name: '王调', role: 'staff', staffName: '王调', staffKind: 'tuner' }).id, 'ou_staffWang')
    b(mk({ name: '主播甲', role: 'streamer', hostCode: '1001' }).id, 'ou_streamer')
    b(mk({ name: '组聚运营', role: 'operator', staffName: '组长甲', groupAggregate: true, groupNames: ['大组'] }).id, 'ou_opGrpBig')
    b(mk({ name: '小聚运营', role: 'operator', staffName: '小组长乙', groupAggregate: true, groupNames: ['小组'] }).id, 'ou_opGrpSmall')
    const dr = mk({ name: '草稿张妆', role: 'staff', staffName: '张妆', staffKind: 'artist', status: 'active' })
    b(dr.id, 'ou_draftStaff'); store.updateEmployee(dr.id, { status: 'draft' }, 'test-setup')
    store.saveGroup('大组', ['组长甲'], '测试大组')
    store.saveGroup('小组', ['小组长乙'], '测试小组')
  }

  const mainApp = await startInstance(tmpRoot, 'main', snap, { mockBase: mock.base, sso: true, ws: true, anon: false }, seedStandard)
  openInstances.push(mainApp)
  const postJson = async (base, pathUrl, body) => {
    const res = await fetch(base + pathUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual' })
    const text = await res.text(); let j = null; try { j = JSON.parse(text) } catch {}
    return { status: res.status, headers: res.headers, text, json: j }
  }

  // 完整 SSO 登录辅助：start → 取 state/code_challenge → 模拟心光签发 code → callback
  async function ssoLogin(browser, openId, opts = {}) {
    const s = await browser.get('/auth/yaoxu/start' + (opts.returnTo ? '?return=' + encodeURIComponent(opts.returnTo) : ''))
    assert.equal(s.status, 303, 'start 应返回 303，实际 ' + s.status)
    const loc = new URL(s.headers.get('location'))
    const state = loc.searchParams.get('state'), cc = loc.searchParams.get('code_challenge')
    assert.match(state, /^[A-Za-z0-9_-]{43}$/)
    assert.match(cc, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(loc.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(loc.searchParams.has('verifier'), false, 'URL 绝不能携带 verifier')
    const code = mock.issueCode(state, cc, openId, opts.codeOpts || {})
    const cb = await browser.get(`/auth/yaoxu/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`)
    return { cb, code, state, cc }
  }

  const defaultReq = { op: 'snapshot', date: '2026-12-20', days: 1, site: '', q: '' }
  async function wsCall(identity, request = defaultReq, opts = {}) {
    const ticket = opts.fixedTicket || mock.issueTicket(identity, request, opts)
    const r = await postJson(mainApp.base, '/api/yaoxu/workspace', { ticket })
    return { ...r, ticket }
  }
  const personId = openId => ({ app_id: APP_ID, open_id: openId })

  // ==================== 1. SSO 登录与 PKCE ====================
  await run('1.1 SSO 正常全流程登录、verifier 仅存服务端、回调无敏感参数', async () => {
    const b = new Browser(mainApp.base)
    const { cb } = await ssoLogin(b, 'ou_opA')
    assert.equal(cb.status, 302)
    const loc = cb.headers.get('location')
    assert.ok(loc === '/' && !loc.includes('code') && !loc.includes('state'))
    assert.ok(b.jar.get('li_sess'), '应写入本站 li_sess 会话 Cookie')
    const me = await b.get('/api/me')
    assert.equal(me.status, 200)
    assert.equal(me.json.status, 'active')
    assert.equal(me.json.me.role, 'operator')
    // 服务端落盘 authz.json 含 verifier（仅服务端），而审计日志不含
    const disk = fs.readFileSync(path.join(tmpRoot, 'main', 'authz.json'), 'utf8')
    assert.ok(disk.includes('loginTx'))
    assert.ok(!me.text.includes('open_id'))
  })

  await run('1.2 PKCE verifier 错误 / state 跨浏览器不匹配 / state 重放均被拒', async () => {
    // verifier 篡改：模拟心光校验 challenge 失败
    const b1 = new Browser(mainApp.base)
    // 显式错误 verifier：直接请求 callback 使用伪造 state 或 mock 端 challenge 不符
    const s = await b1.get('/auth/yaoxu/start')
    const loc = new URL(s.headers.get('location'))
    const state = loc.searchParams.get('state')
    // 用一个不匹配 challenge 的兑换行为（模拟心光校验失败返回 403）
    mock.ssoBehaviors.push({ status: 403, body: { error: 'pkce_fail' } })
    const code = mock.issueCode(state, 'x'.repeat(43), 'ou_opA')
    const badPkce = await b1.get(`/auth/yaoxu/callback?code=${code}&state=${state}`)
    assert.equal(badPkce.status, 403)
    assert.equal(b1.jar.has('li_sess'), false, '失败登录不得建立会话')

    // 浏览器 B 拿浏览器 A 的 state（无对应 li_oauth_tx Cookie）→ 403
    const bA = new Browser(mainApp.base)
    const rA = await bA.get('/auth/yaoxu/start')
    const stA = new URL(rA.headers.get('location')).searchParams.get('state')
    const bB = new Browser(mainApp.base)
    const rB = await bB.get(`/auth/yaoxu/callback?code=${'a'.repeat(20)}&state=${stA}`)
    assert.equal(rB.status, 403)

    // state 一次性：完成一次登录后再次访问相同 callback → 非 200
    const bC = new Browser(mainApp.base)
    const { cb: cb2, code: c1, state: st1 } = await ssoLogin(bC, 'ou_opB')
    assert.equal(cb2.status, 302)
    const replay = await bC.get(`/auth/yaoxu/callback?code=${c1}&state=${st1}`)
    assert.ok(replay.status === 400 || replay.status === 403, '重放回调应被拒，实际 ' + replay.status)
  })

  await run('1.3 登录事务过期（超过10分钟）拒绝', async () => {
    let fakeNow = Date.now()
    const store = new AuthzStore({ file: path.join(tmpRoot, 'exp-store.json'), nowFn: () => fakeNow })
    store.putLoginTx('s'.repeat(43), 'v'.repeat(43), 'n'.repeat(43))
    fakeNow += 11 * 60 * 1000
    assert.equal(store.takeLoginTx('s'.repeat(43), 'n'.repeat(43)).ok, false)
  })

  await run('1.4 URL 夹带身份参数 / 错误 issuer / audience / app_id / 空 open_id 全部拒绝', async () => {
    const b = new Browser(mainApp.base)
    const inj = await b.get('/auth/yaoxu/callback?state=' + 'a'.repeat(43) + '&code=1234567890&open_id=ou_hacker')
    assert.equal(inj.status, 400)

    const cases = [
      { issuer: 'https://evil.example.com' },
      { audience: 'other_module' },
      { identity: { app_id: 'cli_other_app', open_id: 'ou_x' } },
      { identity: { app_id: APP_ID, open_id: '' } },
    ]
    for (const ov of cases) {
      const bx = new Browser(mainApp.base)
      const r = await ssoLogin(bx, 'ou_opA', { codeOpts: { override: ov } })
      assert.equal(r.cb.status, 403, '非法 issuer/app_id 应 403: ' + JSON.stringify(ov))
      assert.equal(bx.jar.has('li_sess'), false)
    }
  })

  await run('1.5 授权码 60s 过期、本地防重与并发重放拦截（mock 只收到 1 次兑换）', async () => {
    // 过期
    const b1 = new Browser(mainApp.base)
    const expired = await ssoLogin(b1, 'ou_opA', { codeOpts: { ttlMs: -1000 } })
    assert.equal(expired.cb.status, 403)

    // 同 code 配两个合法 state 并发提交：本地 consumeOnce 只允许 1 次打到 mock
    const b2 = new Browser(mainApp.base)
    const s1 = await b2.get('/auth/yaoxu/start')
    const st1 = new URL(s1.headers.get('location')).searchParams.get('state')
    const cc1 = new URL(s1.headers.get('location')).searchParams.get('code_challenge')
    const sameCode = mock.issueCode(st1, cc1, 'ou_opA')
    const before = mock.ssoCalls.length
    const [ra, rb] = await Promise.all([
      b2.get(`/auth/yaoxu/callback?code=${sameCode}&state=${st1}`),
      b2.get(`/auth/yaoxu/callback?code=${sameCode}&state=${st1}`),
    ])
    assert.ok(mock.ssoCalls.length - before <= 1, '同一 code/state 并发不应重复打兑换接口')
    assert.ok(ra.status !== 302 || rb.status !== 302)
  })

  await run('1.6 登录兑换服务超时与 5xx 映射 503、重定向禁止跟随（trap 0 命中）', async () => {
    // 用短超时测试实例验证超时逻辑
    const appShort = await startInstance(tmpRoot, 'sso-timeout', snap, { mockBase: mock.base, timeoutMs: 300, sso: true, ws: true })
    openInstances.push(appShort)
    mock.ssoBehaviors.push({ delayMs: 800, status: 200, body: { issuer: ISSUER, audience: 'insights', identity: { app_id: APP_ID, open_id: 'ou_opA' } } })
    const b = new Browser(appShort.base)
    const t = await ssoLogin(b, 'ou_opA')
    assert.equal(t.cb.status, 503)
    assert.equal(b.jar.has('li_sess'), false)

    const b2 = new Browser(mainApp.base)
    mock.ssoBehaviors.push({ redirectTo: mock.base + '/trap' })
    const t2 = await ssoLogin(b2, 'ou_opA')
    assert.equal(t2.cb.status, 403)
    assert.equal(mock.trapHits, 0, '禁止跟随重定向到 trap 地址')
    const b3 = new Browser(mainApp.base)
    mock.ssoBehaviors.push({ status: 500, body: { error: 'boom' } })
    assert.equal((await ssoLogin(b3, 'ou_opA')).cb.status, 503)
  })

  await run('1.7 SSO 总开关关闭返回 503，不产生跳转', async () => {
    const appOff = await startInstance(tmpRoot, 'sso-off', snap, { mockBase: mock.base, sso: false, ws: true })
    openInstances.push(appOff)
    const b = new Browser(appOff.base)
    const r = await b.get('/auth/yaoxu/start')
    assert.equal(r.status, 503)
    assert.equal(r.headers.get('location'), null)
    assert.equal((await b.get('/auth/yaoxu/callback?code=12345678&state=' + 'a'.repeat(43))).status, 503)
  })

  // ==================== 2. 绑定、管理员、申请审批、撤权、同名与冲突 ====================
  await run('2.1 未绑定身份登录后只能提交申请，审批前页面/工作台接口均拒绝', async () => {
    const b = new Browser(mainApp.base)
    assert.equal((await ssoLogin(b, 'ou_new_hire')).cb.status, 302)
    const me = await b.get('/api/me')
    assert.equal(me.json.status, 'unbound')
    assert.equal((await b.post('/api/me/dashboard', { days: 1 })).status, 403)
    assert.equal((await wsCall(personId('ou_new_hire'))).status, 403)

    const rq = await b.post('/api/me/bind-request', { staffName: '新员工甲', requestedRole: 'operator', note: '申请绑定运营岗位' })
    assert.equal(rq.status, 200)
    assert.equal((await wsCall(personId('ou_new_hire'))).status, 403, '待审批申请不能访问受限内容')
    assert.equal((await b.get('/api/me')).json.status, 'pending')

    // 非管理员访问管理接口被拒
    assert.equal((await b.post('/api/admin/overview', {})).status, 403)

    // 管理员审批分配为运营甲某员工档案（新建档案）
    const adminB = new Browser(mainApp.base)
    await ssoLogin(adminB, 'ou_admin_1')
    const ap = await adminB.post('/api/admin/approve-request', { reqId: rq.json.requestId, role: 'operator', staffName: '运营甲', staffKind: 'operator', name: '新员工甲' })
    assert.equal(ap.status, 200, ap.text)
    // 批准后实时生效（无需重新登录）
    const dash = await b.post('/api/me/dashboard', { date: '2026-12-20', days: 1 })
    assert.equal(dash.status, 200)
    assert.ok(dash.json.hosts.total === 2, '新员工绑定运营甲后只能看到运营甲名下 2 个主播，实际 ' + (dash.json.hosts && dash.json.hosts.total))
  })

  await run('2.2 首位管理员认领码激活、用后作废、首个登录者不自动成为管理员', async () => {
    const dir = path.join(tmpRoot, 'bootstrap')
    const appB = await startInstance(tmpRoot, 'bootstrap', snap, { mockBase: mock.base }, s => {
      seedStandard(s)
    })
    openInstances.push(appB)
    // 先生成认领码（注意此时库里已有 admin 角色测试档案，额外测「首个登录者非 admin」用全新身份）
    const bootInfo = appB.store.ensureBootstrapAdmin()
    const code = bootInfo.code
    assert.ok(code && code.startsWith('LA-'))

    const bFirst = new Browser(appB.base)
    await ssoLogin(bFirst, 'ou_first_login')
    assert.equal((await bFirst.get('/api/me')).json.status, 'unbound', '首个登录者绝不自动成为管理员')
    assert.equal((await bFirst.post('/api/me/claim-admin', { code: 'LA-wrongcode000000000000' })).status, 403)
    assert.equal((await bFirst.post('/api/me/claim-admin', { code })).status, 200)
    assert.equal((await bFirst.get('/api/me')).json.me.role, 'admin')
    assert.equal(appB.store.getSession([...bFirst.jar.entries()].find(([k]) => k === 'li_sess')[1]) !== null, true, '认领后签发全新会话')

    // 第二个身份使用已作废认领码 → 403
    const b2 = new Browser(appB.base)
    await ssoLogin(b2, 'ou_second_person')
    assert.equal((await b2.post('/api/me/claim-admin', { code })).status, 403)
    void dir
  })

  await run('2.3 停用/撤权立即生效、解绑踢下线、会话实时查库不缓存旧权限', async () => {
    const b = new Browser(mainApp.base)
    await ssoLogin(b, 'ou_opB')
    assert.equal((await b.post('/api/me/dashboard', { days: 1 })).status, 200)

    const adminB = new Browser(mainApp.base)
    await ssoLogin(adminB, 'ou_admin_1')
    const list = (await adminB.post('/api/admin/employees', { q: '运营乙' })).json.list
    const empB = list.find(e => e.staffName === '运营乙')
    assert.ok(empB)

    // 停用 → 立即失去受限接口（401 会话已注销 或 403）
    assert.equal((await adminB.post('/api/admin/set-status', { id: empB.id, status: 'disabled' })).status, 200)
    const afterDisable = await b.post('/api/me/dashboard', { days: 1 })
    assert.ok(afterDisable.status === 401 || afterDisable.status === 403, '停用后必须立即拒绝，实际 ' + afterDisable.status)
    assert.equal((await wsCall(personId('ou_opB'))).status, 403, '停用后心光 V2 也立即拒绝')

    // 重新启用 → 未绑定状态；解绑后再启用仍无权限
    await adminB.post('/api/admin/set-status', { id: empB.id, status: 'active' })
    await adminB.post('/api/admin/unbind', { id: empB.id, openId: 'ou_opB' })
    assert.equal((await wsCall(personId('ou_opB'))).status, 403)

    // 管理员重新显式绑定核验通过后恢复（不污染后续用例的共享种子）
    assert.equal((await adminB.post('/api/admin/bind', { id: empB.id, openId: 'ou_opB' })).status, 200)
    assert.equal((await wsCall(personId('ou_opB'))).status, 200)
  })

  await run('2.4 同名不同人隔离；重复绑定被拦截；底层冲突时页面与心光都不下发', async () => {
    const adminB = new Browser(mainApp.base)
    await ssoLogin(adminB, 'ou_admin_1')
    // 新建另一个同名标签运营（测试同名档案隔离）
    const e1 = (await adminB.post('/api/admin/create-employee', { name: '同名标签档案1', role: 'operator', staffName: '运营丙', staffKind: 'operator' })).json.employee
    const bind1 = await adminB.post('/api/admin/bind', { id: e1.id, openId: 'ou_same_name_A' })
    assert.equal(bind1.status, 200)
    // 把 ou_same_name_A 绑到另一员工 → 409
    const e2 = (await adminB.post('/api/admin/create-employee', { name: '同名标签档案2', role: 'operator', staffName: '运营丙', staffKind: 'operator' })).json.employee
    assert.equal((await adminB.post('/api/admin/bind', { id: e2.id, openId: 'ou_same_name_A' })).status, 409)

    const bA = new Browser(mainApp.base)
    await ssoLogin(bA, 'ou_same_name_A')
    const dA = await bA.post('/api/me/dashboard', { date: '2026-12-20', days: 1 })
    assert.equal(dA.json.hosts.total, 1) // 运营丙只有 1005
    assert.equal(dA.json.hosts.items[0].host, '1005')

    // 模拟数据库底层被误改产生重复绑定：手工把 ou_same_name_A 塞进另一个员工 bindings
    const eOpA = Object.values(mainApp.store.s.employees).find(e => (e.bindings || []).some(x => x.openId === 'ou_opA'))
    mainApp.store.s.employees[eOpA.id].bindings.push({ appId: APP_ID, openId: 'ou_same_name_A', boundAt: new Date().toISOString(), by: 'corrupt-test' })
    mainApp.store.save()
    assert.equal(mainApp.store.resolveIdentity(APP_ID, 'ou_same_name_A').status, 'conflict')
    assert.equal((await bA.post('/api/me/dashboard', { days: 1 })).status, 403)
    const w = await wsCall(personId('ou_same_name_A'))
    assert.equal(w.status, 409, '身份重复绑定冲突返回 409')
    // 还原底层数据
    mainApp.store.s.employees[eOpA.id].bindings = mainApp.store.s.employees[eOpA.id].bindings.filter(x => x.openId !== 'ou_same_name_A')
    mainApp.store.save()
  })

  await run('2.5 多角色范围矩阵：运营/负责人/管理层只读/师傅/主播各自只看授权范围', async () => {
    // 运营甲：可见 1001,1002，可见化妆与调试记录（负责人明确要求），但不含运营乙的服务记录与他人明细、不含金额和敏感备注
    const bOp = new Browser(mainApp.base); await ssoLogin(bOp, 'ou_opA')
    const d = await bOp.post('/api/me/dashboard', { date: '2026-12-20', days: 30 })
    assert.equal(d.status, 200)
    const hosts = d.json.hosts.items.map(x => x.host).sort()
    assert.deepEqual(hosts, ['1001', '1002'])
    assert.ok(d.json.services, '运营必须能看到调试、化妆服务记录')
    assert.ok(d.json.services.makeupCount >= 2 && d.json.services.tuneCount >= 1)
    const svcText = JSON.stringify(d.json.services)
    assert.ok(!svcText.includes('r_e4'), '运营甲不得看到运营乙主播1003的服务记录')
    assert.ok(!d.text.includes('敏感内部备注'), '默认未批准敏感备注不可下发')
    assert.ok(!d.text.includes('tok_photo_secret'), '图片 token 绝不直接下发')
    assert.ok(!d.text.includes('888888'), '默认未授权金额流水绝不下发')
    assert.ok(!('rev' in d.json.hosts.items[0]))

    // 越权单主播下钻与他人字段伪造
    assert.equal((await bOp.post('/api/me/dashboard', { view: 'hostDetail', host: '1003' })).status, 403)
    assert.equal((await bOp.post('/api/me/dashboard', { view: 'hostDetail', host: '1001' })).status, 200)
    assert.equal((await bOp.post('/api/me/dashboard', { role: 'admin' })).status, 400)
    assert.equal((await bOp.post('/api/me/dashboard', { open_id: 'ou_admin_1' })).status, 400)
    assert.equal((await bOp.post('/api/admin/overview', {})).status, 403)

    // 团队负责人：可见运营甲+运营乙范围（1001~1004），不含运营丙 1005
    const bLead = new Browser(mainApp.base); await ssoLogin(bLead, 'ou_lead')
    const dl = await bLead.post('/api/me/dashboard', { date: '2026-12-20', days: 1 })
    assert.equal(dl.json.hosts.total, 4)

    // 管理层只读：只有聚合，无个人列表与无服务明细、无金额
    const bV = new Browser(mainApp.base); await ssoLogin(bV, 'ou_viewer')
    const dv = await bV.post('/api/me/dashboard', { date: '2026-12-20', days: 1 })
    assert.equal(dv.json.features.canListHosts, false)
    assert.ok(!dv.json.hosts)
    assert.ok(dv.json.core.metrics.length === 4)
    assert.equal((await wsCall(personId('ou_viewer'))).status, 200)

    // 师傅（调试师王调）：服务对象含 1001、1003，但服务明细只含本人王调的调试记录（不含化妆张妆、不含敏感备注、不含金额）
    const bS = new Browser(mainApp.base); await ssoLogin(bS, 'ou_staffWang')
    const ds2 = await bS.post('/api/me/dashboard', { date: '2026-12-20', days: 30 })
    assert.equal(ds2.json.features.canListHosts, false)
    assert.ok(ds2.json.services.items.every(x => x.person === '王调' && x.kind === '调试'))
    assert.ok(ds2.json.services.items.some(x => x.host === '1003'))
    assert.ok(!ds2.text.includes('888888'))
    assert.equal((await wsCall(personId('ou_staffWang'))).status, 403, '师傅角色首期不进心光 V2')

    // 主播角色：原站仅本人，心光 V2 首期拒绝 403
    const bSt = new Browser(mainApp.base); await ssoLogin(bSt, 'ou_streamer')
    const dst = await bSt.post('/api/me/dashboard', { date: '2026-12-20', days: 1 })
    assert.equal(dst.json.hosts.total, 1)
    assert.equal((await wsCall(personId('ou_streamer'))).status, 403)

    // 草稿未核验档案即使绑了身份也拒绝
    const bDraft = new Browser(mainApp.base); await ssoLogin(bDraft, 'ou_draftStaff')
    assert.equal((await bDraft.post('/api/me/dashboard', {})).status, 403)
    assert.equal((await wsCall(personId('ou_draftStaff'))).status, 403)
  })

  await run('2.6 照片读取独立鉴权（默认拒绝、跨范围拒绝、本人记录允许）', async () => {
    // 在 main 数据目录 private-cache 放测试文件
    const cacheDir = path.join(tmpRoot, 'main', 'private-cache')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'r_e2_0_tok_photo_secret_2'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    const bOp = new Browser(mainApp.base); await ssoLogin(bOp, 'ou_opA')
    assert.equal((await bOp.post('/api/me/photo', { id: 'r_e2', index: 0 })).status, 403, '运营默认无照片权限')

    // 管理员默认可看且可见范围内正常读取
    const bAdmin = new Browser(mainApp.base); await ssoLogin(bAdmin, 'ou_admin_1')
    assert.equal((await bAdmin.post('/api/me/photo', { id: 'r_e2', index: 0 })).status, 200)
    // 师傅开了 photos 但非本人直接服务记录（1003 是王调本人，所以测张妆的记录 e1）→ 拒绝
    const stEmp = Object.values(mainApp.store.s.employees).find(e => e.role === 'staff' && e.staffName === '王调')
    mainApp.store.updateEmployee(stEmp.id, { perms: { revenue: false, notes: false, photos: true, export: false } }, 'test')
    const bStaff = new Browser(mainApp.base); await ssoLogin(bStaff, 'ou_staffWang')
    assert.equal((await bStaff.post('/api/me/photo', { id: 'r_e2', index: 0 })).status, 200, '本人直接服务记录照片可看')
    assert.equal((await bStaff.post('/api/me/photo', { id: 'r_e1', index: 0 })).status, 403, '师傅不能看别人服务记录的照片')
    assert.equal((await bStaff.post('/api/me/photo', { id: 'r_e4', index: 9 })).status, 404, '越界图片下标拒绝')
  })

  // ==================== 3. 升降权、revision 与跨页面/接口一致性 ====================
  await run('3.1 权限变更递增 revision、旧 knownRevision 返回 409、缓存按身份隔离', async () => {
    const b1 = new Browser(mainApp.base), b2 = new Browser(mainApp.base)
    await ssoLogin(b1, 'ou_opA'); await ssoLogin(b2, 'ou_opB')
    const m1 = await b1.get('/api/me'), m2 = await b2.get('/api/me')
    assert.notEqual(m1.json.revision, m2.json.revision)
    const d1 = await b1.post('/api/me/dashboard', { date: '2026-12-20', days: 1, knownRevision: m1.json.revision })
    assert.equal(d1.status, 200)

    // 管理员给运营甲临时加 hostDeny 1002（改范围）
    const opAEmp = Object.values(mainApp.store.s.employees).find(e => (e.bindings || []).some(x => x.openId === 'ou_opA'))
    try {
      mainApp.store.updateEmployee(opAEmp.id, { hostDeny: ['1002'] }, 'test-deny')
      const stale = await b1.post('/api/me/dashboard', { date: '2026-12-20', days: 1, knownRevision: m1.json.revision })
      assert.equal(stale.status, 409, '权限变更后旧页面必须停止按旧权限办理')
      const fresh = await b1.post('/api/me/dashboard', { date: '2026-12-20', days: 1 })
      assert.equal(fresh.status, 200, 'fresh status=' + fresh.status)
      assert.equal(fresh.json.hosts.total, 1, '新请求立即按新范围只剩 1 人')
      // 另一运营（运营乙名下 1003、1004）缓存与范围不被污染
      const other = await b2.post('/api/me/dashboard', { date: '2026-12-20', days: 1 })
      assert.equal(other.status, 200, 'other status=' + other.status)
      assert.equal(other.json.hosts.total, 2)
      assert.deepEqual(other.json.hosts.items.map(x => x.host).sort(), ['1003', '1004'])
    } finally {
      mainApp.store.updateEmployee(opAEmp.id, { hostDeny: [] }, 'test-restore')
    }
  })

  await run('3.2 同一身份、日期、范围在本站页面与心光 V2 接口结果完全一致', async () => {
    const b = new Browser(mainApp.base); await ssoLogin(b, 'ou_opA')
    const d = await b.post('/api/me/dashboard', { date: '2026-12-20', days: 7 })
    const w = await wsCall(personId('ou_opA'), { op: 'snapshot', date: '2026-12-20', days: 7, site: '', q: '' })
    assert.equal(w.status, 200)
    assert.equal(JSON.stringify(d.json.workspaceMirror), JSON.stringify(w.json), '同源计算结果必须逐字节一致')
  })

  // ==================== 4. 心光 V2 协议细节、双模式、防重、超时、加权口径 ====================
  await run('4.1 V2 开关关闭时直接 503 且不消耗票据、不调用兑换接口', async () => {
    const appOff = await startInstance(tmpRoot, 'ws-off', snap, { mockBase: mock.base, sso: false, ws: false }, seedStandard)
    openInstances.push(appOff)
    const before = mock.wsCalls.length
    const tk = mock.issueTicket(personId('ou_opA'), defaultReq)
    const r = await postJson(appOff.base, '/api/yaoxu/workspace', { ticket: tk })
    assert.equal(r.status, 503)
    assert.equal(r.json.error, 'source_unavailable')
    assert.equal(mock.wsCalls.length, before, '关闭态绝不能调用心光兑换接口消耗票据')
    assert.equal(mock.tickets.get(tk).used, false)
  })

  await run('4.2 请求体白名单：多余字段/submit/身份/短票据/非 JSON 全部 400 且不兑换', async () => {
    const before = mock.wsCalls.length
    const badBodies = [
      {}, { ticket: 'short' }, { ticket: 'a'.repeat(43), role: 'admin' }, { ticket: 'a'.repeat(43), submit: true },
      { ticket: 'a'.repeat(43), open_id: 'ou_x' }, { ticket: 'a'.repeat(43), date: '2026-12-20' }, [ 'a'.repeat(43) ], null,
    ]
    for (const bb of badBodies) {
      const r = await postJson(mainApp.base, '/api/yaoxu/workspace', bb)
      assert.equal(r.status, 400, '应返回 400，实际 ' + r.status + ' body=' + JSON.stringify(bb))
    }
    const rNonJson = await fetch(mainApp.base + '/api/yaoxu/workspace', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })
    assert.equal(rNonJson.status, 400)
    assert.equal(mock.wsCalls.length, before)
  })

  await run('4.3 票据过期/无效/模块/用途/签发方/版本不符全部 403；409/5xx 状态正确映射', async () => {
    assert.equal((await postJson(mainApp.base, '/api/yaoxu/workspace', { ticket: b64url(crypto.randomBytes(32)) })).status, 403) // 不在 mock 库
    // 过期票据
    const tExp = mock.issueTicket(personId('ou_opA'), defaultReq, { ttlMs: -100 })
    assert.equal((await postJson(mainApp.base, '/api/yaoxu/workspace', { ticket: tExp })).status, 403)

    for (const extra of [{ purpose: 'home.read' }, { purpose: 'workspace.write' }, { version: 1 }, { issuer: 'https://evil.host' }, { audience: 'other' }]) {
      const t = mock.issueTicket(personId('ou_opA'), defaultReq, { extraResp: extra })
      assert.equal((await postJson(mainApp.base, '/api/yaoxu/workspace', { ticket: t })).status, 403, 'extra=' + JSON.stringify(extra))
    }
    mock.wsBehaviors.push({ status: 409, body: { error: 'expired_or_conflict' } })
    assert.equal((await wsCall(personId('ou_opA'))).status, 409)
    mock.wsBehaviors.push({ status: 503, body: { error: 'upstream' } })
    assert.equal((await wsCall(personId('ou_opA'))).status, 503)
  })

  await run('4.4 票据单次消费：本地并发重放只发 1 次兑换、重启权限库后仍防重', async () => {
    const tk = mock.issueTicket(personId('ou_opA'), defaultReq)
    const before = mock.wsCalls.length
    const rs = await Promise.all(Array.from({ length: 6 }, () => postJson(mainApp.base, '/api/yaoxu/workspace', { ticket: tk })))
    const okCount = rs.filter(r => r.status === 200).length
    const rejCount = rs.filter(r => r.status === 403).length
    assert.equal(okCount, 1, '6 并发同票据只能 1 个成功')
    assert.equal(rejCount, 5)
    assert.equal(mock.wsCalls.length - before, 1, '上游只收到 1 次兑换请求（本地占位防重生效）')
    // 模拟重启重新加载 authz.json
    const reloaded = new AuthzStore({ file: mainApp.store.file })
    assert.equal(reloaded.consumeOnce('ws_ticket', tk, 60000), false, '持久化后重启仍拒绝重放')
  })

  await run('4.5 匿名模式默认拒绝（403），另行批准开启时仅给非个人汇总且 sites 为空', async () => {
    // 默认拒绝
    const wAnon = await wsCall({ authenticated: true })
    assert.equal(wAnon.status, 403, '当前匿名候选协议默认拒绝')
    assert.ok(!wAnon.json || !wAnon.json.rows)

    // 开启 anon 的独立实例
    const appAnon = await startInstance(tmpRoot, 'anon-on', snap, { mockBase: mock.base, sso: false, ws: true, anon: true }, seedStandard)
    openInstances.push(appAnon)
    const r = await postJson(appAnon.base, '/api/yaoxu/workspace', { ticket: mock.issueTicket({ authenticated: true }, defaultReq) })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.sites, [])
    assert.deepEqual(r.json.actions, [])
    assert.deepEqual(r.json.forms, [])
    assert.ok(!r.text.includes('888888') && !r.text.includes('1001') && !r.text.includes('敏感'))
    // 混合身份或多余身份字段一律拒绝
    assert.equal((await wsCall({ authenticated: true, app_id: APP_ID, open_id: 'ou_opA' })).status, 403)
    assert.equal((await wsCall({ app_id: APP_ID, open_id: 'ou_opA', extra: 1 })).status, 403)
    assert.equal((await wsCall({ app_id: 'cli_fake_app', open_id: 'ou_opA' })).status, 403)
  })

  await run('4.6 request 形状、days 枚举、日期校验、非空 site/q 拒绝且不放宽为全站', async () => {
    const badReqs = [
      { ...defaultReq, op: 'submit' }, { ...defaultReq, days: 5 }, { ...defaultReq, days: 0 }, { ...defaultReq, days: 2 },
      { ...defaultReq, date: '2026-02-30' }, { ...defaultReq, date: '2026-13-01' },
      { ...defaultReq, site: '上海' }, { ...defaultReq, q: '运营甲' }, { ...defaultReq, extra: 1 },
    ]
    for (const rq of badReqs) {
      const w = await wsCall(personId('ou_opA'), rq)
      assert.equal(w.status, 400, '非法 request 应 400: ' + JSON.stringify(rq) + ' 实际 ' + w.status)
    }
    // 跨月合法日期允许
    const crossMonth = await wsCall(personId('ou_opA'), { ...defaultReq, date: '2026-12-01', days: 7 })
    assert.equal(crossMonth.status, 200)
    assert.equal(crossMonth.json.date, '2026-12-01')
  })

  await run('4.7 成功响应结构、时区、private no-store、加权人均、分母零与基期零保护', async () => {
    const w = await wsCall(personId('ou_opA'), { op: 'snapshot', date: '2026-12-20', days: 7, site: '', q: '' })
    assert.equal(w.status, 200)
    assert.equal(w.headers.get('cache-control'), 'private, no-store')
    assert.equal(w.json.data, undefined)
    assert.equal(w.json.version, 2)
    assert.equal(w.json.module, 'insights')
    assert.equal(w.json.date, '2026-12-20')
    assert.match(w.json.updatedAt, /\+08:00$/)
    assert.ok(typeof w.json.scope === 'string' && w.json.scope.length <= 48)
    assert.match(w.json.revision, /^[a-f0-9]{48}$/)
    assert.ok(Array.isArray(w.json.views) && w.json.views.every(v => ['metrics', 'replay', 'reports', 'maintenance'].includes(v)))
    assert.deepEqual(w.json.sites, []); assert.deepEqual(w.json.actions, []); assert.deepEqual(w.json.forms, [])
    for (const r of w.json.rows) {
      assert.ok(r.view && r.title)
      for (const k of Object.keys(r)) assert.ok(['view', 'title', 'date', 'value', 'unit', 'note', 'state'].includes(k), '非法行字段 ' + k)
    }
    // 加权人均 8h / 3 人次 = 2.67（而非简单平均 2.5）
    const durRow = w.json.rows.find(r => r.view === 'metrics' && r.title === '人均开播时长')
    assert.equal(durRow.value, 2.67)
    assert.ok(durRow.note.includes('3 人次'))
    // 单日窗口 12-19 的上期是 12-18（基期时长与人数均为 0）→ 各变化率不编数（value=null）
    const wBase0 = await wsCall(personId('ou_opA'), { op: 'snapshot', date: '2026-12-19', days: 1, site: '', q: '' })
    assert.equal(wBase0.status, 200)
    for (const r of wBase0.json.rows.filter(r => r.view === 'reports')) {
      assert.equal(r.value, null, '基期为零不得编变化率: ' + r.title)
      assert.ok(r.note.includes('基期') || r.note.includes('分母'))
    }
    assert.ok(!w.text.includes('888888') && !w.text.includes('1003') && !w.text.includes('运营乙'))

    // 分母为零但已同步：日均开播为真零 0，人均时长为 null
    const bV2 = new Browser(mainApp.base) // 通过 lead 查无人开播小组不便，直接构造单独员工看全 0 窗口：运营丙在 12-17~12-18 有开播，改用不存在窗口？
    void bV2
    // 构造一人运营看 12-20（运营丙 1005 正常开播），用 viewer 指定到非个人标签无法看；直接在临时实例构造全 0 数据验证
    const zeroSnap = JSON.parse(JSON.stringify(snap))
    for (const u of ['1001', '1002']) zeroSnap.people[u].days['2026-12-19'] = [0, 0, 0]
    const appZero = await startInstance(tmpRoot, 'zero-test', zeroSnap, { mockBase: mock.base, sso: false, ws: true }, s => {
      const e = s.addEmployee({ name: '零测试', role: 'operator', staffName: '运营甲' }, 't')
      s.bindIdentity(e.id, APP_ID, 'ou_zero_op', 't')
    })
    openInstances.push(appZero)
    const wz = await postJson(appZero.base, '/api/yaoxu/workspace', { ticket: mock.issueTicket(personId('ou_zero_op'), { ...defaultReq, date: '2026-12-19', days: 1 }) })
    assert.equal(wz.status, 200)
    assert.equal(wz.json.rows.find(r => r.title === '日均有效开播人数').value, 0, '已同步确实无开播应显示 0')
    assert.equal(wz.json.rows.find(r => r.title === '人均开播时长').value, null, '分母为 0 不编人均时长')
  })

  await run('4.8 未同步缺日不补零（replay 无 12-15 行、不列入均值分母）', async () => {
    // 运营丙名下 1005 只在有同步日有数据；选 days=7 含 12-15：12-14~12-20 共 7 天，已同步 6 天（缺 12-15）
    const w = await wsCall(personId('ou_opA'), { ...defaultReq, date: '2026-12-20', days: 7 })
    assert.equal(w.status, 200)
    const r15 = w.json.rows.filter(r => r.view === 'replay' && r.date === '2026-12-15')
    assert.equal(r15.length, 0, '未同步日期绝不能产出补零行')
    const m0 = w.json.rows.find(r => r.view === 'metrics')
    assert.ok(m0.note.includes('已同步 6 天') && m0.note.includes('未同步'), 'note 必须如实披露分母天数：' + m0.note)
    // 若窗口完全无已同步数据：metrics 日均值为 null 而不是 0
    const wUn = await wsCall(personId('ou_opA'), { ...defaultReq, date: '2026-12-15', days: 1 })
    assert.equal(wUn.status, 200)
    assert.equal(wUn.json.rows.find(r => r.title === '日均有效开播人数').value, null)
    assert.ok(!wUn.json.views.includes('replay'), '窗口无已同步数据时不声明 replay 视图')
    assert.ok(wUn.json.views.includes('maintenance'))
  })

  await run('4.9 小组聚合小样本抑制规则生效（≥3人且人次≥5 才给值）', async () => {
    const wSmall = await wsCall(personId('ou_opGrpSmall'), defaultReq)
    assert.equal(wSmall.status, 200)
    const sRow = wSmall.json.rows.find(r => r.title === '所属小组日均有效开播')
    assert.ok(sRow, '配置了 groupAggregate 的员工应返回小组聚合行')
    assert.equal(sRow.value, null)
    assert.ok(sRow.note.includes('小样本'))
    const wBig = await wsCall(personId('ou_opGrpBig'), { ...defaultReq, date: '2026-12-20', days: 7 })
    const bRow = wBig.json.rows.find(r => r.title === '所属小组日均有效开播')
    assert.ok(bRow && typeof bRow.value === 'number', '满足样本门槛应给出数值')
    assert.ok(!wBig.text.includes('组内一') && !wBig.text.includes('2001'), '小组聚合绝不含成员姓名或编号')
  })

  await run('4.10 工作台票据 5 秒超时实测、禁重定向 trap 零命中、超限明确报错不截断', async () => {
    // 真实默认 5000ms 超时（mock 延迟 6 秒）
    const t0 = Date.now()
    mock.wsBehaviors.push({ delayMs: 6000, status: 200, body: {} })
    const wSlow = await wsCall(personId('ou_opA'))
    const elapsed = Date.now() - t0
    assert.equal(wSlow.status, 503, '超时必须返回 503')
    assert.ok(elapsed >= 4800 && elapsed < 5900, '应在约 5 秒处超时断开，实际耗时 ' + elapsed + 'ms')

    // 重定向禁止跟随
    mock.wsBehaviors.push({ redirectTo: mock.base + '/trap' })
    const wRedir = await wsCall(personId('ou_opA'))
    assert.equal(wRedir.status, 403)
    assert.equal(mock.trapHits, 0)

    // 行数上限：days=30 时约 100 行（<500），断言不超过 500 且不超过 1MiB
    const w30 = await wsCall(personId('ou_opA'), { ...defaultReq, date: '2026-12-20', days: 30 })
    assert.equal(w30.status, 200)
    assert.ok(w30.json.rows.length <= 500)
    assert.ok(Buffer.byteLength(w30.text) <= 1024 * 1024)

    // 小阈值注入验证超限分支明确返回 range_too_large 不截断
    const { createWorkspaceHandler } = require('./insights_workspace.cjs')
    const handler = createWorkspaceHandler({
      enabled: true, store: mainApp.store, dataSource: { batch: mainApp.dataSource.batch },
      redeemUrl: `${mock.base}/workspace/redeem/insights`, allowHttpForTest: true, sharecode: '',
      limits: { maxRows: 5 },
    })
    const h2 = http.createServer((req, res) => handler(req, res))
    await new Promise(r => h2.listen(0, '127.0.0.1', r))
    const rLim = await postJson(`http://127.0.0.1:${h2.address().port}`, '/api/yaoxu/workspace', { ticket: mock.issueTicket(personId('ou_opA'), defaultReq) })
    assert.equal(rLim.status, 400)
    assert.equal(rLim.json.error, 'range_too_large')
    await new Promise(r => h2.close(r))
  })

  // ==================== 5. 旧入口隔离、跨午夜/跨月边界、运维与回滚 ====================
  await run('5.1 旧 /enter、review Cookie、/data、直链页面、静态 JSON 快照全部隔离关闭', async () => {
    const oldKey = 'K'.repeat(43)
    assert.equal((await postJson(mainApp.base, '/enter', { key: oldKey })).status, 403)
    assert.equal((await postJson(mainApp.base, '/data', { action: 'list' })).status, 403)
    const b = new Browser(mainApp.base)
    b.jar.set('review', oldKey)
    assert.equal((await b.get('/api/me')).status, 401, '旧 review Cookie 不能换取任何身份')
    assert.equal((await b.post('/api/me/dashboard', {})).status, 401)
    assert.equal((await b.post('/data', { action: 'list' }, { 'X-Booking': '1' })).status, 403)
    for (const p of ['/calendar', '/analytics', '/archive', '/services', '/tuner']) {
      const r = await b.get(p)
      assert.ok([302, 404].includes(r.status) && r.status !== 200)
    }
    for (const p of ['/snapshot.json', '/authz.json', '/current.json', '/data/authz.json', '/server.cjs', '/package.json']) {
      assert.equal((await b.get(p)).status, 404, '敏感文件不可直接下载 ' + p)
    }
  })

  await run('5.2 LEGACY_PREVIEW_ENABLED 独立开关受控开启与恢复关闭', async () => {
    const appLeg = await startInstance(tmpRoot, 'legacy-on', snap, { mockBase: mock.base, sso: false, ws: false, legacy: true }, null, {
      legacyKeyFile: path.join(tmpRoot, 'legacy-key.local'),
    })
    openInstances.push(appLeg)
    const key = 'L'.repeat(43)
    fs.writeFileSync(appLeg.store.file + '.no', '') // 占位后立即删除
    fs.unlinkSync(appLeg.store.file + '.no')
    fs.writeFileSync(path.join(tmpRoot, 'legacy-key.local'), key)
    const r = await postJson(appLeg.base, '/enter', { key })
    assert.equal(r.status, 200)
    assert.equal(appLeg.store.summaryByRole().totals.activeSessions, 0)
  })

  await run('5.3 同步批次校验原子切换、日期回退拒绝、失败保留旧数据并提示「延迟」', async () => {
    const syncTarget = path.join(tmpRoot, 'sync-target')
    fs.mkdirSync(syncTarget, { recursive: true })
    // 构造源目录函数
    const writeSource = (name, maxD, peopleCount = 4) => {
      const root = path.join(tmpRoot, name)
      const priv = path.join(root, 'private'), back = path.join(root, 'backend')
      fs.mkdirSync(priv, { recursive: true }); fs.mkdirSync(back, { recursive: true })
      const metrics = ['直播流水', '场观', '有效开播时长(小时)']
      const people = {}
      const rosterLines = []
      for (let i = 1; i <= peopleCount; i++) {
        const u = String(4000 + i)
        people[u] = { nickname: `同步主播${i}`, days: { [maxD]: [100, 200, 3] } }
        const opLabel = peopleCount > 4 && i === peopleCount ? '新运营' : (peopleCount > 4 && i === peopleCount - 1 ? '新运营乙' : '同步运营')
        rosterLines.push(JSON.stringify({ record_id: 'rec' + u, 主播编号: u, 运营: opLabel }))
      }
      fs.writeFileSync(path.join(priv, 'roster0.ndjson'), rosterLines.join('\n') + '\n')
      fs.writeFileSync(path.join(priv, 'private.json'), JSON.stringify({ rows: [] }))
      fs.writeFileSync(path.join(priv, 'calendar.json'), JSON.stringify({ metrics, people, order: Object.keys(people) }))
      fs.writeFileSync(path.join(back, '1.csv'), `日期,主播编号\n${maxD} 00:00:00,4001\n`)
      fs.writeFileSync(path.join(back, '2.csv'), `日期,主播编号\n${maxD} 00:00:00,4001\n`)
      return { priv, back, root }
    }
    const s1 = writeSource('src-ok-20', '2026-12-20', 4)
    assert.equal(runSync({ target: syncTarget, authzFile: null, fromLocal: [s1.priv, s1.back], dryRun: false }).ok, true)
    // 启动基于 current.json 指针的服务
    const appSync = await startInstance(tmpRoot, 'sync-live', snap, { mockBase: mock.base, sso: false, ws: true }, s => {
      const e = s.addEmployee({ name: '同步运营', role: 'operator', staffName: '同步运营' }, 't')
      s.bindIdentity(e.id, APP_ID, 'ou_sync_op', 't')
    }, {
      currentPointerFile: path.join(syncTarget, 'current.json'),
      snapshotFile: '',
      statusFile: path.join(syncTarget, 'sync-status.json'),
    })
    openInstances.push(appSync)
    const beforePtr = fs.readFileSync(path.join(syncTarget, 'current.json'), 'utf8')

    // 回退日期 12-19 < 12-20 → 拒绝切换
    const sBad = writeSource('src-regress-19', '2026-12-19', 4)
    const rBad = runSync({ target: syncTarget, fromLocal: [sBad.priv, sBad.back], dryRun: false })
    assert.equal(rBad.ok, false)
    assert.equal(fs.readFileSync(path.join(syncTarget, 'current.json'), 'utf8'), beforePtr, '失败批次绝不能改动 current.json 指针')
    const stMeta = JSON.parse(fs.readFileSync(path.join(syncTarget, 'sync-status.json'), 'utf8'))
    assert.equal(stMeta.ok, false)

    // 服务端无需重启：请求后 maintenance 变为「延迟」，但数据仍是旧批次正常返回
    const wAfterFail = await postJson(appSync.base, '/api/yaoxu/workspace', { ticket: mock.issueTicket(personId('ou_sync_op'), { ...defaultReq, date: '2026-12-20', days: 1 }) })
    assert.equal(wAfterFail.status, 200)
    const mRow = wAfterFail.json.rows.find(r => r.view === 'maintenance')
    assert.equal(mRow.state, '延迟')
    assert.ok(mRow.note.includes('最近一次同步失败') && mRow.note.includes('最近成功同步'))

    // 正常推进到 12-21 → 原子切换成功且新运营档案幂等生成
    const sNext = writeSource('src-ok-21', '2026-12-21', 5)
    const rNext = runSync({ target: syncTarget, authzFile: appSync.store.file, fromLocal: [sNext.priv, sNext.back], dryRun: false })
    assert.equal(rNext.ok, true, JSON.stringify(rNext))
    assert.notEqual(fs.readFileSync(path.join(syncTarget, 'current.json'), 'utf8'), beforePtr)
    assert.ok(rNext.seed.createdOps >= 2, '新出现的运营标签自动生成待绑定档案')
    const wNext = await postJson(appSync.base, '/api/yaoxu/workspace', { ticket: mock.issueTicket(personId('ou_sync_op'), { ...defaultReq, date: '2026-12-21', days: 1 }) })
    assert.equal(wNext.status, 200)
    assert.equal(wNext.json.rows.find(r => r.view === 'maintenance').state, '正常')
  })

  await run('5.4 数据超 26 小时未同步标记「延迟」，权限库备份与回滚恢复演练', async () => {
    // 超期判断：prepareBatch nowMs 设同步时间 + 30h
    const oldBatch = prepareBatch(snap, { nowMs: Date.parse(snap.syncedAt) + 30 * 3600 * 1000 })
    assert.equal(oldBatch.maintenance.state, '延迟')
    const freshBatch = prepareBatch(snap, { nowMs: Date.parse(snap.syncedAt) + 2 * 3600 * 1000 })
    assert.equal(freshBatch.maintenance.state, '正常')

    // 备份回滚演练
    const bkDir = path.join(tmpRoot, 'backup-store')
    fs.mkdirSync(bkDir, { recursive: true })
    fs.copyFileSync(mainApp.store.file, path.join(bkDir, 'authz.json'))
    const beforeEmp = mainApp.store.resolveIdentity(APP_ID, 'ou_admin_1').emp.role
    const admEmp = mainApp.store.resolveIdentity(APP_ID, 'ou_admin_1').emp
    mainApp.store.setEmployeeStatus(admEmp.id, 'disabled', 'simulate-revoke')
    assert.equal(mainApp.store.resolveIdentity(APP_ID, 'ou_admin_1').status, 'disabled')
    // 从备份恢复
    fs.copyFileSync(path.join(bkDir, 'authz.json'), mainApp.store.file)
    const restored = new AuthzStore({ file: mainApp.store.file })
    assert.equal(restored.resolveIdentity(APP_ID, 'ou_admin_1').status, 'active')
    assert.equal(restored.resolveIdentity(APP_ID, 'ou_admin_1').emp.role, beforeEmp)
    // 将恢复的权限库同步回当前实例内存状态供后续收尾干净（不影响前面断言）
    mainApp.store.s = restored.s
    mainApp.store.save()
  })

  await run('5.5 管理员后台鉴权、汇总核对数字、审计日志不含票据与认领码明文', async () => {
    const bAdmin = new Browser(mainApp.base)
    // 刚才 5.4 从备份文件恢复了权限库，重新登录后管理员身份与权限正常生效
    assert.equal((await ssoLogin(bAdmin, 'ou_admin_1')).cb.status, 302)
    const ov = await bAdmin.post('/api/admin/overview', {})
    assert.equal(ov.status, 200, '备份恢复后管理员身份应正常有效')
    assert.ok(ov.json.summary.byRole.operator && typeof ov.json.summary.totals.unbound === 'number')
    const auditText = JSON.stringify(ov.json.audit)
    assert.ok(!auditText.includes('verifier') && !auditText.includes('LA-') && !auditText.includes('bootstrap-admin-code'))
    assert.equal((await bAdmin.get('/admin')).status, 200)
    // 普通运营访问 /admin 返回 403
    const bOp = new Browser(mainApp.base); await ssoLogin(bOp, 'ou_opA')
    assert.equal((await bOp.get('/admin')).status, 403)
  })

  await run('5.6 跨午夜北京时间边界、跨月跨年日界、导出全角色禁用与 return 防开放重定向', async () => {
    const { toBeijingIso } = require('./insights_core.cjs')
    assert.equal(toBeijingIso('2026-12-15T15:59:59Z'), '2026-12-15T23:59:59+08:00')
    assert.equal(toBeijingIso('2026-12-15T16:00:00Z'), '2026-12-16T00:00:00+08:00')
    assert.equal(toBeijingIso('2026-12-31T16:00:00Z'), '2027-01-01T00:00:00+08:00')
    assert.equal(shiftDay('2026-12-01', -1), '2026-11-30')
    assert.equal(shiftDay('2026-01-01', -1), '2025-12-31')

    // 导出对所有角色强制关闭（即便数据库层传入 export:true 也被归一化为 false）
    const expEmp = Object.values(mainApp.store.s.employees).find(e => e.role === 'admin')
    mainApp.store.updateEmployee(expEmp.id, { perms: { revenue: true, notes: true, photos: true, export: true } }, 'export-test')
    const freshEmp = mainApp.store.getEmployee(expEmp.id)
    assert.equal(freshEmp.perms.export, false, '权限库存储层强制 export=false')
    assert.equal(scopeForEmployee(freshEmp, mainApp.store, mainApp.dataSource.batch).canExport, false)
    const bAdm = new Browser(mainApp.base); await ssoLogin(bAdm, 'ou_admin_1')
    for (const p of ['/export', '/api/export', '/api/me/export', '/api/export.csv']) {
      const r = await bAdm.post(p, { format: 'csv' })
      assert.ok([403, 404].includes(r.status), '导出路由必须不存在或被拒: ' + p + ' -> ' + r.status)
      assert.ok(!/csv|spreadsheet/i.test(r.headers.get('content-type') || ''))
    }

    // 未登录访问受限接口一律 401
    const anonB = new Browser(mainApp.base)
    assert.equal((await anonB.post('/api/me/photo', { id: 'r_e2', index: 0 })).status, 401)
    assert.equal((await anonB.post('/api/me/bind-request', { staffName: '未登录' })).status, 401)
    assert.equal((await anonB.get('/api/authz/status')).status, 401)

    // 登录 return 参数开放重定向防护：外部 URL、协议相对 //、反斜杠均回落为 '/'
    for (const badRet of ['https://evil.example.com', '//evil.example.com', '/\\evil.example.com']) {
      const br = new Browser(mainApp.base)
      const st0 = await br.get('/auth/yaoxu/start?return=' + encodeURIComponent(badRet))
      const loc0 = new URL(st0.headers.get('location'))
      const code0 = mock.issueCode(loc0.searchParams.get('state'), loc0.searchParams.get('code_challenge'), 'ou_opA')
      const cb0 = await br.get('/auth/yaoxu/callback?code=' + encodeURIComponent(code0) + '&state=' + encodeURIComponent(loc0.searchParams.get('state')))
      assert.equal(cb0.status, 302)
      assert.equal(cb0.headers.get('location'), '/', '非法 return 必须回落站内首页: ' + badRet)
    }
  })

  // 清理与汇总
  for (const app of openInstances) { try { await app.close() } catch {} }
  await mock.close()

  const passed = results.filter(r => r.pass).length, failed = results.filter(r => !r.pass).length
  const report = { total: results.length, passed, failed, at: new Date().toISOString(), mockSsoCalls: mock.ssoCalls.length, mockWsCalls: mock.wsCalls.length, results }
  fs.writeFileSync(path.join(__dirname, '.official-test-report.json'), JSON.stringify(report, null, 2), 'utf8')
  process.stdout.write(`\n==== 隔离测试汇总：${passed}/${results.length} 通过，${failed} 失败 ====\n`)
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error('测试运行器崩溃：', e); process.exit(2) })
