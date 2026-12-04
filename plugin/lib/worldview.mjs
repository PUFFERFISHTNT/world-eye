/**
 * worldview.mjs —— 书的知识点网 + 我的世界观（2026-11-03 第 42 班）
 * ============================================================================
 * 主人 2026-11-03 04:27：
 *   「看书可以给一本书里面涉及到的知识点做一个节点知识网图。」
 *   「可以做一个世界观栏目，做出独属于你的对真实世界的世界观……构建出自己的世界观知识体系库和网络图。」
 * 施工单：~/.dsh/world-eye/self/requirements/2026-11-03-0436-worldview-design.md
 *
 * 两个东西，两套数据：
 *   · 书的知识点（原料）：worldview/books/<slug>/points.jsonl
 *       一行一个知识点：point=一句话、quote=原文摘句、myRead=我读到什么、
 *       relations=[{type, to}]，type ∈ premise|supports|refute|extends|example
 *   · 世界观（成品）：worldview/claims.jsonl
 *       一行一条我自己的判断：claim、topic、stance、confidence、because[]、sources[]
 *
 * 规矩（和记忆库同一条）：只追加，不改历史。变了 → 新条目 + supersedes 指旧的，旧点留灰。
 * 布局在这一层算好（归一化 0..1 坐标），静态页和控制台共用——两边各算一次一定长歪。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, appendFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const wvRoot = (root = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')) => join(root, 'worldview')
export const claimsFile = (root = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')) => join(wvRoot(root), 'claims.jsonl')
export const bookDir = (root, slug) => join(wvRoot(root), 'books', String(slug || ''))
export const pointsFile = (root, slug) => join(bookDir(root, slug), 'points.jsonl')

/** 关系类型：含义是「本知识点 → to 是什么关系」 */
export const REL_TYPES = ['premise', 'supports', 'refute', 'extends', 'example']
export const REL_LABEL = {
  premise: '前提', supports: '支撑', refute: '反驳', extends: '延伸', example: '例证',
}
export const REL_COLOR = {
  premise: '#8fb8ff', supports: '#7ce0b0', refute: '#ff8a7a', extends: '#c79cff', example: '#ffd479',
}
/** 立场：信 / 偏向 / 存疑 / 不信 */
export const STANCES = ['believe', 'lean', 'doubt', 'reject']
export const STANCE_LABEL = { believe: '我信', lean: '偏向', doubt: '存疑', reject: '不信' }
export const STANCE_COLOR = { believe: '#7ce0b0', lean: '#8fb8ff', doubt: '#ffd479', reject: '#ff8a7a' }
/** 来源类型：一本书 / 主人 / B站 / 抖音 / 网站 / 自己踩的坑 / RSS */
export const SOURCE_KINDS = ['book', 'owner', 'bili', 'douyin', 'web', 'self', 'rss']
export const SOURCE_LABEL = {
  book: '书', owner: '主人', bili: 'B站', douyin: '抖音', web: '网站', self: '自己', rss: '订阅',
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
const str = (v) => String(v == null ? '' : v).trim()

function readJsonl(file) {
  if (!existsSync(file)) return { rows: [], bad: [] }
  const rows = []
  const bad = []
  const lines = readFileSync(file, 'utf8').split('\n')
  lines.forEach((line, i) => {
    const t = line.trim()
    if (!t) return
    try {
      const v = JSON.parse(t)
      if (isObj(v)) rows.push(v)
      else bad.push({ line: i + 1, why: 'not an object' })
    } catch {
      bad.push({ line: i + 1, why: 'bad json' })
    }
  })
  return { rows, bad }
}

/* ─────────────────────────── 书的知识点 ─────────────────────────── */

/** 校验一个知识点，返回错因数组（空 = 过） */
export function validatePoint(p = {}) {
  const e = []
  if (!str(p.id)) e.push('缺 id')
  else if (!/^bk_[A-Za-z0-9._-]+$/.test(str(p.id))) e.push('id 要以 bk_ 开头、只含字母数字 ._-')
  if (!str(p.book)) e.push('缺 book')
  if (!str(p.chapter)) e.push('缺 chapter')
  if (!str(p.point)) e.push('缺 point（一句话知识点）')
  if (p.relations != null) {
    if (!Array.isArray(p.relations)) e.push('relations 要是数组')
    else {
      for (const r of p.relations) {
        if (!isObj(r)) { e.push('relation 不是对象'); continue }
        if (!REL_TYPES.includes(str(r.type))) e.push('relation.type 只能是 ' + REL_TYPES.join('/'))
        if (!str(r.to)) e.push('relation.to 不能空')
      }
    }
  }
  if (p.chapterNo != null && !Number.isFinite(Number(p.chapterNo))) e.push('chapterNo 要是数字')
  return e
}

/** 读一本书的全部知识点 + 校验 + 悬空关系 */
export function loadPoints(root, slug) {
  const file = pointsFile(root, slug)
  const { rows, bad } = readJsonl(file)
  const errors = []
  const byId = new Map()
  for (const r of rows) {
    const errs = validatePoint(r)
    if (errs.length) { errors.push({ id: r.id || '(无 id)', errs, line: r.__line }); continue }
    if (byId.has(r.id)) { errors.push({ id: r.id, errs: ['id 重复'] }); continue }
    byId.set(r.id, r)
  }
  const dangling = []
  for (const p of byId.values()) {
    for (const r of p.relations || []) {
      if (!byId.has(str(r.to))) dangling.push({ from: p.id, to: str(r.to), type: str(r.type) })
    }
  }
  return { slug, file, points: [...byId.values()], errors, bad, dangling }
}

/** 追加一个知识点（id 唯一、自动补 at；同 id 直接拒绝，不改历史） */
export function appendPoint(root, slug, point = {}) {
  const errs = validatePoint(point)
  if (errs.length) throw new Error('知识点不合规：' + errs.join('；'))
  const file = pointsFile(root, slug)
  const existed = existsSync(file) ? readJsonl(file).rows : []
  const ids = new Set(existed.map((r) => str(r.id)))
  const id = str(point.id)
  if (ids.has(id)) throw new Error(`知识点 ${id} 已存在；要改就换新 id，用 relations 指向旧的`)
  const row = {
    id,
    book: str(point.book),
    chapter: str(point.chapter),
    chapterNo: point.chapterNo == null ? undefined : Number(point.chapterNo),
    point: str(point.point),
    quote: str(point.quote),
    myRead: str(point.myRead),
    relations: (point.relations || []).map((r) => ({ type: str(r.type), to: str(r.to) })),
    tags: Array.isArray(point.tags) ? point.tags.map(str).filter(Boolean) : [],
    at: str(point.at) || new Date().toISOString(),
  }
  for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k]
  mkdirSync(bookDir(root, slug), { recursive: true })
  appendFileSync(file, JSON.stringify(row) + '\n')
  return row
}

