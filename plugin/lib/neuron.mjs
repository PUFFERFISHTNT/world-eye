/**
 * lib/neuron.mjs —— 事实链（记忆神经元）的数据层
 * ============================================================================
 * 2026-11-02 00:0x 从 scripts/memory-neuron.mjs 里抽出来。
 * 为什么要抽：主人要「把神经元并进记忆大脑」——同一份图，静态页（memory-neuron.html）
 * 和控制台的 /api/graph?view=facts 都用它；两边各写一份迟早走样。
 *
 * 这里只有读和算：读 records.jsonl、按 factKey 聚成节点、算取代边。
 * 不写任何文件、不调模型、不碰时钟（除非调用方传 now）。
 *
 * 节点的口径（2026-11-01 23:4x 定的，2026-11-02 01:5x 补）：
 *   · 一个 factKey = 一个节点；只有一条记录、又没有取代链的键默认不画（那是孤岛，画上去全是点）；
 *     传 includeSingles=true 才画成小暗点 —— 控制台 /api/graph?view=facts 和静态页现在默认都开；
 *   · 节点里的 versions 按时间正序，带 superseded 标记；detail 用最新活着那条；
 *   · 「相关」= 同对象前缀（factKey 第一个 `.` 之前）+ 显式跨键 supersedes，不是标签、不是向量。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const KIND_COLOR = {
  note: '#5b8def',
  insight: '#43c6ac',
  preference: '#f0a35e',
  correction: '#e35d6a',
  question: '#d8c04a',
  world: '#a97bd6',
}

export const neuronHome = () => process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
export const neuronRecordsPath = (root = neuronHome()) => join(root, 'memory', 'records.jsonl')
export const neuronHtmlPath = (root = neuronHome()) => join(root, 'state', 'memory-neuron.html')

export function sha256(buf) { return createHash('sha256').update(buf).digest('hex') }

/** 读热记录（不读 archive：这张图看的是「现在还在用的链」）。坏行跳过。 */
export function loadRecords(root = neuronHome()) {
  const file = neuronRecordsPath(root)
  if (!existsSync(file)) return { rows: [], sha: '', bytes: 0, file }
  const buf = readFileSync(file)
  const rows = []
  for (const line of buf.toString('utf8').split('\n')) {
    const s = line.trim()
    if (!s) continue
    try { rows.push(JSON.parse(s)) } catch { /* 坏行跳过，统计里会体现 */ }
  }
  return { rows, sha: sha256(buf), bytes: buf.length, file }
}

/** 「相关」的另一半：同对象前缀（`视频.ep04` → `视频`） */
export function prefixOf(nodeOrKey) {
  const k = typeof nodeOrKey === 'string' ? nodeOrKey : (nodeOrKey?.id || nodeOrKey?.label || '')
  const i = String(k).indexOf('.')
  return i > 0 ? String(k).slice(0, i) : String(k)
}

const tsOf = (r) => Date.parse(r?.ts) || 0

/* ── 重要性 / 时间线（2026-11-09 23:4x 主人）─────────────────────────────
 * 「记忆星图做一下重要性和时间线的排布。不然我找不到最新的节点」
 * 「越重要的越醒目，时间最新的在最外面」
 *
 * 口径：
 *   · imp  = 这个键有多要紧（0–1）。长期事实、改过多次、收过 summary、correction/insight
 *            这几样抬分；节点半径和亮度跟它走 —— 越重要越醒目。
 *   · fresh = 这个键有多新（0–1）。按最新一条的时间算，14 天线性衰减到 0。
 *            排布跟它走 —— 同团的节点按时间从里往外摆，最新的落在最外圈。
 *   · 取哪几个画（limit 截断）也照顾新鲜度：老的大小再大，不能把今天新记的挤掉。
 * 两个都是算出来的量，不写库。
 * ───────────────────────────────────────────────────────────────────── */
const KIND_WEIGHT = { correction: 1, insight: 0.92, preference: 0.8, world: 0.8, note: 0.5, question: 0.55 }
const FRESH_DAYS = 14

