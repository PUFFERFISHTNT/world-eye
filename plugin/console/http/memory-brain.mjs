import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildGraph as buildFactGraph, loadRecords, brainLayout, brainContour, brainGyri,
  sessionState, loadActivation, attachActivation,
} from '../../lib/neuron.mjs'
import { summaryDraftForKey, writeSummaryForKey } from '../../lib/dream-run.mjs'
import { legacyMemoryReadable } from '../../kernel/memory-write-lock.mjs'
import { createAuxiliaryMemory } from '../../lib/host/auxiliary-memory.mjs'
import { parseRequest, readBody, sendJson } from './router.mjs'

const factKey = (value) => String(value || '').replace(/^chain:/, '').trim()
const galaxyMode = (query) => {
  const mode = query.get('mode')
  return mode === 'facts' || mode === 'world' ? mode : 'memory'
}

export function createConsoleMemory(root) {
  const source = createAuxiliaryMemory(root)
  return async () => {
    if (legacyMemoryReadable(root)) return null
    const snapshot = await source.catalog('console')
    return { ...snapshot, rows: snapshot.rows.slice().reverse() }
  }
}

const metadata = snapshot => snapshot ? { memorySource: 'shared', generation: snapshot.generation, checkpoint: snapshot.checkpoint } : {}
const unavailable = res => sendJson(res, 503, { ok: false, error: 'shared_memory_unavailable' })

/** Search shared summaries without consulting the stale local FTS index. */
export async function memoryLookup(req, res, { consoleMemory, searchLegacy, readLegacy }) {
  const { path, query } = parseRequest(req)
  let snapshot
  try { snapshot = await consoleMemory() } catch { return unavailable(res) }
  if (path === '/api/search') {
    const q = query.get('q') || ''
    const count = Number(query.get('limit') ?? 20)
    const limit = Number.isInteger(count) ? Math.min(100, Math.max(1, count)) : 20
    const kw = q.trim().toLocaleLowerCase()
    const hits = snapshot ? kw ? snapshot.rows.slice().reverse().filter(row => !row.replaced &&
      [row.gist, row.factKey, ...row.tags].some(value => value.toLocaleLowerCase().includes(kw))).slice(0, limit) : []
      : searchLegacy(q, limit)
    return sendJson(res, 200, { q, hits, ...metadata(snapshot) })
  }
  let id
  try { id = decodeURIComponent(path.slice('/api/memory/'.length)) }
  catch { return sendJson(res, 400, { error: 'invalid memory id' }) }
  const record = snapshot ? snapshot.rows.find(row => row.id === id) : readLegacy(id)
  return record ? sendJson(res, 200, { ...record, ...metadata(snapshot) }) : sendJson(res, 404, { error: 'no such memory' })
}

