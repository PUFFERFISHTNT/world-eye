import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attachHttpRoutes } from '../../lib/host/http-routes.mjs'
import { presenceDocumentsPath, presenceHistoryPath } from '../../lib/host/presence-history.mjs'
import { beginPresenceRun, finishPresenceRun, requestPresenceStop } from '../../lib/host/presence-mailbox.mjs'
import { registerTideReply, tideSession } from '../../lib/host/presence-attendant.mjs'

test('two paired clients and the active persona preserve shift documents, reject stale writes, and keep exact versions', async t => {
  const worldRoot = await mkdtemp(join(tmpdir(), 'tide-document-fixture-'))
  t.after(() => rm(worldRoot, { force: true, recursive: true }))
  await mkdir(join(worldRoot, 'state'))
  const workspaceId = 'a'.repeat(32)
  const binding = { worldRoot, workspaceId, appText: true, nativeMode: true }
  const config = (name, value) => writeFile(join(worldRoot, 'state', name + '.json'), JSON.stringify(value), { mode: 0o600 })
  await Promise.all([
    config('tide-attendant', { version: 1, workspaceId, mode: 'native' }),
    config('presence-history', { version: 1, ...binding }),
  ])
  const earlier = { kind: 'present', at: Date.now() - 100 }
  const first = beginPresenceRun(binding, earlier)
  assert.ok(finishPresenceRun(binding, first, 'done'))
  const run = { kind: 'away', at: Date.now() }
  const shift = beginPresenceRun(binding, run)
  const env = { WORLD_EYE_TIDE_ATTEMPT: shift.attempt, DSH_WORLD_EYE_SESSION_ID: new Date(run.at).toISOString() }
  const tools = new Map()
  registerTideReply(spec => tools.set(spec.name, spec.execute), tideSession(worldRoot, 'away', env), env)
  const persona = tools.get('eye_tide_document')
  const revoked = new Set()
  const peers = new Set(['phone-a', 'tablet-b'])
  const start = async () => {
    let handler
    attachHttpRoutes({ cfg: () => ({}), world: { root: worldRoot, logLine() {} }, ctx: {
      webServer: { register: route => { if (route.path === '/api/world-eye') handler = route.handler } },
      connection: { requestRejection: req => req.headers.origin ? 403 :
        peers.has(req.headers.cookie) && !revoked.has(req.headers.cookie) ? undefined : 401 },
    } })
    const server = createServer(handler).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const close = () => new Promise(done => { server.close(done); server.closeAllConnections() })
    t.after(close)
    return { url: `http://127.0.0.1:${server.address().port}`, close }
  }
  let server = await start()
  const get = (fields = {}, cookie = 'phone-a') => fetch(server.url + presenceDocumentsPath + '?' + new URLSearchParams({
    workspace: workspaceId, run: shift.id, ...fields,
  }), { headers: { cookie } })
  const post = (input, cookie = 'phone-a', headers = {}) => fetch(server.url + presenceDocumentsPath, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ workspaceId, runId: shift.id, ...input }),
  })
  const op = n => n.toString(16).padStart(32, '0')
  const create = { requestId: op(1), baseRevision: 0, title: '本班计划', body: '执行前的记录' }
  assert.equal((await get({}, '')).status, 401)
  assert.equal((await post(create, '')).status, 401)
  assert.equal((await post(create, 'phone-a', { origin: 'https://blocked.invalid' })).status, 403)
  assert.equal((await post({ ...create, runId: op(901) })).status, 404)
  assert.equal((await post({ ...create, workspaceId: op(900) })).status, 409)
  assert.equal((await post({ ...create, title: 'a\ninvalid' })).status, 400)
  assert.equal((await post({ ...create, body: 'x'.repeat(24_001) })).status, 400)
  const snapshot = await fetch(server.url + presenceHistoryPath + '?run=' + shift.id, { headers: { cookie: 'phone-a' } })
  assert.equal((await snapshot.json()).appDocuments, true) // useful before any messages arrive
  assert.deepEqual((await (await get()).json()).documents, [])
  const response = await post(create)
  assert.equal(response.status, 201)
  const { document: v1 } = await response.json()
  assert.equal(v1.author, 'owner')
  assert.equal(v1.runId, shift.id)
  assert.equal(v1.revision, 1)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await get({ run: first.id, document: v1.id })).status, 404)
  assert.equal((await get({ workspace: op(900), document: v1.id })).status, 409)
  assert.equal((await get({ document: v1.id, revision: '1', before: '2' })).status, 400)
  assert.deepEqual((await (await get({}, 'tablet-b')).json()).documents.map(doc => doc.id), [v1.id])
  const current = await persona({ action: 'read', documentId: v1.id })
  assert.deepEqual({ ...current.document }, v1)
  const badEnv = { ...env, WORLD_EYE_TIDE_ATTEMPT: first.attempt }
  assert.equal(tideSession(worldRoot, 'away', badEnv).document({ action: 'list' }), null)
  const ownDoc = await persona({ action: 'save', revision: 0, operationId: 'run-brief', title: '汐的交接', body: '主动记录' })
  assert.equal(ownDoc.ok, true)
  assert.equal(ownDoc.document.author, 'persona')
  assert.equal((await persona({
    action: 'save', revision: 0, operationId: 'run-brief', title: '汐的交接', body: '主动记录',
  })).document.id, ownDoc.document.id)
  const edits = [
    { requestId: op(2), documentId: v1.id, baseRevision: 1, title: v1.title, body: '来自手机的更新' },
    { requestId: op(3), documentId: v1.id, baseRevision: 1, title: v1.title, body: '来自平板的更新' },
  ]
  const race = await Promise.all(edits.map((edit, i) => post(edit, i === 0 ? 'phone-a' : 'tablet-b')))
  assert.deepEqual(race.map(r => r.status).sort(), [201, 409])
  const winner = race.findIndex(r => r.status === 201)
  const v2 = (await race[winner].json()).document
  assert.equal(v2.body, edits[winner].body)
  assert.deepEqual(await race[1 - winner].json(), { ok: false, error: 'presence_document_version_conflict', currentRevision: 2 })
  assert.equal((await persona({
    action: 'save', revision: 1, documentId: v1.id, operationId: 'merge', title: '汇总', body: '旧版',
  })).error, 'version_conflict')
  const v3 = (await persona({
    action: 'save', revision: 2, documentId: v1.id, operationId: 'merge', title: '汇总', body: '保留两端有效内容',
  })).document
  assert.equal(v3.revision, 3)
  await server.close()
  server = await start()
  const retry = await post(edits[winner])
  assert.equal(retry.status, 200)
  assert.deepEqual((await retry.json()).document, v2)
  assert.equal((await post({ ...create, body: '修改过的重试' })).status, 409)
  const latest = await (await get({ document: v1.id }, 'tablet-b')).json()
  assert.deepEqual(latest.document, v3)
  assert.deepEqual(latest.versions.map(row => row.revision), [3, 2, 1])
  assert.deepEqual((await (await get({ document: v1.id, revision: '1' })).json()).document, v1)
  assert.ok(requestPresenceStop(binding, shift.id))
  assert.equal((await persona({ action: 'list' })).ok, false)
  assert.equal((await persona({ action: 'save', revision: 0, operationId: 'late', title: '迟到', body: '' })).ok, false)
  assert.ok(finishPresenceRun(binding, shift, 'stopped'))
  for (let i = 4; i <= 29; i++) {
    assert.equal((await post({ requestId: op(i), documentId: v1.id, baseRevision: i - 1, title: '后续整理', body: String(i) })).status, 201)
  }
  const versions = await (await get({ document: v1.id })).json()
  assert.equal(versions.versions.length, 25)
  assert.equal(versions.next, 5)
  const older = await (await get({ document: v1.id, before: String(versions.next) })).json()
  assert.deepEqual(older.versions.map(row => row.revision), [4, 3, 2, 1])
  assert.equal(older.next, null)
  revoked.add('tablet-b')
  assert.equal((await get({ document: v1.id, revision: '1' }, 'tablet-b')).status, 401)
  assert.equal((await post(create, 'tablet-b')).status, 401)
  assert.equal((await get({ document: v1.id })).status, 200)
})
