'use strict'
/**
 * 飞书统一登录（经心光 SSO 中转，PKCE S256）——指令 5.1
 * - 固定复用心光飞书公开 App ID：cli_aacb72cf9b799cb6；本站不持有飞书 App Secret，不新建飞书应用。
 * - GET /auth/yaoxu/start：
 *     生成 43 位无填充 base64url 的 state / verifier / code_challenge；
 *     verifier 只保存在服务端 loginTx（10 分钟有效、一次性消费），浏览器 Cookie 仅存独立 browserNonce 用于绑定本次登录事务。
 * - GET /auth/yaoxu/callback：
 *     校验浏览器事务 Cookie、state、有效期（一次性消费）、拒绝 URL 中夹带的 open_id/role 等身份参数；
 *     本地对已消费授权码 code 做二次防重；服务端 POST 心光 /sso/redeem/insights 提交 {"code","verifier"}；
 *     严格校验 HTTP 200 JSON：issuer、audience=insights、identity.app_id=cli_aacb72cf9b799cb6、identity.open_id 非空。
 * - 成功后：销毁旧会话（换人隔离）→ 建立本站独立 HttpOnly 会话 → 302 到不含 code/state 的干净站内地址。
 * - 退出（POST /auth/logout）：清理本站服务端会话与 Cookie；记录心光侧全局登出联动现状（心光未提供反向登出回调）。
 */
const crypto = require('node:crypto')
const { isRedirectError } = require('./insights_workspace.cjs')

const ISSUER = 'https://yaoxu-workbench.app.workbuddy.host'
const AUDIENCE = 'insights'
const APP_ID = 'cli_aacb72cf9b799cb6'
const AUTHORIZE_URL = 'https://yaoxu-workbench.app.workbuddy.host/sso/authorize/insights'
const REDEEM_URL = 'https://yaoxu-workbench.app.workbuddy.host/sso/redeem/insights'

const TX_COOKIE = 'li_oauth_tx'
const SESSION_COOKIE = 'li_sess'

const isPlainObj = v => !!v && typeof v === 'object' && !Array.isArray(v)
// 仅允许站内相对路径（单斜杠开头、非协议相对 //、无反斜杠与控制字符），防开放重定向
function safeReturnTo(v) {
  const s = typeof v === 'string' ? v : ''
  if (!/^\/(?!\/)[^\r\n\\]{0,199}$/.test(s)) return '/'
  return s
}
const b64url = buf => Buffer.from(buf).toString('base64url')

function parseCookies(req) {
  const out = {}
  const raw = req.headers.cookie || ''
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf('=')
    if (i > 0) {
      const k = part.slice(0, i), v = part.slice(i + 1)
      if (!Object.prototype.hasOwnProperty.call(out, k)) out[k] = v
    }
  }
  return out
}

function cookieStr(name, value, { maxAge, path = '/', secure = true, sameSite = 'Lax' } = {}) {
  let s = `${name}=${value}; Path=${path}; HttpOnly; SameSite=${sameSite}`
  if (secure) s += '; Secure'
  if (maxAge != null) s += `; Max-Age=${maxAge}`
  return s
}

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  })
  res.end(JSON.stringify(obj))
}

function sendHtml(res, status, title, msg) {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
    `<body style="margin:0;background:#f5f1ec;color:#26211e;font:15px/1.7 -apple-system,'Microsoft YaHei',sans-serif;display:grid;place-items:center;min-height:100vh">` +
    `<div style="background:#fff;padding:32px 36px;border-radius:10px;max-width:440px;border:1px solid #e6dfd8">` +
    `<h2 style="margin:0 0 10px;color:#56252e;font-size:19px">${esc(title)}</h2><p style="margin:0 0 20px;color:#5b534e">${esc(msg)}</p>` +
    `<a href="/" style="display:inline-block;background:#56252e;color:#fff;text-decoration:none;padding:9px 18px;border-radius:6px">返回本站首页</a></div></body>`
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(html)
}

