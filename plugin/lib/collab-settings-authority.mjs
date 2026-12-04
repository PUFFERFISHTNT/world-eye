import { createHash, randomBytes } from 'node:crypto'
import { settingsPatch, settingsRev, settingsView } from './collab-settings-schema.mjs'

const operationKey = /^[A-Za-z0-9_-]{16,100}$/
const grantKey = /^[A-Za-z0-9_-]{43}$/
const hash = value => createHash('sha256').update(value).digest('hex')
const fail = (status, code, currentRev) => { throw Object.assign(new Error(code), { status, code, currentRev }) }
const freshMs = 15_000
const terminal = new Set(['applied', 'conflict', 'local_failure'])
const operation = row => row && ({
  opId: row.op_id, status: row.status, updatedAt: row.changed, changedKeys: Object.keys(JSON.parse(row.patch)),
  ...(row.new_rev ? { rev: row.new_rev } : {}),
})

// The task authority's authenticated identity and transaction are also used
// here. Settings are a separate, bounded protocol, never a task recipe.
export function deviceSettingsAuthority(db, { clock, mutate, authenticate, device, generation }) {
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_setting_views (
    id TEXT PRIMARY KEY, generation TEXT NOT NULL, observation TEXT NOT NULL, seen INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dispatch_setting_ops (
    op_id TEXT PRIMARY KEY, id TEXT NOT NULL, generation TEXT NOT NULL, digest TEXT NOT NULL, rev TEXT NOT NULL,
    patch TEXT NOT NULL, status TEXT NOT NULL, deadline INTEGER NOT NULL, changed INTEGER NOT NULL,
    grant_hash TEXT, new_rev TEXT
  );
  CREATE INDEX IF NOT EXISTS setting_ops_target ON dispatch_setting_ops(id,generation,status,changed);`)
  const rowFor = db.prepare('SELECT * FROM dispatch_setting_ops WHERE op_id=?')
  const viewFor = db.prepare('SELECT * FROM dispatch_setting_views WHERE id=? AND generation=?')
  const latestFor = db.prepare('SELECT * FROM dispatch_setting_ops WHERE id=? AND generation=? ORDER BY rowid DESC LIMIT 1')
  const activeFor = db.prepare("SELECT * FROM dispatch_setting_ops WHERE id=? AND generation=? AND status IN ('queued','offered','grant') LIMIT 1")
  function age() {
    const now = clock()
    db.prepare(`UPDATE dispatch_setting_ops SET status=CASE WHEN status='grant' THEN 'uncertain' ELSE 'expired' END, changed=?
      WHERE status IN ('queued','offered','grant') AND deadline<=?`).run(now, now)
  }
  function publish(id, proof, view) {
    db.prepare(`INSERT INTO dispatch_setting_views VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      generation=excluded.generation, observation=excluded.observation, seen=excluded.seen`).run(id, proof, JSON.stringify(view), clock())
  }
  function identity(id, token) {
    const row = authenticate(id, token)
    return { row, proof: generation.get(id).value }
  }
  function offerRow(id, proof, opId, grant) {
    if (typeof opId !== 'string' || !operationKey.test(opId) || typeof grant !== 'string' || !grantKey.test(grant)) fail(400, 'BAD_SETTINGS_REQUEST')
    const op = rowFor.get(opId)
    if (!op || op.id !== id || op.generation !== proof || op.grant_hash !== hash(grant)) fail(404, 'SETTINGS_OPERATION_NOT_FOUND')
    return op
  }
  return {
    invalidate(id) {
      db.prepare(`UPDATE dispatch_setting_ops SET status=CASE WHEN status='grant' THEN 'uncertain' ELSE 'revoked' END, changed=?
        WHERE id=? AND status IN ('queued','offered','grant')`).run(clock(), id)
      db.prepare('DELETE FROM dispatch_setting_views WHERE id=?').run(id)
    },
    inspect({ target, platform }) {
      return mutate(() => {
        age()
        const row = device.get(target)
        const proof = row && generation.get(target)?.value
        if (!proof || row.revoked || row.platform !== platform) return null
        const snapshot = viewFor.get(target, proof)
        const op = latestFor.get(target, proof)
        if (!snapshot && !op) return null
        return {
          generation: proof, observedAt: snapshot?.seen ?? null,
          fresh: Boolean(snapshot && snapshot.seen > clock() - freshMs),
          view: snapshot ? JSON.parse(snapshot.observation) : null, operation: operation(op) ?? null,
        }
      })
    },
    submit({ target, platform, generation: proof, rev, patch, opId }) {
      return mutate(() => {
        const safe = settingsPatch(patch)
        if (!safe || !settingsRev(rev) || typeof opId !== 'string' || !operationKey.test(opId)) fail(400, 'BAD_SETTINGS_REQUEST')
        age()
        const digest = hash(JSON.stringify([target, platform, proof, rev, safe]))
        const previous = rowFor.get(opId)
        if (previous) {
          if (previous.digest !== digest) fail(409, 'IDEMPOTENCY_CONFLICT')
          return { operation: operation(previous), replayed: true }
        }
        const row = device.get(target)
        if (!row || row.revoked || row.platform !== platform) fail(409, 'SETTINGS_DEVICE_UNAVAILABLE')
        if (generation.get(target).value !== proof) fail(409, 'TARGET_REPLACED')
        const snapshot = viewFor.get(target, proof)
        if (!snapshot || snapshot.seen <= clock() - freshMs) fail(409, 'SETTINGS_DEVICE_UNAVAILABLE')
        const current = JSON.parse(snapshot.observation)
        if (current.rev !== rev) fail(409, 'SETTINGS_REVISION_CONFLICT', current.rev)
        if (activeFor.get(target, proof)) fail(409, 'SETTINGS_BUSY')
        const now = clock()
        db.prepare("INSERT INTO dispatch_setting_ops (op_id,id,generation,digest,rev,patch,status,deadline,changed) VALUES(?,?,?,?,?,?,'queued',?,?)")
          .run(opId, target, proof, digest, rev, JSON.stringify(safe), now + 30_000, now)
        return { operation: operation(rowFor.get(opId)), replayed: false }
      })
    },
    poll({ id, token, view }) {
      return mutate(() => {
        const { proof } = identity(id, token)
        const seen = view === null ? null : settingsView(view)
        if (view !== null && !seen) fail(400, 'BAD_SETTINGS_VIEW')
        age()
        if (!seen) {
          db.prepare('DELETE FROM dispatch_setting_views WHERE id=?').run(id)
          return null
        }
        publish(id, proof, seen)
        const active = activeFor.get(id, proof)
        if (!active || active.status !== 'queued') return null
        const now = clock()
        if (active.rev !== seen.rev) {
          db.prepare("UPDATE dispatch_setting_ops SET status='conflict',new_rev=?,changed=? WHERE op_id=?").run(seen.rev, now, active.op_id)
          return null
        }
        const grant = randomBytes(32).toString('base64url')
        db.prepare("UPDATE dispatch_setting_ops SET status='offered',grant_hash=?,deadline=?,changed=? WHERE op_id=?")
          .run(hash(grant), now + 10_000, now, active.op_id)
        return { opId: active.op_id, rev: active.rev, patch: JSON.parse(active.patch), grant }
      })
    },
    start({ id, token, opId, grant }) {
      return mutate(() => {
        const { proof } = identity(id, token)
        age()
        const op = offerRow(id, proof, opId, grant)
        if (op.status !== 'offered') fail(409, 'SETTINGS_OFFER_EXPIRED')
        const now = clock()
        db.prepare("UPDATE dispatch_setting_ops SET status='grant',deadline=?,changed=? WHERE op_id=?")
          .run(now + 30_000, now, opId)
      })
    },
    finish({ id, token, opId, grant, outcome, view }) {
      return mutate(() => {
        const { proof } = identity(id, token)
        age()
        const op = offerRow(id, proof, opId, grant)
        const verified = view === null ? null : settingsView(view)
        const already = terminal.has(op.status)
        if (!terminal.has(outcome) || (outcome === 'local_failure' ? view !== null : !verified) ||
            (outcome === 'conflict' && verified.rev === op.rev) ||
            (outcome === 'applied' && !Object.entries(JSON.parse(op.patch)).every(([k, v]) => verified.overrides[k] === v))) {
          fail(400, 'BAD_SETTINGS_RECEIPT')
        }
        if (already) {
          if (op.status !== outcome || (op.new_rev ?? null) !== (verified?.rev ?? null)) fail(409, 'SETTINGS_RECEIPT_CONFLICT')
          return operation(op)
        }
        if (!['grant', 'uncertain'].includes(op.status)) fail(409, 'SETTINGS_OFFER_EXPIRED')
        if (verified && latestFor.get(id, proof)?.op_id === opId) publish(id, proof, verified)
        db.prepare('UPDATE dispatch_setting_ops SET status=?,new_rev=?,changed=? WHERE op_id=?').run(outcome, verified?.rev ?? null, clock(), opId)
        return operation(rowFor.get(opId))
      })
    },
  }
}