/** 单节点重要性原始分（未归一） */
function importanceOf(node) {
  const n = Math.max(1, Number(node.count) || 1)
  const chain = Math.min(1, Math.log2(1 + n) / 3.2)          // 1 条=0.31，8 条=1
  return 0.34 * (node.longTerm ? 1 : 0)
    + 0.24 * chain
    + 0.18 * (node.hasSummary ? 1 : 0)
    + 0.16 * (KIND_WEIGHT[node.kind] ?? 0.5)
    + 0.08 * (n > 1 ? 1 : 0)
}

/** 这个键有多新：0（14 天前或更久）= 旧，1（刚刚）= 最新 */
export function freshnessOf(ts, now = Date.now()) {
  const t = Date.parse(ts) || 0
  if (!t) return 0
  const days = Math.max(0, (now - t) / 86400000)
  return Math.max(0, Math.min(1, 1 - days / FRESH_DAYS))
}

/**
 * @param {Array} rows records.jsonl 的记录
 * @param {object} opts { limit=120, includeSingles=false, now }
 */
export function buildGraph(rows = [], opts = {}) {
  const limit = Math.max(20, Number(opts.limit) || 120)
  const byId = new Map(rows.map((r) => [r.id, r]))
  const superseded = new Set()
  const dangling = []
  for (const r of rows) {
    if (r.replaced === true) superseded.add(r.id)
    for (const raw of String(r.supersedes || '').split(',')) {
      const id = raw.trim()
      if (!id) continue
      if (byId.has(id)) superseded.add(id)
      else dangling.push({ from: r.id, missing: id })
    }
  }

  const keyGroups = new Map()
  for (const r of rows) {
    const k = String(r.factKey || '').trim()
    if (!k) continue
    if (!keyGroups.has(k)) keyGroups.set(k, [])
    keyGroups.get(k).push(r)
  }

  const nodes = []
  const edges = []
  const drawn = new Set()
  for (const [k, arr] of keyGroups) {
    const sorted = arr.slice().sort((a, b) => tsOf(a) - tsOf(b))
    const hasLink = sorted.some((r) => String(r.supersedes || '').trim())
    if (sorted.length < 2 && !hasLink && !opts.includeSingles) continue
    const live = sorted.filter((r) => !superseded.has(r.id))
    const last = sorted[sorted.length - 1]
    const current = live[live.length - 1] || last
    nodes.push({
      id: k,
      label: k,
      prefix: prefixOf(k),
      count: sorted.length,
      live: live.length,
      /* 只有一条、也没改过口的键：includeSingles=true 时也画（2026-11-02 01:5x 主人「事实链内容咋这么少」），
         但前端用更小更暗的点，别和有版本链的混成一片。 */
      single: sorted.length < 2 && !hasLink,
      kind: current.kind || 'note',
      gist: String(current.gist || '').slice(0, 120),
      detail: String(current.detail || '').slice(0, 600),
      longTerm: !!sorted.some((r) => r.longTerm),
      ts: current.ts,
      ids: sorted.map((r) => r.id),
      hasSummary: sorted.some((r) => r.consolidation === 'dream'),
      versions: sorted.map((r) => ({
        id: r.id,
        ts: r.ts,
        kind: r.kind || 'note',
        gist: String(r.gist || '').slice(0, 140),
        detail: String(r.detail || '').slice(0, 400),
        superseded: superseded.has(r.id),
        consolidation: r.consolidation || '',
        longTerm: !!r.longTerm,
      })),
    })
    drawn.add(k)
    for (let i = 1; i < sorted.length; i += 1) {
      edges.push({ from: k, to: k, kind: 'update', label: sorted[i].supersedes ? '取代' : '更新' })
    }
  }

  // 跨键的显式 supersedes（很少，但有就画）
  const keyOfId = new Map()
  for (const [k, arr] of keyGroups) for (const r of arr) keyOfId.set(r.id, k)
  for (const r of rows) {
    for (const raw of String(r.supersedes || '').split(',')) {
      const id = raw.trim()
      if (!id || !byId.has(id)) continue
      const from = keyOfId.get(id)
      const to = keyOfId.get(r.id)
      if (from && to && from !== to && drawn.has(from) && drawn.has(to)) edges.push({ from, to, kind: 'cross', label: '引用' })
    }
  }

  const chains = [...keyGroups.entries()].map(([k, arr]) => ({
    k,
    n: arr.length,
    live: arr.filter((r) => !superseded.has(r.id)).length,
  }))

  /* 重要性 + 新鲜度：一遍算完，后面所有排序、半径、亮度都只读这两个数。 */
  const nowMs = Number(opts.now) || Date.now()
  const rawImp = nodes.map(importanceOf)
  const maxImp = rawImp.reduce((m, v) => Math.max(m, v), 1e-4)
  nodes.forEach((n, i) => {
    n.imp = Number(Math.sqrt(rawImp[i] / maxImp).toFixed(3))
    n.fresh = Number(freshnessOf(n.ts, nowMs).toFixed(3))
    n.ageDays = Number(Math.max(0, (nowMs - (Date.parse(n.ts) || nowMs)) / 86400000).toFixed(2))
  })
  const maxChain = chains.reduce((m, c) => Math.max(m, c.n), 0)
  const isolatedKeys = chains.filter((c) => c.n === 1).length

  let active = 0
  let archived = 0
  for (const r of rows) { if (r.__archived) archived += 1; else if (!superseded.has(r.id)) active += 1 }

  const stats = {
    total: rows.length,
    active,
    archived,
    superseded: superseded.size,
    dangling: dangling.length,
    factKeys: keyGroups.size,
    drawnNodes: nodes.length,
    drawnEdges: edges.length,
    drawnSingles: nodes.filter((n) => n.single).length,
    isolatedKeys,
    maxChain,
    recentNodes: nodes.filter((n) => n.fresh >= 0.5).length,
    topKeys: chains.slice().sort((a, b) => b.n - a.n).slice(0, 12),
  }

  /* 图只画前 limit 个最大的节点（静态页 400 / 控制台按滑块给），避免几百个点变毛线。
     2026-11-09 23:4x 主人「我找不到最新的节点」：截断改成「重要 × 新鲜」混合排 ——
     光按条数取，今天刚记下的单条键会被一堆老链子挤掉，图上永远看不到最新的。 */
  nodes.sort((a, b) => (0.62 * b.imp + 0.38 * b.fresh) - (0.62 * a.imp + 0.38 * a.fresh) || b.count - a.count || String(a.id).localeCompare(String(b.id)))
  const keep = new Set(nodes.slice(0, limit).map((n) => n.id))
  const keptNodes = nodes.filter((n) => keep.has(n.id))
  const keptEdges = edges.filter((e) => keep.has(e.from) && keep.has(e.to))

  return { stats, nodes: keptNodes, edges: keptEdges, dangling: dangling.slice(0, 20), rows }
}

