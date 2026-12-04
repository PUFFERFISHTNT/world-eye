import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { deviceSettingsAuthority } from './collab-settings-authority.mjs'

const keyPattern = /^[a-z0-9][a-z0-9.-]{0,63}$/
const kinds = new Set(['echo', 'recipe'])
const hash = (s) => createHash('sha256').update(s).digest('hex')
const valid = (a, b) => typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
const text = (s, length) => typeof s === 'string' && !s.includes('\0') && s.length <= length ? s : fail(400, 'BAD_INPUT')
const parse = (s) => JSON.parse(s)
const LEASE = 45_000
const ONLINE = 45_000
const WAIT = 24 * 60 * 60 * 1000
const MAX_ARTIFACT = 24 * 1024
const requestKeyPattern = /^[A-Za-z0-9_-]{16,100}$/
const generationPattern = /^[a-f0-9]{32}$/
const devicePlatforms = new Set(['darwin', 'win32', 'linux', 'android'])
const phoneAlphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const phonePairingPattern = /^[2-9A-HJ-NP-Z]{16}$/
const phoneRecipes = new Set(['system-info', 'open-approved-app'])
const phoneInviteTtl = 3 * 60_000
export const validDeviceAlias = alias => typeof alias === 'string' &&
  alias.trim() === alias && [...alias].length >= 1 && [...alias].length <= 40 && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(alias)

