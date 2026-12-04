import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openTaskStore } from '../../lib/collab-tasks.mjs'
import { AGENT_PREFIX, makeTaskHttp } from '../../lib/collab-task-http.mjs'
import { makeTaskAgent } from '../../lib/collab-agent.mjs'
import { attachHttpRoutes } from '../../lib/host/http-routes.mjs'
import { beginPresenceRun, finishPresenceRun, requestPresenceStop } from '../../lib/host/presence-mailbox.mjs'
import { registerTideReply, routeTideTools, tideReplyRouter, tideSession } from '../../lib/host/presence-attendant.mjs'
import { presenceHistoryPath } from '../../lib/host/presence-history.mjs'
import { presenceTasksPath } from '../../lib/host/presence-tasks.mjs'
import { presenceAlertsPath } from '../../lib/host/presence-alerts.mjs'

test('workbench dispatch stays in its original shift after a real agent runs and the owner reconnects', async t => {
  const worldRoot = await mkdtemp(join(tmpdir(), 'tide-dispatch-'))
  t.after(() => rm(worldRoot, { recursive: true, force: true }))
  await mkdir(join(worldRoot, 'state'))
  const config = (name, value) => writeFile(join(worldRoot, 'state', name + '.json'), JSON.stringify(value), { mode: 0o600 })
  const workspaceId = 'a'.repeat(32)
  const binding = { worldRoot, workspaceId, appText: true, nativeMode: true }
  await config('presence-history', { version: 1, ...binding })
  await config('tide-attendant', { version: 1, workspaceId, mode: 'native' })
  const first = beginPresenceRun(binding, { kind: 'present', at: Date.now() - 500 })
  assert.ok(finishPresenceRun(binding, first, 'done'))
  const run = { kind: 'away', at: Date.now() }
  const shift = beginPresenceRun(binding, run)
  const disk = join(worldRoot, 'state', 'dispatch.sqlite')
  let store = openTaskStore(disk)
  t.after(() => store.close())
  const authority = store.authorityId
  const credential = store.enroll({ id: 'local-worker' })
  let handler, revoked = false
  attachHttpRoutes({ cfg: () => ({}), world: { root: worldRoot, logLine() {} }, ctx: {
    webServer: { register: route => { if (route.path === '/api/world-eye') handler = route.handler } },
    connection: { requestRejection: req => req.headers.origin ? 403 :
      req.headers.cookie === 'fixture-owner' && !revoked ? undefined : 401 },
  } })
  const agentHttp = makeTaskHttp({ store: () => store })
  const server = createServer((req, res) => req.url.startsWith(AGENT_PREFIX + '/')
    ? agentHttp(req, res, req.url) : handler(req, res)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const url = 'http://127.0.0.1:' + server.address().port
  const agent = makeTaskAgent({ ...credential, url, authorityId: authority, recipes: { 'system-info': true } },
    { outbox: join(worldRoot, 'worker.outbox') })
  assert.deepEqual(await agent.step(), { idle: true })
  const headers = { cookie: 'fixture-owner', 'content-type': 'application/json' }
  const call = (body, query = {}, auth = headers) => fetch(url + presenceTasksPath + '?' + new URLSearchParams({
    workspace: workspaceId, run: shift.id, authority, ...query,
  }), { method: body ? 'POST' : 'GET', headers: auth, body: body ? JSON.stringify(body) : undefined })
  const alerts = (query = {}, auth = headers) => fetch(url + presenceAlertsPath + '?' + new URLSearchParams({
    workspace: workspaceId, authority, ...query,
  }), { headers: auth })
  const capability = await fetch(url + presenceHistoryPath + '?run=' + shift.id, { headers })
  assert.equal((await capability.json()).appTasks, true)
  const unloaded = await fetch(url + presenceHistoryPath, { headers })
  assert.equal((await unloaded.json()).appTasks, undefined)
  const list = await (await call()).json()
  const [target] = list.targets
  assert.deepEqual(list.tasks, [])
  assert.ok(target.capabilities.includes('recipe:system-info'))
  const fixture = { action: 'submit', idempotencyKey: randomUUID(), target: target.id,
    platform: target.platform, generation: target.generation, title: '原班测试', recipe: 'system-info' }
  assert.equal((await call(fixture, {}, { 'content-type': 'application/json' })).status, 401)
  assert.equal((await call(fixture, {}, { ...headers, origin: 'https://blocked.invalid' })).status, 403)
  assert.equal((await call(fixture, { workspace: 'b'.repeat(32) })).status, 404)
  assert.equal((await call(fixture, { authority: randomUUID() })).status, 409)
  const created = await call(fixture)
  assert.equal(created.status, 201)
  const id = (await created.json()).task.taskId
  assert.equal((await call(fixture, { run: first.id })).status, 409)
  assert.deepEqual((await (await call(null, { run: first.id })).json()).tasks, [])
  assert.equal((await call({ action: 'cancel', taskId: id }, { run: first.id })).status, 404)
  assert.deepEqual(await agent.step(), { done: id })
  // Close the executor's store and reopen it from disk before comparing receipts.
  store.close()
  store = openTaskStore(disk)
  assert.equal(store.authorityId, authority)
  const replay = await call(fixture)
  assert.equal(replay.status, 200)
  const receipt = (await replay.json()).task
  assert.equal(receipt.taskId, id)
  assert.equal(receipt.status, 'done')
  assert.equal(JSON.parse(receipt.result).platform, process.platform)
  assert.deepEqual((await (await call()).json()).tasks, [receipt])
  const download = await call(null, { artifact: id })
  assert.equal(download.status, 200)
  assert.equal(createHash('sha256').update(Buffer.from(await download.arrayBuffer())).digest('hex'), receipt.files[0].sha256)
  assert.equal((await call(null, { run: first.id, artifact: id })).status, 404)
  const pending = (await (await call({ ...fixture, idempotencyKey: randomUUID() })).json()).task
  assert.equal((await (await call({ action: 'cancel', taskId: pending.taskId })).json()).task.status, 'cancelled')
  assert.deepEqual(await agent.step(), { idle: true })

  const env = { DSH_WORLD_EYE_SESSION_ID: new Date(run.at).toISOString(), WORLD_EYE_TIDE_ATTEMPT: shift.attempt }
  const tools = new Map()
  const session = tideSession(worldRoot, run.kind, env)
  const tool = routeTideTools(spec => tools.set(spec.name, spec.execute), tideReplyRouter(session, env))
  registerTideReply(tool, session, env)
  tool({ name: 'eye_sync', execute: () => assert.fail('native shift reached legacy dispatch') })
  assert.equal((await tools.get('eye_sync')({ action: 'dispatch-create' })).error, 'tide_use_task_review')
  const model = tools.get('eye_tide_task')
  assert.deepEqual((await model({ action: 'list' })).targets, list.targets)
  const proposal = { ...fixture, action: 'propose', operationId: 'proposal_1', reason: '要核对运行环境' }
  delete proposal.idempotencyKey
  const firstProposal = await model(proposal)
  assert.equal(firstProposal.ok, true)
  assert.equal(firstProposal.created, true)
  const reviewId = firstProposal.task.taskId
  assert.equal(firstProposal.task.status, 'awaiting-review')
  assert.deepEqual(firstProposal.task.review, {
    reason: proposal.reason, platform: target.platform, recipe: fixture.recipe, decision: null, decidedAt: null,
  })
  assert.deepEqual((await model(proposal)).task, firstProposal.task)
  const waiting = await (await alerts()).json()
  assert.deepEqual(waiting.alerts, [
    { seq: 1, kind: 'task-result', runId: shift.id, id },
    { seq: 2, kind: 'review', runId: shift.id, id: reviewId },
  ])
  assert.deepEqual((await (await call(null, { task: reviewId })).json()).task, firstProposal.task)
  assert.equal((await call(null, { task: reviewId, run: first.id })).status, 404)
  assert.equal((await call(null, { task: reviewId, authority: randomUUID() })).status, 409)
  assert.equal((await model({ ...proposal, title: '不一样' })).error, 'IDEMPOTENCY_CONFLICT')
  assert.equal((await model({ action: 'approve', taskId: reviewId })).ok, false)
  assert.deepEqual(await agent.step(), { idle: true })
  const review = { action: 'review', taskId: reviewId, decision: 'approve' }
  assert.equal((await call(review, {}, { 'content-type': 'application/json' })).status, 401)
  assert.equal((await call(review, {}, { ...headers, origin: 'https://blocked.invalid' })).status, 403)
  assert.equal((await call(review, { run: first.id })).status, 404)
  assert.equal((await call(review, { authority: randomUUID() })).status, 409)
  assert.equal((await call({ action: 'cancel', taskId: reviewId })).status, 409)
  assert.deepEqual((await (await call()).json()).tasks.find(t => t.taskId === reviewId), firstProposal.task)
  const approval = (await (await call(review)).json()).task
  assert.equal(approval.status, 'queued')
  assert.equal(approval.review.decision, 'approve')
  assert.ok(approval.review.decidedAt > 0)
  assert.deepEqual(await agent.step(), { done: reviewId })
  store.close()
  store = openTaskStore(disk)
  const after = (await (await call(review)).json()).task
  assert.equal(after.taskId, reviewId)
  assert.equal(after.status, 'done')
  assert.equal(after.review.decidedAt, approval.review.decidedAt)
  const reconnect = await (await alerts({ tasks: waiting.tasks })).json()
  assert.deepEqual(reconnect.alerts, [
    { seq: 3, kind: 'review-closed', runId: shift.id, id: reviewId },
    { seq: 4, kind: 'task-result', runId: shift.id, id: reviewId },
  ])
  const rotatedAuthority = await (await alerts({ authority: randomUUID(), tasks: 991 })).json()
  assert.equal(rotatedAuthority.authorityId, authority)
  assert.equal(rotatedAuthority.tasks, reconnect.tasks)
  assert.ok(rotatedAuthority.alerts.every(x => x.kind !== 'review'))
  assert.equal((await call({ ...review, decision: 'reject' })).status, 409)
  const rejectable = (await model({ ...proposal, operationId: 'proposal_2' })).task
  const reject = { ...review, taskId: rejectable.taskId, decision: 'reject' }
  const refused = (await (await call(reject)).json()).task
  assert.equal(refused.status, 'cancelled')
  assert.equal(refused.review.decision, 'reject')
  assert.deepEqual((await (await call(reject)).json()).task, refused)
  assert.deepEqual(await agent.step(), { idle: true })
  const rotated = (await model({ ...proposal, operationId: 'proposal_3' })).task
  const impostor = tideSession(worldRoot, run.kind, { ...env, WORLD_EYE_TIDE_ATTEMPT: randomUUID() })
  assert.equal(impostor.task({ action: 'list' }), null)
  assert.equal(requestPresenceStop(binding, shift.id).status, 'stop_requested')
  assert.equal((await model({ ...proposal, operationId: 'after-stop' })).ok, false)

  const replacement = store.enroll({ id: target.id })
  assert.equal((await call({ ...review, taskId: rotated.taskId })).status, 409)
  assert.equal((await (await call()).json()).tasks.find(t => t.taskId === rotated.taskId).result, 'DEVICE_REPLACED')
  assert.equal((await call({ ...fixture, idempotencyKey: randomUUID() })).status, 409)
  await assert.rejects(agent.step(), { status: 401 })
  store.revoke(replacement.id)
  assert.deepEqual((await (await call()).json()).targets, [])
  assert.equal((await call({ ...fixture, idempotencyKey: randomUUID() })).status, 404)
  const caughtUp = await (await alerts({ tasks: reconnect.tasks })).json()
  assert.deepEqual(caughtUp.alerts.map(({ kind, id }) => [kind, id]), [
    ['review-closed', rejectable.taskId], ['review-closed', rotated.taskId],
  ])
  assert.ok(caughtUp.tasks > reconnect.tasks)
  revoked = true
  assert.equal((await alerts()).status, 401)
  assert.equal((await call(review)).status, 401)
  assert.equal((await call(null, { artifact: id })).status, 401)
  assert.equal((await call(fixture)).status, 401)
})

test('an expired review is withdrawn even if nobody looked at the shift or ran the executor', t => {
  let now = 100_000
  const store = openTaskStore(':memory:', { clock: () => now })
  t.after(() => store.close())
  const { id: target, token } = store.enroll({ id: 'test-worker' })
  store.claim({ id: target, token, platform: 'darwin' })
  const [device] = store.observedDevices()
  const shift = { workspaceId: 'a'.repeat(32), runId: 'b'.repeat(32) }
  const { task } = store.submit({ idempotencyKey: randomUUID(), kind: 'echo', target, title: 'Review',
    input: { message: 'Test' } }, {
    shift, readyPlatform: device.platform, readyGeneration: device.generation, reviewReason: 'Review',
  })
  const first = store.shiftAlerts(shift.workspaceId, 0, 1)
  assert.equal(first.items[0].id, task.taskId)
  now += 24 * 60 * 60 * 1000 + 1
  assert.deepEqual(store.shiftAlerts(shift.workspaceId, 0, 1), { cursor: first.cursor, more: true, items: [] })
  assert.deepEqual(store.shiftAlerts(shift.workspaceId, first.cursor, 1), { cursor: first.cursor + 1, more: false,
    items: [{ seq: first.cursor + 1, kind: 'review-closed', runId: shift.runId, id: task.taskId }] })
  assert.deepEqual(store.shiftAlerts('c'.repeat(32), 0, 1), { cursor: 0, more: false, items: [] })
})
