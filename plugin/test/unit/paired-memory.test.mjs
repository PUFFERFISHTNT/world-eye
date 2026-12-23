import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer as createTls } from 'node:https'
import { createServer } from 'node:http'
import { connect as tcpConnect } from 'node:net'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { localPairing } from '../../console/http/paired-lan.mjs'
import { createMemoryHttpClient } from '../../kernel/hub/memory-http.mjs'
import { sha256 } from '../../kernel/hub/types.mjs'
import { createPairedMemoryGateway } from '../../lib/host/paired-memory-gateway.mjs'
import { allowPairedMemory, pairMemoryHost } from '../../lib/host/memory-pairing-setup.mjs'
import { readMemoryRemoteBinding, readRemoteExplicitRecall, readRemoteMemoryView } from '../../lib/host/memory-remote.mjs'
import { createHostMemorySubmit } from '../../lib/host/memory-submit.mjs'
import { pairedHostFetcher } from '../../lib/paired-host-client.mjs'
import { ensurePairingCertificate } from '../../lib/paired-lan-certificate.mjs'
import { createPairedLanGateway } from '../../lib/paired-lan-gateway.mjs'
import { openPairedLan, pairingPrefix } from '../../lib/paired-lan-store.mjs'
import { relayAuthority, startPairedRelay } from '../../lib/paired-relay.mjs'
import { prepareMemoryCutover } from '../../scripts/prepare-memory-cutover.mjs'
import { restoreMemoryCutover } from '../../scripts/restore-memory-cutover.mjs'
import { serveLocalMemory } from '../../scripts/serve-local-memory.mjs'

const legacy = '192.168.40.3'
const generation = 'fixture-mac-v1'
const secret = () => randomBytes(32).toString('hex')
const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)))
const save = (file, value) => writeFile(file, JSON.stringify(value), { mode: 0o600 })
const replace = async (file, value) => { await save(file + '.new', value); await rename(file + '.new', file) }

