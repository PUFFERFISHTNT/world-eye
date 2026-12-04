import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { request as https } from 'node:https'
import { connect as tcpConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkServerIdentity } from 'node:tls'
import { localPairing } from '../../console/http/paired-lan.mjs'
import { attachHttpRoutes } from '../../lib/host/http-routes.mjs'
import { presenceAttachmentPath, presenceHistoryPath, presenceMessagesPath } from '../../lib/host/presence-history.mjs'
import { tideFileBytes, tideFileHash } from '../../lib/host/presence-attachments.mjs'
import { writeTideAttendantReady } from '../../lib/host/presence-mailbox.mjs'
import { createPairedLanGateway } from '../../lib/paired-lan-gateway.mjs'
import { pairedListenerPath } from '../../lib/paired-lan-listener.mjs'
import { openPairedLan, pairingCookie, pairingLifetimeMs, pairingPrefix, pairingRoute } from '../../lib/paired-lan-store.mjs'

const stock = { base: 'https://192.168.40.3:47826', pin: 'a'.repeat(64), name: 'Example host' }
const key = () => randomBytes(32).toString('hex')
const unpack = code => JSON.parse(Buffer.from(code.slice(pairingPrefix.length), 'base64url'))
const newRoot = t => {
  const root = mkdtempSync(join(tmpdir(), 'we-pair-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

test('invitations are short-lived and single-owner, replays do not recreate revoked access', t => {
  const root = newRoot(t)
  let now = 1000
  const store = openPairedLan(root, { clock: () => now })
  const otherProcess = openPairedLan(root, { clock: () => now })
  try {
    const old = unpack(store.issue(stock).code)
    const fresh = store.issue(stock)
    const invite = unpack(fresh.code)
    const claim = { ...invite, label: 'Test phone', credential: key() }
    assert.equal(fresh.expires, now + pairingLifetimeMs)
    assert.throws(() => store.claim({ ...claim, invitation: old.invitation }), { code: 'PAIRING_EXPIRED' })
    assert.throws(() => store.claim({ ...claim, hostId: 'different' }), { code: 'INVALID_PAIRING' })
    const first = store.claim(claim)
    assert.equal(otherProcess.hostId, first.hostId)
    assert.equal(otherProcess.authenticate(claim.credential), first.peerId)
    assert.deepEqual(otherProcess.claim(claim), first)
    assert.throws(() => otherProcess.claim({ ...claim, credential: key() }), { code: 'PAIRING_EXPIRED' })
    assert.equal(otherProcess.revoke(first.peerId), true)
    assert.equal(store.authenticate(claim.credential), null)
    assert.throws(() => store.claim(claim), { code: 'PAIRING_EXPIRED' })
    const expiring = unpack(store.issue(stock).code)
    now += pairingLifetimeMs
    assert.throws(() => store.claim({ ...claim, invitation: expiring.invitation }), { code: 'PAIRING_EXPIRED' })
    const records = readFileSync(join(root, 'state', 'paired-lan.sqlite'))
    for (const plaintext of [old.invitation, invite.invitation, claim.credential]) {
      assert.equal(records.includes(plaintext), false)
    }
  } finally { store.close(); otherProcess.close() }
  const reopened = openPairedLan(root)
  assert.deepEqual(reopened.list(), [])
  reopened.close()
})

test('a route refresh keeps one existing peer and cannot revive a revoked credential', t => {
  const store = openPairedLan(newRoot(t))
  try {
    const issue = () => unpack(store.issue(stock).code)
    const credential = key()
    const fresh = issue()
    assert.equal(fresh.refreshExisting, true)
    const original = store.claim({ ...fresh, credential, label: 'Test phone' })
    const refresh = { ...issue(), credential, label: 'Changed input', reusePeer: true }
    assert.throws(() => store.claim({ ...refresh, reusePeer: false }), { code: 'PAIRING_CREDENTIAL_IN_USE' })
    assert.throws(() => store.claim({ ...refresh, credential: key() }), { code: 'PAIRING_NOT_CURRENT' })
    assert.deepEqual(store.claim(refresh), original)
    assert.deepEqual(store.claim(refresh), original)
    assert.deepEqual(store.list().map(row => [row.id, row.label]), [[original.peerId, 'Test phone']])
    assert.throws(() => store.claim({ ...refresh, reusePeer: false, credential: key() }), { code: 'PAIRING_EXPIRED' })
    const unspent = { ...issue(), credential, label: 'Test phone', reusePeer: true }
    assert(store.revoke(original.peerId))
    assert.throws(() => store.claim(unspent), { code: 'PAIRING_NOT_CURRENT' })
    assert.throws(() => store.claim(refresh), { code: 'PAIRING_EXPIRED' })
    assert.equal(store.authenticate(credential), null)
    assert.deepEqual(store.list(), [])
  } finally { store.close() }
})

test('pair codes, channel setup and revocation are confined to the local console', async t => {
  const root = newRoot(t)
  mkdirSync(join(root, 'state'))
  writeFileSync(pairedListenerPath(root), JSON.stringify({ ...stock, pid: process.pid }))
  let imports = 0
  let listener = stock
  const manager = { current: () => listener, async importMacModels() { imports++; return { created: 1, missingKeys: [] } } }
  const server = createServer(localPairing({ root, bind: '127.0.0.1', manager }))
  try {
    const origin = 'http://127.0.0.1:' + await listen(server)
    const headers = { 'x-world-eye-local-pairing': '1', 'content-type': 'application/json', origin }
    const post = (extra = {}, action = 'invite') => fetch(origin, {
      method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ action }),
    })
    assert.equal((await fetch(origin)).status, 403)
    assert.equal((await post({ origin: 'https://outside.example' })).status, 403)
    assert.equal((await post({ 'x-forwarded-for': '192.0.2.1' })).status, 403)
    assert.equal((await post({ 'sec-fetch-site': 'cross-site' })).status, 403)
    const invite = await post()
    assert.equal(invite.status, 200)
    assert.equal(invite.headers.get('cache-control'), 'no-store')
    assert.match((await invite.json()).qr, /^data:image\/png;base64,/)
    assert.equal((await post({}, 'invite-relayed')).status, 503)
    listener = { ...stock, relay: { origin: 'https://device.example.invalid', key: key() } }
    assert.equal((await post({}, 'invite-relayed')).status, 200)
    assert.equal((await post({ origin: 'https://outside.example' }, 'import-mac-models')).status, 403)
    assert.equal((await post({ 'x-forwarded-for': '192.0.2.1' }, 'import-mac-models')).status, 403)
    assert.equal(imports, 0)
    const configured = await post({}, 'import-mac-models')
    assert.equal(configured.status, 200)
    assert.deepEqual(await configured.json(), { created: 1, missingKeys: [] })
    assert.equal(imports, 1)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('the TLS gateway carries HTTP and mux with its own upstream cookie and closes a revoked live stream', async t => {
  const root = newRoot(t)
  const certPath = join(root, 'test.crt')
  const keyPath = join(root, 'test.key')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' })
  const cert = readFileSync(certPath)
  const store = openPairedLan(root)
  const invite = unpack(store.issue(stock).code)
  const credential = key()
  let upstreamCalls = 0
  const upstreamCookie = 'dsh-auth-test=server.only'
  const sockets = new Set()
  const workspaceId = 'a'.repeat(32)
  const binding = { worldRoot: root, workspaceId, appText: true }
  writeFileSync(join(root, 'state', 'presence-history.json'), JSON.stringify({ version: 1, ...binding }), { mode: 0o600 })
  writeFileSync(join(root, 'state', 'tide-attendant.json'), JSON.stringify({ version: 1, workspaceId, mode: 'native' }), { mode: 0o600 })
  assert.ok(writeTideAttendantReady(binding))
  let presence
  attachHttpRoutes({ cfg: () => ({}), world: { root, logLine() {} }, ctx: {
    webServer: { register: route => { if (route.path === '/api/world-eye') presence = route.handler } },
    connection: { requestRejection: req => req.headers.cookie !== upstreamCookie ? 401 : undefined },
  } })
  const upstream = createServer((req, res) => {
    if (req.url === '/?token=server-launch') {
      res.writeHead(303, { 'set-cookie': upstreamCookie, location: './' }).end()
      return
    }
    upstreamCalls++
    assert.equal(req.headers.cookie, upstreamCookie)
    if (req.url.startsWith('/api/world-eye/presence/')) return presence(req, res)
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': upstreamCookie }).end('attached file')
  })
  upstream.on('upgrade', (req, socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    assert.equal(req.headers.cookie, upstreamCookie)
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.write(Buffer.from([0x81, 0x02, 0x6f, 0x6b]))
  })
  let gateway
  try {
    const upstreamPort = await listen(upstream)
    // The expected host is a fixed value in production; the socket used to
    // test it can bind an ephemeral port independently.
    const authority = '127.0.0.1:47826'
    gateway = createPairedLanGateway({
      tls: { cert, key: readFileSync(keyPath) }, authority, store, allowLoopback: true,
      readHost: () => ({ baseUrl: 'http://127.0.0.1:' + upstreamPort, token: 'server-launch' }),
    })
    const port = await listen(gateway.server)
    const url = 'https://127.0.0.1:' + port
    const web = (path, { method = 'GET', body, headers = {}, trust = cert } = {}) => new Promise((resolve, reject) => {
      const req = https(url + path, { ca: trust, method, headers: { host: authority, ...headers }, agent: false,
        checkServerIdentity: (_, leaf) => checkServerIdentity('127.0.0.1', leaf) }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          const bytes = Buffer.concat(chunks)
          resolve({ status: res.statusCode, headers: res.headers, bytes, get body() { return bytes.toString() } })
        })
      })
      req.on('error', reject).end(body)
    })
    const claim = {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...invite, credential, label: 'Test handset' }),
    }
    const identity = await web('/world-eye/pair/v1/identity')
    assert.deepEqual(JSON.parse(identity.body), { hostId: store.hostId })
    assert.equal(identity.status, 200)
    assert.equal(upstreamCalls, 0)
    assert.equal((await web('/world-eye/pair/v1/identity', { headers: { origin: 'https://example.invalid' } })).status, 403)
    await assert.rejects(web(pairingRoute, { ...claim, trust: null }))
    assert.equal((await web('/api/file?path=%2Ftest.txt')).status, 401)
    assert.equal((await web(pairingRoute, { ...claim, headers: { ...claim.headers, host: 'bad.invalid' } })).status, 403)
    const paired = await web(pairingRoute, claim)
    assert.equal(paired.status, 200)
    assert.equal(paired.body.includes(credential), false)
    const { peerId } = JSON.parse(paired.body)
    const cookie = pairingCookie + '=' + credential
    const response = await web('/api/file?path=%2Ftest.txt', { headers: { cookie } })
    assert.equal(response.body, 'attached file')
    assert.equal(response.headers['set-cookie'], undefined)
    assert.equal((await web('/?toKEN=value', { headers: { cookie } })).status, 404)
    assert.equal(upstreamCalls, 1)
    const blob = randomBytes(tideFileBytes)
    const sha256 = tideFileHash(blob)
    const upload = JSON.stringify({ id: 'b'.repeat(32), workspaceId, text: '',
      attachments: [{ name: 'binary.bin', sha256, data: blob.toString('base64') }] })
    const saved = await web(presenceMessagesPath, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', 'content-length': Buffer.byteLength(upload) }, body: upload,
    })
    assert.equal(saved.status, 202)
    const entry = JSON.parse(saved.body).entry
    const feed = await web(presenceHistoryPath, { headers: { cookie, accept: 'application/json; profile=world-eye-tide-files-v1' } })
    assert.deepEqual(JSON.parse(feed.body).entries, [entry])
    const download = presenceAttachmentPath + '?' + new URLSearchParams({
      workspace: workspaceId, message: entry.id, id: entry.attachments[0].id,
    })
    const file = await web(download, { headers: { cookie } })
    assert.equal(file.status, 200)
    assert.equal(file.headers['content-disposition'], 'attachment')
    assert.equal(file.headers['x-content-type-options'], 'nosniff')
    assert.equal(tideFileHash(file.bytes), sha256)
    const { socket, head } = await new Promise((resolve, reject) => {
      const req = https(url + '/api/remote.mux', { ca: cert, agent: false, headers: {
        host: authority, cookie, connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-key': randomBytes(16).toString('base64'), 'sec-websocket-version': '13',
      } })
      req.on('upgrade', (_, socket, head) => resolve({ socket, head }))
      req.on('response', res => reject(new Error('Upgrade refused: ' + res.statusCode)))
      req.on('error', reject).end()
    })
    const data = head.length ? head : (await once(socket, 'data'))[0]
    assert.deepEqual(data, Buffer.from([0x81, 0x02, 0x6f, 0x6b]))
    store.revoke(peerId)
    await once(socket, 'close', { signal: AbortSignal.timeout(3000) })
    assert.equal((await web('/api/file', { headers: { cookie } })).status, 401)
    assert.equal((await web(download, { headers: { cookie } })).status, 401)

    const accepted = once(gateway.server, 'connection')
    const waitingForTls = tcpConnect({ host: '127.0.0.1', port })
    const disconnected = once(waitingForTls, 'close', { signal: AbortSignal.timeout(1000) })
    try {
      await accepted
      await Promise.all([gateway.close(), disconnected])
    } finally { waitingForTls.destroy() }
  } finally {
    if (gateway) await gateway.close()
    for (const s of sockets) s.destroy()
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
    store.close()
  }
})
