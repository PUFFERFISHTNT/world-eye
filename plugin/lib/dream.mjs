/**
 * lib/dream.mjs —— 夜间巩固的「合并计划」（2026-11-01 22:3x）
 * ============================================================================
 * 学自 SeekMemory 的 Dream（app_dream_policy.py）：
 *   · 每日一次、幂等、可续、预算有上限；
 *   · 先出「计划」给人看，**不直接改库**，执行阶段只追加 consolidation 记录、不删旧。
 *
 * 这一层是纯函数 + 纯本地：不调模型、不读时钟以外的外部状态、不写任何记忆文件。
 * 它只回答一个问题：这批记录里，哪些是同一件事记了两遍、哪些事实键在打架、
 * 哪些取代链太长该收成一句话、哪些该挪进 archive。
 *
 * 设计取舍（2026-11-01）：
 *   · 写入侧已经有 fingerprint 去重 + factKey 自动 supersede，所以线上真正的
 *     「近重复」应该接近 0。真跑出来一堆才是 bug，不是功能 —— 计划先把这条量出来。
 *   · 相似度用汉字二元组 + 拉丁词做 Jaccard（不依赖 embedding），可复现、零成本；
 *     文档里带阈值，调参只认整组，不认单个例子。
 *   · 只读：CLI 跑完会核对 records.jsonl 的 sha256（见 scripts/dream-plan.mjs）。
 * ============================================================================
 */

import { createHash } from 'node:crypto'
import { strengthOf } from './memory-rank.mjs'

const BUCKET_MS = 5 * 60 * 1000

export const DREAM_THRESHOLDS = {
  // 近重复：gist 很像 + detail 也对得上；或 gist 几乎一字不差（复述）
  nearDupGist: 0.72,
  nearDupDetail: 0.3,
  nearDupGistOnly: 0.9,
  // 两边 detail 都不短、又对不上，就当不同事件（进度日志），不合并
  nearDupLongDetail: 0.25,
  // 取代链多长才值得收成一条 summary
  chainMin: 3,
  /* 2026-11-10 21:4x（派单第 3 条）：从「按时间整批收」改成「按簇复发才收」。
   * 只看**还没被索引过**的同簇记录：它们在最近 chainWindowDays 天里要跨至少
   * chainMinRecur 个不同的日子出现，才算「复发」，才值得收链。
   * 为什么按天而不是按条：同一天里连打五版（一次工作里的连续修正）不是复发；
   * 跨天再回来才是。实测（scripts/bench-dream-recur.mjs）现状口径 8 条候选里 7 条是
   * 单日爆改；按天算 N=1 全留、N=2 只剩 1 条真跨天的、N=3 连它也砍掉 → 取 2。
   * 窗口 30 天照 design-dream-v2：冷簇（30 天内没新条目）不收，原条一条不删。 */
  chainWindowDays: 30,
  chainMinRecur: 2,
  // 归档：超过 archiveDays、不是长期事实、不是高重要度
  archiveImportanceMax: 0.8,
}

const norm = (s) => String(s ?? '').toLowerCase()

/** 汉字二元组 + 拉丁词/数字；中文没有空格，所以用滑动窗口。 */
export function tokensOf(text) {
  const s = norm(text)
  const out = new Set()
  for (const run of s.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const r = run[0]
    for (let i = 0; i < r.length - 1; i++) out.add(r.slice(i, i + 2))
  }
  for (const w of s.split(/[^\p{L}\p{N}]+/u)) {
    if (w.length >= 2 && !/^\d+$/.test(w)) out.add(w)
  }
  return out
}

const bare = (s) => String(s ?? '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()

/** 编辑距离：短句换一个词（用/必）时，二元组会碎成两半，字符级还能认出来。 */
export function editDistance(a, b) {
  const x = bare(a)
  const y = bare(b)
  if (!x || !y) return Math.max(x.length, y.length)
  const m = x.length
  const n = y.length
  if (Math.abs(m - n) / Math.max(m, n) > 0.5) return Math.max(m, n) // 长度差太多，不可能是复述
  let prev = Array.from({ length: n + 1 }, (_, i) => i)
  let curr = new Array(n + 1).fill(0)
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    const t = prev; prev = curr; curr = t
  }
  return prev[n]
}

