import { createHash } from 'node:crypto'
import { canonicalJson, hubError, sha256 } from './types.mjs'

export const LEGACY_HOT_PATH = 'memory/records.jsonl'
export const LEGACY_ARCHIVE_PATH = /^memory\/archive\/records-\d{4}-(0[1-9]|1[0-2])\.jsonl$/
export const LEGACY_BOOTSTRAP = 'memory.legacy_imported'
export const legacyOidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const MAX_SOURCE_BYTES = 24 * 1024 * 1024 // Bound one atomic bootstrap batch, including JSON escaping.
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 200 &&
  id === id.trim() && !/[\x00-\x1f\x7f]/.test(id)
export { validId as validMemoryFactId }

export function legacyBlobOid(text, format) {
  const bytes = Buffer.byteLength(text, 'utf8')
  return createHash(format).update(`blob ${bytes}\0`).update(text).digest('hex')
}

const invalid = (code, details) => { throw hubError(code, 'Legacy memory snapshot failed validation', details) }

/** Parse one immutable memory snapshot, in the original hot-first, archive-name, row order.
 * Raw UTF-8 source stays as private journal evidence; these maps are derived.
 */
export function readLegacyBaseline(source) {
  const { commit, files, origin } = source ?? {}
  if (typeof commit !== 'string' || !legacyOidPattern.test(commit) || !Array.isArray(files) ||
      !files.length || files[0]?.path !== LEGACY_HOT_PATH) invalid('BAD_LEGACY_SOURCE')
  if (origin !== undefined && (origin?.kind !== 'working-tree' || typeof origin.device !== 'string' ||
      !/^[a-z][a-z0-9-]{0,31}$/.test(origin.device) || Object.keys(origin).length !== 2)) invalid('BAD_LEGACY_SOURCE')
  const format = commit.length === 40 ? 'sha1' : 'sha256'
  const rows = new Map(), explicit = new Set(), implicit = new Set(), heads = new Map()
  const report = { hot: 0, archived: 0, private: 0, public: 0, unknownVisibility: 0, indexedSummaries: 0,
    multiParentCorrections: 0, explicitReplacements: 0, implicitReplacements: 0, danglingReplacementTargets: 0 }
  let bytes = 0
  for (let i = 0; i < files.length; i++) {
    const { path, oid, text } = files[i] ?? {}
    if ((i > 0 && (!LEGACY_ARCHIVE_PATH.test(path) || (i > 1 && path <= files[i - 1].path))) ||
        typeof text !== 'string' || (bytes += Buffer.byteLength(text, 'utf8')) > MAX_SOURCE_BYTES ||
        legacyBlobOid(text, format) !== oid) invalid('BAD_LEGACY_BLOB', { file: i })
    for (const [index, line] of text.split('\n').entries()) {
      if (!line.trim()) continue
      const where = { file: i, line: index + 1 }
      let row
      try { row = JSON.parse(line) } catch { invalid('BAD_LEGACY_ROW', where) }
      if (!row || Array.isArray(row) || !validId(row.id) || typeof row.ts !== 'string' || !Number.isFinite(Date.parse(row.ts)) ||
          typeof row.gist !== 'string' || !row.gist.trim() || typeof row.kind !== 'string' || !row.kind ||
          (row.tags != null && (!Array.isArray(row.tags) || row.tags.some(tag => typeof tag !== 'string'))) ||
          (row.factKey != null && typeof row.factKey !== 'string') || (row.supersedes != null && typeof row.supersedes !== 'string') ||
          Object.hasOwn(row, '__archived')) invalid('BAD_LEGACY_ROW', where)
      if (rows.has(row.id)) invalid('DUPLICATE_LEGACY_ID', where)
      const targets = [...new Set(String(row.supersedes || '').split(',').map(id => id.trim()).filter(Boolean))]
      rows.set(row.id, { row, sourcePath: path, archived: i !== 0, targets })
      report[i === 0 ? 'hot' : 'archived']++
      if (row.visibility === 'public' || row.visibility === 'private') report[row.visibility]++
      else report.unknownVisibility++ // Preserved verbatim, fail closed on the mobile projection.
      if (row.consolidation) { report.indexedSummaries++; continue }
      if (targets.length > 1) report.multiParentCorrections++
      for (const id of targets) explicit.add(id)
      const now = Date.parse(row.ts)
      if (row.factKey && (!heads.has(row.factKey) || now > Date.parse(rows.get(heads.get(row.factKey)).row.ts))) {
        heads.set(row.factKey, row.id)
      }
    }
  }
  for (const { row } of rows.values()) {
    if (!row.consolidation && row.factKey && heads.get(row.factKey) !== row.id) implicit.add(row.id)
  }
  report.explicitReplacements = [...explicit].filter(id => rows.has(id)).length
  report.danglingReplacementTargets = explicit.size - report.explicitReplacements
  report.implicitReplacements = [...implicit].filter(id => !explicit.has(id)).length
  return { rows, heads, superseded: new Set([...explicit, ...implicit]), report }
}

export const legacySourceDigest = source => sha256(canonicalJson(source))

/** Retain exact bytes of both snapshots, but derive searchable prior rows only
 * for IDs no longer present in the Mac baseline. Neither prior corrections nor
 * ambiguous removals are allowed to alter the current fact heads. */
export function legacyBootstrapData(source, prior) {
  const digest = legacySourceDigest(source)
  return prior === undefined ? { digest, source } :
    { digest, baseline: source, retained: { digest: legacySourceDigest(prior), source: prior } }
}

export function readLegacyBootstrap(data) {
  const hasRetained = data && Object.hasOwn(data, 'retained')
  if (hasRetained && (!data.retained || typeof data.retained !== 'object')) invalid('BAD_MAC_RETAINED_SOURCE')
  const source = hasRetained ? data.baseline : data?.source
  const baseline = readLegacyBaseline(source)
  if (data.digest !== legacySourceDigest(source)) invalid('LEGACY_BASELINE_DIGEST_MISMATCH')
  const retainedRows = new Map()
  if (!hasRetained) return { baseline, source, retainedRows, report: baseline.report }
  const prior = data.retained.source
  if (data.source !== undefined || source.origin?.device !== 'mac' || prior?.origin !== undefined ||
      !prior || prior.commit === source.commit) invalid('BAD_MAC_RETAINED_SOURCE')
  if (data.retained.digest !== legacySourceDigest(prior)) invalid('LEGACY_RETAINED_DIGEST_MISMATCH')
  const history = readLegacyBaseline(prior)
  const counts = { rows: history.rows.size, missing: 0, superseded: 0, unresolved: 0, changedSurvivingIds: 0 }
  for (const [id, item] of history.rows) {
    const current = baseline.rows.get(id)
    const superseded = history.superseded.has(id) || baseline.superseded.has(id)
    if (current) {
      if (canonicalJson(current.row) !== canonicalJson(item.row)) counts.changedSurvivingIds++
      if (history.superseded.has(id) && !baseline.superseded.has(id) && !current.row.consolidation) {
        invalid('LEGACY_RETAINED_CURRENT_CONFLICT')
      }
      continue
    }
    counts.missing++
    counts[superseded ? 'superseded' : 'unresolved']++
    retainedRows.set(id, { ...item, archived: true, historyStatus: superseded ? 'superseded' : 'unresolved' })
  }
  return { baseline, source, retainedRows, prior, report: { ...baseline.report, retained: counts } }
}
