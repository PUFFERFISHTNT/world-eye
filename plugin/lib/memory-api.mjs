/**
 * /api/world-eye/memory —— 手机 App「她记得什么」要的两个口（R-A26，2026-11-28 04:0x）
 * ============================================================================
 * 为什么加（需求 R-A26 原话「就是得要认真写实现我们更个性化的功能」）：App 里已经有
 * 「汐」激活按钮（R-A27）、设备表和互联任务，但**她自己的记忆在手机上看不见**——
 * 早上醒来读的那一屏（memory/projection.md）只有桌面能看到。这一组是两个口：
 *
 *   GET  /api/world-eye/memory/projection
 *        投影原文 + 生成时间 + 条数（热/归档/总）+ 最近 12 条（只给 id/kind/gist/ts/tags，
 *        不带 detail：一屏列表不需要几千字的正文）。
 *   POST /api/world-eye/memory
 *        从手机补一条记忆，走的就是 `eye_remember` 那一个 `world.remember()`
 *        （同一把 memory 锁、同一套去重与 factKey 取代规则，不另写一套写入口）。
 *
 * 边界：
 *   - 只读投影文件 + 只调 world 已有的读/写函数，不自己算记忆、不自己排序；
 *   - 鉴权交给挂载点（DSH 宿主那道门），这里不重复做；
 *   - GET /api/world-eye/memory 那条**旧口仍然归 index.js**（带 q 的召回），这里不抢。
 * ============================================================================
 */
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const MEMORY_PREFIX = '/api/world-eye/memory'

/** 最近记下的一屏给几条：手机上一屏滑两下就到底，多了也是浪费。 */
const RECENT = 12
const GIST_MAX = 200
const DETAIL_MAX = 4000
const WHY_MAX = 2000
const TAGS_MAX = 200
const FACT_KEY_MAX = 60
const KINDS = new Set(['insight', 'note', 'question', 'correction', 'preference', 'world'])

const clip = (value, max) => String(value ?? '').replace(/\u0000/g, '').trim().slice(0, max)

export function createMemoryApi({ root, world, send = sendJson, readBody } = {}) {
  const projectionView = () => {
    let projection = ''
    let generatedAt = null
    try {
      const file = join(root, 'memory', 'projection.md')
      projection = readFileSync(file, 'utf8').trim()
      generatedAt = Math.round(statSync(file).mtimeMs)
    } catch {
      // 还没写过投影（新机器/刚清过）：回空串，页面自己说「她还没醒过一次」。
    }
    let counts = { hot: 0, archived: 0, total: 0 }
    try {
      const status = world.memoryArchiveStatus() || {}
      counts = {
        hot: Number(status.hot) || 0,
        archived: Number(status.archived) || 0,
        total: Number(status.total) || 0,
      }
    } catch {
      // 条数算不出来不影响看投影
    }
    let recent = []
    try {
      const page = world.recall('', { limit: RECENT }) || {}
      recent = (page.records || []).map((row) => ({
        id: String(row.id || ''),
        kind: String(row.kind || ''),
        gist: String(row.gist || ''),
        ts: String(row.ts || ''),
        tags: Array.isArray(row.tags) ? row.tags.slice(0, 6).map(String) : [],
      }))
    } catch {
      // 召回失败就只给投影，别把整页弄成错误
    }
    return { ok: true, projection, generatedAt, counts, recent }
  }

  const rememberFrom = async (req) => {
    if (typeof readBody !== 'function') return { code: 400, body: { ok: false, error: 'no_body_reader' } }
    let body = null
    try {
      body = await readBody(req)
    } catch {
      body = null
    }
    if (!body || typeof body !== 'object') return { code: 400, body: { ok: false, error: 'bad_body' } }
    const gist = clip(body.gist, GIST_MAX)
    if (!gist) {
      return { code: 400, body: { ok: false, error: 'empty_gist', message: '写一句要记的事再存（一句话就够）' } }
    }
    const detail = clip(body.detail, DETAIL_MAX)
    const why = clip(body.why, WHY_MAX)
    const tags = clip(body.tags, TAGS_MAX)
    const kind = KINDS.has(String(body.kind || '')) ? String(body.kind) : 'note'
    const factKey = clip(body.factKey, FACT_KEY_MAX)
    try {
      const saved = await world.remember({
        kind,
        gist,
        detail,
        why,
        tags,
        source: 'app',
        ...(factKey ? { factKey } : {}),
        ...(body.private === true ? { visibility: 'private' } : {}),
      }) || {}
      if (saved.ok !== true || typeof saved.id !== 'string' || !saved.id) {
        if (saved.code === 'LEGACY_MEMORY_FROZEN') {
          return { code: 409, body: { ok: false, error: saved.code } }
        }
        // Legacy lock contention means nothing has been written. Do not tell
        // the phone it can dismiss the note or that other devices can see it.
        return {
          code: saved.status === 'pending' ? 503 : 500,
          body: { ok: false, error: saved.status === 'pending' ? 'MEMORY_WRITE_UNAVAILABLE' : 'MEMORY_NOT_SAVED' },
        }
      }
      return {
        code: 200,
        body: {
          ok: true,
          id: String(saved.id || ''),
          duplicate: Boolean(saved.duplicate),
          ...(saved.warning ? { warning: String(saved.warning) } : {}),
        },
      }
    } catch (error) {
      return { code: 400, body: { ok: false, error: String(error?.message || error) } }
    }
  }

  const handle = async (req, res, url) => {
    const path = url?.pathname || '/'
    const method = req.method || 'GET'
    const rest = path.startsWith(MEMORY_PREFIX) ? path.slice(MEMORY_PREFIX.length) || '/' : null
    if (rest === null) return send(res, 404, { ok: false, error: 'not_found' })

    if ((rest === '/projection' || rest === '/' || rest === '') && method === 'GET') {
      return send(res, 200, projectionView())
    }
    if ((rest === '/' || rest === '') && method === 'POST') {
      const result = await rememberFrom(req)
      return send(res, result.code, result.body)
    }
    return send(res, 404, { ok: false, error: 'not_found', path })
  }

  return handle
}

export function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
}