export function editSim(a, b) {
  const x = bare(a)
  const y = bare(b)
  if (!x || !y) return 0
  return 1 - editDistance(x, y) / Math.max(x.length, y.length)
}

/** 「同一句话换几个字」：长句容 3 字差，短句容 2 字差。语义改写不在这个函数的范围里。 */
export function nearSameText(a, b) {
  const x = bare(a)
  const y = bare(b)
  if (!x || !y || Math.min(x.length, y.length) < 6) return false
  if (Math.abs(x.length - y.length) > 4) return false
  const d = editDistance(x, y)
  const limit = Math.max(x.length, y.length) >= 20 ? 3 : 2
  return d <= limit
}

/** gist 相似度取「词袋」和「字符级」的较大值：换词、换序、加语气词都不至于漏。 */
export function gistSimOf(a, b, tokA, tokB) {
  const jac = jaccard(tokA || tokensOf(a), tokB || tokensOf(b))
  if (jac >= 0.82) return jac
  return Math.max(jac, editSim(a, b))
}

export function jaccard(a, b) {
  if (!a || !b || !a.size || !b.size) return 0
  let inter = 0
  const [small, big] = a.size <= b.size ? [a, b] : [b, a]
  for (const x of small) if (big.has(x)) inter += 1
  return inter / (a.size + b.size - inter)
}

const dayKeyOf = (ts) => {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export const bucketOf = (now = Date.now()) => Math.floor(now / BUCKET_MS) * BUCKET_MS

export const supersededSetOf = (records = []) => {
  const set = new Set()
  for (const r of records) {
    for (const id of String(r?.supersedes || '').split(',')) {
      const v = id.trim()
      if (v) set.add(v)
    }
  }
  return set
}

/* 并查集：把「两两相似」的零散记录聚成一组，避免同一个重复被拆成三段。 */
const makeUnionFind = (n) => {
  const p = Array.from({ length: n }, (_, i) => i)
  const find = (x) => {
    while (p[x] !== x) { p[x] = p[p[x]]; x = p[x] }
    return x
  }
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) p[rb] = ra }
  return { find, union }
}

/**
 * @param {Array} records  records.jsonl + archive 的记录（归档的带 __archived）
 * @param {object} opts    { now, archiveDays, thresholds, maxItemsPerGroup, agedDays }
 * @returns {{meta, inventory, counts, items, markdown}}
 */
