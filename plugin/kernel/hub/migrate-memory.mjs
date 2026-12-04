import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { LEGACY_ARCHIVE_PATH, LEGACY_BOOTSTRAP, LEGACY_HOT_PATH, legacyBootstrapData, legacyOidPattern, readLegacyBootstrap } from './legacy-memory.mjs'
import { eventId, hubError } from './types.mjs'

const execGit = promisify(execFile)
function legacyGit(repo) {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key]
  return async (...args) => {
    try {
      const { stdout } = await execGit('git', ['-C', repo, ...args], {
        encoding: 'buffer', maxBuffer: 24 * 1024 * 1024, timeout: 30000, windowsHide: true, env,
      })
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout)
    } catch {
      throw hubError('LEGACY_GIT_READ_FAILED', 'Failed to read pinned Git objects as valid UTF-8')
    }
  }
}

/** Only accepts a full immutable commit; never reads or modifies the live worktree. */
export async function readLegacySource(repo, commit) {
  if (!repo || typeof commit !== 'string' || !legacyOidPattern.test(commit)) {
    throw hubError('BAD_LEGACY_SOURCE', 'A repository and a full commit object ID are required')
  }
  const git = legacyGit(repo)
  if ((await git('cat-file', '-t', commit)).trim() !== 'commit') throw hubError('BAD_LEGACY_SOURCE', 'Source must be a commit')
  const tree = await git('ls-tree', '-r', '-z', commit, '--', LEGACY_HOT_PATH, 'memory/archive/')
  const entries = new Map()
  for (const entry of tree.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    const path = entry.slice(tab + 1)
    if (path !== LEGACY_HOT_PATH && !/^memory\/archive\/records-.*\.jsonl$/.test(path)) continue
    const [mode, kind, oid] = entry.slice(0, tab).split(' ')
    if ((path !== LEGACY_HOT_PATH && !LEGACY_ARCHIVE_PATH.test(path)) || kind !== 'blob' || !['100644', '100755'].includes(mode) ||
        !legacyOidPattern.test(oid)) throw hubError('BAD_LEGACY_TREE', 'Unexpected memory entry in Git tree')
    entries.set(path, oid)
  }
  if (!entries.has(LEGACY_HOT_PATH)) throw hubError('BAD_LEGACY_SOURCE', 'Source is missing the hot memory file')
  const files = []
  let bytes = 0
  for (const path of [LEGACY_HOT_PATH, ...[...entries.keys()].filter(name => name !== LEGACY_HOT_PATH).sort()]) {
    const oid = entries.get(path)
    const text = await git('cat-file', 'blob', oid)
    if ((bytes += Buffer.byteLength(text, 'utf8')) > 24 * 1024 * 1024) {
      throw hubError('LEGACY_SOURCE_TOO_LARGE', 'Source exceeds the atomic bootstrap limit')
    }
    files.push({ path, oid, text })
  }
  return { commit, files }
}

/** The only retained history we stage is a pinned ancestor of this Mac
 * checkout, on its own first-parent history rather than another merged branch. */
export async function readMacRetainedSource(checkout, current, commit) {
  if (current?.origin?.device !== 'mac' || !legacyOidPattern.test(current?.commit ?? '') ||
      typeof commit !== 'string' || !legacyOidPattern.test(commit) || commit === current.commit ||
      !(await legacyGit(checkout)('rev-list', '--first-parent', current.commit)).split('\n').includes(commit)) {
    throw hubError('BAD_MAC_RETAINED_SOURCE', 'Retained commit must be on the selected Mac checkout primary history')
  }
  return readLegacySource(checkout, commit)
}

/** Explicit offline operation. Import an entire baseline or none of it.
 * A different baseline may never be added over existing authority history.
 */
export async function importLegacyBaseline(journal, source, { clock = Date.now, makeId = eventId, retained } = {}) {
  const data = legacyBootstrapData(source, retained)
  const { report } = readLegacyBootstrap(data)
  const existing = await journal.readEvents()
  if (existing.events.length) {
    const first = existing.events[0]
    if (first.type === LEGACY_BOOTSTRAP && first.data.digest === data.digest &&
        first.data.retained?.digest === data.retained?.digest) {
      readLegacyBootstrap(first.data)
      return { head: existing.head, replayed: true, report }
    }
    throw hubError('LEGACY_TARGET_NOT_EMPTY', 'Refusing to replace the history of an existing authority')
  }
  const result = await journal.appendBatch({ expectedHead: existing.head, events: [{
    v: 1, seq: 1, id: makeId(), type: LEGACY_BOOTSTRAP, actor: 'offline-memory-migration', requestKey: '',
    acceptedAt: new Date(clock()).toISOString(), entityId: 'migration:legacy-memory', data,
  }] })
  return { head: result.head, replayed: false, report }
}
