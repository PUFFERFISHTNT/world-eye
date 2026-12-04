import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { request } from 'node:http'
import { ownerConsole } from '../src/control/owner.mjs'
import { devicePolicy, makeSnapshot } from '../src/control/snapshot.mjs'

test('anonymous, other owner, wrong Host and cross-site requests never reach private paths', async t => {
  let reads = 0
  const authority = 'localhost:9797'
  const app = await ownerConsole({ owner: 'owner', authority, load: async () => { reads++; return { private: true } } })
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  t.after(() => { app.closeAllConnections(); return new Promise(resolve => app.close(resolve)) })
  const base = 'http://127.0.0.1:' + app.address().port
  const headers = { host: authority, 'x-world-eye-owner': 'owner' }
  const get = (path, options = {}) => new Promise((resolve, reject) => {
    const req = request(base + path, options, res => {
      const parts = []
      res.on('data', part => parts.push(part))
      res.on('end', () => {
        const body = Buffer.concat(parts).toString()
        resolve({ status: res.statusCode, headers: new Headers(res.headers), text: () => body, json: () => JSON.parse(body) })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
  for (const path of ['/', '/style.css', '/view.js', '/api/v1/snapshot']) {
    assert.equal((await get(path, { headers: { host: authority } })).status, 401)
  }
  assert.equal((await get('/api/v1/snapshot', { headers: { ...headers, 'x-world-eye-owner': 'other' } })).status, 401)
  assert.equal((await get('/api/v1/snapshot', { headers: { ...headers, host: 'wrong' } })).status, 401)
  assert.equal((await get('/api/v1/snapshot', { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await get('/api/v1/snapshot', { headers, method: 'POST' })).status, 405)
  assert.equal((await get('/api/config', { headers })).status, 404)
  assert.equal((await get('/api/v1/snapshot?token=not-accepted', { headers })).status, 404)
  assert.equal(reads, 0)
  const home = await get('/', { headers })
  assert.equal(home.headers.get('cache-control'), 'no-store')
  assert.match(await home.text(), /世界之眼 · 总控台/)
  assert.deepEqual(await (await get('/api/v1/snapshot', { headers })).json(), { private: true })
  assert.equal(reads, 1)
})

test('an owner session revoked during a read cannot receive recent memory summaries', async t => {
  const authority = 'localhost:9797'
  let current = true, reads = 0
  const app = await ownerConsole({ owner: 'owner', authority,
    passkeys: { rp: { host: authority }, current: () => current && { id: 'fixture' } },
    load: async () => { reads++; current = false; return { brain: { recent: [{ gist: 'private fixture' }] } } },
  })
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  t.after(() => { app.closeAllConnections(); return new Promise(resolve => app.close(resolve)) })
  const response = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: app.address().port, path: '/api/v1/snapshot', headers: { host: authority } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(reads, 1)
  assert.equal(response.status, 401)
  assert.doesNotMatch(response.body, /private fixture/)
})

test('device views bind exact IDs, distinguish historical evidence, and share one brain revision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'we-console-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const heartbeatDir = join(root, 'devices')
  await mkdir(heartbeatDir)
  const now = Date.now()
  const write = (path, value) => writeFile(join(root, path), JSON.stringify(value))
  await write('devices/mac-key.json', { id: 'mac-key', name: 'other name', lastSeen: now - 1000, platform: 'darwin', role: 'host', token: 'never-display' })
  await write('devices/imposter.json', { id: 'imposter', name: 'Mac', lastSeen: now, platform: 'darwin' })
  await write('brain-status.json', { revision: 'e'.repeat(40), observedAt: now, count: 11, recent: [{ gist: 'owner note', detail: 'omit' }] })
  await write('task-status.json', { observedAt: now, items: [{ id: 'one', title: 'prepare', target: 'win', status: 'queued', token: 'omit' }] })
  const policy = devicePolicy([
    { id: 'mac', name: 'Mac', platform: 'darwin', sources: ['mac-key'] },
    { id: 'win', name: 'Windows', platform: 'win32' },
    { id: 'phone', name: 'Phone', platform: 'android' },
    { id: 'vps', name: 'VPS', platform: 'linux', local: true },
  ])
  const data = await makeSnapshot({ policy, heartbeatDir, stateDir: root, now })
  assert.equal(data.devices.length, 4)
  assert.deepEqual(data.devices.map(d => d.status), ['unknown', 'unknown', 'unknown', 'online'])
  assert.equal(data.devices[0].lastSeen, now - 1000)
  assert.equal(data.devices[1].tasks[0].id, 'one')
  assert.equal(data.devices[0].tasks.length, 0)
  assert.equal(data.brain.revision, 'e'.repeat(40))
  assert.equal(data.memorySource, 'legacy')
  assert.equal(data.brain.recent[0].gist, 'owner note')
  assert.doesNotMatch(JSON.stringify(data), /never-display|imposter|omit/)
  assert.throws(() => devicePolicy([{ id: 'a', name: 'Bad', platform: 'linux', sources: ['../secret'] }]))
  assert.throws(() => devicePolicy([{ id: 'a', name: 'One', platform: 'linux', sources: ['shared'] }, { id: 'b', name: 'Two', platform: 'linux', sources: ['shared'] }]))

  const load = (loadMemory, includeMemory) => makeSnapshot({ policy, heartbeatDir, stateDir: root, now, loadMemory, includeMemory })
  assert.equal((await load(async () => { throw Error('unavailable') })).brain, null, 'never falls back to the legacy copy')
  assert.equal((await load(async () => assert.fail('native app should not fetch owner memory'), false)).brain, null)
  const current = await load(async () => ({ revision: 'f'.repeat(40), observedAt: now, count: 4, cursor: 13,
    generation: 'fixture-authority', recent: [{ gist: 'confirmed summary', detail: 'not in the projection' }] }))
  assert.equal(current.memorySource, 'authority')
  assert.equal(current.brain.cursor, 13)
  assert.equal(current.brain.generation, 'fixture-authority')
  assert.doesNotMatch(JSON.stringify(current), /not in the projection|owner note/)
})
