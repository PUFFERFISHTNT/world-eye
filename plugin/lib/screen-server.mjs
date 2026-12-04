#!/usr/bin/env node
/**
 * lib/screen-server.mjs —— 被控端：把这一台变成「能被局域网里别的设备看着、点着、敲着」的那台
 * ============================================================================
 * 主人 23:3x：「Mac 远程控制 Windows、手机、VPS」「优先同局域网，VPS 中转太慢」
 * 「只靠我们的插件，而不是其他的办法」。所以这不是第三个远控软件，是插件自己的被控端。
 *
 * 用法（在**被控**那台上跑；不需要 DSH 在跑）：
 *   node lib/screen-server.mjs --name example-windows [--port 47824] [--token-file <path>]
 *   环境变量：WE_MESH_TOKEN 或 WORLD_EYE_HOME（默认 ~/.dsh/world-eye）
 *
 * 路由（都要 x-we-token，与控制台同一把 token）：
 *   GET  /lan/v1/screen?w=1100          → image/jpeg 一帧
 *   POST /lan/v1/screen/input           → {action: click|move|drag|type|key|scroll, …}
 *   POST /lan/v1/exec                   → {cmd, timeoutSec}
 *   GET  /lan/v1/screen/capabilities    → 这台的采集/输入/命令各能不能用
 *   GET  /lan/v1/hello                  → 身份（id/name/port/platform/session）
 *
 * 平台：
 *   · win32：调 bin/we-screen.exe（C# 编的，采集+注入都走它）。
 *     ⚠ 2026-11-25 实测：SSH 落在 session 0，gdigrab/CopyFromScreen 抓不到用户桌面（error 5）；
 *       所以这个进程必须活在**用户交互会话**里（计划任务 Interactive 登录时启动），
 *       它自己会报 session 号，控制台看到 session=0 就知道是抓了个空桌面。
 *   · darwin：screencapture -x 抓帧，bin/screenctl 注入（与插件本机路径同一套）。
 *   · 其它：采集/输入都如实回 no_desktop，命令照旧能跑。
 *
 * 不做 WebRTC（要信令要证书）；先保证「看得见、点得着、敲得动」，帧缓存压掉重复截屏。
 * ============================================================================
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname, platform, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = dirname(HERE)
const HOME = () => process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const FRAME_CACHE_MS = 300
const FRAME_DEFAULT_W = 1100
const FRAME_MIN_W = 320
const FRAME_MAX_W = 1600
const EXEC_MAX_SEC = 60
const DISCOVERY_PORT = Number(process.env.WE_LAN_DISCOVERY_PORT) || 47823
const MAGIC = 'we-lan-hello/1'

function args() {
  const out = { name: hostname(), port: 47824, tokenFile: '', noAnnounce: false }
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--name') out.name = argv[++i] || out.name
    else if (a === '--port') out.port = Number(argv[++i]) || out.port
    else if (a === '--token-file') out.tokenFile = argv[++i] || ''
    else if (a === '--no-announce') out.noAnnounce = true
  }
  return out
}

function tokenOf(file) {
  if (process.env.WE_MESH_TOKEN) return String(process.env.WE_MESH_TOKEN).trim()
  const p = file || join(HOME(), 'state', 'lan-token.txt')
  try { return readFileSync(p, 'utf8').trim() } catch { return '' }
}

const LOG_FILE = () => join(HOME(), 'logs', 'screen-server.log')
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`
  try { mkdirSync(dirname(LOG_FILE()), { recursive: true }); writeFileSync(LOG_FILE(), line, { flag: 'a' }) } catch { /* ignore */ }
}

/* ───────────────────────────── Windows 那半 ───────────────────────────── */
const WIN_EXE = () => join(PLUGIN_ROOT, 'bin', 'we-screen.exe')

function runExe(bin, argv, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    let child
    try { child = spawn(bin, argv, { windowsHide: true }) } catch (error) { resolve({ ok: false, code: 'spawn_failed', error: String(error.message || error) }); return }
    let out = ''
    let err = ''
    let done = false
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } if (!done) { done = true; resolve({ ok: false, code: 'timeout', error: `${bin} 超过 ${timeoutMs}ms 没回` }) } }, timeoutMs)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); resolve({ ok: false, code: 'spawn_failed', error: String(e.message || e) }) })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (code !== 0) { resolve({ ok: false, code: 'exit', error: (err || out || `exit ${code}`).slice(0, 300) }); return }
      try { resolve({ ok: true, json: JSON.parse(out.trim() || '{}'), stdout: out }) } catch { resolve({ ok: true, json: {}, stdout: out }) }
    })
  })
}

