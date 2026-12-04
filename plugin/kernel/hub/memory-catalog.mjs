import { validMemoryFactId } from './legacy-memory.mjs'
import { hubError } from './types.mjs'

const BATCH = 128
const MAX_PUBLIC_ROWS = 100_000
const clip = (value, max) => typeof value === 'string' ? [...value].slice(0, max).join('') : ''

// The catalog is for local, explicitly granted derived views. Free text
// beyond the shareable summary (including original text, evidence and why)
// is absent even when the source row is marked public.
export function catalogRow(row) {
  if (!row || row.visibility !== 'public' || row.consolidation || !validMemoryFactId(row.id) ||
      !Number.isFinite(Date.parse(row.ts)) || typeof row.kind !== 'string' || !row.kind ||
      typeof row.gist !== 'string' || !row.gist.trim()) return null
  const factKey = clip(row.factKey, 160)
  return { id: row.id, ts: new Date(row.ts).toISOString(), kind: clip(row.kind, 40), gist: clip(row.gist, 360),
    tags: Array.isArray(row.tags) ? row.tags.filter(tag => typeof tag === 'string' && tag.trim())
      .slice(0, 12).map(tag => clip(tag, 80)) : [], factKey, longTerm: row.longTerm === true,
    importance: typeof row.importance === 'number' && Number.isFinite(row.importance)
      ? Math.min(1, Math.max(0, row.importance)) : 0.5 }
}

const validCheckpoint = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const badPage = () => hubError('BAD_MEMORY_CATALOG_PAGE', 'Invalid catalog page')
export function parseCatalogPage(params) {
  if (!params.size) return { offset: 0 }
  if (params.size !== 2 || !validCheckpoint(params.get('checkpoint')) || !/^[1-9][0-9]{0,5}$/.test(params.get('offset') ?? '')) {
    throw badPage()
  }
  const offset = Number(params.get('offset'))
  if (offset >= MAX_PUBLIC_ROWS || offset % BATCH !== 0) throw badPage()
  return { offset, checkpoint: params.get('checkpoint') }
}

function historyRow(row, safe, superseded, visible) {
  const refs = String(row.supersedes || '').split(',').map(id => id.trim())
  return { ...safe, replaced: superseded.has(row.id),
    supersedes: [...new Set(refs.filter(id => id !== row.id && visible.has(id)))].slice(0, 64).join(',') }
}

export function createMemoryCatalogReader(journal, generation, { history = false } = {}) {
  let cached, loading
  async function snapshotRows() {
    const head = await journal.readRef()
    if (cached?.head === head) return cached
    if (loading?.head !== head) {
      const job = { head }
      job.result = journal.readSnapshot().then(snapshot => {
        const { records, superseded } = snapshot.memoryHistory
        const eligible = [...records.values()].filter(item => !item.archived && !item.tombstoned &&
          (history || !superseded.has(item.row.id))).flatMap(({ row }) => {
          const safe = catalogRow(row)
          return safe ? [{ row, safe }] : []
        })
        const visible = history ? new Set(eligible.map(item => item.safe.id)) : null
        const rows = eligible.map(({ row, safe }) => history ? historyRow(row, safe, superseded, visible) : safe)
          .sort((a, b) => b.ts.localeCompare(a.ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        if (rows.length > MAX_PUBLIC_ROWS) throw hubError('MEMORY_CATALOG_TOO_LARGE', 'Catalog exceeds the supported row count')
        const value = { head: snapshot.head, digest: snapshot.checkpoint.digest, rows }
        if (loading === job) cached = value
        return value
      }).finally(() => { if (loading === job) loading = null })
      loading = job
    }
    return loading.result
  }
  return async ({ offset, checkpoint }) => {
    const { digest, rows: all } = await snapshotRows()
    if (checkpoint && checkpoint !== digest) throw hubError('MEMORY_RESNAPSHOT', 'Catalog checkpoint changed')
    const total = all.length
    if (offset && offset >= total) throw badPage()
    const rows = all.slice(offset, offset + BATCH)
    return { version: 1, generation, checkpoint: digest, total, rows, nextOffset: offset + rows.length < total ? offset + rows.length : null }
  }
}

export function checkCatalogPage(value, { generation, checkpoint, total, offset, history = false }) {
  const invalid = () => hubError('BAD_MEMORY_AUTHORITY_REPLY', 'Invalid catalog response')
  if (value?.version !== 1 || value.generation !== generation || !validCheckpoint(value.checkpoint) ||
      (checkpoint && value.checkpoint !== checkpoint) || (total !== undefined && value.total !== total) ||
      !Number.isSafeInteger(value.total) || value.total < offset || value.total > MAX_PUBLIC_ROWS ||
      !Array.isArray(value.rows) || value.rows.length !== Math.min(BATCH, value.total - offset)) throw invalid()
  const next = offset + value.rows.length < value.total ? offset + value.rows.length : null
  if (value.nextOffset !== next) throw invalid()
  const rows = value.rows.map(row => {
    const safe = catalogRow({ ...row, visibility: 'public' })
    if (safe && history) {
      if (typeof row.replaced !== 'boolean' || typeof row.supersedes !== 'string') throw invalid()
      const refs = row.supersedes ? row.supersedes.split(',') : []
      if (refs.length > 64 || refs.length !== new Set(refs).size ||
          refs.some(id => !validMemoryFactId(id) || id === safe.id)) throw invalid()
      Object.assign(safe, { replaced: row.replaced, supersedes: row.supersedes })
    }
    if (!safe || Object.keys(row).length !== Object.keys(safe).length ||
        Object.entries(safe).some(([key, data]) => JSON.stringify(row[key]) !== JSON.stringify(data))) throw invalid()
    return safe
  })
  return { rows, total: value.total, checkpoint: value.checkpoint, nextOffset: next }
}
