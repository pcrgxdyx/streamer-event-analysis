'use strict'
/**
 * 直播洞察看板 · 统一授权数据与聚合引擎
 * 供两处调用同一权限函数与同一聚合实现（确保同一身份、日期、范围结果一致）：
 *   A. 心光工作台 V2 接口 /api/yaoxu/workspace（非金额聚合白名单：metrics / replay / reports / maintenance）
 *   B. 本站正式工作台页面接口 /api/me/dashboard（同源聚合 + 按角色授权的复盘扩展，不含未授权明细/金额/备注）
 *
 * 铁律：先用员工角色与数据范围过滤可见记录和字段，再计算任何汇总、均值、趋势或对比；
 *       绝不使用客户端传入的 role/op/scope/open_id 扩权；未同步日期不补零、不计入日均分母。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const NOTE_FORBID_RE = /(https?:\/\/|www\.|<\s*\/?\s*[a-zA-Z]|1[3-9]\d{9}|[A-Za-z0-9_-]{32,})/
const ALLOWED_VIEWS = ['metrics', 'replay', 'reports', 'maintenance']
const ROW_KEYS = ['view', 'title', 'date', 'value', 'unit', 'note', 'state']

const MIN_GROUP_PEOPLE = 3        // 小样本抑制：涉及小组汇总对比时至少覆盖 3 个主播
const MIN_GROUP_PERSON_TIMES = 5  // 且窗口内有效开播人次至少 5
const STALE_HOURS = 26            // 每日 09:30 同步，超过 26 小时无成功批次视为同步延迟

const NON_PERSONAL_EXACT = new Set(['总后台', '现厂（总）', '现厂(总)', '松江（总）', '松江(总)', '#N/A', '未登记', '-'])
function isPersonalOp(op) {
  if (!op || NON_PERSONAL_EXACT.has(op)) return false
  if (/[（(]\s*总\s*[)）]/.test(op)) return false
  return true
}
function ident(x) {
  x = String(x || '').trim().replace(/\.0+$/, '')
  return /^[0-9]+$/.test(x) && parseInt(x, 10) > 0 ? String(parseInt(x, 10)) : ''
}
function isDateStr(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false
  const t = Date.parse(s + 'T00:00:00Z')
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s
}
function shiftDay(d, n) { return new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10) }
function dateList(a, b) {
  const out = []
  for (let t = Date.parse(a + 'T00:00:00Z'), e = Date.parse(b + 'T00:00:00Z'); t <= e; t += 86400000) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}
function round2(v) { return v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100 }
function isPlainObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v) }

// 将任意 ISO 时间转为北京时间 ISO8601 字符串（+08:00）
function toBeijingIso(input) {
  const ms = Date.parse(input)
  if (!Number.isFinite(ms)) return null
  const bj = new Date(ms + 8 * 3600 * 1000)
  return bj.toISOString().slice(0, 19) + '+08:00'
}
function toBeijingText(input) {
  const iso = toBeijingIso(input)
  return iso ? iso.slice(0, 10) + ' ' + iso.slice(11, 19) + '（北京时间）' : '未知'
}
function cleanNote(s, max = 180) {
  s = String(s || '').replace(/[\r\n]+/g, ' ').trim()
  if (NOTE_FORBID_RE.test(s)) s = s.replace(/(https?:\/\/|www\.)\S+/g, '（链接已省略）').replace(/[A-Za-z0-9_-]{32,}/g, '（标识已省略）')
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}
function makeRow(obj) {
  const r = {}
  for (const k of ROW_KEYS) if (obj[k] !== undefined) r[k] = obj[k]
  if (typeof r.value === 'number' && !Number.isFinite(r.value)) r.value = null
  return r
}

// ---------- 从本地花名册构建最新运营归属（与 overview.cjs 相同分页顺序与覆盖规则） ----------
function loadRosterFromDir(privateDir) {
  const opMap = new Map(), nickMap = new Map()
  const files = fs.readdirSync(privateDir).filter(f => /^roster\d*\.ndjson$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(privateDir, f), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      let r; try { r = JSON.parse(line) } catch { continue }
      const u = ident(r['主播编号'])
      if (!u) continue
      let op = r['运营']
      if (Array.isArray(op)) op = op.join('、')
      else if (op && typeof op === 'object') op = op.text || op.name || ''
      op = String(op == null ? '' : op).trim()
      let nick = r['主播昵称'] || r['昵称']
      if (nick && typeof nick === 'object') nick = nick.text || ''
      nick = String(nick == null ? '' : nick).trim()
      if (nick && !nick.startsWith('#')) nickMap.set(u, nick)
      if (op) opMap.set(u, op)
    }
  }
  return { opMap, nickMap }
}

// ---------- 快照构建与严格校验（服务端只读快照，含必要最小字段） ----------
function buildSnapshotFromCalendar({ calendarObj, privateDir, privateJsonObj, syncedDates, syncedAt, batchId }) {
  const { opMap, nickMap } = loadRosterFromDir(privateDir)
  const roster = []
  for (const [u, op] of opMap.entries()) roster.push([u, op, nickMap.get(u) || (calendarObj.people[u] && calendarObj.people[u].nickname) || ''])
  let minDate = '', maxDate = ''
  const synced = new Set(Array.isArray(syncedDates) ? syncedDates : [])
  for (const [u, p] of Object.entries(calendarObj.people)) {
    for (const d of Object.keys(p.days || {})) {
      if (!isDateStr(d)) continue
      if (synced.size) synced.add(d) // 以源表实际出现日期为准
      if (!minDate || d < minDate) minDate = d
      if (!maxDate || d > maxDate) maxDate = d
    }
  }
  const finalSyncedDates = synced.size ? [...synced].filter(isDateStr).sort() : dateList(minDate, maxDate)
  if (!minDate) { minDate = finalSyncedDates[0] || ''; maxDate = finalSyncedDates.at(-1) || '' }
  return {
    version: 1,
    batchId: batchId || crypto.randomBytes(6).toString('hex'),
    syncedAt,
    minDate,
    maxDate,
    syncedDates: finalSyncedDates,
    metrics: calendarObj.metrics,
    people: calendarObj.people,
    roster,
    serviceRows: (privateJsonObj && Array.isArray(privateJsonObj.rows) ? privateJsonObj.rows : []).map(r => ({
      id: r.id, host: r.host, kind: r.kind, date: r.date, time: r.time || '', person: r.person || '未登记',
      style: r.style || '', end: r.end || '', slot: r.slot || '', photos: Number(r.photos || 0), reason: r.reason || '', files: r.files || [],
    })),
  }
}

function prepareBatch(raw, { statusMeta = null, nowMs = Date.now() } = {}) {
  if (!isPlainObj(raw) || raw.version !== 1 || typeof raw.batchId !== 'string') throw new Error('快照版本或批次号无效')
  if (typeof raw.syncedAt !== 'string' || !Number.isFinite(Date.parse(raw.syncedAt))) throw new Error('快照缺少有效同步时间')
  if (!isDateStr(raw.minDate) || !isDateStr(raw.maxDate) || raw.minDate > raw.maxDate) throw new Error('快照覆盖日期非法')
  if (!Array.isArray(raw.metrics) || !isPlainObj(raw.people) || !Array.isArray(raw.roster) || !Array.isArray(raw.serviceRows)) throw new Error('快照主体缺失')
  const syncedSet = new Set(Array.isArray(raw.syncedDates) && raw.syncedDates.length ? raw.syncedDates.filter(isDateStr) : dateList(raw.minDate, raw.maxDate))
  const idxView = raw.metrics.indexOf('场观'), idxDur = raw.metrics.indexOf('有效开播时长(小时)'), idxRev = raw.metrics.indexOf('直播流水')
  if (idxView < 0 || idxDur < 0) throw new Error('快照指标列缺少场观或有效开播时长')

  const people = {}
  for (const [u, p] of Object.entries(raw.people)) {
    if (!isPlainObj(p) || !isPlainObj(p.days)) continue
    // 只保留非权限计算必需的 days/nickname（剥离 lessons 学员考勤与 notes 等敏感详情，按角色需要再单独裁剪）
    people[u] = { nickname: typeof p.nickname === 'string' ? p.nickname : '', days: p.days }
  }

  const opMap = new Map(), nickMap = new Map()
  for (const item of raw.roster) {
    if (!Array.isArray(item) || item.length < 2) continue
    const u = ident(item[0])
    if (!u) continue
    if (item[1]) opMap.set(u, String(item[1]))
    if (item[2]) nickMap.set(u, String(item[2]))
  }

  const rowsByHost = new Map(), rowsByStaff = new Map()
  for (const r of raw.serviceRows) {
    if (!r || !isDateStr(String(r.date || '').slice(0, 10))) continue
    const h = String(r.host || '')
    if (!rowsByHost.has(h)) rowsByHost.set(h, [])
    rowsByHost.get(h).push(r)
    const sk = (r.kind || '') + '|' + (r.person || '')
    if (!rowsByStaff.has(sk)) rowsByStaff.set(sk, [])
    rowsByStaff.get(sk).push(r)
  }

  const syncMs = Date.parse(raw.syncedAt)
  const ageHours = (nowMs - syncMs) / 3600000
  let syncState = '正常'
  const extraNotes = []
  if (statusMeta && statusMeta.ok === false) {
    syncState = '延迟'
    extraNotes.push('最近一次同步失败（已保留上次成功数据）' + (statusMeta.attemptedAt ? '，尝试时间 ' + toBeijingText(statusMeta.attemptedAt) : ''))
  } else if (ageHours > STALE_HOURS) {
    syncState = '延迟'
    extraNotes.push('距上次成功同步已超过 ' + STALE_HOURS + ' 小时，数据非当日最新')
  }
  const syncNote = cleanNote(
    (extraNotes.length ? extraNotes.join('；') + '；' : '') +
    `覆盖日期 ${raw.minDate} 至 ${raw.maxDate}；最近成功同步 ${toBeijingText(raw.syncedAt)}；北京时间口径；统计范围仅限服务档案内主播，非全公司口径。`,
    175
  )

  return {
    batchId: raw.batchId,
    syncedAt: toBeijingIso(raw.syncedAt),
    syncMs,
    minDate: raw.minDate,
    maxDate: raw.maxDate,
    syncedDates: syncedSet,
    metrics: raw.metrics,
    idxView, idxDur, idxRev,
    people,
    opMap,
    nickMap,
    serviceRows: raw.serviceRows,
    rowsByHost,
    rowsByStaff,
    allUids: new Set(Object.keys(people)),
    maintenance: { state: syncState, note: syncNote, lastSuccessAt: toBeijingIso(raw.syncedAt), lastSyncOk: !(statusMeta && statusMeta.ok === false) },
  }
}

// BatchDataSource：支持指针文件原子切换批次；新批次先完整校验（含 maxDate 不回退）再整体替换引用
class BatchDataSource {
  constructor({ snapshotFile = '', currentPointerFile = '', statusFile = '', nowFn = () => Date.now() } = {}) {
    this.snapshotFile = snapshotFile
    this.currentPointerFile = currentPointerFile
    this.statusFile = statusFile
    this.now = nowFn
    this.batch = null
    this._ptrMtime = 0
    this._lastStatusMtime = 0
    this.reload(true)
  }
  // 每次请求前轻量检查指针与同步状态文件 mtime：仅变更时重读快照并原子替换引用；异常时保留旧批次
  maybeReload() {
    try {
      const ptrStat = this.currentPointerFile && fs.existsSync(this.currentPointerFile) ? fs.statSync(this.currentPointerFile) : null
      const stPath = this.statusFile
      const stStat = stPath && fs.existsSync(stPath) ? fs.statSync(stPath) : null
      const pm = ptrStat ? ptrStat.mtimeMs : 0, sm = stStat ? stStat.mtimeMs : 0
      if (pm !== this._ptrMtime || sm !== this._lastStatusMtime) {
        const r = this.reload(false)
        this._ptrMtime = pm; this._lastStatusMtime = sm
        return r
      }
    } catch { /* 指针或快照正在原子替换瞬间读取失败：保持当前批次，下次请求再试 */ }
    return { switched: false }
  }
  _readStatusMeta() {
    if (!this.statusFile || !fs.existsSync(this.statusFile)) return null
    try { return JSON.parse(fs.readFileSync(this.statusFile, 'utf8')) } catch { return null }
  }
  _loadRaw() {
    if (this.currentPointerFile && fs.existsSync(this.currentPointerFile)) {
      const ptr = JSON.parse(fs.readFileSync(this.currentPointerFile, 'utf8'))
      if (!ptr || typeof ptr.file !== 'string') throw new Error('批次指针文件无效')
      const dir = path.dirname(this.currentPointerFile)
      const fp = path.isAbsolute(ptr.file) ? ptr.file : path.resolve(dir, ptr.file)
      return JSON.parse(fs.readFileSync(fp, 'utf8'))
    }
    return JSON.parse(fs.readFileSync(this.snapshotFile, 'utf8'))
  }
  reload(force = false) {
    const raw = this._loadRaw()
    const next = prepareBatch(raw, { statusMeta: this._readStatusMeta(), nowMs: this.now() })
    if (this.currentPointerFile) {
      try { this._ptrMtime = fs.statSync(this.currentPointerFile).mtimeMs } catch {}
    }
    if (!force && this.batch) {
      // 数据新鲜度与规模保护：覆盖最大日期不允许回退；收录主播数不得骤降超过 50%
      if (next.maxDate < this.batch.maxDate) return { switched: false, reason: 'max_date_regress' }
      if (Object.keys(next.people).length < Object.keys(this.batch.people).length * 0.5) return { switched: false, reason: 'roster_shrink_guard' }
      if (next.batchId === this.batch.batchId) {
        // 同步失败标记或延迟状态变化时，保留原批次数据内容，仅更新维护状态（实时反映「同步失败保留上次成功数据」）
        this.batch = Object.assign({}, this.batch, { maintenance: next.maintenance })
        return { switched: false, reason: 'same_batch_status_updated' }
      }
    }
    this.batch = next // 单次引用替换，进行中的请求仍持有旧 batch 引用直至完成
    return { switched: true, batchId: next.batchId, maxDate: next.maxDate }
  }
}

