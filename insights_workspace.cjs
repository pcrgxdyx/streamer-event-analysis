'use strict'
/**
 * 心光工作台只读数据协议 V2 · POST /api/yaoxu/workspace
 * 严格遵循《直播洞察看板-心光完整接入指令》5.2 节：
 * - 请求 JSON 仅含 {"ticket":"<43位base64url>"}，多余字段（含 submit/身份/角色/日期等）一律 400。
 * - 本站独立开关关闭、或无可靠数据源时直接 503，绝不消耗票据、不请求兑换接口。
 * - 兑换固定向心光域名 POST：5 秒超时、redirect:'error' 禁止跟随重定向、不缓存、不自动重试、不写日志。
 * - 本地一次性防重（含并发同时到达：单线程内同步占位，同一票据仅允许进入一次兑换）。
 * - 严格区分两种身份模式：
 *     ① 匿名 {"authenticated":true}：候选协议，仅在另行批准并显式开启 anonEnabled 时放行，当前默认拒绝（403）。
 *     ② 逐人 {"app_id":"cli_aacb72cf9b799cb6","open_id":"..."}：调统一权限函数 resolveIdentity + scopeForEmployee。
 * - request 取自兑换响应的 request 字段：op=snapshot、days∈{1,7,30}、date 合法 YYYY-MM-DD、site/q 默认必须为空。
 * - 成功响应无 data 外壳；views/rows/actions/forms 按白名单构造；≤500 行且 ≤1MiB，超限明确报错不截断。
 */
const {
  isDateStr, scopeForEmployee, buildWorkspaceResponse, buildAnonWorkspaceResponse,
} = require('./insights_core.cjs')

const ISSUER = 'https://yaoxu-workbench.app.workbuddy.host'
const AUDIENCE = 'insights'
const PURPOSE = 'workspace.read'
const REDEEM_URL = 'https://yaoxu-workbench.app.workbuddy.host/workspace/redeem/insights'

const TICKET_RE = /^[A-Za-z0-9_-]{43}$/
const isPlainObj = v => !!v && typeof v === 'object' && !Array.isArray(v)

function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return
  const s = JSON.stringify(obj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  res.end(s)
}

async function readBody(req, maxBytes = 4096) {
  let size = 0
  const chunks = []
  for await (const part of req) {
    size += part.length
    if (size > maxBytes) throw Object.assign(new Error('body too large'), { status: 400 })
    chunks.push(part)
  }
  return Buffer.concat(chunks).toString('utf8')
}

// 仅允许拼向预登记 HTTPS 域名；门禁参数来自服务端受控配置，绝不写日志或回传
function buildRedeemRequestUrl(redeemUrl, sharecode, { allowHttp = false } = {}) {
  const u = new URL(redeemUrl)
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw new Error('redeem url must be https')
  if (!allowHttp && u.hostname !== 'yaoxu-workbench.app.workbuddy.host') throw new Error('redeem host not in allowlist')
  if (sharecode) u.searchParams.set('sharecode', sharecode)
  return u.toString()
}

function isRedirectError(e) {
  const msg = [e && e.message, e && e.name, e && e.cause && e.cause.message, e && e.cause && e.cause.name].filter(Boolean).join(' ')
  const code = String((e && e.cause && e.cause.code) || (e && e.code) || '')
  return /redirect/i.test(msg) || code === 'UND_ERR_REDIRECT'
}

