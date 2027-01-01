#!/usr/bin/env node
'use strict'
/**
 * 直播洞察看板 · 正式源定时同步与原子批次切换（本机执行，供每日定时任务调用）
 *
 * 流程：
 * 1. 在全新暂存目录拉取飞书源表（流水/场观/花名册/化妆/调试/签到/报名），不触碰本地工作台 real-data。
 * 2. 在暂存目录执行 service_history.py 与 calendar_data.py 生成新的 private.json 与 calendar.json。
 * 3. 构建服务端只读快照（快照不依赖浏览器解密，服务端按会话与权限裁剪后下发），先离线完整校验。
 * 4. 校验规则：minDate<=maxDate、快照字段完整、覆盖最大日期 maxDate 绝不回退、收录主播数与归档服务记录数不得骤降超 50%。
 * 5. 校验全部通过后，先原子写入批次文件，再原子替换 current.json 指针，最后更新 sync-status.json(ok=true)，
 *    并按最新运营标签幂等补充新出现的运营档案（新档案默认未绑定，需走正常绑定审批）。
 * 6. 任一步骤失败：绝不改动 current.json 与旧批次文件（保留上次成功数据），只原子更新 sync-status.json(ok=false)，
 *    服务端 maintenance 视图与页面顶部随即显示「延迟 · 上次成功同步时间」，不把旧记录冒充当日。
 */
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { buildSnapshotFromCalendar, BatchDataSource, seedRosterIntoStore } = require('./insights_core.cjs')
const { AuthzStore } = require('./authz_store.cjs')
const { atomicWrite, csvDates } = require('./init_official_store.cjs')

function sanitizeErr(e) {
  const raw = String((e && e.message) || e || '未知同步错误')
    .replace(/https?:\/\/\S+/g, '[URL省略]')
    .replace(/[A-Za-z0-9_-]{28,}/g, '[标识省略]')
  const lines = raw.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean)
  // 保留 traceback 末尾的真正异常行（避免只截到文件行号而丢失原因）
  const tail = lines.slice(-3).join(' | ')
  return tail.slice(-320)
}

function parseArgs(argv) {
  const out = { target: '', dryRun: false, fromLocal: null }
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--target') out.target = argv[++i]
    else if (argv[i] === '--dry-run') out.dryRun = true
    else if (argv[i] === '--from-local') out.fromLocal = [argv[++i], argv[++i]]
  }
  out.target = path.resolve(out.target || path.join(__dirname, '..', 'real-data', 'official-store'))
  return out
}