// ---------- 统一权限范围解析（与 authz_store 的角色模型对应；心光端与原站共用） ----------
function scopeForEmployee(emp, store, batch) {
  const role = emp.role
  const personalOpMap = batch.opMap
  const allPeopleUids = [...batch.allUids]
  let visibleUids = new Set()
  let scopeLabel = ''
  let canViewServiceRecords = false
  let onlyOwnServiceRecords = false
  let canListHosts = false
  let groupAggregateInfo = null

  const groups = store.s.groups || {}
  const expandOps = (opsList, groupNames) => {
    const s = new Set(opsList || [])
    for (const g of groupNames || []) if (groups[g]) for (const op of groups[g].ops) s.add(op)
    return s
  }

  if (role === 'admin') {
    visibleUids = new Set(allPeopleUids)
    scopeLabel = '管理员全量授权范围（服务档案口径）'
    canViewServiceRecords = true; canListHosts = true
  } else if (role === 'operator') {
    const me = emp.staffName || ''
    for (const u of allPeopleUids) if (me && personalOpMap.get(u) === me) visibleUids.add(u)
    scopeLabel = '本人当前负责主播复盘'
    canViewServiceRecords = true; canListHosts = true
    // 小组聚合（仅非金额聚合数字，不返回其他运营名下任何明细）
    const gn = (emp.groupNames || [])[0]
    if (emp.groupAggregate && gn && groups[gn]) {
      const ops = new Set(groups[gn].ops)
      const guids = new Set()
      for (const u of allPeopleUids) if (ops.has(personalOpMap.get(u))) guids.add(u)
      for (const d of emp.hostDeny || []) guids.delete(String(d))
      groupAggregateInfo = { name: gn, uids: guids }
    }
  } else if (role === 'lead' || role === 'viewer') {
    if (emp.scopeAll) visibleUids = new Set(allPeopleUids)
    else {
      const ops = expandOps(emp.scopeOps, emp.groupNames)
      if (ops.has('*')) visibleUids = new Set(allPeopleUids)
      else for (const u of allPeopleUids) if (ops.has(personalOpMap.get(u))) visibleUids.add(u)
    }
    scopeLabel = role === 'lead' ? '授权团队/小组复盘范围' : '管理层授权聚合范围（只读）'
    canViewServiceRecords = role === 'lead'
    canListHosts = role === 'lead'
  } else if (role === 'staff') {
    const kinds = emp.staffKind === 'artist' ? ['化妆'] : emp.staffKind === 'tuner' ? ['调试'] : ['化妆', '调试']
    for (const k of kinds) {
      const list = batch.rowsByStaff.get(k + '|' + (emp.staffName || '')) || []
      for (const r of list) if (batch.allUids.has(String(r.host))) visibleUids.add(String(r.host))
    }
    scopeLabel = '本人服务对象非金额复盘'
    canViewServiceRecords = true; onlyOwnServiceRecords = true; canListHosts = false
  } else if (role === 'streamer') {
    if (emp.hostCode && batch.allUids.has(String(emp.hostCode))) visibleUids.add(String(emp.hostCode))
    scopeLabel = '仅本人直播复盘（仅原站）'
    canViewServiceRecords = true; onlyOwnServiceRecords = false; canListHosts = true
  } else {
    return { role: 'unknown', status: 'forbidden', reason: 'unknown_role' }
  }

  for (const h of emp.hostAllow || []) if (batch.allUids.has(String(h)) && role !== 'staff') visibleUids.add(String(h))
  for (const h of emp.hostDeny || []) visibleUids.delete(String(h))

  const perms = emp.perms || {}
  return {
    empId: emp.id,
    role,
    status: 'active',
    visibleUids,
    scopeLabel,
    canAdmin: role === 'admin',
    canWorkspace: ['admin', 'viewer', 'lead', 'operator'].includes(role), // 首期心光端仅开放管理员/只读/负责人/运营，师傅与主播拒绝
    canListHosts,
    canViewServiceRecords,
    onlyOwnServiceRecords,
    canViewRevenue: role !== 'staff' && role !== 'viewer' && role !== 'streamer' ? perms.revenue === true : (role === 'admin' || role === 'streamer' ? perms.revenue === true : false),
    canViewNotes: role === 'admin' ? true : perms.notes === true,
    canViewPhotos: role === 'admin' ? true : perms.photos === true,
    canExport: false,
    groupAggregateInfo,
  }
}

