#!/usr/bin/env node
'use strict'
/**
 * 正式候选服务本地冒烟检查（供启用前自检与回滚后复核使用，只读，不修改权限库）
 * 用法：node smoke_official_local.cjs <数据目录（含 current.json/authz.json）>
 * 在临时副本目录启动默认开关全关的候选服务，检查：
 *  - 数据批次可加载、日期覆盖与维护状态可读取；
 *  - 首页 HTML 外壳 200 且不含业务数据；
 *  - 未登录访问 /api/me 401、/admin 403；
 *  - 默认关闭时 SSO start 503、workspace 503；
 *  - 静态快照/权限库 JSON 直接下载 404；旧 /enter 与 /data 403。
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

async function main() {
  const srcDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'real-data', 'official-store'))
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'li-smoke-'))
  for (const f of ['authz.json', 'current.json', 'sync-status.json']) {
    if (fs.existsSync(path.join(srcDir, f))) fs.copyFileSync(path.join(srcDir, f), path.join(tmp, f))
  }
  fs.cpSync(path.join(srcDir, 'batches'), path.join(tmp, 'batches'), { recursive: true })

  // 选取空闲端口
  const net = require('node:net')
  const probe = net.createServer()
  await new Promise(r => probe.listen(0, '127.0.0.1', r))
  const port = probe.address().port
  await new Promise(r => probe.close(r))

  const env = {
    ...process.env,
    PORT: String(port),
    LOCAL_TEST: '1',
    OFFICIAL_DATA_DIR: tmp,
    OFFICIAL_AUTHZ_FILE: path.join(tmp, 'authz.json'),
    YAOXU_SSO_ENABLED: '0',
    YAOXU_WORKSPACE_ENABLED: '0',
    YAOXU_WORKSPACE_ANON_ENABLED: '0',
    LEGACY_PREVIEW_ENABLED: '0',
  }
  const child = spawn(process.execPath, [path.join(__dirname, 'official_server.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const base = `http://127.0.0.1:${port}`
  const checks = {}
  try {
    let ready = false
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(base + '/health'); if (r.status === 200) { ready = true; break } } catch {}
      await new Promise(r => setTimeout(r, 100))
    }
    checks.healthReady = ready
    const home = await fetch(base + '/')
    const homeText = await home.text()
    checks.homeShell200NoData = home.status === 200 && !homeText.includes('"people"') && home.headers.get('cache-control') === 'private, no-store'
    checks.meUnauth401 = (await fetch(base + '/api/me')).status === 401
    checks.adminUnauth403 = (await fetch(base + '/admin')).status === 403
    checks.ssoStartOff503 = (await fetch(base + '/auth/yaoxu/start')).status === 503
    checks.workspaceOff503 = (await fetch(base + '/api/yaoxu/workspace', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: 'a'.repeat(43) }) })).status === 503
    checks.staticSnapshot404 = (await fetch(base + '/snapshot.json')).status === 404
    checks.authzDownload404 = (await fetch(base + '/authz.json')).status === 404
    checks.legacyEnter403 = (await fetch(base + '/enter', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status === 403
    checks.legacyData403 = (await fetch(base + '/data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status === 403

    const ptr = JSON.parse(fs.readFileSync(path.join(tmp, 'current.json'), 'utf8'))
    const snap = JSON.parse(fs.readFileSync(path.join(tmp, ptr.file), 'utf8'))
    checks.batchId = ptr.batchId
    checks.dateRange = `${snap.minDate}~${snap.maxDate}`
    checks.peopleCount = Object.keys(snap.people).length
  } finally {
    child.kill('SIGTERM')
    await new Promise(r => { child.once('exit', r); setTimeout(r, 1500) })
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
  const passKeys = Object.keys(checks).filter(k => typeof checks[k] === 'boolean')
  const passed = passKeys.every(k => checks[k] === true)
  const out = { ok: passed, at: new Date().toISOString(), checks }
  fs.writeFileSync(path.join(__dirname, '.official-smoke-result.json'), JSON.stringify(out, null, 2), 'utf8')
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
  process.exit(passed ? 0 : 1)
}
main().catch(e => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(2) })
