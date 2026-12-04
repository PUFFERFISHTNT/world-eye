import { createMemoryHttpClient } from '../../kernel/hub/memory-http.mjs'
import { memorySocketFetcher } from '../../kernel/hub/memory-local-client.mjs'
import { sanitizeMemoryStarMap } from '../../kernel/hub/memory-star-map.mjs'
import { checkMemorySocket, readPrivateMemoryJson } from '../../kernel/hub/private-memory-config.mjs'
import { hubError } from '../../kernel/hub/types.mjs'
import { checkPairedHost, pairedHostFetcher } from '../paired-host-client.mjs'

/** A separate per-device binding, read from a private file instead of a URL
 * or the command line. Rotation preserves the explicit authority generation.
 */
export function readMemoryRemoteBinding(file) {
  const unavailable = () => hubError('BAD_MEMORY_BINDING', 'The private memory binding is missing or invalid')
  const { url, socket, id, credential, generation, paired } = readPrivateMemoryJson(file)
  if (paired !== undefined) {
    const target = checkPairedHost(paired)
    if (!target || socket !== undefined || url !== undefined || id !== undefined || credential !== undefined ||
        !/^[A-Za-z0-9_-]{1,80}$/.test(generation ?? '')) throw unavailable()
    return { paired: target, id: target.peerId, credential: target.credential, generation }
  }
  if ([id, credential, generation].some(value => typeof value !== 'string' || !value)) throw unavailable()
  if (socket !== undefined && url === undefined) {
    return { socket: checkMemorySocket(socket, { listening: false }), id, credential, generation }
  }
  if (socket !== undefined || typeof url !== 'string' || !url) throw unavailable()
  return { url, id, credential, generation }
}

export function connectMemoryBinding(config) {
  if (config.paired) return createMemoryHttpClient({ ...config, url: `https://${config.paired.hostId}.world-eye.invalid`,
    fetcher: pairedHostFetcher(config.paired) })
  if (!config.socket) return createMemoryHttpClient(config)
  return createMemoryHttpClient({ ...config, url: 'http://127.0.0.1', allowLoopbackHttp: true,
    fetcher: memorySocketFetcher(config.socket) })
}

export const memoryBindingDestination = config => config.paired ? `paired:${config.paired.hostId}:${config.paired.keyPin}`
  : config.socket ? 'unix:' + config.socket : new URL(config.url).origin

function stripSummary(row, head) {
  if (!row || typeof row.id !== 'string' || !row.id || row.id.length > 200 || typeof row.kind !== 'string' ||
      typeof row.gist !== 'string' || typeof row.ts !== 'string' || !Number.isFinite(Date.parse(row.ts)) ||
      !Number.isSafeInteger(row.seq) || row.seq < 1 || row.seq > head) {
    throw hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid authority summary')
  }
  return { id: row.id, kind: [...row.kind].slice(0, 40).join(''), gist: [...row.gist].slice(0, 600).join(''), ts: row.ts, seq: row.seq }
}

export async function readRemoteMemoryView(file, cursor = null, { connect = connectMemoryBinding, load = readMemoryRemoteBinding } = {}) {
  const config = load(file)
  if (cursor && cursor.generation !== config.generation) throw hubError('MEMORY_RESNAPSHOT', 'Memory generation changed')
  const packed = cursor ? Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url') : null
  const remote = await connect(config).view(packed)
  const checked = remote?.cursor
  if (checked?.generation !== config.generation || checked.scope !== 'public' || checked.limit !== 20 ||
      !Number.isSafeInteger(checked.seq) || checked.seq < (cursor?.seq ?? 0) || !/^[a-f0-9]{64}$/.test(checked.digest ?? '')) {
    throw hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid authority cursor')
  }
  const resultCursor = { generation: checked.generation, scope: checked.scope, limit: checked.limit, seq: checked.seq, digest: checked.digest }
  const list = cursor ? remote.upserts : remote.records
  if (!Array.isArray(list) || list.length > 20) throw hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid authority view limit')
  const rows = list.map(row => stripSummary(row, checked.seq))
  if (!cursor) return { cursor: resultCursor, records: rows }
  if (!Array.isArray(remote.removedIds) || remote.removedIds.length > 20 || typeof remote.hasMore !== 'boolean' ||
      !remote.removedIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 200)) {
    throw hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid authority update')
  }
  return { cursor: resultCursor, upserts: rows, removedIds: remote.removedIds, hasMore: remote.hasMore }
}

export async function readRemoteMemoryStarMap(file, { connect = connectMemoryBinding, load = readMemoryRemoteBinding } = {}) {
  const config = load(file)
  return sanitizeMemoryStarMap(await connect(config).starMap(), config.generation)
}

export async function readRemoteRecallContext(file, query, previous, { connect = connectMemoryBinding, load = readMemoryRemoteBinding } = {}) {
  const config = load(file)
  const reply = await connect(config).recallContext(query, previous || undefined)
  if (reply?.generation !== config.generation || !Array.isArray(reply.results) || reply.results.length > 2) {
    throw hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid authority recall reply')
  }
  const results = reply.results.map(row => {
    if (!row || typeof row.id !== 'string' || row.id.length === 0 || row.id.length > 200 ||
        typeof row.ts !== 'string' || row.ts.length > 80 || !Number.isFinite(Date.parse(row.ts)) ||
        typeof row.gist !== 'string' || [...row.gist].length > 220 ||
        !['current', 'superseded', 'archived'].includes(row.status)) {
      throw hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid authority recall evidence')
    }
    return { id: row.id, ts: row.ts, gist: row.gist, status: row.status }
  })
  return { results }
}

export async function readRemoteExplicitRecall(file, options, { connect = connectMemoryBinding, load = readMemoryRemoteBinding, summariesOnly = false } = {}) {
  const config = load(file)
  const summary = summariesOnly || Boolean(config.paired)
  const retained = options.retainedHistory === true
  if (summary && retained) throw hubError('MEMORY_RECALL_FORBIDDEN', 'Original history is only available on the owner Mac')
  const client = connect(config)
  const reply = await (summary ? client.recallSummary({ ...options, full: false }) : client.recall(options))
  if (reply?.generation !== config.generation || reply?.authority !== 'v2' || reply?.mode !== 'v4' ||
      (reply.retainedHistory === true) !== retained ||
      !Array.isArray(reply.records) || reply.records.length > 12 || reply.returned !== reply.records.length ||
      reply.records.some(row => !row || typeof row.id !== 'string' || !row.id || row.id.length > 200 || typeof row.gist !== 'string' ||
        typeof row.ts !== 'string' || !Number.isFinite(Date.parse(row.ts)) ||
        (summary && (row.archived || row.superseded || row.detail || row.why || row.detailMore || row.whyMore ||
          row.ref || row.url || row.title || row.source || (row.visibility && row.visibility !== 'public'))) ||
        (retained ? (row.archived !== true || !['superseded', 'unresolved'].includes(row.historyStatus) ||
          row.superseded !== (row.historyStatus === 'superseded')) : Object.hasOwn(row, 'historyStatus')))) {
    throw hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid authority explicit recall')
  }
  const { ok: _, ...answer } = reply
  return summary ? { ...answer, scope: 'public-summaries' } : answer
}