export function analyze(records = [], opts = {}) {
  const realNow = Number(opts.now) || Date.now()
  // 所有判断都对齐到 5 分钟桶：同一个桶里重跑，正文一字不差（不碎 prompt cache、便于比对）
  const now = bucketOf(realNow)
  const archiveDays = Number(opts.archiveDays ?? 120)
  const T = { ...DREAM_THRESHOLDS, ...(opts.thresholds || {}) }
  const aged = Math.max(0, Number(opts.agedDays) || 0)
  const shiftMs = aged * 86400e3
  const maxPerGroup = Math.max(1, Number(opts.maxItemsPerGroup ?? 8))

  const rows = []
  for (const raw of records) {
    if (!raw || typeof raw !== 'object' || !raw.id) continue
    const ts = Date.parse(raw.ts) || 0
    // --aged 只在内存里拨时间（验归档规则），不写盘
    rows.push({ ...raw, __ts: ts ? ts - shiftMs : 0 })
  }
  const superseded = supersededSetOf(rows)
  const byId = new Map(rows.map((r) => [r.id, r]))
  const isSup = (r) => superseded.has(r.id)
  const active = rows.filter((r) => !r.__archived && !isSup(r))
  const byAge = active.slice().sort((a, b) => b.__ts - a.__ts)

  /* ── 盘点 ─────────────────────────────────────────────── */
  const kinds = {}
  for (const r of rows) kinds[r.kind || 'note'] = (kinds[r.kind || 'note'] || 0) + 1
  const spanDays = rows.length
    ? Math.max(0, (now - Math.min(...rows.map((r) => r.__ts || now))) / 86400e3)
    : 0
  const inventory = {
    total: rows.length,
    active: active.length,
    archived: rows.filter((r) => r.__archived).length,
    superseded: rows.filter((r) => isSup(r)).length,
    longTerm: rows.filter((r) => r.longTerm).length,
    kinds,
    oldest: byAge.length ? byAge[byAge.length - 1].ts : null,
    newest: byAge.length ? byAge[0].ts : null,
    spanDays: Number(spanDays.toFixed(1)),
    agedDays: aged,
    archiveDays,
  }

  const items = []
  const push = (item) => items.push({ key: item.key, ...item })

  /* ── 1. 完整性：悬空 supersedes / 指纹重复 / 坏记录 ───────── */
  const dangling = []
  for (const r of rows) {
    const ids = String(r.supersedes || '').split(',').map((s) => s.trim()).filter(Boolean)
    const missing = ids.filter((id) => !byId.has(id))
    if (missing.length) dangling.push({ id: r.id, missing })
  }
  const fpGroups = new Map()
  for (const r of active) {
    if (!r.fingerprint) continue
    const arr = fpGroups.get(r.fingerprint) || []
    arr.push(r.id)
    fpGroups.set(r.fingerprint, arr)
  }
  const fpDup = [...fpGroups.entries()].filter(([, ids]) => ids.length > 1)
  const badTs = rows.filter((r) => !r.__ts || Number.isNaN(Date.parse(r.ts))).map((r) => r.id)

  if (dangling.length) {
    push({
      kind: 'integrity',
      action: 'fix-reference',
      ids: dangling.map((d) => d.id).sort(),
      detail: dangling.slice(0, maxPerGroup).map((d) => `${d.id} → 找不到 ${d.missing.join(',')}`),
      why: `${dangling.length} 条 supersedes 指向了不存在的记录；不影响召回，但「已被取代」的判断会漏。`,
      key: `integrity:dangling:${dangling.length}`,
    })
  }
  if (fpDup.length) {
    push({
      kind: 'integrity',
      action: 'merge-duplicate',
      ids: fpDup.flatMap(([, ids]) => ids).sort(),
      detail: fpDup.slice(0, maxPerGroup).map(([fp, ids]) => `${fp}: ${ids.join(' / ')}`),
      why: `${fpDup.length} 组记录 fingerprint 相同（同一句被写了两次）——这是写入侧去重漏了，先查再合并。`,
      key: `integrity:fingerprint:${fpDup.length}`,
    })
  }
  if (badTs.length) {
    push({
      kind: 'integrity',
      action: 'review',
      ids: badTs.sort().slice(0, maxPerGroup),
      detail: rows.filter((r) => badTs.includes(r.id)).slice(0, maxPerGroup).map((r) => `${r.id} ts=${r.ts}`),
      why: `${badTs.length} 条记录时间戳坏了，排序/衰减会把它当最旧。`,
      key: `integrity:ts:${badTs.length}`,
    })
  }

  /* ── 2. factKey 打架（同一个键有两条以上还都活着）─────────── */
  const keyGroups = new Map()
  for (const r of rows) {
    const k = String(r.factKey || '').trim()
    if (!k) continue
    const arr = keyGroups.get(k) || []
    arr.push(r)
    keyGroups.set(k, arr)
  }
  const conflicts = []
  for (const [k, arr] of keyGroups) {
    // 2026-11-02：Dream 自己写的 summary 不是「新说法」，不算事实键打架
    const live = arr.filter((r) => !r.__archived && !isSup(r) && !r.consolidation)
    if (live.length < 2) continue
    live.sort((a, b) => b.__ts - a.__ts)
    conflicts.push({ k, live })
    push({
      kind: 'fact-conflict',
      action: 'supersede-older',
      ids: live.map((r) => r.id).sort(),
      keeper: live[0].id,
      detail: live.map((r) => `${r.id} ${r.ts} ${String(r.gist || '').slice(0, 60)}`),
      why: `事实键「${k}」有 ${live.length} 条同时有效；最新那条是 ${live[0].id}，旧的应标被取代。`,
      key: `factconflict:${k}`,
    })
  }

  /* ── 3. 取代链太长：该收成一句 summary（执行阶段才花钱）──── */
  const chains = []
  const chainCold = []
  let summaryCovered = 0
  const coveredBySummary = (arr) => {
    const sums = arr.filter((r) => r.consolidation === 'dream' && !r.__archived && !isSup(r))
    return sums.some((s) => {
      const from = new Set(String(s.consolidatedFrom || '').split(',').map((x) => x.trim()).filter(Boolean))
      const versions = arr.filter((r) => !r.consolidation)
      return versions.length > 0 && versions.every((r) => from.has(r.id))
    })
  }
  /* 2026-11-10 21:4x（派单第 3 条）：复发门。
   * 「还没进过索引」= 不在任何 dream 索引条的 consolidatedFrom 里。已经收过的那些
   * 不算复发，否则同簇每多一个版本就会再收一条重叠的索引（库里现在已有 4 个键
   * 背着 2–3 条重叠索引，就是这么来的）；这一刀只决定「现在要不要收」，不动旧条。 */
  const coveredIds = new Set()
  for (const r of rows) {
    if (r.consolidation !== 'dream') continue
    for (const id of String(r.consolidatedFrom || '').split(',')) {
      const v = id.trim()
      if (v) coveredIds.add(v)
    }
  }
  const chainWindowDays = Math.max(1, Number(T.chainWindowDays) || 30)
  const chainMinRecur = Math.max(1, Math.floor(Number(T.chainMinRecur) || 1))
  const chainCutoff = now - chainWindowDays * 86400e3
  for (const [k, arrAll] of keyGroups) {
    // 版本 = 真正说过的话；Dream 的 summary 不算一次「说法」（否则收完还会再收一遍）
    const arr = arrAll.filter((r) => !r.consolidation)
    if (arr.length < T.chainMin) continue
    if (conflicts.some((c) => c.k === k)) continue // 先修打架，再谈收链
    if (coveredBySummary(arrAll)) { summaryCovered += 1; continue } // 已经收过同一批
    /* 复发：窗口内、还没进索引的同簇记录，出现在几个不同的日子里。
     * 同一天里连打五版（一次工作里的连续修正）只算一天，不叫复发。 */
    const fresh = arr.filter((r) => r.__ts >= chainCutoff && !coveredIds.has(r.id))
    const recurDays = new Set(fresh.map((r) => dayKeyOf(r.__ts)).filter(Boolean)).size
    if (recurDays < chainMinRecur) {
      chainCold.push({ k, versions: arr.length, fresh: fresh.length, days: recurDays })
      continue
    }
    const sorted = arr.slice().sort((a, b) => a.__ts - b.__ts)
    chains.push({ k, arr: sorted })
    push({
      kind: 'consolidate',
      action: 'propose-summary',
      ids: sorted.map((r) => r.id).sort(),
      keeper: sorted[sorted.length - 1].id,
      detail: sorted.slice(-maxPerGroup).map((r) => `${r.id} ${r.ts} ${String(r.gist || '').slice(0, 60)}`),
      preview: chainSummary(k, sorted),
      recur: { days: recurDays, fresh: fresh.length, windowDays: chainWindowDays, minRecur: chainMinRecur },
      // 说准话：默认召回已经把被取代的旧条滤掉了（core.mjs 的 supersededHidden），
      // 所以收 summary 不是为了「少扫链」，而是——最新一条常常只是增量，读的人还得自己拼。
      why: `事实键「${k}」在最近 ${chainWindowDays} 天里复发 ${recurDays} 天（${fresh.length} 条还没进索引，共 ${arr.length} 版），默认召回只给最后一次（常常是增量，不是完整状态）；收成一条 summary = 一句话拿到现在的结论，旧链保留、deep 还查得到。`,
      key: `chain:${k}`,
    })
  }

  /* ── 4. 近重复（只读检测；写入侧本来该拦住）─────────────── */
  const live = active.filter((r) => String(r.gist || '').trim() && !r.consolidation)
  const g = live.map((r) => tokensOf(r.gist))
  const d = live.map((r) => tokensOf(r.detail))
  // 分词表：低频词当阻塞键，别做 O(n²)
  const df = new Map()
  for (const set of g) for (const t of set) df.set(t, (df.get(t) || 0) + 1)
  // 每条记录取「最稀有的 12 个词」当阻塞键：低频阈值在小库上会一张表都建不出来，
  // 但近重复恰恰共享一批只有它们才有的词 —— 按 df 升序取前几个最稳。
  const postings = new Map()
  const addPosting = (t, i) => {
    const arr = postings.get(t) || []
    if (arr.length < 250 && arr[arr.length - 1] !== i) arr.push(i)
    postings.set(t, arr)
  }
  for (let i = 0; i < live.length; i++) {
    const rare = [...g[i]].sort((a, b) => (df.get(a) || 0) - (df.get(b) || 0)).slice(0, 12)
    for (const t of rare) addPosting(t, i)
  }
  const uf = makeUnionFind(live.length)
  const pairScore = new Map()
  // 阻塞：只比较共享低频词的记录。小库直接全量（807 条约 0.3s），大库才走索引。
  const blocking = opts.exhaustive ? false : (opts.blocking ?? live.length > 2500)
  const pairs = []
  if (!blocking) {
    for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) pairs.push([i, j])
  } else {
    const seen = new Set()
    for (const arr of postings.values()) {
      for (let x = 0; x < arr.length; x++) {
        for (let y = x + 1; y < arr.length; y++) {
          const i = Math.min(arr[x], arr[y])
          const j = Math.max(arr[x], arr[y])
          const k = `${i}|${j}`
          if (seen.has(k)) continue
          seen.add(k)
          pairs.push([i, j])
        }
      }
    }
  }
  let pairsScored = 0
  for (const [i, j] of pairs) {
    const a = live[i]
    const b = live[j]
    if (a.longTerm && b.longTerm) continue // 长期事实不自动合并
    pairsScored += 1
    const jac = jaccard(g[i], g[j])
    const gs = Math.max(jac, editSim(a.gist, b.gist))
    const same = nearSameText(a.gist, b.gist)
    if (gs < T.nearDupGist && !same) continue
    // 同一句话、不同数字 = 不同时点的快照（v12/v14、粉丝 1416/1429），不合并
    const numA = String(a.gist || '').match(/\d+(?:\.\d+)?/g) || []
    const numB = String(b.gist || '').match(/\d+(?:\.\d+)?/g) || []
    if (numA.length && numB.length && numA.join(',') !== numB.join(',')) continue
    const ds = jaccard(d[i], d[j])
    const substantive = String(a.detail || '').length >= 40 && String(b.detail || '').length >= 40
    // 细节也对得上 → 复述；细节短/空 → 只要正文几乎一字不差就算；细节都长且对不上 → 当进度日志，不合并
    const hit = ds >= T.nearDupDetail
      ? (same || jac >= T.nearDupGist)
      : (same && (!substantive || editDistance(a.gist, b.gist) <= 1))
    if (!hit) continue
    uf.union(i, j)
    pairScore.set(`${i}|${j}`, { gs, ds })
  }
  const clusters = new Map()
  for (let i = 0; i < live.length; i++) {
    const root = uf.find(i)
    const arr = clusters.get(root) || []
    arr.push(i)
    clusters.set(root, arr)
  }
  const nearDup = []
  for (const idxs of clusters.values()) {
    if (idxs.length < 2) continue
    const recs = idxs.map((i) => live[i]).sort((a, b) => b.__ts - a.__ts)
    const sims = []
    for (let x = 0; x < idxs.length; x++) {
      for (let y = x + 1; y < idxs.length; y++) {
        const a = idxs[x]
        const b = idxs[y]
        const s = pairScore.get(`${Math.min(a, b)}|${Math.max(a, b)}`)
        if (s) sims.push(s)
      }
    }
    const avgG = sims.length ? sims.reduce((n, s) => n + s.gs, 0) / sims.length : 0
    const keeper = recs.find((r) => String(r.detail || '').length >= 40) || recs[0]
    nearDup.push({ recs })
    push({
      kind: 'near-dup',
      action: 'merge',
      ids: recs.map((r) => r.id).sort(),
      keeper: keeper.id,
      detail: recs.slice(0, maxPerGroup).map((r) => `${r.id} ${r.ts} ${String(r.gist || '').slice(0, 60)}`),
      why: `${recs.length} 条说的是同一件事（gist 相似度均值 ${avgG.toFixed(2)}）；留 ${keeper.id}，其余标被取代。`,
      key: `neardup:${recs.map((r) => r.id).sort().join(',')}`,
    })
  }

  /* ── 5. 该归档（老、非长期、不高重要度）────────────────── */
  const archivable = []
  for (const r of active) {
    if (r.longTerm) continue
    const ageDays = (now - (r.__ts || 0)) / 86400e3
    if (ageDays < archiveDays) continue
    const imp = Number.isFinite(Number(r.importance)) ? Number(r.importance) : 0.5
    if (imp >= T.archiveImportanceMax) continue
    // 2026-11-04 03:xx：被回捞过、留存强度还在的不沉底（判据和 eye_archive 同一个函数）
    const hitsN = Number(r.__hits) || 0
    if (hitsN > 0 && strengthOf(r, { ageDays, hits: hitsN }) >= (opts.protectStrength ?? 0.08)) continue
    archivable.push(r)
  }
  if (archivable.length) {
    archivable.sort((a, b) => a.__ts - b.__ts)
    push({
      kind: 'archive',
      action: 'archive',
      ids: archivable.map((r) => r.id).sort(),
      detail: archivable.slice(0, maxPerGroup).map((r) => `${r.id} ${r.ts} ${String(r.gist || '').slice(0, 60)}`),
      why: `${archivable.length} 条超过 ${archiveDays} 天、不是长期事实；挪进 archive/（不删，deep 召回仍找得到）。`,
      key: `archive:${archivable.length}:${archivable.map((r) => r.id).sort().slice(0, 5).join(',')}`,
    })
  }

  /* ── 汇总 ─────────────────────────────────────────────── */
  const counts = {
    nearDup: nearDup.length,
    factConflict: conflicts.length,
    chain: chains.length,
    chainCold: chainCold.length,
    dangling: dangling.length,
    fingerprintDup: fpDup.length,
    badTs: badTs.length,
    archivable: archivable.length,
    summaryCovered,
    actionable: items.length,
  }
  const meta = {
    bucket: now,
    bucketAt: new Date(now).toISOString(),
    generatedAt: new Date(realNow).toISOString(),
    agedDays: aged,
    exhaustive: !blocking,
    pairsScored,
    thresholds: T,
    archiveDays,
    planId: planIdOf(items),
  }
  const plan = { meta, inventory, counts, items, markdown: '' }
  plan.markdown = renderMarkdown(plan)
  return plan
}

