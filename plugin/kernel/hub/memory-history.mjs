import { LEGACY_BOOTSTRAP, readLegacyBootstrap, validMemoryFactId } from './legacy-memory.mjs'
import { hubError } from './types.mjs'

const lifecycle = Object.freeze({ archive: 'memory.archived', restore: 'memory.restored', tombstone: 'memory.tombstoned' })

export const emptyMemoryHistory = () => ({ records: new Map(), superseded: new Set(), retained: new Map() })
export const copyMemoryHistory = history => ({
  records: new Map(history?.records), superseded: new Set(history?.superseded), retained: new Map(history?.retained),
})

/** Fold committed facts only. State and body deliberately remain separate:
 * archiving and restoring never edit the original text or remove a correction.
 */
export function foldMemoryHistory(history, event) {
  const { records, superseded, retained } = history
  const { type, data, seq } = event
  if (type === LEGACY_BOOTSTRAP) {
    if (seq !== 1 || records.size) throw hubError('BAD_LEGACY_POSITION', 'Legacy baseline must be the first authority event')
    const { baseline, retainedRows } = readLegacyBootstrap(data)
    for (const [id, item] of baseline.rows) records.set(id, { ...item, seq, tombstoned: false })
    for (const [id, item] of retainedRows) retained.set(id, { ...item, seq, tombstoned: false })
    for (const id of baseline.superseded) superseded.add(id)
    return baseline.heads
  }
  if (type === 'memory.appended') {
    const { parentFactId, kind, gist, detail, why, tags, visibility, factKey } = data
    if (records.has(event.id) || retained.has(event.id)) throw hubError('DUPLICATE_MEMORY_FACT', 'Memory fact ID already exists')
    if (parentFactId) superseded.add(parentFactId)
    const row = { id: event.id, ts: event.acceptedAt, kind, gist, detail, why, tags, visibility,
      ...(factKey ? { factKey } : {}), ...(parentFactId ? { supersedes: parentFactId } : {}) }
    for (const field of ['source', 'ref', 'url', 'title', 'evidence', 'longTerm', 'confidence', 'importance', 'emotion']) {
      if (Object.hasOwn(data, field)) row[field] = data[field]
    }
    records.set(event.id, { row, seq, archived: false, tombstoned: false, targets: parentFactId ? [parentFactId] : [] })
    return
  }
  if (!Object.values(lifecycle).includes(type)) return
  const retired = retained.get(data.factId)
  if (retired) {
    if (type !== lifecycle.tombstone || retired.tombstoned) {
      throw hubError('BAD_MEMORY_TRANSITION', 'Retained history cannot become a current fact')
    }
    retained.set(data.factId, { ...retired, seq, tombstoned: true })
    return
  }
  const current = records.get(data.factId)
  if (!current || current.tombstoned || (type === lifecycle.restore && (!current.archived || superseded.has(data.factId))) ||
      (type === lifecycle.archive && current.archived)) {
    throw hubError('BAD_MEMORY_TRANSITION', 'Invalid lifecycle event in memory history')
  }
  records.delete(data.factId) // Like the legacy move, re-enter the destination at the end.
  records.set(data.factId, { ...current, seq,
    archived: type === lifecycle.archive || (type === lifecycle.tombstone && current.archived),
    tombstoned: type === lifecycle.tombstone,
    ...(type === lifecycle.restore ? { restoredAt: event.acceptedAt } : {}),
  })
}

/** Call only after separately checking authority scope. Not part of device append. */
export function decideMemoryLifecycle(action) {
  return ({ snapshot, payload }) => {
    const reject = (status, code) => ({ status, code, events: [], response: { error: { code } } })
    const id = payload?.factId
    if (!validMemoryFactId(id)) return reject(400, 'BAD_MEMORY_FACT_ID')
    const history = snapshot.memoryHistory
    const retired = history?.retained?.get(id)
    const current = retired ?? history?.records.get(id)
    if (!current) return reject(404, 'MEMORY_FACT_NOT_FOUND')
    if (current.tombstoned) return reject(409, 'MEMORY_TOMBSTONED')
    if (retired && action !== 'tombstone') return reject(409, 'MEMORY_RETAINED_HISTORY')
    if (action === 'restore' && history.superseded.has(id)) return reject(409, 'MEMORY_SUPERSEDED')
    if ((action === 'archive' && current.archived) || (action === 'restore' && !current.archived)) {
      return reject(409, 'MEMORY_WRONG_STATE')
    }
    return { events: [{ type: lifecycle[action], entityId: `memory-lifecycle:${id}`, data: { factId: id } }] }
  }
}

export const lifecycleReceipts = Object.fromEntries(Object.entries(lifecycle).map(([action, type]) => [type,
  event => ({ factId: event.data.factId, action, cursor: event.seq })]))

/** Trusted local compatibility adapter only. Never use for the mobile wire view.
 * Tombstones keep the event/payload as evidence but are omitted from all recall.
 */
export function legacyReadAdapter(history, { includeArchived = true, activeOnly = false } = {}) {
  const hot = [], cold = []
  for (const item of history.records.values()) {
    if (item.tombstoned || (!includeArchived && item.archived) || (activeOnly && (item.archived || history.superseded.has(item.row.id)))) continue
    const row = structuredClone(item.row)
    if (item.restoredAt) row.restoredAt = item.restoredAt
    if (item.archived) row.__archived = true
    if (item.archived) cold.push(row)
    else hot.push(row)
  }
  return hot.concat(cold)
}
