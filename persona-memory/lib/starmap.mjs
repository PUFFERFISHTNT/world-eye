// lib/starmap.mjs —— 记忆星图的数据：记忆 / 事实链 / 世界观 三种看法
//
// 同一份记忆库（memory/records.jsonl）+ worldview/claims.jsonl，按三种口径聚成
// { clusters: [{ id, label, nodes: [...] }], edges: [...] }，给控制台画星图用。
// 纯本地、不花模型钱。
import { loadClaims, listBooks, loadPoints } from './worldview.mjs'

const clip = (s, n) => { const a = [...String(s || '')]; return a.length > n ? a.slice(0, n).join('') + '…' : a.join('') }
const nodeOf = (r) => ({
  id: r.id,
  label: clip(r.gist, 40),
  kind: r.kind || 'note',
  ts: r.ts || '',
  imp: typeof r.importance === 'number' ? r.importance : 0.5,
  longTerm: !!r.longTerm,
  factKey: r.factKey || '',
  replaced: !!r.replaced,
  detail: clip(r.detail, 200),
})

export function buildStarMap(store, { mode = 'memory', limit = 300 } = {}) {
  const rows = store.all()
  if (mode === 'facts') return factsMap(rows, limit)
  if (mode === 'world') return worldMap(store.home, limit)
  return memoryMap(rows, limit)
}

function memoryMap(rows, limit) {
  const recs = rows.filter((r) => r.gist).slice(-limit)
  const groups = new Map()
  for (const r of recs) {
    const theme = (r.tags && r.tags[0]) || r.kind || '未分类'
    if (!groups.has(theme)) groups.set(theme, [])
    groups.get(theme).push(nodeOf(r))
  }
  const clusters = [...groups.entries()].map(([label, nodes]) => ({ id: `t:${label}`, label, count: nodes.length, nodes }))
  // 边：共用 ≥2 个 tag 的记一条弱连线（只连前 60 条，免得糊）
  const edges = []
  const top = recs.slice(-60)
  for (let i = 0; i < top.length; i += 1) {
    for (let j = i + 1; j < top.length; j += 1) {
      const a = new Set(top[i].tags || []); const b = new Set(top[j].tags || [])
      let shared = 0; for (const t of a) if (b.has(t)) shared += 1
      if (shared >= 2) edges.push({ from: top[i].id, to: top[j].id, type: 'tag' })
    }
  }
  return { mode: 'memory', generatedAt: new Date().toISOString(), clusters, edges: edges.slice(0, 120) }
}

function factsMap(rows, limit) {
  const recs = rows.filter((r) => r.factKey && r.gist).slice(-limit)
  const groups = new Map()
  for (const r of recs) {
    const key = String(r.factKey)
    const theme = key.includes('.') ? key.split('.')[0] : '其他'
    if (!groups.has(theme)) groups.set(theme, [])
    groups.get(theme).push({ ...nodeOf(r), factKey: key })
  }
  const clusters = [...groups.entries()].map(([label, nodes]) => ({ id: `f:${label}`, label, count: nodes.length, nodes }))
  const edges = []
  const byKey = new Map()
  for (const r of recs) {
    if (!byKey.has(r.factKey)) byKey.set(r.factKey, [])
    byKey.get(r.factKey).push(r)
  }
  for (const [key, list] of byKey) {
    list.sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
    for (let i = 1; i < list.length; i += 1) edges.push({ from: list[i - 1].id, to: list[i].id, type: 'fact', key })
  }
  return { mode: 'facts', generatedAt: new Date().toISOString(), clusters, edges: edges.slice(0, 160) }
}

function worldMap(home, limit) {
  const clusters = []
  const { claims = [] } = loadClaims(home)
  const live = claims.filter((c) => !claims.some((x) => String(x.supersedes || '') === c.id))
  if (live.length) {
    const byTopic = new Map()
    for (const c of live.slice(-limit)) {
      const t = c.topic || '未分主题'
      if (!byTopic.has(t)) byTopic.set(t, [])
      byTopic.get(t).push({ id: c.id, label: clip(c.claim, 40), kind: c.stance || 'claim', ts: c.at || c.ts || '', imp: c.confidence ?? 0.5, detail: clip(c.claim, 200), stance: c.stance })
    }
    for (const [label, nodes] of byTopic) clusters.push({ id: `w:${label}`, label, count: nodes.length, nodes })
  }
  const books = []
  try { books.push(...listBooks(home)) } catch { /* 没有书就不画 */ }
  for (const b of books) {
    try {
      const { points = [] } = loadPoints(home, b.slug)
      const nodes = points.slice(-limit).map((p) => ({ id: p.id, label: clip(p.point, 40), kind: 'point', ts: p.at || '', imp: 0.5, detail: clip(p.point, 200), quote: clip(p.quote, 120), chapter: p.chapter || '' }))
      if (nodes.length) clusters.push({ id: `b:${b.slug}`, label: `书 · ${b.book || b.slug}`, count: nodes.length, nodes })
    } catch { /* 一本书坏掉不拖垮整张图 */ }
  }
  return { mode: 'world', generatedAt: new Date().toISOString(), clusters, edges: [] }
}
