import { createHash, timingSafeEqual } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

const COOKIE_NAME = 'we_console'
const PUBLIC_ICONS = new Set(['/favicon.ico', '/icon.png'])

// 由入口注入同步读取函数（如 readFileSync）；这里不直接碰文件或网络。
export function readToken({ env = process.env, readFile } = {}) {
  const fromEnv = env.WORLD_EYE_CONSOLE_TOKEN?.trim()
  if (fromEnv) return fromEnv
  if (!readFile) return ''

  const root = env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
  try {
    return readFile(join(root, 'state', 'console-token.txt'), 'utf8')?.toString().trim() ?? ''
  } catch (error) {
    // 文件确实没配置才关闸；权限等读错不能悄悄变成免鉴权。
    if (error?.code === 'ENOENT') return ''
    throw error
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest()

function matches(value, expected) {
  if (typeof value !== 'string' || !value) return false
  // 只比较固定长度摘要；不要按原始 token 的长度提前返回，免得泄露其长度。
  const actual = sha256(value)
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function queryToken(query) {
  return typeof query?.get === 'function' ? query.get('t') : query?.t
}

function cookieToken(cookie) {
  if (typeof cookie !== 'string') return undefined
  for (const pair of cookie.split(';')) {
    const equals = pair.indexOf('=')
    if (equals < 0 || pair.slice(0, equals).trim() !== COOKIE_NAME) continue
    try { return decodeURIComponent(pair.slice(equals + 1).trim()) } catch { return undefined }
  }
}

export function authorize({ req, path, token, query }) {
  // 不配 token 时保留现状，不打断每天在用的本地控制台；监听地址另由 checkBind 守住。
  if (!token) return true
  // 只豁免确切的纯静态图标路径；健康检查和其他业务接口都要鉴权。
  if (PUBLIC_ICONS.has(path)) return true

  // Node IncomingMessage 的 header 名已经转为小写。
  const headers = req?.headers ?? {}
  const bearer = typeof headers.authorization === 'string'
    ? /^Bearer[ \t]+(\S+)$/i.exec(headers.authorization)?.[1]
    : undefined
  const expected = sha256(token)
  return matches(headers['x-we-token'], expected)
    || matches(bearer, expected)
    || matches(queryToken(query), expected)
    || matches(cookieToken(headers.cookie), expected)
}

export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]'
    || (typeof host === 'string' && host.toLowerCase() === 'localhost')
}

export function checkBind({ host, token }) {
  if (!token && !isLoopbackHost(host)) return { ok: false, error: 'refuse-non-loopback-without-token' }
  return { ok: true }
}

export function setCookieHeader(token, { secure = false } = {}) {
  // 转义 cookie 分隔符等字符，保证配置的 token 能完整往返。
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`
}

// 入口把返回值用作 Set-Cookie；即使请求已经凭其他方式获准，也只给正确的 query t 换 cookie。
export function queryCookieHeader({ token, query, secure }) {
  if (token && matches(queryToken(query), sha256(token))) return setCookieHeader(token, { secure })
}