export function openTaskStore(path, { clock = Date.now } = {}) {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    closeSync(openSync(path, 'a', 0o600))
  }
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS dispatch_devices (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, token TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
      platform TEXT NOT NULL DEFAULT '', heartbeat INTEGER NOT NULL DEFAULT 0, capabilities TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS dispatch_tasks (
      id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
      kind TEXT NOT NULL, target TEXT NOT NULL, title TEXT NOT NULL, input TEXT NOT NULL,
      state TEXT NOT NULL, device TEXT, lease_key TEXT, lease_until INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL, changed INTEGER NOT NULL, expires INTEGER NOT NULL,
      result TEXT NOT NULL DEFAULT '', file BLOB, file_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS dispatch_ready ON dispatch_tasks(state, created);`)
  db.exec('CREATE TABLE IF NOT EXISTS dispatch_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.exec('CREATE TABLE IF NOT EXISTS dispatch_cancellations (request_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, target TEXT NOT NULL)')
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_presence (
    task_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dispatch_presence_scope ON dispatch_presence(workspace_id,run_id);`)
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_reviews (
    task_id TEXT PRIMARY KEY, platform TEXT NOT NULL, generation TEXT NOT NULL,
    reason TEXT NOT NULL, decision TEXT, decided_at INTEGER
  );`)
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_alerts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL,
    task_id TEXT NOT NULL, kind TEXT NOT NULL, UNIQUE(task_id,kind)
  );
  CREATE INDEX IF NOT EXISTS dispatch_alerts_scope ON dispatch_alerts(workspace_id,seq);
  CREATE TRIGGER IF NOT EXISTS dispatch_tide_review_closed
  AFTER UPDATE OF state ON dispatch_tasks
  WHEN OLD.state='awaiting-review' AND NEW.state!='awaiting-review'
  BEGIN
    INSERT INTO dispatch_alerts(workspace_id,run_id,task_id,kind)
      SELECT workspace_id,run_id,task_id,'review-closed' FROM dispatch_alerts
      WHERE task_id=NEW.id AND kind='review';
  END;
  CREATE TRIGGER IF NOT EXISTS dispatch_tide_result
  AFTER UPDATE OF state ON dispatch_tasks
  WHEN OLD.state='running' AND NEW.state IN ('done','failed','outcome-unknown')
  BEGIN
    INSERT INTO dispatch_alerts(workspace_id,run_id,task_id,kind)
      SELECT workspace_id,run_id,task_id,'task-result' FROM dispatch_presence WHERE task_id=NEW.id;
  END;`)
  db.exec('CREATE TABLE IF NOT EXISTS dispatch_generations (id TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_phone_invites (
    code_hash TEXT PRIMARY KEY, label TEXT NOT NULL, expires INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS dispatch_phone_agents (id TEXT PRIMARY KEY) STRICT;`)
  const enrolledPhone = db.prepare('SELECT 1 FROM dispatch_phone_agents WHERE id=?')
  db.exec('INSERT OR IGNORE INTO dispatch_generations SELECT id,lower(hex(randomblob(16))) FROM dispatch_devices')
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_identity (
    id TEXT PRIMARY KEY, alias TEXT, revision INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dispatch_tombstones (
    id TEXT NOT NULL, generation TEXT NOT NULL, revoked_at INTEGER,
    PRIMARY KEY(id,generation)
  );
  CREATE TABLE IF NOT EXISTS dispatch_identity_receipts (
    request_key TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL
  );
  INSERT OR IGNORE INTO dispatch_tombstones(id,generation)
    SELECT d.id,g.value FROM dispatch_devices d JOIN dispatch_generations g ON d.id=g.id WHERE d.revoked=1;`)
  db.prepare("INSERT OR IGNORE INTO dispatch_meta VALUES('authority',?)").run(randomUUID())
  const authorityId = db.prepare("SELECT value FROM dispatch_meta WHERE key='authority'").get().value
  const device = db.prepare('SELECT * FROM dispatch_devices WHERE id=?')
  const memoryIdentity = db.prepare(`SELECT d.token, g.value AS generation FROM dispatch_devices d
    JOIN dispatch_generations g ON g.id=d.id WHERE d.id=? AND d.revoked=0`)
  const generation = db.prepare('SELECT value FROM dispatch_generations WHERE id=?')
  const identity = db.prepare('SELECT alias,revision FROM dispatch_identity WHERE id=?')
  const tombstone = db.prepare('SELECT revoked_at FROM dispatch_tombstones WHERE id=? AND generation=?')
  const task = db.prepare('SELECT * FROM dispatch_tasks WHERE id=?')
  const request = db.prepare('SELECT * FROM dispatch_tasks WHERE request_key=?')
  const inShift = db.prepare('SELECT 1 FROM dispatch_presence WHERE task_id=? AND workspace_id=? AND run_id=?')
  const shiftCount = db.prepare('SELECT COUNT(*) AS n FROM dispatch_presence WHERE workspace_id=? AND run_id=?')
  const taskReview = db.prepare('SELECT * FROM dispatch_reviews WHERE task_id=?')
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_deferred_reviews (
    task_id TEXT PRIMARY KEY, published INTEGER NOT NULL DEFAULT 0
  ) STRICT`)
  const staged = db.prepare('SELECT published FROM dispatch_deferred_reviews WHERE task_id=?')
  const hidden = id => staged.get(id)?.published === 0
  const mutate = (fn) => {
    db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); db.exec('COMMIT'); return result }
    catch (error) { db.exec('ROLLBACK'); throw error }
  }
  const project = (r) => r ? {
    taskId: r.id, targetNodeId: r.target, originNodeId: 'self', sessionId: '', status: r.state,
    prompt: r.title, kind: r.kind, result: r.result, claimedBy: r.device ?? '',
    createdAt: r.created, updatedAt: r.changed,
    files: r.file_hash ? [{ relPath: 'result.txt', path: 'result.txt', size: r.file?.length ?? 0, sha256: r.file_hash, direction: 'out', status: 'present', downloadable: true }] : [],
  } : null
  const shiftTask = r => {
    const review = taskReview.get(r.id)
    const view = project(r)
    if (!review) return view
    // The decision is about these exact inputs, not only the model's title.
    return { ...view, review: { reason: review.reason, platform: review.platform,
      ...parse(r.input), decision: review.decision, decidedAt: review.decided_at } }
  }
  function sweep() {
    const now = clock()
    // A repeatable echo may be retried; a recipe may have changed the target before a disconnect.
    db.prepare(`UPDATE dispatch_tasks SET state=CASE WHEN kind='echo' AND attempts<3 AND expires>? THEN 'queued' ELSE 'outcome-unknown' END,
      lease_until=NULL, lease_key=NULL, device=NULL, changed=? WHERE state='running' AND lease_until<=?`).run(now, now, now)
    db.prepare(`UPDATE dispatch_tasks SET state='failed', result='EXPIRED', changed=?
      WHERE state IN ('queued','awaiting-review') AND expires<=?`).run(now, now)
  }
  function authenticate(id, token) {
    const r = device.get(id)
    if (!r || r.revoked || typeof token !== 'string' || token.length < 32 || token.length > 128 || !valid(r.token, hash(token))) {
      fail(401, 'DEVICE_AUTH_REQUIRED')
    }
    return r
  }
  function presentDevice(r) {
    return { id: r.id, label: r.label, platform: r.platform, online: !r.revoked && r.heartbeat > 0 && r.heartbeat > clock() - ONLINE,
      revoked: Boolean(r.revoked), lastSeenAt: r.heartbeat || null, capabilities: parse(r.capabilities) }
  }
  function checkTarget(target, kind, input, readyPlatform, readyGeneration) {
    const r = device.get(target)
    if (!r || r.revoked) fail(404, 'DEVICE_NOT_AVAILABLE')
    if (readyGeneration !== undefined && generation.get(target)?.value !== readyGeneration) fail(409, 'TARGET_REPLACED')
    if (readyPlatform !== undefined) {
      const current = presentDevice(r)
      const capability = kind === 'echo' ? 'echo' : `recipe:${input.recipe}`
      if (!current.online || current.platform !== readyPlatform || !current.capabilities.includes(capability))
        fail(409, 'TARGET_NOT_READY')
    }
  }
  function identityOf(r) {
    const proof = r.generation ?? generation.get(r.id)?.value
    const meta = identity.get(r.id)
    return {
      alias: meta?.alias ?? null, revision: meta?.revision ?? 0, generation: proof,
      revokedAt: tombstone.get(r.id, proof)?.revoked_at ?? null,
    }
  }
  function revokeDevice(r) {
    if (r.revoked) return
    settings.invalidate(r.id)
    const now = clock()
    db.prepare('INSERT INTO dispatch_tombstones(id,generation,revoked_at) VALUES(?,?,?)')
      .run(r.id, generation.get(r.id).value, now)
    db.prepare(`INSERT INTO dispatch_identity(id,revision) VALUES(?,1)
      ON CONFLICT(id) DO UPDATE SET revision=revision+1`).run(r.id)
    db.prepare('UPDATE dispatch_devices SET revoked=1 WHERE id=?').run(r.id)
    db.prepare(`UPDATE dispatch_tasks SET state='outcome-unknown', lease_key=NULL, lease_until=NULL, changed=? WHERE device=? AND state='running'`).run(now, r.id)
    db.prepare(`UPDATE dispatch_tasks SET state='cancelled', result='DEVICE_REVOKED', changed=?
      WHERE target=? AND state IN ('queued','awaiting-review')`).run(now, r.id)
  }
  const settings = deviceSettingsAuthority(db, { clock, mutate, authenticate, device, generation })
  return {
    authorityId,
    settings,
    close: () => db.close(),
    verifyDevice(id, token) {
      try { return authenticate(id, token).id === id }
      catch (error) { if (error.status === 401) return false; throw error }
    },
    verifyDeviceGeneration(id, token) {
      if (typeof token !== 'string' || token.length < 32 || token.length > 128) return null
      const row = memoryIdentity.get(id)
      return row && valid(row.token, hash(token)) ? row.generation : null
    },
    enroll({ id, label }) {
      if (typeof id !== 'string' || !keyPattern.test(id)) fail(400, 'BAD_DEVICE_ID')
      label = text(label || id, 80).trim()
      if (!label) fail(400, 'BAD_INPUT')
      const token = randomBytes(32).toString('base64url')
      mutate(() => {
        settings.invalidate(id)
        // Rotation never lets a replacement process complete an old in-flight attempt.
        db.prepare(`UPDATE dispatch_tasks SET state='outcome-unknown', lease_key=NULL, lease_until=NULL, changed=? WHERE device=? AND state='running'`).run(clock(), id)
        // A replacement has a new identity proof. It must not inherit queued work.
        db.prepare(`UPDATE dispatch_tasks SET state='cancelled', result='DEVICE_REPLACED', changed=?
          WHERE target=? AND state IN ('queued','awaiting-review')`).run(clock(), id)
        db.prepare(`INSERT INTO dispatch_devices(id,label,token) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
          label=excluded.label, token=excluded.token, revoked=0, platform='', heartbeat=0, capabilities='[]'`).run(id, label, hash(token))
        db.prepare('INSERT OR REPLACE INTO dispatch_generations VALUES(?,?)').run(id, randomBytes(16).toString('hex'))
      })
      return { id, token }
    },
    issuePhonePairing(label) {
      if (!validDeviceAlias(label)) fail(400, 'BAD_PHONE_LABEL')
      return mutate(() => {
        const now = clock()
        db.prepare('DELETE FROM dispatch_phone_invites WHERE expires<=?').run(now)
        if (db.prepare('SELECT count(*) AS n FROM dispatch_phone_invites').get().n >= 12) fail(429, 'PHONE_PAIRING_LIMIT')
        const code = [...randomBytes(16)].map(x => phoneAlphabet[x & 31]).join('')
        const expiresAt = now + phoneInviteTtl
        db.prepare('INSERT INTO dispatch_phone_invites VALUES(?,?,?)').run(hash(code), label, expiresAt)
        return { code, expiresAt }
      })
    },
    redeemPhonePairing(code) {
      if (typeof code !== 'string' || !phonePairingPattern.test(code)) fail(400, 'BAD_PHONE_PAIRING_CODE')
      return mutate(() => {
        const proof = hash(code)
        const invite = db.prepare('SELECT label FROM dispatch_phone_invites WHERE code_hash=? AND expires>?').get(proof, clock())
        if (!invite) fail(410, 'PHONE_PAIRING_EXPIRED')
        if (db.prepare(`SELECT count(*) AS n FROM dispatch_phone_agents p JOIN dispatch_devices d
          ON d.id=p.id WHERE d.revoked=0`).get().n >= 12) fail(409, 'PHONE_DEVICE_LIMIT')
        const id = 'android-' + randomBytes(12).toString('hex')
        const token = randomBytes(32).toString('base64url')
        db.prepare('INSERT INTO dispatch_devices(id,label,token,platform) VALUES(?,?,?,?)').run(id, invite.label, hash(token), 'android')
        db.prepare('INSERT INTO dispatch_generations VALUES(?,?)').run(id, randomBytes(16).toString('hex'))
        db.prepare('INSERT INTO dispatch_phone_agents VALUES(?)').run(id)
        db.prepare('DELETE FROM dispatch_phone_invites WHERE code_hash=?').run(proof)
        return { authorityId, id, token }
      })
    },
    disconnectPhone({ id, token }) {
      return mutate(() => {
        const row = authenticate(id, token)
        if (!enrolledPhone.get(id)) fail(403, 'PHONE_PAIRING_REQUIRED')
        revokeDevice(row)
      })
    },
    revoke(id) {
      return mutate(() => {
        const row = device.get(id)
        if (!row) fail(404, 'DEVICE_NOT_FOUND')
        revokeDevice(row)
        return presentDevice(device.get(id))
      })
    },
    changeDevice({ action, target, platform, generation: proof, revision, idempotencyKey, alias }) {
      if (!['device.alias', 'device.revoke'].includes(action) || typeof target !== 'string' || !keyPattern.test(target) ||
          !devicePlatforms.has(platform) || typeof proof !== 'string' || !generationPattern.test(proof) ||
          !Number.isSafeInteger(revision) || revision < 0 || typeof idempotencyKey !== 'string' || !requestKeyPattern.test(idempotencyKey) ||
          (action === 'device.alias' ? alias !== null && !validDeviceAlias(alias) : alias !== undefined)) fail(400, 'BAD_DEVICE_REQUEST')
      const digest = hash(JSON.stringify([action, target, platform, proof, revision, alias]))
      return mutate(() => {
        const earlier = db.prepare('SELECT digest,result FROM dispatch_identity_receipts WHERE request_key=?').get(idempotencyKey)
        if (earlier) {
          if (earlier.digest !== digest) fail(409, 'IDEMPOTENCY_CONFLICT')
          return { receipt: parse(earlier.result), replayed: true }
        }
        const row = device.get(target)
        if (!row) fail(404, 'DEVICE_NOT_FOUND')
        const current = identityOf(row)
        if (current.generation !== proof) fail(409, 'TARGET_REPLACED')
        if (row.platform !== platform) fail(409, 'TARGET_NOT_READY')
        // Repeating DELETE for the same generation can read its existing
        // tombstone; it cannot write an alias or accept a replacement proof.
        if (!(row.revoked && action === 'device.revoke')) {
          if (current.revision !== revision) {
            throw Object.assign(new Error('DEVICE_REVISION_CONFLICT'), { status: 409, code: 'DEVICE_REVISION_CONFLICT', currentRev: current.revision })
          }
          if (action === 'device.alias') {
            if (row.revoked) fail(409, 'DEVICE_REVOKED')
            db.prepare(`INSERT INTO dispatch_identity(id,alias,revision) VALUES(?,?,1)
              ON CONFLICT(id) DO UPDATE SET alias=excluded.alias,revision=revision+1`).run(target, alias)
          } else revokeDevice(row)
        }
        const updated = device.get(target)
        const { revision: nextRevision, alias: nextAlias, revokedAt } = identityOf(updated)
        const receipt = { action, revision: nextRevision, alias: nextAlias, revoked: Boolean(updated.revoked), revokedAt }
        db.prepare('INSERT INTO dispatch_identity_receipts VALUES(?,?,?)').run(idempotencyKey, digest, JSON.stringify(receipt))
        return { receipt, replayed: false }
      })
    },
    devices() {
      return db.prepare(`SELECT d.*,i.alias FROM dispatch_devices d LEFT JOIN dispatch_identity i ON i.id=d.id ORDER BY d.id`)
        .all().map(row => ({ ...presentDevice(row), label: row.alias ?? row.label }))
    },
    observedDevices() {
      return db.prepare(`SELECT d.*, g.value AS generation, i.alias, i.revision, t.revoked_at
        FROM dispatch_devices d JOIN dispatch_generations g ON d.id=g.id
        LEFT JOIN dispatch_identity i ON d.id=i.id
        LEFT JOIN dispatch_tombstones t ON d.id=t.id AND g.value=t.generation ORDER BY d.id`)
        .all().map(row => ({ ...presentDevice(row), generation: row.generation, ...(enrolledPhone.get(row.id) ? { phoneEnrolled: true } : {}),
          alias: row.alias, revision: row.revision ?? 0, revokedAt: row.revoked_at }))
    },
    submit({ idempotencyKey, kind, target, title, input } = {}, { readyPlatform, readyGeneration, shift, reviewReason, deferReview = false } = {}) {
      if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(idempotencyKey)) fail(400, 'IDEMPOTENCY_KEY_REQUIRED')
      if (!kinds.has(kind) || typeof target !== 'string' || !keyPattern.test(target)) fail(400, 'BAD_DISPATCH')
      title = text(title, 200).trim()
      if (!title) fail(400, 'BAD_INPUT')
      if (kind === 'echo') input = { message: text(input?.message, 4000) }
      else {
        if (typeof input?.recipe !== 'string' || !keyPattern.test(input.recipe)) fail(400, 'BAD_RECIPE')
        input = { recipe: input.recipe }
      }
      const data = JSON.stringify(input)
      if (reviewReason !== undefined) {
        reviewReason = text(reviewReason, 1000).trim()
        if (!reviewReason || !shift || !devicePlatforms.has(readyPlatform) ||
            typeof readyGeneration !== 'string' || !generationPattern.test(readyGeneration))
          fail(400, 'BAD_TASK_REVIEW')
      }
      if (deferReview && !reviewReason) fail(400, 'BAD_TASK_REVIEW')
      const digest = hash(JSON.stringify([kind, target, title, input, ...(readyGeneration ? [readyPlatform, readyGeneration] : []),
        ...(shift ? ['presence', shift.workspaceId, shift.runId] : []), ...(reviewReason ? ['review', reviewReason] : []),
        ...(deferReview ? ['deferred'] : [])]))
      return mutate(() => {
        sweep()
        const earlier = request.get(idempotencyKey)
        if (earlier) {
          if (earlier.request_hash !== digest) fail(409, 'IDEMPOTENCY_CONFLICT')
          return { created: false, task: shift ? shiftTask(earlier) : project(earlier) }
        }
        if (shift && shiftCount.get(shift.workspaceId, shift.runId).n >= 50) fail(409, 'SHIFT_TASK_LIMIT')
        checkTarget(target, kind, input, readyPlatform, readyGeneration)
        const id = `dispatch-${randomUUID()}`
        const now = clock()
        db.prepare(`INSERT INTO dispatch_tasks(id,request_key,request_hash,kind,target,title,input,state,created,changed,expires)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, idempotencyKey, digest, kind, target, title, data,
            reviewReason ? 'awaiting-review' : 'queued', now, now, now + WAIT)
        if (shift) db.prepare('INSERT INTO dispatch_presence VALUES(?,?,?)').run(id, shift.workspaceId, shift.runId)
        if (reviewReason) {
          db.prepare('INSERT INTO dispatch_reviews (task_id,platform,generation,reason) VALUES(?,?,?,?)')
            .run(id, readyPlatform, readyGeneration, reviewReason)
          if (deferReview) db.prepare('INSERT INTO dispatch_deferred_reviews(task_id) VALUES(?)').run(id)
          else db.prepare("INSERT INTO dispatch_alerts(workspace_id,run_id,task_id,kind) VALUES(?,?,?,'review')")
              .run(shift.workspaceId, shift.runId, id)
        }
        return { created: true, task: shift ? shiftTask(task.get(id)) : project(task.get(id)) }
      })
    },
    list() {
      return mutate(() => {
        sweep()
        return db.prepare('SELECT * FROM dispatch_tasks ORDER BY changed DESC, id LIMIT 100').all().map(project)
      })
    },
    shiftTasks({ workspaceId, runId }) {
      return mutate(() => {
        sweep()
        return db.prepare(`SELECT t.* FROM dispatch_presence p JOIN dispatch_tasks t ON t.id=p.task_id
          WHERE p.workspace_id=? AND p.run_id=?
          AND NOT EXISTS(SELECT 1 FROM dispatch_deferred_reviews v WHERE v.task_id=t.id AND v.published=0)
          ORDER BY t.created DESC,t.id`).all(workspaceId, runId).map(shiftTask)
      })
    },
    shiftTask(id, { workspaceId, runId }) {
      return mutate(() => {
        sweep()
        const row = inShift.get(id, workspaceId, runId) && !hidden(id) && task.get(id)
        return row ? shiftTask(row) : null
      })
    },
    publishShiftTask(id, { workspaceId, runId }) {
      return mutate(() => {
        sweep()
        const row = inShift.get(id, workspaceId, runId) && task.get(id)
        const deferred = row && staged.get(id)
        if (!deferred) fail(404, 'TASK_NOT_FOUND')
        if (deferred.published) return shiftTask(row)
        if (row.state !== 'awaiting-review') fail(409, 'REVIEW_NO_LONGER_PENDING')
        db.prepare('UPDATE dispatch_deferred_reviews SET published=1 WHERE task_id=?').run(id)
        db.prepare("INSERT INTO dispatch_alerts(workspace_id,run_id,task_id,kind) VALUES(?,?,?,'review')")
          .run(workspaceId, runId, id)
        return shiftTask(row)
      })
    },
    shiftAlerts(workspaceId, after, limit) {
      const now = clock()
      // A previously posted review must also be withdrawn if its timer runs
      // out while nobody has the task page open and no executor is polling.
      db.prepare(`UPDATE dispatch_tasks SET state='failed',result='EXPIRED',changed=?
        WHERE state='awaiting-review' AND expires<=? AND id IN
          (SELECT task_id FROM dispatch_alerts WHERE workspace_id=? AND kind='review')`).run(now, now, workspaceId)
      // Evaluate the review state and advance over expired, rejected, or
      // replaced requests instead of stopping at a page of invisible events.
      const rows = db.prepare(`SELECT a.seq,a.kind,a.run_id AS runId,a.task_id AS id,
        (a.kind!='review' OR (t.state='awaiting-review' AND t.expires>?)) AS deliver
        FROM dispatch_alerts a JOIN dispatch_tasks t ON t.id=a.task_id
        WHERE a.workspace_id=? AND a.seq>? ORDER BY a.seq LIMIT ?`).all(now, workspaceId, after, limit + 1)
      const page = rows.slice(0, limit)
      return { cursor: page.at(-1)?.seq ?? after, more: rows.length > limit,
        items: page.filter(row => row.deliver).map(({ deliver, ...item }) => item) }
    },
    reviewShiftTask(id, { workspaceId, runId }, decision) {
      if (!['approve', 'reject'].includes(decision)) fail(400, 'BAD_TASK_REVIEW')
      return mutate(() => {
        sweep()
        if (!inShift.get(id, workspaceId, runId) || hidden(id)) fail(404, 'TASK_NOT_FOUND')
        const r = task.get(id), review = taskReview.get(id)
        if (!r || !review) fail(404, 'TASK_NOT_FOUND')
        if (review.decision === decision) return shiftTask(r)
        if (r.state !== 'awaiting-review' || review.decision) fail(409, 'REVIEW_NO_LONGER_PENDING')
        if (decision === 'approve')
          checkTarget(r.target, r.kind, parse(r.input), review.platform, review.generation)
        const now = clock()
        db.prepare('UPDATE dispatch_reviews SET decision=?,decided_at=? WHERE task_id=?').run(decision, now, id)
        db.prepare('UPDATE dispatch_tasks SET state=?,changed=? WHERE id=?')
          .run(decision === 'approve' ? 'queued' : 'cancelled', now, id)
        return shiftTask(task.get(id))
      })
    },
    read(id) { return mutate(() => { sweep(); return project(task.get(id)) }) },
    observe() {
      return db.prepare('SELECT * FROM dispatch_tasks ORDER BY changed DESC, id LIMIT 100').all().map(project)
    },
    maintain() { return mutate(sweep) },
    cancel(id, { requestKey, target, shift } = {}) {
      return mutate(() => {
        sweep()
        if (requestKey !== undefined) {
          if (typeof requestKey !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(requestKey)) fail(400, 'IDEMPOTENCY_KEY_REQUIRED')
          if (typeof target !== 'string' || !keyPattern.test(target)) fail(400, 'BAD_DEVICE_ID')
          const previous = db.prepare('SELECT task_id,target FROM dispatch_cancellations WHERE request_key=?').get(requestKey)
          if (previous && (previous.task_id !== id || previous.target !== target)) fail(409, 'IDEMPOTENCY_CONFLICT')
        }
        const r = task.get(id)
        if (!r || (target !== undefined && r.target !== target) ||
            (shift && !inShift.get(id, shift.workspaceId, shift.runId))) fail(404, 'TASK_NOT_FOUND')
        if (r.state !== 'cancelled') {
          if (r.state !== 'queued') fail(409, 'TASK_ALREADY_STARTED')
          db.prepare(`UPDATE dispatch_tasks SET state='cancelled', changed=? WHERE id=?`).run(clock(), id)
        }
        if (requestKey !== undefined) db.prepare('INSERT OR IGNORE INTO dispatch_cancellations VALUES(?,?,?)').run(requestKey, id, target)
        return project(task.get(id))
      })
    },
    artifact(id, shift) {
      const r = task.get(id)
      if (!r?.file_hash || (shift && !inShift.get(id, shift.workspaceId, shift.runId))) fail(404, 'ARTIFACT_NOT_FOUND')
      return { name: 'result.txt', bytes: Buffer.from(r.file), sha256: r.file_hash }
    },
    claim({ id, token, platform, recipes = [] }) {
      return mutate(() => {
        authenticate(id, token)
        sweep()
        const now = clock()
        const phone = Boolean(enrolledPhone.get(id))
        if (phone && platform !== 'android') fail(403, 'PHONE_PLATFORM_REQUIRED')
        const allowed = [...new Set(Array.isArray(recipes) ? recipes.filter((r) => typeof r === 'string' &&
          keyPattern.test(r) && (!phone || phoneRecipes.has(r))).slice(0, 50) : [])]
        const os = typeof platform === 'string' && /^(darwin|win32|linux|android)$/.test(platform) ? platform : ''
        db.prepare('UPDATE dispatch_devices SET platform=?, heartbeat=?, capabilities=? WHERE id=?').run(os, now, JSON.stringify(['echo', ...allowed.map((r) => `recipe:${r}`)]), id)
        if (db.prepare("SELECT id FROM dispatch_tasks WHERE state='running' AND device=? LIMIT 1").get(id)) return null
        const r = db.prepare(`SELECT t.* FROM dispatch_tasks t LEFT JOIN dispatch_reviews v ON v.task_id=t.id
          WHERE t.state='queued' AND t.target=? AND (v.task_id IS NULL OR (v.decision='approve' AND v.platform=?))
          AND (t.kind='echo' OR (t.kind='recipe' AND json_extract(t.input,'$.recipe') IN (SELECT value FROM json_each(?))))
          ORDER BY t.created, t.id LIMIT 1`).get(id, os, JSON.stringify(allowed))
        if (!r) return null
        const lease = randomBytes(32).toString('base64url')
        db.prepare(`UPDATE dispatch_tasks SET state='running', device=?, lease_key=?, lease_until=?, attempts=attempts+1, changed=? WHERE id=?`)
          .run(id, hash(lease), now + LEASE, now, r.id)
        return { taskId: r.id, kind: r.kind, input: parse(r.input), lease, leaseMs: LEASE }
      })
    },
    renew({ id, token, taskId, lease }) {
      return mutate(() => {
        authenticate(id, token)
        const r = task.get(taskId)
        const now = clock()
        if (!r || r.state !== 'running' || r.device !== id || r.lease_until <= now || typeof lease !== 'string' || !valid(r.lease_key, hash(lease))) {
          fail(409, 'STALE_ATTEMPT')
        }
        db.prepare('UPDATE dispatch_tasks SET lease_until=? WHERE id=?').run(now + LEASE, taskId)
        db.prepare('UPDATE dispatch_devices SET heartbeat=? WHERE id=?').run(now, id)
        return { leaseMs: LEASE }
      })
    },
    finish({ id, token, taskId, lease, ok, result, artifact }) {
      return mutate(() => {
        authenticate(id, token)
        const r = task.get(taskId)
        const now = clock()
        if (!r || r.device !== id || !r.lease_key || typeof lease !== 'string' || !valid(r.lease_key, hash(lease))) fail(409, 'STALE_ATTEMPT')
        const status = ok === true ? 'done' : 'failed'
        result = text(result, 8000)
        const bytes = typeof artifact === 'string' && artifact.length <= Math.ceil(MAX_ARTIFACT / 3) * 4 ? Buffer.from(artifact, 'base64') : null
        if (artifact !== undefined && (!bytes || bytes.length > MAX_ARTIFACT || bytes.toString('base64') !== artifact)) fail(400, 'BAD_ARTIFACT')
        const digest = bytes ? hash(bytes) : null
        if (r.state === status && r.result === result && r.file_hash === digest) return project(r)
        if (r.state !== 'running' || r.lease_until <= now) fail(409, 'STALE_ATTEMPT')
        db.prepare('UPDATE dispatch_tasks SET state=?, result=?, file=?, file_hash=?, changed=?, lease_until=NULL WHERE id=?')
          .run(status, result, bytes, digest, now, taskId)
        db.prepare('UPDATE dispatch_devices SET heartbeat=? WHERE id=?').run(now, id)
        return project(task.get(taskId))
      })
    },
  }
}
