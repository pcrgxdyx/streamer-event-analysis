'use strict'
// 「运营端 · 团队概览」聚合模块：
// - 只读本地 calendar.json、roster*.ndjson、backend/1.csv、backend/2.csv，不请求外部接口。
// - 非已收录主播的日指标严格复刻 calendar_data.py 规则：同 (主播,日期) 仅保留完全一致行，冲突行剔除该天。
// - 换妆/换调试/观察期口径与 panorama.cjs / 直播日历一致（同日取最后一条有效记录，调试剔除「同日后续已替换」）。
const fs = require('node:fs'), path = require('node:path')

module.exports = function createOverview({ people, end, root, pano }) {
  const DAY_MS = 86400000
  const shiftDay = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10)
  const monthEnd = m => {
    const [y, mo] = m.split('-').map(Number)
    return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10)
  }
  const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null
  const median = arr => {
    const a = arr.filter(v => v != null && Number.isFinite(v)).sort((x, y) => x - y)
    if (!a.length) return null
    const m = a.length >> 1
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
  }
  const r2 = v => v == null ? null : Math.round(v * 100) / 100

  function parseCsv(txt) {
    const rows = []
    let cur = [], f = '', q = false
    for (let i = 0; i < txt.length; i++) {
      const c = txt[i]
      if (q) {
        if (c === '"') { if (txt[i + 1] === '"') { f += '"'; i++ } else q = false } else f += c
      } else if (c === '"') q = true
      else if (c === ',') { cur.push(f); f = '' }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && txt[i + 1] === '\n') i++
        cur.push(f); f = ''
        if (cur.length > 1 || cur[0] !== '') rows.push(cur)
        cur = []
      } else f += c
    }
    if (f || cur.length) { cur.push(f); rows.push(cur) }
    return rows
  }
  const ident = x => {
    x = String(x || '').trim().replace(/\.0+$/, '')
    return /^[0-9]+$/.test(x) && parseInt(x, 10) > 0 ? String(parseInt(x, 10)) : ''
  }
  const numVal = x => {
    x = String(x == null ? '' : x).trim().replace(/元$/, '')
    if (!x) return null
    let factor = 1
    if (x.endsWith('万')) { factor = 10000; x = x.slice(0, -1) } else if (x.endsWith('亿')) { factor = 1e8; x = x.slice(0, -1) }
    if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(x)) return null
    const v = parseFloat(x.replace(/,/g, ''))
    return Number.isFinite(v) ? Math.round(v * factor * 1e8) / 1e8 : null
  }

  const NON_PERSONAL_EXACT = new Set(['总后台', '现厂（总）', '现厂(总)', '松江（总）', '松江(总)', '#N/A', '未登记', '-'])
  const isPersonalOp = op => {
    if (!op || NON_PERSONAL_EXACT.has(op)) return false
    if (/[（(]\s*总\s*[)）]/.test(op)) return false
    return true
  }

  // ---------- 一次性初始化缓存 ----------
  let initData = null
  function ensureInit() {
    if (initData) return initData
    const opMap = new Map(), nickMap = new Map()
    const nonPersonalNames = new Map() // opLabel -> Set(uids)
    // 按分页偏移排序读 roster，保证「最后一条非空运营」顺序与导出顺序一致
    const files = fs.readdirSync(root).filter(f => /^roster\d*\.ndjson$/.test(f))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    for (const f of files) {
      for (const line of fs.readFileSync(path.join(root, f), 'utf8').split(/\r?\n/)) {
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
        if (op) {
          opMap.set(u, op)
          if (!isPersonalOp(op)) {
            if (!nonPersonalNames.has(op)) nonPersonalNames.set(op, new Set())
            nonPersonalNames.get(op).add(u)
          }
        }
      }
    }

    // 解析官方日表 1.csv / 2.csv（复刻 calendar_data.py 去重/冲突剔除规则）
    const parseDaily = (file, fields) => {
      const rows = parseCsv(fs.readFileSync(path.join(root, '..', 'backend', file), 'utf8').replace(/^﻿/, ''))
      const h = rows[0].map(s => s.trim())
      const idx = Object.fromEntries(h.map((k, i) => [k, i]))
      const data = new Map()
      for (let ri = 1; ri < rows.length; ri++) {
        const r = rows[ri]
        if (r.length < h.length - 2) continue
        const d = (r[idx['日期']] || '').slice(0, 10)
        const u = ident(r[idx['主播编号']])
        if (!/^2026-\d\d-\d\d$/.test(d) || !u) continue
        if (idx['平台'] != null && (r[idx['平台']] || '抖音').trim() !== '抖音') continue
        const acct = (r[idx[file === '1.csv' ? '主播账号' : 'uid']] || '').trim()
        const vals = fields.map(m => {
          let v = numVal(r[idx[m]])
          if (m === '有效开播时长(小时)' && v != null && v > 24) v = null
          return v
        })
        let z = JSON.stringify([acct, vals])
        if (!acct || acct === '0' || acct === '#N/A') z = null
        const k = u + '|' + d
        if (z === null || (data.has(k) && data.get(k) !== z)) data.set(k, null)
        else data.set(k, z)
      }
      const out = new Map()
      for (const [k, z] of data) {
        if (z == null) continue
        const [u, d] = [k.split('|')[0], k.split('|')[1]]
        const vals = JSON.parse(z)[1]
        if (!out.has(u)) out.set(u, new Map())
        out.get(u).set(d, vals)
      }
      return out
    }
    const m1 = parseDaily('1.csv', ['直播流水'])
    const m2 = parseDaily('2.csv', ['场观', '有效开播时长(小时)', 'ACU'])

    // 全公司账号级（uid 维度）日数据：包含主播编号为 0 的未关联新账号，避免按内部编号过滤漏人
    const companyUidDaily = new Map() // d -> Map(uid -> {dur, view, acu, code})
    {
      const rows = parseCsv(fs.readFileSync(path.join(root, '..', 'backend', '2.csv'), 'utf8').replace(/^﻿/, ''))
      const h = rows[0].map(s => s.trim())
      const iD = h.indexOf('日期'), iU = h.indexOf('主播编号'), iUid = h.indexOf('uid')
      const iV = h.indexOf('场观'), iDu = h.indexOf('有效开播时长(小时)'), iAc = h.indexOf('ACU')
      const tmp = new Map()
      for (let ri = 1; ri < rows.length; ri++) {
        const r = rows[ri]
        const d = (r[iD] || '').slice(0, 10)
        const uid = String(r[iUid] || '').trim()
        if (!/^2026-\d\d-\d\d$/.test(d) || !uid || uid === '0' || uid === '#N/A') continue
        const code = ident(r[iU])
        let dur = numVal(r[iDu]); if (dur != null && dur > 24) dur = null
        const view = numVal(r[iV]), acu = iAc >= 0 ? numVal(r[iAc]) : null
        if (!tmp.has(d)) tmp.set(d, new Map())
        const m = tmp.get(d)
        if (!m.has(uid)) m.set(uid, { maxDur: 0, maxView: 0, acuSum: 0, acuN: 0, code: '' })
        const o = m.get(uid)
        if (dur != null && dur > o.maxDur) o.maxDur = dur
        if (view != null && view > o.maxView) o.maxView = view
        if (acu != null) { o.acuSum += acu; o.acuN++ }
        if (code && !o.code) o.code = code
      }
      for (const [d, m] of tmp) {
        const out = new Map()
        for (const [uid, o] of m) out.set(uid, { dur: o.maxDur, view: o.maxView, acu: o.acuN ? o.acuSum / o.acuN : null, code: o.code })
        companyUidDaily.set(d, out)
      }
    }
    // 全公司抖音总流水：1.csv 抖音行按 (主播账号, 直播流水) 精确去重求和（含编号为 0 的账号流水）
    const companyRevDaily = new Map() // d -> rev
    {
      const rows = parseCsv(fs.readFileSync(path.join(root, '..', 'backend', '1.csv'), 'utf8').replace(/^﻿/, ''))
      const h = rows[0].map(s => s.trim())
      const iD = h.indexOf('日期'), iP = h.indexOf('平台'), iA = h.indexOf('主播账号'), iR = h.indexOf('直播流水')
      const seen = new Set()
      for (let ri = 1; ri < rows.length; ri++) {
        const r = rows[ri]
        const d = (r[iD] || '').slice(0, 10)
        if (!/^2026-\d\d-\d\d$/.test(d)) continue
        if (iP >= 0 && (r[iP] || '抖音').trim() !== '抖音') continue
        const acct = String(r[iA] || '').trim()
        if (!acct || acct === '0' || acct === '#N/A') continue
        const key = d + '|' + acct + '|' + String(r[iR]).trim()
        if (seen.has(key)) continue
        seen.add(key)
        const v = numVal(r[iR])
        if (v != null) companyRevDaily.set(d, (companyRevDaily.get(d) || 0) + v)
      }
    }

    // 统一查询接口：getDay(u, d) -> {rev, view, dur, acu}；已收录主播优先用 calendar.json 官方口径
    const calUids = new Set(Object.keys(people))
    const extraDays = new Map()
    for (const u of new Set([...m1.keys(), ...m2.keys()])) {
      if (calUids.has(u)) continue
      const dm = new Map()
      const dates = new Set([...(m1.get(u)?.keys() || []), ...(m2.get(u)?.keys() || [])])
      for (const d of dates) {
        const a = m1.get(u)?.get(d), b = m2.get(u)?.get(d)
        const rev = a ? a[0] : null, view = b ? b[0] : null, dur = b ? b[1] : null, acu = b ? b[2] : null
        if (rev == null && view == null && dur == null && acu == null) continue
        dm.set(d, { rev: rev || 0, view: view || 0, dur: dur || 0, acu: acu })
      }
      if (dm.size) extraDays.set(u, dm)
    }

    const getDay = (u, d) => {
      if (calUids.has(u)) {
        const a = people[u].days[d]
        return a ? { rev: a[0] || 0, view: a[1] || 0, dur: a[2] || 0, acu: a[6] } : null
      }
      return extraDays.get(u)?.get(d) || null
    }

    // 月份内有效开播（时长>0）主播全集
    const allStreamingByMonth = new Map()
    const decStart = end.slice(0, 7) + '-01'
    const decStreaming = new Set()
    for (const u of calUids) {
      for (const [d, a] of Object.entries(people[u].days)) if (a[2] > 0 && d.startsWith(end.slice(0, 7))) decStreaming.add(u)
    }
    for (const [u, dm] of extraDays) for (const [d, v] of dm) if (v.dur > 0 && d.startsWith(end.slice(0, 7))) decStreaming.add(u)
    allStreamingByMonth.set(end.slice(0, 7), decStreaming)

    // 公司大盘日流水（全量开播并集口径 与 仅已收录口径）
    const allDatesSet = new Set()
    for (const p of Object.values(people)) for (const d of Object.keys(p.days)) allDatesSet.add(d)
    for (const dm of extraDays.values()) for (const d of dm.keys()) allDatesSet.add(d)
    const allDates = [...allDatesSet].sort()
    const mktAllMap = new Map(), mktCalMap = new Map()
    for (const d of allDates) {
      let rAll = 0, rCal = 0
      for (const [u, p] of Object.entries(people)) {
        const v = p.days[d]
        if (v) { rCal += v[0] || 0; rAll += v[0] || 0 }
      }
      for (const dm of extraDays.values()) { const v = dm.get(d); if (v) rAll += v.rev || 0 }
      mktAllMap.set(d, rAll); mktCalMap.set(d, rCal)
    }

    // 换妆/调试/课程明细缓存（仅已收录主播有）
    const svcCache = new Map()
    function svcOf(u) {
      if (svcCache.has(u)) return svcCache.get(u)
      const evs = people[u]?.events || []
      const dedup = kind => {
        const list = evs.filter(e => e.kind === kind && !(kind === '调试' && e.reason === '同日后续已替换'))
          .slice().sort((a, b) => (a.date + '|' + (a.time || '') + '|' + (a.id || '')).localeCompare(b.date + '|' + (b.time || '') + '|' + (b.id || '')))
        const byDay = new Map()
        for (const e of list) if (!byDay.has(e.date)) byDay.set(e.date, e)
        return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date))
      }
      const make = dedup('化妆'), tune = dedup('调试')
      const withChg = arr => arr.map((e, i) => ({ date: e.date, person: e.person || '', style: e.style || '', changed: i > 0 ? e.person !== arr[i - 1].person : null }))
      const res = { make: withChg(make), tune: withChg(tune), lessons: people[u]?.lessons || [], makeRawN: evs.filter(e => e.kind === '化妆').length, tuneRawN: evs.filter(e => e.kind === '调试' && e.reason !== '同日后续已替换').length }
      svcCache.set(u, res)
      return res
    }

    const allUids = [...new Set([...calUids, ...extraDays.keys()])]
    // 全公司「有效开播时长>0 且流水非空」的当日流水降序池（与 panorama dayRev 同口径但覆盖全量主播）
    const dayRevAllList = d => {
      const arr = []
      for (const u of allUids) {
        if (calUids.has(u)) {
          const a = people[u].days[d]
          if (a && (a[2] || 0) > 0 && a[0] != null) arr.push(a[0])
        } else {
          const b = m2.get(u)?.get(d)
          const dur = b ? (b[1] || 0) : 0
          const a = m1.get(u)?.get(d)
          if (dur > 0 && a && a[0] != null) arr.push(a[0])
        }
      }
      return arr.sort((x, y) => y - x)
    }

    // 流水表（1.csv）时长口径：抖音按主播账号去重，时长>0 记有效开播；同时保留全平台行数对齐飞书筛选计数
    const companyBack1Daily = new Map() // d -> {recN, live, durSum, rev, revPos, allRecN, allLive, otherLive, otherDetail}
    {
      const rows = parseCsv(fs.readFileSync(path.join(root, '..', 'backend', '1.csv'), 'utf8').replace(/^﻿/, ''))
      const h = rows[0].map(s => s.trim())
      const iD = h.indexOf('日期'), iP = h.indexOf('平台'), iA = h.indexOf('主播账号'), iR = h.indexOf('直播流水'), iDur = h.indexOf('时长')
      if (iDur >= 0) {
        const tmp = new Map()
        for (let ri = 1; ri < rows.length; ri++) {
          const r = rows[ri]
          const d = (r[iD] || '').slice(0, 10)
          if (!/^2026-\d\d-\d\d$/.test(d)) continue
          const plat = ((iP >= 0 ? r[iP] : '') || '抖音').trim() || '抖音'
          let dur = numVal(r[iDur]); if (dur != null && dur > 24) dur = null
          const isPos = dur != null && dur > 0
          if (!tmp.has(d)) tmp.set(d, { dy: new Map(), allRecN: 0, allLive: 0, otherPlats: new Map() })
          const t = tmp.get(d)
          t.allRecN++
          if (isPos) t.allLive++
          if (plat !== '抖音') {
            if (isPos) t.otherPlats.set(plat, (t.otherPlats.get(plat) || 0) + 1)
            continue
          }
          const acct = String(r[iA] || '').trim()
          if (!acct || acct === '0' || acct === '#N/A') continue
          if (!t.dy.has(acct)) t.dy.set(acct, { dur: 0, hasPosRev: false })
          const o = t.dy.get(acct)
          if (isPos && dur > o.dur) o.dur = dur
          if ((numVal(r[iR]) || 0) > 0) o.hasPosRev = true
        }
        for (const [d, t] of tmp) {
          let live = 0, durSum = 0, revPos = 0
          for (const o of t.dy.values()) if (o.dur > 0) { live++; durSum += o.dur; if (o.hasPosRev) revPos++ }
          const otherDetail = [...t.otherPlats.entries()].sort((a, b) => b[1] - a[1]).map(([p, n]) => p + ' ' + n).join('、')
          companyBack1Daily.set(d, {
            recN: t.dy.size, live, durSum, rev: companyRevDaily.get(d) || 0, revPos,
            allRecN: t.allRecN, allLive: t.allLive, otherLive: t.allLive - live, otherDetail,
          })
        }
      }
    }

    initData = { opMap, nickMap, nonPersonalNames, getDay, calUids, decStreaming, mktAllMap, mktCalMap, svcOf, allUids, dayRevAllList, companyUidDaily, companyRevDaily, companyBack1Daily }
    return initData
  }

  // 公司换师基准与课程基准（复用全景复盘已算好的缓存，首次调用约 0.3s）
  let companyBench = null
  function getCompanyBench(month) {
    const key = month
    if (companyBench && companyBench.key === key) return companyBench
    try {
      const sample = Object.keys(people)[0]
      const b = pano(sample, month).bench
      companyBench = { key, bench: b }
      return companyBench
    } catch { return { key, bench: null } }
  }

  function windowFor(b) {
    const month = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : end.slice(0, 7)
    const mStart = month + '-01', mEnd = monthEnd(month) < end ? monthEnd(month) : end
    let c0, c1, mode = b.winMode || 'last7'
    if (mode === 'custom' && /^\d{4}-\d{2}-\d\d$/.test(b.c0 || '') && /^\d{4}-\d{2}-\d\d$/.test(b.c1 || '') && b.c0 <= b.c1) {
      c1 = b.c1 > end ? end : b.c1
      c0 = b.c0 < '2026-12-01' ? '2026-12-01' : b.c0
      if (c0 > c1) { c0 = mStart; c1 = mEnd }
    } else {
      c1 = mEnd
      const L = mode === 'last3' ? 3 : mode === 'last14' ? 14 : 7
      c0 = shiftDay(c1, -(L - 1))
    }
    if (c0 < '2026-12-01') c0 = '2026-12-01'
    const L = Math.round((Date.parse(c1) - Date.parse(c0)) / DAY_MS) + 1
    let p1 = shiftDay(c0, -1), p0 = shiftDay(p1, -(L - 1))
    const prevPartial = p0 < '2026-12-01'
    const pEffStart = prevPartial ? '2026-12-01' : p0
    const prevDays = Math.max(0, Math.round((Date.parse(p1) - Date.parse(pEffStart)) / DAY_MS) + 1)
    return { month, mStart, mEnd, c0, c1, L, p0: pEffStart, p1, prevDays, prevPartial, mode }
  }

  function dateList(a, b) {
    const out = []
    for (let d = a; d <= b; d = shiftDay(d, 1)) out.push(d)
    return out
  }

  const resultCache = new Map()
  function get(q = {}) {
    const D = ensureInit()
    const w = windowFor(q)
    const scope = q.scope === 'served' ? 'served' : 'all'
    const cacheKey = JSON.stringify([w, scope])
    // 缓存纯计算基础包（不含排序/筛选等前端状态）
    let base = resultCache.get(cacheKey)
    if (!base) {
      base = buildBase(D, w, scope)
      if (resultCache.size > 60) resultCache.clear()
      resultCache.set(cacheKey, base)
    }
    let op = String(q.op || '').trim()
    const opList = []
    for (const [opName, list] of base.byOp) opList.push({ op: opName, count: list.length })
    opList.sort((a, b) => b.count - a.count || a.op.localeCompare(b.op, 'zh'))
    if (!op && q.view !== 'ranking') op = opList.length ? opList[0].op : ''
    if (op && !opList.some(o => o.op === op)) throw Error('未知或未纳入统计的运营')
    const result = op ? buildForOp(D, base, w, scope, op) : buildRanking(D, base, w, scope)
    const dsKey = JSON.stringify([w.mStart, w.mEnd, scope, q.dsDate || '', q.dsBase || '', result.mode, op || ''])
    let daySummary = dsCache.get(dsKey)
    if (!daySummary) {
      daySummary = buildDaySummary(D, base, w, scope, q, result.mode, op)
      if (dsCache.size > 80) dsCache.clear()
      dsCache.set(dsKey, daySummary)
    }
    return { ...result, daySummary, opList, nonPersonalSummary: base.nonPersonalSummary, nonPersonalTotal: base.nonPersonalTotal }
  }

  function buildBase(D, w, scope) {
    // 目标人群：scope='all' 时 = 已收录主播 ∪ 当月有效开播主播；scope='served' 时 = 已收录主播
    const universe = new Set()
    for (const u of D.calUids) universe.add(u)
    if (scope === 'all') for (const u of D.decStreaming) universe.add(u)

    const byOp = new Map(), nonPersonalCount = new Map(), nonPersonalHosts = []
    const mktDates = dateList(w.c0, w.c1)
    const prevDates = w.prevDays > 0 ? dateList(w.p0, w.p1) : []
    const mktRevMap = scope === 'served' ? D.mktCalMap : D.mktAllMap
    const mktRevB = mktDates.reduce((s, d) => s + (mktRevMap.get(d) || 0), 0)
    const mktRevA = prevDates.reduce((s, d) => s + (mktRevMap.get(d) || 0), 0)
    const mktAvgB = mktDates.length ? mktRevB / mktDates.length : 0
    const mktAvgA = prevDates.length ? mktRevA / prevDates.length : 0
    const mktChg = mktAvgA > 0 ? mktAvgB / mktAvgA - 1 : null

    // 明细序列日期（整月已过去日期，供趋势图使用）
    const monthDates = dateList(w.mStart, w.mEnd)
    const mktMonthRev = monthDates.map(d => Math.round(mktRevMap.get(d) || 0))

    // 预计算单主播窗口指标缓存
    const hostCache = new Map()
    function hostMetrics(u) {
      if (hostCache.has(u)) return hostCache.get(u)
      const inCal = D.calUids.has(u)
      let revB = 0, revA = 0, durB = 0, liveB = 0, liveA = 0, viewB = 0
      const acuB = [], acuA = []
      const dayRevB = new Map()
      for (const d of mktDates) {
        const g = D.getDay(u, d)
        if (g) { revB += g.rev || 0; if (g.dur > 0) { liveB++; durB += g.dur; viewB += g.view || 0 } if (g.dur > 0 && g.acu != null) acuB.push(g.acu) }
        dayRevB.set(d, g ? g.rev || 0 : 0)
      }
      for (const d of prevDates) {
        const g = D.getDay(u, d)
        if (g) { revA += g.rev || 0; if (g.dur > 0) { liveA++; if (g.acu != null) acuA.push(g.acu) } }
      }
      // 全月内是否开播（用于「仅全月开播范围」兜底）
      let monthLive = 0
      for (const d of monthDates) { const g = D.getDay(u, d); if (g && g.dur > 0) monthLive++ }

      // 最近连续未开播天数（截至 mEnd）
      let noLiveStreak = 0
      for (let i = monthDates.length - 1; i >= 0; i--) {
        const g = D.getDay(u, monthDates[i])
        if (g && g.dur > 0) break
        noLiveStreak++
      }

      // 前 7 次正值基线（严格早于 c1，含 11 月 prebase 不必要——直接用官方 12 月正值日流水，不足 7 次标注）
      const preRevs = []
      for (let i = monthDates.length - 1; i >= 0 && preRevs.length < 7; i--) {
        const d = monthDates[i]
        if (d >= w.c1) continue
        const g = D.getDay(u, d)
        if (g && g.rev > 0) preRevs.push(g.rev)
      }
      const pre7Mean = preRevs.length ? preRevs.reduce((s, v) => s + v, 0) / preRevs.length : null

      // 服务与课程（本月 mStart..mEnd）
      let makeN = 0, makeChg = 0, tuneN = 0, tuneChg = 0, att = 0, unAtt = 0
      let lastMake = null, lastTune = null, overlapMake = 0, overlapTune = 0
      if (inCal) {
        const s = D.svcOf(u)
        const inMonth = d => d >= w.mStart && d <= w.mEnd
        makeN = s.make.filter(e => inMonth(e.date)).length
        tuneN = s.tune.filter(e => inMonth(e.date)).length
        makeChg = s.make.filter(e => inMonth(e.date) && e.changed === true).length
        tuneChg = s.tune.filter(e => inMonth(e.date) && e.changed === true).length
        lastMake = s.make.filter(e => e.date <= w.mEnd).at(-1) || null
        lastTune = s.tune.filter(e => e.date <= w.mEnd).at(-1) || null
        overlapMake = s.make.filter(e => inMonth(e.date)).length // 由下方精确重叠计算覆盖
        overlapMake = countOverlap(s.make, w.mStart, w.mEnd, 3)
        overlapTune = countOverlap(s.tune, w.mStart, w.mEnd, 7)
        for (const l of s.lessons) {
          if (!inMonth(l.date)) continue
          if (l.status === '已到课') att++
          else if (l.status === '未确认到课') unAtt++
        }
      }
      const lessonDen = att + unAtt
      const r = {
        u, inCal, nick: people[u]?.nickname || D.nickMap.get(u) || '',
        revB, revA, perDayB: revB / mktDates.length, perDayA: prevDates.length ? revA / prevDates.length : null,
        liveB, liveA, durB, avgDurB: liveB ? durB / liveB : null, viewB,
        acuB: acuB.length ? mean(acuB) : null, acuA: acuA.length ? mean(acuA) : null,
        monthLive, noLiveStreak, pre7Mean, pre7N: preRevs.length,
        makeN, makeChg, tuneN, tuneChg, att, unAtt, lessonRate: lessonDen ? att / lessonDen : null,
        overlapMake, overlapTune, lastMake, lastTune, dayRevB: [...dayRevB.values()].map(v => Math.round(v)),
      }
      hostCache.set(u, r)
      return r
    }

    function countOverlap(arr, s, e, W) {
      // 统计「本月内发生换人、且其后 W 日窗口内再次发生同类服务」的换人次数（分母为换人次，口径一致）
      const list = arr.filter(x => x.date >= s && x.date <= e)
      let n = 0
      for (let i = 0; i < list.length - 1; i++) {
        if (list[i].changed !== true) continue
        const nextD = shiftDay(list[i].date, W)
        if (list[i + 1].date <= nextD && list[i + 1].date > list[i].date) n++
      }
      return n
    }

    for (const u of universe) {
      const op = D.opMap.get(u) || ''
      if (isPersonalOp(op)) {
        if (!byOp.has(op)) byOp.set(op, [])
        byOp.get(op).push(u)
      } else {
        const label = op || '未登记'
        nonPersonalCount.set(label, (nonPersonalCount.get(label) || 0) + 1)
        nonPersonalHosts.push({ u, op: label, nick: people[u]?.nickname || D.nickMap.get(u) || '' })
      }
    }

    const nonPersonalSummary = [...nonPersonalCount.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count)
    const nonPersonalTotal = nonPersonalSummary.reduce((s, x) => s + x.count, 0)
    return { byOp, nonPersonalSummary, nonPersonalTotal, nonPersonalHosts, mktDates, prevDates, mktRevB, mktRevA, mktAvgB, mktAvgA, mktChg, monthDates, mktMonthRev, hostMetrics }
  }

  // 计算观察期状态（仅对本月换人且窗口未走完者标记，避免把普通未换人服务也误标）
  function watchInfo(r, w) {
    const list = []
    if (r.lastMake && r.lastMake.changed === true) {
      const we = shiftDay(r.lastMake.date, 3)
      if (we > w.mEnd) list.push({ kind: '换妆', date: r.lastMake.date, person: r.lastMake.person, left: Math.round((Date.parse(we) - Date.parse(w.mEnd)) / DAY_MS), winEnd: we })
    }
    if (r.lastTune && r.lastTune.changed === true) {
      const we = shiftDay(r.lastTune.date, 7)
      if (we > w.mEnd) list.push({ kind: '换调', date: r.lastTune.date, person: r.lastTune.person, left: Math.round((Date.parse(we) - Date.parse(w.mEnd)) / DAY_MS), winEnd: we })
    }
    list.sort((a, b) => a.winEnd.localeCompare(b.winEnd))
    return list[0] || null
  }

  function summarizeTeam(list, base, w) {
    const N = list.length
    const liveN = list.filter(r => r.liveB > 0).length
    const revB = list.reduce((s, r) => s + r.revB, 0)
    const revA = list.reduce((s, r) => s + r.revA, 0)
    const avgB = revB / w.L, avgA = w.prevDays ? revA / w.prevDays : null
    const rawChg = avgA > 0 ? avgB / avgA - 1 : null
    const netChg = rawChg != null && base.mktChg != null ? (1 + rawChg) / (1 + base.mktChg) - 1 : null
    // 可比主播（两窗口均开播）
    const comp = list.filter(r => r.liveB > 0 && r.liveA > 0)
    const compPerB = comp.map(r => r.perDayB), compPerA = comp.map(r => r.perDayA)
    const compMeanB = mean(compPerB), compMeanA = mean(compPerA)
    const compRawChg = compMeanA > 0 ? compMeanB / compMeanA - 1 : null
    const compNetChg = compRawChg != null && base.mktChg != null ? (1 + compRawChg) / (1 + base.mktChg) - 1 : null
    const compMedB = median(compPerB), compMedA = median(compPerA)
    // 总时长 / 场均时长（开播日）
    const durSum = list.reduce((s, r) => s + r.durB, 0), liveDaysSum = list.reduce((s, r) => s + r.liveB, 0)
    const avgDurB = liveDaysSum ? durSum / liveDaysSum : null
    const acus = list.map(r => r.acuB).filter(v => v != null)
    const avgAcuB = acus.length ? mean(acus) : null
    // Top3 集中度
    const sortedRev = list.map(r => r.revB).sort((a, b) => b - a)
    const top3 = sortedRev.slice(0, 3).reduce((s, v) => s + v, 0)
    const top3Pct = revB > 0 ? top3 / revB : null
    // 服务
    const makeN = list.reduce((s, r) => s + r.makeN, 0), makeChg = list.reduce((s, r) => s + r.makeChg, 0)
    const tuneN = list.reduce((s, r) => s + r.tuneN, 0), tuneChg = list.reduce((s, r) => s + r.tuneChg, 0)
    const att = list.reduce((s, r) => s + r.att, 0), unAtt = list.reduce((s, r) => s + r.unAtt, 0)
    const lessonRate = att + unAtt ? att / (att + unAtt) : null
    const watchN = list.filter(r => watchInfo(r, w) != null).length
    const noServiceN = list.filter(r => r.makeN + r.tuneN === 0 && r.inCal).length
    const pureNoRecordN = list.filter(r => !r.inCal).length
    return {
      N, liveN, openRate: N ? liveN / N : null, revB, revA, avgB, avgA, rawChg, netChg,
      compN: comp.length, compMeanB, compMeanA, compRawChg, compNetChg, compMedB, compMedA,
      avgDurB, avgAcuB, top3Pct, makeN, makeChg, tuneN, tuneChg, att, unAtt, lessonRate, watchN, noServiceN, pureNoRecordN,
    }
  }

  function buildForOp(D, base, w, scope, op) {
    const uids = base.byOp.get(op) || []
    const list = uids.map(u => base.hostMetrics(u))
    const sum = summarizeTeam(list, base, w)
    const benchPack = getCompanyBench(w.month)
    const B = benchPack.bench || {}

    const hosts = list.map(r => {
      const rawChg = r.perDayA > 0 ? r.perDayB / r.perDayA - 1 : null
      const netChg = rawChg != null && base.mktChg != null ? (1 + rawChg) / (1 + base.mktChg) - 1 : null
      let tier = 'flat'
      if (r.liveB === 0) tier = 'nolive'
      else if (r.perDayA == null || r.perDayA <= 0) tier = 'newbase'
      else if (netChg != null && netChg >= 0.1) tier = 'up'
      else if (netChg != null && netChg <= -0.1) tier = 'down'
      const watch = watchInfo(r, w)
      return {
        u: r.u, nick: r.nick, inCal: r.inCal,
        revB: r2(r.revB), perDayB: r2(r.perDayB), perDayA: r.perDayA != null ? r2(r.perDayA) : null,
        rawChg, netChg, pre7Mean: r.pre7Mean != null ? r2(r.pre7Mean) : null, pre7N: r.pre7N,
        liveB: r.liveB, liveA: r.liveA, avgDurB: r2(r.avgDurB), acuB: r2(r.acuB), acuA: r2(r.acuA),
        noLiveStreak: r.noLiveStreak, tier,
        makeN: r.makeN, makeChg: r.makeChg, tuneN: r.tuneN, tuneChg: r.tuneChg, lessonRate: r.lessonRate, att: r.att, unAtt: r.unAtt,
        watch, overlapMake: r.overlapMake, overlapTune: r.overlapTune,
      }
    })

    // 团队每日序列（当月 1 日至截止日），指数基期 = 前对比窗口日均（prev 不可用时用当月首 7 日均值）
    const daySeries = base.monthDates.map((d, i) => {
      let rev = 0, live = 0, dur = 0, n = 0
      for (const u of uids) {
        const g = D.getDay(u, d)
        if (g) { rev += g.rev || 0; if (g.dur > 0) { live++; dur += g.dur } n++ }
      }
      return { d, rev: r2(rev), live, avgDur: live ? r2(dur / live) : null }
    })
    // 指数基准：优先前窗口日均流水/日均开播，若 prev 为空则用当月前 7 日均值
    let baseRev = w.prevDays ? (list.reduce((s, r) => s + r.revA, 0) / w.prevDays) : 0
    let baseLive = w.prevDays ? (list.reduce((s, r) => s + r.liveA, 0) / w.prevDays) : 0
    if (!(baseRev > 0)) {
      const first7 = daySeries.slice(0, 7)
      baseRev = mean(first7.map(x => x.rev)) || 1
      baseLive = mean(first7.map(x => x.live)) || 1
    }
    const mktBaseRev = w.prevDays ? base.mktRevA / w.prevDays : (base.mktMonthRev.slice(0, 7).reduce((s, v) => s + v, 0) / 7 || 1)
    const trend = {
      dates: base.monthDates,
      teamRev: daySeries.map(x => x.rev),
      teamLive: daySeries.map(x => x.live),
      teamAvgDur: daySeries.map(x => x.avgDur),
      mktRev: base.mktMonthRev.map(v => r2(v)),
      baseRev: r2(baseRev), baseLive: r2(baseLive), mktBaseRev: r2(mktBaseRev),
      c0: w.c0, c1: w.c1, p0: w.p0, p1: w.p1,
    }

    return {
      mode: 'single', op, end, scope, win: w,
      mkt: { revB: r2(base.mktRevB), revA: r2(base.mktRevA), chg: base.mktChg, avgB: r2(base.mktAvgB), avgA: r2(base.mktAvgA) },
      sum, hosts, trend,
      company: {
        lessonRate: B.lessonCoRate,
        tuneChangedShareMed: B.tuneChanged?.shareMed ?? null, tuneSameShareMed: B.tuneSame?.shareMed ?? null,
        makeChangedShareMed: B.makeChanged?.shareMed ?? null, makeChangedCleanShareMed: B.makeChangedClean?.shareMed ?? null,
      },
    }
  }

  function buildRanking(D, base, w, scope) {
    const rows = []
    for (const [op, uids] of base.byOp) {
      const list = uids.map(u => base.hostMetrics(u))
      const s = summarizeTeam(list, base, w)
      rows.push({ op, ...s })
    }
    rows.sort((a, b) => b.revB - a.revB)
    return {
      mode: 'ranking', end, scope, win: w,
      mkt: { revB: r2(base.mktRevB), revA: r2(base.mktRevA), chg: base.mktChg, avgB: r2(base.mktAvgB), avgA: r2(base.mktAvgA) },
      rows,
      totals: summarizeTeam(uidsAll(base), base, w),
    }
  }
  function uidsAll(base) { return [...base.byOp.values()].flat().map(u => base.hostMetrics(u)) }

  // ---------- 当日情况总结 ----------
  const dsCache = new Map()
  function buildDaySummary(D, base, w, scope, q, mode, op) {
    const mStart = w.mStart, mEnd = w.mEnd
    let date = /^\d{4}-\d{2}-\d{2}$/.test(q.dsDate || '') && q.dsDate >= mStart && q.dsDate <= mEnd ? q.dsDate : mEnd
    let baseMode = ['avg7', 'prev1', 'week'].includes(q.dsBase) ? q.dsBase : 'avg7'
    const availDates = dateList(mStart, mEnd).reverse()

    const poolUids = scope === 'served' ? [...D.calUids] : D.allUids
    const poolSet = new Set(poolUids)
    const teamUids = mode === 'single' ? (base.byOp.get(op) || []) : []

    const aggFor = (uList, d) => {
      let recN = 0, live = 0, rev = 0, view = 0, durSum = 0, revPos = 0, acuSum = 0, acuN = 0
      for (const u of uList) {
        const g = D.getDay(u, d)
        if (!g) continue
        recN++
        if (g.dur > 0) {
          live++; rev += g.rev || 0; durSum += g.dur; view += g.view || 0
          if (g.rev > 0) revPos++
          if (g.acu != null) { acuSum += g.acu; acuN++ }
        }
      }
      return {
        recN, live, rev, view, durSum, revPos,
        avgDur: live ? durSum / live : null,
        avgAcu: acuN ? acuSum / acuN : null,
        perRev: live ? rev / live : null,
        paidRate: live ? revPos / live : null,
      }
    }
    const avgOfAggs = list => {
      const valid = list.filter(Boolean)
      const n = valid.length
      const meanK = k => { const vals = valid.map(x => x[k]).filter(v => v != null); return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null }
      return {
        days: n, recN: meanK('recN') || 0, live: meanK('live') || 0, rev: meanK('rev') || 0, view: meanK('view') || 0,
        avgDur: meanK('avgDur'), avgAcu: meanK('avgAcu'), perRev: meanK('perRev'), paidRate: meanK('paidRate'),
      }
    }

    let bDates = []
    let fallbackNote = ''
    if (baseMode === 'avg7') bDates = dateList(shiftDay(date, -7), shiftDay(date, -1)).filter(d => d >= mStart && d < date)
    else if (baseMode === 'prev1') {
      const p = shiftDay(date, -1)
      if (p >= mStart) bDates = [p]
    } else if (baseMode === 'week') {
      const p = shiftDay(date, -7)
      if (p >= mStart) bDates = [p]
    }
    if (!bDates.length) {
      bDates = dateList(shiftDay(date, -7), shiftDay(date, -1)).filter(d => d >= mStart && d < date)
      fallbackNote = baseMode === 'prev1' ? '月初首日无前一日，已改用可用前段日均值' : '上周同日早于本月起点，已改用可用前段日均值'
    }
    const baseModeEff = bDates.length === 1 ? (baseMode === 'avg7' ? 'avg7' : baseMode) : (bDates.length < 7 && baseMode === 'avg7' ? 'avg7n' : baseMode)

    // 全公司（scope=all）有效开播/时长/付费占比按 1.csv 抖音账号（时长>0）；ACU/场观取自 2.csv；仅已收录按档案内主播合并口径
    const aggCompanyUid = d => {
      const b1 = D.companyBack1Daily.get(d)
      const m = D.companyUidDaily.get(d)
      let u2Live = 0, view = 0, acuSum = 0, acuN = 0
      if (m) for (const v of m.values()) {
        if (v.dur > 0) {
          u2Live++; view += v.view || 0
          if (v.acu != null) { acuSum += v.acu; acuN++ }
        }
      }
      const rev = D.companyRevDaily.get(d) || 0
      if (b1) {
        return {
          recN: b1.recN, live: b1.live, rev, view, durSum: b1.durSum,
          allRecN: b1.allRecN, allLive: b1.allLive, otherLive: b1.otherLive, otherDetail: b1.otherDetail, u2Live,
          revPos: b1.revPos,
          avgDur: b1.live ? b1.durSum / b1.live : null,
          avgAcu: acuN ? acuSum / acuN : null,
          perRev: b1.live ? rev / b1.live : null,
          paidRate: b1.live ? b1.revPos / b1.live : null,
        }
      }
      const paidAgg = aggFor(poolUids, d)
      return {
        recN: m ? m.size : 0, live: u2Live, rev, view, durSum: 0,
        revPos: paidAgg.revPos,
        avgDur: null, avgAcu: acuN ? acuSum / acuN : null,
        perRev: u2Live ? rev / u2Live : null,
        paidRate: u2Live ? paidAgg.revPos / u2Live : null,
      }
    }
    const aggPoolDaily = d => scope === 'all' ? aggCompanyUid(d) : aggFor(poolUids, d)
    const curr = aggPoolDaily(date)
    const baseAggs = avgOfAggs(bDates.map(d => aggPoolDaily(d)))
    const chg = k => {
      const b = baseAggs[k], c = curr[k]
      return (b != null && b > 0 && c != null) ? c / b - 1 : null
    }
    const changes = { live: chg('live'), rev: chg('rev'), perRev: chg('perRev'), view: chg('view'), avgDur: chg('avgDur'), avgAcu: chg('avgAcu') }

    // 数据健康提示
    const healthNotes = []
    if (changes.rev != null && changes.rev < -0.25 && changes.view != null && (changes.view - changes.rev) > 0.2) {
      healthNotes.push('流水跌幅明显大于场观跌幅（流水 ' + (changes.rev * 100).toFixed(1) + '% vs 场观 ' + (changes.view * 100).toFixed(1) + '%），源表部分场次或流水可能未同步完整，谨慎用于考核判断。')
    }
    if (changes.live != null && changes.live < -0.2) {
      healthNotes.push('有效开播人数较基线下降超 20%（' + (changes.live * 100).toFixed(1) + '%），建议核对排班或源表时长记录完整性。')
    }

    // 基线标签
    const baseLabelMap = { avg7: '前 ' + bDates.length + ' 日均值', avg7n: '前 ' + bDates.length + ' 日均值', prev1: '前一日（' + (bDates[0] || '').slice(5) + '）', week: '上周同日（' + (bDates[0] || '').slice(5) + '）' }

    // 个人基线（前 7 个开播且流水为正的日期均值）
    const personBase = (u) => {
      const revs = []
      for (let i = 1; i <= 21 && revs.length < 7; i++) {
        const d = shiftDay(date, -i)
        if (d < mStart) break
        const g = D.getDay(u, d)
        if (g && g.dur > 0 && g.rev > 0) revs.push(g.rev)
      }
      return { mean: revs.length ? revs.reduce((s, v) => s + v, 0) / revs.length : null, n: revs.length }
    }

    // 换人窗口标签（相对所选日期，不穿越）
    const winTag = (u) => {
      if (!D.calUids.has(u)) return null
      const s = D.svcOf(u)
      const mk = s.make.some(e => e.changed === true && e.date <= date && e.date >= shiftDay(date, -3))
      const tn = s.tune.some(e => e.changed === true && e.date <= date && e.date >= shiftDay(date, -7))
      return mk && tn ? '换妆换调窗口内' : mk ? '换妆窗口内' : tn ? '换调窗口内' : null
    }

    const mktDayChg = changes.rev
    const buildHostRows = uList => {
      const out = []
      for (const u of uList) {
        const g = D.getDay(u, date)
        if (!g || g.dur <= 0) continue
        const pb = personBase(u)
        const c = pb.mean > 0 ? g.rev / pb.mean - 1 : null
        const net = (c != null && mktDayChg != null && mktDayChg > -0.99) ? (1 + c) / (1 + mktDayChg) - 1 : null
        out.push({ u, nick: people[u]?.nickname || D.nickMap.get(u) || u, inCal: D.calUids.has(u), rev: Math.round(g.rev), dur: r2(g.dur), baseRev: pb.mean != null ? Math.round(pb.mean) : null, baseN: pb.n, chg: c, net, tag: winTag(u) })
      }
      return out
    }
    const poolHostRows = buildHostRows(poolUids)
    const elig = poolHostRows.filter(r => r.dur >= 2 && r.baseN >= 3 && (r.baseRev || 0) >= 300)
    const topRev = poolHostRows.slice().sort((a, b) => b.rev - a.rev).slice(0, 10)
    const topGrow = elig.slice().sort((a, b) => (b.net ?? -99) - (a.net ?? -99)).slice(0, 10)
    const teamPack = (() => {
      if (mode !== 'single') return null
      const rows = buildHostRows(teamUids)
      const eligT = rows.filter(r => r.dur >= 2 && r.baseN >= 3 && (r.baseRev || 0) >= 300)
      const tCurr = aggFor(teamUids, date)
      const tBase = avgOfAggs(bDates.map(d => aggFor(teamUids, d)))
      const tRevChg = tBase.rev > 0 ? tCurr.rev / tBase.rev - 1 : null
      const tPerRevChg = (tBase.perRev > 0 && tCurr.perRev != null) ? tCurr.perRev / tBase.perRev - 1 : null
      const tNetPerRev = (tPerRevChg != null && changes.perRev != null && changes.perRev > -0.99) ? (1 + tPerRevChg) / (1 + changes.perRev) - 1 : null
      return {
        curr: { ...tCurr, rev: r2(tCurr.rev), avgDur: r2(tCurr.avgDur), avgAcu: r2(tCurr.avgAcu), perRev: r2(tCurr.perRev) },
        base: { rev: r2(tBase.rev), live: tBase.live, perRev: r2(tBase.perRev) },
        revChg: tRevChg, perRevChg: tPerRevChg, netPerRev: tNetPerRev,
        topRev: rows.slice().sort((a, b) => b.rev - a.rev).slice(0, 10),
        topGrow: eligT.slice().sort((a, b) => (b.net ?? -99) - (a.net ?? -99)).slice(0, 10),
        watch: eligT.filter(r => r.net != null && r.net < 0).sort((a, b) => a.net - b.net).slice(0, 10),
      }
    })()

    // 运营排行模式下的团队榜单
    let opTop = [], opWatch = []
    if (mode === 'ranking') {
      for (const [opName, uids] of base.byOp) {
        const a = aggFor(uids, date), b = avgOfAggs(bDates.map(d => aggFor(uids, d)))
        const rc = b.rev > 0 ? a.rev / b.rev - 1 : null
        const pc = (b.perRev > 0 && a.perRev != null) ? a.perRev / b.perRev - 1 : null
        const netPer = (pc != null && changes.perRev != null && changes.perRev > -0.99) ? (1 + pc) / (1 + changes.perRev) - 1 : null
        opTop.push({ op: opName, N: uids.length, live: a.live, rev: Math.round(a.rev), revChg: rc, netPer })
      }
      opTop.sort((a, b) => b.rev - a.rev); opTop = opTop.slice(0, 10)
      opWatch = opTop.length ? [...base.byOp.keys()].map(opName => {
        const uids = base.byOp.get(opName)
        const a = aggFor(uids, date), b = avgOfAggs(bDates.map(d => aggFor(uids, d)))
        const pc = (b.perRev > 0 && a.perRev != null) ? a.perRev / b.perRev - 1 : null
        const netPer = (pc != null && changes.perRev != null && changes.perRev > -0.99) ? (1 + pc) / (1 + changes.perRev) - 1 : null
        return { op: opName, N: uids.length, live: a.live, rev: Math.round(a.rev), revChg: b.rev > 0 ? a.rev / b.rev - 1 : null, netPer }
      }).filter(x => x.N >= 3 && x.live >= 2 && x.netPer != null).sort((a, b) => a.netPer - b.netPer).slice(0, 10) : []
    }

    // 当日服务统计（仅统计池内有服务档案者）
    let makeN = 0, makeChg = 0, tuneN = 0, tuneChg = 0, att = 0, unAtt = 0
    for (const u of poolUids) {
      if (!D.calUids.has(u)) continue
      const s = D.svcOf(u)
      for (const e of s.make) if (e.date === date) { makeN++; if (e.changed === true) makeChg++ }
      for (const e of s.tune) if (e.date === date) { tuneN++; if (e.changed === true) tuneChg++ }
      for (const l of s.lessons) if (l.date === date) { if (l.status === '已到课') att++; else if (l.status === '未确认到课') unAtt++ }
    }

    // 一句话总结（纯模板规则拼接）
    let summaryText = ''
    if (curr.live === 0) summaryText = '当日当前统计池内无有效开播记录。'
    else {
      const fWan = v => (v / 10000).toFixed(1) + ' 万'
      const pTxt = v => v == null ? '—' : (v > 0 ? '+' : '') + (v * 100).toFixed(1) + '%'
      summaryText = '当日有效开播 ' + curr.live + ' 人（较基线 ' + pTxt(changes.live) + '），抖音总流水 ' + fWan(curr.rev) + '（较基线 ' + pTxt(changes.rev) + '）；人均流水 ' + fmtYuan(curr.perRev) + '/开播人（较基线 ' + pTxt(changes.perRev) + '），场均开播 ' + (curr.avgDur != null ? curr.avgDur.toFixed(2) + ' 小时' : '—') + '。'
      if (changes.rev != null && changes.live != null && changes.perRev != null) {
        summaryText += Math.abs(changes.live) >= Math.abs(changes.perRev) ? '总流水变动中开播人数变化的影响更大。' : '总流水变动中人均产出变化的影响更大。'
      }
    }
    if (teamPack && teamPack.revChg != null) {
      summaryText += ' 本团队（' + op + '）有效开播 ' + teamPack.curr.live + ' 人、流水 ' + (teamPack.curr.rev / 10000).toFixed(2) + ' 万，人均流水剔大盘净变化 ' + (teamPack.netPerRev != null ? (teamPack.netPerRev > 0 ? '+' : '') + (teamPack.netPerRev * 100).toFixed(1) + '%' : '—') + '。'
    }

    return {
      date, availDates, baseMode, baseLabel: (baseLabelMap[baseModeEff] || '基线日均') + (bDates.length ? '（' + bDates.length + '天）' : ''), bDates,
      fallbackNote, healthNotes, summaryText,
      curr: { ...curr, rev: r2(curr.rev), avgDur: r2(curr.avgDur), avgAcu: r2(curr.avgAcu), perRev: r2(curr.perRev) },
      base: { ...baseAggs, rev: r2(baseAggs.rev), avgDur: r2(baseAggs.avgDur), avgAcu: r2(baseAggs.avgAcu), perRev: r2(baseAggs.perRev), live: r2(baseAggs.live) },
      changes, lessonRate: (att + unAtt) ? att / (att + unAtt) : null, att, unAtt,
      svc: { makeN, makeChg, tuneN, tuneChg },
      topRev, topGrow, team: teamPack, opTop, opWatch,
    }
  }
  function fmtYuan(v) { return v == null ? '—' : Math.round(v).toLocaleString('en-US') + ' 元' }

  get.dayRevAll = d => ensureInit().dayRevAllList(d)
  return get
}
