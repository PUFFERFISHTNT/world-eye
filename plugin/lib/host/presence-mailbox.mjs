import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { isTideFiles, tideFileHash, tideFileQuota } from './presence-attachments.mjs'

const require = createRequire(import.meta.url)
export const presenceId = /^[a-f0-9]{32}$/
const tokenId = /^[a-f0-9-]{36}$/
const runEventTypes = new Set(['progress', 'handover'])
const timeout = 120_000
export const presenceKey = (workspaceId, kind, ref) => createHash('sha256')
  .update(`${workspaceId}\0${kind}\0${ref}`).digest('hex').slice(0, 32)
export const presenceText = value => typeof value === 'string' && value.length <= 8000 &&
  value.trim().length > 0 && !value.includes('\0') && value.isWellFormed()
export const presenceContent = (text, files) => presenceText(text) || (text === '' && files.length > 0)
export const presenceTime = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000
export const validPresenceRun = run => run && ['present', 'away'].includes(run.kind) && presenceTime(run.at)
export const presenceRunId = (binding, run) => presenceKey(binding.workspaceId,
  run.kind === 'present' ? 'present-shift' : 'away', run.at)
const period = "('launched','delivered','replied')"

function privateStat(path, dir) {
  const stats = lstatSync(path)
  if (!(dir ? stats.isDirectory() : stats.isFile()) ||
      (process.getuid && (stats.uid !== process.getuid() || (stats.mode & 0o077)))) {
    throw new Error('unsafe_presence_mailbox')
  }
}

