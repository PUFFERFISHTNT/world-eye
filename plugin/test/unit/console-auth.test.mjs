import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  authorize, checkBind, isLoopbackHost, queryCookieHeader, readToken, setCookieHeader,
} from '../../console/http/auth.mjs'

const token = 'console-test-token'
const allowed = ({ headers = {}, path = '/api/health', query, configured = token } = {}) =>
  authorize({ req: { headers }, path, token: configured, query })

test('readToken 优先读 env，否则读运行目录；未配置时返回空字符串', () => {
  const env = { WORLD_EYE_HOME: '/world-eye-test' }
  assert.equal(readToken({
    env: { ...env, WORLD_EYE_CONSOLE_TOKEN: '  env-token\n' },
    readFile: () => assert.fail('有 env token 时不应读取文件'),
  }), 'env-token')
  assert.equal(readToken({
    env: { ...env, WORLD_EYE_CONSOLE_TOKEN: '  ' },
    readFile(path, encoding) {
      assert.equal(path, '/world-eye-test/state/console-token.txt')
      assert.equal(encoding, 'utf8')
      return '  file-token\n'
    },
  }), 'file-token')
  assert.equal(readToken({ env, readFile: () => ' \n' }), '')
  assert.equal(readToken({ env, readFile: () => { throw Object.assign(new Error(), { code: 'ENOENT' }) } }), '')
  const denied = Object.assign(new Error('cannot read token'), { code: 'EACCES' })
  assert.throws(() => readToken({ env, readFile: () => { throw denied } }), { code: 'EACCES' })
})

test('未配置 token 时保留本地访问，包括健康检查和业务接口', () => {
  for (const path of ['/', '/api/health', '/api/config']) {
    assert.equal(allowed({ path, configured: '' }), true)
  }
})

test('配置 token 后，无凭证返回 false（入口应回 401），只豁免指定图标', () => {
  for (const path of ['/', '/api/health', '/api/config', '/api/icon.png', '/other.png']) {
    assert.equal(allowed({ path }), false, path)
  }
  assert.equal(allowed({ path: '/favicon.ico' }), true)
  assert.equal(allowed({ path: '/icon.png' }), true)
})

test('x-we-token、Bearer、query 和 cookie 都接受正确值并拒绝错误值', () => {
  for (const [name, withToken] of Object.entries({
    header: (t) => ({ headers: { 'x-we-token': t } }),
    bearer: (t) => ({ headers: { authorization: `Bearer ${t}` } }),
    query: (t) => ({ query: new URLSearchParams({ t }) }),
    cookie: (t) => ({ headers: { cookie: `other=value; we_console=${t}` } }),
  })) {
    assert.equal(allowed(withToken(token)), true, name)
    assert.equal(allowed(withToken('x'.repeat(token.length))), false, name)
  }
  assert.equal(allowed({ headers: { authorization: `Basic ${token}` } }), false)
  assert.equal(allowed({ headers: { cookie: `not_we_console=${token}; we_console=%` } }), false)
})

test('凭证长度不同会拒绝，timingSafeEqual 不抛异常', () => {
  for (const candidate of ['x', `${token}x`]) {
    assert.equal(allowed({ headers: { 'x-we-token': candidate } }), false)
  }
})

test('无 token 只允许监听 loopback，配置 token 后可监听非 loopback', () => {
  for (const host of ['127.0.0.1', '::1', 'localhost', '[::1]']) {
    assert.equal(isLoopbackHost(host), true)
    assert.deepEqual(checkBind({ host, token: '' }), { ok: true })
  }
  for (const host of ['0.0.0.0', '192.168.1.2', '::', 'localhost.example']) {
    assert.equal(isLoopbackHost(host), false)
    assert.deepEqual(checkBind({ host, token: '' }), { ok: false, error: 'refuse-non-loopback-without-token' })
    assert.deepEqual(checkBind({ host, token }), { ok: true })
  }
})

test('Cookie 有 HttpOnly、SameSite=Strict，安全连接额外加 Secure', () => {
  const header = `we_console=${token}; Path=/; HttpOnly; SameSite=Strict`
  assert.equal(setCookieHeader(token, { secure: false }), header)
  assert.equal(setCookieHeader(token, { secure: true }), `${header}; Secure`)
})

test('只有正确的 query token 才换 cookie，转义后的 token 可以读回', () => {
  const configured = 'a;b=% 密钥'
  const query = new URLSearchParams({ t: configured })
  const header = queryCookieHeader({ token: configured, query, secure: true })
  assert.equal(allowed({ configured, query }), true)
  assert.equal(header, 'we_console=a%3Bb%3D%25%20%E5%AF%86%E9%92%A5; Path=/; HttpOnly; SameSite=Strict; Secure')
  assert.equal(allowed({ configured, headers: { cookie: header.split(';', 1)[0] } }), true)
  assert.equal(queryCookieHeader({ token, query }), undefined)
  assert.equal(queryCookieHeader({ token, query: new URLSearchParams() }), undefined)
  assert.equal(queryCookieHeader({ token: '', query }), undefined)
})
