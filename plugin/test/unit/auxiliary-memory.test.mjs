import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { resolve, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createMemoryHttp, MEMORY_HTTP } from '../../kernel/hub/memory-http.mjs'
import { sha256 } from '../../kernel/hub/types.mjs'
import { createAuxiliaryMemory } from '../../lib/host/auxiliary-memory.mjs'
import { connectMemoryBinding, readMemoryRemoteBinding } from '../../lib/host/memory-remote.mjs'
import { buildLedger } from '../../scripts/hindsight-sync.mjs'
import { prepareMemoryCutover } from '../../scripts/prepare-memory-cutover.mjs'
import { restoreMemoryCutover } from '../../scripts/restore-memory-cutover.mjs'
import { serveLocalMemory } from '../../scripts/serve-local-memory.mjs'

const exec = promisify(execFile)
const privateReaders = process.env.WORLD_EYE_AUX_READER_CHECKOUT
const lib = fileURLToPath(new URL('../../lib/world.mjs', import.meta.url))
const ledgerScript = fileURLToPath(new URL('../../scripts/hindsight-sync.mjs', import.meta.url))
const ts = '2025-01-02T03:04:05.000Z'
const generation = 'mac-shared-fixture'
const save = (path, object) => writeFile(path, JSON.stringify(object), { mode: 0o600 })
const jsonl = (rows) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const finish = async (child) => {
  if (child.exitCode !== null || child.signalCode !== null) return
  const stopped = once(child, 'exit')
  child.kill('SIGTERM')
  await stopped
}

async function fixture(t) {
  const dir = await mkdtemp('/tmp/we-aux-test-')
  let daemon
  t.after(async () => { await daemon?.close(); await rm(dir, { recursive: true, force: true }) })
  const root = join(dir, 'mac')
  const staging = join(dir, 'staging')
  const data = join(dir, 'data')
  const records = join(root, 'memory', 'records.jsonl')
  const socket = join(dir, 'memory.sock')
  const config = join(dir, 'service.json')
  const grantFile = join(dir, 'grants.json')
  await mkdir(join(root, 'memory', 'archive'), { recursive: true })
  const base = { kind: 'note', ts, longTerm: true, tags: ['fixtures'], visibility: 'public' }
  await writeFile(records, jsonl([
    ...Array.from({ length: 132 }, (_, i) => ({ ...base, id: `fact-${String(i).padStart(3, '0')}`, gist: `Public fixture ${i}` })),
    { ...base, id: 'public-almond', gist: 'public almond color', factKey: 'fixtures.color', detail: 'ABSENT_PUBLIC_DETAIL' },
    { ...base, id: 'old-amber', gist: 'ABSENT_REPLACED', factKey: 'fixtures.old' },
    { ...base, id: 'private-revision', ts: '2025-01-03T03:04:05.000Z', supersedes: 'old-amber', gist: 'ABSENT_PRIVATE', visibility: 'private' },
    { ...base, id: 'combined', gist: 'ABSENT_INDEX', consolidation: true },
    { ...base, id: 'unknown-privacy', gist: 'ABSENT_UNKNOWN', visibility: null },
  ]))
  await writeFile(join(root, 'memory', 'archive', 'records-2024-12.jsonl'), jsonl([
    { ...base, ts: '2024-12-10T05:00:00.000Z', id: 'archived', gist: 'ABSENT_ARCHIVED' },
  ]))
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('add', 'memory')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Synthetic catalog')
  const aux = createAuxiliaryMemory(root)
  return { dir, root, records, aux, grantFile, async prepare() {
    await prepareMemoryCutover({ checkout: root, staging, freezeLegacy: true })
    await restoreMemoryCutover({ staging, target: data })
    const bindingDir = join(root, 'state', 'memory-authority')
    const grants = {}
    const files = {}
    const bind = async (role, rights) => {
      const credential = randomBytes(32).toString('base64url')
      const id = `fixture-${role}`
      files[role] = join(bindingDir, role === 'desktop' ? 'binding.json' : `${role}-binding.json`)
      await save(files[role], { socket, generation, id, credential })
      grants[id] = { credentialHash: sha256(credential), ...rights }
    }
    await mkdir(bindingDir, { mode: 0o700, recursive: true })
    await bind('cabin', { read: true })
    await bind('insights', { derive: true })
    await bind('ledger', { derive: true })
    await bind('console', { consoleHistory: true })
    await bind('desktop', { read: true, write: true, explicitRecall: true })
    await save(grantFile, grants)
    await save(config, { socket, generation, journalPath: join(data, 'authority.git'), grantsFile: grantFile })
    daemon = await serveLocalMemory(config)
    return { daemon, socket, grants, files, client: role => connectMemoryBinding(readMemoryRemoteBinding(files[role])) }
  } }
}