async function winShot(width) {
  const path = join(tmpdir(), 'we-frame.jpg')
  const started = Date.now()
  const r = await runExe(WIN_EXE(), ['shot', String(width), path])
  if (!r.ok) return { ok: false, code: r.code === 'spawn_failed' ? 'no_helper' : r.code, error: r.error }
  const info = r.json || {}
  let buffer
  try { buffer = readFileSync(path) } catch (e) { return { ok: false, code: 'no_frame', error: String(e.message || e) } }
  return { ok: true, buffer, mime: 'image/jpeg', ms: Date.now() - started, width: width || info.w || 0, native: { w: info.w || 0, h: info.h || 0 } }
}

async function winInfo() {
  const r = await runExe(WIN_EXE(), ['info'], { timeoutMs: 5000 })
  return r.ok ? (r.json || {}) : { ok: false }
}

/* ───────────────────────────── macOS 那半 ───────────────────────────── */
const SCREENCAPTURE = existsSync('/usr/sbin/screencapture') ? '/usr/sbin/screencapture' : 'screencapture'
const SCREENCTL = join(PLUGIN_ROOT, 'bin', 'screenctl')

function macShot(width) {
  return new Promise((resolve) => {
    const path = join(tmpdir(), `we-frame-${process.pid}.jpg`)
    const started = Date.now()
    const child = spawn(SCREENCAPTURE, ['-x', '-t', 'jpg', path], { stdio: 'ignore' })
    child.on('error', (e) => resolve({ ok: false, code: 'no_capture', error: String(e.message || e) }))
    child.on('close', () => {
      try {
        const buffer = readFileSync(path)
        resolve({ ok: true, buffer, mime: 'image/jpeg', ms: Date.now() - started })
      } catch (e) { resolve({ ok: false, code: 'no_frame', error: String(e.message || e) }) }
    })
  })
}

function macAct(payload) {
  return new Promise((resolve) => {
    const argv = [payload.action]
    if (payload.action === 'move' || payload.action === 'click') argv.push(String(payload.x), String(payload.y))
    else if (payload.action === 'drag') argv.push(String(payload.x), String(payload.y), String(payload.x2), String(payload.y2))
    else if (payload.action === 'scroll') argv.push(String(payload.x || 0), String(payload.y || 0), String(payload.dy || 0))
    else if (payload.action === 'type') argv.push(String(payload.text || ''))
    else if (payload.action === 'key') argv.push(String(payload.key || ''), String(payload.mods || ''))
    const child = spawn(SCREENCTL, argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('error', (e) => resolve({ ok: false, code: 'no_helper', error: String(e.message || e) }))
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true, action: payload.action, out: out.slice(0, 300) })
      else resolve({ ok: false, code: /lock/i.test(out) ? 'locked' : 'inject_failed', error: out.slice(0, 300) || `exit ${code}` })
    })
  })
}

/* ───────────────────────────── 一帧（带缓存） ───────────────────────────── */
let cache = { at: 0, buffer: null, meta: null }
let lastFrame = { w: 0, h: 0, nativeW: 0, nativeH: 0 }

async function frame({ width } = {}) {
  const w = Math.max(FRAME_MIN_W, Math.min(FRAME_MAX_W, Number(width) || FRAME_DEFAULT_W))
  if (cache.buffer && Date.now() - cache.at < FRAME_CACHE_MS) {
    return { ok: true, buffer: cache.buffer, mime: cache.meta.mime, ms: 0, cached: true, width: cache.meta.width }
  }
  const shot = platform() === 'win32' ? await winShot(w) : await macShot(w)
  if (!shot.ok) return shot
  cache = { at: Date.now(), buffer: shot.buffer, meta: { ...shot } }
  if (shot.native && shot.native.w) lastFrame = { w, h: 0, nativeW: shot.native.w, nativeH: shot.native.h }
  return shot
}

