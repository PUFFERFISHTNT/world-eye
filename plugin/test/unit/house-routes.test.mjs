import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile, appendFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { authorize } from '../../console/http/auth.mjs'
import { createHouseRoutes } from '../../console/http/house.mjs'
import { createRouteTable, parseRequest } from '../../console/http/router.mjs'

test('cabin routes preserve auth, action payloads, persisted view and native receipts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'we-cabin-'))
  const state = join(root, 'state')
  const calls = []
  const hooks = []
  let stopped = true
  let online = false
  let launchFails = true
  const result = (key, value) => ({ code: 200, body: { [key]: value } })
  const routes = createRouteTable(createHouseRoutes({
    root,
    logEdit: row => hooks.push(row.kind),
    runtime: {
      stopped: () => stopped,
      status: async () => ({ stopped }),
      setGame: async on => { stopped = !on; return result('on', on) },
      wallpaper: async show => result('show', show ?? false),
    },
    wallFetch: async (url, options) => {
      const { pathname, search } = new URL(url)
      calls.push([pathname + search, options?.method, options?.body])
      if (pathname === '/view.json') return { ok: online }
      return new Response('{"ok":true}')
    },
    launch: () => {
      const child = new EventEmitter()
      child.unref = () => hooks.push('unref')
      queueMicrotask(() => launchFails ? child.emit('error', new Error('fixture')) : child.emit('spawn'))
      return child
    },
    cabinRequest: async path => {
      if (path.startsWith('/v1/events')) return {
        events: [{ id: 'receipt', label: 'tea', actor: 'xiaojingyu', status: 'done', result: { text: 'ready' } }],
      }
      return { ok: true, player: { id: 'fixture' } }
    },
  }))
  const server = createServer((req, res) => {
    const { path, method, query } = parseRequest(req)
    if (!authorize({ req, path, query, token: 'fixture-key' })) return res.writeHead(401).end()
    const route = routes.resolve(method, path)
    if (!route) return res.writeHead(404).end()
    Promise.resolve(route.handler(req, res)).catch(() => res.writeHead(500).end())
  })
  await mkdir(state)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + server.address().port + '/api/'
  const get = path => fetch(base + path, { headers: { 'x-we-token': 'fixture-key' } })
  const post = (path, body) => fetch(base + path, {
    method: 'POST', headers: { 'x-we-token': 'fixture-key', 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  assert.equal((await fetch(base + 'world/events')).status, 401)
  assert.equal((await fetch(base + 'house/game', { method: 'POST', body: '{"on":true}' })).status, 401)
  assert.deepEqual(await (await get('house/game')).json(), { ok: true, stopped: true })
  assert.equal((await post('house/start', {})).status, 409)
  assert.equal((await post('house/game', '{junk')).status, 400)
  assert.deepEqual(await (await post('house/game', { on: true })).json(), { on: true })
  assert.deepEqual(await (await post('house/wall', { show: true })).json(), { show: true })
  assert.equal((await post('house/start', {})).status, 503)
  await mkdir(join(root, 'scripts'))
  await writeFile(join(root, 'scripts', 'room-wall.mjs'), '')
  assert.equal((await post('house/start', {})).status, 503)
  assert.deepEqual(hooks, [])
  launchFails = false
  assert.deepEqual(await (await post('house/start', {})).json(), { ok: true, started: true })
  assert.deepEqual(hooks, ['unref', 'house-start'])
  online = true
  assert.deepEqual(await (await post('house/start', {})).json(), { ok: true, already: true })
  const first = await (await post('house/view', { pitch: 99, zoom: 1, follow: false })).json()
  assert.deepEqual([first.pitch, first.zoom, first.follow, first.seq], [1.45, 3.5, false, 1])
  const saved = await (await get('house/view')).json()
  assert.equal(saved.seq, 1)
  assert.equal(saved.online, true)
  assert.equal((await post('house/cabin-intent', { auto: 'on' })).status, 400)
  assert.equal((await (await post('house/cabin-intent', { auto: false })).json()).auto.enabled, false)
  assert.equal(JSON.parse(await readFile(join(state, 'cabin-auto.json'), 'utf8')).enabled, false)
  assert.equal((await get('world/buy')).status, 404)
  assert.equal((await post('world/buy', { id: 'tea' })).status, 200)
  assert.deepEqual(calls.at(-1), ['/world/buy', 'POST', '{"id":"tea"}'])
  assert.equal((await get('world/activity?n=999')).headers.get('cache-control'), 'no-store')
  assert.equal(calls.at(-1)[0], '/life.json?n=200')
  const decisionsPath = join(state, 'cabin-decisions.jsonl')
  const ts = new Date().toISOString()
  await writeFile(decisionsPath, 'null\n[]\nwrong\n' + JSON.stringify({ id: 'fixture-1', ts, tries: {} }) + '\n')
  const decisions = await (await get('house/cabin-decisions')).json()
  assert.deepEqual(decisions.decisions.map(row => row.id), ['fixture-1'])
  assert.deepEqual(decisions.gameResults.map(row => row.id), ['receipt'])
  await appendFile(decisionsPath, JSON.stringify({ id: 'fixture-2', ts, tries: [null] }) + '\n')
  assert.deepEqual((await (await get('house/cabin-decisions')).json()).decisions.map(row => row.id), ['fixture-2', 'fixture-1'])
  assert.equal((await post('world/broadcast', 'broken')).status, 400)
  assert.equal((await post('world/broadcast', { text: ' ' })).status, 400)
  const sent = await (await post('world/broadcast', { text: ' look at the sky ', kind: 'whisper', scope: 'home' })).json()
  assert.equal(sent.event.text, 'look at the sky')
  assert.deepEqual((await (await get('world/events')).json()).events, [sent.event])
  await rm(join(state, 'world-events.jsonl'))
  await mkdir(join(state, 'world-events.jsonl'))
  assert.equal((await post('world/broadcast', { text: 'not saved' })).status, 503)
})