/* ════════════════════════════════════════════════════════════════════════════
 * 大脑形布局 + 当下激活（2026-11-03 04:3x 主人）
 * 「那个记忆节点图可以做成大脑的样子，然后当前运行的会话包括出海和在岸。
 *   当前激活了哪些记忆信息节点，可以在图中显示激活。」
 *
 * 这里只算坐标和标记，不画：
 *   · brainLayout(nodes) —— 每个节点一个归一化坐标 (bx,by) ∈ 脑轮廓内，带脑区 lobe；
 *     同一对象前缀的键仍聚成一个小团（组心在脑区内，节点向日葵铺开，越界往组心收）；
 *   · sessionState(root) —— 在岸（门房）/ 出海（醒来）现在跑没跑、这一班什么时候起的；
 *   · loadActivation(root, sessions) —— 把 state/memory-activation.jsonl 里属于当前
 *     这两个会话时间窗的记录聚成「哪个节点被点亮了几次」。
 * 静态页和 /api/graph?view=facts 用同一份，别在两边各写一套。
 * ════════════════════════════════════════════════════════════════════════════ */

const BRAIN_SHAPES = [
  { x: 0, y: -0.14, rx: 0.80, ry: 0.98 },      // 大脑主体（额部略窄）
  { x: -0.66, y: 0.36, rx: 0.31, ry: 0.25 },   // 左颞叶鼓包
  { x: 0.66, y: 0.36, rx: 0.31, ry: 0.25 },    // 右颞叶鼓包
  { x: 0, y: 0.84, rx: 0.37, ry: 0.21 },       // 小脑
  { x: 0, y: 1.00, rx: 0.11, ry: 0.15 },       // 脑干
]

