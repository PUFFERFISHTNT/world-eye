import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attachHttpRoutes } from '../../lib/host/http-routes.mjs'
import { presenceAttachmentPath, presenceHistoryPath, presenceMessagesPath, presenceStopPath } from '../../lib/host/presence-history.mjs'
import { presenceRunId, requestPresenceStop, writeTideAttendantReady } from '../../lib/host/presence-mailbox.mjs'
import { preparePresenceChild } from '../../lib/host/presence-child.mjs'
import { dispatchTideMessage, formatTideMessage, registerTideReply, tideSession, tideReplyRouter } from '../../lib/host/presence-attendant.mjs'
import { tideFileBytes, tideFileHash } from '../../lib/host/presence-attachments.mjs'
import { presenceAlertsPath } from '../../lib/host/presence-alerts.mjs'

test('Tide Desk shows native shifts, with workspace-bound stop and no legacy projections', async t => {
  const root = await mkdtemp(join(tmpdir(), 'world-eye-presence-'))
  await mkdir(join(root, 'state'), { recursive: true })
  const workspaceId = 'a'.repeat(32)
  const binding = { worldRoot: root, workspaceId, appText: true, nativeMode: true }
  const conf = { version: 1, ...binding, feishuArchive: true, liveStatus: true, chatId: 'oc_test', ownerOpenId: 'ou_test' }
  await Promise.all([
    writeFile(join(root, 'state', 'presence-history.json'), JSON.stringify(conf), { mode: 0o600 }),
    writeFile(join(root, 'state', 'tide-attendant.json'), JSON.stringify({ version: 1, workspaceId, mode: 'native' }), { mode: 0o600 }),
    writeFile(join(root, 'state', 'feishu-inbox.jsonl'), 'test legacy data'),
  ])
  const routes = new Map()
  attachHttpRoutes({ cfg: () => ({}), world: { root, logLine() {} }, ctx: {
    webServer: { register: ({ path, handler }) => routes.set(path, handler) },
    connection: { requestRejection: req => req.headers.origin ? 403 : req.headers.cookie ? undefined : 401 },
  } })
  const server = createServer(routes.get('/api/world-eye')).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(done => { server.close(done); server.closeAllConnections() })
    await rm(root, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const auth = { cookie: 'fixture', 'content-type': 'application/json' }
  const history = query => fetch(base+presenceHistoryPath+query, { headers: auth })
  const alerts = (query = {}, headers = auth) => fetch(base+presenceAlertsPath+'?'+
    new URLSearchParams({ workspace: workspaceId, ...query }), { headers })
  assert.equal((await alerts({}, {})).status, 401)
  assert.equal((await alerts({ workspace: 'b'.repeat(32) })).status, 409)
  assert.equal((await alerts({ mail: '9007199254740992' })).status, 400)
  assert.equal((await alerts({ tasks: 1 })).status, 400)
  assert.deepEqual((await (await alerts()).json()).alerts, [])
  const post = (path, values, headers = auth) => fetch(base+path, {
    method: 'POST', headers, body: JSON.stringify(values),
  })
  assert.equal((await fetch(base+presenceHistoryPath)).status, 401)
  assert.equal((await history('?message='+'1'.repeat(32))).status, 400)
  const empty = await (await history('')).json()
  assert.equal(empty.nativeRecords, true)
  assert.deepEqual(empty.entries, [])
  assert.equal(empty.importedHistory, undefined)
  assert.deepEqual((await (await history('?view=runs')).json()).entries, [])

  const run = { kind: 'away', at: Date.now() }
  const id = presenceRunId(binding, run)
  const prepared = preparePresenceChild(root, run)
  assert.ok(prepared.managed)
  assert.deepEqual(preparePresenceChild(root, { kind: 'present', at: run.at + 1 }), { busy: true })
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 5000)'], { stdio: 'ignore' })
  t.after(() => { if (child.exitCode == null && child.signalCode == null) child.kill() })
  const exiting = once(child, 'exit')
  prepared.attach(child)
  assert.ok(writeTideAttendantReady(binding, { active: run }))
  const saved = await (await history('?view=runs')).json()
  assert.equal(saved.entries[0].id, id)
  assert.equal(saved.entries[0].status, 'running')
  assert.equal(saved.attendant.active.canStop, true)
  assert.deepEqual((await (await history('?run='+id)).json()).entries, [])

  const env = { ...prepared.env, DSH_WORLD_EYE_SESSION_ID: new Date(run.at).toISOString() }
  const session = tideSession(root, 'away', env)
  const report = tideReplyRouter(session, env)
  const text = 'Native progress without a preceding message'
  const first = await report('eye_push', { text })
  assert.equal(first.ok, true)
  assert.equal((await report('eye_push', { text })).id, first.id)
  assert.equal((await report('eye_feishu', { action: 'doc' })).ok, false)
  assert.equal(tideSession(root, 'away', { ...env, WORLD_EYE_TIDE_ATTEMPT: 'f'.repeat(36) }).report('fake', 'fake', 'progress'), null)
  assert.ok(session.report('handover:1', 'Owner-visible handover', 'handover'))
  for (let i=0;i<31;i++) assert.ok(session.report(`step:${i}`, `step ${i}`, 'progress'))
  const page = await (await history('?run='+id)).json()
  const older = await (await history('?run='+id+'&before='+page.next)).json()
  const messages = [...page.entries,...older.entries]
  assert.equal(messages.length, 33)
  assert.equal(new Set(messages.map(x=>x.id)).size, 33)
  assert.ok(messages.every(x => x.runId === id))
  assert.equal(messages.find(x => x.id === first.id).eventType, 'progress')
  assert.ok(messages.some(x=>x.eventType==='handover'))
  const list = await (await alerts()).json()
  assert.equal(list.more, true)
  assert.equal(list.mail, 24)
  assert.deepEqual(list.alerts[0], { seq: 1, kind: 'progress', id: first.id, runId: id })
  assert.ok(list.alerts.every(x => Object.keys(x).length === 4))
  const remaining = await (await alerts({ mail: list.mail })).json()
  assert.equal(remaining.mail, 33)
  assert.equal(remaining.more, false)
  assert.equal(remaining.alerts.length, 9)
  assert.deepEqual((await (await alerts({ mail: remaining.mail })).json()).alerts, [])
  const exact = await (await history('?run='+id+'&entry='+first.id)).json()
  assert.deepEqual(exact.entries, [messages.find(x=>x.id===first.id)])
  assert.equal(exact.next, null)
  assert.equal((await history('?entry='+first.id)).status, 400)
  assert.equal((await history('?run='+'f'.repeat(32)+'&entry='+first.id)).status, 404)

  assert.equal((await post(presenceStopPath, { workspaceId, runId: id }, {'content-type':'application/json'})).status, 401)
  assert.equal((await post(presenceStopPath, { workspaceId, runId: id }, {...auth, origin: 'https://bad.example'})).status, 403)
  assert.equal((await post(presenceStopPath, { workspaceId, runId: '1'.repeat(32) })).status, 409)
  const stop = await post(presenceStopPath, { workspaceId, runId: id })
  assert.equal(stop.status, 202)
  assert.equal((await stop.json()).shift.status, 'stop_requested')
  assert.equal(session.report('after-stop', 'Cannot publish after stop requested', 'progress'), null)
  const rejected = await post(presenceMessagesPath, { workspaceId, id: '2'.repeat(32), targetRun: id, text: 'late' })
  assert.equal(rejected.status, 409)
  const [, signal] = await exiting
  assert.equal(signal, 'SIGTERM')
  const ended = await (await history('?run='+id)).json()
  assert.equal(ended.shift.status, 'stopped')
  assert.equal(ended.attendant.active, undefined)
  const afterExit = await post(presenceMessagesPath, { workspaceId, id: '2'.repeat(32), targetRun: id, text: 'late' })
  assert.equal(afterExit.status, 409) // ready marker still advertises the old shift
  const nextRun = { kind: 'present', at: Date.now() }
  const nextId = presenceRunId(binding, nextRun)
  assert.ok(preparePresenceChild(root, nextRun).managed)
  assert.ok(writeTideAttendantReady(binding, { active: nextRun }))
  assert.equal((await post(presenceStopPath, { workspaceId, runId: id })).status, 200)
  assert.equal((await (await history('?run='+nextId)).json()).shift.status, 'running')
})

