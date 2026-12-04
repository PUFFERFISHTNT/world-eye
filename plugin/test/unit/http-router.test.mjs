/**
 * test/unit/http-router.test.mjs —— R3 控制台 HTTP 入口层的合同
 * 跑：node --test test/unit/http-router.test.mjs
 *
 * 只测「怎么解析、怎么命中」；真实服务仍是 console/server.mjs。
 * 最后一条守搬迁边界：health / summary 只能出现在 EARLY_ROUTES，不能再留一条老 if。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRouteTable, parseRequest, readBody, sendJson } from '../../console/http/router.mjs'

function fakeReq({ url = '/', method = 'GET', host = '127.0.0.1:8791', chunks = null } = {}) {
  const req = { url, method, headers: host ? { host } : {} }
  if (chunks) {
    req[Symbol.asyncIterator] = async function* () {
      for (const c of chunks) yield c
    }
  }
  return req
}

function fakeRes() {
  const out = { code: 0, headers: null, body: '' }
  return {
    out,
    writeHead(code, headers) { out.code = code; out.headers = headers },
    end(body) { out.body = String(body || '') },
  }
}

test('parseRequest：path / query / method 都解出来，method 归一大写', () => {
  const p = parseRequest(fakeReq({ url: '/api/reading?slug=ga&x=1&x=2', method: 'post' }))
  assert.equal(p.path, '/api/reading')
  assert.deepEqual(p.query.getAll('x'), ['1', '2'])
  assert.equal(p.query.get('slug'), 'ga')
  assert.equal(p.method, 'POST')
})

test('parseRequest：没有 host 头也能解，中文 query 解码正确', () => {
  const p = parseRequest(fakeReq({ url: '/api/search?q=%E6%B1%90', host: '' }))
  assert.equal(p.path, '/api/search')
  assert.equal(p.query.get('q'), '汐')
})

test('route table：同方法优先，其次 * 兜底，方法不符返回 null', () => {
  const get = () => 'get'
  const any = () => 'any'
  const t = createRouteTable([
    { method: 'GET', path: '/api/x', handler: get },
    { method: '*', path: '/api/x', handler: any },
    { method: '*', path: '/api/only-any', handler: any },
  ])
  assert.equal(t.resolve('GET', '/api/x').handler(), 'get')
  assert.equal(t.resolve('POST', '/api/x').handler(), 'any')
  assert.equal(t.resolve('GET', '/api/only-any').handler(), 'any')
  assert.equal(t.resolve('GET', '/api/nope'), null)
  assert.equal(t.size, 3)
})

test('route table：重复登记 / 路径不是 / 开头 / 缺 handler 都当场抛', () => {
  assert.throws(() => createRouteTable([
    { path: '/api/x', handler: () => {} },
    { path: '/api/x', handler: () => {} },
  ]), /重复登记/)
  assert.throws(() => createRouteTable([{ path: 'api/x', handler: () => {} }]), /必须 \/ 开头/)
  assert.throws(() => createRouteTable([{ path: '/api/x' }]), /缺 handler/)
})

test('sendJson：状态码 / content-type / no-store / JSON 正文', () => {
  const res = fakeRes()
  sendJson(res, 200, { ok: true, n: 1 })
  assert.equal(res.out.code, 200)
  assert.equal(res.out.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.out.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(res.out.body), { ok: true, n: 1 })
})

test('readBody：JSON 解析 / 空 body 给 {} / 超限抛 / 坏 JSON 抛', async () => {
  assert.deepEqual(await readBody(fakeReq({ chunks: ['{"a":', '1}'] })), { a: 1 })
  assert.deepEqual(await readBody(fakeReq({ chunks: [] })), {})
  await assert.rejects(() => readBody(fakeReq({ chunks: ['x'.repeat(30)] }), 10), /请求体太大了/)
  await assert.rejects(() => readBody(fakeReq({ chunks: ['{bad'] })), SyntaxError)
})

test('搬迁边界：summary / health 只在 EARLY_ROUTES，老 if 链里不许留第二条', () => {
  const src = readFileSync(fileURLToPath(new URL('../../console/server.mjs', import.meta.url)), 'utf8')
  assert.match(src, /path: '\/api\/summary'/)
  assert.match(src, /path: '\/api\/health'/)
  assert.doesNotMatch(src, /if \(path === '\/api\/summary'\)/)
  assert.doesNotMatch(src, /if \(path === '\/api\/health'\)/)
})

test('搬迁边界 R3 第四刀：caps / models 只在先行路由表，老 if 链里不许留第二条', () => {
  const src = readFileSync(fileURLToPath(new URL('../../console/server.mjs', import.meta.url)), 'utf8')
  for (const p of ['/api/caps', '/api/models']) {
    assert.match(src, new RegExp(`method: 'GET', path: '${p}'`), `${p} 的 GET 应该在表里`)
    assert.match(src, new RegExp(`method: 'POST', path: '${p}'`), `${p} 的 POST 应该在表里`)
    assert.doesNotMatch(src, new RegExp(`if \\(path === '${p}'`), `${p} 不该还有老 if`)
  }
  /* 只登记 GET/POST：别的 method 依旧落到静态那层 404，别在表里写成 '*' 放宽语义。 */
  assert.doesNotMatch(src, /method: '\*', path: '\/api\/(caps|models)'/)
})