const LOBES = [
  { id: '额叶·左', x: -0.38, y: -0.72, r: 0.30 },
  { id: '额叶·右', x: 0.38, y: -0.72, r: 0.30 },
  { id: '顶叶·左', x: -0.44, y: -0.18, r: 0.30 },
  { id: '顶叶·右', x: 0.44, y: -0.18, r: 0.30 },
  { id: '颞叶·左', x: -0.62, y: 0.37, r: 0.27 },
  { id: '颞叶·右', x: 0.62, y: 0.37, r: 0.27 },
  { id: '枕叶·左', x: -0.24, y: 0.44, r: 0.24 },
  { id: '枕叶·右', x: 0.24, y: 0.44, r: 0.24 },
  { id: '小脑', x: 0, y: 0.84, r: 0.29 },
]

export const BRAIN_LOBES = LOBES

/** 点是否在脑轮廓内（大脑主体/颞叶/小脑三个椭圆的并集，原点在中心） */
export function inBrain(x, y) {
  return BRAIN_SHAPES.some((s) => ((x - s.x) / s.rx) ** 2 + ((y - s.y) / s.ry) ** 2 <= 1)
}

/** 归一化脑轮廓（星形：从原点按角度取最远边界） */
export function brainContour(steps = 240) {
  const pts = []
  for (let i = 0; i < steps; i += 1) {
    const a = (i / steps) * Math.PI * 2
    const ca = Math.cos(a), sa = Math.sin(a)
    let best = 0
    for (const s of BRAIN_SHAPES) {
      // ((t*ca - x)/rx)^2 + ((t*sa - y)/ry)^2 = 1 → A t² + B t + C = 0
      const A = (ca / s.rx) ** 2 + (sa / s.ry) ** 2
      const B = -2 * (ca * s.x / (s.rx ** 2) + sa * s.y / (s.ry ** 2))
      const C = (s.x / s.rx) ** 2 + (s.y / s.ry) ** 2 - 1
      const d = B * B - 4 * A * C
      if (d < 0) continue
      const t = (-B + Math.sqrt(d)) / (2 * A)
      if (t > best) best = t
    }
    if (best > 0) pts.push([Number((ca * best).toFixed(4)), Number((sa * best).toFixed(4))])
  }
  return pts
}

/** 脑纹（gyri）：确定性随机游走，只画在轮廓里；给客户端做背景用 */
export function brainGyri(count = 14, seed = 20261103) {
  let s = seed >>> 0
  const rnd = () => { s = (Math.imul(s ^ (s >>> 15), 2246822519) + 1013904223) >>> 0; return s / 4294967296 }
  const curves = []
  for (let k = 0; k < count; k += 1) {
    let a = rnd() * Math.PI * 2
    let r = 0.18 + rnd() * 0.62
    let x = Math.cos(a) * r, y = Math.sin(a) * r
    if (!inBrain(x, y)) continue
    const pts = [[x, y]]
    let dir = a + Math.PI / 2 + (rnd() - 0.5) * 1.2
    for (let i = 0; i < 26; i += 1) {
      dir += (rnd() - 0.5) * 0.55
      const nx = x + Math.cos(dir) * 0.035, ny = y + Math.sin(dir) * 0.035
      if (!inBrain(nx, ny)) { dir += Math.PI * (0.5 + rnd()); continue }
      x = nx; y = ny
      pts.push([Number(x.toFixed(4)), Number(y.toFixed(4))])
    }
    if (pts.length > 4) curves.push(pts)
  }
  return curves
}

