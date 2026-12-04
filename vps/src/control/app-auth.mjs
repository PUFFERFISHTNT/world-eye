import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

const DAY = 86_400_000
const LOGIN_TTL = 5 * 60_000, CODE_TTL = 60_000, ACCESS_TTL = 10 * 60_000, SESSION_TTL = 90 * DAY
const scopes = ['devices.read']
const nonce = () => randomBytes(32).toString('base64url')
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
const sha = (value, format = 'hex') => createHash('sha256').update(value).digest(format)
const same = (a, b) => timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)))
const deny = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
const exact = (body, keys) => body && Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key))

export function publicAndroidClients(input = []) {
  if (!Array.isArray(input) || input.length > 4) throw new Error('invalid Android app client list')
  const paths = new Set()
  const clients = new Map()
  for (const row of input) {
    const { packageId, label, path, fingerprints } = row || {}
    if (typeof packageId !== 'string' || packageId.length > 160 || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,}$/.test(packageId) ||
        clients.has(packageId) || typeof label !== 'string' || !label.trim() || label.length > 48 || /[\p{Cc}\p{Cf}]/u.test(label) ||
        typeof path !== 'string' || !/^\/app\/return(?:-[a-z0-9]{1,16})?$/.test(path) || paths.has(path) ||
        !Array.isArray(fingerprints) || !fingerprints.length || fingerprints.length > 4 ||
        fingerprints.some(fp => typeof fp !== 'string' || !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(fp))) {
      throw new Error('invalid Android app client registration')
    }
    paths.add(path)
    clients.set(packageId, { packageId, label: label.trim(), path, fingerprints: [...new Set(fingerprints)] })
  }
  return { clients, paths, assetLinks: [...clients.values()].map(row => ({
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: row.packageId, sha256_cert_fingerprints: row.fingerprints },
  })) }
}

