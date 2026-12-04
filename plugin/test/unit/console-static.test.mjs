/**
 * test/unit/console-static.test.mjs —— R3 第二刀：控制台静态文件的合同
 * 跑：node --test test/unit/console-static.test.mjs
 *
 * 这段代码以前在 server.mjs 末尾，混在几千行 if 链里，谁也不敢动；搬出来是为了让它能单独验。
 * 断言的都是旧代码本来就该有的行为（路径 / 状态码 / content-type / __BUILD__ / 404 正文），
 * 最后一条守住搬迁边界：不许在 server.mjs 里再长回第二份。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MIME, createStaticHandler } from '../../console/http/static.mjs'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'we-static-'))
  writeFileSync(join(dir, 'app.js'), 'console.log(1)\n')
  writeFileSync(join(dir, 'style.css'), 'body{}\n')
  writeFileSync(join(dir, 'index.html'), '<script src="app.js?__BUILD__"></script>\n')
  mkdirSync(join(dir, 'pages'))
  writeFileSync(join(dir, 'pages', 'ia.js'), 'export const a = 1\n')
  return dir
}

function fakeRes() {
  const out = { code: 0, headers: null, body: null }
  return {
    out,
    writeHead(code, headers) { out.code = code; out.headers = headers || null },
    end(body) { out.body = body },
  }
}

const hit = (dir, pathname) => {
  const res = fakeRes()
  createStaticHandler({ here: dir })(res, pathname)
  return res.out
}

test("'/' 读 index.html，__BUILD__ 换成 app.js 的 mtime，no-cache", () => {
  const dir = fixture()
  const out = hit(dir, '/')
  assert.equal(out.code, 200)
  assert.equal(out.headers['content-type'], MIME['.html'])
  assert.equal(out.headers['cache-control'], 'no-cache')
  assert.doesNotMatch(out.body.toString('utf8'), /__BUILD__/)
  const stamp = String(Math.floor(statSync(join(dir, 'app.js')).mtimeMs))
  assert.match(out.body.toString('utf8'), new RegExp(stamp))
})

test('普通静态文件：content-type 按后缀，子目录也认', () => {
  const dir = fixture()
  const js = hit(dir, '/app.js')
  assert.equal(js.code, 200)
  assert.equal(js.headers['content-type'], MIME['.js'])
  const css = hit(dir, '/style.css')
  assert.equal(css.headers['content-type'], MIME['.css'])
  const nested = hit(dir, '/pages/ia.js')
  assert.equal(nested.code, 200)
  assert.match(nested.body.toString('utf8'), /export const a = 1/)
})

test('认不出的后缀按二进制发', () => {
  const dir = fixture()
  writeFileSync(join(dir, 'weird.bin'), 'x')
  assert.equal(hit(dir, '/weird.bin').headers['content-type'], 'application/octet-stream')
})

test('不存在 / 是目录 / 越权路径 → 404，正文 not found', () => {
  const dir = fixture()
  for (const p of ['/nope.js', '/pages', '/../../etc/passwd', '/..%2f..%2fetc/passwd']) {
    const out = hit(dir, p)
    assert.equal(out.code, 404, `应该 404：${p}`)
    if (out.code === 404) assert.equal(String(out.body), 'not found')
  }
})

test('搬迁边界：静态这段只在 http/static.mjs，server.mjs 里只剩一行调用', () => {
  const src = readFileSync(fileURLToPath(new URL('../../console/server.mjs', import.meta.url)), 'utf8')
  assert.match(src, /createStaticHandler\(\{ here: HERE \}\)/)
  assert.match(src, /return serveStatic\(res, path\)/)
  assert.doesNotMatch(src, /const MIME = \{/)
  assert.doesNotMatch(src, /replaceAll\('__BUILD__'/, 'server.mjs 里不该再出现第二份指纹替换')
})