// ---------- 窗口聚合核心（只基于已过滤的 uids 集合与已同步日期计算） ----------
function computeWindowMetrics(uidsIterable, batch, date, days) {
  const dStart = shiftDay(date, -(days - 1))
  const prevEnd = shiftDay(dStart, -1), prevStart = shiftDay(prevEnd, -(days - 1))

  const computeSlice = (start, end) => {
    const allDays = dateList(start, end)
    const syncedDaysList = allDays.filter(d => batch.syncedDates.has(d))
    const unsyncedDaysList = allDays.filter(d => !batch.syncedDates.has(d))
    const uids = uidsIterable instanceof Set ? [...uidsIterable] : uidsIterable
    const daily = []
    let liveSum = 0, viewSum = 0, durSum = 0, personTimes = 0
    for (const d of syncedDaysList) {
      let live = 0, view = 0, dur = 0
      for (const u of uids) {
        const p = batch.people[u]
        if (!p) continue
        const r = p.days[d]
        if (!r) continue
        const durV = Number(r[batch.idxDur]) || 0
        if (durV > 0) { live++; dur += durV; view += Number(r[batch.idxView]) || 0 }
      }
      liveSum += live; viewSum += view; durSum += dur; personTimes += live
      daily.push({ date: d, live, view, durSum: round2(dur), avgDur: live > 0 ? dur / live : null })
    }
    return {
      start, end,
      syncedDays: syncedDaysList.length,
      unsyncedDays: unsyncedDaysList.length,
      unsyncedDatesSample: unsyncedDaysList.slice(0, 5),
      liveSum, viewSum, durSum, personTimes,
      dailyLiveAvg: syncedDaysList.length > 0 ? liveSum / syncedDaysList.length : null,
      dailyViewAvg: syncedDaysList.length > 0 ? viewSum / syncedDaysList.length : null,
      weightedAvgDur: personTimes > 0 ? durSum / personTimes : null, // 分母 = 有效开播人次
      uniqueHostsCovered: uids.length,
      daily,
    }
  }
  return { current: computeSlice(dStart, date), prev: computeSlice(prevStart, prevEnd), dStart, prevStart, prevEnd }
}