function pullToStaging(codeDir, realDataDir, stagingRoot) {
  const stagingPriv = path.join(stagingRoot, 'private')
  const stagingBack = path.join(stagingRoot, 'backend')
  fs.mkdirSync(stagingPriv, { recursive: true })
  fs.mkdirSync(stagingBack, { recursive: true })
  // lark-cli --output 仅允许当前工作目录、系统临时目录或账户 files 目录：必须使用系统临时目录
  const tmpNdjson = path.join(os.tmpdir(), `li-sync-pull-${process.pid}-${Date.now()}.ndjson`)
  const errFile = path.join(stagingRoot, 'sync-error.txt')
  const pyBootstrap = [
    'import sys, subprocess, pathlib',
    `code_dir = pathlib.Path(sys.argv[1])`,
    `real_data = pathlib.Path(sys.argv[2])`,
    `sys.path.insert(0, str(real_data))`,
    `sys.path.insert(0, str(code_dir))`,
    'import export_real as er',
    `er.PRIV = pathlib.Path(sys.argv[3])`,
    `er.BACK = pathlib.Path(sys.argv[4])`,
    `er.TMP = pathlib.Path(sys.argv[5])`,
    `er.NODE = sys.argv[6]`,
    'import time',
    'orig_call = er.call',
    'def robust_call(args):',
    '    last = None',
    '    for attempt in range(3):',
    '        try: return orig_call(args)',
    '        except Exception as ex:',
    '            last = ex; time.sleep(3 * (attempt + 1))',
    '    raise last',
    'er.call = robust_call',
    'try:',
    '    er.main()',
    `    sp1 = subprocess.run([sys.executable, str(code_dir/'service_history.py'), sys.argv[3], sys.argv[4]], cwd=str(code_dir), capture_output=True, text=True, encoding='utf8')`,
    '    if sp1.returncode != 0: raise RuntimeError("service_history failed: " + (sp1.stdout[-300:]+sp1.stderr[-300:]))',
    `    sp2 = subprocess.run([sys.executable, str(code_dir/'calendar_data.py'), sys.argv[3], sys.argv[4]], cwd=str(code_dir), capture_output=True, text=True, encoding='utf8')`,
    '    if sp2.returncode != 0: raise RuntimeError("calendar_data failed: " + (sp2.stdout[-300:]+sp2.stderr[-300:]))',
    'except Exception as ex:',
    `    pathlib.Path(sys.argv[7]).write_text(str(ex), encoding='utf-8')`,
    '    raise SystemExit(1)',
    'print("staging build ok")',
  ].join('\n')
  const pythonExe = process.env.PYTHON_EXE || 'python'
  const r = spawnSync(pythonExe, ['-c', pyBootstrap, codeDir, realDataDir, stagingPriv, stagingBack, tmpNdjson, process.execPath, errFile], {
    cwd: codeDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 20 * 60 * 1000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  })
  if (r.error) throw r.error
  try { fs.rmSync(tmpNdjson, { force: true }) } catch {}
  try { fs.rmSync(tmpNdjson.replace(/\.ndjson$/, '.manifest.json'), { force: true }) } catch {}
  if (r.status !== 0) {
    let detail = ''
    try { detail = fs.readFileSync(errFile, 'utf8') } catch {}
    const mj = detail.match(/"message"\s*:\s*"([^"]{1,240})"/)
    if (mj) detail = mj[1]
    if (!detail) detail = String(r.stderr || '')
    try {
      fs.mkdirSync(path.join(realDataDir, 'official-staging'), { recursive: true })
      fs.writeFileSync(path.join(realDataDir, 'official-staging', 'last-error.log'), errText.replace(/[A-Za-z0-9_-]{32,}/g, '[TOKEN]'), { mode: 0o600 })
    } catch {}
    const errLines = errText.split(/[\r\n]+/).filter(l => l.trim() && !/^\s*(File |\^|~|Traceback|\{|\})/.test(l))
    throw new Error('飞书拉取或暂存构建失败（退出码 ' + r.status + '）：' + sanitizeErr(errLines.slice(-3).join(' | ') || String(r.stdout || '').slice(-200)))
  }
  return { stagingPriv, stagingBack }
}

