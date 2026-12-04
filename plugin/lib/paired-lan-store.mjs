import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, openSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const pairingPrefix = 'we-host:1:'
export const pairingLifetimeMs = 5 * 60_000
export const pairingCookie = 'dsh-auth-we-link'
export const pairingRoute = '/world-eye/pair/v1/claim'
const tokenPattern = /^[a-f0-9]{64}$/
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const hash = value => createHash('sha256').update(value).digest('hex')
// Older plugin releases never see a usable session proof when reading a
// store that also contains memory-only invitations or peers.
const memoryProof = value => hash('we-memory-pair-v1:' + value)
const secret = () => randomBytes(32).toString('hex')

export function privateLanIPv4(ip) {
  if (typeof ip !== 'string' || !/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ip)) return false
  const bytes = ip.split('.').map(Number)
  const [a, b] = bytes
  return bytes.every(n => n <= 255) &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254))
}

export function pairedLanEndpoint(base, pin) {
  if (typeof base !== 'string' || typeof pin !== 'string' || !tokenPattern.test(pin)) return null
  try {
    const url = new URL(base)
    return url.protocol === 'https:' && privateLanIPv4(url.hostname) && base === url.origin ? url : null
  } catch { return null }
}

function pairError(status, code) {
  return Object.assign(new Error(code), { status, code })
}

// Both the local owner UI and the listener open this database. The write
// transaction makes invitation consumption atomic across those processes.
export function openPairedLan(root, { clock = Date.now } = {}) {
  const dir = join(root, 'state')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'paired-lan.sqlite')
  closeSync(openSync(path, 'a', 0o600))
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA busy_timeout=2500;
    CREATE TABLE IF NOT EXISTS identity (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pairing (proof TEXT PRIMARY KEY, expires INTEGER NOT NULL, peer TEXT);
    CREATE TABLE IF NOT EXISTS peers (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, proof TEXT UNIQUE NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_peers (
      id TEXT PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE
    );
  `)
  db.prepare('INSERT OR IGNORE INTO identity VALUES (1, ?)').run(randomUUID())
  const hostId = db.prepare('SELECT id FROM identity WHERE slot=1').get().id
  function write(operation) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const clearExpired = now => db.prepare('DELETE FROM pairing WHERE expires <= ?').run(now)
  const byProof = db.prepare('SELECT id FROM peers WHERE proof=?')
  return {
    hostId,
    issue({ base, pin, keyPin, name, relay, scope = 'dsh' }) {
      if (!pairedLanEndpoint(base, pin) || (keyPin !== undefined && (typeof keyPin !== 'string' || !tokenPattern.test(keyPin))) ||
          typeof name !== 'string' || name.length > 96 || !name.trim() || !['dsh', 'memory'].includes(scope)) {
        throw pairError(503, 'PAIRING_LISTENER_OFF')
      }
      return write(() => {
        const now = clock()
        clearExpired(now)
        // Starting a fresh invitation invalidates any unclaimed screen already
        // open. A claimed invitation only grants its original peer a retry.
        db.exec('DELETE FROM pairing WHERE peer IS NULL')
        const invitation = secret()
        const expires = now + pairingLifetimeMs
        const proof = scope === 'memory' ? memoryProof(invitation) : hash(invitation)
        db.prepare('INSERT INTO pairing (proof, expires) VALUES (?, ?)').run(proof, expires)
        return {
          code: pairingPrefix + Buffer.from(JSON.stringify({ base, pin, keyPin, name, hostId, invitation, relay, refreshExisting: true })).toString('base64url'),
          expires,
        }
      })
    },
    claim({ hostId: expected, invitation, credential, label, reusePeer = false } = {}) {
      if (expected !== hostId || typeof credential !== 'string' || !tokenPattern.test(credential) ||
          typeof invitation !== 'string' || !tokenPattern.test(invitation) || credential === invitation ||
          typeof label !== 'string' || !label.trim() || label.length > 64 || /[\x00-\x1f\x7f]/.test(label) || typeof reusePeer !== 'boolean') {
        throw pairError(400, 'INVALID_PAIRING')
      }
      return write(() => {
        const now = clock()
        const memoryInvitation = memoryProof(invitation)
        const byInvite = db.prepare('SELECT expires, peer FROM pairing WHERE proof=?')
        const memory = byInvite.get(memoryInvitation)
        const invitationProof = memory ? memoryInvitation : hash(invitation)
        const invite = memory ?? byInvite.get(invitationProof)
        if (!invite || invite.expires <= now) throw pairError(410, 'PAIRING_EXPIRED')
        const proof = memory ? memoryProof(credential) : hash(credential)
        const previous = byProof.get(proof)
        if (invite.peer) {
          if (previous?.id === invite.peer) return { hostId, peerId: invite.peer }
          throw pairError(410, 'PAIRING_EXPIRED')
        }
        if (reusePeer) {
          // A refresh has to prove the existing permission. Do not recreate a
          // revoked row just because this client has an unspent QR code.
          if (!previous) throw pairError(403, 'PAIRING_NOT_CURRENT')
          db.prepare('UPDATE pairing SET peer=? WHERE proof=?').run(previous.id, invitationProof)
          return { hostId, peerId: previous.id }
        }
        if (previous) throw pairError(409, 'PAIRING_CREDENTIAL_IN_USE')
        if (db.prepare('SELECT count(*) AS n FROM peers').get().n >= 32) throw pairError(409, 'PAIRING_LIMIT')
        const peerId = randomUUID()
        db.prepare('INSERT INTO peers VALUES (?, ?, ?, ?)').run(peerId, label.trim(), proof, now)
        if (memory) db.prepare('INSERT INTO memory_peers VALUES (?)').run(peerId)
        db.prepare('UPDATE pairing SET peer=? WHERE proof=?').run(peerId, invitationProof)
        return { hostId, peerId }
      })
    },
    authenticate(credential, { forMemory = false } = {}) {
      if (typeof credential !== 'string' || !tokenPattern.test(credential)) return null
      return (forMemory ? byProof.get(memoryProof(credential))?.id : null) ?? byProof.get(hash(credential))?.id ?? null
    },
    list() {
      return db.prepare(`SELECT p.id, p.label, p.created, CASE WHEN m.id IS NULL THEN 'dsh' ELSE 'memory' END scope
        FROM peers p LEFT JOIN memory_peers m ON p.id=m.id ORDER BY p.created, p.id`).all()
    },
    discardPending() {
      db.exec('DELETE FROM pairing WHERE peer IS NULL')
    },
    revoke(id) {
      return typeof id === 'string' && idPattern.test(id) && db.prepare('DELETE FROM peers WHERE id=?').run(id).changes === 1
    },
    close: () => db.close(),
  }
}
