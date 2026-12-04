import { createWorld } from '../../lib/core.mjs'
import { catalogRow } from './memory-catalog.mjs'
import { legacyReadAdapter } from './memory-history.mjs'
import { hubError } from './types.mjs'

const wireFields = [
  'id', 'ts', 'kind', 'gist', 'detail', 'detailMore', 'why', 'whyMore', 'tags', 'factKey', 'supersedes', 'superseded',
  'visibility', 'source', 'ref', 'url', 'title', 'evidence', 'longTerm', 'confidence', 'importance', 'emotion',
  'recallScore', 'recallAgeDays', 'restoredAt',
]
const wireRecord = row => ({
  ...Object.fromEntries(wireFields.filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]])),
  ...(row.__archived || row.archived ? { archived: true } : {}),
})

/** Rank replayed facts through the existing v4 logic without local files,
 * network vectors, recall-hit counters or exploration. The summary ranker
 * receives only projected public rows, so hidden text cannot influence matches. */
export function createAuthoritativeRecall(journal, { summariesOnly = false } = {}) {
  const world = createWorld({ home: journal.repoDir, readOnlyRanker: true })
  let cache, loading
  async function load() {
    const head = await journal.readRef()
    if (cache?.head === head) return cache.data
    if (loading?.head !== head) {
      const job = { head }
      job.promise = journal.readSnapshot().then(({ head: verifiedHead, memoryHistory }) => {
        const rows = summariesOnly ? [...memoryHistory.records.values()]
          .filter(item => !item.archived && !item.tombstoned && !memoryHistory.superseded.has(item.row.id))
          .map(({ row }) => catalogRow(row)).filter(Boolean)
          : legacyReadAdapter(memoryHistory).filter(row => !row.consolidation)
        const confirmed = { records: rows, superseded: memoryHistory.superseded }
        const data = { confirmed, history: memoryHistory.retained }
        if (loading === job) cache = { head: verifiedHead, data }
        return data
      }).finally(() => { if (loading === job) loading = null })
      loading = job
    }
    return loading.promise
  }
  return async function search({ query, tag, kind, limit, days, before, after, deep, full, maxChars, retainedHistory }) {
    if (summariesOnly && retainedHistory) throw hubError('MEMORY_RECALL_FORBIDDEN', 'Original history is only available on the owner Mac')
    if (retainedHistory && (deep !== true || typeof query !== 'string' || !query.trim())) {
      throw hubError('BAD_MEMORY_RECALL', 'Looking up a retained record requires a nonempty deep query')
    }
    let { confirmed, history } = await load()
    if (retainedHistory) {
      const entries = [...history.values()].filter(item => !item.tombstoned && !item.row.consolidation)
      confirmed = { records: entries.map(({ row }) => ({ ...row, __archived: true })),
        superseded: new Set(entries.filter(item => item.historyStatus === 'superseded').map(item => item.row.id)) }
    }
    const result = world.recall(query, { tag, kind, limit, days, before, after, deep, card: !full }, confirmed)
    const records = result.records.map(row => ({
      ...wireRecord({ ...row, superseded: confirmed.superseded.has(row.id) }),
      ...(retainedHistory ? { archived: true, historyStatus: history.get(row.id).historyStatus } : {}),
    }))
    // The transport bound is separate from the tool's context budget. A
    // full record is either returned intact or not returned at all.
    const requestedBudget = maxChars > 0 ? Math.min(64_000, maxChars) : full ? 52_000 : 12_000
    const answer = { mode: result.mode, deep: result.deep,
      note: summariesOnly ? '此连接仅检索仍生效的公开摘要。私密原文请在 Mac 本机查找。' : result.note, records,
      ...(retainedHistory ? { retainedHistory: true } : {}) }
    const maxBytes = 128 * 1024
    let removed = 0
    while (records.length && (Buffer.byteLength(JSON.stringify(answer)) > maxBytes ||
        (records.length > 1 && JSON.stringify(answer).length > requestedBudget))) {
      records.pop()
      removed++
    }
    return {
      ...answer, returned: records.length,
      ...(removed ? { truncatedByChars: removed } : {}),
      ...(removed && !records.length ? { note: '记录超过完整返回上限，权威保留了原文。' } : {}),
    }
  }
}