async function fixture(t, realRelay) {
  const dir = await mkdtemp('/tmp/we-paired-mem-')
  const old = join(dir, 'legacy'), root = join(dir, 'host'), data = join(dir, 'journal')
  const authority = join(dir, 'authority.json'), grants = join(dir, 'grants.json')
  const socket = join(dir, 'memory.sock'), stage = join(dir, 'staging')
  let daemon, store, direct, moved, tunneled, relay, relayHttps, relayHost
  const proxyLinks = new Set()
  t.after(async () => {
    relayHost?.close()
    for (const socket of proxyLinks) socket.destroy()
    await Promise.all([direct?.close(), moved?.close(), tunneled?.close(), relay?.close(), relayHttps && new Promise(resolve => relayHttps.close(resolve))])
    store?.close()
    await daemon?.close()
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(join(old, 'memory'), { recursive: true })
  await mkdir(join(root, 'state', 'memory-authority'), { recursive: true, mode: 0o700 })
  await writeFile(join(old, 'memory', 'records.jsonl'), [
    { id: 'mercury-public', gist: 'mercury torque chart', detail: 'quasarpassword', visibility: 'public' },
    { id: 'mercury-private', gist: 'classified dial privateonlykey', visibility: 'private' },
  ].map(row => JSON.stringify({ ...row, kind: 'note', ts: new Date().toISOString() })).join('\n') + '\n')
  const git = (...args) => execFileSync('git', ['-C', old, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('add', 'memory')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Test Mac base')
  await prepareMemoryCutover({ checkout: old, staging: stage, freezeLegacy: true })
  await restoreMemoryCutover({ staging: stage, target: data })
  await save(authority, { socket, generation, journalPath: join(data, 'authority.git'), grantsFile: grants })
  await save(grants, {})
  daemon = await serveLocalMemory(authority)
  store = openPairedLan(root)
  const { tls, pin, keyPin } = await ensurePairingCertificate(root, legacy)
  const base = `https://${legacy}:47826`
  const memory = createPairedMemoryGateway(root)
  const reads = { lan: 0, relay: 0 }
  const gateway = (authority, via) => createPairedLanGateway({ tls, authority, store, allowLoopback: true,
    readHost: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'isolated-pairing-fixture' }),
    memory: params => { reads[via]++; return memory(params) } })
  direct = gateway(new URL(base).host, 'lan')
  const port = await listen(direct.server)
  let relayConfig, ca
  if (realRelay) {
    const config = { hostKey: secret(), peerKey: secret() }
    relay = realRelay({ routes: { [store.hostId]: { hostDigest: sha256(config.hostKey), peerDigest: sha256(config.peerKey) } } })
    const relayPort = await listen(relay.server)
    const cert = join(dir, 'relay.crt'), key = join(dir, 'relay.key')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' })
    ca = await readFile(cert)
    relayHttps = createTls({ cert: ca, key: await readFile(key) })
    relayHttps.on('upgrade', (req, socket, head) => {
      const backend = tcpConnect(relayPort, '127.0.0.1')
      proxyLinks.add(socket)
      socket.on('error', () => backend.destroy())
      socket.once('close', () => { proxyLinks.delete(socket); backend.destroy() })
      backend.on('error', () => socket.destroy())
      backend.once('close', () => socket.destroy())
      backend.write(`GET ${req.url} HTTP/1.1\r\n` + req.rawHeaders.map((value, i) => value + (i % 2 ? '\r\n' : ': ')).join('') + '\r\n')
      if (head.length) backend.write(head)
      socket.pipe(backend).pipe(socket)
    })
    const front = `https://127.0.0.1:${await listen(relayHttps)}`
    relayConfig = { origin: front, key: config.peerKey }
    tunneled = gateway(relayAuthority(store.hostId), 'relay')
    relayHost = startPairedRelay({ config: { origin: front, ...config }, hostId: store.hostId,
      port: await listen(tunneled.server), connectOptions: { ca } })
    for (let n = 0; !relayHost.online() && n < 50; n++) await wait(40)
    assert.equal(relayHost.online(), true)
  }
  const listener = { base, pin, keyPin, name: 'Fixture Mac', relay: relayConfig }
  const inviteCode = () => store.issue(listener).code
  const peer = async label => {
    const invite = JSON.parse(Buffer.from(inviteCode().slice(pairingPrefix.length), 'base64url'))
    const credential = secret()
    const { peerId } = store.claim({ ...invite, label, credential })
    const paired = { base, keyPin, hostId: store.hostId, peerId, credential, ...(relayConfig ? { relay: relayConfig } : {}) }
    const remote = join(dir, label), binding = join(remote, 'binding.json')
    await mkdir(remote, { mode: 0o700 })
    await save(binding, { generation, paired })
    return { file: binding, remote, paired }
  }
  let lan = true, lanAddress = legacy, lanPort = port, discoveryRuns = 0
  let offline = false
  const forced = opts => lan && !offline && opts.host === lanAddress ? tcpConnect({ ...opts, port: lanPort, host: '127.0.0.1' })
    : tcpConnect({ port: 1, host: '127.0.0.1' })
  const fetcher = paired => pairedHostFetcher(offline ? { ...paired, relay: undefined } : paired, { dial: forced, relayOptions: { ca },
    discover: async () => { discoveryRuns++; return ['198.51.100.9', lanAddress] } })
  const connection = config => createMemoryHttpClient({ ...config, url: base, fetcher: fetcher(config.paired) })
  const proxyPolicy = join(root, 'state', 'memory-authority', 'pairing-gateway.json')
  async function permit(...peers) {
    const policy = Object.fromEntries(peers.map(({ paired }) => [paired.peerId, secret()]))
    await replace(grants, Object.fromEntries(Object.entries(policy).map(([id, credential]) => [id, {
      read: true, write: true, passiveRecall: true, explicitRecall: true, derive: true, credentialHash: sha256(credential),
    }])))
    await replace(proxyPolicy, { socket, generation, peers: policy })
  }
  return { dir, root, authority, peer, connection, fetcher, inviteCode, permit, store, reads, listener,
    setLan: value => { lan = value }, setOffline: value => { offline = value }, discoveryRuns: () => discoveryRuns,
    async moveLan() {
      lanAddress = '192.168.41.20'
      moved = gateway(`${lanAddress}:47826`, 'lan')
      lanPort = await listen(moved.server)
    } }
}

test('Mac gives paired DSH peers scoped access to one memory, rejects wrong keys, and never advertises raw recall or catalog', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const f = await fixture(t)
  const windows = await f.peer('Windows fixture'), linux = await f.peer('Linux fixture')
  const options = { connect: f.connection }
  await assert.rejects(readRemoteMemoryView(windows.file, null, options), { code: 'MEMORY_PAIRING_FORBIDDEN' })
  await f.permit(windows, linux)
  const bound = readMemoryRemoteBinding(windows.file)
  const wrong = { ...bound, paired: { ...bound.paired, keyPin: '0'.repeat(64) } }
  const before = f.reads.lan
  await assert.rejects(f.connection(wrong).view(), { code: 'MEMORY_AUTHORITY_UNAVAILABLE' })
  assert.equal(f.reads.lan, before)
  const a = await readRemoteMemoryView(windows.file, null, options)
  const b = await readRemoteMemoryView(linux.file, null, options)
  assert.deepEqual(a, b)
  await assert.rejects(f.connection({ ...bound, paired: { ...bound.paired, credential: linux.paired.credential } }).view(),
    { code: 'MEMORY_PAIR_ID_MISMATCH' })
  const found = await readRemoteExplicitRecall(windows.file, { query: 'mercury torque chart', full: true }, options)
  assert.deepEqual(found.records.map(r => r.id), ['mercury-public'])
  assert.doesNotMatch(JSON.stringify(found), /quasarpassword|privateonlykey/)
  for (const query of ['quasarpassword', 'privateonlykey']) {
    assert.deepEqual((await readRemoteExplicitRecall(windows.file, { query, deep: true }, options)).records, [])
  }
  const client = f.connection(bound)
  await assert.rejects(client.recall({ query: 'privateonlykey', full: true }), { code: 'NOT_FOUND' })
  await assert.rejects(client.catalog(), { code: 'NOT_FOUND' })
  assert.equal((await client.starMap()).cursor.digest, a.cursor.digest)
  assert.ok((await client.recallContext('Do you remember the mercury torque chart?')).results.length)
  await assert.rejects(f.connection({ ...bound, generation: 'other' }).view(), { code: 'WRONG_AUTHORITY_GENERATION' })
  await f.permit(linux)
  await assert.rejects(client.view(), { code: 'MEMORY_PAIRING_FORBIDDEN' })
  const linuxClient = f.connection(readMemoryRemoteBinding(linux.file))
  assert.equal(f.store.revoke(linux.paired.peerId), true)
  await assert.rejects(linuxClient.view(), { code: 'PAIRING_REQUIRED' })
})

test('desktop pairs through the World Eye invitation, then the Mac owner grants and revokes it separately', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const f = await fixture(t)
  const remote = join(f.dir, 'desktop'), file = join(remote, 'state', 'memory-authority', 'binding.json')
  const claim = { code: f.inviteCode(), label: 'Shared DSH fixture', root: remote, generation, fetcher: f.fetcher }
  const { peerId } = await pairMemoryHost(claim)
  const client = f.connection(readMemoryRemoteBinding(file))
  await assert.rejects(client.view(), { code: 'MEMORY_PAIRING_FORBIDDEN' })
  const grant = { root: f.root, authority: f.authority, peer: peerId }
  allowPairedMemory({ ...grant, access: 'read' })
  assert.equal((await client.view()).records[0].id, 'mercury-public')
  const proposal = { eventId: 'paired-memory-fact', kind: 'note', fields: { gist: 'paired public result', visibility: 'public' } }
  await assert.rejects(client.append([proposal]), { code: 'MEMORY_WRITE_FORBIDDEN' })
  allowPairedMemory({ ...grant, access: 'write' })
  assert.equal((await client.append([proposal])).records[0].state, 'committed')
  await assert.rejects(pairMemoryHost(claim), { code: 'MEMORY_BINDING_EXISTS' })
  allowPairedMemory({ ...grant, access: 'off' })
  await assert.rejects(client.view(), { code: 'MEMORY_PAIRING_FORBIDDEN' })
  assert.equal(f.store.list()[0].id, peerId)
})

