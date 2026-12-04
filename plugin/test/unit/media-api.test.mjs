/**
 * test/unit/media-api.test.mjs —— 手机「看片与评论」那组 `/api/world-eye/media`（2026-11-28 23:5x）
 *
 * 钉住四件事：
 *   ① 四个读口在，参数缺了回 400 带人话，不 500；
 *   ② 只搬 bili-read 的结果，不自己改字段（假库返回什么就透什么）；
 *   ③ 写动作一律 405 —— B站 的写只在 eye_bili / eye_publish，别从 App 这边开口子；
 *   ④ 前缀下没有 html 兜底：不认识的路径回 404 JSON。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMediaApi } from '../../lib/media-api.mjs'

function call(handle, path, { method = 'GET' } = {}) {
  return new Promise((resolve) => {
    const req = { method, url: path, headers: {}, socket: { remoteAddress: '127.0.0.1' } }
    const res = {
      statusCode: 0, headers: {}, body: '',
      writeHead(code, headers) { this.statusCode = code; this.headers = headers || {} },
      end(text = '') { this.body = String(text); resolve(this) },
      write() {}, on() {}, once() {}, emit() {},
    }
    handle(req, res, new URL(path, 'http://127.0.0.1'))
  })
}

const json = (res) => JSON.parse(res.body)

function fakeBili(calls = []) {
  return {
    async search({ keyword, num, order }) {
      calls.push(['search', keyword, num, order])
      return { ok: true, keyword, count: 1, items: [{ bvid: 'BV1xx411c7mD', title: '一条片子', play: 12 }] }
    },
    async video({ bvid }) {
      calls.push(['video', bvid])
      return { ok: true, bvid, title: '详情', stat: { view: 1 } }
    },
    async comments({ bvid, num }) {
      calls.push(['comments', bvid, num])
      return { ok: true, bvid, comments: [{ rpid: 1, text: '热评' }] }
    },
    async transcript({ bvid, offset }) {
      calls.push(['transcript', bvid, offset])
      return { ok: true, bvid, chunks: [], total: 0 }
    },
  }
}

test('根路径报出四个读口', async () => {
  const res = await call(createMediaApi({ bili: fakeBili() }), '/api/world-eye/media')
  assert.equal(res.statusCode, 200)
  const body = json(res)
  assert.equal(body.ok, true)
  assert.deepEqual(body.routes, ['/search', '/video', '/comments', '/transcript'])
})

test('搜索：缺关键词 400，正常时透传 bili-read 的结果', async () => {
  const calls = []
  const api = createMediaApi({ bili: fakeBili(calls) })
  const bad = await call(api, '/api/world-eye/media/search')
  assert.equal(bad.statusCode, 400)
  assert.equal(json(bad).error, 'bad_keyword')

  const ok = await call(api, '/api/world-eye/media/search?q=%E6%B5%8B%E8%AF%95&num=3&order=click')
  assert.equal(ok.statusCode, 200)
  const body = json(ok)
  assert.equal(body.items[0].bvid, 'BV1xx411c7mD')
  assert.deepEqual(calls[0], ['search', '测试', 3, 'click'])
})

test('详情 / 评论 / 字幕：都走同一层，缺 bvid 回 400', async () => {
  const api = createMediaApi({ bili: fakeBili() })
  assert.equal((await call(api, '/api/world-eye/media/video')).statusCode, 400)
  assert.equal((await call(api, '/api/world-eye/media/comments')).statusCode, 400)
  assert.equal((await call(api, '/api/world-eye/media/transcript')).statusCode, 400)

  const video = json(await call(api, '/api/world-eye/media/video?bvid=BV1xx411c7mD'))
  assert.equal(video.ok, true)
  assert.equal(video.title, '详情')

  const comments = json(await call(api, '/api/world-eye/media/comments?bvid=BV1xx411c7mD&num=5'))
  assert.equal(comments.comments[0].text, '热评')
})

test('写动作 405：B站 的写不从这里开', async () => {
  const res = await call(createMediaApi({ bili: fakeBili() }), '/api/world-eye/media/search', { method: 'POST' })
  assert.equal(res.statusCode, 405)
  assert.equal(json(res).error, 'method_not_allowed')
})

test('不认识的路径回 404 JSON，不给 html', async () => {
  const res = await call(createMediaApi({ bili: fakeBili() }), '/api/world-eye/media/nope')
  assert.equal(res.statusCode, 404)
  assert.match(String(res.headers['content-type']), /json/)
  assert.equal(json(res).error, 'not_found')
})