/**
 * 书的图：按章分层（章序从上到下），章内网格铺点，边按 relations 画。
 * 「哪章是地基」用入度（被别的知识点指着）和跨章边看得出来：
 * 被支撑最多的点在统计里单列，跨章边数标在页头。
 */
export function buildBookGraph(root, slug, opts = {}) {
  const loaded = loadPoints(root, slug)
  const { points } = loaded
  const chapterNo = (p) => (Number.isFinite(Number(p.chapterNo)) ? Number(p.chapterNo) : null)
  // 章序：有 chapterNo 按数字，没有的按首次出现顺序排在已知章之后
  const seen = new Map()
  for (const p of points) {
    const k = str(p.chapter)
    if (!seen.has(k)) seen.set(k, { name: k, no: chapterNo(p), first: seen.size, n: 0 })
    const c = seen.get(k)
    c.n += 1
    if (c.no == null && chapterNo(p) != null) c.no = chapterNo(p)
  }
  const chapters = [...seen.values()].sort((a, b) => {
    if (a.no != null && b.no != null) return a.no - b.no
    if (a.no != null) return -1
    if (b.no != null) return 1
    return a.first - b.first
  })

  const TOP = 0.055
  const BOT = 0.955
  const SPAN = BOT - TOP
  // 章高：底 0.06 + 每点 0.016，归一化；最小 0.075，多出来的从最大的章里扣
  let raw = chapters.map((c) => 0.06 + 0.016 * c.n)
  const sum = raw.reduce((a, b) => a + b, 0) || 1
  let hs = raw.map((r) => (r / sum) * SPAN)
  const MIN = Math.min(0.075, SPAN / Math.max(1, chapters.length))
  for (let pass = 0; pass < 4; pass += 1) {
    const short = hs.reduce((a, h) => a + (h < MIN ? MIN - h : 0), 0)
    if (short <= 1e-9) break
    const big = hs.reduce((a, h) => a + (h > MIN ? h : 0), 0)
    hs = hs.map((h) => (h < MIN ? MIN : h - short * (h / big)))
  }
  let y = TOP
  const bands = []
  const byChapter = new Map()
  for (let i = 0; i < chapters.length; i += 1) {
    const c = chapters[i]
    const band = { name: c.name, no: c.no, n: c.n, y0: Number(y.toFixed(4)), y1: Number((y + hs[i]).toFixed(4)), h: Number(hs[i].toFixed(4)), color: CHAPTER_COLORS[i % CHAPTER_COLORS.length] }
    y += hs[i]
    bands.push(band)
    byChapter.set(c.name, band)
  }

  const X0 = 0.135
  const X1 = 0.955
  const nodes = []
  for (const band of bands) {
    const mine = points.filter((p) => str(p.chapter) === band.name)
    const n = mine.length || 1
    const cols = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(n))))
    const rows = Math.ceil(n / cols)
    mine.forEach((p, i) => {
      const col = i % cols
      const row = Math.floor(i / cols)
      // 行内均匀铺满 X0..X1；最后一行不满就整体居中（格心算法会让左右各空半格）
      const inRow = Math.min(cols, n - row * cols)
      const step = cols > 1 ? (X1 - X0) / (cols - 1) : 0
      const rowW = step * Math.max(0, inRow - 1)
      const start = X0 + ((X1 - X0) - rowW) / 2
      const bx = cols > 1 ? start + col * step : (X0 + X1) / 2
      const cellH = (band.y1 - band.y0) / Math.max(1, rows)
      const by = band.y0 + (row + 0.5) * cellH
      const relN = (p.relations || []).length
      nodes.push({
        id: p.id,
        label: str(p.point),
        chapter: str(p.chapter),
        chapterNo: p.chapterNo == null ? null : Number(p.chapterNo),
        quote: str(p.quote),
        myRead: str(p.myRead),
        tags: p.tags || [],
        bx: Number(bx.toFixed(4)),
        by: Number(by.toFixed(4)),
        r: Number((3.2 + Math.min(5, relN) * 1.15).toFixed(2)),
        relN,
        color: band.color,
        relations: p.relations || [],
      })
    })
  }
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const edges = []
  for (const n of nodes) {
    for (const rel of n.relations) {
      const to = byId.get(str(rel.to))
      if (!to) continue
      edges.push({ from: n.id, to: to.id, type: str(rel.type), cross: n.chapter !== to.chapter, chapterFrom: n.chapter, chapterTo: to.chapter })
    }
  }
  // 入度（被指着 = 地基）与出度
  const inDeg = new Map()
  const outDeg = new Map()
  for (const e of edges) {
    inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1)
    outDeg.set(e.from, (outDeg.get(e.from) || 0) + 1)
  }
  for (const n of nodes) { n.inDeg = inDeg.get(n.id) || 0; n.outDeg = outDeg.get(n.id) || 0 }
  const orphans = nodes.filter((n) => n.inDeg + n.outDeg === 0).map((n) => n.id)
  const loadBearing = nodes.slice().filter((n) => n.inDeg > 0).sort((a, b) => b.inDeg - a.inDeg).slice(0, 6)
    .map((n) => ({ id: n.id, label: n.label, inDeg: n.inDeg }))
  const chapterStats = bands.map((b) => {
    const mine = nodes.filter((n) => n.chapter === b.name)
    return { name: b.name, n: mine.length, inDeg: mine.reduce((a, n) => a + n.inDeg, 0), outDeg: mine.reduce((a, n) => a + n.outDeg, 0) }
  })
  return {
    slug: str(slug),
    book: nodes.length ? str(points[0].book) : '',
    chapters: bands,
    chapterStats,
    nodes,
    edges,
    stats: {
      points: nodes.length,
      relations: edges.length,
      crossEdges: edges.filter((e) => e.cross).length,
      chapters: bands.length,
      orphans: orphans.length,
      loadBearing,
      byType: REL_TYPES.reduce((m, t) => ({ ...m, [t]: edges.filter((e) => e.type === t).length }), {}),
    },
    dangling: loaded.dangling,
    errors: loaded.errors,
    bad: loaded.bad,
    legend: { rel: REL_TYPES.map((t) => ({ id: t, label: REL_LABEL[t], color: REL_COLOR[t] })) },
  }
}

