import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readDoorRelayConfig, relayClock, relayFetch, relaySend, relayGetSettings, relaySetSettings } from '../../lib/door-relay.mjs'

const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'we-door-relay-client-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

test('读配置：没写、写坏、令牌太短都回 null；写全了才认', (t) => {
  const root = tmp(t)
  assert.equal(readDoorRelayConfig(root), null)
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'door-relay.json'), '{bad json')
  assert.equal(readDoorRelayConfig(root), null)
  writeFileSync(join(root, 'state', 'door-relay.json'), JSON.stringify({ url: 'https://x.test/door-relay', token: 'short' }))
  assert.equal(readDoorRelayConfig(root), null)
  writeFileSync(join(root, 'state', 'door-relay.json'), JSON.stringify({ url: 'https://x.test/door-relay/', token: 'a'.repeat(24) }))
  assert.deepEqual(readDoorRelayConfig(root), { url: 'https://x.test/door-relay', token: 'a'.repeat(24) })
})

test('relaySend：带 Bearer 发 POST；relayFetch：tail / since / from / wait 进查询串', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), init })
    if (init?.method === 'POST') return new Response(JSON.stringify({ ok: true, seq: 7, id: 'm1', at: 1 }), { status: 200 })
    return new Response(JSON.stringify({ ok: true, messages: [], lastSeq: 7, now: 2 }), { status: 200 })
  }
  const conf = { url: 'https://x.test/door-relay', token: 't'.repeat(24) }
  const s = await relaySend(conf, { from: 'owner', text: '你好', id: 'm1' }, { fetchImpl })
  assert.equal(s.ok, true)
  assert.equal(s.seq, 7)
  assert.equal(seen[0].init.headers.authorization, `Bearer ${'t'.repeat(24)}`)
  assert.deepEqual(JSON.parse(seen[0].init.body), { from: 'owner', text: '你好', id: 'm1' })

  await relayFetch(conf, { tail: 20 }, { fetchImpl })
  assert.match(seen[1].url, /\?tail=20$/)
  await relayFetch(conf, { since: 5, limit: 30, from: 'owner', wait: 25 }, { fetchImpl })
  const u = new URL(seen[2].url)
  assert.equal(u.searchParams.get('since'), '5')
  assert.equal(u.searchParams.get('limit'), '30')
  assert.equal(u.searchParams.get('from'), 'owner')
  assert.equal(u.searchParams.get('wait'), '25')
})

test('relaySend：中继回错 / 网络断都回 {ok:false} 不抛', async () => {
  const conf = { url: 'https://x.test/door-relay', token: 't'.repeat(24) }
  const bad = await relaySend(conf, { from: 'owner', text: 'x' }, { fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'text 不能是空的' }), { status: 400 }) })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /不能是空/)
  const down = await relaySend(conf, { from: 'owner', text: 'x' }, { fetchImpl: async () => { throw new Error('ECONNREFUSED') } })
  assert.equal(down.ok, false)
  assert.match(down.error, /ECONNREFUSED/)
  assert.equal((await relaySend(null, { from: 'owner', text: 'x' })).ok, false)
})

test('relayClock：今天的写 HH:MM，不是今天带月日', () => {
  const now = Date.now()
  assert.match(relayClock(now, 'zh-CN'), /^\d{2}:\d{2}$/)
  assert.match(relayClock(now - 3 * 86400_000, 'zh-CN'), /^\d{1,2}-\d{1,2} \d{2}:\d{2}$/)
  assert.equal(relayClock(0), '')
})

test('设置：relayGetSettings 读 /v1/settings，relaySetSettings POST relayOnly', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), init })
    if (init?.method === 'POST') return new Response(JSON.stringify({ ok: true, settings: { relayOnly: true } }), { status: 200 })
    return new Response(JSON.stringify({ ok: true, settings: { relayOnly: false } }), { status: 200 })
  }
  const conf = { url: 'https://x.test/door-relay', token: 't'.repeat(24) }
  const g = await relayGetSettings(conf, { fetchImpl })
  assert.equal(g.ok, true)
  assert.equal(g.settings.relayOnly, false)
  assert.match(seen[0].url, /\/v1\/settings$/)
  const s = await relaySetSettings(conf, { relayOnly: true }, { fetchImpl })
  assert.equal(s.ok, true)
  assert.deepEqual(JSON.parse(seen[1].init.body), { relayOnly: true })
  assert.equal((await relayGetSettings(null)).ok, false)
})