function createWorkspaceHandler(opts = {}) {
  const enabled = opts.enabled === true
  const anonEnabled = opts.anonEnabled === true // 默认拒绝匿名模式
  const allowSiteQuery = opts.allowSiteQuery === true // 预留逐人筛选能力，默认关闭
  const queryFilter = typeof opts.queryFilter === 'function' ? opts.queryFilter : null // 预留服务端注入过滤钩子
  const store = opts.store || null
  const dataSource = opts.dataSource || null
  const sharecode = opts.sharecode != null ? opts.sharecode : (process.env.YAOXU_SHARECODE || '') // 门禁值只由受控环境变量或服务端配置注入，不写入源码
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 5000
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch
  const allowHttp = opts.allowHttpForTest === true // 仅供隔离测试代码级注入本地模拟服务
  const limits = opts.limits || null // 仅代码级测试注入；默认恒为 500 行 / 1MiB

  let redeemRequestUrl = ''
  try { redeemRequestUrl = buildRedeemRequestUrl(opts.redeemUrl || REDEEM_URL, sharecode, { allowHttp }) } catch {}

  return async function handleWorkspace(req, res) {
    // 开关关闭或缺少可靠服务端数据源：503，不消耗票据、不调用兑换接口
    if (!enabled || !store || !dataSource || !dataSource.batch || !redeemRequestUrl) {
      sendJson(res, 503, { error: 'source_unavailable' })
      return true
    }
    if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
      sendJson(res, 400, { error: 'invalid_request' })
      return true
    }

    let body
    try { body = JSON.parse(await readBody(req, 4096)) } catch {
      sendJson(res, 400, { error: 'invalid_request' })
      return true
    }
    if (!isPlainObj(body) || Object.keys(body).length !== 1 || typeof body.ticket !== 'string' || !TICKET_RE.test(body.ticket)) {
      sendJson(res, 400, { error: 'invalid_request' })
      return true
    }

    // 本地一次性防重：同步占位（并发重放只有一个通过，另一个立即 403，且不发出第二次兑换请求）
    if (!store.consumeOnce('ws_ticket', body.ticket, 10 * 60 * 1000)) {
      sendJson(res, 403, { error: 'not_allowed' })
      return true
    }

    let rdRes
    try {
      rdRes = await fetchImpl(redeemRequestUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket: body.ticket }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (e) {
      // 网络异常/5秒超时 → 503；上游试图重定向 → 403
      if (isRedirectError(e)) sendJson(res, 403, { error: 'not_allowed' })
      else sendJson(res, 503, { error: 'source_unavailable' })
      return true
    }

    const status = rdRes.status
    if (status !== 200) {
      try { await rdRes.text() } catch {}
      if (status === 409) sendJson(res, 409, { error: 'identity_conflict' })
      else if (status === 429 || status >= 500) sendJson(res, 503, { error: 'source_unavailable' })
      else sendJson(res, 403, { error: 'not_allowed' })
      return true
    }

    let j
    try { j = await rdRes.json() } catch {
      sendJson(res, 503, { error: 'source_unavailable' })
      return true
    }

    if (!isPlainObj(j) || j.version !== 2 || j.issuer !== ISSUER || j.audience !== AUDIENCE || j.purpose !== PURPOSE) {
      sendJson(res, 403, { error: 'not_allowed' })
      return true
    }

    // request 参数严格校验（从兑换结果中的 request 读取，不信任客户端直接传参）
    const rq = j.request
    if (!isPlainObj(rq)) { sendJson(res, 400, { error: 'invalid_request' }); return true }
    const allowedRqKeys = new Set(['op', 'date', 'days', 'site', 'q'])
    if (!Object.keys(rq).every(k => allowedRqKeys.has(k))) { sendJson(res, 400, { error: 'invalid_request' }); return true }
    if (rq.op !== 'snapshot' || !isDateStr(rq.date) || ![1, 7, 30].includes(rq.days) || typeof rq.site !== 'string' || typeof rq.q !== 'string') {
      sendJson(res, 400, { error: 'invalid_request' })
      return true
    }
    if (rq.site !== '' || rq.q !== '') {
      if (!allowSiteQuery || !queryFilter) { sendJson(res, 400, { error: 'invalid_request' }); return true }
    }

    const idn = j.identity
    if (!isPlainObj(idn)) { sendJson(res, 403, { error: 'not_allowed' }); return true }

    if (typeof dataSource.maybeReload === 'function') dataSource.maybeReload()
    const batch = dataSource.batch

    // 模式一：匿名（候选协议 {"authenticated":true}，当前默认拒绝）
    if (Object.keys(idn).length === 1 && idn.authenticated === true) {
      if (!anonEnabled) { sendJson(res, 403, { error: 'not_allowed' }); return true }
      try {
        const result = buildAnonWorkspaceResponse({ batch, date: rq.date, days: rq.days })
        sendJson(res, 200, result)
      } catch (e) {
        sendJson(res, e && e.code === 'range_too_large' ? 400 : 503, { error: e && e.code === 'range_too_large' ? 'range_too_large' : 'source_unavailable' })
      }
      return true
    }

    // 模式二：逐人身份（严格只有 app_id、open_id 两个键，防混合身份）
    if (!(Object.keys(idn).length === 2 && typeof idn.app_id === 'string' && typeof idn.open_id === 'string' && idn.open_id.length > 0 && idn.open_id.length <= 128)) {
      sendJson(res, 403, { error: 'not_allowed' })
      return true
    }
    if (idn.app_id !== store.s.meta.appId) { sendJson(res, 403, { error: 'not_allowed' }); return true }

    const resolved = store.resolveIdentity(idn.app_id, idn.open_id)
    if (resolved.status === 'conflict') { sendJson(res, 409, { error: 'identity_conflict' }); return true }
    if (resolved.status !== 'active' || !resolved.emp) { sendJson(res, 403, { error: 'not_allowed' }); return true }

    let scopeInfo = scopeForEmployee(resolved.emp, store, batch)
    if (scopeInfo.status !== 'active' || !scopeInfo.canWorkspace) { sendJson(res, 403, { error: 'not_allowed' }); return true }

    if (rq.site !== '' || rq.q !== '') {
      scopeInfo = queryFilter(scopeInfo, rq, batch) || scopeInfo
    }

    try {
      const result = buildWorkspaceResponse({ scopeInfo, batch, date: rq.date, days: rq.days, store, limits })
      sendJson(res, 200, result)
    } catch (e) {
      if (e && e.code === 'range_too_large') sendJson(res, 400, { error: 'range_too_large' })
      else sendJson(res, 503, { error: 'source_unavailable' })
    }
    return true
  }
}

module.exports = { createWorkspaceHandler, ISSUER, AUDIENCE, PURPOSE, REDEEM_URL, buildRedeemRequestUrl, isRedirectError }
