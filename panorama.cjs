// 「全景复盘」服务端聚合：公司大盘、排名分布、事件前后对比（含剔大盘份额与同期对照）。
// 所有口径只读内存中的 calendar.json 与 prebase.json，不改写任何官方数据。
const fs = require('node:fs'), path = require('node:path')

module.exports = function createPanorama({ people, end, root, dayRevAll }) {
  const DAY_MS = 86400000
  const shiftDay = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10)
  const monthEnd = m => {
    const [y, mo] = m.split('-').map(Number)
    return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10)
  }
  const median = arr => {
    const a = arr.filter(v => v != null && Number.isFinite(v)).sort((x, y) => x - y)
    if (!a.length) return null
    const m = a.length >> 1
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
  }
  const mean = arr => {
    const a = arr.filter(v => v != null && Number.isFinite(v))
    return a.length ? a.reduce((s, v) => s + v, 0) / a.length : null
  }
  const lowerBound = (arr, x) => {
    let lo = 0, hi = arr.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid }
    return lo
  }
  const upperBound = (arr, x) => {
    let lo = 0, hi = arr.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] <= x) lo = mid + 1; else hi = mid }
    return lo
  }

  // 11 月 WPS 基线补充（仅用于主播个人前 7 次正值基线与 11 月同期累计，不混入官方大盘分母）
  let prebase = {}
  try {
    prebase = JSON.parse(fs.readFileSync(path.resolve(root, '..', 'backend', 'prebase.json'), 'utf8')).data || {}
  } catch {}

  // 主播日序列缓存：revAll/viewAll 含 11 月 prebase + 12 月官方；官方日期集合用于份额口径判断
  const seriesCache = new Map()
  function seriesOf(u, idx) {
    const key = u + ':' + idx
    if (seriesCache.has(key)) return seriesCache.get(key)
    const days = people[u]?.days || {}
    const map = new Map()
    if (idx <= 2) for (const [d, a] of Object.entries(prebase[u] || {})) map.set(d, a[idx])
    for (const [d, arr] of Object.entries(days)) if (arr[idx] != null) map.set(d, arr[idx])
    const keys = [...map.keys()].sort()
    const vals = keys.map(k => map.get(k))
    const res = { map, keys, vals }
    seriesCache.set(key, res)
    return res
  }

  // 前 7 次正值基线（严格早于 beforeDate）
  function pre7(u, beforeDate, idx = 0) {
    const s = seriesOf(u, idx)
    let i = upperBound(s.keys, beforeDate) - 1 // keys[i] < beforeDate
    const out = []
    while (i >= 0 && out.length < 7) {
      const v = s.vals[i]
      if (v != null && v > 0) out.push({ d: s.keys[i], v })
      i--
    }
    out.reverse()
    return { n: out.length, dates: out.map(x => x.d), vals: out.map(x => x.v), mean: out.length ? mean(out.map(x => x.v)) : null, full: out.length === 7 }
  }

  // 公司每日大盘（官方口径：calendar.json 内主播日汇总）
  const datesSet = new Set()
  for (const p of Object.values(people)) for (const d of Object.keys(p.days)) datesSet.add(d)
  const mktDates = [...datesSet].sort()
  end = end || mktDates[mktDates.length - 1] || '2026-12-31'
  const mktRevArr = [], mktLiveArr = [], dayRevSorted = {}
  const mktRevMap = new Map()
  for (const d of mktDates) {
    let rev = 0, liveN = 0
    const liveRevs = []
    for (const p of Object.values(people)) {
      const a = p.days[d]
      if (!a) continue
      if (a[0] != null) rev += a[0]
      if ((a[2] || 0) > 0) {
        liveN++
        if (a[0] != null) liveRevs.push(a[0])
      }
    }
    liveRevs.sort((a, b) => b - a)
    mktRevArr.push(Math.round(rev * 100) / 100)
    mktLiveArr.push(liveN)
    mktRevMap.set(d, rev)
    dayRevSorted[d] = liveRevs
  }

  // 课程公司整体确认到课率（分母不含待核对）
  let coAtt = 0, coUn = 0
  for (const p of Object.values(people)) for (const l of p.lessons || []) {
    if (l.status === '已到课') coAtt++
    else if (l.status === '未确认到课') coUn++
  }
  const lessonCoRate = (coAtt + coUn) > 0 ? coAtt / (coAtt + coUn) : null

  // 某月排名分布（缓存）
  const rankCache = new Map()
  function rankPack(month) {
    if (rankCache.has(month)) return rankCache.get(month)
    const scopeStart = month + '-01', scopeEnd = monthEnd(month) < end ? monthEnd(month) : end
    const days = []
    for (let d = scopeStart; d <= scopeEnd; d = shiftDay(d, 1)) days.push(d)
    const revArr = [], viewArr = [], acuArr = [], durArr = []
    for (const p of Object.values(people)) {
      let sumRev = 0, sumView = 0, sumDur = 0, liveDays = 0
      const acus = []
      for (const d of days) {
        const a = p.days[d]
        if (!a) continue
        sumRev += a[0] || 0
        sumView += a[1] || 0
        sumDur += a[2] || 0
        if ((a[2] || 0) > 0) { liveDays++; if (a[6] != null) acus.push(a[6]) }
      }
      if (sumRev > 0) revArr.push(sumRev)
      if (sumRev > 0) viewArr.push(sumView)
      if (sumRev > 0 && acus.length) acuArr.push(mean(acus))
      if (liveDays > 0) durArr.push(sumDur / liveDays)
    }
    const desc = a => a.sort((x, y) => y - x)
    const pack = {
      scopeStart, scopeEnd, elapsedDays: days.length,
      revSorted: desc(revArr), viewSorted: desc(viewArr), acuSorted: desc(acuArr), durSorted: desc(durArr),
      dayRev: Object.fromEntries(days.map(d => [d, dayRevSorted[d] || []])),
      dayRevAll: dayRevAll ? Object.fromEntries(days.map(d => [d, dayRevAll(d)])) : {},
    }
    rankCache.set(month, pack)
    return pack
  }

  // 事件去重：同日多次只保留时间最晚的一条作为当日代表，标记同日条数
  function dedupEvents(u, kind) {
    const list = (people[u]?.events || [])
      .filter(e => e.kind === kind && !(kind === '调试' && e.reason === '同日后续已替换'))
      .slice().sort((a, b) => (a.date + '|' + (a.time || '') + '|' + (a.id || '')).localeCompare(b.date + '|' + (b.time || '') + '|' + (b.id || '')))
    const byDay = new Map()
    for (const e of list) {
      if (!byDay.has(e.date)) byDay.set(e.date, { last: e, count: 0 })
      byDay.get(e.date).count++
    }
    return [...byDay.values()].map(({ last, count }) => ({ ...last, sameDayCount: count }))
      .sort((a, b) => a.date.localeCompare(b.date))
  }

  const effCache = new Map()
  function effectsFor(u, kind) {
    const ck = u + ':' + kind
    if (effCache.has(ck)) return effCache.get(ck)
    const evs = dedupEvents(u, kind)
    const W = kind === '调试' ? 7 : 3
    const minPost = kind === '调试' ? 3 : 2
    const days = people[u]?.days || {}
    const rows = evs.map((e, idx) => {
      const d = e.date
      const prev = idx > 0 ? evs[idx - 1] : null
      const pre = pre7(u, d, 0)
      const preOfficial = pre.full && pre.dates.every(x => x >= '2026-12-01' && mktRevMap.has(x))
      let preShareMean = null
      if (preOfficial) preShareMean = mean(pre.dates.map(x => (pre7val(u, x) / mktRevMap.get(x))))

      const winEnd = shiftDay(d, W), obsEnd = winEnd <= end ? winEnd : end
      let obsDays = 0
      if (obsEnd >= shiftDay(d, 1)) obsDays = Math.round((Date.parse(obsEnd) - Date.parse(d)) / DAY_MS)
      const complete = winEnd <= end

      const postLiveDates = [], postRevs = [], postShares = []
      for (let t = shiftDay(d, 1); t <= winEnd; t = shiftDay(t, 1)) {
        const a = days[t]
        if (!a || !(a[2] > 0) || a[0] == null) continue
        postLiveDates.push(t); postRevs.push(a[0])
        if (mktRevMap.get(t) > 0) postShares.push(a[0] / mktRevMap.get(t))
      }
      const postN = postRevs.length
      const postMean = postN ? mean(postRevs) : null
      const rawChg = complete && pre.full && postN > 0 && pre.mean > 0 ? postMean / pre.mean - 1 : null
      const postShareMean = postShares.length ? mean(postShares) : null
      const shareChg = complete && preOfficial && postN >= 1 && postShareMean != null && preShareMean > 0 ? postShareMean / preShareMean - 1 : null

      // 后窗内是否还有同类型后续事件（窗口重叠/再次更换）
      let overlap = 0
      for (let j = idx + 1; j < evs.length; j++) {
        const od = evs[j].date
        if (od > d && od <= winEnd) overlap++
        if (od > winEnd) break
      }

      let status = '可比'
      if (!complete) status = '观察中'
      else if (!pre.full) status = '基线不足'
      else if (postN < minPost) status = '开播不足'

      const personNext = prev ? prev.person : null
      const changed = prev ? (e.person !== prev.person) : null
      const row = {
        id: e.id, date: d, person: e.person, prevPerson: personNext, changed,
        style: e.style || '', sameDayCount: e.sameDayCount || 1, photos: e.photos || 0,
        preMean: pre.mean, preN: pre.n, preOfficial,
        postMean, postN, postObsDays: obsDays, winDays: W, postRevSum: postRevs.reduce((s, v) => s + v, 0),
        rawChg, shareChg, shareComparable: preOfficial,
        overlap, status, minPost,
        benchEligible: complete && pre.full && postN >= minPost,
      }
      return row
    })
    // 排序倒序（新事件在前）供页面展示，同时缓存按日期索引用于对照过滤
    effCache.set(ck, rows)
    return rows
  }

  const revSeries = new Map()
  function pre7val(u, date) {
    // pre.dates 中的日期必有值，直接取序列 map
    return seriesOf(u, 0).map.get(date)
  }

  // 构建全公司分组基准 + 按日期的「同期未做该服务」对照分布（一次性缓存）
  let benchCache = null
  function buildBench() {
    if (benchCache) return benchCache
    const groups = {
      tuneChanged: [], tuneSame: [], makeChanged: [], makeSame: [], makeChangedClean: [],
    }
    for (const u of Object.keys(people)) {
      for (const r of effectsFor(u, '调试')) {
        if (r.changed === true) groups.tuneChanged.push(r)
        else if (r.changed === false) groups.tuneSame.push(r)
      }
      for (const r of effectsFor(u, '化妆')) {
        if (r.changed === true) groups.makeChanged.push(r)
        if (r.changed === true && r.overlap === 0) groups.makeChangedClean.push(r)
        if (r.changed === false) groups.makeSame.push(r)
      }
    }
    const summarize = (rows, minPost) => {
      const el = rows.filter(r => r.benchEligible)
      const sh = el.filter(r => r.shareChg != null)
      return {
        nTotal: rows.length, n: el.length, nShare: sh.length,
        rawMed: median(el.map(r => r.rawChg)),
        shareMed: sh.length ? median(sh.map(r => r.shareChg)) : null,
        shareUpPct: sh.length ? sh.filter(r => r.shareChg > 0).length / sh.length : null,
      }
    }

    // 同期对照：对每个事件日期 d，找出窗口前后 [d-7, d+W] 内均无该类型服务事件、且满足可比条件的主播
    const controls = { '调试': {}, '化妆': {} }
    const allU = Object.keys(people)
    const tuneDatesByU = new Map(), makeDatesByU = new Map()
    for (const u of allU) {
      tuneDatesByU.set(u, effectsFor(u, '调试').map(r => r.date).sort())
      makeDatesByU.set(u, effectsFor(u, '化妆').map(r => r.date).sort())
    }
    for (const kind of ['调试', '化妆']) {
      const W = kind === '调试' ? 7 : 3, minPost = kind === '调试' ? 3 : 2
      const dMap = kind === '调试' ? tuneDatesByU : makeDatesByU
      for (const d of mktDates) {
        const lo = shiftDay(d, -7), hi = shiftDay(d, W)
        if (hi > end) { controls[kind][d] = null; continue } // 后窗未走完，无需计算对照
        const winEnd = hi
        const rawArr = [], shArr = []
        for (const u of allU) {
          const arr = dMap.get(u)
          // 区间 [lo, hi] 内是否有该服务事件
          const i = lowerBound(arr, lo)
          if (i < arr.length && arr[i] <= hi) continue
          // 前基线（官方口径份额需要 preOfficial）
          const pre = pre7(u, d, 0)
          if (!pre.full || !(pre.mean > 0)) continue
          const days = people[u].days
          const postR = [], postS = []
          for (let t = shiftDay(d, 1); t <= winEnd; t = shiftDay(t, 1)) {
            const a = days[t]
            if (!a || !(a[2] > 0) || a[0] == null) continue
            postR.push(a[0])
            if (mktRevMap.get(t) > 0) postS.push(a[0] / mktRevMap.get(t))
          }
          if (postR.length < minPost) continue
          const pm = mean(postR)
          rawArr.push(pm / pre.mean - 1)
          if (pre.dates.every(x => x >= '2026-12-01') && postS.length === postR.length && postS.length > 0) {
            const preS = mean(pre.dates.map(x => pre7val(u, x) / mktRevMap.get(x)))
            if (preS > 0) shArr.push(mean(postS) / preS - 1)
          }
        }
        controls[kind][d] = { n: rawArr.length, rawMed: median(rawArr), shareMed: shArr.length ? median(shArr) : null, shareN: shArr.length }
      }
    }

    benchCache = {
      tuneChanged: summarize(groups.tuneChanged, 3),
      tuneSame: summarize(groups.tuneSame, 3),
      makeChanged: summarize(groups.makeChanged, 2),
      makeSame: summarize(groups.makeSame, 2),
      makeChangedClean: summarize(groups.makeChangedClean, 2),
      controls, lessonCoRate,
      preHostCount: Object.keys(prebase).length,
    }
    return benchCache
  }

  function get(host, month) {
    if (!Object.hasOwn(people, host)) throw Error('主播不存在')
    month = /^\d{4}-\d{2}$/.test(month || '') ? month : end.slice(0, 7)
    const bench = buildBench()
    const tune = effectsFor(host, '调试').slice().reverse().map(r => ({ ...r, control: bench.controls['调试'][r.date] || null }))
    const make = effectsFor(host, '化妆').slice().reverse().map(r => ({ ...r, control: bench.controls['化妆'][r.date] || null }))

    // 11 月同期累计（按当月已过天数对齐 11 月同日起止）
    const pack = rankPack(month)
    const scopeEndDay = Number(pack.scopeEnd.slice(8, 10))
    let novRev = 0, novView = 0, novHas = false
    for (const [d, a] of Object.entries(prebase[host] || {})) {
      if (Number(d.slice(8, 10)) <= scopeEndDay) { novRev += a[0] || 0; novView += a[1] || 0; novHas = true }
    }

    return {
      end, month, mkt: { dates: mktDates, rev: mktRevArr, live: mktLiveArr },
      rank: pack, pre: prebase[host] || {},
      novSame: { rev: novHas ? novRev : null, view: novHas ? novView : null },
      effects: { tune, make },
      bench: {
        tuneChanged: bench.tuneChanged, tuneSame: bench.tuneSame,
        makeChanged: bench.makeChanged, makeSame: bench.makeSame, makeChangedClean: bench.makeChangedClean,
        lessonCoRate: bench.lessonCoRate, preHostCount: bench.preHostCount,
      },
    }
  }

  return get
}