function pctChange(curV, prevV) {
  if (curV == null || prevV == null || prevV === 0 || !Number.isFinite(prevV) || prevV < 0) return null
  return round2((curV / prevV - 1) * 100)
}

// ---------- 心光 V2 / 原站同源聚合视图（严格非金额、白名单字段） ----------
function buildWorkspaceRows({ scopeInfo, batch, date, days }) {
  const { current: cur, prev, prevStart, prevEnd } = computeWindowMetrics(scopeInfo.visibleUids, batch, date, days)
  const scopeText = (scopeInfo.scopeLabel + '·授权聚合').slice(0, 48)
  const rows = []
  const daysNote = `窗口 ${cur.start}~${cur.end}，已同步 ${cur.syncedDays} 天` + (cur.unsyncedDays ? `（${cur.unsyncedDays} 天未同步未计入，未补零）` : '')

  rows.push(makeRow({
    view: 'metrics', title: '日均有效开播人数', date,
    value: cur.dailyLiveAvg != null ? round2(cur.dailyLiveAvg) : null, unit: '人',
    note: cleanNote(daysNote + '；分子为各日时长>0人数之和，分母为已同步天数' + (cur.dailyLiveAvg == null ? '；无已同步数据不给数值' : '')),
  }))
  rows.push(makeRow({
    view: 'metrics', title: '日均场观', date,
    value: cur.dailyViewAvg != null ? round2(cur.dailyViewAvg) : null, unit: '人次',
    note: cleanNote(daysNote + '；统计有效开播主播的场观合计'),
  }))
  rows.push(makeRow({
    view: 'metrics', title: '人均开播时长', date,
    value: cur.weightedAvgDur != null ? round2(cur.weightedAvgDur) : null, unit: '小时',
    note: cur.personTimes > 0
      ? cleanNote(`周期加权口径：窗口总有效时长÷有效开播人次（分母共 ${cur.personTimes} 人次），非简单日均平均`)
      : cleanNote('窗口内有效开播人次为 0 或无已同步数据，分母为零不计算人均时长'),
  }))
  rows.push(makeRow({
    view: 'metrics', title: '有效开播人次', date,
    value: cur.personTimes, unit: '人次',
    note: cleanNote('窗口内各已同步日时长>0人数累加（人次非去重人数），即人均时长的计算分母'),
  }))

  // replay：仅对已同步日期输出趋势行；缺同步日不补零
  for (const d of cur.daily) {
    rows.push(makeRow({ view: 'replay', title: '有效开播人数', date: d.date, value: d.live, unit: '人', note: '当日时长>0去重人数' }))
    rows.push(makeRow({ view: 'replay', title: '总场观', date: d.date, value: d.view, unit: '人次', note: '当日有效开播主播场观合计' }))
    rows.push(makeRow({ view: 'replay', title: '人均开播时长', date: d.date, value: d.avgDur != null ? round2(d.avgDur) : null, unit: '小时', note: d.live > 0 ? '当日总时长÷当日开播人数' : '当日开播为0，分母为零不编数' }))
  }

  // reports：同口径周期比较（基期已同步天数>0 且基期值>0 才计算，否则 null）
  const baseNote = `上期 ${prevStart}~${prevEnd}（已同步 ${prev.syncedDays} 天），本期已同步 ${cur.syncedDays} 天`
  const noBase = prev.syncedDays === 0 || cur.syncedDays === 0
  const liveChg = pctChange(cur.dailyLiveAvg, prev.dailyLiveAvg)
  const viewChg = pctChange(cur.dailyViewAvg, prev.dailyViewAvg)
  const durChg = pctChange(cur.weightedAvgDur, prev.weightedAvgDur)
  rows.push(makeRow({
    view: 'reports', title: '有效开播人数周期变化', date, value: liveChg, unit: '%',
    note: cleanNote(noBase || prev.dailyLiveAvg === 0 ? baseNote + '；基期无已同步数据或为0，不编变化率' : baseNote + '；日均有效开播人数之比-1'),
  }))
  rows.push(makeRow({
    view: 'reports', title: '日均场观周期变化', date, value: viewChg, unit: '%',
    note: cleanNote(noBase || prev.dailyViewAvg === 0 ? baseNote + '；基期无已同步数据或为0，不编变化率' : baseNote + '；日均场观之比-1'),
  }))
  rows.push(makeRow({
    view: 'reports', title: '人均开播时长周期变化', date, value: durChg, unit: '%',
    note: cleanNote(noBase || !prev.weightedAvgDur ? baseNote + '；基期人均时长为空或为0，不编变化率' : baseNote + '；两期加权人均时长之比-1'),
  }))

  // 小组非金额聚合（经负责人授权配置才开启；带小样本抑制，且绝不输出成员姓名/编号）
  if (scopeInfo.groupAggregateInfo) {
    const g = scopeInfo.groupAggregateInfo
    const gm = computeWindowMetrics(g.uids, batch, date, days).current
    const okSample = g.uids.size >= MIN_GROUP_PEOPLE && gm.personTimes >= MIN_GROUP_PERSON_TIMES
    rows.push(makeRow({
      view: 'reports', title: '所属小组日均有效开播', date,
      value: okSample && gm.dailyLiveAvg != null ? round2(gm.dailyLiveAvg) : null, unit: '人',
      note: cleanNote(okSample
        ? `所属授权小组非金额聚合（仅汇总数字，不含成员明细；窗口已同步 ${gm.syncedDays} 天）`
        : `小样本已抑制（需小组覆盖≥${MIN_GROUP_PEOPLE}人且有效开播人次≥${MIN_GROUP_PERSON_TIMES}人次）`),
    }))
  }

  rows.push(makeRow({ view: 'maintenance', title: '数据同步状态', date: batch.maxDate, state: batch.maintenance.state, note: batch.maintenance.note }))

  const cleanRows = rows.filter(r => ALLOWED_VIEWS.includes(r.view)).map(r => {
    const c = makeRow(r)
    if (c.note) c.note = cleanNote(c.note)
    return c
  })
  const views = ALLOWED_VIEWS.filter(v => cleanRows.some(r => r.view === v))
  return { scopeText, views, rows: cleanRows }
}

