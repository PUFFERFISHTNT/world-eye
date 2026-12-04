import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openTaskStore } from '../src/dispatch/collab-tasks.mjs'
import { makeTaskAgent } from '../src/dispatch/collab-agent.mjs'

test('VPS HTTP: loopback auth, separate device credential, persisted delivery and attachment', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'world-eye-server-test-'))
  const key = randomBytes(32).toString('base64url')
  const keyFile = join(root, 'owner.key')
  await writeFile(keyFile, key, { mode: 0o600 })
  const db = openTaskStore(join(root, 'state', 'dispatch.sqlite'))
  const authorityId = db.authorityId
  const device = db.enroll({ id: 'vps-test', label: 'Linux VPS' })
  db.close()
  let child, finished, origin
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    if (finished) await finished
    await rm(root, { recursive: true, force: true })
  })
  await start()
  const taskPath = '/.dsh-mesh/v1/tasks'
  const request = (route, { token = key, body, method } = {}) => fetch(origin + route, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { authorization: token ? 'Bearer ' + token : '', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  assert.equal((await request('/api/health', { token: '' })).status, 200)
  assert.equal((await request('/api/devices?token=' + key, { token: '' })).status, 401)
  assert.equal((await request(taskPath + '/targets', { token: device.token })).status, 401)
  assert.equal((await request('/api/devices/register', { body: [] })).status, 400)
  assert.equal((await request('/api/devices/register', { body: { id: '../outside' } })).status, 400)
  const targets = await request(taskPath + '/targets')
  assert.equal(targets.status, 200)
  assert.equal((await targets.json()).authorityId, authorityId)
  const form = {
    authorityId, idempotencyKey: randomUUID(), target: device.id,
    title: 'Linux delivery', kind: 'echo', input: { message: 'test-result' },
  }
  const created = await request(taskPath + '/dispatch', { body: form })
  assert.equal(created.status, 201)
  const { task: { taskId } } = await created.json()
  const duplicate = await request(taskPath + '/dispatch', { body: form })
  assert.equal(duplicate.status, 200)
  assert.equal((await duplicate.json()).task.taskId, taskId)
  child.kill()
  await finished
  await start()
  const agent = makeTaskAgent({ ...device, authorityId, url: origin }, { outbox: join(root, 'outbox') })
  assert.deepEqual(await agent.step(), { done: taskId })
  const response = await request(taskPath + '/' + taskId + '?authority=' + authorityId)
  assert.equal(response.status, 200)
  const { task } = await response.json()
  assert.equal(task.status, 'done')
  assert.equal(task.claimedBy, device.id)
  const path = taskPath + '/' + taskId + '/artifact?authority=' + authorityId
  assert.equal((await request(path, { token: device.token })).status, 401)
  const file = await request(path)
  assert.equal(file.status, 200)
  const buffer = Buffer.from(await file.arrayBuffer())
  assert.equal(buffer.toString(), 'test-result')
  assert.equal(createHash('sha256').update(buffer).digest('hex'), task.files[0].sha256)

  async function start() {
    const env = { ...process.env, WORLD_EYE_DISPATCH: '1' }
    delete env.WORLD_EYE_TOKEN
    child = spawn(process.execPath, [new URL('../src/server.mjs', import.meta.url).pathname,
      '--host', '127.0.0.1', '--port', '0', '--data', root, '--token-file', keyFile],
    { env, stdio: ['ignore', 'pipe', 'pipe'] })
    finished = once(child, 'exit')
    const result = await new Promise((resolve, reject) => {
      let output = ''
      const timer = setTimeout(() => reject(new Error('VPS server did not start')), 5000)
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('VPS server exited: ' + code)) })
      child.stdout.setEncoding('utf8').on('data', (text) => {
        output += text
        const match = output.match(/http:\/\/127\.0\.0\.1:(\d+) /)
        if (match) { clearTimeout(timer); resolve('http://127.0.0.1:' + match[1]) }
      })
    })
    if (typeof result !== 'string') throw new Error('bad origin')
    origin = result
  }
})
