/**
 * console/http/static.mjs —— 控制台的静态文件：MIME、越权路径、__BUILD__ 指纹
 * ============================================================================
 * R3 第二刀（2026-11-24 出海）：从 console/server.mjs 末尾那段「// 静态」整段搬出来。
 * 手册要求：路径、状态码、content-type、回退全部和旧代码一致，只换位置。
 *
 * 旧行为逐条照抄（没有顺手改）：
 *   · '/' → '/index.html'
 *   · 先 normalize，再抹掉开头的 '../'；join 之后必须仍在 here 里，否则 404
 *   · 文件不存在 / 是个目录 → 404，正文 'not found'
 *   · index.html 里的 __BUILD__ 换成 app.js 的 mtime —— 页面刷不新就是这里丢的
 *   · 一律 no-cache
 *
 * 边界：不碰业务、不读 config，只认 here + pathname。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'

/** 旧的 MIME 表（逐项一致）。认不出来的后缀按二进制发。 */
export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
}

/**
 * 造一个静态文件处理器：serveStatic(res, pathname) —— 自己写 head / body，返回 undefined。
 * here 是静态根（server.mjs 里就是 HERE，console/ 目录）。
 */
export function createStaticHandler({ here, mime = MIME, index = 'index.html', buildFrom = 'app.js' } = {}) {
  const base = String(here || '')
  const buildFile = join(base, buildFrom)
  return function serveStatic(res, pathname) {
    const file = pathname === '/' ? `/${index}` : pathname
    const safe = normalize(file).replace(/^(\.\.[/\\])+/, '')
    const p = join(base, safe)
    if (!p.startsWith(base) || !existsSync(p) || statSync(p).isDirectory()) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const buf = readFileSync(p)
    /* 静态文件没有指纹时，页面不刷新就一直是旧的。给 index.html 里引的 app.js/style.css
     * 打上 app.js 的 mtime（__BUILD__），页面上也显示这个时间，一眼看出是不是刚才那版。 */
    let body = buf
    if (p.endsWith(index)) {
      let v = 0
      try { v = Math.floor(statSync(buildFile).mtimeMs) } catch { /* 拿不到就留 0 */ }
      body = Buffer.from(buf.toString('utf8').replaceAll('__BUILD__', String(v)))
    }
    res.writeHead(200, { 'content-type': mime[extname(p)] || 'application/octet-stream', 'cache-control': 'no-cache' })
    res.end(body)
  }
}
