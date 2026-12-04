import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { attachHttpRoutes } from '../../lib/host/http-routes.mjs'
import { presenceHistoryPath, presenceMessagesPath } from '../../lib/host/presence-history.mjs'
import { dispatchTideMessage, formatTideMessage, registerTideReply, routeTideTools, tideReplyRouter, tideSession } from '../../lib/host/presence-attendant.mjs'
import { beginPresenceRun, bindPresenceRun, claimPresenceMessage, listPresenceMessages, presenceRunId, requestPresenceStop, savePresenceMessage, writeTideAttendantReady } from '../../lib/host/presence-mailbox.mjs'
import { startSteer } from '../../lib/host/steer.mjs'
import { sendSteer } from '../../lib/steer-socket.mjs'

const workspaceId = 'a'.repeat(32)
const fixture = async t => {
  const root = await mkdtemp('/tmp/we-tide-')
  t.after(() => rm(root, { recursive: true, force: true }))
  const host = join(root, 'host'), worldRoot = join(root, 'world'), doorRoot = join(root, 'door')
  const binding = { workspaceId, worldRoot, doorRoot, appText: true }
  await Promise.all([mkdir(join(host, 'state'), { recursive: true }), mkdir(join(worldRoot, 'state'), { recursive: true }),
    mkdir(join(worldRoot, 'budget'), { recursive: true }), mkdir(doorRoot)])
  await Promise.all([
    writeFile(join(host, 'state', 'presence-history.json'), JSON.stringify({
      version: 1, ...binding, chatId: 'oc_fixture', ownerOpenId: 'ou_fixture',
    }), { mode: 0o600 }),
    writeFile(join(worldRoot, 'state', 'feishu-inbox.jsonl'), ''),
    writeFile(join(doorRoot, 'outbox.json'), '{"byId":{}}'),
    writeFile(join(worldRoot, 'budget', 'door-ledger.jsonl'), ''),
    writeFile(join(worldRoot, 'state.json'), '{"wakes":[]}'),
  ])
  const enable = (id = workspaceId) => writeFile(join(worldRoot, 'state', 'tide-attendant.json'),
    JSON.stringify({ version: 1, workspaceId: id }), { mode: 0o600 })
  return { root, host, worldRoot, binding, enable }
}