test('a new Wi-Fi address is used only after the existing host key is checked', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const f = await fixture(t)
  const peer = await f.peer('Network move fixture')
  await f.permit(peer)
  const client = f.connection(readMemoryRemoteBinding(peer.file))
  const before = await client.view()
  assert.equal(f.discoveryRuns(), 0)
  await f.moveLan()
  assert.deepEqual(await client.view(), before)
  assert.equal(f.discoveryRuns(), 1)
  assert.deepEqual(await client.view(), before)
  assert.equal(f.discoveryRuns(), 1)
})

test('the two local consoles enroll a memory-only peer without exposing session access', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const f = await fixture(t)
  const remote = join(f.dir, 'local-console-desktop')
  const mac = createServer(localPairing({ root: f.root, bind: '127.0.0.1', manager: { current: () => f.listener, status: () => ({}) },
    memoryAuthority: f.authority }))
  const desktop = createServer(localPairing({ root: remote, bind: '127.0.0.1', claimMemory: options => pairMemoryHost({ ...options, fetcher: f.fetcher }) }))
  const close = server => { server.closeAllConnections(); return new Promise(done => server.close(done)) }
  t.after(() => Promise.all([close(mac), close(desktop)]))
  const connect = async server => {
    const origin = `http://127.0.0.1:${await listen(server)}`
    return (body, extra = {}) => fetch(origin, { headers: { origin, 'content-type': 'application/json', 'x-world-eye-local-pairing': '1', ...extra },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })
  }
  const owner = await connect(mac), client = await connect(desktop)
  assert.equal((await owner({ action: 'memory-invite' }, { origin: 'https://outside.example' })).status, 403)
  const invite = await owner({ action: 'memory-invite' }).then(res => res.json())
  assert.match(invite.code, /^we-memory:1:/)
  assert.equal((await client({ action: 'memory-claim', code: invite.code })).status, 200)
  const bound = readMemoryRemoteBinding(join(remote, 'state', 'memory-authority', 'binding.json'))
  assert.equal(f.store.authenticate(bound.credential), null)
  assert.equal(f.store.authenticate(bound.credential, { forMemory: true }), bound.id)
  const row = await owner().then(res => res.json())
  assert.equal(row.devices[0].scope, 'memory')
  assert.equal(row.memoryAccess[bound.id], 'off')
  assert.equal((await owner({ action: 'memory-access', id: bound.id, access: 'write' })).status, 200)
  const network = f.connection(bound)
  assert.equal((await network.view()).records[0].id, 'mercury-public')
  const dsh = await f.fetcher(bound.paired)(new URL('/api/file', bound.paired.base), { headers: {} })
  assert.equal(dsh.status, 401)
  assert.equal((await owner({ action: 'memory-access', id: bound.id, access: 'off' })).status, 200)
  await assert.rejects(network.view(), { code: 'MEMORY_PAIRING_FORBIDDEN' })
})

