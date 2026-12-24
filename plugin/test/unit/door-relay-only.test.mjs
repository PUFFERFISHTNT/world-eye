import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorld } from '../../lib/core.mjs'

const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'we-door-relay-only-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

const asDoor = (t) => {
  const prev = process.env.DSH_WORLD_EYE_WAKE
  process.env.DSH_WORLD_EYE_WAKE = 'door'
  t.after(() => { if (prev === undefined) delete process.env.DSH_WORLD_EYE_WAKE; else process.env.DSH_WORLD_EYE_WAKE = prev })
}

test('只走中继开关：door.relayOnly=true 时门房回话只发 VPS 中继，不走飞书', async (t) => {
  const root = tmp(t)
  const got = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      got.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, seq: 9, id: 'x', at: 1 }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const port = server.address().port

  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'door-relay.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 't'.repeat(24) }))
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    door: { relayOnly: true },
    // bot 开着也不该被调用：只走中继时这条线根本不走飞书
    feishu: { bot: { enabled: true, openId: 'ou_test', card: true } },
  }))
  asDoor(t)

  const world = createWorld({ home: root })
  const r = await world.feishuSay('只走中继试试 [sticker:无]')
  assert.equal(r.ok, true)
  assert.equal(r.via, 'relay')
  assert.equal(got.length, 1)
  assert.equal(got[0].body.from, 'door')
  assert.equal(got[0].body.text, '只走中继试试')
  assert.equal(got[0].auth, `Bearer ${'t'.repeat(24)}`)

  // 只有表情、没有字：中继不发空文本，直接 skipped
  const s = await world.feishuSay('[sticker:无]')
  assert.equal(s.skipped, 'sticker-only')
  assert.equal(got.length, 1)
})

test('只走中继开关关着：门房回话照旧走飞书（bot 关了就是 bot-disabled），不碰中继', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'door-relay.json'), JSON.stringify({ url: 'http://127.0.0.1:1', token: 't'.repeat(24) }))
  writeFileSync(join(root, 'config.json'), JSON.stringify({ door: { relayOnly: false }, feishu: { bot: { enabled: false } } }))
  asDoor(t)

  const world = createWorld({ home: root })
  const r = await world.feishuSay('不该发中继')
  assert.equal(r.ok, false)
  assert.equal(r.skipped, 'bot-disabled')
})

test('只走中继只管门房：别的身份（出海）开了开关也照旧走飞书那条线', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'door-relay.json'), JSON.stringify({ url: 'http://127.0.0.1:1', token: 't'.repeat(24) }))
  writeFileSync(join(root, 'config.json'), JSON.stringify({ door: { relayOnly: true }, feishu: { bot: { enabled: false } } }))
  const prev = process.env.DSH_WORLD_EYE_WAKE
  process.env.DSH_WORLD_EYE_WAKE = 'wake'
  t.after(() => { if (prev === undefined) delete process.env.DSH_WORLD_EYE_WAKE; else process.env.DSH_WORLD_EYE_WAKE = prev })

  const world = createWorld({ home: root })
  const r = await world.feishuSay('出海的消息')
  assert.equal(r.ok, false)
  assert.equal(r.skipped, 'bot-disabled')
})
