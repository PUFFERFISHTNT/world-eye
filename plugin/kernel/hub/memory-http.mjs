import { appendMemoryBatch } from './append-memory.mjs'
import { createMemoryCatalogReader, parseCatalogPage } from './memory-catalog.mjs'
import { createMemoryStarMapReader } from './memory-star-map.mjs'
import { readMemoryView } from './memory-view.mjs'
import { checkpointEvidenceRecall } from './recall-evidence.mjs'
import { hubError } from './types.mjs'

export const MEMORY_HTTP = '/world-eye/v1/memory'
const ID = /^[a-z0-9][a-z0-9.-]{0,63}$/
const GENERATION = /^[a-zA-Z0-9_-]{1,80}$/
const BEARER = /^Bearer ([a-zA-Z0-9_-]{32,128})$/
const MAX_BODY = 1024 * 1024

const send = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(data))
}
const sendError = (res, status, error) => send(res, status, { ok: false, error })
const packCursor = value => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

async function readJson(req, limit) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    throw hubError('EXPECTED_JSON', 'JSON required')
  }
  const length = Number(req.headers['content-length'] || 0)
  if (!Number.isSafeInteger(length) || length < 0 || length > limit) throw hubError('BODY_TOO_LARGE', 'Request too large')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size <= limit) chunks.push(chunk)
  }
  if (size > limit) throw hubError('BODY_TOO_LARGE', 'Request too large')
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
  catch { throw hubError('BAD_JSON', 'Invalid JSON') }
}

/** Mount behind the authority's HTTPS entry point or on a private local socket.
 * authenticateDevice must confirm a live per-device grant, including revocation.
 * Neither a client-supplied actor nor an owner view parameter is trusted.
 */