const mulberry32 = (a) => () => {
  a |= 0; a = (a + 0x6D2B79F5) | 0
  let t = Math.imul(a ^ (a >>> 15), 1 | a)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/**
 * 把节点装进大脑：同前缀一团，团分到脑区，节点在团里向日葵铺开。
 * @param {Array} nodes buildGraph 的节点
 * @returns {{nodes: Array, lobes: Array}} 节点带 bx/by/lobe；lobes 带实际团坐标（给标签用）
 */
export function brainLayout(nodes = []) {
  const rnd = mulberry32(0x5eed)
  const groups = new Map()
  for (const n of nodes) {
    const p = n.prefix || '其它'
    if (!groups.has(p)) groups.set(p, [])
    groups.get(p).push(n)
  }
  // 只一条的键仍旧不单独占团：并进「其它」（图里是小暗点）
  const merged = new Map()
  for (const [p, arr] of groups) {
    const key = arr.length < 2 ? '其它' : p
    if (!merged.has(key)) merged.set(key, [])
    merged.get(key).push(...arr)
  }
  const pack = [...merged.entries()].map(([prefix, arr]) => {
    /* 团内按时间正序：越新排得越后，下面向日葵的半径随 index 长大 —— 最新的落在团的最外圈。
       2026-11-09 23:4x 主人「时间最新的在最外面」：位置管时间，大小/亮度管重要性，两条通道分开。 */
    arr.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0)
      || (b.imp || 0) - (a.imp || 0) || String(a.id).localeCompare(String(b.id)))
    const rad = Math.min(0.19, Math.max(0.045, 0.028 + Math.sqrt(arr.length) * 0.020))
    return { prefix, nodes: arr, rad, x: 0, y: 0, lobe: '' }
  }).sort((a, b) => b.nodes.length - a.nodes.length)

  // 分脑区：谁的负载轻给谁（负载按面积），前缀哈希做一点扰动，免得永远同一个顺序
  const load = LOBES.map(() => 0)
  const jitter = (str) => { let h = 2166136261; for (const c of String(str)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619) } return ((h >>> 0) % 1000) / 1000 }
  for (const g of pack) {
    let best = 0, bestScore = Infinity
    for (let i = 0; i < LOBES.length; i += 1) {
      const q = (load[i] + (g.rad * g.rad)) / (LOBES[i].r * LOBES[i].r)
      const sc = q + jitter(`${g.prefix}|${i}`) * 0.18
      if (sc < bestScore) { bestScore = sc; best = i }
    }
    g.lobe = LOBES[best].id
    load[best] += g.rad * g.rad * 1.35
  }
  // 脑区内摆团：螺旋找空位；团心必须落在脑里
  for (let li = 0; li < LOBES.length; li += 1) {
    const lobe = LOBES[li]
    const mine = pack.filter((g) => g.lobe === lobe.id).sort((a, b) => b.rad - a.rad)
    const placed = []
    for (const g of mine) {
      let ok = false
      const maxTry = Math.min(60, Math.max(1, mine.length)) * 24
      for (let step = 0; step < maxTry; step += 1) {
        const a = step * 2.399963 + jitter(g.prefix) * 6.283
        const rr = step === 0 ? 0 : Math.min(lobe.r * 0.72, 0.02 * Math.sqrt(step))
        const x = lobe.x + Math.cos(a) * rr, y = lobe.y + Math.sin(a) * rr
        if (!inBrain(x, y)) continue
        if (placed.some((p) => (p.x - x) ** 2 + (p.y - y) ** 2 < (p.rad + g.rad + 0.018) ** 2)) continue
        g.x = x; g.y = y; ok = true
        break
      }
      if (!ok) { g.x = lobe.x; g.y = lobe.y }
      placed.push(g)
    }
  }
  // 节点：团内向日葵，出脑就往团心收
  for (const g of pack) {
    const n = g.nodes.length
    for (let i = 0; i < n; i += 1) {
      const node = g.nodes[i]
      const a = i * 2.399963
      const rr = n === 1 ? 0 : g.rad * 0.86 * Math.sqrt((i + 0.35) / n)
      let x = g.x + Math.cos(a) * rr, y = g.y + Math.sin(a) * rr
      for (let k = 0; k < 12 && !inBrain(x, y); k += 1) { x = x * 0.86 + g.x * 0.14; y = y * 0.86 + g.y * 0.14 }
      if (!inBrain(x, y)) { x = g.x; y = g.y }
      node.bx = Number(x.toFixed(4)); node.by = Number(y.toFixed(4))
      node.lobe = g.lobe
      node.groupPrefix = g.prefix
    }
  }
  return {
    nodes,
    lobes: LOBES.map((l) => ({ id: l.id, x: l.x, y: l.y, r: l.r })),
    groups: pack.map((g) => ({ prefix: g.prefix, lobe: g.lobe, x: Number(g.x.toFixed(4)), y: Number(g.y.toFixed(4)), r: Number(g.rad.toFixed(4)) })),
  }
}

