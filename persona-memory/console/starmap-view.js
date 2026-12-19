/**
 * console/starmap-view.js —— 记忆星图的纯渲染函数（无 DOM 依赖，浏览器和单测共用）
 * ============================================================================
 * 2026-12-19：从 index.html 抽出来，给单测钉住「记忆星图不能有 bug」：
 *   · 四种模式（brain / memory / facts / world）都只产出有限数字，不出现 NaN / undefined；
 *   · 没有数据时画提示字，不画一张空 SVG；
 *   · 边的两端不在节点表里就跳过；自己连自己的跳过。
 * 数据来自 GET /api/starmap?mode=…；这里只管画。
 * ============================================================================
 */

export const MAP_COLORS = {
  insight: '#57d9d0', question: '#c79bff', correction: '#ff7b7b', preference: '#ffc65c',
  world: '#7ed88a', note: '#8aa8e8', longterm: '#ffc65c', point: '#c79bff',
  believe: '#57d9d0', lean: '#9fd4ff', doubt: '#ffc65c', reject: '#ff7b7b',
  claim: '#7ed88a',
}

export const SYNAPSE_COLORS = { supersede: '#ff7b7b', fact: '#ffc65c', tag: '#8aa8e8', similar: '#57d9d0', update: '#2a3a4e', cross: '#ff7b7b' }

export const KIND_LABEL = {
  insight: '想明白', note: '记下', correction: '改口', preference: '喜好',
  question: '没想通', world: '世界', point: '书摘', believe: '信', lean: '偏向', doubt: '存疑', reject: '不信',
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const fin = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback)
const fmt = (v, d = 1) => fin(v).toFixed(d)

export function nodeColor(n) {
  if (!n) return '#8aa8e8'
  if (n.replaced || n.superseded) return '#55657c'
  if (n.longTerm) return '#ffc65c'
  return n.color || MAP_COLORS[n.kind] || '#8aa8e8'
}

/** 非大脑模式：把簇排在圆周上，簇内用黄金角螺旋铺星点（确定性，不随刷新乱跳） */
export function layoutClusters(d) {
  const W = 1200, H = 900, cx = W / 2, cy = H / 2
  const clusters = (Array.isArray(d?.clusters) ? d.clusters : [])
    .map((c) => ({ ...c, nodes: Array.isArray(c?.nodes) ? c.nodes : [] }))
    .filter((c) => c.nodes.length > 0)
  const R = clusters.length <= 1 ? 0 : Math.min(W, H) * 0.33
  const regions = []
  const nodes = []
  clusters.forEach((c, i) => {
    const ang = clusters.length > 1 ? (i / clusters.length) * Math.PI * 2 - Math.PI / 2 : 0
    const gx = clusters.length > 1 ? cx + Math.cos(ang) * R : cx
    const gy = clusters.length > 1 ? cy + Math.sin(ang) * R : cy
    const n = c.nodes.length
    const rr = Math.max(26, Math.min(clusters.length > 1 ? R * 0.62 : 240, 24 + Math.sqrt(n) * 14))
    regions.push({ id: c.id, label: c.label || c.id || '', center: { x: gx, y: gy }, rx: rr, ry: rr, count: n })
    c.nodes.forEach((node, j) => {
      const a2 = j * 2.399963229728653 + (j % 2) * 0.35
      const rad = n <= 1 ? 0 : Math.sqrt((j + 0.5) / n) * rr * 0.86
      nodes.push({
        ...node,
        x: fin(gx + Math.cos(a2) * rad),
        y: fin(gy + Math.sin(a2) * rad),
        r: fin(3.2 + fin(node?.imp, 0.5) * 4.6),
      })
    })
  })
  return { bounds: { w: W, h: H }, regions, nodes, synapses: Array.isArray(d?.edges) ? d.edges : [] }
}

