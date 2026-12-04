/**
 * test/unit/memory-api.test.mjs —— 手机「她记得什么」那两个口的合同（R-A26，2026-11-28 04:0x）
 *
 * 钉住四件事：
 *   ① 投影是**原样读文件**，没有文件就回空串 + generatedAt=null，不编一段；
 *   ② 最近一屏只给 gist 级别的字段（不带 detail：一屏列表不需要几千字正文）；
 *   ③ 从手机写一条走的是 `world.remember()`，source 固定 app，gist 空就 400；
 *   ④ 认不出的路径 404，GET 老口（带 q 的召回）仍归 index.js，这里不抢。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createMemoryApi } from '../../lib/memory-api.mjs'

function makeRoot(t, { projection = '# 记忆投影\n\n她今天先看这个。' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-memory-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'memory'), { recursive: true })
  if (projection !== null) writeFileSync(join(dir, 'memory', 'projection.md'), projection)
  return dir
}

function fakeWorld(overrides = {}) {
  const saved = []
  return {
    saved,
    memoryArchiveStatus: () => ({ hot: 9, archived: 2, total: 11 }),
    recall: (q, opts = {}) => ({
      total: 11,
      returned: 1,
      records: [{
        id: 'm_1', kind: 'note', gist: '第一条', ts: '2026-11-28T00:00:00.000Z',
        tags: ['a', 'b'], detail: '这段正文很长，一屏列表不该带它',
      }],
      ...opts.recallShape,
    }),
    remember: (rec) => { saved.push(rec); return { ok: true, id: 'm_new' } },
    ...overrides,
  }
}

function call(handle, path, { method = 'GET', body = null, readBody = null } = {}) {
  return new Promise((resolve) => {
    const req = { method, url: path, body }
    const res = {
      statusCode: 0, headers: {}, body: '',
      writeHead(code, headers) { this.statusCode = code; this.headers = headers || {} },
      end(text = '') { this.body = String(text); resolve(this) },
    }
    handle(req, res, new URL(path, 'http://127.0.0.1'), readBody)
  })
}

const json = (res) => JSON.parse(res.body)

test('投影：原样读 memory/projection.md，带上条数与最近一屏', async (t) => {
  const root = makeRoot(t)
  const handle = createMemoryApi({ root, world: fakeWorld() })
  const res = await call(handle, '/api/world-eye/memory/projection')
  assert.equal(res.statusCode, 200)
  assert.match(String(res.headers['content-type']), /application\/json/)
  const body = json(res)
  assert.equal(body.ok, true)
  assert.match(body.projection, /记忆投影/)
  assert.equal(typeof body.generatedAt, 'number')
  assert.deepEqual(body.counts, { hot: 9, archived: 2, total: 11 })
  assert.equal(body.recent.length, 1)
  assert.equal(body.recent[0].gist, '第一条')
  assert.equal(body.recent[0].detail, undefined, '最近一屏不带 detail')
  assert.deepEqual(body.recent[0].tags, ['a', 'b'])
})

test('投影：还没写过文件就回空串，不编一段', async (t) => {
  const root = makeRoot(t, { projection: null })
  const handle = createMemoryApi({ root, world: fakeWorld() })
  const body = json(await call(handle, '/api/world-eye/memory/projection'))
  assert.equal(body.ok, true)
  assert.equal(body.projection, '')
  assert.equal(body.generatedAt, null)
})

test('写一条：走 world.remember，source 固定 app，gist 空就 400', async (t) => {
  const root = makeRoot(t)
  const world = fakeWorld()
  const handle = createMemoryApi({ root, world, readBody: async (req) => req.body })

  const blank = await call(handle, '/api/world-eye/memory', { method: 'POST', body: { gist: '   ' } })
  assert.equal(blank.statusCode, 400)
  assert.equal(json(blank).error, 'empty_gist')
  assert.equal(world.saved.length, 0, '空的没写进去')

  const ok = await call(handle, '/api/world-eye/memory', {
    method: 'POST',
    body: { gist: '主人从手机记下的', detail: '细节', kind: 'insight', tags: '手机,主人' },
  })
  assert.equal(ok.statusCode, 200)
  assert.equal(json(ok).id, 'm_new')
  assert.equal(world.saved.length, 1)
  assert.equal(world.saved[0].source, 'app')
  assert.equal(world.saved[0].kind, 'insight')
  assert.equal(world.saved[0].gist, '主人从手机记下的')
  assert.equal(world.saved[0].factKey, undefined, '没给键就不许瞎补')
})

test('写一条：认不出的 kind 落回 note，factKey 与 private 只在该给时才传', async (t) => {
  const root = makeRoot(t)
  const world = fakeWorld()
  const handle = createMemoryApi({ root, world, readBody: async (req) => req.body })
  await call(handle, '/api/world-eye/memory', {
    method: 'POST',
    body: { gist: '带键的', kind: '乱写', factKey: '记忆.口径', private: true },
  })
  assert.equal(world.saved[0].kind, 'note')
  assert.equal(world.saved[0].factKey, '记忆.口径')
  assert.equal(world.saved[0].visibility, 'private')
})

test('the phone receives a retryable failure if acquiring the local memory writer failed', async (t) => {
  const root = makeRoot(t)
  const world = fakeWorld({ remember: () => ({ ok: false, status: 'pending', code: 'MEMORY_WRITE_UNAVAILABLE' }) })
  const handle = createMemoryApi({ root, world, readBody: async req => req.body })
  const result = await call(handle, '/api/world-eye/memory', { method: 'POST', body: { gist: 'Not saved yet' } })
  assert.equal(result.statusCode, 503)
  assert.deepEqual(json(result), { ok: false, error: 'MEMORY_WRITE_UNAVAILABLE' })
})

test('别的路径 404；GET 老召回口不归这里', async (t) => {
  const root = makeRoot(t)
  const handle = createMemoryApi({ root, world: fakeWorld() })
  const res = await call(handle, '/api/world-eye/memory/something')
  assert.equal(res.statusCode, 404)
  assert.equal(json(res).error, 'not_found')
})