function buildWorkspaceResponse({ scopeInfo, batch, date, days, store, limits = null }) {
  const { scopeText, views, rows } = buildWorkspaceRows({ scopeInfo, batch, date, days })
  const result = {
    version: 2,
    module: 'insights',
    date,
    updatedAt: batch.syncedAt, // 已带 +08:00 时区
    scope: scopeText,
    revision: '',
    views,
    sites: [],
    rows,
    actions: [],
    forms: [],
  }
  // revision 绑定权限版本、员工范围指纹、数据批次与查询参数（不含明文 open_id）
  const scopeHash = crypto.createHash('sha256').update(JSON.stringify([...scopeInfo.visibleUids].sort())).digest('hex').slice(0, 16)
  result.revision = crypto.createHash('sha256')
    .update(JSON.stringify([store ? store.s.permVersion : 0, scopeInfo.empId || '', scopeInfo.role, scopeHash, batch.batchId, date, days, scopeInfo.groupAggregateInfo ? scopeInfo.groupAggregateInfo.name : '']))
    .digest('hex').slice(0, 48)

  const maxRows = limits && limits.maxRows ? limits.maxRows : 500
  const maxBytes = limits && limits.maxBytes ? limits.maxBytes : 1024 * 1024
  const serialized = JSON.stringify(result)
  if (rows.length > maxRows || Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw Object.assign(new Error('请求范围过大，超过500行或1MiB上限'), { status: 400, code: 'range_too_large' })
  }
  return result
}