/** Local views share a decision and a single pinned authority snapshot per response. */
export function createMemoryBrainRoutes({ root, world, galaxyData, buildGraph, logEdit, consoleMemory = createConsoleMemory(root) }) {
  const galaxyPayload = (mode, snapshot) => {
    const data = galaxyData(mode, snapshot?.rows)
    return snapshot ? { ...data, label: `${data.label} · 共享摘要`, ...metadata(snapshot) } : data
  }

  function galaxyPage(req, res, snapshot) {
    const template = join(root, 'lab', 'galaxy', 'galaxy.tmpl.html')
    if (!existsSync(template)) return sendJson(res, 404, { ok: false, error: 'lab/galaxy/galaxy.tmpl.html 不在' })
    const mode = galaxyMode(parseRequest(req).query)
    // Keep the payload literal both inside the script and during template replacement.
    const blob = JSON.stringify(galaxyPayload(mode, snapshot)).replace(/</g, '\\u003c')
    const html = readFileSync(template, 'utf8').replace('__DATA__', () => blob)
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': snapshot ? 'no-store' : 'no-cache' })
    return res.end(html)
  }

  function galaxy(req, res, snapshot) {
    const mode = galaxyMode(parseRequest(req).query)
    return sendJson(res, 200, { ok: true, mode, ...galaxyPayload(mode, snapshot) })
  }

  function graph(req, res, snapshot) {
    const { query } = parseRequest(req)
    const limit = Math.min(2000, Number(query.get('limit') || 900))
    const days = Math.max(0, Number(query.get('days') || 0))
    const mode = query.get('mode') === 'important' ? 'important' : 'even'
    if (query.get('view') !== 'facts') return sendJson(res, 200,
      { ...buildGraph(limit, { days, mode }, snapshot?.rows), ...metadata(snapshot) })

    const { rows, sha } = snapshot ? { rows: snapshot.rows, sha: snapshot.checkpoint } : loadRecords(root)
    const g = buildFactGraph(rows, { limit: Math.min(600, limit), includeSingles: query.get('singles') !== '0' })
    const layout = brainLayout(g.nodes)
    const sessions = sessionState(root)
    const activation = snapshot ? { activeNodes: 0 } : attachActivation(layout.nodes, rows, loadActivation(root, sessions))
    return sendJson(res, 200, {
      ok: true, view: 'facts', nodes: layout.nodes, edges: g.edges, stats: g.stats, total: rows.length, sha, ...metadata(snapshot),
      brain: { contour: brainContour(240), gyri: brainGyri(14), lobes: layout.lobes, groups: layout.groups },
      sessions: { door: sessions.door, wake: sessions.wake },
      activation: { activeNodes: activation.activeNodes, byId: [...(activation.byId || new Map()).entries()].slice(0, 3000) },
    })
  }

  function fact(req, res, snapshot) {
    const key = factKey(parseRequest(req).query.get('key'))
    if (!key) return sendJson(res, 400, { ok: false, error: '要 key' })
    const { rows } = snapshot || loadRecords(root)
    const versions = rows.filter((r) => String(r.factKey || '') === key)
      .sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
    const sup = new Set(rows.flatMap((r) => String(r.supersedes || '').split(',').map((x) => x.trim()).filter(Boolean)))
    const draft = snapshot ? null : summaryDraftForKey({ world: world(), key })
    return sendJson(res, 200, {
      ok: true,
      key,
      versions: versions.map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, gist: r.gist, detail: r.detail, superseded: r.replaced === true || sup.has(r.id), consolidation: r.consolidation || '', longTerm: !!r.longTerm })),
      ...metadata(snapshot),
      draft: draft ? { gist: draft.gist, detail: draft.detail, from: draft.consolidatedFrom } : null,
      already: Boolean(draft && versions.find((r) => r.consolidation === 'dream' && String(r.consolidatedFrom || '') === String(draft.consolidatedFrom || ''))),
    })
  }

  async function summarize(req, res) {
    const body = await readBody(req)
    const key = factKey(body.key)
    if (!key) return sendJson(res, 400, { ok: false, error: '要 key' })
    if (body.dry) {
      const draft = summaryDraftForKey({ world: world(), key })
      return sendJson(res, 200, draft ? { ok: true, dry: true, gist: draft.gist, detail: draft.detail } : { ok: false, error: '没有这个键' })
    }
    const result = writeSummaryForKey({ root, world: world(), key })
    if (result.ok) logEdit({ kind: 'dream-summary', key, id: result.id, already: !!result.already })
    return sendJson(res, result.ok ? 200 : 500, result)
  }

  const onlyLegacy = (handler) => (req, res) => legacyMemoryReadable(root)
    ? handler(req, res)
    : sendJson(res, 503, { ok: false, error: 'shared_memory_view_required' })
  const withMemory = (handler, isGalaxy = false) => async (req, res) => {
    const url = isGalaxy ? parseRequest(req) : null
    if (url && galaxyMode(url.query) === 'world') return handler(req, res, null)
    let snapshot
    try { snapshot = await consoleMemory() }
    catch {
      if (url?.path !== '/galaxy') return unavailable(res)
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>共享记忆暂时不可用</title><p role="status">暂时读不到共享记忆。Mac 恢复连接后，请刷新再试。</p><a href="/galaxy?mode=${galaxyMode(url.query)}">刷新星图</a></html>`)
    }
    return handler(req, res, snapshot)
  }
  return [
    { path: '/galaxy', handler: withMemory(galaxyPage, true) },
    { path: '/log', handler: (_req, res) => { res.writeHead(200); return res.end('ok') } },
    { path: '/api/galaxy', handler: withMemory(galaxy, true) },
    { path: '/api/graph', handler: withMemory(graph) },
    { path: '/api/fact', handler: withMemory(fact) },
    { method: 'POST', path: '/api/dream/summary', handler: onlyLegacy(summarize) },
  ]
}