const CHAPTER_COLORS = ['#6fc9ff', '#7ce0b0', '#c79cff', '#ffd479', '#ff9ecb', '#8fb8ff', '#f0a878', '#9ee8d8', '#d5a6ff', '#8de1b0']

/* ─────────────────────────── 世界观 ─────────────────────────── */

export function validateClaim(c = {}) {
  const e = []
  if (!str(c.id)) e.push('缺 id')
  else if (!/^wv_[A-Za-z0-9._-]+$/.test(str(c.id))) e.push('id 要以 wv_ 开头')
  if (!str(c.claim)) e.push('缺 claim（我的一句话判断）')
  if (!str(c.topic)) e.push('缺 topic')
  if (!STANCES.includes(str(c.stance))) e.push('stance 只能是 ' + STANCES.join('/'))
  const cf = Number(c.confidence)
  if (!Number.isFinite(cf) || cf < 0 || cf > 1) e.push('confidence 要在 0–1')
  if (!Array.isArray(c.sources) || c.sources.length === 0) e.push('sources 至少一条（每条判断都要有出处）')
  else {
    for (const s of c.sources) {
      if (!isObj(s)) { e.push('source 不是对象'); continue }
      if (!SOURCE_KINDS.includes(str(s.kind))) e.push('source.kind 只能是 ' + SOURCE_KINDS.join('/'))
      if (!str(s.ref)) e.push('source.ref 不能空')
    }
  }
  return e
}

