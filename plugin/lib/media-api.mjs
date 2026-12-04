/**
 * /api/world-eye/media —— 手机 App「看片与评论」要的几个读口（R-A26④，2026-11-28 23:4x）
 * ============================================================================
 * 为什么加：需求文档里 R-A26 的第四块「看片与评论」原来是 ❌ —— App 里一条都没有，
 * 插件也没把能力包成 HTTP（`eye_bili` / `eye_douyin` 只在工具层）。这一层只做
 * **搬运**：把 `lib/bili-read.mjs` 已有的 search / video / comments / transcript
 * 原样交给持有宿主令牌的人，不在这里重写抓取、不自己拼字段。
 *
 *   GET /api/world-eye/media/search?q=关键词&num=10&order=totalrank
 *   GET /api/world-eye/media/video?bvid=BV...
 *   GET /api/world-eye/media/comments?bvid=BV...&num=20
 *   GET /api/world-eye/media/transcript?bvid=BV...&offset=0&chunkSeconds=300
 *
 * 边界（和 memory-api 同一套）：
 *   - 只读：这四个口都不写任何东西（B站 的写动作在 eye_bili / eye_publish 那边，别从这儿开口子）；
 *   - 鉴权交给挂载点（DSH 宿主那道门 / LAN 口的私网+令牌闸），这里不重复做；
 *   - 上游函数自己的错误原样往回带（`{ok:false,error}`），不吞成 500。
 * ============================================================================
 */
import * as biliRead from './bili-read.mjs'

export const MEDIA_PREFIX = '/api/world-eye/media'

const str = (v, max = 200) => String(v ?? '').replace(/\u0000/g, '').trim().slice(0, max)

function int(value, fallback, max) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.floor(n), max)
}

export function createMediaApi({ send = sendJson, bili = biliRead } = {}) {
  const handle = async (req, res, url) => {
    const p = url.pathname.startsWith(MEDIA_PREFIX) ? url.pathname.slice(MEDIA_PREFIX.length) || '/' : url.pathname
    const method = req.method || 'GET'
    const q = url.searchParams

    if (p === '/' || p === '') {
      return send(res, 200, {
        ok: true, api: MEDIA_PREFIX, version: 1,
        routes: ['/search', '/video', '/comments', '/transcript'],
      })
    }

    if (method !== 'GET') {
      return send(res, 405, { ok: false, error: 'method_not_allowed', message: '这几个口只读；B站 的写动作走 eye_bili / eye_publish。' })
    }

    if (p === '/search') {
      const keyword = str(q.get('q') || q.get('keyword'), 80)
      if (!keyword) return send(res, 400, { ok: false, error: 'bad_keyword', message: '要给一个关键词' })
      const order = ['totalrank', 'click', 'pubdate', 'dm'].includes(str(q.get('order'), 20)) ? str(q.get('order'), 20) : 'totalrank'
      const r = await bili.search({ keyword, num: int(q.get('num'), 10, 30), order })
      return send(res, r.ok ? 200 : 502, r)
    }

    if (p === '/video') {
      const bvid = str(q.get('bvid'), 20)
      if (!bvid) return send(res, 400, { ok: false, error: 'bad_bvid', message: '要给一个 BV 号' })
      const r = await bili.video({ bvid })
      return send(res, r.ok ? 200 : 502, r)
    }

    if (p === '/comments') {
      const bvid = str(q.get('bvid'), 20)
      if (!bvid) return send(res, 400, { ok: false, error: 'bad_bvid', message: '要给一个 BV 号' })
      const r = await bili.comments({ bvid, num: int(q.get('num'), 20, 60) })
      return send(res, r.ok ? 200 : 502, r)
    }

    if (p === '/transcript') {
      const bvid = str(q.get('bvid'), 20)
      if (!bvid) return send(res, 400, { ok: false, error: 'bad_bvid', message: '要给一个 BV 号' })
      const r = await bili.transcript({
        bvid,
        chunkSeconds: int(q.get('chunkSeconds'), 300, 1800),
        offset: Math.max(0, Number(q.get('offset')) || 0),
        limit: int(q.get('limit'), 20, 60),
      })
      return send(res, r.ok ? 200 : 502, r)
    }

    return send(res, 404, { ok: false, error: 'not_found', message: `没有这个接口：${method} ${MEDIA_PREFIX}${p}` })
  }

  return handle
}

export function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}
