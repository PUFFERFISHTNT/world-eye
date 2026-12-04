/**
 * console/http/router.mjs —— 控制台的 HTTP 入口层：URL 解析 + route table + 读写小工具
 * ============================================================================
 * R3 第一刀（2026-11-23 出海）：从 console/server.mjs 抽出「纯参数解析与 route table」。
 * 手册要求：先搬 health/summary 以及测试开关；旧方法、路径、错误码、别名和回退均一致。
 *
 * 边界：这个模块**不碰文件、不碰业务**。
 *   - parseRequest：一次把 method / path / query 解出来（旧代码是 new URL(...) 取 pathname）
 *   - createRouteTable：只认 method + 精确 path；`*` 是「不看 method」的旧行为
 *   - sendJson / readBody：HTTP 读写，行为照抄 server.mjs 原来的两个小函数
 *
 * 表里只放先行路由；其余几百条仍在 server.mjs 的老 if 链里，等下一刀一段段搬。
 */

/** 解析请求行：返回 { url, path, query, method }。host 只用于拼 base，缺了不影响 path。 */
export function parseRequest(req, fallbackHost = '127.0.0.1') {
  const raw = String((req && req.url) || '/')
  const host = String((req && req.headers && req.headers.host) || fallbackHost)
  const url = new URL(raw, `http://${host}`)
  return {
    url,
    path: url.pathname,
    query: url.searchParams,
    method: String((req && req.method) || 'GET').toUpperCase(),
  }
}

/**
 * 建一张精确路径路由表。
 * routes: [{ method?: 'GET'|'POST'|..., path: '/api/xx', handler(req, res) }]
 * method 缺省或 '*' = 不看方法（旧代码的 if (path === ...) 就是这个语义）。
 * 重复登记直接抛错——宁可起不来，也不让后一条悄悄盖掉前一条。
 */
export function createRouteTable(routes = []) {
  const exact = new Map()
  for (const route of routes) {
    const method = String((route && route.method) || '*').toUpperCase()
    const path = String((route && route.path) || '')
    if (!path.startsWith('/')) throw new Error(`route path 必须 / 开头：${path || '(空)'}`)
    if (typeof route.handler !== 'function') throw new Error(`route 缺 handler：${method} ${path}`)
    const key = `${method} ${path}`
    if (exact.has(key)) throw new Error(`route 重复登记：${key}`)
    exact.set(key, { method, path, handler: route.handler })
  }
  return {
    size: exact.size,
    list: () => [...exact.values()],
    /** 先找同方法，再找 '*'；都没有返回 null。 */
    resolve(method, path) {
      const m = String(method || 'GET').toUpperCase()
      return exact.get(`${m} ${path}`) || exact.get(`* ${path}`) || null
    },
  }
}

/** 统一的 JSON 回包（原 server.mjs 的 sendJson，逐字一致）。 */
export function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/** 读 POST body（控制台只在 127.0.0.1，限制 400KB 防手滑；原 server.mjs 的 readBody，逐字一致）。 */
export async function readBody(req, max = 400000) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > max) throw new Error('请求体太大了')
  }
  return body ? JSON.parse(body) : {}
}