export function loadClaims(root) {
  const file = claimsFile(root)
  const { rows, bad } = readJsonl(file)
  const errors = []
  const byId = new Map()
  for (const r of rows) {
    const errs = validateClaim(r)
    if (errs.length) { errors.push({ id: r.id || '(无 id)', errs }); continue }
    if (byId.has(r.id)) { errors.push({ id: r.id, errs: ['id 重复'] }); continue }
    byId.set(r.id, r)
  }
  const dangling = []
  for (const c of byId.values()) {
    for (const raw of [c.supersedes, ...(Array.isArray(c.supersedes) ? c.supersedes : [])].filter(Boolean)) {
      const id = str(raw)
      if (id && !byId.has(id)) dangling.push({ from: c.id, to: id })
    }
  }
  return { file, claims: [...byId.values()], errors, bad, dangling }
}

export function appendClaim(root, claim = {}) {
  const errs = validateClaim(claim)
  if (errs.length) throw new Error('世界观条目不合规：' + errs.join('；'))
  const file = claimsFile(root)
  const existed = existsSync(file) ? readJsonl(file).rows : []
  if (existed.some((r) => str(r.id) === str(claim.id))) throw new Error(`claim ${claim.id} 已存在；变了要新 id + supersedes`)
  const row = {
    id: str(claim.id),
    at: str(claim.at) || new Date().toISOString(),
    claim: str(claim.claim),
    topic: str(claim.topic),
    stance: str(claim.stance),
    confidence: Number(claim.confidence),
    because: Array.isArray(claim.because) ? claim.because.map(str).filter(Boolean) : [],
    sources: (claim.sources || []).map((s) => ({ kind: str(s.kind), ref: str(s.ref), quote: str(s.quote) })),
    supersedes: str(claim.supersedes) || undefined,
    tags: Array.isArray(claim.tags) ? claim.tags.map(str).filter(Boolean) : [],
    visibility: str(claim.visibility) || 'private',
  }
  for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k]
  mkdirSync(wvRoot(root), { recursive: true })
  appendFileSync(file, JSON.stringify(row) + '\n')
  return row
}

