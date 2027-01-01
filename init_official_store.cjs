'use strict'
/**
 * 初始化正式候选数据目录与权限库（本机离线执行，输出不含任何已绑定飞书 open_id）
 * 用法：node init_official_store.cjs <sourcePrivateDir> <sourceBackDir> <targetDataDir> [--fresh-authz]
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { buildSnapshotFromCalendar, BatchDataSource, seedRosterIntoStore } = require('./insights_core.cjs')
const { AuthzStore } = require('./authz_store.cjs')

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, file)
}

function csvDates(csvFile) {
  // 解析 CSV 首列「日期」与「平台」列提取已同步日期集合（只读取前两列+平台判断简单正则）
  const txt = fs.readFileSync(csvFile, 'utf8').replace(/^﻿/, '')
  const firstLineEnd = txt.indexOf('\n')
  const header = txt.slice(0, firstLineEnd).split(',').map(s => s.trim())
  const di = header.indexOf('日期')
  const out = new Set()
  const lines = txt.split(/\r?\n/)
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i]
    if (!l) continue
    // 日期均在行首（YYYY-MM-DD 00:00:00 格式）
    const m = l.match(/^\d{4}-\d{2}-\d{2}/)
    if (m) out.add(m[0])
  }
  void di
  return out
}

function main() {
  const [, , srcPrivArg, srcBackArg, targetArg, flag] = process.argv
  if (!srcPrivArg || !srcBackArg || !targetArg) {
    process.stderr.write('Usage: node init_official_store.cjs <sourcePrivateDir> <sourceBackDir> <targetDataDir> [--fresh-authz]\n')
    process.exit(2)
  }
  const srcPriv = path.resolve(srcPrivArg), srcBack = path.resolve(srcBackArg), target = path.resolve(targetArg)
  fs.mkdirSync(path.join(target, 'batches'), { recursive: true })

  const calendarObj = JSON.parse(fs.readFileSync(path.join(srcPriv, 'calendar.json'), 'utf8'))
  const privateJsonObj = JSON.parse(fs.readFileSync(path.join(srcPriv, 'private.json'), 'utf8'))
  const d1 = csvDates(path.join(srcBack, '1.csv')), d2 = csvDates(path.join(srcBack, '2.csv'))
  const syncedDates = [...new Set([...d1, ...d2])].filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()

  const nowIso = new Date(Date.now() + 0).toISOString()
  const batchId = 'b' + new Date().toISOString().replace(/\D/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const snap = buildSnapshotFromCalendar({ calendarObj, privateDir: srcPriv, privateJsonObj, syncedDates, syncedAt: nowIso, batchId })
  const batchRel = path.join('batches', `snapshot-${batchId}.json`)
  atomicWrite(path.join(target, batchRel), JSON.stringify(snap))
  atomicWrite(path.join(target, 'current.json'), JSON.stringify({ batchId, file: batchRel, syncedAt: nowIso }))

  // 离线校验批次能完整加载
  const ds = new BatchDataSource({ currentPointerFile: path.join(target, 'current.json'), statusFile: path.join(target, 'sync-status.json') })
  if (!ds.batch || !ds.batch.allUids.size) throw new Error('批次加载校验失败')

  const authzFile = path.join(target, 'authz.json')
  if (flag === '--fresh-authz' && fs.existsSync(authzFile)) {
    fs.copyFileSync(authzFile, authzFile + '.bak.' + Date.now())
    fs.unlinkSync(authzFile)
  }
  const store = new AuthzStore({ file: authzFile })
  const seed = seedRosterIntoStore(store, ds.batch, { includeStaffDrafts: true })
  const boot = store.ensureBootstrapAdmin()
  let codeFile = ''
  if (boot.code) {
    codeFile = path.join(target, 'bootstrap-admin-code.local')
    fs.writeFileSync(codeFile, boot.code + '\n', { encoding: 'utf8', mode: 0o600 })
  }
  atomicWrite(path.join(target, 'sync-status.json'), JSON.stringify({ ok: true, syncedAt: nowIso, batchId, maxDate: ds.batch.maxDate, source: 'initial-local-snapshot' }))

  process.stdout.write(JSON.stringify({
    ok: true, target, batchId, maxDate: ds.batch.maxDate, minDate: ds.batch.minDate,
    peopleCount: Object.keys(ds.batch.people).length, seed,
    summary: store.summaryByRole().totals,
    bootstrapClaimed: !!boot.alreadyClaimed,
    codeFile: codeFile || '(认领码已在此前生成或已被认领，未重新打印)',
  }, null, 2) + '\n')
}

if (require.main === module) main()
module.exports = { atomicWrite, csvDates }