/** 计划指纹：只由「条目内容」决定，同一批数据跑两次一字不差（时间不进哈希）。 */
export function planIdOf(items = []) {
  const material = items
    .map((i) => `${i.kind}|${i.action}|${i.ids.join(',')}|${i.keeper || ''}`)
    .sort()
    .join('\n')
  // 轻量 sha1（node:crypto 在 lib 里也同步可用；这里手写 FNv 会噪，直接用 crypto）
  return createHash('sha1').update(material).digest('hex').slice(0, 16)
}

/** 本地模板收链：0 token。只取「现在」这一句，不加解释、不编原因。 */
export function chainSummary(k, sorted = [], { maxGist = 80 } = {}) {
  if (!sorted.length) return ''
  const last = sorted[sorted.length - 1]
  const first = sorted[0]
  const d = (ts) => {
    const x = new Date(ts)
    if (Number.isNaN(x.getTime())) return '?'
    const p = (n) => String(n).padStart(2, '0')
    return `${p(x.getMonth() + 1)}-${p(x.getDate())}`
  }
  const gist = String(last.gist || '').replace(/\s+/g, ' ').trim().slice(0, maxGist)
  const span = d(first.ts) === d(last.ts) ? d(last.ts) : `${d(first.ts)}→${d(last.ts)}`
  return `${k}：共 ${sorted.length} 次更新（${span}），最新「${gist}」`
}

