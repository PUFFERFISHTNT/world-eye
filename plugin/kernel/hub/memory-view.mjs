import { advanceCheckpointDigest, EMPTY_CHECKPOINT_DIGEST, hubError } from './types.mjs'
import { emptyMemoryHistory, foldMemoryHistory } from './memory-history.mjs'

const MAX_ITEMS = 50
const PAGE_EVENTS = 256

/** Bounded view of confirmed memory from one pinned journal head. Authenticated
 * callers select the view and authority generation on the server side. Never
 * accept either from a client request. Private content requires owner scope;
 * even the owner view omits conflict evidence and full note details.
 */
export async function readMemoryView(journal, {
  generation, scope = 'public', limit = 20, cursor = null,
} = {}) {
  if (typeof generation !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(generation) ||
      !['public', 'owner'].includes(scope) || !Number.isInteger(limit) || limit < 1 || limit > MAX_ITEMS) {
    throw hubError('BAD_MEMORY_VIEW', 'invalid memory view options')
  }
  if (cursor !== null && (!Number.isSafeInteger(cursor?.seq) || cursor.seq < 0 ||
      !/^[a-f0-9]{64}$/.test(cursor.digest ?? ''))) {
    throw hubError('BAD_MEMORY_CURSOR', 'invalid memory cursor')
  }
  const reset = () => { throw hubError('MEMORY_RESNAPSHOT', 'memory cursor is from another view or history') }
  if (cursor && (cursor.generation !== generation || cursor.scope !== scope || cursor.limit !== limit)) reset()

  const { events } = await journal.readEvents()
  const through = cursor ? Math.min(events.length, cursor.seq + PAGE_EVENTS) : events.length
  if (cursor && cursor.seq > through) reset()

  const history = emptyMemoryHistory()
  const window = () => [...history.records.values()]
    .filter(({ row, archived, tombstoned }) => !archived && !tombstoned && !history.superseded.has(row.id) &&
      (scope === 'owner' || (row.visibility === 'public' && !row.consolidation)))
    .sort((a, b) => b.seq - a.seq || Date.parse(b.row.ts) - Date.parse(a.row.ts) || (a.row.id < b.row.id ? -1 : 1))
    .slice(0, limit)
    .map(({ row, seq }) => ({ id: row.id, kind: [...row.kind].slice(0, 40).join(''),
      gist: [...row.gist].slice(0, 600).join(''), ts: row.ts, seq }))
  let digest = EMPTY_CHECKPOINT_DIGEST
  let before
  const checkCursor = () => {
    if (cursor.digest !== digest) reset()
    before = window()
  }
  if (cursor?.seq === 0) checkCursor()
  for (let i = 0; i < through; i++) {
    const event = events[i]
    foldMemoryHistory(history, event)
    digest = advanceCheckpointDigest(digest, event)
    if (cursor?.seq === event.seq) checkCursor()
  }
  const current = window()
  const next = { generation, scope, limit, seq: through, digest }
  if (!cursor) return { cursor: next, records: current }
  const earlierSeqs = new Map(before.map(row => [row.id, row.seq]))
  const currentIds = new Set(current.map(row => row.id))
  return {
    cursor: next,
    hasMore: through < events.length,
    upserts: current.filter(row => earlierSeqs.get(row.id) !== row.seq),
    removedIds: before.filter(row => !currentIds.has(row.id)).map(row => row.id),
  }
}