export function openAppAuth({ db, rp, androidClients, clock, transaction, need, audit }) {
  const { clients, paths, assetLinks } = publicAndroidClients(androidClients)
  db.exec(`CREATE TABLE IF NOT EXISTS auth_app_flows(
    request_hash TEXT PRIMARY KEY, client TEXT NOT NULL, challenge TEXT NOT NULL, state TEXT NOT NULL,
    expires INTEGER NOT NULL, code_hash TEXT UNIQUE, sid TEXT, credential TEXT);
    CREATE TABLE IF NOT EXISTS auth_app_sessions(
    id TEXT PRIMARY KEY, client TEXT NOT NULL, credential TEXT NOT NULL, created INTEGER NOT NULL,
    expires INTEGER NOT NULL, access_hash TEXT UNIQUE NOT NULL, access_until INTEGER NOT NULL, refresh_hash TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS auth_app_spent(hash TEXT PRIMARY KEY, sid TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS auth_app_spent_sid ON auth_app_spent(sid);`)
  const base = 'auth_app_sessions'
  const drop = id => {
    db.prepare('DELETE FROM auth_app_spent WHERE sid=?').run(id)
    return db.prepare(`DELETE FROM ${base} WHERE id=?`).run(id).changes > 0
  }
  const prune = () => {
    const now = clock()
    db.prepare('DELETE FROM auth_app_spent WHERE expires<=?').run(now)
    db.prepare(`DELETE FROM ${base} WHERE expires<=?`).run(now)
    db.prepare('DELETE FROM auth_app_flows WHERE expires<=?').run(now)
  }
  const find = request => {
    if (!token(request)) deny(400, 'BAD_APP_REQUEST')
    const row = db.prepare('SELECT * FROM auth_app_flows WHERE request_hash=? AND code_hash IS NULL AND expires>?').get(sha(request), clock())
    const client = clients.get(row?.client)
    if (!row || !client) deny(410, 'APP_REQUEST_EXPIRED')
    return { row, client }
  }
  const response = (row, accessToken, refreshToken) => ({
    sessionId: row.id, audience: rp.origin, clientId: row.client, scopes: [...scopes],
    accessToken, accessExpiresAt: row.access_until, refreshToken, expiresAt: row.expires,
  })

  return {
    enabled: clients.size > 0, paths, assetLinks,
    start(body) {
      const client = clients.get(body.clientId)
      if (!exact(body, ['clientId', 'method', 'challenge', 'state']) || !client ||
          body.method !== 'S256' || !token(body.challenge) || !token(body.state)) deny(400, 'BAD_APP_REQUEST')
      return transaction(() => {
        prune()
        if (db.prepare('SELECT count(*) AS n FROM auth_app_flows').get().n >= 200) deny(429, 'AUTH_BUSY')
        const request = nonce(), expiresAt = clock() + LOGIN_TTL
        db.prepare('INSERT INTO auth_app_flows(request_hash,client,challenge,state,expires) VALUES(?,?,?,?,?)')
          .run(sha(request), client.packageId, body.challenge, body.state, expiresAt)
        return { authorizationUrl: rp.origin + '/app/authorize#' + request, expiresAt }
      })
    },
    intent(body) {
      if (!exact(body, ['request'])) deny(400, 'BAD_APP_REQUEST')
      const { client } = find(body.request)
      return { label: client.label, scopes: [...scopes] }
    },
    authorize(req, body) {
      if (!exact(body, ['request'])) deny(400, 'BAD_APP_REQUEST')
      return transaction(() => {
        const browser = need(req)
        const { row, client } = find(body.request)
        const code = nonce()
        db.prepare('UPDATE auth_app_flows SET code_hash=?,expires=?,sid=?,credential=? WHERE request_hash=?')
          .run(sha(code), Math.min(clock() + CODE_TTL, row.expires), browser.id, browser.credential, row.request_hash)
        audit('app-authorized', browser.id, client.packageId)
        return { returnUrl: `${rp.origin}${client.path}#${new URLSearchParams({ code, state: row.state })}` }
      })
    },
    exchange(body) {
      if (!exact(body, ['clientId', 'code', 'verifier', 'state']) || !clients.has(body.clientId) ||
          !token(body.code) || !token(body.verifier) || !token(body.state)) deny(400, 'BAD_APP_REQUEST')
      return transaction(() => {
        prune()
        const flow = db.prepare('SELECT * FROM auth_app_flows WHERE code_hash=? AND expires>?').get(sha(body.code), clock())
        if (!flow || flow.client !== body.clientId || !same(flow.state, body.state) || !same(flow.challenge, sha(body.verifier, 'base64url')) ||
            !db.prepare('SELECT id FROM auth_sessions WHERE id=? AND credential=? AND expires>?').get(flow.sid, flow.credential, clock())) deny(401, 'APP_CODE_REJECTED')
        if (db.prepare(`SELECT count(*) AS n FROM ${base}`).get().n >= 12) deny(409, 'APP_SESSION_LIMIT')
        const accessToken = nonce(), refreshToken = nonce(), now = clock()
        const row = { id: randomUUID(), client: flow.client, access_until: now + ACCESS_TTL, expires: now + SESSION_TTL }
        db.prepare('DELETE FROM auth_app_flows WHERE request_hash=?').run(flow.request_hash)
        db.prepare(`INSERT INTO ${base} VALUES(?,?,?,?,?,?,?,?)`).run(row.id, row.client, flow.credential, now,
          row.expires, sha(accessToken), row.access_until, sha(refreshToken))
        audit('app-login', row.id, row.client)
        return response(row, accessToken, refreshToken)
      })
    },
    refresh(body) {
      if (!exact(body, ['clientId', 'refreshToken']) || !clients.has(body.clientId) || !token(body.refreshToken)) deny(400, 'BAD_APP_REQUEST')
      const value = transaction(() => {
        prune()
        const hash = sha(body.refreshToken)
        const row = db.prepare(`SELECT * FROM ${base} WHERE refresh_hash=? AND client=?`).get(hash, body.clientId)
        if (!row) {
          const spent = db.prepare(`SELECT s.id FROM auth_app_spent p JOIN ${base} s ON s.id=p.sid WHERE p.hash=? AND s.client=?`)
            .get(hash, body.clientId)
          if (spent && drop(spent.id)) audit('app-refresh-replayed', spent.id)
          return null
        }
        const accessToken = nonce(), refreshToken = nonce()
        row.access_until = Math.min(row.expires, clock() + ACCESS_TTL)
        db.prepare('INSERT INTO auth_app_spent VALUES(?,?,?)').run(hash, row.id, row.expires)
        db.prepare(`UPDATE ${base} SET access_hash=?,access_until=?,refresh_hash=? WHERE id=?`)
          .run(sha(accessToken), row.access_until, sha(refreshToken), row.id)
        return response(row, accessToken, refreshToken)
      })
      if (!value) deny(401, 'APP_SESSION_REQUIRED')
      return value
    },
    access(req) {
      const proof = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1]
      const row = proof && db.prepare(`SELECT id,client,expires FROM ${base} WHERE access_hash=? AND access_until>? AND expires>?`)
        .get(sha(proof), clock(), clock())
      if (!row || !clients.has(row.client)) deny(401, 'APP_SESSION_REQUIRED')
      return row
    },
    logout(body) {
      if (!exact(body, ['clientId', 'refreshToken']) || !clients.has(body.clientId) || !token(body.refreshToken)) deny(400, 'BAD_APP_REQUEST')
      return transaction(() => {
        const row = db.prepare(`SELECT id FROM ${base} WHERE refresh_hash=? AND client=?`).get(sha(body.refreshToken), body.clientId)
        if (row && drop(row.id)) audit('app-logout', row.id)
        return { ok: true }
      })
    },
    sessions() {
      return db.prepare(`SELECT id,client,created AS createdAt,expires AS expiresAt FROM ${base} WHERE expires>? ORDER BY created DESC`).all(clock())
        .map(({ client, ...row }) => ({ ...row, current: false, kind: 'app', label: clients.get(client)?.label ?? client }))
    },
    revokeSession: drop,
    revokeCredential(id) {
      db.prepare('DELETE FROM auth_app_flows WHERE credential=?').run(id)
      for (const row of db.prepare(`SELECT id FROM ${base} WHERE credential=?`).all(id)) drop(row.id)
    },
    recover: () => db.exec(`DELETE FROM auth_app_flows; DELETE FROM auth_app_spent; DELETE FROM ${base}`),
  }
}