const shortTs = (ts) => {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return String(ts || '').slice(0, 16)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const KIND_LABEL = {
  integrity: '完整性',
  'fact-conflict': '事实键打架',
  'near-dup': '近重复',
  consolidate: '取代链该收',
  archive: '该归档',
}
const ACTION_LABEL = {
  'fix-reference': '修引用',
  merge: '合并',
  'merge-duplicate': '合并重复',
  review: '人看一眼',
  'supersede-older': '旧的标被取代',
  'propose-summary': '收成 summary（模板 0 token，要润色再开模型）',
  archive: '挪进 archive',
}

export function renderMarkdown(plan) {
  const { meta, inventory, counts, items } = plan
  const L = []
  L.push(`# 睡前合并计划 · ${shortTs(meta.bucketAt)}（桶 ${String(new Date(meta.bucketAt).getHours()).padStart(2, '0')}:${String(new Date(meta.bucketAt).getMinutes()).padStart(2, '0')}）`)
  L.push('')
  L.push('> 只读计划：这份文件不改库里任何一条。要执行得等我点头，执行也只会**追加** consolidation 记录，不删旧。')
  L.push(`> 计划指纹 \`${meta.planId}\` · 同一批数据重跑指纹不变${meta.agedDays ? ` · **时间模拟 +${meta.agedDays} 天**（只影响本报告，不写盘）` : ''}`)
  L.push('')
  L.push('## 盘点')
  L.push('')
  L.push(`- 记录 ${inventory.total} 条：活着 ${inventory.active} / 归档 ${inventory.archived} / 已被取代 ${inventory.superseded}`)
  L.push(`- 种类：${Object.entries(inventory.kinds).map(([k, n]) => `${k} ${n}`).join(' · ')}`)
  L.push(`- 长期事实 ${inventory.longTerm} 条 · 跨度 ${inventory.spanDays} 天（${shortTs(inventory.oldest)} → ${shortTs(inventory.newest)}）`)
  L.push(`- 归档线：${inventory.archiveDays} 天，非长期事实、重要度 < ${meta.thresholds.archiveImportanceMax}`)
  L.push('')
  L.push('## 结果')
  L.push('')
  if (!items.length) {
    L.push('**干净。** 0 组近重复、0 处事实键打架、0 处悬空引用、0 条该归档。')
    L.push('')
    L.push('这不是没跑：写入侧的 fingerprint 去重和 factKey 自动取代确实把重复挡在门口了。')
  } else {
    L.push(`共 ${items.length} 项：近重复 ${counts.nearDup} · 事实键打架 ${counts.factConflict} · 取代链 ${counts.chain} · 悬空引用 ${counts.dangling} · 指纹重复 ${counts.fingerprintDup} · 该归档 ${counts.archivable}。`)
    L.push('')
    const order = ['integrity', 'fact-conflict', 'near-dup', 'consolidate', 'archive']
    items.slice().sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.key.localeCompare(b.key))
      .forEach((it, n) => {
        L.push(`### ${n + 1}. ${KIND_LABEL[it.kind] || it.kind} → ${ACTION_LABEL[it.action] || it.action}`)
        L.push('')
        L.push(`- 指纹 \`${it.key}\` · ${it.ids.length} 条${it.keeper ? ` · 建议留 \`${it.keeper}\`` : ''}`)
        L.push(`- ${it.why}`)
        if (it.preview) {
          L.push(`- 拟收成（本地模板，0 token）：${it.preview}`)
        }
        if (it.detail?.length) {
          L.push('')
          for (const line of it.detail.slice(0, 8)) L.push(`  - ${line}`)
          if (it.ids.length > 8) L.push(`  - …另外 ${it.ids.length - 8} 条（见同名 .json）`)
        }
        L.push('')
      })
  }
  /* 冷簇不占「结果」里的条目，但要看得到 —— 不然「干净」会被误读成「没有链」。 */
  if (counts.chainCold) {
    L.push(`另有 ${counts.chainCold} 条键这阵子没复发（窗口 ${meta.thresholds.chainWindowDays} 天里，还没进索引的新记录凑不出 ${meta.thresholds.chainMinRecur} 个不同的日子），按「按簇复发才收」先不收；原条一条没动。`)
    L.push('')
  }
  L.push('')
  L.push('## 第二步（要模型，先算账）')
  L.push('')
  const chainCount = counts.chain
  if (chainCount) {
    // 粗略估算：每条链 ≈ 输入 900 tok + 输出 180 tok；DeepSeek 谷时价，量级而已
    const inTok = chainCount * 900
    const outTok = chainCount * 180
    L.push(`- 上面每条的「拟收成」都是本地模板拼的，**0 token**；先按这个写，够用就不用开模型。`)
    L.push(`- 要模型润色（把增量细节读成一句人话、去重原因）也就 ${callRange(chainCount)} 次调用、输入 ${inTok} tok / 输出 ${outTok} tok。`)
    L.push('- 按 SeekMemory 的规矩：一天一批、最多 12 批、可续跑（每批结束写进度，断了从下一批开始）。')
    L.push('- 执行前先备份 + 记录 sha256，跑完核对「只多不少」；写进去的是新记录，旧链一条不删。')
  } else {
    L.push('- 没有要收的取代链 → **这一步不用开模型**，0 调用 0 token。')
  }
  L.push('')
  L.push('---')
  L.push('生成方式：`node scripts/dream-plan.mjs --write`（纯本地，40–200ms，不花 token）')
  return `${L.join('\n')}\n`
}

function callRange(n) {
  return `${n}–${n * 2}`
}
