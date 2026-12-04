import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { LEGACY_ARCHIVE_PATH, LEGACY_HOT_PATH, legacyBlobOid, legacyOidPattern, readLegacyBaseline } from './legacy-memory.mjs'
import { canonicalJson, hubError, sha256 } from './types.mjs'

const git = promisify(execFile)
const MAX_BYTES = 24 * 1024 * 1024
const deviceId = /^[a-z][a-z0-9-]{0,31}$/
const validDevice = value => typeof value === 'string' && value !== 'baseline' && deviceId.test(value)
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const error = code => { throw hubError(code, 'Memory reconciliation stopped before any live write') }

async function sourceHead(root) {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key]
  try {
    const { stdout } = await git('git', ['-C', root, 'rev-parse', '--show-toplevel', 'HEAD'], { timeout: 6000, windowsHide: true, env })
    const [top, head] = stdout.trimEnd().split(/\r?\n/)
    const topPath = await realpath(top)
    if (resolve(topPath) !== resolve(root) || !legacyOidPattern.test(head)) error('BAD_CAPTURE_ROOT')
    return head
  } catch { return error('BAD_CAPTURE_ROOT') }
}

async function pathsAt(root) {
  const archive = join(root, 'memory', 'archive')
  if (!(await lstat(join(root, 'memory'))).isDirectory()) error('BAD_CAPTURE_PATH')
  const stat = await lstat(archive).catch(e => { if (e.code !== 'ENOENT') throw e })
  if (!stat) return [LEGACY_HOT_PATH]
  if (!stat.isDirectory()) error('BAD_CAPTURE_PATH')
  const paths = (await readdir(archive)).filter(name => /^records-.*\.jsonl$/i.test(name))
    .map(name => 'memory/archive/' + name).sort()
  if (paths.length > 240 || paths.some(path => !LEGACY_ARCHIVE_PATH.test(path))) error('BAD_CAPTURE_PATH')
  return [LEGACY_HOT_PATH, ...paths]
}

async function stableRead(path, remaining) {
  const fileAtStart = await lstat(path, { bigint: true })
  if (!fileAtStart.isFile() || fileAtStart.size > BigInt(remaining)) error('BAD_CAPTURE_FILE')
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const same = (a, b) => a.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
      a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
    if (!same(await fd.stat({ bigint: true }), fileAtStart)) error('CAPTURE_CHANGED')
    const bytes = Buffer.alloc(Number(fileAtStart.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) error('CAPTURE_CHANGED')
      offset += bytesRead
    }
    if (!same(await fd.stat({ bigint: true }), fileAtStart) || !same(await lstat(path, { bigint: true }), fileAtStart)) error('CAPTURE_CHANGED')
    return bytes
  } finally { await fd.close() }
}

/** Take a repeatable observation of a running checkout. It does not fence any writers. */
export async function captureLegacyCheckout(root, device, { clock = Date.now } = {}) {
  if (typeof root !== 'string' || !root || !validDevice(device)) error('BAD_CAPTURE_SOURCE')
  const checkout = await realpath(root)
  const firstHead = await sourceHead(checkout)
  const firstPaths = await pathsAt(checkout)
  const format = firstHead.length === 40 ? 'sha1' : 'sha256'
  async function readSet(paths) {
    let remaining = MAX_BYTES
    const files = []
    for (const path of paths) {
      const name = join(checkout, path)
      if (resolve(await realpath(name)) !== name) error('BAD_CAPTURE_PATH')
      const bytes = await stableRead(name, remaining)
      remaining -= bytes.length
      try { files.push({ path, text: utf8.decode(bytes), sha256: createHash('sha256').update(bytes).digest('hex') }) }
      catch { error('BAD_CAPTURE_ENCODING') }
    }
    return files
  }
  const first = await readSet(firstPaths)
  const lastPaths = await pathsAt(checkout)
  if (lastPaths.join('\n') !== firstPaths.join('\n')) error('CAPTURE_CHANGED')
  const last = await readSet(lastPaths)
  if (await sourceHead(checkout) !== firstHead || lastPaths.join('\n') !== (await pathsAt(checkout)).join('\n') ||
      last.some((file, i) => first[i].sha256 !== file.sha256)) error('CAPTURE_CHANGED')
  const source = { commit: firstHead, origin: { kind: 'working-tree', device },
    files: first.map(({ path, text }) => ({ path, oid: legacyBlobOid(text, format), text })) }
  // Validate before publishing the capture; malformed data isn't made canonical by capturing it.
  const { report } = readLegacyBaseline(source)
  return { format: 'world-eye-memory-capture-v1', device, capturedAt: new Date(clock()).toISOString(),
    head: firstHead, digest: sha256(canonicalJson(source)), source, report }
}