test('local catalog uses one snapshot, only current public summaries, and a separate grant from the cabin and desktop', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t)
  assert.equal((await f.aux.dashboard()).total, 133)
  assert.equal((await f.aux.catalog('ledger')).rows.length, 133)
  const { client, grants, files } = await f.prepare()
  assert.equal((await f.aux.dashboard()).source, 'shared')
  const list = await f.aux.catalog('insights')
  assert.equal(list.generation, generation)
  assert.equal(list.rows.length, 133)
  assert.ok(list.rows.some(row => row.factKey === 'fixtures.color' && row.longTerm && row.tags.includes('fixtures')))
  assert.doesNotMatch(JSON.stringify(list), /ABSENT_/)
  assert.doesNotMatch(buildLedger(list.rows, '2025-01-02'), /ABSENT_/)
  await assert.rejects(client('cabin').catalog(), { code: 'MEMORY_CATALOG_FORBIDDEN' })
  await assert.rejects(client('desktop').catalog(), { code: 'MEMORY_CATALOG_FORBIDDEN' })
  await assert.rejects(client('insights').starMap(), { code: 'MEMORY_VIEW_FORBIDDEN' })
  await assert.rejects(client('insights').recall({ query: 'fixtures' }), { code: 'MEMORY_RECALL_FORBIDDEN' })

  const page = await client('ledger').catalog()
  assert.equal(page.nextOffset, 128)
  await client('desktop').append([{ eventId: 'aux-rose', parentFactId: 'public-almond', factKey: 'fixtures.color', kind: 'correction',
    fields: { gist: 'current rose color', visibility: 'public', detail: 'ABSENT_LATER_DETAIL' } }])
  await assert.rejects(client('ledger').catalog(page.checkpoint, page.nextOffset), { code: 'MEMORY_RESNAPSHOT' })
  const revised = await f.aux.catalog('ledger')
  assert.notEqual(revised.checkpoint, page.checkpoint)
  assert.equal(revised.rows.length, 133)
  assert.equal((await f.aux.dashboard()).recent[0].gist, 'current rose color')
  assert.doesNotMatch(JSON.stringify(revised), /public almond color|ABSENT_/)

  // Corrupt or missing bindings must not select the desktop grant or local files.
  await rename(files.insights, files.insights + '.disabled')
  await assert.rejects(f.aux.catalog('insights'), { code: 'BAD_MEMORY_BINDING' })
  delete grants['fixture-cabin']
  delete grants['fixture-ledger']
  await save(f.grantFile + '.next', grants)
  await rename(f.grantFile + '.next', f.grantFile)
  assert.deepEqual(await f.aux.dashboard(), { status: 'unavailable', total: null, recent: [] })
  await assert.rejects(f.aux.catalog('ledger'), { code: 'DEVICE_AUTH_REQUIRED' })
})

