import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDoorRelay, DOOR_RELAY_MAX_TEXT } from '../src/door-relay.mjs'

const TOKEN = 'door-relay-test-token-0123456789'

async function serve(t, opts = {}) {
  const dataDir = opts.dataDir || mkdtempSync(join(tmpdir(), 'we-door-relay-'))
  const relay = createDoorRelay({ dataDir, token: opts.token || TOKEN })
  const server = createServer((req, res) => relay.handler(req, res))
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => { relay.close(); server.close(); if (!opts.keep) rmSync(dataDir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${server.address().port}/v1`
  const call = async (path, { method = 'GET', body, token = TOKEN } = {}) => {
    const headers = {}
    if (token) headers.authorization = `Bearer ${token}`
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const json = await res.json()
    return { status: res.status, json }
  }
  return { relay, base, call, dataDir }
}

test('健康检查不要令牌；其它接口没令牌 401', async (t) => {
  const { base, call } = await serve(t)
  const h = await fetch(`${base}/health`)
  assert.equal(h.status, 200)
  assert.equal((await h.json()).ok, true)
  assert.equal((await call('/messages', { token: '' })).status, 401)
  assert.equal((await call('/messages', { token: 'wrong-token-wrong-token' })).status, 401)
})

test('发一条 → seq 从 1 起，since 游标只看后面的', async (t) => {
  const { call } = await serve(t)
  const a = await call('/messages', { method: 'POST', body: { from: 'owner', text: '在吗' } })
  assert.equal(a.status, 200)
  assert.equal(a.json.seq, 1)
  const b = await call('/messages', { method: 'POST', body: { from: 'door', text: '在' } })
  assert.equal(b.json.seq, 2)

  const all = await call('/messages?since=0')
  assert.equal(all.json.messages.length, 2)
  assert.equal(all.json.messages[0].text, '在吗')
  assert.equal(all.json.lastSeq, 2)

  const after = await call('/messages?since=1')
  assert.deepEqual(after.json.messages.map((m) => m.seq), [2])
  const none = await call('/messages?since=2')
  assert.equal(none.json.messages.length, 0)
  assert.equal(none.json.lastSeq, 2)
})

test('from 过滤、tail 取最后 n 条、limit 截断', async (t) => {
  const { call } = await serve(t)
  for (let i = 0; i < 5; i++) await call('/messages', { method: 'POST', body: { from: i % 2 ? 'door' : 'owner', text: `m${i}` } })
  const owners = await call('/messages?from=owner')
  assert.deepEqual(owners.json.messages.map((m) => m.text), ['m0', 'm2', 'm4'])
  assert.equal(owners.json.lastSeq, 5)

  const tail = await call('/messages?tail=2')
  assert.deepEqual(tail.json.messages.map((m) => m.text), ['m3', 'm4'])

  const lim = await call('/messages?since=0&limit=2')
  assert.deepEqual(lim.json.messages.map((m) => m.text), ['m0', 'm1'])
  assert.equal(lim.json.more, true)
})

test('id 幂等：同一个 id 再发不重复入账', async (t) => {
  const { call } = await serve(t)
  const a = await call('/messages', { method: 'POST', body: { from: 'owner', text: '同一句', id: 'abc-1' } })
  const b = await call('/messages', { method: 'POST', body: { from: 'owner', text: '同一句', id: 'abc-1' } })
  assert.equal(a.json.seq, 1)
  assert.equal(b.json.seq, 1)
  assert.equal(b.json.duplicate, true)
  assert.equal((await call('/messages?since=0')).json.messages.length, 1)
})

test('校验：空文本 / 超长 / 未知 from 都 400', async (t) => {
  const { call } = await serve(t)
  assert.equal((await call('/messages', { method: 'POST', body: { from: 'owner', text: '   ' } })).status, 400)
  assert.equal((await call('/messages', { method: 'POST', body: { from: 'nobody', text: 'x' } })).status, 400)
  const long = '字'.repeat(DOOR_RELAY_MAX_TEXT + 1)
  assert.equal((await call('/messages', { method: 'POST', body: { from: 'owner', text: long } })).status, 400)
  const ok = await call('/messages', { method: 'POST', body: { from: 'owner', text: '字'.repeat(DOOR_RELAY_MAX_TEXT) } })
  assert.equal(ok.status, 200)
})

test('长轮询：等着的 GET 在新消息进来时立刻返回', async (t) => {
  const { call } = await serve(t)
  const started = Date.now()
  const pending = call('/messages?since=0&wait=10')
  await new Promise((r) => setTimeout(r, 120))
  await call('/messages', { method: 'POST', body: { from: 'owner', text: '来了' } })
  const got = await pending
  assert.equal(got.json.messages.length, 1)
  assert.equal(got.json.messages[0].text, '来了')
  assert.ok(Date.now() - started < 5000, '应该被新消息叫醒，不是等满 10 秒')
})

test('长轮询：没有新消息就到点返回空', async (t) => {
  const { call } = await serve(t)
  const started = Date.now()
  const got = await call('/messages?since=0&wait=1')
  assert.equal(got.json.messages.length, 0)
  assert.ok(Date.now() - started >= 900)
})

test('重启后账本还在：seq 接着涨', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'we-door-relay-persist-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const one = await serve(t, { dataDir, keep: true })
  await one.call('/messages', { method: 'POST', body: { from: 'owner', text: '第一班' } })
  const relay2 = createDoorRelay({ dataDir, token: TOKEN })
  assert.equal(relay2.store.lastSeq, 1)
  const server2 = createServer((req, res) => relay2.handler(req, res))
  await new Promise((done) => server2.listen(0, '127.0.0.1', done))
  t.after(() => { relay2.close(); server2.close() })
  const base2 = `http://127.0.0.1:${server2.address().port}/v1`
  const r = await fetch(`${base2}/messages`, {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: 'door', text: '第二班' }),
  })
  assert.equal((await r.json()).seq, 2)
})

test('设置：默认 relayOnly=false；POST 改得动、要令牌、认布尔、重启还在', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'we-door-relay-settings-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const s = await serve(t, { dataDir, keep: true })
  assert.equal((await s.call('/settings', { token: '' })).status, 401)
  assert.deepEqual((await s.call('/settings')).json.settings, { relayOnly: false })
  const on = await s.call('/settings', { method: 'POST', body: { relayOnly: true } })
  assert.equal(on.status, 200)
  assert.equal(on.json.settings.relayOnly, true)
  assert.equal((await s.call('/settings')).json.settings.relayOnly, true)
  assert.equal((await s.call('/settings', { method: 'POST', body: { relayOnly: 'yes' } })).status, 400)
  assert.equal((await s.call('/settings', { method: 'POST', body: { nope: 1 } })).status, 400)

  const relay2 = createDoorRelay({ dataDir, token: TOKEN })
  assert.equal(relay2.store.settings?.relayOnly, true)
})