test('paired persona pack rides the same pairing grant and generation, not the session host', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const f = await fixture(t)
  const windows = await f.peer('Persona fixture')
  const bound = readMemoryRemoteBinding(windows.file)
  const url = new URL(`https://${bound.paired.hostId}.world-eye.invalid/world-eye/v1/persona/pack`)
  const call = () => f.fetcher(bound.paired)(url, { headers: {
    authorization: `Bearer ${bound.credential}`, 'x-we-device': bound.id, 'x-we-generation': bound.generation,
  } })
  assert.equal((await call()).status, 403)
  await f.permit(windows)
  await mkdir(join(f.root, 'self'), { recursive: true })
  await writeFile(join(f.root, 'self', 'identity.md'), '# 汐\n我是汐。\n')
  const ok = await call()
  assert.equal(ok.status, 200)
  const pack = await ok.json()
  assert.equal(pack.ok, true)
  assert.equal(pack.generation, generation)
  assert.ok(pack.files.some((file) => file.key === 'identity'))
  const wrong = await f.fetcher(bound.paired)(url, { headers: {
    authorization: `Bearer ${bound.credential}`, 'x-we-device': bound.id, 'x-we-generation': 'other',
  } })
  assert.equal(wrong.status, 409)
})

const relayModule = process.env.WORLD_EYE_TEST_PAIRED_RELAY
test('the real VPS relay falls back and returns to Wi-Fi on the same row and cursor, including pending writes', {
  skip: process.platform === 'win32' || !relayModule, timeout: 30000,
}, async t => {
  const { createPairedRelay } = await import(pathToFileURL(relayModule).href)
  const f = await fixture(t, createPairedRelay)
  const linux = await f.peer('Linux relay fixture'), windows = await f.peer('Windows relay fixture')
  await f.permit(linux, windows)
  const options = { connect: f.connection }
  const initial = await readRemoteMemoryView(linux.file, null, options)
  assert.equal(f.reads.relay, 0)
  const sender = createHostMemorySubmit({ root: linux.remote, file: linux.file, connect: f.connection })
  f.setOffline(true)
  const note = { gist: 'shared lunar dial', detail: '象'.repeat(5000), why: 'b'.repeat(7900), visibility: 'public' }
  assert.equal((await sender.remember(note, { eventId: 'linux-pending-lunar' })).state, 'pending')
  f.setLan(false)
  f.setOffline(false)
  const relayed = await readRemoteMemoryView(windows.file, null, options)
  assert.deepEqual(relayed, initial)
  assert.ok(f.reads.relay > 0)
  assert.deepEqual((await sender.retry()).map(row => row.state), ['committed'])
  const update = await readRemoteMemoryView(windows.file, initial.cursor, options)
  assert.equal(update.cursor.seq, initial.cursor.seq + 1)
  assert.deepEqual(update.upserts.map(row => row.gist), [note.gist])
  f.setLan(true)
  const relayedCalls = f.reads.relay
  assert.equal((await sender.remember(note, { eventId: 'linux-pending-lunar' })).state, 'committed')
  const final = await readRemoteMemoryView(linux.file, null, options)
  assert.equal(final.cursor.digest, update.cursor.digest)
  assert.equal(f.reads.relay, relayedCalls)
  f.store.revoke(windows.paired.peerId)
  f.setLan(false)
  await assert.rejects(readRemoteMemoryView(windows.file, null, options), { code: 'PAIRING_REQUIRED' })
  assert.equal((await readRemoteMemoryView(linux.file, update.cursor, options)).cursor.seq, update.cursor.seq)
})