test('the real Mac console reads its authority history, never inherits other grants and clears access after revocation', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t)
  const { client, grants, files } = await f.prepare()
  const template = join(f.root, 'lab', 'galaxy', 'galaxy.tmpl.html')
  await mkdir(join(f.root, 'lab', 'galaxy'), { recursive: true })
  await writeFile(template, '<script>const data=__DATA__;</script>')
  await assert.rejects(client('insights').consoleCatalog(), { code: 'MEMORY_CATALOG_FORBIDDEN' })
  await assert.rejects(client('console').catalog(), { code: 'MEMORY_CATALOG_FORBIDDEN' })
  await assert.rejects(client('console').recall({ query: 'color' }), { code: 'MEMORY_RECALL_FORBIDDEN' })
  const first = await client('console').consoleCatalog()
  assert.equal(first.nextOffset, 128)
  await client('desktop').append([{ eventId: 'console-rose', parentFactId: 'public-almond', factKey: 'fixtures.color',
    kind: 'correction', fields: { gist: 'current <rose> color', visibility: 'public', detail: 'ABSENT_CONSOLE_PRIVATE_DETAIL' } }])
  await assert.rejects(client('console').consoleCatalog(first.checkpoint, first.nextOffset), { code: 'MEMORY_RESNAPSHOT' })

  const reservation = createServer()
  await new Promise((done, fail) => reservation.once('error', fail).listen(0, '127.0.0.1', done))
  const { port } = reservation.address()
  await new Promise(done => reservation.close(done))
  const token = randomBytes(24).toString('base64url')
  const consolePath = fileURLToPath(new URL('../../console/server.mjs', import.meta.url))
  const service = spawn(process.execPath, [consolePath], { stdio: 'ignore', env: { ...process.env,
    WORLD_EYE_HOME: f.root, WORLD_EYE_DOOR_HOME: join(f.dir, 'door'), WORLD_EYE_CONSOLE_HOST: '127.0.0.1',
    WORLD_EYE_CONSOLE_PORT: String(port), WORLD_EYE_ISOLATED_HOST: '1', WORLD_EYE_CONSOLE_TOKEN: token } })
  t.after(() => finish(service))
  const call = (path, init = {}, authenticated = true) => fetch('http://127.0.0.1:' + port + path, { ...init,
    headers: { ...(init.headers ?? {}), ...(authenticated ? { 'x-we-token': token } : {}) }, signal: AbortSignal.timeout(5000) })
  const request = async path => {
    const res = await call(path)
    assert.equal(res.status, 200)
    return res.json()
  }
  for (let i = 0; ; i++) {
    if (service.exitCode !== null || i === 60) assert.fail('Console did not start in the isolated home')
    const ready = await call('/api/fact?key=fixtures.color', {}, false).catch(() => null)
    if (ready) { assert.equal(ready.status, 401); await ready.arrayBuffer(); break }
    await sleep(50)
  }
  const [fact, graph, galaxy, search, record, hidden] = await Promise.all([
    request('/api/fact?key=fixtures.color'), request('/api/graph?view=facts'), request('/api/galaxy?mode=facts'),
    request('/api/search?q=color'), request('/api/memory/public-almond'), request('/api/fact?key=fixtures.old'),
  ])
  assert.deepEqual(fact.versions.map(r => [r.gist, r.superseded]), [['public almond color', true], ['current <rose> color', false]])
  assert.equal(fact.memorySource, 'shared')
  assert.ok([graph, galaxy, search, record].every(view => view.checkpoint === fact.checkpoint && view.generation === generation))
  assert.deepEqual(search.hits.filter(x => x.factKey === 'fixtures.color').map(x => x.gist), ['current <rose> color'])
  assert.equal(hidden.versions[0].superseded, true)
  assert.equal(graph.nodes.find(node => node.id === 'fixtures.old').live, 0)
  assert.equal((await call('/api/memory/private-revision')).status, 404)
  assert.doesNotMatch(JSON.stringify([fact, graph, galaxy, search, record, hidden]), /ABSENT_(PRIVATE|CONSOLE|PUBLIC|ARCHIVED)|private-revision/)
  const html = await call('/galaxy?mode=facts')
  assert.equal(html.headers.get('cache-control'), 'no-store')
  assert.match(await html.text(), /current \\u003crose> color/)
  const bookmark = await call('/memory-neuron.html', { redirect: 'manual' })
  assert.equal(bookmark.status, 302)
  assert.equal(bookmark.headers.get('location'), '/galaxy?mode=facts')
  assert.equal((await call('/api/dream/summary', { method: 'POST', body: JSON.stringify({ key: 'fixtures.color' }) })).status, 503)

  await rename(files.console, files.console + '.disabled')
  assert.equal((await call('/api/graph')).status, 503)
  await rename(files.console + '.disabled', files.console)
  delete grants['fixture-console']
  await save(f.grantFile + '.next', grants)
  await rename(f.grantFile + '.next', f.grantFile)
  for (const path of ['/api/search?q=color', '/api/fact?key=fixtures.color', '/api/memory/public-almond', '/galaxy']) {
    const response = await call(path)
    assert.equal(response.status, 503)
    assert.doesNotMatch(await response.text(), /almond|rose|ABSENT_/)
  }
  assert.match(await (await call('/galaxy?mode=facts')).text(), /暂时读不到共享记忆/)
  const world = await request('/api/galaxy?mode=world')
  assert.equal(world.mode, 'world')
  assert.equal(world.memorySource, undefined)
})