test('native file-only message and runner export stay in their workspace and exact shift', async t => {
  const root = await mkdtemp(join(tmpdir(), 'we-native-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'state'))
  const workspaceId = 'a'.repeat(32)
  const binding = { worldRoot: root, workspaceId, appText: true, nativeMode: true }
  await Promise.all([
    writeFile(join(root, 'state', 'presence-history.json'), JSON.stringify({ version: 1, ...binding }), { mode: 0o600 }),
    writeFile(join(root, 'state', 'tide-attendant.json'), JSON.stringify({ version: 1, workspaceId, mode: 'native' }), { mode: 0o600 }),
  ])
  let handler
  let revoked = false
  attachHttpRoutes({ cfg: () => ({}), world: { root, logLine() {} }, ctx: {
    webServer: { register: route => { if (route.path === '/api/world-eye') handler = route.handler } },
    connection: { requestRejection: req => req.headers.cookie === 'session=fixture' && !revoked ? undefined : 401 },
  } })
  const start = async () => {
    const server = createServer(handler).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const close = () => new Promise(done => { server.close(done); server.closeAllConnections() })
    t.after(close)
    return { url: `http://127.0.0.1:${server.address().port}`, close }
  }
  let { url, close } = await start()
  const headers = { cookie: 'session=fixture', 'content-type': 'application/json' }
  const profile = { ...headers, accept: 'application/json; profile=world-eye-tide-files-v1' }
  const run = { kind: 'away', at: Date.now() }
  const prepared = preparePresenceChild(root, run)
  const id = presenceRunId(binding, run)
  const env = { ...prepared.env, DSH_WORLD_EYE_SESSION_ID: new Date(run.at).toISOString() }
  assert.ok(writeTideAttendantReady(binding, { active: run }))
  const session = tideSession(root, 'away', env)
  const tools = new Map()
  registerTideReply(spec => tools.set(spec.name, spec.execute), session, env)
  const fileTool = tools.get('eye_tide_file')
  const reply = tools.get('eye_tide_reply')
  const file = (name, bytes) => ({ name, data: bytes.toString('base64'), sha256: tideFileHash(bytes) })
  const bytes = Buffer.from([0, 255, 128, 4, 32, 241])
  const sample = file('出海样本.bin', bytes)
  const job = { workspaceId, targetRun: id, id: 'b'.repeat(32), text: '', attachments: [sample] }
  const post = body => fetch(url + presenceMessagesPath, { method: 'POST', headers, body: JSON.stringify(body) })
  for (const invalid of [{ ...sample, sha256: '0'.repeat(64) }, { ...sample, name: '../other' },
    { ...sample, name: 'CON.txt' }, { ...sample, data: sample.data + ' ' }]) {
    assert.equal((await post({ ...job, attachments: [invalid] })).status, 400)
  }
  assert.equal((await post({ ...job, attachments: [file('oversize.bin', Buffer.alloc(tideFileBytes + 1))] })).status, 400)
  const created = await post(job)
  assert.equal(created.status, 202)
  const entry = (await created.json()).entry
  assert.equal(entry.runId, id)
  const [attachment] = entry.attachments
  assert.deepEqual(Object.keys(attachment).sort(), ['id', 'name', 'sha256', 'size'])
  const download = (e, f, opts = {}, h = headers) => fetch(url + presenceAttachmentPath + '?' + new URLSearchParams({
    workspace: workspaceId, message: e.id, id: f.id, run: e.runId, ...opts,
  }), { headers: h })
  assert.equal((await download(entry, attachment, {}, {})).status, 401)
  for (const [field, value] of [['workspace', 'f'], ['run', 'c'], ['message', 'd'], ['id', '1']]) {
    assert.equal((await download(entry, attachment, { [field]: value.repeat(32) })).status, 404)
  }
  assert.equal((await download(entry, attachment, { path: '/tmp/unpublished' })).status, 400)
  const inbox = await (await fetch(url + presenceHistoryPath, { headers: profile })).json()
  assert.equal(inbox.appFiles, true)
  assert.equal(inbox.entries[0].text, '')
  assert.deepEqual(inbox.entries[0].attachments, entry.attachments)
  const legacy = await (await fetch(url + presenceHistoryPath, { headers })).json()
  assert.ok(legacy.entries[0].text)
  assert.equal(legacy.entries[0].attachments, undefined)
  assert.equal((await fileTool({ action: 'read', messageId: entry.id, attachmentId: attachment.id })).ok, false)
  await close()
  ;({ url, close } = await start())
  const replay = await post(job)
  assert.equal(replay.status, 200)
  assert.deepEqual((await replay.json()).entry, entry)
  assert.equal((await post({ ...job, attachments: [file(sample.name, Buffer.from('altered'))] })).status, 409)
  assert.equal(await dispatchTideMessage(binding, {
    current: () => ({ run }),
    start: () => assert.fail('do not start a second shift'),
    async steer(_target, claim) {
      const prompt = formatTideMessage(session.read(claim))
      assert.ok(prompt.includes(attachment.id) && prompt.includes(sample.name))
      const invalid = tideSession(root, 'away', { ...env, WORLD_EYE_TIDE_ATTEMPT: 'wrong' })
      assert.equal(invalid.file(entry.id, attachment.id), null)
      const local = await fileTool({ action: 'read', messageId: entry.id, attachmentId: attachment.id })
      assert.equal(local.ok, true)
      assert.deepEqual(await readFile(local.path), bytes)
      const out = await fileTool({ action: 'output' })
      assert.equal(out.ok, true)
      const result = Buffer.from('原班结果')
      await writeFile(join(out.path, '结果.txt'), result)
      await symlink(local.path, join(out.path, 'bridge.txt'))
      assert.equal((await reply({ messageId: entry.id, text: 'bad', files: ['bridge.txt'] })).ok, false)
      assert.equal((await reply({ messageId: entry.id, text: 'bad', files: [local.path] })).ok, false)
      const send = { messageId: entry.id, text: '', files: ['结果.txt'] }
      const sent = await reply(send)
      assert.equal(sent.ok, true)
      assert.equal((await reply(send)).id, sent.id)
      const history = await (await fetch(url + presenceHistoryPath + '?run=' + id, { headers: profile })).json()
      assert.equal(history.entries.length, 2)
      const exported = history.entries.find(item => item.id === sent.id)
      assert.equal(exported.replyTo, entry.id)
      const downloadResponse = await download(exported, exported.attachments[0])
      assert.equal(downloadResponse.headers.get('content-type'), 'application/octet-stream')
      assert.equal(downloadResponse.headers.get('cache-control'), 'no-store')
      assert.deepEqual(Buffer.from(await downloadResponse.arrayBuffer()), result)
      return { ok: true, tide: true }
    },
  }), 'delivered')
  assert.ok(requestPresenceStop(binding, id))
  assert.equal((await fileTool({ action: 'read', messageId: entry.id, attachmentId: attachment.id })).ok, false)
  const recorded = await download(entry, attachment)
  assert.deepEqual(Buffer.from(await recorded.arrayBuffer()), bytes)
  revoked = true
  assert.equal((await download(entry, attachment)).status, 401)
})