function indexed(source) {
  const parsed = readLegacyBaseline(source)
  for (const record of parsed.rows.values()) record.variant = sha256(canonicalJson(record.row))
  return parsed
}

/** Compare facts without writing journals or choosing a winner for ambiguous data. */
export function reconcileLegacyMemory(baseline, captures, required) {
  if (!Array.isArray(required) || !required.length || required.length > 8 || new Set(required).size !== required.length ||
      required.some(device => !validDevice(device)) ||
      !Array.isArray(captures) || captures.length > required.length) error('BAD_RECONCILE_SOURCES')
  const base = indexed(baseline)
  const evidence = new Map()
  for (const capture of captures) {
    const { device, head, capturedAt, digest, source } = capture ?? {}
    if (capture?.format !== 'world-eye-memory-capture-v1' || !required.includes(device) || evidence.has(device) ||
        typeof capturedAt !== 'string' || !Number.isFinite(Date.parse(capturedAt)) || head !== source?.commit ||
        (source?.origin && source.origin.device !== device)) error('BAD_CAPTURE_SOURCE')
    const snapshot = indexed(source)
    if (digest !== sha256(canonicalJson(source))) error('CAPTURE_DIGEST_MISMATCH')
    evidence.set(device, { snapshot, head, capturedAt, digest })
  }
  const sourceReports = [...evidence].map(([device, { snapshot, head, capturedAt, digest }]) => ({ device, head, capturedAt, digest,
    ...snapshot.report, absentFromThisSource: [...base.rows.keys()].filter(id => !snapshot.rows.has(id)).length,
    addsComparedToBaseline: [...snapshot.rows.keys()].filter(id => !base.rows.has(id)).length }))
  const index = new Map()
  for (const [name, { rows }] of [['baseline', base], ...[...evidence].map(([device, { snapshot }]) => [device, snapshot])]) {
    for (const [id, row] of rows) {
      let choices = index.get(id)
      if (!choices) index.set(id, choices = [])
      choices.push({ name, ...row })
    }
  }
  const detail = { missingSources: required.filter(device => !evidence.has(device)), baselineOnly: [], changedRows: [],
    conflictingLocations: [], newDanglingCorrections: [], historicalDanglingCorrections: [], factForks: [] }
  let unambiguousRows = 0
  const facts = new Map(), priorTargets = new Set()
  for (const [id, options] of index) {
    const variants = new Set(options.map(x => x.variant)), locations = new Set(options.map(x => x.sourcePath))
    const provenance = () => options.map(({ name, sourcePath, variant }) => ({ source: name, path: sourcePath, digest: variant }))
    if (options.length === 1 && options[0].name === 'baseline') detail.baselineOnly.push(id)
    if (variants.size > 1) detail.changedRows.push({ id, evidence: provenance() })
    if (locations.size > 1) detail.conflictingLocations.push({ id, evidence: provenance() })
    if (variants.size === 1 && locations.size === 1 && options.some(option => option.name !== 'baseline')) unambiguousRows++
    for (const candidate of options) {
      const { row, targets, name } = candidate
      // Consolidation output is an index, never a newer version of the owner's fact.
      if (row.consolidation) continue
      for (const target of targets) {
        priorTargets.add(target)
        if (!index.has(target)) {
          const edge = { id, target }
          const existsInBaseline = base.rows.get(id)?.targets.includes(target)
          const list = existsInBaseline ? detail.historicalDanglingCorrections : detail.newDanglingCorrections
          if (!list.some(item => item.id === id && item.target === target)) list.push(edge)
        }
      }
      if (!row.factKey || name === 'baseline' || base.rows.has(id)) continue
      let members = facts.get(row.factKey)
      if (!members) facts.set(row.factKey, members = new Set())
      members.add(id)
    }
  }
  for (const [key, members] of facts) {
    const tips = [...members].filter(id => !priorTargets.has(id))
    if (tips.length < 2) continue
    // Legacy changes on one checkout are ordered by the old reader. Divergent
    // new tips that have no source in common cannot silently use that ordering.
    const sources = tips.map(id => new Set(index.get(id).map(v => v.name)))
    if (![...sources[0]].some(name => sources.every(set => set.has(name)))) detail.factForks.push({ key, tips })
  }
  const summary = {
    baseline: { commit: baseline.commit, ...base.report }, sources: sourceReports, candidateIds: index.size,
    additions: [...index.keys()].filter(id => !base.rows.has(id)).length,
    unambiguousRows,
    ...Object.fromEntries(Object.entries(detail).map(([name, list]) => [name, list.length])),
  }
  const evidenceComplete = !['missingSources', 'baselineOnly', 'changedRows', 'conflictingLocations', 'newDanglingCorrections', 'factForks'].some(name => detail[name].length)
  return { summary: { ...summary, evidenceComplete, productionFenced: false }, detail }
}