/** 星图 SVG：mode = brain（神经元布局）/ memory / facts / world（簇布局） */
export function mapSvg(d, mode = 'memory') {
  const W = 1200, H = 900
  let regions = []
  let nodes = []
  let synapses = []
  let emptyText = ''

  if (mode === 'brain') {
    const lobes = Array.isArray(d?.lobes) ? d.lobes : []
    /* 脑坐标范围约 ±1.05；scale 把整个脑轮廓放进 1200×900 画布中间，留出标签边距 */
    const scale = Math.min(W / 2.7, H / 2.35)
    nodes = (Array.isArray(d?.nodes) ? d.nodes : []).map((n) => {
      const bx = fin(n?.bx), by = fin(n?.by)
      const imp = Math.max(0, Math.min(1, fin(n?.imp, 0.5)))
      const fresh = Math.max(0, Math.min(1, fin(n?.fresh, 0)))
      const single = n?.single === true
      return {
        ...n,
        x: fin(W / 2 + bx * scale),
        y: fin(H / 2 + by * scale),
        r: fin((single ? 2.2 : 3) + imp * 5 + (fresh >= 0.5 ? 1.5 : 0)),
      }
    })
    regions = lobes.map((l) => {
      const x = W / 2 + fin(l?.x) * scale
      const y = H / 2 + fin(l?.y) * scale
      const r = Math.max(0, fin(l?.r) * scale)
      const count = nodes.filter((n) => n.lobe === l?.id).length
      return { id: l?.id, label: l?.id || '', center: { x, y }, rx: r, ry: r, count }
    }).filter((r) => r.count > 0)
    synapses = (Array.isArray(d?.edges) ? d.edges : [])
      .filter((e) => e && e.from !== e.to)
      .map((e) => ({ from: e.from, to: e.to, weight: 0.6, type: e.kind === 'cross' ? 'supersede' : 'fact' }))
    if (!nodes.length) emptyText = '还没有可画的事实链——给记忆带上 factKey（对象.方面）就会在这里长成大脑'
  } else {
    const layout = layoutClusters(d)
    regions = layout.regions
    nodes = layout.nodes
    const pos = new Map(nodes.map((n) => [n.id, n]))
    synapses = (layout.synapses || [])
      .filter((e) => e && e.from !== e.to && pos.has(e.from) && pos.has(e.to))
      .map((e) => ({ from: e.from, to: e.to, weight: fin(e.weight, 0.4), type: e.type || 'tag' }))
    if (mode === 'facts' && !nodes.length) emptyText = '还没有事实链——记忆带 factKey（对象.状态）才会在这里连成链'
    else if (mode === 'world' && !nodes.length) emptyText = '世界观还是空的——写下的判断 / 书的知识点会出现在这里'
    else if (!nodes.length) emptyText = '还没有记忆——写几条再来看看星空'
  }

  const pos = new Map(nodes.map((n) => [n.id, n]))
  let svg = `<svg id="mapsvg" viewBox="0 0 ${W} ${H}" width="100%" preserveAspectRatio="xMidYMid meet" style="background:radial-gradient(ellipse at 50% 45%, #0c1620 0%, #070b10 75%);border-radius:14px;touch-action:none">`

  if (emptyText) {
    svg += `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="#5e7188" font-size="15">${esc(emptyText)}</text>`
  }

  for (const r of regions) {
    if (![r.center.x, r.center.y, r.rx, r.ry].every(Number.isFinite)) continue
    svg += `<ellipse cx="${fmt(r.center.x)}" cy="${fmt(r.center.y)}" rx="${fmt(r.rx)}" ry="${fmt(r.ry)}" fill="#57d9d0" fill-opacity=".03" stroke="#1d2a3a" stroke-dasharray="${mode === 'brain' ? '2 5' : '3 5'}"/>`
    if (r.count) {
      const ly = r.center.y - r.ry - (mode === 'brain' ? 5 : 7)
      svg += `<text x="${fmt(r.center.x)}" y="${fmt(ly)}" text-anchor="middle" fill="#8497ad" font-size="${mode === 'brain' ? 10 : 11}">${esc(r.label)} (${r.count})</text>`
    }
  }

  for (const sx of synapses) {
    const a = pos.get(sx.from), b = pos.get(sx.to)
    if (!a || !b) continue
    const col = SYNAPSE_COLORS[sx.type] || '#54677e'
    const w = Math.max(0, Math.min(1, fin(sx.weight, 0.4)))
    svg += `<line x1="${fmt(a.x)}" y1="${fmt(a.y)}" x2="${fmt(b.x)}" y2="${fmt(b.y)}" stroke="${col}" stroke-opacity="${(0.08 + w * 0.28).toFixed(2)}" stroke-width="${(0.6 + w * 1.5).toFixed(2)}"/>`
  }

  for (const n of nodes) {
    if (![n.x, n.y, n.r].every(Number.isFinite)) continue
    const col = nodeColor(n)
    const lit = mode === 'brain' && n.act && ((fin(n.act.door) + fin(n.act.wake)) > 0)
    const warm = mode === 'brain' && n.act && !lit && fin(n.act.warm) > 0
    const single = n.single === true
    const title = `${n.label || n.gist || n.id}${lit ? ' · 当前激活' : (warm ? ' · 最近动过' : '')}${n.kind ? ` · ${KIND_LABEL[n.kind] || n.kind}` : ''}`
    svg += `<g class="node${single ? ' single' : ''}" data-id="${esc(n.id)}">`
      + `<circle cx="${fmt(n.x)}" cy="${fmt(n.y)}" r="${fmt(n.r * (lit ? 3.4 : (single ? 1.7 : 2.2)))}" fill="${col}" fill-opacity="${lit ? 0.3 : (single ? 0.08 : 0.12)}"/>`
      + `<circle class="core" cx="${fmt(n.x)}" cy="${fmt(n.y)}" r="${fmt(single ? Math.max(1.8, n.r * 0.72) : n.r)}" fill="${col}" fill-opacity="${single ? 0.62 : 0.9}" stroke="${lit ? '#fff' : (warm ? 'rgba(87,217,208,.75)' : 'transparent')}" stroke-width="${lit || warm ? 1.5 : 0}"/>`
      + `<title>${esc(title)}</title></g>`
  }
  svg += '</svg>'
  const visibleNodes = nodes.filter((n) => [n.x, n.y, n.r].every(Number.isFinite)).length
  return {
    svg,
    empty: !visibleNodes,
    stats: {
      nodes: visibleNodes,
      regions: regions.length,
      synapses: synapses.length,
      active: nodes.filter((n) => n.act && ((fin(n.act.door) + fin(n.act.wake)) > 0)).length,
    },
  }
}
