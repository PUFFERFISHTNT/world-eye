#!/usr/bin/env node
/**
 * 世界之眼 · 服务端（Linux / VPS）
 * ============================================================================
 * 干什么：给几台装了世界之眼的设备当**会合点**——登记它们、看它们还在不在、
 *        以后再由它转发设备之间的活（中转）。不是又一个聊天服务端。
 *
 * 2026-11-26 主人：「Linux去安装我们的服务端代码」「然后只要Mac，Windows，手机
 * 安装了世界之眼插件和DSH或者APP，就可以互相连上」。
 *
 * 边界（守住这三条再谈功能）：
 *   ① 先只做 HTTP + 令牌。TLS 由 nginx 终结，本进程默认只听 127.0.0.1。
 *   ② 编排逻辑不在这里重写：设备台账的投影直接复用插件里的 src/devices.mjs
 *      （同一份代码，Mac 上看到什么、服务器上就看到什么，不出现两套口径）。
 *   ③ 它挂了本地局域网照常用 —— 所以任何情况下都不能让设备「必须先连上服务器」。
 *
 * 鉴权：
 *   - 除健康检查外，控制面一律需要 Bearer；代理使用独立设备凭据。
 *   - 令牌文件默认 /etc/world-eye-server/token，没有就拒起（不静默放开）。
 *
 * 用法：
 *   node src/server.mjs --port 8091 --data /var/lib/world-eye-server
 *   WORLD_EYE_PORT / WORLD_EYE_DATA / WORLD_EYE_TOKEN 环境变量等价。
 * ============================================================================
 */
import { createServer } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { collectDevices } from './devices.mjs'
import { handleMesh, MESH_PREFIX, registeredDirectory } from './mesh.mjs'
import { hostname } from 'node:os'
import { agentRoute, makeTaskHttp, taskRoute } from './dispatch/collab-task-http.mjs'
import { makeShiftTaskHttp, shiftTaskPath } from './dispatch/collab-shift-task-http.mjs'
import { readPrivatePolicy } from './private-policy.mjs'
import { MEMORY_HTTP, openMemoryRuntime } from './memory/runtime.mjs'
import { PRESENCE_HTTP, openPresenceRuntime } from './presence/runtime.mjs'
import { listenOwnerTaskAuthority, ownerTaskAuthority, OWNER_TASK_SOCKET } from './dispatch/owner-bridge.mjs'

const argv = process.argv.slice(2)
const arg = (name, def = '') => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def
}

const PORT = Number(arg('port', process.env.WORLD_EYE_PORT || 8091))
const HOST = arg('host', process.env.WORLD_EYE_HOST || '127.0.0.1')
const DATA = resolve(arg('data', process.env.WORLD_EYE_DATA || '/var/lib/world-eye-server'))
const TOKEN_FILE = arg('token-file', process.env.WORLD_EYE_TOKEN_FILE || '/etc/world-eye-server/token')
const DEVICES_DIR = join(DATA, 'devices')
const STARTED_AT = Date.now()

/* ── 令牌 ────────────────────────────────────────────────────────────────── */
function loadToken() {
  const inline = process.env.WORLD_EYE_TOKEN
  if (inline) return inline.trim().length >= 16 ? inline.trim() : ''
  try {
    const t = readFileSync(TOKEN_FILE, 'utf8').trim()
    return t && t.length >= 16 ? t : ''
  } catch {
    return ''
  }
}
const TOKEN = loadToken()
if (!TOKEN) {
  // 没有令牌就拒起：宁可服务起不来，也不要一个裸的登记口开在公网上。
  console.error(`[world-eye-server] 没有令牌：${TOKEN_FILE} 不存在或太短。先跑 scripts/install.sh 生成，或用 WORLD_EYE_TOKEN 指定。`)
  process.exit(1)
}

function tokenOk(given) {
  if (!given) return false
  const a = Buffer.from(String(given))
  const b = Buffer.from(TOKEN)
  return a.length === b.length && timingSafeEqual(a, b)
}

function authorized(req) {
  const auth = String(req.headers.authorization || '')
  return auth.startsWith('Bearer ') && tokenOk(auth.slice(7).trim())
}