test('the public authority handler does not mount the local catalog', async () => {
  const handler = createMemoryHttp({ journal: {}, generation, authenticateDevice: () => ({ actor: 'demo', derive: true }) })
  for (const path of ['catalog', 'console-catalog']) {
    let status
    await handler({ url: `${MEMORY_HTTP}/${path}`, method: 'GET', headers: {} }, {
      writeHead(code) { status = code }, end() {},
    })
    assert.equal(status, 404)
  }
})

test('real private cabin services, insight cards and ledger survive cutover without a stale fallback', {
  skip: process.platform === 'win32' || !privateReaders,
}, async t => {
  const f = await fixture(t)
  const env = { ...process.env, WORLD_EYE_HOME: f.root, DSH_WORLD_EYE_LIB: lib,
    HINDSIGHT_CONFIG: join(f.dir, 'unconfigured-hindsight.json') }
  const children = []
  t.after(() => Promise.all(children.map(finish)))
  const service = async (script, key, path) => {
    const free = createServer().listen(0, '127.0.0.1')
    await once(free, 'listening')
    const port = free.address().port
    await new Promise(done => free.close(done))
    const child = execFile(process.execPath, [resolve(privateReaders, 'scripts', script)], { env: { ...env, [key]: String(port) } }, () => {})
    children.push(child)
    const url = `http://127.0.0.1:${port}${path}`
    for (let n = 0; n < 70; n++, await sleep(50)) {
      const res = await fetch(url).catch(() => null)
      if (res?.ok) return () => fetch(url).then(response => response.json())
    }
    assert.fail(`Could not start ${script}`)
  }
  const run = async (file, ...args) => (await exec(process.execPath, [file, ...args], { env, timeout: 25000 })).stdout
  const room = await service('room-server.mjs', 'ROOM_PORT', '/state.json')
  const wall = await service('room-wall.mjs', 'WALL_PORT', '/world/panels.json')
  assert.equal((await wall()).memory.source, 'legacy')
  assert.equal((await room()).wall.memoryStatus, 'ready')
  assert.match(await run(ledgerScript, '--dry'), /133 条记录/)
  const { client, grants } = await f.prepare()
  await client('desktop').append([{ eventId: 'room-coral', kind: 'note', parentFactId: null, fields: { gist: 'shared coral in cabin', visibility: 'public' } }])
  const fresh = (await wall()).memory
  assert.equal(fresh.recent[0].gist, 'shared coral in cabin')
  assert.ok(fresh.expiresAtMs > Date.now() && fresh.expiresAtMs <= Date.now() + 16000)
  assert.equal((await room()).wall.note, 'shared coral in cabin')
  assert.match(await run(ledgerScript, '--dry'), /134 条记录/)
  const script = resolve(privateReaders, 'scripts', 'tianhun.mjs')
  const cards = JSON.parse(await run(script)).cards
  assert.ok(cards.length > 0)
  assert.ok(cards.every(card => card.memorySource.generation === generation))
  assert.doesNotMatch(JSON.stringify(cards), /ABSENT_/)
  assert.equal(JSON.parse(await run(script)).already, cards.length)

  await save(f.grantFile + '.next', { 'fixture-desktop': grants['fixture-desktop'] })
  await rename(f.grantFile + '.next', f.grantFile)
  const { expiresAtMs: _, ...revoked } = (await wall()).memory
  assert.deepEqual(revoked, { status: 'unavailable', total: null, recent: [] })
  assert.equal((await room()).wall.note, '')
  await assert.rejects(run(script), error => error.code === 1 && !error.stdout.includes('cards'))
  await assert.rejects(run(ledgerScript, '--dry'), error => error.code === 1 && !error.stdout.includes('条记录'))
})