/* ───────────────────────────── 输入 ───────────────────────────── */
const VK = {
  enter: 0x0d, return: 0x0d, tab: 0x09, esc: 0x1b, escape: 0x1b, space: 0x20,
  backspace: 0x08, delete: 0x2e, up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, win: 0x5b, cmd: 0x5b, meta: 0x5b,
  alt: 0x12, ctrl: 0x11, shift: 0x10, f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75,
}
function vkOf(name) {
  const k = String(name || '').trim().toLowerCase()
  if (VK[k] !== undefined) return VK[k]
  if (/^[a-z]$/.test(k)) return k.toUpperCase().charCodeAt(0)
  if (/^[0-9]$/.test(k)) return 0x30 + Number(k)
  if (/^f([1-9]|1[0-2])$/.test(k)) return 0x6f + Number(k.slice(1))
  return 0
}

/** 帧坐标 → 虚拟桌面物理像素（页面送的是它看见的那张图的像素）。 */
function toScreen(payload) {
  const fw = Number(payload.frameWidth) || lastFrame.w || 0
  const fh = Number(payload.frameHeight) || 0
  const vw = lastFrame.nativeW || fw || 0
  const vh = lastFrame.nativeH || fh || 0
  const x = Number(payload.x)
  const y = Number(payload.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { x, y }
  if (!fw || !vw) return { x: Math.round(x), y: Math.round(y) }
  return { x: Math.round(x * vw / fw), y: Math.round(y * vh / fh) }
}

async function input(payload = {}) {
  const action = String(payload.action || '')
  if (!['click', 'move', 'drag', 'type', 'key', 'scroll'].includes(action)) {
    return { ok: false, code: 'bad_action', error: 'action 只认 click / move / drag / type / key / scroll' }
  }
  if (platform() !== 'win32') {
    if (platform() === 'darwin') return macAct(payload)
    return { ok: false, code: 'no_desktop', error: '这台的输入注入还没接' }
  }
  const pt = toScreen(payload)
  let argv
  if (action === 'move') argv = ['move', String(pt.x), String(pt.y)]
  else if (action === 'click') argv = ['click', String(pt.x), String(pt.y), String(payload.button || 'left')]
  else if (action === 'drag') {
    const to = toScreen({ ...payload, x: payload.x2, y: payload.y2 })
    argv = ['drag', String(pt.x), String(pt.y), String(to.x), String(to.y)]
  } else if (action === 'scroll') argv = ['scroll', String(pt.x || 0), String(pt.y || 0), String(payload.dx || 0), String(payload.dy || 0)]
  else if (action === 'type') argv = ['type', Buffer.from(String(payload.text || ''), 'utf8').toString('base64')]
  else {
    const vk = vkOf(payload.key)
    if (!vk) return { ok: false, code: 'bad_key', error: `不认识的键：${payload.key}` }
    const mods = Array.isArray(payload.mods) ? payload.mods.map((m) => String(m).toLowerCase()) : []
    const bits = (mods.includes('ctrl') ? 1 : 0) | (mods.includes('shift') ? 2 : 0) | (mods.includes('alt') ? 4 : 0) | (mods.includes('meta') || mods.includes('cmd') ? 8 : 0)
    argv = ['key', String(vk), String(bits)]
  }
  const r = await runExe(WIN_EXE(), argv)
  if (!r.ok) return { ok: false, code: r.code, error: r.error }
  cache = { at: 0, buffer: null, meta: null }
  return { ok: true, action, out: String(r.stdout || '').trim().slice(0, 200) }
}

/* ───────────────────────────── 命令行 ───────────────────────────── */
function exec(cmd, timeoutSec) {
  const text = String(cmd || '').trim().slice(0, 2000)
  if (!text) return Promise.resolve({ ok: false, code: 'empty', error: '命令是空的' })
  const sec = Math.max(1, Math.min(EXEC_MAX_SEC, Number(timeoutSec) || 15))
  const isWin = platform() === 'win32'
  const file = isWin ? 'powershell' : (process.env.SHELL || '/bin/zsh')
  const argv = isWin ? ['-NoProfile', '-NonInteractive', '-Command', text] : ['-lc', text]
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(file, argv, { windowsHide: true })
    let out = ''
    let err = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, sec * 1000)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: 'spawn_failed', error: String(e.message || e) }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const ms = Date.now() - started
      const timedOut = ms >= sec * 1000 - 60
      log(`exec ${sec}s ${text.slice(0, 80)}`)
      resolve({ ok: code === 0 && !timedOut, code: timedOut ? 'timeout' : (code === 0 ? 'ok' : 'exit'), exit: code, ms, stdout: out.slice(-8000), stderr: err.slice(-3000) })
    })
  })
}