function runSync(args) {
  const target = args.target
  const statusFile = path.join(target, 'sync-status.json')
  const pointerFile = path.join(target, 'current.json')
  const attemptedAt = new Date().toISOString()
  const codeDir = __dirname
  const workspaceRoot = path.resolve(codeDir, '..')
  const realDataDir = path.join(workspaceRoot, 'real-data')

  const batchesDir = path.join(target, 'batches')
  fs.mkdirSync(batchesDir, { recursive: true })

  let stagingRoot = null
  try {
    let srcPriv, srcBack
    if (args.fromLocal) {
      srcPriv = path.resolve(args.fromLocal[0]); srcBack = path.resolve(args.fromLocal[1])
    } else {
      const stagingBase = path.join(realDataDir, 'official-staging')
      fs.mkdirSync(stagingBase, { recursive: true })
      stagingRoot = path.join(stagingBase, 'run-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'))
      const p = pullToStaging(codeDir, realDataDir, stagingRoot)
      srcPriv = p.stagingPriv; srcBack = p.stagingBack
    }

    const calendarObj = JSON.parse(fs.readFileSync(path.join(srcPriv, 'calendar.json'), 'utf8'))
    const privateJsonObj = JSON.parse(fs.readFileSync(path.join(srcPriv, 'private.json'), 'utf8'))
    const syncedDates = [...new Set([...csvDates(path.join(srcBack, '1.csv')), ...csvDates(path.join(srcBack, '2.csv'))])].sort()
    const batchId = 'b' + new Date().toISOString().replace(/\D/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
    const snap = buildSnapshotFromCalendar({ calendarObj, privateDir: srcPriv, privateJsonObj, syncedDates, syncedAt: attemptedAt, batchId })

    // 写新批次文件（先写临时文件再 rename，永不覆盖旧批次）
    const batchRel = path.join('batches', `snapshot-${batchId}.json`)
    const batchAbs = path.join(target, batchRel)
    atomicWrite(batchAbs, JSON.stringify(snap))

    // 使用正式加载器做完整离线校验（失败抛错，不会触碰 current.json）
    const testDs = new BatchDataSource({ currentPointerFile: path.join(batchesDir, '.nonexistent'), snapshotFile: batchAbs, statusFile })
    // 与当前生效批次对比防回退/防骤减
    if (fs.existsSync(pointerFile)) {
      const curDs = new BatchDataSource({ currentPointerFile: pointerFile, statusFile })
      const next = testDs.batch, prev = curDs.batch
      if (next.maxDate < prev.maxDate) throw new Error(`数据日期回退保护：新批次 ${next.maxDate} < 当前批次 ${prev.maxDate}`)
      if (next.allUids.size < prev.allUids.size * 0.5) throw new Error(`收录主播数骤降保护：${next.allUids.size} < 当前 ${prev.allUids.size} 的 50%`)
      if (next.serviceRows.length < prev.serviceRows.length * 0.5) throw new Error(`服务记录骤降保护：${next.serviceRows.length} < 当前 ${prev.serviceRows.length} 的 50%`)
    }

    if (args.dryRun) {
      return { ok: true, dryRun: true, batchId, maxDate: testDs.batch.maxDate, peopleCount: testDs.batch.allUids.size, switched: false }
    }

    // 原子切换指针 + 更新同步状态
    atomicWrite(pointerFile, JSON.stringify({ batchId, file: batchRel, syncedAt: attemptedAt }))
    atomicWrite(statusFile, JSON.stringify({ ok: true, syncedAt: attemptedAt, batchId, maxDate: testDs.batch.maxDate, source: args.fromLocal ? 'manual-local' : 'feishu-scheduled' }))

    // 幂等补充新出现的运营档案（不动已有员工配置和绑定关系）
    let seedResult = null, seedError = ''
    try {
      const storeFile = args.authzFile ? path.resolve(args.authzFile) : path.join(target, 'authz.json')
      if (fs.existsSync(storeFile)) {
        const store = new AuthzStore({ file: storeFile })
        seedResult = seedRosterIntoStore(store, testDs.batch, { includeStaffDrafts: false, actor: 'sync-roster' })
      }
    } catch (se) { seedError = sanitizeErr(se).slice(0, 120) } // 名册补充失败不影响已校验业务批次的生效

    // 成功后清理暂存目录（仅当本次新建了暂存目录时）
    if (stagingRoot && fs.existsSync(stagingRoot)) {
      try { fs.rmSync(stagingRoot, { recursive: true, force: true }) } catch {}
    }
    return { ok: true, switched: true, batchId, maxDate: testDs.batch.maxDate, peopleCount: testDs.batch.allUids.size, seed: seedResult, seedError }
  } catch (e) {
    const summary = sanitizeErr(e)
    if (!args.dryRun) {
      try { atomicWrite(statusFile, JSON.stringify({ ok: false, attemptedAt, errorSummary: summary })) } catch {}
    }
    if (stagingRoot && fs.existsSync(stagingRoot)) {
      try { fs.rmSync(stagingRoot, { recursive: true, force: true }) } catch {}
    }
    return { ok: false, switched: false, attemptedAt, error: summary }
  }
}

if (require.main === module) {
  const res = runSync(parseArgs(process.argv))
  process.stdout.write(JSON.stringify(res) + '\n')
  process.exit(res.ok ? 0 : 1)
}
module.exports = { runSync, pullToStaging }