// 匿名模式（默认关闭）：仅全量服务档案内非个人汇总，sites 强制空，不带任何个人字段
function buildAnonWorkspaceResponse({ batch, date, days }) {
  const scopeInfo = { empId: 'anon', role: 'viewer', visibleUids: batch.allUids, scopeLabel: '已批准匿名范围（非个人汇总）', groupAggregateInfo: null }
  const built = buildWorkspaceRows({ scopeInfo, batch, date, days })
  const result = {
    version: 2, module: 'insights', date, updatedAt: batch.syncedAt,
    scope: '服务档案内非个人汇总（匿名模式）'.slice(0, 48),
    revision: crypto.createHash('sha256').update(JSON.stringify([batch.batchId, date, days, 'anon'])).digest('hex').slice(0, 48),
    views: built.views.filter(v => v !== 'reports' || built.rows.some(r => r.view === 'reports')),
    sites: [], rows: built.rows.filter(r => r.view !== 'reports' || r.title.indexOf('小组') < 0),
    actions: [], forms: [],
  }
  const serialized = JSON.stringify(result)
  if (result.rows.length > 500 || Buffer.byteLength(serialized, 'utf8') > 1024 * 1024) {
    throw Object.assign(new Error('范围过大'), { status: 400, code: 'range_too_large' })
  }
  return result
}

