import { validMemoryFactId } from './legacy-memory.mjs'
import { hubError } from './types.mjs'

const CURRENT_LIMIT = 48
const HISTORY_LIMIT = 16
const EDGE_LIMIT = 32
const GIST_LIMIT = 360
const byRecent = (a, b) => b.seq - a.seq || Date.parse(b.row.ts) - Date.parse(a.row.ts) || a.row.id.localeCompare(b.row.id)
const visible = item => item && !item.archived && !item.tombstoned && item.row.visibility === 'public' && !item.row.consolidation
const clip = (text, limit) => [...text].slice(0, limit).join('')

export function projectMemoryStarMap({ generation, lastSeq, checkpoint, memoryHistory }) {
  const { records, superseded } = memoryHistory
  const current = [...records.values()].filter(item => visible(item) && !superseded.has(item.row.id)).sort(byRecent)
  const included = current.slice(0, CURRENT_LIMIT)
  const selected = new Set(included.map(item => item.row.id))
  const revisions = []
  const currentCount = included.length
  // Traverse only explicit replacements between two displayable summaries.
  // Never bridge a private, removed or archived intermediate version.
  for (let i = 0; i < included.length && revisions.length < EDGE_LIMIT; i++) {
    const item = included[i]
    for (const id of item.targets) {
      if (revisions.length >= EDGE_LIMIT) break
      if (id === item.row.id || !superseded.has(id)) continue
      const previous = records.get(id)
      if (!visible(previous)) continue
      if (!selected.has(id)) {
        if (included.length - currentCount >= HISTORY_LIMIT) continue
        selected.add(id)
        included.push(previous)
      }
      revisions.push({ from: id, to: item.row.id })
    }
  }
  return {
    version: 1,
    cursor: { generation, scope: 'public', seq: lastSeq, digest: checkpoint.digest },
    currentTotal: current.length,
    nodes: included.map(({ row, seq }) => ({
      id: row.id, kind: clip(row.kind, 40), gist: clip(row.gist, GIST_LIMIT),
      ts: new Date(row.ts).toISOString(), seq, status: superseded.has(row.id) ? 'superseded' : 'current',
    })),
    revisions,
  }
}

/** Cache the public projection in memory for one verified head, not the source rows. */
export function createMemoryStarMapReader(journal, generation) {
  let cached, loading
  return async () => {
    const head = await journal.readRef()
    if (cached?.head === head) return cached.view
    if (loading?.head !== head) {
      const job = { head }
      job.promise = journal.readSnapshot().then(snapshot => {
        const view = projectMemoryStarMap({ ...snapshot, generation })
        if (loading === job) cached = { head: snapshot.head, view }
        return view
      }).finally(() => { if (loading === job) loading = null })
      loading = job
    }
    return loading.promise
  }
}

/** A host proxy revalidates and allowlists fields before forwarding a VPS reply. */
export function sanitizeMemoryStarMap(data, generation) {
  const fail = () => { throw hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid authority star map') }
  const { cursor, currentTotal, nodes, revisions, version } = data ?? {}
  if (version !== 1 || !cursor || cursor.generation !== generation || cursor.scope !== 'public' ||
      !Number.isSafeInteger(cursor.seq) || cursor.seq < 0 || !/^[a-f0-9]{64}$/.test(cursor.digest ?? '') ||
      !Number.isSafeInteger(currentTotal) || currentTotal < 0 ||
      !Array.isArray(nodes) || nodes.length > CURRENT_LIMIT + HISTORY_LIMIT ||
      !Array.isArray(revisions) || revisions.length > EDGE_LIMIT) fail()
  const states = new Map()
  const safeNodes = nodes.map(node => {
    if (!node || !validMemoryFactId(node.id) || states.has(node.id) ||
        typeof node.kind !== 'string' || !node.kind || [...node.kind].length > 40 ||
        typeof node.gist !== 'string' || !node.gist || [...node.gist].length > GIST_LIMIT ||
        typeof node.ts !== 'string' || node.ts.length > 27 || !Number.isFinite(Date.parse(node.ts)) ||
        !Number.isSafeInteger(node.seq) || node.seq < 1 || node.seq > cursor.seq ||
        !['current', 'superseded'].includes(node.status)) fail()
    states.set(node.id, node.status)
    const { id, kind, gist, ts, seq, status } = node
    return { id, kind, gist, ts, seq, status }
  })
  if (safeNodes.filter(node => node.status === 'current').length !== Math.min(currentTotal, CURRENT_LIMIT) ||
      safeNodes.filter(node => node.status === 'superseded').length > HISTORY_LIMIT) fail()
  const seen = new Set()
  const safeRevisions = revisions.map(link => {
    if (!link || link.from === link.to || states.get(link.from) !== 'superseded' || !states.has(link.to)) fail()
    const key = JSON.stringify([link.from, link.to])
    if (seen.has(key)) fail()
    seen.add(key)
    return { from: link.from, to: link.to }
  })
  return { version, cursor: { generation, scope: 'public', seq: cursor.seq, digest: cursor.digest },
    currentTotal, nodes: safeNodes, revisions: safeRevisions }
}
