import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { deviceActions, phonePairingAction, settingsAction, taskActions } from '../dispatch/owner-bridge.mjs'
import { openAppAuth } from './app-auth.mjs'
import { pairingAction } from './pairing.mjs'

const DAY = 86_400_000
const SESSION = 90 * DAY, GRANT = 15 * 60_000, FLOW = 120_000, BOOTSTRAP = 10 * 60_000
const sidName = '__Host-we', flowName = '__Host-we-flow'
const token = () => randomBytes(32).toString('base64url')
const digest = value => createHash('sha256').update(value).digest('hex')
const cookie = (name, value, milliseconds) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.max(0, Math.floor(milliseconds / 1000))}`
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const denied = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
const fixed = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)))

export function consoleOrigin(value) {
  const url = new URL(value)
  // Pin the RP to this exact HTTPS host rather than a wildcard or parent domain.
  if (url.protocol !== 'https:' || value !== url.origin || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(url.hostname) || !url.hostname.includes('.') || isIP(url.hostname)) {
    throw new Error('passkeys.origin must be the exact HTTPS origin of the owner console')
  }
  return url
}

function readCookie(req, name) {
  const values = String(req.headers.cookie || '').split(';').map(item => item.trim()).filter(item => item.startsWith(`${name}=`))
  const value = values.length === 1 ? values[0].slice(name.length + 1) : ''
  return tokenPattern.test(value) ? value : ''
}

function scopeOf(body, taskScopes = false, pairingScope, phonePairing = false) {
  const { action, target } = body || {}
  if (action === 'credential.add' && target === '') return { action, target }
  if (['credential.remove', 'session.revoke'].includes(action) && typeof target === 'string' && idPattern.test(target)) return { action, target }
  if (taskScopes && (taskActions.has(action) || deviceActions.has(action) || action === settingsAction) && typeof target === 'string' && /^[a-f0-9]{64}$/.test(target)) return { action, target }
  if (action === pairingAction && pairingScope?.action === action && target === pairingScope.target) return { action, target }
  if (phonePairing && action === phonePairingAction && typeof target === 'string' && /^[a-f0-9]{64}$/.test(target)) return { action, target }
  denied(400, 'BAD_SCOPE')
}

export function openPasskeys({ origin, file, clock = Date.now, androidClients }) {
  const rp = consoleOrigin(origin)
  if (file !== ':memory:') {
    if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('passkeys.file must be an absolute private database path')
    const fd = openSync(file, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error('passkeys database must be private and owned by the service user')
    } finally { closeSync(fd) }
  }
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS auth_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS auth_credentials(id TEXT PRIMARY KEY, public_id TEXT UNIQUE, key BLOB NOT NULL,
      counter INTEGER NOT NULL, created INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS auth_sessions(id TEXT PRIMARY KEY, hash TEXT UNIQUE, credential TEXT NOT NULL,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, action TEXT, target TEXT, confirmed_until INTEGER, confirmed_by TEXT);
    CREATE TABLE IF NOT EXISTS auth_flows(id TEXT PRIMARY KEY, hash TEXT NOT NULL, expires INTEGER NOT NULL,
      challenge TEXT NOT NULL, mode TEXT NOT NULL, sid TEXT, action TEXT, target TEXT, bootstrap TEXT);
    CREATE TABLE IF NOT EXISTS auth_audit(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, actor TEXT, target TEXT);`)
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); db.exec('COMMIT'); return result }
    catch (error) { db.exec('ROLLBACK'); throw error }
  }
  const setMeta = (key, value, expires = 0) => db.prepare('INSERT OR REPLACE INTO auth_meta VALUES(?,?,?)').run(key, value, expires)
  const meta = key => db.prepare('SELECT value,expires FROM auth_meta WHERE key=?').get(key)
  try {
    transaction(() => {
      if (!meta('origin')) setMeta('origin', rp.origin)
      if (meta('origin').value !== rp.origin) throw new Error('passkeys database belongs to a different HTTPS origin')
      if (!meta('user')) setMeta('user', token())
    })
  } catch (error) { db.close(); throw error }
  const user = meta('user').value
  const count = () => db.prepare('SELECT count(*) AS n FROM auth_credentials WHERE revoked=0').get().n
  const credential = id => db.prepare('SELECT * FROM auth_credentials WHERE id=? AND revoked=0').get(id)
  const active = hash => db.prepare('SELECT * FROM auth_sessions WHERE hash=? AND expires>?').get(hash, clock())
  const audit = (event, actor = null, target = null) => db.prepare('INSERT INTO auth_audit(at,event,actor,target) VALUES(?,?,?,?)').run(clock(), event, actor, target)
  const csrfOf = value => createHmac('sha256', value).update('world-eye-owner-csrf-v1').digest('base64url')
  const prune = () => {
    db.prepare('DELETE FROM auth_flows WHERE expires<=?').run(clock())
    db.prepare('DELETE FROM auth_sessions WHERE expires<=?').run(clock())
  }
  const current = req => {
    const raw = readCookie(req, sidName)
    const row = raw && active(digest(raw))
    return row ? { ...row, csrf: csrfOf(raw) } : null
  }
  const need = (req, session = current(req)) => {
    if (!session) denied(401, 'OWNER_LOGIN_REQUIRED')
    if (!fixed(req.headers['x-we-csrf'], session.csrf)) denied(403, 'BAD_CSRF')
    return session
  }
  function grant(row, { action, target }) {
    if (!row || row.action !== action || row.target !== target || row.confirmed_until <= clock()) denied(409, 'PASSKEY_RECHECK_REQUIRED')
  }
  const clearGrant = row => db.prepare('UPDATE auth_sessions SET action=NULL,target=NULL,confirmed_until=NULL,confirmed_by=NULL WHERE id=?').run(row.id)
  let appAuth
  try { appAuth = openAppAuth({ db, rp, androidClients, clock, transaction, need, audit }) }
  catch (error) { db.close(); throw error }
  const bootstrapNow = () => {
    const record = meta('bootstrap')
    return record?.expires > clock() && count() === 0 ? record.value : null
  }
  function issueBootstrap() {
    if (count()) throw new Error('first credential is already enrolled; use authenticated enrollment or offline recovery')
    const code = token()
    setMeta('bootstrap', digest(code), clock() + BOOTSTRAP)
    audit('bootstrap-issued')
    return code
  }
  function summary(session, bootstrap) {
    if (!session) return { mode: 'passkey', authenticated: false, bootstrap: Boolean(bootstrap && bootstrapNow()) }
    return {
      mode: 'passkey', authenticated: true, csrf: session.csrf, expiresAt: session.expires,
      credentials: db.prepare('SELECT public_id AS id,created AS createdAt FROM auth_credentials WHERE revoked=0 ORDER BY created,public_id').all(),
      sessions: [...db.prepare('SELECT id,created AS createdAt,expires AS expiresAt FROM auth_sessions WHERE expires>? ORDER BY created DESC').all(clock())
        .map(row => ({ ...row, kind: 'browser', current: row.id === session.id })), ...appAuth.sessions()]
        .sort((a, b) => b.createdAt - a.createdAt),
      audit: db.prepare('SELECT at,event,actor,target FROM auth_audit ORDER BY id DESC LIMIT 30').all(),
    }
  }

  async function options(req, body, bootstrap, taskScopes = false, pairingScope, phonePairing = false) {
    const mode = body?.mode
    if (!['bootstrap', 'add', 'login', 'step-up'].includes(mode)) denied(400, 'BAD_CEREMONY')
    const session = mode === 'add' || mode === 'step-up' ? need(req) : null
    const scope = mode === 'step-up' ? scopeOf(body, taskScopes, pairingScope, phonePairing) : mode === 'add' ? { action: 'credential.add', target: '' } : null
    if (mode === 'add') { grant(session, scope); if (count() >= 12) denied(409, 'PASSKEY_LIMIT') }
    let proof = null
    if (mode === 'bootstrap') {
      proof = bootstrap && bootstrapNow()
      if (!proof || typeof body.code !== 'string' || !tokenPattern.test(body.code) || !fixed(digest(body.code), proof)) denied(403, 'BOOTSTRAP_UNAVAILABLE')
    }
    const creation = mode === 'bootstrap' || mode === 'add'
    const publicKey = creation ? await generateRegistrationOptions({
      rpName: '世界之眼', rpID: rp.hostname, userName: 'owner', userID: Buffer.from(user, 'base64url'),
      userDisplayName: '世界之眼所有者', timeout: FLOW, attestationType: 'none', supportedAlgorithmIDs: [-7, -257],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: db.prepare('SELECT id FROM auth_credentials WHERE revoked=0').all(),
    }) : await generateAuthenticationOptions({ rpID: rp.hostname, timeout: FLOW, userVerification: 'required' })
    const id = randomUUID(), raw = token()
    transaction(() => {
      prune()
      // Replace only the browser's previous challenge; a different browser cannot invalidate it.
      const old = readCookie(req, flowName)
      if (old) db.prepare('DELETE FROM auth_flows WHERE hash=?').run(digest(old))
      // Anonymous login requests must not exhaust the owner-only ceremonies.
      if (db.prepare('SELECT count(*) AS n FROM auth_flows WHERE mode=?').get(mode).n >= (mode === 'login' ? 120 : 30)) denied(429, 'AUTH_BUSY')
      db.prepare('INSERT INTO auth_flows VALUES(?,?,?,?,?,?,?,?,?)').run(id, digest(raw), clock() + FLOW,
        publicKey.challenge, mode, session?.hash ?? null, scope?.action ?? null, scope?.target ?? null, proof)
    })
    return { data: { id, publicKey }, cookies: [cookie(flowName, raw, FLOW)] }
  }

  async function finish(req, body, bootstrap) {
    const raw = readCookie(req, flowName)
    if (!raw || typeof body?.id !== 'string' || !idPattern.test(body.id)) denied(400, 'STALE_CHALLENGE')
    const record = db.prepare('SELECT * FROM auth_flows WHERE id=? AND hash=? AND expires>?').get(body.id, digest(raw), clock())
    if (!record) denied(400, 'STALE_CHALLENGE')
    const { mode } = record
    const scope = { action: record.action, target: record.target }
    const session = record.sid ? need(req) : null
    if (record.sid && session.hash !== record.sid) denied(403, 'WRONG_SESSION')
    if (mode === 'bootstrap' && (!bootstrap || bootstrapNow() !== record.bootstrap)) denied(403, 'BOOTSTRAP_UNAVAILABLE')
    if (mode === 'add') grant(session, scope)
    if (!db.prepare('DELETE FROM auth_flows WHERE id=? AND hash=? AND expires>? RETURNING id').get(body.id, digest(raw), clock())) denied(400, 'STALE_CHALLENGE')

    const response = body.response
    const creation = mode === 'bootstrap' || mode === 'add'
    const expected = { response, expectedChallenge: record.challenge, expectedOrigin: rp.origin, expectedRPID: rp.hostname, requireUserVerification: true }
    let result, known
    try {
      // Reject framed client data even if an authenticator returns it.
      const client = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString())
      if (client.crossOrigin || client.topOrigin) throw new Error('cross origin')
      if (creation) {
        result = await verifyRegistrationResponse(expected)
      } else {
        known = typeof response?.id === 'string' && credential(response.id)
        if (!known || (response.response?.userHandle != null && response.response.userHandle !== user)) throw new Error('unknown credential')
        result = await verifyAuthenticationResponse({ ...expected,
          credential: { id: known.id, publicKey: known.key, counter: known.counter } })
      }
      if (!result.verified) throw new Error('verification failed')
    } catch (error) {
      audit(String(error?.message).startsWith('Response counter value ') ? 'counter-rejected' : 'verification-rejected', session?.id ?? null, known?.public_id ?? null)
      denied(401, 'PASSKEY_REJECTED')
    }
    const sessionRaw = mode === 'bootstrap' || !creation ? token() : null
    let expires
    let verified
    transaction(() => {
      if (record.expires <= clock()) denied(400, 'STALE_CHALLENGE')
      if (record.sid && !active(record.sid)) denied(401, 'OWNER_LOGIN_REQUIRED')
      if (creation) {
        if (mode === 'bootstrap' && bootstrapNow() !== record.bootstrap) denied(403, 'BOOTSTRAP_UNAVAILABLE')
        if (mode === 'add') { grant(active(record.sid), scope); if (count() >= 12) denied(409, 'PASSKEY_LIMIT') }
        const registered = result.registrationInfo.credential
        // An identifier already marked revoked cannot be reinstalled through a copied attestation.
        if (db.prepare('SELECT 1 FROM auth_credentials WHERE id=?').get(registered.id)) denied(409, 'PASSKEY_ALREADY_KNOWN')
        const publicId = randomUUID()
        db.prepare('INSERT INTO auth_credentials VALUES(?,?,?,?,?,0)').run(registered.id, publicId, registered.publicKey, registered.counter, clock())
        audit('credential-added', session?.id ?? null, publicId)
        if (mode === 'add') { clearGrant(session); return }
        db.prepare("DELETE FROM auth_meta WHERE key='bootstrap'").run()
        verified = registered.id
      } else {
        const { newCounter } = result.authenticationInfo
        if (!db.prepare('UPDATE auth_credentials SET counter=? WHERE id=? AND revoked=0 AND counter=?').run(newCounter, known.id, known.counter).changes) denied(409, 'PASSKEY_CHANGED')
        verified = known.id
      }
      if (mode === 'step-up') {
        expires = session.expires
        db.prepare('UPDATE auth_sessions SET hash=?,action=?,target=?,confirmed_until=?,confirmed_by=? WHERE id=?')
          .run(digest(sessionRaw), scope.action, scope.target, Math.min(clock() + GRANT, expires), verified, session.id)
        audit('step-up', session.id, scope.target || scope.action)
      } else {
        // Explicitly checking a passkey for login never authorizes a sensitive action by itself.
        const id = randomUUID()
        expires = clock() + SESSION
        db.prepare('INSERT INTO auth_sessions(id,hash,credential,created,expires) VALUES(?,?,?,?,?)').run(id, digest(sessionRaw), verified, clock(), expires)
        audit('login', id)
      }
    })
    const cookies = [cookie(flowName, '', 0)]
    if (sessionRaw) cookies.push(cookie(sidName, sessionRaw, expires - clock()))
    return { data: { ok: true }, cookies }
  }

  function change(req, body) {
    const session = need(req)
    const scope = scopeOf(body)
    transaction(() => {
      grant(active(session.hash), scope)
      if (scope.action === 'credential.remove') {
        if (count() <= 1) denied(409, 'LAST_PASSKEY')
        const key = db.prepare('UPDATE auth_credentials SET revoked=1 WHERE public_id=? AND revoked=0 RETURNING id').get(scope.target)
        if (!key) denied(404, 'PASSKEY_NOT_FOUND')
        db.prepare('DELETE FROM auth_sessions WHERE credential=?').run(key.id)
        db.prepare('UPDATE auth_sessions SET action=NULL,target=NULL,confirmed_until=NULL,confirmed_by=NULL WHERE confirmed_by=?').run(key.id)
        appAuth.revokeCredential(key.id)
      } else if (scope.action === 'session.revoke') {
        const removed = db.prepare('DELETE FROM auth_sessions WHERE id=? AND expires>?').run(scope.target, clock()).changes
        if (!removed && !appAuth.revokeSession(scope.target)) denied(404, 'SESSION_NOT_FOUND')
      } else denied(400, 'BAD_SCOPE')
      clearGrant(session)
      audit(scope.action, session.id, scope.target)
    })
    return { data: { ok: true }, cookies: active(session.hash) ? [] : [cookie(sidName, '', 0)] }
  }

  return {
    rp, appAuth, close: () => db.close(), current, summary, options, finish, change,
    requireCsrf: req => { need(req) },
    consumeOperation: (req, scope, device, pairingScope, phonePairing = false) => transaction(() => {
      const session = need(req)
      const operation = scopeOf(scope, true, pairingScope, phonePairing)
      if (!taskActions.has(operation.action) && !deviceActions.has(operation.action) &&
          operation.action !== settingsAction && operation.action !== pairingAction && operation.action !== phonePairingAction) denied(400, 'BAD_SCOPE')
      grant(session, operation)
      clearGrant(session)
      audit(operation.action, session.id, device)
      return session.id
    }),
    recordTaskResult: (actor, result) => audit(result ? 'task.receipt' : 'task.error', actor, result ?? null),
    recordDeviceResult: (actor, device, ok) => audit(ok ? 'device.receipt' : 'device.error', actor, device),
    recordSettingsResult: (actor, device, ok) => audit(ok ? 'settings.queued' : 'settings.error', actor, device),
    recordPairingResult: (actor, device, ok) => audit(ok ? 'pairing.issued' : 'pairing.error', actor, device),
    bootstrap: () => transaction(issueBootstrap),
    issueRecovery: () => transaction(() => {
      if (!count()) throw new Error('enroll a passkey before saving a recovery code')
      const code = token()
      setMeta('recovery', digest(code))
      audit('recovery-created')
      return code
    }),
    recover: value => transaction(() => {
      if (typeof value !== 'string' || !tokenPattern.test(value) || !fixed(digest(value), meta('recovery')?.value)) throw new Error('recovery code rejected')
      db.exec("DELETE FROM auth_meta WHERE key='recovery'; DELETE FROM auth_sessions; DELETE FROM auth_flows; UPDATE auth_credentials SET revoked=1")
      appAuth.recover()
      audit('offline-recovery')
      return issueBootstrap()
    }),
    logout: req => {
      const session = need(req)
      transaction(() => { db.prepare('DELETE FROM auth_sessions WHERE hash=?').run(session.hash); audit('logout', session.id) })
      return { data: { ok: true }, cookies: [cookie(sidName, '', 0), cookie(flowName, '', 0)] }
    },
  }
}
