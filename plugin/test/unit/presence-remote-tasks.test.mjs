import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeTaskAgent } from '../../lib/collab-agent.mjs'
import { AGENT_PREFIX, makeTaskHttp, replyJson } from '../../lib/collab-task-http.mjs'
import { makeShiftTaskHttp, shiftTaskPath } from '../../lib/collab-shift-task-http.mjs'
import { openTaskStore } from '../../lib/collab-tasks.mjs'
import { attachHttpRoutes } from '../../lib/host/http-routes.mjs'
import { presenceAlertsPath } from '../../lib/host/presence-alerts.mjs'
import { presenceHistoryPath } from '../../lib/host/presence-history.mjs'
import { beginPresenceRun, finishPresenceRun, requestPresenceStop } from '../../lib/host/presence-mailbox.mjs'
import { modelShiftTasks, presenceTasksPath } from '../../lib/host/presence-tasks.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const config = (root, name, value) => writeFile(join(root, 'state', name + '.json'),
  JSON.stringify({ version: 1, ...value }), { mode: 0o600 })

async function listen(t, server, scheme) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return `${scheme}://127.0.0.1:${server.address().port}`
}

test('separate Tide host and task authority enforce review, receive an executor result, and fence a stopped proposal', async t => {
  const tlsRoot = process.env.WORLD_EYE_TEST_PRESENCE_CA_DIR
  if (!tlsRoot) {
    const fixture = await mkdtemp(join(tmpdir(), 'world-eye-remote-task-ca-'))
    t.after(() => rm(fixture, { recursive: true, force: true }))
    const certPath = join(fixture, 'test.crt')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(fixture, 'test.key'), '-out', certPath], { stdio: 'ignore' })

    // Node 22.13 supports a private CA at startup; the dynamic TLS setter
    // arrived later on its release line. Keep verification on in both cases.
    const env = { ...process.env, NODE_EXTRA_CA_CERTS: certPath, WORLD_EYE_TEST_PRESENCE_CA_DIR: fixture }
    delete env.NODE_TEST_CONTEXT
    try {
      execFileSync(process.execPath, ['--test', fileURLToPath(import.meta.url)], { env, encoding: 'utf8', timeout: 30_000 })
    } catch (error) {
      throw new Error('Loopback TLS fixture failed:\n' + (error.stdout || error.message), { cause: error })
    }
    return
  }

  const root = await mkdtemp(join(tmpdir(), 'world-eye-remote-task-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const worldRoot = join(root, 'world'), ownerRoot = join(root, 'paired'), serverRoot = join(root, 'authority')
  for (const path of [worldRoot, ownerRoot, serverRoot]) await mkdir(join(path, 'state'), { recursive: true })
  const workspaceId = randomBytes(16).toString('hex')
  const binding = { worldRoot, workspaceId, nativeMode: true, appText: true }
  await config(ownerRoot, 'presence-history', binding)
  await config(worldRoot, 'tide-attendant', { workspaceId, mode: 'native' })
  const historic = beginPresenceRun(binding, { kind: 'present', at: Date.now() - 2000 })
  assert.ok(finishPresenceRun(binding, historic, 'done'))
  const shift = beginPresenceRun(binding, { kind: 'present', at: Date.now() })
  const store = openTaskStore(join(serverRoot, 'state', 'dispatch.sqlite'))
  t.after(() => store.close())
  const authorityId = store.authorityId
  const proposalToken = randomBytes(32).toString('base64url'), ownerToken = randomBytes(32).toString('base64url')
  const credentials = { version: 1, workspaceId, authorityId, proposalHash: hash(proposalToken), ownerHash: hash(ownerToken) }
  const shiftHttp = makeShiftTaskHttp(store, credentials)
  const agentHttp = makeTaskHttp({ store: () => store })
  const [cert, key] = await Promise.all([readFile(join(tlsRoot, 'test.crt')), readFile(join(tlsRoot, 'test.key'))])
  let intercept
  const origin = await listen(t, createHttpsServer({ key, cert }, async (req, res) => {
    if (req.url.startsWith(AGENT_PREFIX + '/')) return agentHttp(req, res, req.url)
    const current = intercept
    if (current && await current(req, res)) return
    return shiftHttp(req, res)
  }), 'https')
  const remote = { origin, workspaceId, authorityId, proposalToken }
  await config(worldRoot, 'tide-task-authority', remote)
  await config(ownerRoot, 'tide-task-review', { origin, workspaceId, authorityId, ownerToken })
  // A decoy local authority exists. It must never be used with a VPS binding.
  const decoy = openTaskStore(join(worldRoot, 'state', 'dispatch.sqlite'))
  decoy.enroll({ id: 'decoy' })
  t.after(() => decoy.close())
  let route
  attachHttpRoutes({ cfg: () => ({}), world: { root: ownerRoot, logLine() {} }, ctx: {
    webServer: { register: spec => { if (spec.path === '/api/world-eye') route = spec.handler } },
    connection: { requestRejection: req => req.headers.origin ? 403 : req.headers.cookie === 'fixture-owner' ? undefined : 401 },
  } })
  const host = await listen(t, createServer((req, res) => route(req, res)), 'http')
  const headers = { cookie: 'fixture-owner', 'content-type': 'application/json' }
  const send = (body, query = {}, auth = headers) => fetch(host + presenceTasksPath + '?' + new URLSearchParams({
    workspace: workspaceId, run: shift.id, authority: authorityId, ...query,
  }), { method: body ? 'POST' : 'GET', headers: auth, body: body && JSON.stringify(body) })
  const alerts = (after = 0) => fetch(host + presenceAlertsPath + '?' + new URLSearchParams({
    workspace: workspaceId, authority: authorityId, tasks: after,
  }), { headers }).then(res => res.json())
  const authority = (token, args) => fetch(origin + shiftTaskPath, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ workspaceId, authorityId, runId: shift.id, ...args }),
  })
  const device = store.enroll({ id: 'registered-vps' })
  const agent = makeTaskAgent({ ...device, url: origin, authorityId, recipes: { 'system-info': true } },
    { outbox: join(serverRoot, 'agent.outbox') })
  assert.deepEqual(await agent.step(), { idle: true })
  assert.equal((await (await fetch(host + presenceHistoryPath + '?run=' + shift.id, { headers })).json()).appTasks, true)
  assert.equal((await send(null, { authority: decoy.authorityId })).status, 409)
  assert.equal((await send(null, {}, {})).status, 401)
  assert.equal((await authority(device.token, { action: 'list' })).status, 401)
  assert.equal((await authority(proposalToken, { action: 'list', workspaceId: 'b'.repeat(32) })).status, 403)
  assert.equal((await authority(proposalToken, { action: 'list', authorityId: decoy.authorityId })).status, 409)
  const model = args => modelShiftTasks(binding, shift.id, shift.attempt, args)
  const list = await model({ action: 'list' })
  assert.deepEqual(list.targets.map(target => target.id), ['registered-vps'])
  const target = list.targets[0]
  const proposal = { action: 'propose', operationId: 'inspect-system', recipe: 'system-info',
    target: target.id, platform: target.platform, generation: target.generation, title: '系统信息', reason: '只读检查' }
  assert.equal((await model({ ...proposal, generation: 'f'.repeat(32), operationId: 'wrong-generation' })).error, 'TARGET_REPLACED')
  const pending = await model(proposal)
  assert.equal(pending.created, true, JSON.stringify(pending))
  assert.equal(pending.task.status, 'awaiting-review')
  const taskId = pending.task.taskId
  const review = { action: 'review', taskId, decision: 'approve' }
  assert.deepEqual(await model(proposal), { created: false, task: pending.task })
  assert.equal((await model({ ...proposal, title: 'changed' })).error, 'IDEMPOTENCY_CONFLICT')
  assert.equal(await model(review), null)
  assert.equal((await authority(proposalToken, review)).status, 403)
  assert.equal((await authority(ownerToken, { action: 'publish', taskId })).status, 403)
  assert.equal((await send(review, {}, { ...headers, origin: 'https://test.invalid' })).status, 403)
  assert.equal((await send(review, { run: historic.id })).status, 404)
  assert.deepEqual(await agent.step(), { idle: true })
  const waiting = await alerts()
  assert.deepEqual(waiting.alerts, [{ kind: 'review', seq: waiting.tasks, runId: shift.id, id: taskId }])
  assert.equal((await (await send(review)).json()).task.review.decision, 'approve')
  assert.deepEqual(await agent.step(), { done: taskId })
  const receipt = (await (await send(null, { task: taskId })).json()).task
  assert.equal(receipt.status, 'done')
  assert.equal(JSON.parse(receipt.result).platform, process.platform)
  const attachment = await send(null, { artifact: taskId })
  assert.equal(attachment.status, 200)
  assert.equal(hash(Buffer.from(await attachment.arrayBuffer())), receipt.files[0].sha256)
  assert.equal((await send(null, { artifact: taskId, run: historic.id })).status, 404)
  const completed = await alerts(waiting.tasks)
  assert.deepEqual(completed.alerts.map(item => [item.kind, item.runId, item.id]), [
    ['review-closed', shift.id, taskId], ['task-result', shift.id, taskId],
  ])
  const disallowed = await model({ ...proposal, operationId: 'declined' })
  assert.equal((await (await send({ ...review, taskId: disallowed.task.taskId, decision: 'reject' })).json()).task.status, 'cancelled')
  assert.deepEqual(await agent.step(), { idle: true })

  intercept = (_req, res) => {
    replyJson(res, 200, { ok: true, version: 1, workspaceId, authorityId: decoy.authorityId, runId: shift.id, tasks: [], targets: [] })
    return true
  }
  assert.equal((await send(null)).status, 503)
  assert.equal((await alerts(completed.tasks)).tasks, completed.tasks)
  await config(worldRoot, 'tide-task-authority', { ...remote, origin: origin.replace('https', 'http') })
  assert.equal((await send(null)).status, 503)
  await config(worldRoot, 'tide-task-authority', remote)

  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  intercept = async () => {
    intercept = undefined
    started.resolve()
    await resume.promise
    return false
  }
  const racing = model({ ...proposal, operationId: 'overlaps-stop' })
  await started.promise
  try {
    assert.equal(requestPresenceStop(binding, shift.id).status, 'stop_requested')
  } finally { resume.resolve() }
  assert.deepEqual(await racing, { error: 'SHIFT_CLOSED' })
  assert.equal(await model({ ...proposal, operationId: 'after-stop' }), null)
  const hidden = store.list().find(task => task.status === 'awaiting-review')
  assert.ok(hidden, 'in-flight stage was received')
  assert.equal((await send({ ...review, taskId: hidden.taskId })).status, 404)
  assert.ok((await (await send(null)).json()).tasks.every(task => task.taskId !== hidden.taskId))
  assert.ok((await alerts()).alerts.every(alert => alert.id !== hidden.taskId))
  assert.deepEqual(await agent.step(), { idle: true })
})