export function createMemoryHttp({ journal, generation, authenticateDevice, allowExplicitRecall = false, allowLocalCatalog = false }) {
  if (!GENERATION.test(generation ?? '') || typeof authenticateDevice !== 'function') {
    throw hubError('BAD_MEMORY_AUTHORITY_CONFIG', 'A fixed authority generation and device authenticator are required')
  }
  const recall = checkpointEvidenceRecall(journal, { publicSummariesOnly: true })
  const starMap = createMemoryStarMapReader(journal, generation)
  const catalog = allowLocalCatalog ? createMemoryCatalogReader(journal, generation) : null
  const historyCatalog = allowLocalCatalog ? createMemoryCatalogReader(journal, generation, { history: true }) : null
  let explicit, summarySearch
  return async (req, res) => {
    let url
    try { url = new URL(req.url, 'http://localhost') } catch { return sendError(res, 400, 'BAD_PATH') }
    const path = url.pathname
    if (!['view', 'star-map', 'proposals', 'recall-context', 'recall', 'recall-summary', ...(catalog ? ['catalog', 'console-catalog'] : [])]
      .some(action => path === `${MEMORY_HTTP}/${action}`)) {
      return sendError(res, 404, 'NOT_FOUND')
    }
    try {
      const device = req.headers['x-we-device']
      const credential = BEARER.exec(typeof req.headers.authorization === 'string' ? req.headers.authorization : '')?.[1]
      const authenticate = () => typeof device === 'string' && ID.test(device) && credential
        ? authenticateDevice({ id: device, credential }) : null
      const identity = await authenticate()
      if (!identity || typeof identity.actor !== 'string' || !ID.test(identity.actor)) return sendError(res, 401, 'DEVICE_AUTH_REQUIRED')
      if (req.headers['x-we-generation'] !== generation) return sendError(res, 409, 'WRONG_AUTHORITY_GENERATION')
      const stillGranted = async (rights, forbidden) => {
        const current = await authenticate()
        if (!current || current.actor !== identity.actor) { sendError(res, 401, 'DEVICE_AUTH_REQUIRED'); return false }
        if (!rights.every(key => current[key] === true)) { sendError(res, 403, forbidden); return false }
        return true
      }

      if (path.endsWith('/catalog') || path.endsWith('/console-catalog')) {
        if (req.method !== 'GET') return sendError(res, 405, 'METHOD_NOT_ALLOWED')
        const history = path.endsWith('/console-catalog')
        const right = history ? 'consoleHistory' : 'derive'
        if (identity[right] !== true) return sendError(res, 403, 'MEMORY_CATALOG_FORBIDDEN')
        const page = await (history ? historyCatalog : catalog)(parseCatalogPage(url.searchParams))
        if (await stillGranted([right], 'MEMORY_CATALOG_FORBIDDEN')) return send(res, 200, { ok: true, ...page })
        return
      }
      if (path.endsWith('/star-map')) {
        if (req.method !== 'GET') return sendError(res, 405, 'METHOD_NOT_ALLOWED')
        if (identity.read !== true) return sendError(res, 403, 'MEMORY_VIEW_FORBIDDEN')
        if (url.searchParams.size) return sendError(res, 400, 'BAD_MEMORY_VIEW')
        const view = await starMap()
        if (await stillGranted(['read'], 'MEMORY_VIEW_FORBIDDEN')) return send(res, 200, { ok: true, ...view })
        return
      }
      if (path.endsWith('/view')) {
        if (req.method !== 'GET') return sendError(res, 405, 'METHOD_NOT_ALLOWED')
        if (identity.read !== true) return sendError(res, 403, 'MEMORY_VIEW_FORBIDDEN')
        const encoded = url.searchParams.get('cursor')
        let cursor = null
        if (encoded !== null) {
          if (!/^[a-zA-Z0-9_-]{1,512}$/.test(encoded)) return sendError(res, 400, 'BAD_MEMORY_CURSOR')
          try {
            cursor = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
            if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return sendError(res, 400, 'BAD_MEMORY_CURSOR')
          } catch { return sendError(res, 400, 'BAD_MEMORY_CURSOR') }
        }
        const view = await readMemoryView(journal, { generation, scope: 'public', cursor })
        if (!await stillGranted(['read'], 'MEMORY_VIEW_FORBIDDEN')) return
        return send(res, 200, { ok: true, ...view, next: packCursor(view.cursor) })
      }
      if (req.method !== 'POST') return sendError(res, 405, 'METHOD_NOT_ALLOWED')
      if (path.endsWith('/recall') || path.endsWith('/recall-summary')) {
        const summary = path.endsWith('/recall-summary')
        const right = summary ? 'passiveRecall' : 'explicitRecall'
        if ((!summary && !allowExplicitRecall) || identity.read !== true || identity[right] !== true) {
          return sendError(res, 403, 'MEMORY_RECALL_FORBIDDEN')
        }
        const input = await readJson(req, 8192)
        const saneFields = { query: 600, tag: 160, kind: 80, before: 64, after: 64 }
        const saneInts = { limit: [1, 12], days: [0, 36500], maxChars: [0, 64000] }
        if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.query !== 'string' ||
            (input.retainedHistory === true && (input.deep !== true || !input.query.trim())) ||
            Object.keys(input).some(key => {
              if (Object.hasOwn(saneFields, key)) return typeof input[key] !== 'string' || input[key].length > saneFields[key]
              if (Object.hasOwn(saneInts, key)) {
                const [min, max] = saneInts[key]
                return !Number.isInteger(input[key]) || input[key] < min || input[key] > max
              }
              if (['full', 'deep', 'retainedHistory'].includes(key)) return typeof input[key] !== 'boolean'
              return true
            })) return sendError(res, 400, 'BAD_MEMORY_RECALL')
        if (summary && input.retainedHistory === true) return sendError(res, 403, 'MEMORY_RECALL_FORBIDDEN')
        const search = summary
          ? summarySearch ??= import('./recall-explicit.mjs').then(({ createAuthoritativeRecall }) => createAuthoritativeRecall(journal, { summariesOnly: true }))
          : explicit ??= import('./recall-explicit.mjs').then(({ createAuthoritativeRecall }) => createAuthoritativeRecall(journal))
        const answer = await (await search)(summary ? { ...input, full: false } : input)
        if (!await stillGranted(['read', right], 'MEMORY_RECALL_FORBIDDEN')) return
        return send(res, 200, { ok: true, generation, authority: 'v2', ...answer })
      }
      if (path.endsWith('/recall-context')) {
        if (identity.read !== true || identity.passiveRecall !== true) return sendError(res, 403, 'MEMORY_RECALL_FORBIDDEN')
        const input = await readJson(req, 8192)
        if (!input || typeof input !== 'object' || Array.isArray(input) ||
            Object.keys(input).some(key => !['query', 'previous'].includes(key)) ||
            typeof input.query !== 'string' || input.query.length > 500 ||
            (input.previous !== undefined && (typeof input.previous !== 'string' || input.previous.length > 450))) {
          return sendError(res, 400, 'BAD_MEMORY_RECALL')
        }
        const { results } = await recall({ query: input.query, context: input.previous ? [input.previous] : [],
          scope: 'public', passive: true, limit: 2 })
        if (!await stillGranted(['read', 'passiveRecall'], 'MEMORY_RECALL_FORBIDDEN')) return
        return send(res, 200, { ok: true, generation, results: results.map(({ id, ts, status, gist }) => ({
          id, ts, status, gist: [...gist].slice(0, 220).join(''),
        })) })
      }
      if (identity.write !== true) return sendError(res, 403, 'MEMORY_WRITE_FORBIDDEN')
      const input = await readJson(req, MAX_BODY)
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 || !Array.isArray(input.records)) {
        return sendError(res, 400, 'BAD_MEMORY_BATCH')
      }
      if (input.records.some(row => Buffer.byteLength(JSON.stringify(row), 'utf8') > 64 * 1024)) {
        return sendError(res, 413, 'MEMORY_PROPOSAL_TOO_LARGE')
      }
      if (!await stillGranted(['write'], 'MEMORY_WRITE_FORBIDDEN')) return
      const result = await appendMemoryBatch(journal, { actor: identity.actor, records: input.records })
      return send(res, 200, { ok: true, generation, ...result })
    } catch (error) {
      if (error.code === 'MEMORY_RESNAPSHOT') return sendError(res, 409, error.code)
      if (['BAD_MEMORY_BATCH', 'BAD_MEMORY_CURSOR', 'BAD_MEMORY_CATALOG_PAGE', 'BAD_JSON'].includes(error.code)) return sendError(res, 400, error.code)
      if (error.code === 'EXPECTED_JSON') return sendError(res, 415, error.code)
      if (error.code === 'BODY_TOO_LARGE') return sendError(res, 413, error.code)
      return sendError(res, 503, 'MEMORY_AUTHORITY_UNAVAILABLE')
    }
  }
}

