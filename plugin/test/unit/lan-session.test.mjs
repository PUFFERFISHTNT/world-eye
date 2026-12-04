/**
 * test/unit/lan-session.test.mjs —— 多端 LAN 会话端点的合同（R3/R6，2026-11-24 20:0x）
 * 跑：node --test test/unit/lan-session.test.mjs
 *
 * 这里只测「怎么组命令 / 怎么解流 / 怎么兜底」；真起 dsh 要花钱、要真机，另在门房里验。
 * 主人这天的两句要求写进合同：①流式（边跑边回）②首块要早（hello 先回）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { sessionLaunch, requestSession, runLocalSession, spawnWarm } from '../../lib/lan.mjs'

function ndjsonServer(lines, { status = 200, type = 'application/x-ndjson; charset=utf-8' } = {}) {
  const server = createServer((req, res) => {
    res.writeHead(status, { 'content-type': type })
    for (const l of lines) res.write(JSON.stringify(l) + '\n')
    res.end()
  })
  return server
}

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

test('sessionLaunch：默认走 world-eye profile，没装插件的 profile 叠 headless-overlay', () => {
  const l = sessionLaunch()
  assert.equal(l.args[0], '--profile')
  assert.equal(l.args[1], 'world-eye')
  // 本机有 headless-overlay.yml 且 world-eye 没装插件 bundle → 会带 --patch
  if (l.patch) {
    assert.deepEqual(l.args.slice(2, 4), ['--patch', l.patch])
    assert.match(l.patch, /(lan-session|headless)-overlay\.yml$/)
  }
  const explicit = sessionLaunch({ profile: 'we-test' })
  assert.equal(explicit.args[1], 'we-test')
})

test('requestSession：NDJSON 流边到边回调，hello 不算正文，done 收尾', async () => {
  const server = ndjsonServer([
    { hello: true, t: 0, device: 'fake' },
    { t: 7, chunk: '你' },
    { t: 9, chunk: '好' },
    { done: true, ok: true, ms: 12, code: 0, profile: 'world-eye' },
  ])
  const port = await listen(server)
  try {
    const chunks = []
    const r = await requestSession({ id: 'fake', host: '127.0.0.1', port }, '在吗', {
      onChunk: (c, isErr) => chunks.push([c, isErr]),
    })
    assert.equal(r.ok, true)
    assert.equal(r.streamed, true)
    assert.equal(r.output, '你好')
    assert.equal(r.ms, 12)
    assert.deepEqual(chunks, [['你', false], ['好', false]])
  } finally {
    server.close()
  }
})

test('requestSession：对端还是老的整段 JSON 时自动兜底，也把正文交给 onChunk', async () => {
  const server = ndjsonServer([{ ok: true, output: '整段', ms: 4, code: 0 }], { type: 'application/json; charset=utf-8' })
  const port = await listen(server)
  try {
    const seen = []
    const r = await requestSession({ id: 'old', host: '127.0.0.1', port }, '在吗', { onChunk: (c) => seen.push(c) })
    assert.equal(r.ok, true)
    assert.equal(r.streamed, false)
    assert.equal(r.output, '整段')
    assert.deepEqual(seen, ['整段'])
  } finally {
    server.close()
  }
})

test('requestSession：对端 401 时 ok=false，不假装跑过', async () => {
  const server = ndjsonServer([{ ok: false, error: 'unauthorized' }], { status: 401, type: 'application/json' })
  const port = await listen(server)
  try {
    const r = await requestSession({ id: 'noauth', host: '127.0.0.1', port }, '在吗')
    assert.equal(r.ok, false)
  } finally {
    server.close()
  }
})

test('runLocalSession：空 prompt 直接拒，不起进程', async () => {
  await assert.rejects(() => runLocalSession('  '), /prompt 不能为空/)
})

test('spawnWarm：会话子进程里不许再拉热进程（防递归）', () => {
  const before = process.env.WORLD_EYE_LAN_WARM
  process.env.WORLD_EYE_LAN_WARM = '0'
  try {
    assert.equal(spawnWarm(), null)
  } finally {
    if (before === undefined) delete process.env.WORLD_EYE_LAN_WARM
    else process.env.WORLD_EYE_LAN_WARM = before
  }
})