// ---------- 服务记录按权限过滤（先裁记录与字段） ----------
function serviceRowsForScope(scopeInfo, emp, batch, dateFrom, dateTo) {
  const out = []
  for (const r of batch.serviceRows) {
    const d = String(r.date || '').slice(0, 10)
    if (dateFrom && d < dateFrom) continue
    if (dateTo && d > dateTo) continue
    const inScope = scopeInfo.onlyOwnServiceRecords
      ? (r.person === emp.staffName && scopeInfo.visibleUids.has(String(r.host)))
      : scopeInfo.visibleUids.has(String(r.host))
    if (!inScope) continue
    const item = {
      id: r.id, host: r.host, kind: r.kind, date: d, time: r.time || '', person: r.person || '未登记',
      style: r.style || '', end: r.end || '', slot: r.slot || '', photoCount: Number(r.photos || 0),
    }
    // 敏感备注 reason 默认剥离；图片 token/files 任何情况下都不下发（图片仅经单独鉴权接口读取）
    if (scopeInfo.canViewNotes && r.reason) item.reason = r.reason
    // 关联同主播本人其他类型服务时，非本人直接服务记录不展示具体师傅姓名的规则（staff 已限制 onlyOwn）
    out.push(item)
  }
  out.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time))
  return out
}

// 单主播服务前后非金额观察对比（前 7 个有效开播日 vs 后 7 个有效开播日，基线样本不足返回 null）
function serviceObservation(e, batch) {
  const p = batch.people[e.host]
  if (!p) return null
  const ds = Object.keys(p.days).filter(d => d < e.date && (Number(p.days[d][batch.idxDur]) || 0) > 0).sort().slice(-7)
  const da = Object.keys(p.days).filter(d => d >= e.date && d <= shiftDay(e.date, 14) && (Number(p.days[d][batch.idxDur]) || 0) > 0).sort().slice(0, 7)
  const mean = (list, idx) => list.length >= 3 ? list.reduce((s, d) => s + (Number(p.days[d][idx]) || 0), 0) / list.length : null
  const vb = mean(ds, batch.idxView), va = mean(da, batch.idxView)
  const db = mean(ds, batch.idxDur), daV = mean(da, batch.idxDur)
  return {
    baseN: ds.length, afterN: da.length,
    viewBefore: round2(vb), viewAfter: round2(va), viewChg: vb > 0 && va != null ? round2(va / vb - 1) : null,
    durBefore: round2(db), durAfter: round2(daV),
  }
}

// ---------- 本站原站页面数据视图（复用 buildWorkspaceRows 保证与心光结果一致） ----------
function buildSiteDashboard(scopeInfo, emp, batch, store, body = {}) {
  const date = isDateStr(body.date) ? body.date : batch.maxDate
  const days = [1, 7, 30].includes(body.days) ? body.days : 7
  // 基础非金额聚合（与心光接口完全一致）
  const core = buildWorkspaceRows({ scopeInfo, batch, date, days })
  const coreObj = buildWorkspaceResponse({ scopeInfo, batch, date, days, store })

  const resp = {
    date, days,
    permVersion: store.s.permVersion,
    batch: { id: batch.batchId, minDate: batch.minDate, maxDate: batch.maxDate, syncedAt: batch.syncedAt, state: batch.maintenance.state, note: batch.maintenance.note },
    scopeLabel: core.scopeText,
    core: { metrics: core.rows.filter(r => r.view === 'metrics'), reports: core.rows.filter(r => r.view === 'reports'), maintenance: core.rows.filter(r => r.view === 'maintenance') },
    workspaceMirror: coreObj, // 与心光 V2 完全同构的响应，便于直接比对一致性
    features: {
      canListHosts: scopeInfo.canListHosts,
      canViewServiceRecords: scopeInfo.canViewServiceRecords,
      canViewPhotos: scopeInfo.canViewPhotos,
      canViewRevenue: scopeInfo.canViewRevenue,
      canAdmin: scopeInfo.canAdmin,
      role: scopeInfo.role,
    },
  }

  // 趋势序列：窗口内全部日期，未同步日标 synced:false（前端折线断开，不补零）
  const dStart = shiftDay(date, -(days - 1))
  const dailyMap = new Map(computeWindowMetrics(scopeInfo.visibleUids, batch, date, days).current.daily.map(d => [d.date, d]))
  resp.trend = dateList(dStart, date).map(d => {
    const hit = dailyMap.get(d)
    return hit ? { date: d, synced: true, live: hit.live, view: hit.view, avgDur: hit.avgDur != null ? round2(hit.avgDur) : null }
      : { date: d, synced: false, live: null, view: null, avgDur: null }
  })

  // 主播列表（仅限可见集合，先过滤再算；分页防止超大响应）
  if (scopeInfo.canListHosts && body.view !== 'metricsOnly') {
    const all = [...scopeInfo.visibleUids].sort()
    const offset = Number.isInteger(body.offset) && body.offset >= 0 ? body.offset : 0
    const limit = Math.min(Math.max(Number(body.limit) || 100, 1), 200)
    const slice = all.slice(offset, offset + limit)
    const showRev = scopeInfo.canViewRevenue === true // 仅已单独授权 revenue 的角色可见（运营默认 false，除非管理员开启）
    resp.hosts = {
      total: all.length, offset, limit,
      items: slice.map(u => {
        const m = computeWindowMetrics([u], batch, date, days).current
        const item = {
          host: u, nickname: batch.people[u].nickname || '',
          opLabel: batch.opMap.get(u) || '未登记',
          liveDays: m.daily.filter(x => x.live > 0).length,
          totalView: m.viewSum, avgViewPerLiveDay: m.liveSum > 0 ? round2(m.viewSum / m.liveSum) : null,
          avgDurPerSession: m.weightedAvgDur != null ? round2(m.weightedAvgDur) : null,
        }
        if (showRev) item.rev = Math.round(m.daily.reduce((s, d) => {
          const r = batch.people[u].days[d.date]
          return s + (r ? Number(r[batch.idxRev] || 0) : 0)
        }, 0))
        return item
      }),
    }
  }

  // 化妆/调试服务记录与复盘对比（负责人明确要求运营可见）
  if (scopeInfo.canViewServiceRecords) {
    const svc = serviceRowsForScope(scopeInfo, emp, batch, dStart, date)
    const limited = svc.slice(0, 300).map(e => ({ ...e, obs: serviceObservation(e, batch) }))
    resp.services = {
      windowFrom: dStart, windowTo: date,
      totalInWindow: svc.length,
      makeupCount: svc.filter(x => x.kind === '化妆').length,
      tuneCount: svc.filter(x => x.kind === '调试').length,
      items: limited,
      truncated: svc.length > 300, // 明示返回上限，不静默截断冒充完整
    }
  }

  return resp
}

