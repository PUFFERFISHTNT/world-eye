import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openTaskStore } from '../src/dispatch/collab-tasks.mjs'
import { connectOwnerTaskAuthority, ownerTaskAuthority } from '../src/dispatch/owner-bridge.mjs'
import { openMemoryRuntime } from '../src/memory/runtime.mjs'

const moduleFile = process.env.WORLD_EYE_TEST_KERNEL
const packageEntry = 'dsh-world-eye/memory-authority'
const requirePackage = process.env.WORLD_EYE_REQUIRE_MEMORY_TEST === '1'
const require = createRequire(import.meta.url)
const kernel = moduleFile ? pathToFileURL(moduleFile).href : packageEntry
let installed = false
try { require.resolve(packageEntry); installed = true } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error
}
test('server holds one private memory journal and enforces device grants and revocation', {
  skip: !requirePackage && !moduleFile && !installed && 'Install the pinned World Eye plugin package or set WORLD_EYE_TEST_KERNEL',
}, async t => {
  if (requirePackage) assert.ok(!moduleFile, 'The distribution test must use the installed package')
  const { createJournal, createMemoryHttpClient } = await import(kernel)
  const root = await mkdtemp(join(tmpdir(), 'world-eye-server-memory-'))
  let child = null, finished = null
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill()
    if (finished) await finished
    await rm(root, { recursive: true, force: true })
  })
  const configFile = join(root, 'authority.json')
  const grantsFile = join(root, 'grants.json')
  const keyFile = join(root, 'owner.key')
  const deployed = join(root, 'deployed')
  const journalPath = join(deployed, 'authority.git')
  const database = join(root, 'state', 'dispatch.sqlite')
  const generation = 'fixture-v1'
  const save = (file, data) => writeFile(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 })
  await save(configFile, { grantsFile, journalPath, generation, moduleFile, allowExplicitRecall: true })
  const owner = randomBytes(32).toString('base64url')
  await save(keyFile, owner)
  const db = openTaskStore(database)
  const devices = ['device-a', 'device-b'].map(id => db.enroll({ id, label: id }))
  for (const d of devices) db.claim({ ...d, platform: 'linux' })
  const deviceGenerations = Object.fromEntries(db.observedDevices().map(d => [d.id, d.generation]))
  const grant = (id, rights) => ({ deviceGeneration: deviceGenerations['device-' + id], ...rights })
  await save(grantsFile, { 'device-a': grant('a', { read: true, write: true, passiveRecall: true, explicitRecall: true }),
    'device-b': grant('b', { read: true }) })
  db.close()
  const pluginRoot = moduleFile ? join(dirname(moduleFile), '..', '..') : dirname(require.resolve('dsh-world-eye/package.json'))
  const { restoreMemoryCutover } = await import(pathToFileURL(join(pluginRoot, 'scripts', 'restore-memory-cutover.mjs')).href)
  const { prepareMemoryCutover } = await import(pathToFileURL(join(pluginRoot, 'scripts', 'prepare-memory-cutover.mjs')).href)
  const { execFileSync } = await import('node:child_process')
  const checkout = join(root, 'mac-fixture')
  const staging = join(root, 'transfer')
  await mkdir(join(checkout, 'memory'), { recursive: true })
  const seed = JSON.stringify({ id: 'mac-seed-private', kind: 'note', ts: '2026-01-08T00:00:00Z', visibility: 'private',
    gist: 'Mac baseline fixture', detail: 'Mac baseline original detail' }) + '\r\n'
  const retainedSeed = JSON.stringify({ id: 'mac-prior-private', kind: 'note', ts: '2025-12-08T00:00:00Z', visibility: 'private',
    gist: 'vermilion turntable', detail: 'verbatim retained original detail' }) + '\r\n'
  const ledger = join(checkout, 'memory', 'records.jsonl')
  await save(ledger, seed + retainedSeed)
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { stdio: 'pipe', windowsHide: true })
  git('init', '-q')
  git('add', 'memory')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Synthetic prior Mac snapshot')
  const retainedCommit = git('rev-parse', 'HEAD').toString().trim()
  await save(ledger, seed)
  git('add', 'memory')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Synthetic Mac baseline')
  await prepareMemoryCutover({ checkout, staging, retainedCommit })
  const restored = await restoreMemoryCutover({ staging, target: deployed })
  assert.equal(restored.records, 1)
  assert.equal(restored.retained, 1)
  assert.equal(restored.seq, 1)
  assert.equal(restored.active, false)
  const descriptor = JSON.parse(await readFile(join(staging, 'cutover.json'), 'utf8'))
  assert.equal(restored.checkpoint, descriptor.checkpoint)
  const journal = createJournal({ repoDir: journalPath })
  const { data: bootstrap } = (await journal.readEvents()).events[0]
  assert.equal(bootstrap.baseline.files[0].text, seed)
  assert.equal(bootstrap.retained.source.files[0].text, seed + retainedSeed)
  const env = { ...process.env, WORLD_EYE_MEMORY_AUTHORITY_CONFIG: configFile }
  delete env.WORLD_EYE_TOKEN
  child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url)),
    '--host', '127.0.0.1', '--port', '0', '--data', root, '--token-file', keyFile],
  { env, stdio: ['ignore', 'pipe', 'pipe'] })
  finished = once(child, 'exit')
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Candidate server did not listen')), 5000)
    child.once('exit', code => { clearTimeout(timer); reject(Error('Candidate server exited: ' + code)) })
    let output = ''
    child.stdout.on('data', chunk => {
      output += String(chunk)
      const address = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
      if (address) { clearTimeout(timer); resolve(address) }
    })
  })
  const clients = devices.map(d => createMemoryHttpClient({ url, id: d.id, credential: d.token, generation, allowLoopbackHttp: true }))
  const [a, b] = clients
  const retainedQuery = { query: 'vermilion turntable', deep: true, retainedHistory: true, full: true }
  const directory = (d, method = 'GET') => fetch(url + '/we/v1/devices', {
    method, headers: d ? { 'x-we-device': d.id, authorization: 'Bearer ' + d.token } : {},
  })
  assert.equal((await directory()).status, 401)
  assert.equal((await directory(devices[0], 'PATCH')).status, 405)
  const before = await b.view()
  assert.equal(before.cursor.seq, 1)
  assert.deepEqual(before.records, [])
  await assert.rejects(journal.init(), { code: 'LOCKED' })
  const saved = await a.append([
    { eventId: 'event-vps-note', kind: 'note', fields: { gist: 'shared fixture', detail: 'a separate original detail', visibility: 'public' } },
    { eventId: 'event-vps-private', kind: 'note', fields: { gist: 'private owner summary', detail: 'private original detail', visibility: 'private' } },
  ])
  assert.equal(saved.records[0].state, 'committed')
  assert.equal(saved.records[1].state, 'committed')
  assert.equal((await fetch(url + '/memory/snapshot', { headers: { authorization: 'Bearer ' + owner } })).status, 404)
  assert.deepEqual((await b.view(before.next)).upserts.map(r => r.gist), ['shared fixture'])
  const stars = await b.starMap()
  assert.equal(stars.cursor.digest, (await b.view()).cursor.digest)
  assert.deepEqual(stars.nodes.map(row => row.gist), ['shared fixture'])
  assert.doesNotMatch(JSON.stringify(stars), /original detail|private owner summary/)
  await assert.rejects(b.append([{ eventId: 'event-not-allowed', kind: 'note', fields: { gist: 'not allowed' } }]), { code: 'MEMORY_WRITE_FORBIDDEN' })
  await assert.rejects(b.recallContext('Do you remember the shared fixture?'), { code: 'MEMORY_RECALL_FORBIDDEN' })
  await assert.rejects(b.recall({ query: 'shared fixture', full: true }), { code: 'MEMORY_RECALL_FORBIDDEN' })
  const context = await a.recallContext('Do you remember the shared fixture?')
  assert.deepEqual(context.results.map(row => row.gist), ['shared fixture'])
  assert.doesNotMatch(JSON.stringify(context), /separate original detail/)
  const full = await a.recall({ query: 'shared fixture', full: true })
  assert.equal(full.records[0].id, context.results[0].id)
  assert.equal(full.records[0].detail, 'a separate original detail')
  assert.ok((await a.recall({ query: retainedQuery.query, deep: true })).records.every(row => row.id !== 'mac-prior-private'))
  assert.deepEqual((await a.recallContext('Do you remember the vermilion turntable?')).results, [])
  await assert.rejects(b.recall(retainedQuery), { code: 'MEMORY_RECALL_FORBIDDEN' })
  const old = (await a.recall(retainedQuery)).records[0]
  assert.equal(old.id, 'mac-prior-private')
  assert.equal(old.archived, true)
  assert.equal(old.historyStatus, 'unresolved')
  assert.equal(old.detail, 'verbatim retained original detail')
  await save(grantsFile, { 'device-a': grant('a', { read: true }) })
  await assert.rejects(a.recallContext('Do you remember the shared fixture?'), { code: 'MEMORY_RECALL_FORBIDDEN' })
  await assert.rejects(a.recall({ query: 'shared fixture', full: true }), { code: 'MEMORY_RECALL_FORBIDDEN' })
  await assert.rejects(a.recall(retainedQuery), { code: 'MEMORY_RECALL_FORBIDDEN' })
  await assert.rejects(b.view(), { code: 'MEMORY_VIEW_FORBIDDEN' })
  await assert.rejects(b.starMap(), { code: 'MEMORY_VIEW_FORBIDDEN' })
  await save(grantsFile, { 'device-a': grant('a', { read: true }), 'device-b': grant('b', { read: true }) })
  const attached = openTaskStore(database)
  try {
    const [idA, idB] = attached.observedDevices()
    const identity = (row, action) => ({
      action, target: row.id, platform: row.platform, generation: row.generation,
      revision: row.revision, idempotencyKey: randomUUID(),
    })
    attached.changeDevice({ ...identity(idB, 'device.alias'), alias: 'Shared device B' })
    const shared = await (await directory(devices[0])).json()
    assert.equal(shared.authorityId, attached.authorityId)
    const projected = shared.devices.find(row => row.key === 'paired:device-b')
    assert.equal(projected.name, 'Shared device B')
    assert.equal(projected.revision, 1)
    assert.deepEqual(Object.keys(projected).sort(), ['key','lastSeen','name','online','platform','revision','revoked'])
    attached.changeDevice(identity(idA, 'device.revoke'))
  } finally { attached.close() }
  assert.equal((await directory(devices[0])).status, 401)
  const remaining = (await (await directory(devices[1])).json()).devices
  const removed = remaining.find(row => row.key === 'paired:device-a')
  assert.equal(removed.revoked, true)
  assert.equal(removed.online, false)
  assert.equal(remaining.find(row => row.key === 'paired:device-b').online, true)
  await assert.rejects(a.view(), { code: 'DEVICE_AUTH_REQUIRED' })
  await assert.rejects(a.starMap(), { code: 'DEVICE_AUTH_REQUIRED' })
  assert.deepEqual((await b.view(before.next)).upserts.map(row => row.gist), ['shared fixture'])
  const rotateDb = openTaskStore(database)
  let replaced
  try {
    replaced = rotateDb.enroll({ id: 'device-a', label: 'same device name, replacement key' })
    rotateDb.claim({ ...replaced, platform: 'linux' })
  } finally { rotateDb.close() }
  await save(grantsFile, { 'device-a': grant('a', { read: true, write: true, explicitRecall: true }), 'device-b': grant('b', { read: true }) })
  const replacement = createMemoryHttpClient({ url, id: replaced.id, credential: replaced.token, generation, allowLoopbackHttp: true })
  await assert.rejects(replacement.view(), { code: 'MEMORY_VIEW_FORBIDDEN' })
  await assert.rejects(replacement.recall({ query: 'Mac baseline fixture', full: true }), { code: 'MEMORY_RECALL_FORBIDDEN' })
  await assert.rejects(replacement.recall(retainedQuery), { code: 'MEMORY_RECALL_FORBIDDEN' })
  await assert.rejects(restoreMemoryCutover({ staging, target: deployed }), { code: 'MEMORY_TARGET_EXISTS' })
  child.kill()
  const [exitCode] = await finished
  assert.equal(exitCode, 0)
  const resumedDb = openTaskStore(database)
  const runtime = await openMemoryRuntime({ configFile, dispatch: resumedDb })
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\we-memory-' + randomUUID() : join(root, 'owner.sock')
  const service = ownerTaskAuthority(resumedDb, { memory: runtime.ownerSummary })
  try {
    service.listen(socketPath)
    await once(service, 'listening')
    const summary = await connectOwnerTaskAuthority(socketPath).memory()
    assert.equal(summary.cursor, 3)
    assert.equal(summary.count, 3)
    assert.equal(summary.generation, generation)
    assert.equal(summary.revision, await journal.readRef())
    assert.deepEqual(summary.recent.map(row => row.gist), ['private owner summary', 'shared fixture', 'Mac baseline fixture'])
    assert.doesNotMatch(JSON.stringify(summary), /original detail|vermilion turntable/)
  } finally {
    await new Promise(resolve => service.close(resolve))
    await runtime.close()
    resumedDb.close()
  }
})