/* ───────────────────────────── HTTP ───────────────────────────── */
const CONFIG = args()
const TOKEN = tokenOf(CONFIG.tokenFile)
if (!TOKEN) {
  console.error('[screen-server] 没有 token：先设置 WE_MESH_TOKEN，或把 lan-token.txt 放好（与控制台同一把）')
  process.exit(1)
}

function send(res, code, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body)
  const payload = isBuf ? body : Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(code, { 'content-type': isBuf ? 'application/octet-stream' : 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(payload)
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { req.destroy(); resolve({}) ; return }
      chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const path = url.pathname
  if (req.method === 'OPTIONS') return send(res, 204, '')
  const given = String(req.headers['x-we-token'] || url.searchParams.get('token') || '')
  if (given !== TOKEN) return send(res, 401, { ok: false, code: 'unauthorized', error: 'token 不对' })

  if (path === '/lan/v1/hello') {
    return send(res, 200, { ok: true, id: CONFIG.name, name: CONFIG.name, port: CONFIG.port, caps: ['lan', 'hello', 'screen', 'input', 'exec'], platform: `${platform()}-${process.arch}`, session: await sessionId() })
  }
  if (path === '/lan/v1/screen/capabilities') {
    const info = platform() === 'win32' ? await winInfo() : { session: 1, interactive: true }
    return send(res, 200, {
      ok: true,
      platform: platform(),
      canCapture: platform() === 'win32' ? Boolean(info.ok) : true,
      canInput: platform() === 'win32' ? Boolean(info.ok) : platform() === 'darwin' && existsSync(SCREENCTL),
      canExec: true,
      session: info.session ?? 0,
      note: platform() === 'win32' && Number(info.session) === 0 ? '在 session 0：能看到服务桌面、看不到用户桌面 → 要用计划任务在登录会话里起' : '',
    })
  }
  if (path === '/lan/v1/screen' && req.method === 'GET') {
    const out = await frame({ width: url.searchParams.get('w') })
    if (!out.ok) return send(res, 503, out)
    return send(res, 200, out.buffer, { 'content-type': out.mime || 'image/jpeg', 'x-frame-ms': String(out.ms || 0), 'x-screen-source': platform() })
  }
  if (path === '/lan/v1/screen/input' && req.method === 'POST') {
    const body = await readBody(req)
    const out = await input(body)
    return send(res, out.ok ? 200 : (out.code === 'locked' ? 423 : 400), out)
  }
  if (path === '/lan/v1/exec' && req.method === 'POST') {
    const body = await readBody(req)
    const out = await exec(body.cmd, body.timeoutSec)
    return send(res, out.ok ? 200 : (out.code === 'timeout' ? 504 : 400), out)
  }
  return send(res, 404, { ok: false, code: 'not_found', error: `没有这条路由：${path}` })
})

function sessionId() {
  return new Promise((resolve) => {
    if (platform() !== 'win32') return resolve(process.pid ? 1 : 0)
    runExe(WIN_EXE(), ['info'], { timeoutMs: 4000 }).then((r) => resolve(r.json?.session ?? -1)).catch(() => resolve(-1))
  })
}

/* ───────────────────────────── 局域网自报家门 ───────────────────────────── */
function announce() {
  if (CONFIG.noAnnounce || process.env.WE_NO_ANNOUNCE) return
  const sock = createSocket({ type: 'udp4' })
  sock.on('error', () => {})
  const payload = () => Buffer.from(JSON.stringify({
    magic: MAGIC, id: CONFIG.name, name: CONFIG.name, role: 'hand', port: CONFIG.port,
    caps: ['lan', 'hello', 'status', 'session', 'screen', 'input', 'exec'], version: 1,
    platform: `${platform()}-${process.arch}`, ts: Date.now(),
  }))
  const tick = () => {
    try {
      const b = payload()
      sock.send(b, 0, b.length, DISCOVERY_PORT, '255.255.255.255', () => {})
      sock.send(b, 0, b.length, DISCOVERY_PORT, '239.255.42.99', () => {})
    } catch { /* ignore */ }
  }
  tick()
  const timer = setInterval(tick, 4000)
  timer.unref?.()
}

server.listen(CONFIG.port, '0.0.0.0', () => {
  log(`listen :${CONFIG.port} name=${CONFIG.name} platform=${platform()}`)
  console.log(`[screen-server] listening :${CONFIG.port} as ${CONFIG.name}`)
  announce()
})
server.on('error', (e) => { log(`listen failed ${e.message}`); console.error('[screen-server]', e.message); process.exit(1) })
