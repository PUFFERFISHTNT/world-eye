/**
 * lib/memory-api.mjs —— 给宿主 / 手机端挂的一小组记忆 HTTP 口
 * ============================================================================
 *   GET  <prefix>/projection   投影原文 + 生成时间 + 条数 + 最近 12 条（不带 detail）
 *   POST <prefix>              从别端补一条记忆（和 eye_remember 走同一个 store.remember）
 *
 * 鉴权交给挂载点（DSH 宿主 / 反代）；这里只做读写和裁剪。
 * 用法：
 *   const handle = createMemoryApi({ root, store })
 *   http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x')))
 */
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const MEMORY_PREFIX = '/api/persona-memory/memory'
const RECENT = 12
const GIST_MAX = 200
const DETAIL_MAX = 4000
const WHY_MAX = 2000
const TAGS_MAX = 200
const FACT_KEY_MAX = 60
const KINDS = new Set(['insight', 'note', 'question', 'correction', 'preference', 'world'])

const clip = (value, max) => String(value ?? '').replace(/\u0000/g, '').trim().slice(0, max)

const defaultReadBody = (req) => new Promise((resolve) => {
  let raw = ''
  req.on('data', (c) => { raw += c; if (raw.length > 2e6) req.destroy() })
  req.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve(null) } })
  req.on('error', () => resolve(null))
})

export function createMemoryApi({ root, store, send = sendJson, readBody = defaultReadBody } = {}) {
  const projectionView = () => {
    let projection = ''
    let generatedAt = null
    try {
      const file = join(root, 'memory', 'projection.md')
      projection = readFileSync(file, 'utf8').trim()
      generatedAt = Math.round(statSync(file).mtimeMs)
    } catch { /* 还没写过投影 */ }
    let counts = { hot: 0, archived: 0, total: 0 }
    try {
      const st = store.stats() || {}
      counts = { hot: Number(st.hot) || 0, archived: Number(st.archived) || 0, total: Number(st.total) || 0 }
    } catch { /* 条数算不出来不影响看投影 */ }
    let recent = []
    try {
      const page = store.recall({ query: '', limit: RECENT }) || {}
      recent = (page.records || []).map((row) => ({
        id: String(row.id || ''), kind: String(row.kind || ''), gist: String(row.gist || ''),
        ts: String(row.ts || ''), tags: Array.isArray(row.tags) ? row.tags.slice(0, 6).map(String) : [],
      }))
    } catch { /* 召回失败就只给投影 */ }
    return { ok: true, projection, generatedAt, counts, recent }
  }

  const rememberFrom = async (req) => {
    if (typeof readBody !== 'function') return { code: 400, body: { ok: false, error: 'no_body_reader' } }
    let body = null
    try { body = await readBody(req) } catch { body = null }
    if (!body || typeof body !== 'object') return { code: 400, body: { ok: false, error: 'bad_body' } }
    const gist = clip(body.gist, GIST_MAX)
    if (!gist) return { code: 400, body: { ok: false, error: 'empty_gist', message: '写一句要记的事再存（一句话就够）' } }
    try {
      const saved = store.remember({
        kind: KINDS.has(String(body.kind || '')) ? String(body.kind) : 'note',
        gist,
        detail: clip(body.detail, DETAIL_MAX),
        why: clip(body.why, WHY_MAX),
        tags: clip(body.tags, TAGS_MAX),
        source: clip(body.source, 40) || 'api',
        ...(clip(body.factKey, FACT_KEY_MAX) ? { factKey: clip(body.factKey, FACT_KEY_MAX) } : {}),
        ...(body.private === true ? { visibility: 'private' } : {}),
        ...(typeof body.importance === 'number' ? { importance: body.importance } : {}),
        ...(body.longTerm === true ? { longTerm: true } : {}),
      }) || {}
      if (saved.ok !== true || typeof saved.id !== 'string' || !saved.id) {
        return { code: 500, body: { ok: false, error: 'MEMORY_NOT_SAVED' } }
      }
      return { code: 200, body: { ok: true, id: String(saved.id), duplicate: Boolean(saved.duplicate), ...(saved.warning ? { warning: String(saved.warning) } : {}) } }
    } catch (error) {
      return { code: 400, body: { ok: false, error: String(error?.message || error) } }
    }
  }

  const handle = async (req, res, url) => {
    const path = url?.pathname || '/'
    const method = req.method || 'GET'
    const rest = path.startsWith(MEMORY_PREFIX) ? path.slice(MEMORY_PREFIX.length) || '/' : null
    if (rest === null) return send(res, 404, { ok: false, error: 'not_found' })
    if ((rest === '/projection' || rest === '/' || rest === '') && method === 'GET') return send(res, 200, projectionView())
    if ((rest === '/' || rest === '') && method === 'POST') {
      const result = await rememberFrom(req)
      return send(res, result.code, result.body)
    }
    return send(res, 404, { ok: false, error: 'not_found', path })
  }
  return handle
}

export function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
}