const dispatchFile = join(DATA, 'state', 'dispatch.sqlite')
const dispatchEnabled = process.env.WORLD_EYE_DISPATCH === '1' || existsSync(dispatchFile)
let dispatch
if (dispatchEnabled) {
  try {
    const { openTaskStore } = await import('./dispatch/collab-tasks.mjs')
    dispatch = openTaskStore(dispatchFile)
  } catch {
    console.error('[world-eye-server] 无法打开派活数据库（需 Node.js ≥ 22.13 并拥有数据目录写权限）')
    process.exit(1)
  }
}
const handleTask = makeTaskHttp({ store: () => dispatch })
let memoryRuntime = null
let presenceRuntime = null
let handleShiftTasks
if (process.env.WORLD_EYE_TIDE_TASK_POLICY) {
  try {
    if (!['127.0.0.1', '::1'].includes(HOST)) throw Error('Tide tasks require the private backend')
    handleShiftTasks = makeShiftTaskHttp(dispatch, readPrivatePolicy(process.env.WORLD_EYE_TIDE_TASK_POLICY))
  } catch {
    console.error('[world-eye-server] 无法启动潮信任务接口；请检查专用授权文件及任务权威')
    dispatch?.close()
    process.exit(1)
  }
}
if (process.env.WORLD_EYE_MEMORY_AUTHORITY_CONFIG) {
  try {
    if (!['127.0.0.1', '::1'].includes(HOST)) throw Error('Only the private backend may serve memory')
    memoryRuntime = await openMemoryRuntime({ configFile: process.env.WORLD_EYE_MEMORY_AUTHORITY_CONFIG, dispatch })
  } catch {
    console.error('[world-eye-server] 无法启动记忆权威；检查设备台账、授权文件和私有日志的写锁')
    dispatch?.close()
    process.exit(1)
  }
}
if (process.env.WORLD_EYE_PRESENCE_AUTHORITY_CONFIG) {
  try {
    if (!['127.0.0.1', '::1'].includes(HOST)) throw Error('Only the private backend may serve presence')
    presenceRuntime = await openPresenceRuntime({ configFile: process.env.WORLD_EYE_PRESENCE_AUTHORITY_CONFIG, dispatch })
  } catch {
    console.error('[world-eye-server] 无法启动潮信权威；检查设备台账、授权文件和私有数据库')
    await memoryRuntime?.close()
    dispatch?.close()
    process.exit(1)
  }
}

/* ── 数据 ────────────────────────────────────────────────────────────────── */
function ensureDirs() {
  mkdirSync(DEVICES_DIR, { recursive: true })
}

const readJson = (path) => {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

/** 原子写：先写 .tmp 再 rename，别让进程半路死掉留下半截 JSON。 */
function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(tmp, path)
}

const clean = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/** 设备自己来登记 / 续心跳。id 用设备自己算的稳定标识，没有就给它一个，让它记住。 */
function registerDevice(body) {
  const id = clean(body.id, 120) || `dev-${randomUUID()}`
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(id)) return null
  const now = Date.now()
  const prev = readJson(join(DEVICES_DIR, `${id}.json`)) || {}
  const record = {
    id,
    name: clean(body.name, 120) || prev.name || id,
    platform: clean(body.platform, 40) || prev.platform || 'unknown',
    role: clean(body.role, 40) || prev.role || 'client',
    caps: Array.isArray(body.caps) ? body.caps.map((c) => clean(c, 40)).filter(Boolean).slice(0, 20) : prev.caps || [],
    lastSeen: now,
    firstSeen: prev.firstSeen || now,
  }
  ensureDirs()
  writeJson(join(DEVICES_DIR, `${id}.json`), record)
  return record
}

function listDevices() {
  ensureDirs()
  const view = collectDevices(DATA, { now: Date.now() })
  return {
    ok: true,
    at: view.at,
    counts: view.counts,
    sources: view.sources,
    devices: view.devices,
    server: { uptimeMs: Date.now() - STARTED_AT, version: 1 },
  }
}

/* ── HTTP ────────────────────────────────────────────────────────────────── */
const json = (res, code, value) => {
  const body = JSON.stringify(value, null, 2)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((ok, bad) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { bad(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return ok({})
      try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { bad(new Error('bad json')) }
    })
    req.on('error', bad)
  })
}

