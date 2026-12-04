import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { localTaskAgent } from '../../console/http/local-task-agent.mjs'
import { AGENT_PREFIX, makeTaskHttp } from '../../lib/collab-task-http.mjs'
import { submitShiftTask } from '../../lib/collab-shift-task-http.mjs'
import { openTaskStore } from '../../lib/collab-tasks.mjs'
import { createInstalledTaskAgent } from '../../lib/host/installed-task-agent.mjs'

async function waitFor(read, check) {
  for (let i = 0; i < 120; i++) {
    const observed = await read()
    if (check(observed)) return observed
    await delay(50)
  }
  assert.fail('Task agent did not reach the expected state')
}

async function listen(server, scheme) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return scheme + '://127.0.0.1:' + server.address().port
}

function close(server) {
  return new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
}

test('desktop task permission survives a restart, fences a pause during renew, and cannot silently follow changed credentials',
  { timeout: 30000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'we-installed-task-'))
    const state = join(root, 'state')
    const config = join(state, 'dispatch-agent.json')
    const keyPath = join(root, 'tls.key'), certPath = join(root, 'tls.crt')
    let clockOffset = 0
    const store = openTaskStore(':memory:', { clock: () => Date.now() + clockOffset })
    let agent, center, consoleServer, release
    let renewBlock
    try {
      await mkdir(state, { mode: 0o700 })
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' })
      const key = await readFile(keyPath), cert = await readFile(certPath)
      const agentHttp = makeTaskHttp({ store: () => store })
      const calls = []
      center = createHttpsServer({ key, cert }, async (req, res) => {
        calls.push(req.url)
        if (renewBlock && req.url === AGENT_PREFIX + '/renew') {
          renewBlock.resolve()
          await release.promise
        }
        return agentHttp(req, res, req.url)
      })
      const authority = await listen(center, 'https')
      const fetcher = (url, options) => new Promise((resolve, reject) => {
        const req = httpsRequest(url, { method: options.method, headers: options.headers, signal: options.signal,
          ca: cert, agent: false }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })))
        })
        req.on('error', reject)
        req.end(options.body)
      })
      const boot = () => {
        agent = createInstalledTaskAgent(root, { fetcher })
        agent.startSaved()
      }
      boot()
      consoleServer = createServer((req, res) => localTaskAgent({ bind: '127.0.0.1', agent })(req, res))
      const origin = await listen(consoleServer, 'http')
      const url = origin + '/api/local-task-agent', headers = { 'x-world-eye-local-tasks': '1' }
      const set = (enabled, extra) => fetch(url, { method: 'POST',
        headers: { ...headers, origin, 'content-type': 'application/json', ...extra }, body: JSON.stringify({ enabled }) })
      const status = async () => (await (await fetch(url, { headers })).json()).status
      const writeConfig = async (device, recipes = { 'system-info': true }) => {
        const next = config + '.tmp'
        await writeFile(next, JSON.stringify({ ...device, url: authority, authorityId: store.authorityId, recipes }), { mode: 0o600, flag: 'wx' })
        await rename(next, config)
      }
      assert.equal((await status()).state, 'unconfigured')
      assert.equal((await set(true)).status, 409)
      const device = store.enroll({ id: 'desktop' })
      await writeConfig(device)
      assert.equal((await status()).state, 'paused')
      assert.equal((await fetch(url)).status, 403)
      assert.equal((await set(true, { origin: 'https://elsewhere.invalid' })).status, 403)
      assert.equal((await set(true, { 'x-forwarded-port': '80' })).status, 403)
      assert.equal((await set('true')).status, 400)
      assert.deepEqual(calls, [])
      const setOnline = await set(true)
      assert.equal(setOnline.status, 200)
      const online = await waitFor(status, value => value.state === 'online')
      assert.deepEqual(Object.keys(online).sort(), ['deviceId', 'enabled', 'lastContact', 'recipes', 'state'])
      assert.equal(online.deviceId, 'desktop')
      assert.deepEqual(online.recipes, ['system-info'])
      assert.equal(store.devices()[0].online, true)
      assert.deepEqual(store.devices()[0].capabilities, ['echo', 'recipe:system-info'])
      const submit = () => store.submit({ idempotencyKey: randomUUID(), kind: 'recipe', target: device.id,
        title: 'Read system information', input: { recipe: 'system-info' } }).task.taskId
      const resultId = submit()
      const result = await waitFor(() => store.read(resultId), r => r.status === 'done')
      assert.deepEqual(JSON.parse(result.result), { platform: process.platform, architecture: process.arch, node: process.versions.node })
      assert.equal(store.artifact(resultId).bytes.toString(), result.result)

      // Saved permission should boot without another browser action.
      await agent.close()
      boot()
      await waitFor(status, value => value.state === 'online')
      renewBlock = Promise.withResolvers()
      release = Promise.withResolvers()
      const pausedId = submit()
      await renewBlock.promise
      assert.equal((await set(false)).status, 200)
      release.resolve()
      await waitFor(status, value => value.state === 'paused')
      renewBlock = null
      assert.equal(store.read(pausedId).status, 'running')
      assert.equal(calls.filter(path => path === AGENT_PREFIX + '/finish').length, 1)
      await agent.close()
      clockOffset += 60_000
      assert.equal(store.read(pausedId).status, 'outcome-unknown')
      boot()
      assert.equal((await status()).state, 'paused')
      assert.equal((await set(true)).status, 200)
      await waitFor(status, value => value.state === 'online')

      // This is a new local capability: old consent must neither advertise nor
      // execute it. The chat proposal also needs separate approval.
      const scope = { workspaceId: 'a'.repeat(32), runId: 'b'.repeat(32) }
      const proposeDisk = () => submitShiftTask(store, scope, {
        target: device.id, platform: process.platform,
        generation: store.observedDevices()[0].generation,
        idempotencyKey: randomUUID(), title: 'Read available disk space', recipe: 'disk-space',
      }, { reviewReason: 'Read only the local agent volume' }).task.taskId
      assert.throws(proposeDisk, { status: 409, code: 'TARGET_NOT_READY' })
      await agent.close()
      await writeConfig(device, { 'system-info': true, 'disk-space': true })
      boot()
      assert.equal((await status()).state, 'paused')
      assert.equal((await set(true)).status, 200)
      const diskOnline = await waitFor(status, value => value.state === 'online')
      assert.deepEqual(diskOnline.recipes, ['system-info', 'disk-space'])
      assert.ok(store.devices()[0].capabilities.includes('recipe:disk-space'))
      const diskId = proposeDisk()
      assert.equal(store.read(diskId).status, 'awaiting-review')
      const starts = calls.filter(path => path === AGENT_PREFIX + '/renew').length
      const nextPoll = calls.filter(path => path === AGENT_PREFIX + '/claim').length + 1
      await waitFor(() => calls.filter(path => path === AGENT_PREFIX + '/claim').length, count => count >= nextPoll)
      assert.equal(store.read(diskId).status, 'awaiting-review')
      assert.equal(calls.filter(path => path === AGENT_PREFIX + '/renew').length, starts)
      store.reviewShiftTask(diskId, scope, 'approve')
      const disk = await waitFor(() => store.read(diskId), result => result.status === 'done')
      const values = JSON.parse(disk.result)
      const volume = await statfs(state, { bigint: true })
      assert.deepEqual(Object.keys(values).sort(), ['availableBytes', 'totalBytes', 'volume'])
      assert.equal(values.volume, 'task-agent-data')
      assert.equal(BigInt(values.totalBytes), volume.bsize * volume.blocks)
      assert.ok(BigInt(values.availableBytes) >= 0n && BigInt(values.availableBytes) <= BigInt(values.totalBytes))
      assert.equal(store.artifact(diskId, scope).bytes.toString(), disk.result)

      const replacement = store.enroll({ id: 'replacement' })
      await writeConfig(replacement)
      await agent.close()
      boot()
      assert.equal((await status()).state, 'paused')
      assert.equal(store.devices().find(d => d.id === replacement.id).online, false)
      assert.equal((await set(true)).status, 200)
      await waitFor(status, value => value.state === 'online')
      store.revoke(replacement.id)
      await waitFor(status, value => value.state === 'revoked')
    } finally {
      release?.resolve()
      await agent?.close()
      if (consoleServer) await close(consoleServer)
      if (center) await close(center)
      store.close()
      await rm(root, { recursive: true, force: true })
    }
  })
