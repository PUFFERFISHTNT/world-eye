import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attachHttpRoutes } from '../../lib/host/http-routes.mjs'
import { appendMemoryBatch } from '../../kernel/hub/append-memory.mjs'
import { createJournal } from '../../kernel/hub/journal.mjs'

test('host routes require the DSH gate and expose a read-only, bounded memory view', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'world-eye-host-memory-'))
  const repoDir = join(root, 'authority.git')
  const journal = createJournal({ repoDir })
  t.after(async () => {
    await journal.release()
    await rm(root, { recursive: true, force: true })
  })
  await journal.init()
  const write = (records) => appendMemoryBatch(journal, { actor: 'fixture', records })
  const note = (eventId, gist, visibility = 'public') => ({
    eventId, kind: 'note', fields: { gist, visibility, detail: 'omitted detail' },
  })
  await write([note('initial-public-fixture', 'welcome'), note('initial-private-fixture', 'omitted gist', 'private')])

  const names = ['WORLD_EYE_MEMORY_VIEW_JOURNAL', 'WORLD_EYE_MEMORY_VIEW_GENERATION']
  const saved = names.map((name) => process.env[name])
  process.env[names[0]] = repoDir
  process.env[names[1]] = 'read-test'
  t.after(() => names.forEach((name, i) => {
    if (saved[i] === undefined) delete process.env[name]
    else process.env[name] = saved[i]
  }))
  const routes = new Map()
  const ctx = {
    webServer: { register: ({ path, handler }) => routes.set(path, handler) },
    connection: { requestRejection: (req) => req.headers.origin ? 403 : (req.headers.cookie ? undefined : 401) },
  }
  attachHttpRoutes({ ctx, cfg: () => ({}), world: { root, logLine() {} },
    sessionPersona: () => { assert.fail('anonymous persona request reached the handler') },
  })
  const server = createServer((req, res) => {
    const route = [...routes].find(([path]) => req.url.startsWith(path))
    if (route) return route[1](req, res)
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections() }))
  await once(server, 'listening')
  const get = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const session = { headers: { cookie: 'mock-host-session' } }
  const path = '/api/world-eye/memory/shared'
  const graph = '/api/world-eye/memory/star-map'
  for (const privatePath of [path, graph, '/api/world-eye/persona', '/.dsh-mesh/v1/nodes']) {
    assert.equal((await get(privatePath)).status, 401)
  }
  assert.equal((await get(path, { headers: { ...session.headers, origin: 'https://other.example' } })).status, 403)
  const snapshot = await get(path, session)
  assert.equal(snapshot.headers.get('cache-control'), 'no-store')
  const first = await snapshot.json()
  assert.deepEqual(first.records.map((r) => r.gist), ['welcome'])
  assert.doesNotMatch(JSON.stringify(first), /omitted/)
  const graphResponse = await get(graph, session)
  assert.equal(graphResponse.headers.get('cache-control'), 'no-store')
  const stars = await graphResponse.json()
  assert.equal(stars.authority, 'v2')
  assert.equal(stars.cursor.digest, first.cursor.digest)
  assert.deepEqual(stars.nodes.map(r => r.gist), ['welcome'])
  assert.doesNotMatch(JSON.stringify(stars), /omitted/)
  assert.equal((await get(graph + '?scope=owner', session)).status, 400)
  assert.equal((await get(graph, { ...session, method: 'POST' })).status, 405)
  await write([note('later-public-fixture', 'new note')])
  const { seq, digest, generation } = first.cursor
  const cursor = new URLSearchParams({ seq, digest, generation })
  const patch = await (await get(`${path}?${cursor}`, session)).json()
  assert.deepEqual(patch.upserts.map((r) => r.gist), ['new note'])
  cursor.set('generation', 'other')
  assert.equal((await get(`${path}?${cursor}`, session)).status, 409)
  assert.equal((await get(`${path}?scope=owner`, session)).status, 400)
  assert.equal((await get('/api/world-eye/memory', { ...session, method: 'POST' })).status, 409)
  for (const legacy of ['/api/world-eye/memory?q=welcome', '/api/world-eye/memory/projection']) {
    const result = await get(legacy, session)
    assert.equal(result.status, 409)
    assert.equal((await result.json()).error, 'shared_memory_view_required')
  }
  ctx.connection = null
  assert.equal((await get(path, session)).status, 503)
})