function assertAllowedYaoxuUrl(urlStr, allowHttpForTest) {
  const u = new URL(urlStr)
  if (allowHttpForTest) return u.toString() // 仅隔离测试代码级注入本机模拟服务
  if (u.protocol !== 'https:' || u.hostname !== 'yaoxu-workbench.app.workbuddy.host') {
    throw new Error('心光地址不在预登记 HTTPS 域名白名单内')
  }
  return u.toString()
}

function createFeishuSso(opts = {}) {
  const enabled = opts.enabled === true
  const store = opts.store
  const appId = opts.appId || APP_ID
  const issuer = opts.issuer || ISSUER
  const sharecode = opts.sharecode != null ? opts.sharecode : (process.env.YAOXU_SHARECODE || '')
  const allowHttp = opts.allowHttpForTest === true
  const secureCookie = opts.secureCookie !== undefined ? opts.secureCookie : !allowHttp
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 8000
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch

  let authorizeUrl = '', redeemUrl = ''
  try {
    authorizeUrl = assertAllowedYaoxuUrl(opts.authorizeUrl || AUTHORIZE_URL, allowHttp)
    redeemUrl = assertAllowedYaoxuUrl(opts.redeemUrl || REDEEM_URL, allowHttp)
    const ru = new URL(redeemUrl)
    if (sharecode) ru.searchParams.set('sharecode', sharecode)
    redeemUrl = ru.toString()
  } catch {}

  const handleStart = (req, res, url) => {
    if (!enabled || !store || !authorizeUrl || !redeemUrl) {
      sendHtml(res, 503, '飞书登录暂未开放', '本站飞书统一登录开关当前处于关闭状态，请通过原授权方式进入或联系本站管理员。')
      return true
    }
    const state = b64url(crypto.randomBytes(32))      // 43 字符无填充 base64url
    const verifier = b64url(crypto.randomBytes(32))   // 43 字符，只留服务端
    const codeChallenge = b64url(crypto.createHash('sha256').update(verifier).digest()) // 43 字符 S256
    const browserNonce = b64url(crypto.randomBytes(32))
    const returnTo = safeReturnTo(url.searchParams.get('return'))
    store.putLoginTx(state, verifier, browserNonce, returnTo)

    const target = new URL(authorizeUrl)
    target.searchParams.set('state', state)
    target.searchParams.set('code_challenge', codeChallenge)
    target.searchParams.set('code_challenge_method', 'S256')
    if (sharecode) target.searchParams.set('sharecode', sharecode)

    res.writeHead(303, {
      Location: target.toString(),
      'Set-Cookie': cookieStr(TX_COOKIE, browserNonce, { maxAge: 600, path: '/auth/yaoxu', secure: secureCookie }),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end()
    return true
  }

  const handleCallback = async (req, res, url) => {
    if (!enabled || !store || !redeemUrl) {
      sendHtml(res, 503, '飞书登录暂未开放', '本站飞书统一登录开关当前关闭，请联系本站管理员。')
      return true
    }
    // 拒绝网址直接传入身份或角色参数（绝不信任 URL 身份）
    for (const k of ['open_id', 'app_id', 'role', 'employee_id', 'staff_name']) {
      if (url.searchParams.has(k)) { sendHtml(res, 400, '登录请求不合法', '回调地址包含非预期的身份参数，已被拒绝。'); return true }
    }
    const state = url.searchParams.get('state') || ''
    const code = url.searchParams.get('code') || ''
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || !code || code.length < 8 || code.length > 200 || /\s/.test(code)) {
      sendHtml(res, 400, '登录回调参数无效', '缺少有效的 state 或授权码，请重新从本站发起飞书登录。')
      return true
    }

    const cookies = parseCookies(req)
    const browserNonce = cookies[TX_COOKIE] || ''
    const txRes = store.takeLoginTx(state, browserNonce) // 一次性消费 state（无论成败均作废，防重放）
    if (!txRes.ok) {
      const msg = txRes.status === 403 ? '登录事务与当前浏览器不匹配，请在本浏览器重新发起登录。' : '登录请求已过期或已被使用，请重新发起飞书登录。'
      res.writeHead(txRes.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' })
      res.end(msg)
      return true
    }

    // 本地授权码防重（心光兑换端执行 60 秒单次消费；本站另做本地防重，防止并发/重放再次打到兑换接口）
    if (!store.consumeOnce('sso_code', code, 10 * 60 * 1000)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' })
      res.end(JSON.stringify({ error: 'code_reused' }))
      return true
    }

    let rdRes
    try {
      rdRes = await fetchImpl(redeemUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, verifier: txRes.tx.verifier }), // verifier 取自服务端 loginTx，绝不取自浏览器
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (e) {
      if (isRedirectError(e)) sendHtml(res, 403, '登录兑换被拒绝', '登录服务返回了非预期的重定向，已安全终止本次登录。')
      else sendHtml(res, 503, '登录服务暂不可用', '连接心光登录服务超时或失败，请稍后重新发起登录。')
      return true
    }

    if (rdRes.status !== 200) {
      try { await rdRes.text() } catch {}
      if (rdRes.status === 409) sendHtml(res, 409, '身份状态冲突', '心光返回身份版本或状态冲突，请重新登录或在原站确认身份。')
      else if (rdRes.status >= 500 || rdRes.status === 429) sendHtml(res, 503, '登录服务暂不可用', '心光登录服务暂时不可用，请稍后重试。')
      else sendHtml(res, 403, '登录未获授权', '授权码无效、已过期或已被使用，请重新发起飞书登录。')
      return true
    }

    let j
    try { j = await rdRes.json() } catch { sendHtml(res, 503, '登录响应异常', '登录服务返回格式异常，未建立会话。'); return true }
    if (!isPlainObj(j) || j.issuer !== issuer || j.audience !== AUDIENCE || !isPlainObj(j.identity) ||
        j.identity.app_id !== appId || typeof j.identity.open_id !== 'string' || !j.identity.open_id || j.identity.open_id.length > 128) {
      sendHtml(res, 403, '登录身份核验未通过', '返回的身份来源、受众或应用标识不符合本站要求，已拒绝登录。')
      return true
    }

    const openId = j.identity.open_id
    // 换人隔离：销毁浏览器当前携带的旧会话，建立全新会话
    if (cookies[SESSION_COOKIE]) store.destroySession(cookies[SESSION_COOKIE])
    const sess = store.createSession(appId, openId)

    res.writeHead(302, {
      Location: safeReturnTo(txRes.tx.returnTo),
      'Set-Cookie': [
        cookieStr(SESSION_COOKIE, sess.token, { maxAge: sess.maxAge, path: '/', secure: secureCookie }),
        cookieStr(TX_COOKIE, '', { maxAge: 0, path: '/auth/yaoxu', secure: secureCookie }),
      ],
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    res.end()
    return true
  }

  const handleLogout = (req, res) => {
    const cookies = parseCookies(req)
    if (cookies[SESSION_COOKIE]) store.destroySession(cookies[SESSION_COOKIE])
    // 记录：心光暂未提供本站反向登出回调协议，故仅注销本站会话；浏览器心光会话需在心光侧退出
    sendJson(res, 200, { ok: true, globalSsoLogoutSupported: false }, {
      'Set-Cookie': [
        cookieStr(SESSION_COOKIE, '', { maxAge: 0, path: '/', secure: secureCookie }),
        cookieStr(TX_COOKIE, '', { maxAge: 0, path: '/auth/yaoxu', secure: secureCookie }),
      ],
    })
    return true
  }

  return { enabled, handleStart, handleCallback, handleLogout, SESSION_COOKIE, TX_COOKIE, parseCookies, sendJson, sendHtml, cookieStr, secureCookie }
}

module.exports = { createFeishuSso, ISSUER, AUDIENCE, APP_ID, AUTHORIZE_URL, REDEEM_URL, SESSION_COOKIE, TX_COOKIE, parseCookies, cookieStr }
