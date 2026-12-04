import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { randomUUID, createHash } from 'node:crypto'
import { openTaskStore } from '../../lib/collab-tasks.mjs'
import { makeTaskAgent } from '../../lib/collab-agent.mjs'

test('actual LAN HTTP: owner → enrolled Windows → durable result and verified artifact', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'we-collab-'))
  process.env.WORLD_EYE_HOME = root
  process.env.WE_MESH_TOKEN = 'test-owner-credential-only'
  const disk = join(root, 'state', 'dispatch.sqlite')
  const db = openTaskStore(disk)
  const authorityId = db.authorityId
  const windows = db.enroll({ id: 'win', label: 'Windows' })
  const mac = db.enroll({ id: 'mac', label: 'Mac' })
  const { startService } = await import('../../lib/lan.mjs')
  const server = startService({ host: '127.0.0.1', port: 0 })
  t.after(() => {
    server.close()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port
  const call = async (path, data, token = process.env.WE_MESH_TOKEN) => {
    const res = await fetch(url + '/.dsh-mesh/v1/tasks' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { 'x-we-token': token, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    })
    return { status: res.status, data: res.headers.get('content-type').includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) }
  }
  const targets = await call('/targets')
  assert.equal(targets.status, 200)
  assert.deepEqual(targets.data.targets.map(({ id, online }) => [id, online]), [['mac', false], ['win', false]])
  assert.equal((await call('/targets', undefined, windows.token)).status, 401)
  const request = { authorityId, idempotencyKey: randomUUID(), target: 'win', kind: 'echo', title: '验收', input: { message: '从目标返回' } }
  assert.equal((await call('/dispatch', { ...request, authorityId: 'different' })).data.error, 'WRONG_AUTHORITY')
  assert.equal((await call('/dispatch', { ...request, target: 'old-mesh-hash' })).data.error, 'DEVICE_NOT_AVAILABLE')
  const created = await call('/dispatch', request)
  assert.equal(created.status, 201)
  const id = created.data.task.taskId
  assert.equal((await call('/dispatch', request)).data.task.taskId, id)
  assert.equal((await call('/dispatch', { ...request, title: 'different' })).status, 409)
  assert.equal(created.data.task.status, 'queued')
  assert.equal((await call('/' + id + '/cancel', { authorityId: 'other' })).status, 409)
  const config = { url, authorityId, ...windows }
  const opts = { os: 'win32', outbox: join(root, 'win.outbox') }
  const other = makeTaskAgent({ url, authorityId, ...mac }, { os: 'darwin', outbox: join(root, 'mac.outbox') })
  assert.deepEqual(await other.step(), { idle: true })
  const broken = makeTaskAgent(config, { ...opts, fetcher: (uri, init) => {
    if (uri.endsWith('/finish')) throw new Error('connection dropped')
    return fetch(uri, init)
  } })
  await assert.rejects(broken.step(), /connection dropped/)
  assert.equal((await call('/' + id + '?authority=' + authorityId)).data.task.status, 'running')
  const recovered = makeTaskAgent(config, opts)
  assert.deepEqual(await recovered.step(), { done: id })
  const result = (await call('')).data.tasks[0]
  assert.equal(result.taskId, id)
  assert.equal(result.claimedBy, 'win')
  assert.equal(result.result, request.input.message)
  const artifact = await call('/' + id + '/artifact?authority=' + authorityId)
  assert.equal(artifact.data.toString(), request.input.message)
  assert.equal(createHash('sha256').update(artifact.data).digest('hex'), result.files[0].sha256)
  assert.equal((await call('/' + id + '/artifact?authority=' + authorityId, undefined, 'untrusted')).status, 401)
  assert.deepEqual(await recovered.step(), { idle: true })
  const next = await call('/dispatch', { ...request, idempotencyKey: randomUUID() })
  assert.equal((await call('/' + next.data.task.taskId + '/cancel', { authorityId })).data.task.status, 'cancelled')
  assert.deepEqual(await recovered.step(), { idle: true })
})

test('expiry fences the old attempt, a recipe does not replay, and revoked devices cannot claim', async () => {
  let now = 100_000
  const db = openTaskStore(':memory:', { clock: () => now })
  try {
    const win = db.enroll({ id: 'win' })
    const newTask = (kind, input) => db.submit({ idempotencyKey: randomUUID(), kind, input, target: 'win', title: 'test' }).task.taskId
    const request = { ...win, recipes: ['system-info'] }
    const first = newTask('echo', { message: 'safe to repeat' })
    const old = db.claim(request)
    assert.equal(old.taskId, first)
    now += 45_001
    const current = db.claim(request)
    assert.equal(current.taskId, first)
    assert.notEqual(old.lease, current.lease)
    assert.throws(() => db.finish({ ...request, ...old, ok: true, result: 'old' }), { code: 'STALE_ATTEMPT' })
    const receipt = { ...request, ...current, ok: true, result: 'new' }
    assert.equal(db.finish(receipt).result, 'new')
    assert.equal(db.finish(receipt).result, 'new')
    const side = newTask('recipe', { recipe: 'system-info' })
    assert.equal(db.claim(request).taskId, side)
    now += 45_001
    assert.equal(db.claim(request), null)
    assert.equal(db.read(side).status, 'outcome-unknown')
    const waiting = newTask('echo', { message: 'offline' })
    assert.equal(db.revoke('win').revoked, true)
    assert.equal(db.read(waiting).status, 'cancelled')
    assert.throws(() => db.claim(request), { code: 'DEVICE_AUTH_REQUIRED' })
  } finally { db.close() }
})