/** 在岸/出海现在跑没跑；跑着的话这一班什么时候起的 */
export function sessionState(root = neuronHome()) {
  const alive = (pid) => {
    const p = Number(pid) || 0
    if (!p) return false
    try { process.kill(p, 0); return true } catch { return false }
  }
  let door = { running: false, startedAt: 0, pid: 0 }
  try {
    const f = process.env.WORLD_EYE_DOOR_ACTIVITY || join(homedir(), '.dsh', 'world-eye-door', 'door-activity.json')
    const a = JSON.parse(readFileSync(f, 'utf8'))
    door = { running: Boolean(a.active) && alive(a.pid), startedAt: Number(a.startedAt) || 0, pid: Number(a.pid) || 0 }
  } catch { /* 门房没起过 */ }
  let wake = { running: false, startedAt: 0, pid: 0 }
  try {
    const st = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'))
    const run = [...(st.wakes || [])].reverse().find((w) => w && w.status === 'running' && alive(w.pid))
    if (run) wake = { running: true, startedAt: Date.parse(run.ts) || 0, pid: Number(run.pid) || 0 }
  } catch { /* 没醒来过 */ }
  return { door, wake }
}

/**
 * 当前会话激活了哪些节点：按会话起点截时间窗，把激活记录聚成每个节点几次。
 * 另给 last2h（不论会话在不在跑），用来给「刚才动过」留一点余温。
 */
export function loadActivation(root = neuronHome(), sessions = sessionState(root)) {
  const file = join(root, 'state', 'memory-activation.jsonl')
  const byId = new Map()
  const now = Date.now()
  let rows = []
  try {
    rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-6000)
  } catch { return { byId, sessions } }
  const doorsFrom = sessions.door.running ? sessions.door.startedAt : 0
  const wakeFrom = sessions.wake.running ? sessions.wake.startedAt : 0
  for (const line of rows) {
    let e
    try { e = JSON.parse(line) } catch { continue }
    const at = Date.parse(e?.at || '') || 0
    if (!e?.id || !at) continue
    const active = e.session === 'door'
      ? (doorsFrom && at >= doorsFrom)
      : e.session === 'wake'
        ? (wakeFrom && at >= wakeFrom)
        : false
    const warm = now - at <= 2 * 3600e3
    if (!active && !warm) continue
    const cur = byId.get(e.id) || { door: 0, wake: 0, warm: 0, last: '' }
    if (active && e.session === 'door') cur.door += 1
    if (active && e.session === 'wake') cur.wake += 1
    if (warm) cur.warm += 1
    if (!cur.last || e.at > cur.last) cur.last = e.at
    byId.set(e.id, cur)
  }
  return { byId, sessions }
}

/** 把激活记到节点上（节点 id 是 factKey，激活记录的是 record id） */
export function attachActivation(nodes = [], rows = [], activation) {
  const keyOf = new Map()
  for (const r of rows) if (r?.factKey) keyOf.set(r.id, String(r.factKey))
  for (const n of nodes) { n.act = { door: 0, wake: 0, warm: 0 }; n.activeSessions = [] }
  for (const n of nodes) {
    for (const rid of n.ids || []) {
      const a = activation?.byId?.get(rid)
      if (!a) continue
      n.act.door += a.door; n.act.wake += a.wake; n.act.warm += a.warm
    }
    if (n.act.door) n.activeSessions.push('door')
    if (n.act.wake) n.activeSessions.push('wake')
  }
  const activeNodes = nodes.filter((n) => n.act.door + n.act.wake > 0).length
  return { ...activation, activeNodes, sessions: activation?.sessions || null }
}