test('Tide automatic recall accepts only an exact original bound to its current running attempt', async t => {
  const f = await fixture(t)
  const binding = { ...f.binding, nativeMode: true }
  await writeFile(join(f.worldRoot, 'state', 'tide-attendant.json'),
    JSON.stringify({ version: 1, workspaceId, mode: 'native' }), { mode: 0o600 })
  assert.ok(writeTideAttendantReady(binding))
  const run = { kind: 'present', at: Date.now() }
  const handle = beginPresenceRun(binding, run)
  const env = { DSH_WORLD_EYE_SESSION_ID: String(run.at), WORLD_EYE_TIDE_ATTEMPT: handle.attempt }
  const live = tideSession(f.worldRoot, run.kind, env)
  const original = '还记得椿芽玻璃杯放在哪里吗？'
  const { entry } = savePresenceMessage(binding, { id: 'e'.repeat(32), text: original })
  const claim = claimPresenceMessage(binding)
  assert.equal(claim.id, entry.id)
  const input = (text, role = 'user') => ({ role, source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const wrapper = formatTideMessage(claim)
  assert.equal(live.recallInput([input(wrapper)]), null, 'an unbound message must not search')
  assert.equal(bindPresenceRun(binding, claim, run), true)
  assert.deepEqual(live.recallInput([input(wrapper)]), { key: entry.id, query: original })
  assert.equal(live.recallInput([input(wrapper.replace(original, 'forged query'))]), null)
  assert.equal(live.recallInput([input(wrapper, 'assistant')]), null)
  const tool = input(JSON.stringify({ ok: true, reason: 'message', text: wrapper }), 'tool')
  const session = { surface: { nodes: [1] }, eventAt: () => ({ type: 'tool/result', data: { message: tool } }) }
  assert.deepEqual(live.recallInput([], session), { key: entry.id, query: original })
  const wrong = tideSession(f.worldRoot, run.kind, { ...env, WORLD_EYE_TIDE_ATTEMPT: '0'.repeat(36) })
  assert.equal(wrong.recallInput([input(wrapper)]), null)
  assert.ok(requestPresenceStop(binding, handle.id))
  assert.equal(live.recallActive(), false)
  assert.equal(live.recallInput([], session), null)
})

test('native post requires matching private activation, and retries survive a new HTTP host instance', async t => {
  const f = await fixture(t)
  const start = async () => {
    let handler
    attachHttpRoutes({ cfg: () => ({}), world: { root: f.host, logLine() {} }, ctx: {
      webServer: { register: route => { if (route.path === '/api/world-eye') handler = route.handler } },
      connection: { requestRejection: req => req.headers.origin ? 403 : req.headers.cookie ? undefined : 401 },
    } })
    const server = createServer(handler).listen(0, '127.0.0.1')
    const stop = async () => {
      if (!server.listening) return
      await new Promise(done => { server.close(done); server.closeAllConnections() })
    }
    t.after(stop)
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}`
    const request = (body, headers = { cookie: 'owner-test-session' }) => fetch(base + presenceMessagesPath, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    const history = suffix => fetch(base + presenceHistoryPath + suffix, { headers: { cookie: 'owner-test-session' } })
    return { request, history, stop }
  }
  const port = await start()
  const message = { id: '1'.repeat(32), workspaceId, text: '原样保留\n第二行 🐋' }
  assert.equal((await port.request(message)).status, 503)
  await f.enable('b'.repeat(32))
  assert.equal((await port.request(message)).status, 503)
  await f.enable()
  assert.equal((await port.request(message)).status, 503)
  assert.notEqual((await (await port.history('')).json()).appText, true)
  assert.ok(writeTideAttendantReady(f.binding, { at: Date.now() - 155_000 }))
  assert.equal((await port.request(message)).status, 503)
  assert.ok(writeTideAttendantReady(f.binding, { pid: 2147483647 }))
  assert.equal((await port.request(message)).status, 503)
  assert.ok(writeTideAttendantReady(f.binding))
  assert.equal((await port.request(message, {})).status, 401)
  assert.equal((await port.request(message, { cookie: 'owner-test-session', origin: 'https://foreign.example' })).status, 403)
  assert.equal((await port.request({ ...message, text: 'x'.repeat(53_000) })).status, 413)
  assert.equal((await port.request({ ...message, text: ' ' })).status, 400)
  assert.equal((await port.request({ ...message, text: 'NUL\0 character' })).status, 400)
  assert.equal((await port.request({ ...message, text: '\uD800' })).status, 400)
  assert.equal((await port.request({ ...message, workspaceId: 'b'.repeat(32) })).status, 409)
  const replies = await Promise.all([port.request(message), port.request(message)])
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 202])
  const [first, second] = await Promise.all(replies.map(r => r.json()))
  assert.equal(first.entry.id, second.entry.id)
  assert.equal(first.entry.text, message.text)
  assert.equal(first.entry.status, 'saved')
  assert.equal((await port.request({ ...message, text: 'Different content' })).status, 409)
  await port.stop()
  const next = await start()
  assert.equal((await next.request(message)).status, 200)
  const response = await next.history('')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const history = await response.json()
  assert.equal(history.appText, true)
  assert.deepEqual(history.entries, [first.entry])
  assert.equal((await next.history('?view=runs&run=' + first.entry.id)).status, 400)
  const at = Date.now(), run = { kind: 'away', at: at - 1000 }
  const targetRun = presenceRunId(f.binding, run)
  assert.ok(writeTideAttendantReady(f.binding, { at, active: run }))
  const live = await (await next.history('?view=runs')).json()
  assert.equal(live.targetedText, true)
  assert.deepEqual(live.attendant, { checkedAt: at, active: { ...run, id: targetRun } })
  assert.equal(await dispatchTideMessage(f.binding, {
    current: () => ({ run }), steer: () => ({ ok: true, tide: true }), start: () => assert.fail('already offshore'),
  }), 'delivered')
  const follow = { id: '2'.repeat(32), text: 'Continue here', workspaceId, targetRun, replyTo: first.entry.id }
  const targeted = await next.request(follow)
  assert.equal(targeted.status, 202)
  const accepted = (await targeted.json()).entry
  assert.equal(accepted.runId, targetRun)
  assert.equal(accepted.replyTo, first.entry.id)
  assert.equal((await next.request({ ...follow, replyTo: '5'.repeat(32) })).status, 409)
  assert.equal((await next.request({ ...follow, id: '3'.repeat(32), replyTo: '5'.repeat(32) })).status, 409)
  assert.ok(writeTideAttendantReady(f.binding))
  assert.equal((await next.request(follow)).status, 200)
  const ended = await next.request({ ...follow, id: '4'.repeat(32) })
  assert.equal(ended.status, 409)
  assert.equal((await ended.json()).error, 'presence_shift_closed')
  assert.equal(await dispatchTideMessage(f.binding, {
    current: () => ({ run: { ...run, at: run.at + 1 } }),
    steer: () => assert.fail('do not redirect to a new offshore shift'), start: () => assert.fail('do not start another shift'),
  }), 'shift_closed')
  const archived = await (await next.history('?run=' + targetRun)).json()
  assert.equal(archived.entries.find(row => row.id === accepted.id).status, 'shift_closed')
  await f.enable('b'.repeat(32))
  assert.equal((await next.request(message)).status, 503)
})

test('a native-only shift routes legacy reply tools to the App; a separate Feishu shift retains external sends', async t => {
  const f = await fixture(t)
  await f.enable()
  const prev = process.env.DSH_WORLD_EYE_SESSION_ID
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_WORLD_EYE_SESSION_ID
    else process.env.DSH_WORLD_EYE_SESSION_ID = prev
  })
  process.env.DSH_WORLD_EYE_SESSION_ID = String(Date.now())
  const session = tideSession(f.worldRoot, 'present')
  const { entry } = savePresenceMessage(f.binding, { id: 'e'.repeat(32), text: 'one owner message' })
  let tool
  let externalSends = 0
  const spec = name => ({ name, async execute() { externalSends++; return { ok: true, channel: 'outside' } } })
  const routed = routeTideTools(t => { tool = t }, tideReplyRouter(session, { WORLD_EYE_TIDE_MESSAGE: entry.id }))
  assert.equal(await dispatchTideMessage(f.binding, {
    current: () => null,
    steer: () => assert.fail('no active shift'),
    async start({ prepare }) {
      assert.ok(prepare(session.run))
      routed(spec('eye_push'))
      const pushed = await tool.execute({ text: 'private reply [sticker:none]', urgent: true })
      assert.equal(pushed.channel, 'tide')
      assert.equal((await tool.execute({ file: '/example/report.pdf' })).error, 'tide_attachment_unsupported')
      routed(spec('eye_feishu'))
      assert.equal((await tool.execute({ action: 'send', content: 'private reply' })).id, pushed.id)
      routed(spec('eye_qq'))
      assert.equal((await tool.execute({ action: 'send', text: 'private reply' })).id, pushed.id)
      routed(spec('eye_meme'))
      assert.equal((await tool.execute({ action: 'send' })).error, 'tide_attachment_unsupported')
      return { launched: true }
    },
  }), 'launched')
  assert.equal(externalSends, 0)
  assert.equal(listPresenceMessages(f.binding).find(r => r.kind === 'persona').text, 'private reply')
  assert.equal(listPresenceMessages(f.binding).filter(r => r.kind === 'persona').length, 1)
  // A workspace that changes or becomes disabled cannot turn a private reply into an external send.
  await f.enable('f'.repeat(32))
  routed(spec('eye_push'))
  assert.equal((await tool.execute({ text: 'still private' })).error, 'tide_reply_unavailable')
  assert.equal(externalSends, 0)
  const legacy = routeTideTools(t => { tool = t }, tideReplyRouter(session, {}))
  legacy(spec('eye_feishu'))
  assert.equal((await tool.execute({ action: 'send', text: 'existing Feishu reply' })).channel, 'outside')
  assert.equal(externalSends, 1)
})

test('the exact existing onshore and offshore sockets accept App messages and return scoped native replies', async t => {
  const f = await fixture(t)
  await f.enable()
  const oldEnv = process.env.DSH_WORLD_EYE_SESSION_ID
  t.after(() => {
    if (oldEnv === undefined) delete process.env.DSH_WORLD_EYE_SESSION_ID
    else process.env.DSH_WORLD_EYE_SESSION_ID = oldEnv
  })
  for (const [n, kind] of ['present', 'away'].entries()) {
    const at = Date.now() - 60000 * n
    process.env.DSH_WORLD_EYE_SESSION_ID = kind === 'present' ? String(at) : new Date(at).toISOString()
    const tide = tideSession(f.worldRoot, kind)
    const received = []
    const socket = join(f.root, `${kind}.sock`)
    let cleanup
    const ctx = {
      inject(_keys, cb) { cb({ agents: { roots: () => [{ status: 'running', steer: m => received.push(m.content[0].text) }] } }) },
      effect(cb) { cleanup = cb() },
    }
    const ready = new Promise(resolve => startSteer(ctx, { sockets: [socket], tide, say: line => {
      if (line.startsWith('插话通道在听')) resolve()
    } }))
    await ready
    try {
      const { entry } = savePresenceMessage(f.binding, { id: String(n + 1).repeat(32), text: `Same Xi: ${kind}` })
      const common = {
        current: () => ({ run: tide.run, socket }),
        steer: (target, body) => sendSteer(target.socket, '', [], { tide: body }),
        start: () => assert.fail('cannot start a new shift while Xi has one'),
      }
      assert.equal(await dispatchTideMessage(f.binding, common), 'delivered')
      assert.equal(await dispatchTideMessage(f.binding, common), 'idle')
      assert.equal(received.length, 1)
      assert.match(received[0], new RegExp(entry.id))
      assert.ok(received[0].endsWith(entry.text))
      let tool
      registerTideReply(x => { tool = x }, tide)
      process.env.DSH_WORLD_EYE_SESSION_ID = kind === 'present' ? String(at + 1) : new Date(at + 1).toISOString()
      assert.equal(tideSession(f.worldRoot, kind).reply(entry.id, 'Reply from another shift'), null)
      const runId = listPresenceMessages(f.binding).find(r => r.id === entry.id).runId
      assert.ok(runId)
      const answer = { messageId: entry.id, text: '汐从同一班回答 🐋' }
      const reply = await tool.execute(answer)
      assert.equal(reply.ok, true)
      assert.deepEqual(await tool.execute(answer), reply)
      const conversation = listPresenceMessages(f.binding, { run: runId })
      assert.equal(conversation.length, 2)
      assert.equal(conversation.find(row => row.kind === 'persona').replyTo, entry.id)
      assert.equal(conversation.find(row => row.kind === 'owner').status, 'replied')
      if (kind === 'away') {
        const { entry: quoted } = savePresenceMessage(f.binding, { id: '9'.repeat(32), text: 'Follow-up for this shift only',
          targetRun: runId, replyTo: reply.id }, Date.now(), { availability: () => ({ active: { id: runId } }) })
        assert.equal(await dispatchTideMessage(f.binding, common), 'delivered')
        assert.match(received[1], new RegExp(quoted.id))
        assert.ok(received[1].includes(answer.text))
        assert.ok(received[1].endsWith(quoted.text))
      }
    } finally { cleanup() }
  }
})

test('a busy or starting shift queues safely; timeout and crashed claims never start another shift', async t => {
  const f = await fixture(t)
  const incoming = n => savePresenceMessage(f.binding, { id: String(n).repeat(32), text: 'same content' }).entry
  const first = incoming(1)
  const run = { kind: 'present', at: Date.now() - 1000 }
  const fail = () => assert.fail('must not be called')
  await assert.rejects(dispatchTideMessage(f.binding, {
    current: () => { throw new Error('temporarily cannot read active shift') }, steer: fail, start: fail,
  }))
  assert.equal(await dispatchTideMessage(f.binding, { current: () => ({ waiting: true }), steer: fail, start: fail }), 'saved')
  assert.equal(await dispatchTideMessage(f.binding, {
    current: () => ({ run }), steer: () => ({ ok: false, error: 'timeout' }), start: fail,
  }), 'uncertain')
  assert.equal(await dispatchTideMessage(f.binding, { current: fail, steer: fail, start: fail }), 'idle')
  const second = incoming(2)
  const now = Date.now()
  const claim = claimPresenceMessage(f.binding, now)
  assert.equal(claim.id, second.id)
  assert.ok(bindPresenceRun(f.binding, claim, run))
  assert.equal(claimPresenceMessage(f.binding, now + 1), null)
  assert.equal(claimPresenceMessage(f.binding, now + 130000), null)
  const third = incoming(3)
  assert.equal(await dispatchTideMessage(f.binding, {
    current: () => null,
    start({ text, prepare }) {
      assert.match(text, new RegExp(third.id))
      assert.equal(prepare(run), true)
      return { launched: true }
    },
    steer: fail,
  }), 'launched')
  const states = new Map(listPresenceMessages(f.binding).map(row => [row.id, row.status]))
  assert.deepEqual([states.get(first.id), states.get(second.id), states.get(third.id)], ['uncertain', 'uncertain', 'launched'])
})