/** HTTPS only by default. For an isolated test, permit a loopback HTTP URL. */
export function createMemoryHttpClient({ url, id, credential, generation, allowLoopbackHttp = false, fetcher = fetch }) {
  let base
  try { base = new URL(url) } catch { throw hubError('BAD_MEMORY_ENDPOINT', 'Invalid memory authority URL') }
  if (base.username || base.password || (base.protocol !== 'https:' &&
      !(allowLoopbackHttp && base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname))) ||
      !ID.test(id ?? '') || typeof credential !== 'string' || !BEARER.test(`Bearer ${credential}`) || !GENERATION.test(generation ?? '')) {
    throw hubError('BAD_MEMORY_ENDPOINT', 'Invalid authority origin, device identity or generation')
  }
  const headers = { authorization: `Bearer ${credential}`, 'x-we-device': id, 'x-we-generation': generation }
  async function request(action, body, query) {
    const endpoint = new URL(`${MEMORY_HTTP}/${action}`, base.origin)
    for (const [key, value] of Object.entries(query ?? {})) endpoint.searchParams.set(key, value)
    const response = await fetcher(endpoint, {
      redirect: 'error', signal: AbortSignal.timeout(action === 'recall-context' ? 2200 : 8000),
      ...(body ? { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers }),
    })
    let data
    try { data = await response.json() } catch { throw hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid authority response') }
    if (!response.ok || !data?.ok) {
      const code = typeof data?.error === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(data.error) ? data.error : 'MEMORY_AUTHORITY_UNAVAILABLE'
      throw hubError(code, 'Memory authority did not confirm this request', { status: response.status })
    }
    return data
  }
  return {
    append: records => request('proposals', { records }),
    view: next => request('view', null, next ? { cursor: next } : null),
    starMap: () => request('star-map'),
    catalog: (checkpoint, offset) => request('catalog', null, offset ? { checkpoint, offset } : null),
    consoleCatalog: (checkpoint, offset) => request('console-catalog', null, offset ? { checkpoint, offset } : null),
    recallContext: (query, previous) => request('recall-context', { query, previous }),
    recall: options => request('recall', options),
    recallSummary: options => request('recall-summary', options),
  }
}
