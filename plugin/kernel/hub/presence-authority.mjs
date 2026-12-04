import { constants, closeSync, lstatSync, openSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { canonicalJson, sha256 } from './types.mjs'

export const presenceAuthorityPath = '/world-eye/v1/presence'
const opaque = /^[a-f0-9]{32}$/
const tag = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/
const rank = Object.freeze({ mac: 0, windows: 1, linux: 2, android: 3 })
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const matches = (re, value) => typeof value === 'string' && re.test(value)
const textOk = value => typeof value === 'string' && value.length <= 8000 && value.trim().length > 0 &&
  !value.includes('\0') && value.isWellFormed()
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
const cleanKeys = (body, keys) => {
  if (!object(body) || Object.keys(body).some(key => !keys.includes(key))) fail(400, 'BAD_PRESENCE_REQUEST')
}
const proofKeys = ['instance', 'epoch']

function privatePath(path, directory) {
  const info = lstatSync(path)
  if (!(directory ? info.isDirectory() : info.isFile()) ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error('Presence authority requires a private store')
  }
}

/** One authority database per workspace. Lease transitions and effect commits share the same transaction. */
export function openPresenceAuthority({
  file, workspace, persona, memoryGeneration, clock = Date.now,
  leaseMs = 25_000, readyMs = 40_000, startupGraceMs = 5_000,
}) {
  if (!isAbsolute(file) || !matches(opaque, workspace) || !matches(tag, persona) || !matches(tag, memoryGeneration) ||
      ![leaseMs, readyMs, startupGraceMs].every(Number.isSafeInteger) ||
      leaseMs < 1000 || readyMs < leaseMs || startupGraceMs < 0) throw new Error('Invalid presence authority configuration')
  privatePath(dirname(file), true)
  const fd = openSync(file, constants.O_NOFOLLOW | constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK, 0o600)
  closeSync(fd)
  privatePath(file, false)
  for (const suffix of ['-journal', '-wal', '-shm']) {
    try { privatePath(file + suffix, false) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const db = new DatabaseSync(file)
  const q = (...args) => db.prepare(...args)
  const identityKey = identity => JSON.stringify([identity.id, identity.generation])
  const viewRun = row => row ? {
    id: row.id, kind: row.kind, startedAt: row.started_at,
    checkpoint: row.checkpoint, endedAt: row.ended_at,
    stopRequestedAt: row.stop_at,
  } : null
  const getRun = id => viewRun(q('SELECT * FROM presence_runs WHERE id=?').get(id))
  const running = () => viewRun(q('SELECT * FROM presence_runs WHERE ended_at IS NULL').get())
  const getSeat = () => q('SELECT * FROM presence_seat WHERE singleton=1').get()
  const cursor = () => q('SELECT COALESCE(MAX(seq),0) AS seq FROM presence_events').get().seq
  const readEvent = row => row ? JSON.parse(row.payload) : null
  const append = (type, event) => {
    const seq = q('INSERT INTO presence_events(payload) VALUES(?)').run(canonicalJson({ type, ...event })).lastInsertRowid
    return { seq, type, ...event }
  }
  db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL;')
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const rv = fn()
      db.exec('COMMIT')
      return rv
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  try {
    tx(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS presence_seat (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), profile TEXT NOT NULL, boot_at INTEGER NOT NULL,
          observed_at INTEGER NOT NULL, epoch INTEGER NOT NULL DEFAULT 0, holder TEXT, actor TEXT,
          instance TEXT, expires_at INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS presence_ready (
          holder TEXT PRIMARY KEY, instance TEXT NOT NULL, priority INTEGER NOT NULL, until_at INTEGER NOT NULL,
          cursor INTEGER NOT NULL DEFAULT -1
        ) STRICT;
        CREATE TABLE IF NOT EXISTS presence_runs (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, started_at INTEGER NOT NULL, checkpoint TEXT, ended_at INTEGER,
          stop_at INTEGER
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS presence_one_run ON presence_runs((1)) WHERE ended_at IS NULL;
        CREATE TABLE IF NOT EXISTS presence_events (
          seq INTEGER PRIMARY KEY, payload TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS presence_mail (
          kind TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL,
          seq INTEGER NOT NULL REFERENCES presence_events(seq), bound_run TEXT, claim_seq INTEGER,
          PRIMARY KEY(kind,id)
        ) STRICT;
      `)
      if (!q("SELECT 1 FROM pragma_table_info('presence_runs') WHERE name='stop_at'").get()) {
        db.exec('ALTER TABLE presence_runs ADD COLUMN stop_at INTEGER')
      }
      if (!q("SELECT 1 FROM pragma_table_info('presence_ready') WHERE name='cursor'").get()) {
        db.exec('ALTER TABLE presence_ready ADD COLUMN cursor INTEGER NOT NULL DEFAULT -1')
      }
      const profile = canonicalJson({ workspace, persona, memoryGeneration })
      const now = clock()
      if (!Number.isSafeInteger(now) || now <= 0) throw new Error('Invalid authority clock')
      q('INSERT OR IGNORE INTO presence_seat(singleton,profile,boot_at,observed_at) VALUES(1,?,?,?)').run(profile, now, now)
      if (getSeat().profile !== profile) throw new Error('Presence database belongs to another workspace or generation')
    })
  } catch (error) { db.close(); throw error }

  function perform(identity, action, body) {
    if (!matches(tag, identity?.id) || !matches(tag, identity.generation)) fail(401, 'DEVICE_AUTH_REQUIRED')
    const ownerAction = action === 'message' || action === 'stop'
    if (!identity.view || (ownerAction && !identity.owner) ||
        (!ownerAction && !['status', 'history'].includes(action) && !Object.hasOwn(rank, identity.platform))) {
      fail(403, 'PRESENCE_FORBIDDEN')
    }
    const holder = identityKey(identity)
    const seat = getSeat()
    const now = Math.max(seat.observed_at, clock())
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error('Invalid authority clock')
    q('UPDATE presence_seat SET observed_at=? WHERE singleton=1').run(now)
    const alive = seat.expires_at > now
    const active = running()
    const view = () => ({
      workspace, persona, memoryGeneration, cursor: cursor(), run: running(),
      lease: alive ? { epoch: seat.epoch, device: seat.actor, expiresAt: seat.expires_at } : null,
    })
    if (action === 'status') {
      cleanKeys(body, [])
      return view()
    }
    if (action === 'history') {
      cleanKeys(body, ['after'])
      const after = body.after ?? 0
      if (!Number.isSafeInteger(after) || after < 0 || after > cursor()) fail(400, 'BAD_PRESENCE_CURSOR')
      const rows = q('SELECT seq,payload FROM presence_events WHERE seq>? ORDER BY seq LIMIT 51').all(after)
      const entries = rows.slice(0, 50).map(row => ({ seq: row.seq, ...readEvent(row) }))
      return { ...view(), entries, next: entries.at(-1)?.seq ?? after, more: rows.length > 50 }
    }
    if (action === 'ready' || action === 'acquire') {
      cleanKeys(body, ['instance', 'persona', 'memoryGeneration', 'cursor'])
      if (!matches(opaque, body.instance) || body.persona !== persona || body.memoryGeneration !== memoryGeneration) {
        fail(409, 'PRESENCE_IDENTITY_MISMATCH')
      }
      if (body.cursor !== cursor()) fail(409, 'PRESENCE_NOT_CAUGHT_UP')
      if (action === 'ready') {
        q(`INSERT INTO presence_ready(holder,instance,priority,until_at,cursor) VALUES(?,?,?,?,?)
          ON CONFLICT(holder) DO UPDATE SET instance=excluded.instance,priority=excluded.priority,
          until_at=excluded.until_at,cursor=excluded.cursor`)
          .run(holder, body.instance, rank[identity.platform], now + readyMs, body.cursor)
        return view()
      }
      if (alive) {
        if (seat.holder !== holder || seat.instance !== body.instance) fail(409, 'PRESENCE_ALREADY_HELD')
        return view() // Recover a lost acquire response without extending the lease.
      }
      const candidate = q('SELECT instance,priority,until_at,cursor FROM presence_ready WHERE holder=?').get(holder)
      if (!candidate || candidate.instance !== body.instance || candidate.until_at <= now ||
          candidate.priority !== rank[identity.platform] || candidate.cursor !== body.cursor) {
        fail(409, 'PRESENCE_NOT_READY')
      }
      if (candidate.priority > 0 && (now - seat.boot_at < startupGraceMs ||
          q('SELECT 1 FROM presence_ready WHERE priority<? AND until_at>? AND cursor=? LIMIT 1')
            .get(candidate.priority, now, body.cursor))) {
        fail(409, 'PRESENCE_PREFERRED_HOST_READY')
      }
      q('UPDATE presence_seat SET epoch=epoch+1, holder=?, actor=?, instance=?, expires_at=? WHERE singleton=1')
        .run(holder, identity.id, body.instance, now + leaseMs)
      return { ...view(), lease: { epoch: seat.epoch + 1, device: identity.id, expiresAt: now + leaseMs } }
    }
    if (action === 'message') {
      cleanKeys(body, ['id', 'text', 'runId'])
      if (!matches(opaque, body.id) || !textOk(body.text) ||
          (Object.hasOwn(body, 'runId') && !matches(opaque, body.runId))) fail(400, 'BAD_PRESENCE_MESSAGE')
      const digest = sha256(canonicalJson(body))
      const old = q("SELECT * FROM presence_mail WHERE kind='owner' AND id=?").get(body.id)
      if (old) return mailReplay(old, digest)
      if (body.runId && active?.id !== body.runId) fail(409, 'PRESENCE_WRONG_SHIFT')
      if (body.runId && active.stopRequestedAt !== null) fail(409, 'PRESENCE_SHIFT_STOPPING')
      const entry = append('owner-message', { at: now, id: body.id, text: body.text, runId: body.runId ?? null })
      q("INSERT INTO presence_mail(kind,id,digest,seq,bound_run) VALUES('owner',?,?,?,?)")
        .run(body.id, digest, entry.seq, body.runId ?? null)
      return { entry, replay: false }
    }
    if (action === 'stop') {
      cleanKeys(body, ['runId'])
      if (!matches(opaque, body.runId)) fail(400, 'BAD_PRESENCE_SHIFT')
      const run = getRun(body.runId)
      if (!run || (run.endedAt === null && active?.id !== body.runId)) fail(409, 'PRESENCE_WRONG_SHIFT')
      if (run.endedAt !== null || run.stopRequestedAt !== null) return { run, cursor: cursor() }
      q('UPDATE presence_runs SET stop_at=? WHERE id=?').run(now, body.runId)
      append('shift-stop-requested', { runId: body.runId, at: now })
      return { run: getRun(body.runId), cursor: cursor() }
    }
    if (!matches(opaque, body?.instance) || !Number.isSafeInteger(body.epoch) || body.epoch < 1) {
      fail(400, 'BAD_PRESENCE_LEASE')
    }
    // This check is deliberately before idempotency lookup: a stale host cannot use
    // an old receipt as apparent success for a mutation after handoff.
    if (!alive || seat.epoch !== body.epoch || seat.holder !== holder || seat.instance !== body.instance) {
      fail(409, 'PRESENCE_STALE_LEASE')
    }
    if (action === 'renew' || action === 'release') {
      cleanKeys(body, proofKeys)
      const expiry = action === 'release' ? now : now + leaseMs
      q('UPDATE presence_seat SET expires_at=? WHERE singleton=1').run(expiry)
      if (action === 'release') q('DELETE FROM presence_ready WHERE holder=?').run(holder)
      return { ...view(), lease: action === 'release' ? null : { ...view().lease, expiresAt: expiry } }
    }
    if (action === 'open') {
      cleanKeys(body, [...proofKeys, 'runId', 'kind'])
      if (!matches(opaque, body.runId) || !['present', 'away'].includes(body.kind)) fail(400, 'BAD_PRESENCE_SHIFT')
      if (active?.id === body.runId && active.kind === body.kind) return { run: active, cursor: cursor() }
      if (active || getRun(body.runId)) fail(409, 'PRESENCE_SHIFT_EXISTS')
      q('INSERT INTO presence_runs(id,kind,started_at) VALUES(?,?,?)').run(body.runId, body.kind, now)
      append('shift-opened', { runId: body.runId, kind: body.kind, at: now })
      return { run: getRun(body.runId), cursor: cursor() }
    }
    const keys = {
      checkpoint: ['reference', 'previous'], end: [], claim: ['messageId'], reply: ['id', 'messageId', 'text'],
    }
    if (!Object.hasOwn(keys, action)) fail(404, 'NOT_FOUND')
    cleanKeys(body, [...proofKeys, 'runId', ...keys[action]])
    if (!matches(opaque, body.runId)) fail(400, 'BAD_PRESENCE_SHIFT')
    if (active?.id !== body.runId) {
      const old = action === 'end' ? getRun(body.runId) : null
      if (old?.endedAt) return { run: old, cursor: cursor() }
      fail(409, 'PRESENCE_WRONG_SHIFT')
    }
    if (action === 'checkpoint') {
      if (!matches(opaque, body.reference) || !(body.previous === null || matches(opaque, body.previous))) {
        fail(400, 'BAD_PRESENCE_CHECKPOINT')
      }
      if (active.checkpoint !== body.reference) {
        if (active.checkpoint !== body.previous) fail(409, 'PRESENCE_CHECKPOINT_MOVED')
        q('UPDATE presence_runs SET checkpoint=? WHERE id=?').run(body.reference, body.runId)
        append('shift-checkpointed', { runId: body.runId, reference: body.reference, at: now })
      }
    } else if (action === 'end') {
      q('UPDATE presence_runs SET ended_at=? WHERE id=?').run(now, body.runId)
      append('shift-ended', { runId: body.runId, at: now })
    } else {
      if (active.stopRequestedAt !== null) fail(409, 'PRESENCE_SHIFT_STOPPING')
      if (!matches(opaque, body.messageId)) fail(400, 'BAD_PRESENCE_MESSAGE')
      const message = q("SELECT * FROM presence_mail WHERE kind='owner' AND id=?").get(body.messageId)
      if (!message || (message.bound_run !== null && message.bound_run !== body.runId)) fail(409, 'PRESENCE_WRONG_MESSAGE')
      if (action === 'claim') {
        if (!message.claim_seq) {
          const entry = append('owner-message-claimed', { at: now, messageId: body.messageId, runId: body.runId })
          q("UPDATE presence_mail SET bound_run=?,claim_seq=? WHERE kind='owner' AND id=?").run(body.runId, entry.seq, body.messageId)
          return { entry: mailReplay(message, message.digest).entry, runId: body.runId, claimSeq: entry.seq, replay: false }
        }
        return { entry: mailReplay(message, message.digest).entry, runId: body.runId, claimSeq: message.claim_seq, replay: true }
      }
      if (message.bound_run !== body.runId || !message.claim_seq) fail(409, 'PRESENCE_MESSAGE_NOT_CLAIMED')
      if (!matches(opaque, body.id) || !textOk(body.text)) fail(400, 'BAD_PRESENCE_MESSAGE')
      const digest = sha256(canonicalJson({ runId: body.runId, replyTo: body.messageId, text: body.text }))
      const old = q("SELECT * FROM presence_mail WHERE kind='persona' AND id=?").get(body.id)
      if (old) return mailReplay(old, digest)
      const entry = append('persona-message', { at: now, id: body.id, text: body.text, runId: body.runId, replyTo: body.messageId })
      q("INSERT INTO presence_mail(kind,id,digest,seq,bound_run) VALUES('persona',?,?,?,?)").run(body.id, digest, entry.seq, body.runId)
      return { entry, replay: false }
    }
    return { run: getRun(body.runId), cursor: cursor() }
  }
  function mailReplay(old, digest) {
    if (old.digest !== digest) fail(409, 'PRESENCE_MESSAGE_ID_CONFLICT')
    return { entry: { seq: old.seq, ...readEvent(q('SELECT payload FROM presence_events WHERE seq=?').get(old.seq)) }, replay: true }
  }
  return {
    workspace,
    execute(identity, action, body = {}) {
      // Preserve the latest trusted time even for denied commands so clock
      // rollback cannot restore a grant that was already observed as expired.
      let denied
      const result = tx(() => {
        try { return perform(identity, action, body) }
        catch (error) {
          if (!Number.isInteger(error.status)) throw error
          denied = error
        }
      })
      if (denied) throw denied
      return result
    },
    close: () => db.close(),
  }
}