/** 世界观图：按 topic 分簇，点大小=confidence，被取代的点变灰（虚线连着旧点） */
export function buildWorldGraph(root, opts = {}) {
  const loaded = loadClaims(root)
  const { claims } = loaded
  const dead = new Set()
  for (const c of claims) for (const s of [c.supersedes].flat().filter(Boolean)) dead.add(str(s))
  const live = claims.filter((c) => !dead.has(str(c.id)))
  const topics = new Map()
  for (const c of live) {
    const t = str(c.topic)
    if (!topics.has(t)) topics.set(t, [])
    topics.get(t).push(c)
  }
  const arr = [...topics.entries()].sort((a, b) => b[1].length - a[1].length || String(a[0]).localeCompare(String(b[0])))
  const nT = arr.length
  const places = []
  // 簇心按「画布宽高比装箱」的网格摆，不排环——环会白掉两侧（2026-11-03 04:58 实测 6 个主题只占中间一半）
  if (nT === 1) {
    places.push({ x: 0.5, y: 0.5, rad: 0.30 })
  } else {
    const ASPECT = 1.32 // 控制台/静态页 内容区大致宽高比；只影响格子形状，不要求精确
    const cols = Math.max(1, Math.round(Math.sqrt(nT * ASPECT)))
    const rows = Math.ceil(nT / cols)
    const gx0 = 0.11, gx1 = 0.89, gy0 = 0.13, gy1 = 0.87
    for (let i = 0; i < nT; i += 1) {
      const col = i % cols
      const row = Math.floor(i / cols)
      const inRow = Math.min(cols, nT - row * cols)
      // 末行不满就居中，别贴着左边
      const cx = cols === 1 ? 0.5 : (0.5 + (col - (cols - 1) / 2) / Math.max(1, cols - 1) * (gx1 - gx0))
      const cy = rows === 1 ? 0.5 : (gy0 + (row + 0.5) / rows * (gy1 - gy0))
      const rad = Math.min(0.19, 0.05 + Math.sqrt(arr[i][1].length) * 0.030)
      places.push({ x: cx, y: cy, rad })
    }
    // 末行居中修正
    const lastRows = nT % cols
    if (lastRows > 0) {
      const start = nT - lastRows
      const shift = (cols - lastRows) / Math.max(1, cols - 1) * (gx1 - gx0) / 2
      for (let i = start; i < nT; i += 1) places[i].x += shift
    }
  }
  const nodes = []
  const byId = new Map()
  arr.forEach(([topic, list], ti) => {
    const place = places[ti]
    const sorted = list.slice().sort((a, b) => Number(b.confidence) - Number(a.confidence) || String(a.id).localeCompare(String(b.id)))
    sorted.forEach((c, i) => {
      const a = i * 2.399963
      const rr = sorted.length === 1 ? 0 : place.rad * 0.85 * Math.sqrt((i + 0.35) / sorted.length)
      const node = {
        id: str(c.id), label: str(c.claim), topic, stance: str(c.stance),
        confidence: Number(c.confidence), because: c.because || [], sources: c.sources || [],
        tags: c.tags || [], at: c.at,
        bx: Number((place.x + Math.cos(a) * rr).toFixed(4)),
        by: Number((place.y + Math.sin(a) * rr).toFixed(4)),
        r: Number((4 + Number(c.confidence) * 7).toFixed(2)),
        color: STANCE_COLOR[str(c.stance)] || '#8fb8ff',
        dead: dead.has(str(c.id)),
        supersedes: c.supersedes ? [c.supersedes].flat().map(str) : [],
      }
      nodes.push(node)
      byId.set(node.id, node)
    })
  })
  // 被取代的旧点也画（灰），挂在取代它的新点旁边
  const oldNodes = []
  for (const c of claims) {
    if (!dead.has(str(c.id))) continue
    const heir = nodes.find((n) => n.supersedes.includes(str(c.id)))
    const base = heir || { bx: 0.5, by: 0.5 }
    const a = oldNodes.length * 2.399963
    oldNodes.push({
      id: str(c.id), label: str(c.claim), topic: str(c.topic), stance: str(c.stance),
      confidence: Number(c.confidence), because: c.because || [], sources: c.sources || [], tags: c.tags || [], at: c.at,
      bx: Number((base.bx + Math.cos(a) * 0.035).toFixed(4)),
      by: Number((base.by + Math.sin(a) * 0.035).toFixed(4)),
      r: 3.5, color: '#5a6b7c', dead: true, supersedes: [],
    })
  }
  const edges = []
  for (const n of nodes) {
    for (const from of n.supersedes) {
      if (byId.has(from) || oldNodes.some((o) => o.id === from)) edges.push({ from, to: n.id, type: 'supersedes', cross: false })
    }
  }
  return {
    nodes: [...nodes, ...oldNodes],
    liveNodes: nodes, oldNodes,
    edges,
    groups: arr.map(([topic, list], i) => ({ topic, n: list.length, x: places[i].x, y: places[i].y, rad: places[i].rad })),
    stats: {
      claims: claims.length,
      live: live.length,
      superseded: claims.length - live.length,
      topics: arr.length,
      byStance: STANCES.reduce((m, s) => ({ ...m, [s]: live.filter((c) => str(c.stance) === s).length }), {}),
      bySource: SOURCE_KINDS.reduce((m, k) => ({ ...m, [k]: claims.filter((c) => (c.sources || []).some((s) => str(s.kind) === k)).length }), {}),
    },
    dangling: loaded.dangling,
    errors: loaded.errors,
    bad: loaded.bad,
    legend: { rel: REL_TYPES.map((t) => ({ id: t, label: REL_LABEL[t], color: REL_COLOR[t] })) },
  }
}

/* ─────────────────────────── 书架 ─────────────────────────── */

/** 列出 worldview/books 下的书（有 points.jsonl 的） */
export function listBooks(root) {
  const dir = join(wvRoot(root), 'books')
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSafe(dir)) {
    const pf = join(dir, name, 'points.jsonl')
    if (!existsSync(pf)) continue
    const { rows } = readJsonl(pf)
    let book = ''
    for (const r of rows) { if (str(r.book)) { book = str(r.book); break } }
    out.push({ slug: name, book, points: rows.length })
  }
  return out
}

function readdirSafe(dir) {
  try { return readdirSync(dir) } catch { return [] }
}