// 照片读取权限：只有已授权 photos 的角色，且记录必须属于其可见范围（staff 仅本人直接服务记录）
function canReadPhoto(scopeInfo, emp, batch, recordId, index) {
  if (!scopeInfo.canViewPhotos) return { ok: false, status: 403 }
  const r = batch.serviceRows.find(x => x.id === recordId)
  if (!r) return { ok: false, status: 404 }
  const inScope = scopeInfo.onlyOwnServiceRecords
    ? (r.person === emp.staffName && scopeInfo.visibleUids.has(String(r.host)))
    : scopeInfo.visibleUids.has(String(r.host))
  if (!inScope) return { ok: false, status: 403 }
  const files = Array.isArray(r.files) ? r.files : []
  if (!Number.isInteger(index) || index < 0 || index >= files.length || !files[index]) return { ok: false, status: 404 }
  return { ok: true, row: r }
}

// 按当前名册幂等预分配员工档案（绝不自动绑定飞书身份；运营初始为未绑定状态，师傅花名生成草稿待核验）
function currentPersonalOpsInArchive(batch) {
  const s = new Set()
  for (const u of batch.allUids) {
    const op = batch.opMap.get(u) || ''
    if (isPersonalOp(op)) s.add(op)
  }
  return [...s].sort((a, b) => a.localeCompare(b, 'zh'))
}

function seedRosterIntoStore(store, batch, { includeStaffDrafts = true, actor = 'seed-roster' } = {}) {
  const opLabels = currentPersonalOpsInArchive(batch)
  const existingKeys = new Set(Object.values(store.s.employees).map(e => `${e.role}|${e.staffName}`))
  let createdOps = 0, skippedOps = 0
  for (const op of opLabels) {
    const key = `operator|${op}`
    if (existingKeys.has(key)) { skippedOps++; continue }
    store.addEmployee({ name: op, role: 'operator', staffName: op, staffKind: 'operator', status: 'active' }, actor)
    existingKeys.add(key)
    createdOps++
  }
  let createdStaffDrafts = 0, skippedStaff = 0
  if (includeStaffDrafts) {
    const staffMap = new Map()
    for (const r of batch.serviceRows) {
      const name = String(r.person || '').trim()
      if (!name || name === '未登记' || (r.kind !== '化妆' && r.kind !== '调试')) continue
      const k = r.kind + '|' + name
      staffMap.set(k, (staffMap.get(k) || 0) + 1)
    }
    for (const [k] of staffMap) {
      const [kind, name] = k.split('|')
      const sk = `staff|${name}`
      if (existingKeys.has(sk)) { skippedStaff++; continue }
      store.addEmployee({ name: `${kind}师 · ${name}（待核验）`, role: 'staff', staffName: name, staffKind: kind === '化妆' ? 'artist' : 'tuner', status: 'draft' }, actor)
      existingKeys.add(sk)
      createdStaffDrafts++
    }
  }
  store._audit(actor, 'roster.seed', '-', `按当前名册预分配运营档案：新增${createdOps}、已存在${skippedOps}；师傅待核验草稿：新增${createdStaffDrafts}`)
  store.save()
  return { personalOperatorLabels: opLabels.length, createdOps, skippedOps, createdStaffDrafts, skippedStaff }
}

module.exports = {
  ALLOWED_VIEWS, MIN_GROUP_PEOPLE, MIN_GROUP_PERSON_TIMES,
  isDateStr, shiftDay, toBeijingIso, isPersonalOp,
  loadRosterFromDir, buildSnapshotFromCalendar, prepareBatch, BatchDataSource,
  scopeForEmployee, buildWorkspaceRows, buildWorkspaceResponse, buildAnonWorkspaceResponse,
  buildSiteDashboard, canReadPhoto, seedRosterIntoStore, currentPersonalOpsInArchive,
}