const server = createServer(async (req, res) => {
  let url
  try {
    url = new URL(req.url || '/', 'http://localhost')
  } catch {
    return json(res, 400, { ok: false, error: 'BAD_REQUEST_URL' })
  }
  const path = url.pathname.replace(/\/+$/, '') || '/'

  if (path === '/api/health') return json(res, 200, { ok: true, at: Date.now(), uptimeMs: Date.now() - STARTED_AT })

  if (path === shiftTaskPath) {
    return handleShiftTasks ? await handleShiftTasks(req, res) : json(res, 404, { ok: false, error: 'DISPATCH_DISABLED' })
  }
  if (path === '/we/v1/devices') {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    const id = req.headers['x-we-device']
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.authorization || '')?.[1]
    if (!dispatch || typeof id !== 'string' || !token || !dispatch.verifyDevice(id, token)) {
      return json(res, 401, { ok: false, error: 'DEVICE_AUTH_REQUIRED' })
    }
    return json(res, 200, { ok: true, authorityId: dispatch.authorityId, devices: registeredDirectory(dispatch) })
  }
  if (path === MEMORY_HTTP || path.startsWith(`${MEMORY_HTTP}/`)) {
    if (!memoryRuntime) return json(res, 404, { ok: false, error: 'MEMORY_AUTHORITY_DISABLED' })
    return await memoryRuntime.handle(req, res)
  }
  if (path === PRESENCE_HTTP || path.startsWith(`${PRESENCE_HTTP}/`)) {
    if (!presenceRuntime) return json(res, 404, { ok: false, error: 'PRESENCE_AUTHORITY_DISABLED' })
    return await presenceRuntime.handle(req, res)
  }
  if (agentRoute(path)) return await handleTask(req, res, path)
  if (!authorized(req)) return json(res, 401, { ok: false, error: '需要令牌' })

  if (taskRoute(path)) return await handleTask(req, res, path)

  if (path === '/api/devices' && req.method === 'GET') {
    return json(res, 200, listDevices())
  }

  if (path === '/api/devices/register' && req.method === 'POST') {
    let body
    try { body = await readBody(req) } catch (e) { return json(res, 400, { ok: false, error: e.message }) }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { ok: false, error: '要一个 JSON 对象' })
    const device = registerDevice(body)
    if (!device) return json(res, 400, { ok: false, error: 'BAD_DEVICE_ID' })
    return json(res, 200, { ok: true, device })
  }

  /* 手机 App「互联」页（2026-11-28 00:0x）：MeshApi 打 `/.dsh-mesh/v1/*`。
     和 /api/devices 同一份台账（collectDevices），只是换成 App 认的形状。
     鉴权在上面统一做过；回环和代理入口也不绕过控制面令牌。 */
  if (path === MESH_PREFIX || path.startsWith(`${MESH_PREFIX}/`)) {
    const mesh = handleMesh({
      self: { name: hostname(), url: process.env.WORLD_EYE_URL || '' },
      devices: [...listDevices().devices.filter(row => row.channel !== 'self'), ...registeredDirectory(dispatch)],
    })
    if (mesh(req, res, json)) return
  }

  if (path === '/' ) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    return res.end('world-eye-server\nGET /api/health\nGET /api/devices\nPOST /api/devices/register\n')
  }

  return json(res, 404, { ok: false, error: '没有这个接口' })
})

ensureDirs()
const taskSocketGroup = process.env.WORLD_EYE_OWNER_TASK_GROUP
let taskSocket = null
if (taskSocketGroup !== undefined) {
  if (!dispatch || !/^[1-9][0-9]{0,9}$/.test(taskSocketGroup)) throw new Error('enable the task authority and provide a dedicated numeric console group')
  taskSocket = ownerTaskAuthority(dispatch, { memory: memoryRuntime?.ownerSummary })
  await listenOwnerTaskAuthority(taskSocket, OWNER_TASK_SOCKET, Number(taskSocketGroup))
}
server.listen(PORT, HOST, () => {
  console.log(`[world-eye-server] 监听 http://${HOST}:${server.address().port} · 数据 ${DATA} · 令牌 ${TOKEN_FILE}`)
})

// Keep idle queues honest even when no authenticated agent is polling.
const upkeep = dispatch ? setInterval(() => {
  try { dispatch.maintain() }
  catch { console.error('[world-eye-server] 暂时无法更新任务超时状态') }
}, 10_000) : null
upkeep?.unref()

const close = listener => new Promise(resolve => listener ? listener.close(resolve) : resolve())
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, async () => {
    clearInterval(upkeep)
    await Promise.all([close(server), close(taskSocket)])
    await memoryRuntime?.close()
    presenceRuntime?.close()
    dispatch?.close()
    process.exit(0)
  })
}