function readPrivateState(worldRoot, name) {
  let fd
  try {
    fd = openSync(join(worldRoot, 'state', name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stats = fstatSync(fd)
    if (!stats.isFile() || stats.size > 4096 ||
        (process.getuid && (stats.uid !== process.getuid() || (stats.mode & 0o077)))) return null
    return JSON.parse(readFileSync(fd, 'utf8'))
  } catch { return null } finally { if (fd !== undefined) closeSync(fd) }
}

export function readTideAttendant(worldRoot) {
  const config = readPrivateState(worldRoot, 'tide-attendant.json')
  return config?.version === 1 && typeof config.workspaceId === 'string' && presenceId.test(config.workspaceId)
    ? { workspaceId: config.workspaceId, worldRoot, appText: true, nativeMode: config.mode === 'native' } : null
}

const readyFile = 'tide-attendant-ready.json'
const readyTtl = 150_000
export function writeTideAttendantReady(binding, { pid = process.pid, at = Date.now(), active = null } = {}) {
  if (readTideAttendant(binding.worldRoot)?.workspaceId !== binding.workspaceId ||
      !Number.isSafeInteger(pid) || pid < 2 || !presenceTime(at) ||
      (active !== null && (!validPresenceRun(active) || active.at > at))) return false
  const path = join(binding.worldRoot, 'state', readyFile)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1, workspaceId: binding.workspaceId, pid, at,
      ...(active ? { active: { kind: active.kind, at: active.at } } : {}) }), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
    return true
  } finally {
    try { unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

export function clearTideAttendantReady(binding, pid = process.pid) {
  const ready = readPrivateState(binding.worldRoot, readyFile)
  if (ready?.workspaceId !== binding.workspaceId || ready.pid !== pid) return false
  try { unlinkSync(join(binding.worldRoot, 'state', readyFile)); return true }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false }
}

export function tideAttendantState(binding, now = Date.now()) {
  if (binding?.appText !== true || readTideAttendant(binding.worldRoot)?.workspaceId !== binding.workspaceId) return null
  const ready = readPrivateState(binding.worldRoot, readyFile)
  if (ready?.version !== 1 || ready.workspaceId !== binding.workspaceId || !presenceTime(ready.at) ||
      ready.at > now || now - ready.at >= readyTtl || !Number.isSafeInteger(ready.pid) || ready.pid < 2) return null
  try { process.kill(ready.pid, 0) } catch { return null }
  const active = ready.active
  return { checkedAt: ready.at, ...(validPresenceRun(active) && active.at <= ready.at ? { active: {
    kind: active.kind, at: active.at,
    id: presenceRunId(binding, active),
  } } : {}) }
}

export const tideAttendantAvailable = binding => tideAttendantState(binding) !== null

function withMailbox(binding, create, fn) {
  if (!presenceId.test(binding.workspaceId)) throw new Error('bad_presence_workspace')
  const state = join(binding.worldRoot, 'state')
  const dir = join(state, 'tide-desk')
  const file = join(dir, `${binding.workspaceId}.sqlite`)
  try {
    if (!lstatSync(state).isDirectory()) throw new Error('unsafe_presence_state')
    if (create) {
      try { mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    privateStat(dir, true)
    if (create) {
      const fd = openSync(file, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR | constants.O_NONBLOCK, 0o600)
      closeSync(fd)
    }
    privateStat(file, false)
    // SQLite can reopen these next to the database when recovering a transaction.
    for (const suffix of ['-journal', '-wal', '-shm']) {
      try { privateStat(file + suffix, false) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  } catch (error) {
    if (!create && error.code === 'ENOENT') return null
    throw error
  }
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=750; PRAGMA synchronous=FULL;')
    if (create) tx(db, () => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS tide_message (
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, replyTo TEXT,
        status TEXT, token TEXT, claimedAt INTEGER, runId TEXT, runKind TEXT, runAt INTEGER,
        targetRun TEXT, quotedText TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS tide_message_order ON tide_message(at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS tide_message_queue ON tide_message(status,at,id);
      CREATE INDEX IF NOT EXISTS tide_message_run ON tide_message(runId,at DESC,id DESC);
      CREATE TABLE IF NOT EXISTS tide_run (
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
        attempt TEXT NOT NULL, endedAt INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS tide_run_order ON tide_run(at DESC,id DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS tide_run_active ON tide_run((1)) WHERE endedAt IS NULL;
      CREATE TABLE IF NOT EXISTS tide_attachment (
        id TEXT PRIMARY KEY, messageId TEXT NOT NULL REFERENCES tide_message(id), ordinal INTEGER NOT NULL,
        name TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL,
        UNIQUE(messageId,ordinal)
      ) STRICT;
      `)
      const columns = db.prepare('PRAGMA table_info(tide_message)').all().map(row => row.name)
      if (!columns.includes('targetRun')) db.exec('ALTER TABLE tide_message ADD COLUMN targetRun TEXT')
      if (!columns.includes('quotedText')) db.exec('ALTER TABLE tide_message ADD COLUMN quotedText TEXT')
      if (!columns.includes('eventType')) db.exec('ALTER TABLE tide_message ADD COLUMN eventType TEXT')
      db.exec('CREATE INDEX IF NOT EXISTS tide_message_target ON tide_message(targetRun,at DESC,id DESC)')
    })
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tide_message'").get()) return null
    const columns = db.prepare('PRAGMA table_info(tide_message)').all().map(row => row.name)
    return fn(db, columns.includes('targetRun') && columns.includes('quotedText'), columns.includes('eventType'))
  } finally { db.close() }
}

function tx(db, fn, write = true) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const value = fn()
    db.exec('COMMIT')
    return value
  } catch (error) { db.exec('ROLLBACK'); throw error }
}

const hasAlerts = db => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tide_alert'").get()
function appendAlert(db, kind, id, runId) {
  // Create lazily on the first new event. Existing records are never replayed
  // into the notification stream, including installations with an older schema.
  db.exec(`CREATE TABLE IF NOT EXISTS tide_alert (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE, runId TEXT NOT NULL
  ) STRICT`)
  db.prepare('INSERT INTO tide_alert(kind,id,runId) VALUES(?,?,?)').run(kind, id, runId)
}

export function listPresenceAlerts(binding, after, limit) {
  const rows = withMailbox(binding, false, db => hasAlerts(db)
    ? db.prepare('SELECT seq,kind,id,runId FROM tide_alert WHERE seq>? ORDER BY seq LIMIT ?')
      .all(after, limit + 1) : []) ?? []
  const items = rows.slice(0, limit)
  return { cursor: items.at(-1)?.seq ?? after, more: rows.length > limit, items }
}

const publicColumns = (modern, events) => `id,at,kind,text,replyTo,${events ? 'eventType,' : ''}
  CASE WHEN status='delivering' AND claimedAt <= CAST(strftime('%s','now') AS INTEGER)*1000-${timeout}
    THEN 'uncertain' ELSE status END AS status,
  ${modern ? 'COALESCE(targetRun,' : ''} CASE WHEN status IS NULL OR status IN ${period} THEN runId END${modern ? ')' : ''} AS runId`
const expire = (db, now) => db.prepare(
  "UPDATE tide_message SET status='uncertain' WHERE status='delivering' AND claimedAt<=?"
).run(now - timeout)
const get = (db, id, modern = true, events = true) => db.prepare(`SELECT ${publicColumns(modern, events)} FROM tide_message WHERE id=?`).get(id)
const project = row => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null))
const hasFiles = db => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tide_attachment'").get()
const fileRows = (db, messageId) => db.prepare(
  'SELECT id,name,size,sha256 FROM tide_attachment WHERE messageId=? ORDER BY ordinal'
).all(messageId)
function withFiles(db, entry, enabled = hasFiles(db)) {
  const files = enabled ? fileRows(db, entry.id) : []
  return files.length ? { ...project(entry), attachments: files } : project(entry)
}
const sameFiles = (stored, input) => stored.length === input.length && input.every((file, index) =>
  file.name === stored[index].name && file.sha256 === stored[index].sha256 && file.bytes.length === stored[index].size)
function canStoreFiles(db, files) {
  return files.length === 0 || (hasFiles(db) &&
    db.prepare('SELECT COALESCE(SUM(size),0) AS n FROM tide_attachment').get().n +
      files.reduce((n, file) => n + file.bytes.length, 0) <= tideFileQuota)
}
function insertFiles(db, binding, messageId, files) {
  if (!files.length) return
  const insert = db.prepare('INSERT INTO tide_attachment VALUES(?,?,?,?,?,?,?)')
  files.forEach(({ name, bytes, sha256 }, ordinal) => insert.run(
    presenceKey(binding.workspaceId, 'attachment', `${messageId}:${ordinal}`), messageId, ordinal, name, bytes.length, sha256, bytes))
}
function readFiles(db, messageId, fileId) {
  if (!hasFiles(db)) return null
  const row = db.prepare('SELECT id,name,size,sha256,bytes FROM tide_attachment WHERE id=? AND messageId=?').get(fileId, messageId)
  if (!row || row.bytes.length !== row.size || tideFileHash(row.bytes) !== row.sha256) return null
  return row
}

// Downloads resolve a published message in the bound mailbox, never an
// upload slot or a filesystem path. Require the same run as its projection.
export function readPresenceAttachment(binding, { messageId, fileId, run = null }) {
  if (![messageId, fileId].every(id => typeof id === 'string' && presenceId.test(id)) ||
      (run !== null && !presenceId.test(run))) return null
  return withMailbox(binding, false, (db, modern, events) => {
    const entry = get(db, messageId, modern, events)
    if (!entry || entry.runId !== run) return null
    return readFiles(db, messageId, fileId)
  }) ?? null
}

export function readPresenceRunnerAttachment(binding, { messageId, fileId, run, attempt }) {
  if (!binding.nativeMode || !validPresenceRun(run) || ![messageId, fileId].every(id =>
    typeof id === 'string' && presenceId.test(id))) return null
  const runId = presenceRunId(binding, run)
  return withMailbox(binding, false, db => {
    if (!authorizedRunWriter(db, runId, attempt, true) ||
        !db.prepare(`SELECT 1 FROM tide_message WHERE id=? AND runId=? AND kind='owner'
          AND status IN ('delivering','launched','delivered','uncertain','replied')`).get(messageId, runId)) return null
    return readFiles(db, messageId, fileId)
  }) ?? null
}
const hasRuns = db => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tide_run'").get()
const getRun = (db, id) => db.prepare('SELECT id,at,kind,status,endedAt FROM tide_run WHERE id=?').get(id)
function authorizedRunWriter(db, id, attempt, nativeMode) {
  const current = hasRuns(db) && db.prepare('SELECT attempt,status FROM tide_run WHERE id=?').get(id)
  return current ? current.attempt === attempt && current.status === 'running' : !nativeMode && !attempt
}

// Owner records may outlive a run. Model operations require its active attempt.
// Callers that write to a second store take the mailbox write lock first, so a
// stop cannot commit between validating the attempt and submitting the write.
export function withPresenceRun(binding, runId, actor, write, operate) {
  if (typeof runId !== 'string' || !presenceId.test(runId) ||
      (actor !== 'owner' && !tokenId.test(actor?.attempt ?? ''))) return null
  return withMailbox(binding, false, db => {
    const scoped = () => {
      if (!hasRuns(db) || !getRun(db, runId) ||
          (actor !== 'owner' && !authorizedRunWriter(db, runId, actor.attempt, true))) return null
      const result = operate(db)
      if (typeof result?.then === 'function') throw new Error('Presence run transactions must be synchronous')
      return result
    }
    return tx(db, scoped, write)
  })
}

// The original runner owns this attempt until its child exits. Callers can
// request stop by shift ID; only the runner can publish a terminal receipt.
export function beginPresenceRun(binding, run) {
  if (!binding.nativeMode || !validPresenceRun(run)) return null
  const id = presenceRunId(binding, run)
  const attempt = randomUUID()
  return withMailbox(binding, true, db => tx(db, () => {
    const reserved = db.prepare(`INSERT OR IGNORE INTO tide_run(id,at,kind,status,attempt)
      VALUES(?,?,?,'running',?)`).run(id, run.at, run.kind, attempt)
    return reserved.changes ? { id, attempt } : null
  }))
}

export function presenceRunState(binding, run) {
  if (typeof run !== 'string' || !presenceId.test(run)) return null
  return withMailbox(binding, false, db => {
    const row = hasRuns(db) ? getRun(db, run) : null
    return row ? project(row) : null
  }) ?? null
}

export function activePresenceRun(binding) {
  return withMailbox(binding, false, db => {
    const row = hasRuns(db) && db.prepare('SELECT id,at,kind,status FROM tide_run WHERE endedAt IS NULL').get()
    return row ? project(row) : null
  }) ?? null
}

export function requestPresenceStop(binding, id) {
  if (!binding.appText || typeof id !== 'string' || !presenceId.test(id)) return null
  return withMailbox(binding, false, db => hasRuns(db) ? tx(db, () => {
    const row = getRun(db, id)
    if (!row || (row.endedAt && row.status !== 'stopped')) return null
    if (row.status === 'running') db.prepare("UPDATE tide_run SET status='stop_requested' WHERE id=?").run(id)
    return project(getRun(db, id))
  }) : null) ?? null
}

export function finishPresenceRun(binding, { id, attempt }, status, now = Date.now()) {
  if (!presenceId.test(id) || !tokenId.test(attempt) ||
      !['done', 'failed', 'interrupted', 'stopped'].includes(status) || !presenceTime(now)) return false
  return withMailbox(binding, false, db => hasRuns(db) && db.prepare(
    `UPDATE tide_run SET status=?,endedAt=MAX(at,?) WHERE id=? AND attempt=? AND endedAt IS NULL
     AND (?!='stopped' OR status='stop_requested')`
  ).run(status, now, id, attempt, status).changes === 1) ?? false
}

export function savePresenceRunEvent(binding, { run, attempt, key, eventType, text }, now = Date.now()) {
  if (!binding.nativeMode || !validPresenceRun(run) || !tokenId.test(attempt ?? '') ||
      typeof key !== 'string' || !key || key.length > 100 ||
      !runEventTypes.has(eventType) || !presenceText(text) || !presenceTime(now)) return null
  const runId = presenceRunId(binding, run)
  const id = presenceKey(binding.workspaceId, 'tide-event', JSON.stringify([runId, key]))
  return withMailbox(binding, false, (db, modern, events) => events && hasRuns(db) ? tx(db, () => {
    const authorized = db.prepare('SELECT status FROM tide_run WHERE id=? AND attempt=?').get(runId, attempt)
    if (!authorized) return null
    const previous = get(db, id)
    if (previous) return previous.text === text && previous.eventType === eventType ? project(previous) : null
    if (authorized.status !== 'running') return null
    db.prepare(`INSERT INTO tide_message(id,at,kind,text,runId,runKind,runAt,eventType)
      VALUES(?,?,'persona',?,?,?,?,?)`).run(id, now, text, runId, run.kind, run.at, eventType)
    appendAlert(db, eventType, id, runId)
    return project(get(db, id))
  }) : null) ?? null
}

export function savePresenceMessage(binding, { id, text, targetRun = null, replyTo = null, attachments = [] }, now = Date.now(), {
  availability = () => ({}),
} = {}) {
  if (binding.appText !== true || !presenceId.test(id) || !isTideFiles(attachments) ||
      !presenceContent(text, attachments) || !presenceTime(now) ||
      [targetRun, replyTo].some(v => v !== null && (typeof v !== 'string' || !presenceId.test(v)))) {
    throw new Error('bad_presence_message')
  }
  return withMailbox(binding, true, db => tx(db, () => {
    expire(db, now)
    const key = presenceKey(binding.workspaceId, 'app', id)
    const prev = get(db, key)
    if (prev) {
      const original = db.prepare('SELECT targetRun FROM tide_message WHERE id=?').get(key)
      const existing = withFiles(db, prev, true)
      return prev.text === text && prev.replyTo === replyTo && original.targetRun === targetRun &&
        sameFiles(existing.attachments ?? [], attachments)
        ? { entry: existing, replay: true } : { conflict: true }
    }
    const ready = availability()
    if (!ready) return { unavailable: true }
    if (attachments.length && !binding.nativeMode) return { filesUnsupported: true }
    if (targetRun) {
      const shift = hasRuns(db) ? getRun(db, targetRun) : null
      // The worker may have stopped since the last readiness heartbeat.
      if (ready.active?.id !== targetRun || (shift ? shift.status !== 'running' || shift.endedAt !== null : binding.nativeMode)) {
        return { runClosed: true }
      }
    }
    let quotedText = null
    if (replyTo) {
      const quote = get(db, replyTo)
      if (quote?.id !== replyTo || (targetRun && quote.runId !== targetRun)) return { badQuote: true }
      quotedText = (quote.text ?? '').slice(0, 800)
    }
    const count = db.prepare("SELECT COUNT(*) AS n FROM tide_message WHERE status IN ('saved','delivering')").get().n
    if (count >= 200) return { full: true }
    if (!canStoreFiles(db, attachments)) return { filesFull: true }
    db.prepare("INSERT INTO tide_message(id,at,kind,text,status,targetRun,replyTo,quotedText) VALUES(?,?,'owner',?,'saved',?,?,?)")
      .run(key, now, text, targetRun, replyTo, quotedText)
    insertFiles(db, binding, key, attachments)
    return { entry: withFiles(db, get(db, key), true), replay: false }
  }))
}

export function claimPresenceMessage(binding, now = Date.now()) {
  if (binding.appText !== true) return null
  return withMailbox(binding, false, (db, modern) => tx(db, () => {
    expire(db, now)
    if (db.prepare("SELECT 1 FROM tide_message WHERE status='delivering' LIMIT 1").get()) return null
    const row = db.prepare(`SELECT id,text${modern ? ',targetRun,replyTo,quotedText' : ''}
      FROM tide_message WHERE status='saved' ORDER BY at,id LIMIT 1`).get()
    if (!row) return null
    const token = randomUUID()
    db.prepare("UPDATE tide_message SET status='delivering',token=?,claimedAt=? WHERE id=?").run(token, now, row.id)
    return { ...withFiles(db, row), token }
  }))
}

export function bindPresenceRun(binding, claim, run) {
  if (binding.appText !== true || !validPresenceRun(run) || !presenceId.test(claim.id) || !tokenId.test(claim.token)) return false
  const id = presenceRunId(binding, run)
  return withMailbox(binding, false, (db, modern) => db.prepare(`UPDATE tide_message SET runId=?,runKind=?,runAt=?
    WHERE id=? AND token=? AND status='delivering' AND (runId IS NULL OR runId=?)${modern ? ' AND (targetRun IS NULL OR targetRun=?)' : ''}`)
    .run(id, run.kind, run.at, claim.id, claim.token, id, ...(modern ? [id] : [])).changes === 1) ?? false
}

export function readPresenceDelivery(binding, claim, run, now = Date.now(), attempt) {
  if (binding.appText !== true || !validPresenceRun(run) || !presenceId.test(claim?.id) || !tokenId.test(claim?.token)) return null
  return withMailbox(binding, false, (db, modern) => {
    if (!authorizedRunWriter(db, presenceRunId(binding, run), attempt, binding.nativeMode)) return null
    const entry = db.prepare(`SELECT id,text${modern ? ',replyTo,quotedText' : ''} FROM tide_message
    WHERE id=? AND token=? AND status='delivering' AND runKind=? AND runAt=? AND claimedAt>?`)
      .get(claim.id, claim.token, run.kind, run.at, now - timeout)
    return entry ? { ...entry, ...(hasFiles(db) && { attachments: fileRows(db, entry.id) }) } : null
  }) ?? null
}

// Context may only be built from an original that actually reached this
// native attempt. The tool/model transcript carries no authority by itself.
export function readPresenceRecallMessage(binding, run, attempt, id) {
  if (!binding.nativeMode || !validPresenceRun(run) || !presenceId.test(id ?? '')) return null
  const runId = presenceRunId(binding, run)
  return withPresenceRun(binding, runId, { attempt }, false, db => {
    const row = db.prepare(`SELECT id,text,replyTo,quotedText FROM tide_message WHERE
      id=? AND runId=? AND kind='owner' AND status IN ('delivering','launched','delivered','replied')`)
      .get(id, runId)
    return row ? withFiles(db, row) : null
  }) ?? null
}

export function finishPresenceMessage(binding, claim, status) {
  if (!['saved', 'launched', 'delivered', 'uncertain', 'shift_closed'].includes(status) || !presenceId.test(claim.id) || !tokenId.test(claim.token)) {
    throw new Error('bad_presence_receipt')
  }
  const reset = status === 'saved' ? ',token=NULL,claimedAt=NULL,runId=NULL,runKind=NULL,runAt=NULL' : ''
  return withMailbox(binding, false, db => db.prepare(`UPDATE tide_message SET status=?${reset}
    WHERE id=? AND token=? AND status='delivering' AND (? NOT IN ('delivered','launched') OR runId IS NOT NULL)`)
    .run(status, claim.id, claim.token, status).changes === 1) ?? false
}

export function savePresenceReply(binding, { replyTo, run, text, attempt, attachments = [] }, now = Date.now()) {
  if (binding.appText !== true || !presenceId.test(replyTo) || !isTideFiles(attachments) ||
      !presenceContent(text, attachments) || !validPresenceRun(run) || !presenceTime(now) ||
      (attachments.length && !binding.nativeMode)) {
    return null
  }
  return withMailbox(binding, false, (db, modern, events) => tx(db, () => {
    if (!authorizedRunWriter(db, presenceRunId(binding, run), attempt, binding.nativeMode)) return null
    const original = db.prepare(`SELECT runId FROM tide_message WHERE id=? AND runAt=? AND runKind=?
      AND status IN ('delivering','launched','delivered','uncertain','replied')`).get(replyTo, run.at, run.kind)
    if (!original) return null
    const identity = [replyTo, text]
    if (attachments.length) identity.push(attachments.map(({ name, sha256 }) => [name, sha256]))
    const id = presenceKey(binding.workspaceId, 'app-reply', JSON.stringify(identity))
    const previous = get(db, id, modern, events)
    if (previous) return withFiles(db, previous)
    if (!canStoreFiles(db, attachments)) return null
    db.prepare(`INSERT OR IGNORE INTO tide_message(id,at,kind,text,replyTo,runId,runKind,runAt)
      VALUES(?,?,'persona',?,?,?,?,?)`).run(id, now, text, replyTo, original.runId, run.kind, run.at)
    db.prepare("UPDATE tide_message SET status='replied' WHERE id=?").run(replyTo)
    insertFiles(db, binding, id, attachments)
    if (binding.nativeMode) appendAlert(db, 'reply', id, original.runId)
    return withFiles(db, get(db, id, modern, events))
  }))
}

export function findPresenceMessage(binding, runId, id) {
  return withMailbox(binding, false, (db, modern, events) => {
    const entry = get(db, id, modern, events)
    return entry?.runId === runId && entry.kind === 'persona' ? withFiles(db, entry) : null
  }) ?? null
}

export function listPresenceMessages(binding, { before, run } = {}) {
  return withMailbox(binding, false, (db, modern, events) => {
    const where = [], args = []
    if (before) { where.push('(at,id)<(?,?)'); args.push(before.at, before.id) }
    if (run) {
      const bound = `(runId=? AND (status IS NULL OR status IN ${period}))`
      where.push(modern ? `(${bound} OR targetRun=?)` : bound)
      args.push(run, ...(modern ? [run] : []))
    }
    const files = hasFiles(db)
    return db.prepare(`SELECT ${publicColumns(modern, events)} FROM tide_message ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY at DESC,id DESC LIMIT 31`).all(...args).map(row => withFiles(db, row, files))
  }) ?? []
}

export function listPresenceRuns(binding, before) {
  return withMailbox(binding, false, db => {
    const explicit = hasRuns(db)
    return db.prepare(`SELECT id,at,kind,status,endedAt FROM (
      ${explicit ? 'SELECT id,at,kind,status,endedAt FROM tide_run UNION ALL' : ''}
      SELECT DISTINCT runId AS id,runAt AS at,runKind AS kind,'recorded' AS status,NULL AS endedAt FROM tide_message
      WHERE status IN ${period} AND runId IS NOT NULL
        ${explicit ? 'AND runId NOT IN (SELECT id FROM tide_run)' : ''}
    ) AS records
    ${before ? 'WHERE (at,id)<(?,?)' : ''} ORDER BY at DESC,id DESC LIMIT 31`)
      .all(...(before ? [before.at, before.id] : [])).map(project)
  }) ?? []
}

// The mailbox is the durable source of a run's channel. A config rollback
// can disable intake, but cannot change the origin of any recorded shift.
export function tideRunMayContainNativeText(worldRoot, run) {
  if (!validPresenceRun(run)) return false
  let files
  try { files = readdirSync(join(worldRoot, 'state', 'tide-desk')) }
  catch (error) { return error.code !== 'ENOENT' }
  try {
    return files.some(file => {
      if (!/^[a-f0-9]{32}\.sqlite$/.test(file)) return false
      const binding = { worldRoot, workspaceId: file.slice(0, 32) }
      const id = presenceRunId(binding, run)
      return withMailbox(binding, false, db => Boolean(db.prepare(
        'SELECT 1 FROM tide_run WHERE id=? UNION ALL SELECT 1 FROM tide_message WHERE runId=? LIMIT 1',
      ).get(id, id)))
    })
  } catch { return true }
}
