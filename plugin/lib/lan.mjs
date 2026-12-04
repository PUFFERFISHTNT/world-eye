#!/usr/bin/env node
/**
 * lib/lan.mjs —— 局域网直连（世界之眼 · 多端能力的第一块，2026-11-24）
 * ============================================================================
 * 主人 18:0x：「只要装了我们的插件和 DSH，同局域网可直连」；「VPS 只当兜底」。
 *
 * 设计：
 *   · 发现：UDP 广播 + 组播 双向发 hello（4 秒一次），同网段的设备互相登记；
 *   · 直连：每台设备在 LAN 上开一个小 HTTP 口（默认 47824），token 校验；
 *   · 兜底：局域网发现不到时，上层（mesh/中转）再接管——这一层不碰外网。
 *
 * 只依赖 node 内置模块，Windows / macOS / Linux / Termux 都能跑。
 *
 * 命令行：
 *   node lib/lan.mjs serve                      # 起发现 + HTTP 口（前台）
 *   node lib/lan.mjs discover [--seconds 6]     # 听 6 秒，打印同网段的设备
 *   node lib/lan.mjs ping <deviceId>            # 向发现到的设备发一次 hello
 *   node lib/lan.mjs token                      # 打印/生成局域网令牌
 * ============================================================================
 */
import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import { clearDshWeb, readDshWeb, writeDshWeb } from './dsh-web.mjs'
import { MESH_PREFIX, createMeshApi } from './mesh-api.mjs'
import { MEDIA_PREFIX, createMediaApi } from './media-api.mjs'
import { agentRoute, makeTaskHttp } from './collab-task-http.mjs'
import { taskAuthority } from './collab-authority.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir, hostname, networkInterfaces, platform, release } from 'node:os'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
/* 被控端三个口（2026-11-25 23:5x）：画面 / 输入 / 命令行。只在这条 LAN 服务里露出。 */
import { applyInput, getFrame, runExec, screenCapabilities } from './screen-lan.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.WORLD_EYE_HOME || join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh', 'world-eye')
const STATE = join(ROOT, 'state')
const TOKEN_FILE = join(STATE, 'lan-token.txt')
const PEERS_FILE = join(STATE, 'lan-peers.json')

export const DISCOVERY_PORT = Number(process.env.WE_LAN_DISCOVERY_PORT) || 47823
export const SERVICE_PORT = Number(process.env.WE_LAN_SERVICE_PORT) || 47824
const MULTICAST = '239.255.42.99'
const MAGIC = 'we-lan-hello/1'

function arg(name, fallback) {
  const a = process.argv.slice(2)
  const i = a.indexOf(`--${name}`)
  return i >= 0 && a[i + 1] && !a[i + 1].startsWith('--') ? a[i + 1] : fallback
}
const has = (name) => process.argv.slice(2).includes(`--${name}`)

function ensureState() {
  if (!existsSync(STATE)) mkdirSync(STATE, { recursive: true })
}

export function readConfig() {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8')) || {}
  } catch {
    return {}
  }
}

export function readMeshConfig() {
  return readConfig().mesh || {}
}

export function getToken() {
  ensureState()
  if (process.env.WE_MESH_TOKEN) return process.env.WE_MESH_TOKEN
  const fromCfg = readMeshConfig().token
  if (fromCfg) return String(fromCfg)
  if (existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, 'utf8').trim()
  const t = randomBytes(16).toString('hex')
  writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 })
  try { chmodSync(TOKEN_FILE, 0o600) } catch {}
  return t
}

export function deviceId() {
  const cfg = readConfig()
  const explicit = (cfg.mesh && cfg.mesh.deviceId) || (cfg.device && cfg.device.name)
  const raw = String(explicit || hostname() || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return raw || 'device'
}

function deviceRole() {
  const cfg = readConfig()
  return (cfg.device && cfg.device.role) || (cfg.mesh && cfg.mesh.role) || 'hand'
}

export function lanAddresses() {
  const out = []
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue
      out.push({ iface: name, address: item.address, netmask: item.netmask })
    }
  }
  return out
}

function helloPayload() {
  return {
    magic: MAGIC,
    id: deviceId(),
    name: hostname(),
    role: deviceRole(),
    port: SERVICE_PORT,
    caps: ['lan', 'hello', 'status', 'session'],
    version: 1,
    platform: `${platform()}-${release()}`,
    ts: Date.now(),
  }
}

export function readPeers() {
  try { return JSON.parse(readFileSync(PEERS_FILE, 'utf8')) || {} } catch { return {} }
}

// 盘满（ENOSPC）/ 目录没权限时，这个写会抛；而它是在 UDP 回调里被调的，
// 抛出去就是未捕获异常，直接把内核宿主带走（2026-11-26 00:5x 就这么崩过一次，
// 应用弹「应用无法启动或已意外停止」）。邻居表是缓存不是账本，写不进去就跳过，
// 一分钟最多吵一次，绝不让它冒到事件循环上层。
let _peersWarnAt = 0
function savePeers(peers) {
  const now = Date.now()
  for (const [id, p] of Object.entries(peers)) if (now - (p.lastSeen || 0) > 30_000) delete peers[id]
  try {
    ensureState()
    writeFileSync(PEERS_FILE, JSON.stringify(peers, null, 2))
  } catch (e) {
    if (now - _peersWarnAt > 60_000) {
      _peersWarnAt = now
      try { console.error(`[we-lan] 邻居表写不进去（继续跑，不影响发现）：${e && e.code ? e.code : e}`) } catch {}
    }
  }
}

/* ─────────────────────────── 发现（UDP） ─────────────────────────── */

export function startDiscovery({ onPeer } = {}) {
  const peers = readPeers()
  const sock = createSocket({ type: 'udp4', reuseAddr: true })
  sock.on('error', () => {})
  const handleHello = (buf, rinfo) => {
    let msg
    try { msg = JSON.parse(buf.toString('utf8')) } catch { return }
    if (!msg || msg.magic !== MAGIC || !msg.id) return
    if (msg.id === deviceId()) return
    if (!msg.port) return
    const prev = peers[msg.id]
    const peer = {
      id: msg.id,
      name: msg.name || msg.id,
      role: msg.role || 'hand',
      host: rinfo.address,
      port: Number(msg.port),
      caps: Array.isArray(msg.caps) ? msg.caps : [],
      platform: msg.platform || '',
      lastSeen: Date.now(),
    }
    peers[msg.id] = peer
    savePeers(peers)
    if (!prev || prev.host !== peer.host) onPeer?.(peer)
  }
  // 这一条回调里任何一处抛异常都会顶到 dgram 层、掀翻整个内核宿主，
  // 所以兜住：丢一条邻居报文无所谓，应用不能为它崩。
  sock.on('message', (buf, rinfo) => { try { handleHello(buf, rinfo) } catch {} })
  sock.bind(DISCOVERY_PORT, () => {
    sock.setBroadcast(true)
    try { sock.addMembership(MULTICAST) } catch {}
    const tick = () => {
      const payload = Buffer.from(JSON.stringify(helloPayload()))
      sock.send(payload, 0, payload.length, DISCOVERY_PORT, '255.255.255.255', () => {})
      sock.send(payload, 0, payload.length, DISCOVERY_PORT, MULTICAST, () => {})
    }
    tick()
    const timer = setInterval(tick, 4000)
    timer.unref?.()
  })
  return { sock, peers }
}

/* ───────────────────── 会话（在这台跑一句，R3/R6） ─────────────────────
 * 主人 2026-11-24 17:5x：「可以选择用谁的大脑…类似以谁为主机」；18:0x：「多端一起干活」。
 * 对端 POST /lan/v1/session {prompt, profile?, timeoutSec?} → 这台起一个 dsh 会话
 * （WORLD_EYE_APP=1，跑的是这台的脑/记忆/工具），跑完把输出原样回去。
 * 传输只走局域网，不经 VPS；token 跟 ping 同一把。
 * ─────────────────────────────────────────────────────────────────── */

const SESSION_MAX_PROMPT = 4000
const SESSION_DEFAULT_SEC = 120
let sessionRunning = 0

/** 找这台机器上的 dsh：环境变量 > config.lan.dshPath > 常见路径 > PATH 里的 dsh */
export function resolveDsh() {
  if (process.env.WE_LAN_DSH) return process.env.WE_LAN_DSH
  const cfg = readConfig()
  if (cfg.lan && cfg.lan.dshPath) return String(cfg.lan.dshPath)
  if (process.platform === 'win32') return 'dsh.cmd'
  const home = process.env.HOME || ''
  for (const p of [home && join(home, '.local/bin/dsh'), '/usr/local/bin/dsh', '/opt/homebrew/bin/dsh']) {
    if (p && existsSync(p)) return p
  }
  return 'dsh'
}

/** 会话默认用哪个 profile：env > config.lan.sessionProfile > config.mesh.sessionProfile > world-eye */
export function sessionProfile() {
  const cfg = readConfig()
  return String(
    process.env.WE_LAN_SESSION_PROFILE
    || (cfg.lan && cfg.lan.sessionProfile)
    || (cfg.mesh && cfg.mesh.sessionProfile)
    || 'world-eye',
  )
}

/** 这个 profile 自己装没装世界之眼插件（装了就不再叠 headless-overlay，免得挂两遍） */
function profileHasWorldEye(prof) {
  try {
    const home = process.env.DSH_HOME || join(process.env.HOME || homedir(), '.dsh')
    const pkg = JSON.parse(readFileSync(join(home, 'profiles', prof, 'package.json'), 'utf8'))
    const bundles = (pkg && pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || []
    return bundles.includes('dsh-world-eye')
  } catch { return false }
}

/**
 * 给 LAN 会话用的瘦 overlay：从醒来那张抄凭据/插件/provider 名单，但丢掉 hindsight 那块。
 * 目的是降延迟——App 一问一答不该为一个向量库多等几秒；用完写 state/lan-session-overlay.yml，
 * 每次会话重抄一遍，provider 名单跟着桌面模型页走，不会放陈。
 */
function buildSlimOverlay() {
  try {
    const src = join(ROOT, 'headless-overlay.yml')
    if (!existsSync(src)) return ''
    const lines = readFileSync(src, 'utf8').split('\n')
    const out = []
    let i = 0
    while (i < lines.length) {
      if (lines[i] === '- insert:') {
        let j = i + 1
        while (j < lines.length && !/^- /.test(lines[j])) j++
        const block = lines.slice(i, j)
        i = j
        if (block.some((l) => /hindsight/.test(l))) continue
        out.push(...block)
        continue
      }
      out.push(lines[i])
      i += 1
    }
    ensureState()
    const dst = join(STATE, 'lan-session-overlay.yml')
    writeFileSync(dst, out.join('\n'))
    return dst
  } catch {
    return ''
  }
}

/** 起一次会话要用的命令：bin + args；不给 profile 就没装插件的 profile 叠醒来那张 overlay（带凭据+插件） */
export function sessionLaunch({ profile } = {}) {
  const prof = String(profile || sessionProfile())
  const cfg = readConfig()
  const args = ['--profile', prof]
  const explicit = cfg.lan && cfg.lan.sessionPatch
  let patch = ''
  if (explicit === undefined) {
    patch = buildSlimOverlay()
    if (!patch) patch = join(ROOT, 'headless-overlay.yml')
  } else {
    patch = String(explicit || '')
  }
  let used = ''
  if (patch && existsSync(patch) && !profileHasWorldEye(prof)) {
    args.push('--patch', patch)
    used = patch
  }
  return { bin: resolveDsh(), args, profile: prof, patch: used }
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolveBody) => {
    let size = 0
    let done = false
    const chunks = []
    const finish = (v) => { if (!done) { done = true; resolveBody(v) } }
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { finish(null); try { req.destroy() } catch {} return }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return finish({})
      try { finish(JSON.parse(raw)) } catch { finish(null) }
    })
    req.on('error', () => finish(null))
  })
}

/* ── 热进程（降延迟，2026-11-24 20:2x 主人：「尽量降低延迟」）─────────────────
 * headless 的 task 支持「- = 从 stdin 读」，所以可以先把进程拉起来让它空转等提示词：
 * 内核 boot 的几秒挪到没人等的时候，真来一句时只花模型的时间。
 * 用掉一个立刻补一个；闲置超过 warmIdleMs 就杀掉，不留常驻负担。
 * ─────────────────────────────────────────────────────────────────── */
const WARM = { child: null, key: '', spawnedAt: 0, buf: '' }

function warmEnabled() {
  // 2026-11-24 22:0x 起热池默认关：探针证明 `dsh -` 收到 stdin 才 boot，省不掉；
  // 低延迟走上面的常驻 harness。要回旧路：WORLD_EYE_LAN_CLI_WARM=1，或 config.lan.warm=true。
  if (process.env.WORLD_EYE_LAN_CLI_WARM === '1') return true
  const cfg = readConfig()
  return !!(cfg.lan && cfg.lan.warm === true)
}
function warmIdleMs() {
  const cfg = readConfig()
  return Number(cfg.lan && cfg.lan.warmIdleMs) || 10 * 60 * 1000
}
function warmKey(launch) {
  return `${launch.profile}|${launch.patch}`
}

export function warmStatus() {
  return {
    enabled: warmEnabled(),
    hasChild: !!WARM.child,
    ageMs: WARM.child ? Date.now() - WARM.spawnedAt : null,
    key: WARM.key || '',
  }
}

/** 拉一个等着读 stdin 的进程（已有一个就不重复拉） */
export function spawnWarm() {
  if (!warmEnabled()) return null
  if (WARM.child && WARM.child.exitCode === null) return WARM.child
  try {
    const launch = sessionLaunch()
    const child = spawn(launch.bin, [...launch.args, '-'], {
      cwd: process.env.HOME || process.cwd(),
      env: { ...process.env, WORLD_EYE_APP: '1', WORLD_EYE_NO_LAN: '1', WORLD_EYE_LAN_WARM: '0' },
      shell: process.platform === 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    WARM.child = child
    WARM.key = warmKey(launch)
    WARM.spawnedAt = Date.now()
    WARM.buf = ''
    const keep = (d) => { WARM.buf = (WARM.buf + d.toString()).slice(-4000) }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.stdin.on('error', () => {})
    child.on('exit', () => {
      if (WARM.child === child) WARM.child = null
      setTimeout(() => { try { spawnWarm() } catch {} }, 1500).unref?.()
      // 定期清掉闲置的
    })
    return child
  } catch {
    return null
  }
}

function killWarm() {
  const c = WARM.child
  WARM.child = null
  if (c) { try { if (process.platform === 'win32') spawn('taskkill', ['/pid', String(c.pid), '/T', '/F']); else c.kill('SIGKILL') } catch {} }
}

/** 认领热进程（key 对不上或已死就返回 null，让调用方走冷启动） */
function claimWarm(profile) {
  if (!WARM.child || WARM.child.exitCode !== null) return null
  if (Date.now() - WARM.spawnedAt > warmIdleMs()) { killWarm(); spawnWarm(); return null }
  let launch
  try { launch = sessionLaunch({ profile }) } catch { return null }
  if (WARM.key !== warmKey(launch)) return null
  const child = WARM.child
  WARM.child = null
  WARM.buf = ''
  spawnWarm() // 用掉一个立刻补一个
  return child
}

/* ── 常驻 harness RPC（2026-11-24 22:0x，多端第 5 张卡）────────────────────
 * 主人的要求是「记得要流式输出，然后尽量降低延迟」。上一班的热池探针证明：`dsh -` 收到
 * stdin 才开始实质启动，boot 躲不掉（写 prompt 后仍 7.7s 出首块）。这一班换路线：
 *   `dsh --profile sdk` 是一个常驻 stdio JSON-RPC harness（initialize / session/prompt /
 *   shutdown；输出走 session.event 和 session.status 推回来）。进程只 boot 一次，之后每句
 *   只发 prompt；实测（Mac，带世界之眼 overlay）boot 8.6s，之后首块 1.5–1.8s，且会话
 *   记得上一句、系统提示就是这台的「我」。
 * 约束：sdk 一次 initialize 固定 provider/model/cwd，换 profile 的请求走旧的 CLI 路径；
 * 一句话一个 sessionId（不污染），进程里会话数超 maxSessions 或闲置超 idleMs 就重起。
 * ─────────────────────────────────────────────────────────────────────── */
const HARNESS = {
  child: null, buf: '', ready: false, starting: null,
  waiters: new Map(), sessions: new Map(), nextId: 1,
  startedAt: 0, lastUsed: 0, err: '', served: 0,
}

function harnessEnabled() {
  if (process.env.WORLD_EYE_LAN_HARNESS === '0') return false
  if (process.env.WORLD_EYE_LAN_WARM === '1') return false
  const cfg = readConfig()
  return !(cfg.lan && cfg.lan.harness === false)
}

function harnessSettings() {
  const cfg = readConfig()
  const h = (cfg.lan && cfg.lan.harnessConfig) || {}
  // 模型：config.lan.harnessConfig > config.model.harness/lan > 默认官方 deepseek-chat。
  // 不跟门房那张（euueu 中转实测首块 8–15s，官方 1.6–3s）——LAN 会话要的是快。
  const m = (cfg.model && (cfg.model.harness || cfg.model.lan)) || {}
  const eff = h.reasoningEffort
  return {
    provider: String(process.env.WE_LAN_HARNESS_PROVIDER || h.provider || m.provider || 'deepseek-official'),
    model: String(process.env.WE_LAN_HARNESS_MODEL || h.model || m.model || 'deepseek-chat'),
    reasoningEffort: eff === null ? undefined : (eff === undefined ? 'off' : String(eff)),
    cwd: String(h.cwd || process.env.HOME || process.cwd()),
    profile: String(h.profile || 'sdk'),
    patch: h.patch ? String(h.patch) : '',
    idleMs: Number(h.idleMs) || 30 * 60 * 1000,
    maxSessions: Number(h.maxSessions) || 50,
  }
}

export function harnessStatus() {
  const s = harnessSettings()
  return {
    enabled: harnessEnabled(),
    ready: HARNESS.ready,
    pid: HARNESS.child ? HARNESS.child.pid : null,
    upMs: HARNESS.startedAt ? Date.now() - HARNESS.startedAt : null,
    idleMs: HARNESS.lastUsed ? Date.now() - HARNESS.lastUsed : null,
    served: HARNESS.served,
    profile: s.profile,
    model: `${s.provider}/${s.model}`,
    reasoningEffort: s.reasoningEffort === undefined ? null : s.reasoningEffort,
    sessions: HARNESS.sessions.size,
  }
}

function harnessRequest(method, params, timeoutMs = 60000) {
  const child = HARNESS.child
  if (!child || child.exitCode !== null) return Promise.reject(new Error('harness 没起来'))
  const id = 'h' + HARNESS.nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      HARNESS.waiters.delete(id)
      reject(new Error(`RPC ${method} 超时 ${timeoutMs}ms`))
    }, timeoutMs)
    HARNESS.waiters.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v) },
      reject: (e) => { clearTimeout(timer); reject(e) },
    })
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    } catch (e) {
      clearTimeout(timer)
      HARNESS.waiters.delete(id)
      reject(e)
    }
  })
}

function harnessFinish(sid, extra = {}) {
  const rec = HARNESS.sessions.get(sid)
  if (!rec) return
  HARNESS.sessions.delete(sid)
  try { rec.done(extra) } catch {}
}

function harnessOnLine(line) {
  if (!line || !line.trim()) return
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.id !== undefined && m.method === undefined) {
    const w = HARNESS.waiters.get(m.id)
    if (w) {
      HARNESS.waiters.delete(m.id)
      if (m.error) w.reject(new Error(m.error.message || 'rpc error'))
      else w.resolve(m.result)
    }
    return
  }
  if (m.method === 'session.event') {
    const { sessionId, event } = m.params || {}
    const rec = sessionId ? HARNESS.sessions.get(sessionId) : null
    if (!rec || !event) return
    if (event.type === 'assistant/message') {
      const blocks = (event.data && event.data.message && event.data.message.content) || []
      const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('')
      if (text) {
        if (!rec.firstAt) rec.firstAt = Date.now() - rec.startedAt
        rec.out += text
        try { rec.onChunk?.(text, false) } catch {}
      }
      return
    }
    if (event.type === 'turn/end') {
      const reason = (event.data && event.data.reason) || {}
      const ok = reason.kind === 'completed' || reason.kind === 'max-tokens'
      harnessFinish(sessionId, ok ? { ok: true } : { ok: false, error: `turn 结束：${reason.kind || '?'}` })
      return
    }
    return
  }
  if (m.method === 'session.status') {
    const { sessionId, status } = m.params || {}
    if (status === 'idle' && sessionId) harnessFinish(sessionId, { ok: true })
  }
}

function harnessAttach(child) {
  HARNESS.buf = ''
  child.stdout.on('data', (d) => {
    HARNESS.buf += d.toString()
    let i
    while ((i = HARNESS.buf.indexOf('\n')) >= 0) {
      const line = HARNESS.buf.slice(0, i)
      HARNESS.buf = HARNESS.buf.slice(i + 1)
      harnessOnLine(line)
    }
  })
  child.stderr.on('data', (d) => {
    HARNESS.err = (HARNESS.err + d.toString()).slice(-4000)
  })
  child.on('error', (e) => { HARNESS.err = (HARNESS.err + `\n[spawn] ${e && e.message ? e.message : e}`).slice(-4000) })
  child.on('exit', () => {
    if (HARNESS.child !== child) return
    HARNESS.child = null
    HARNESS.ready = false
    for (const id of [...HARNESS.waiters.keys()]) {
      const w = HARNESS.waiters.get(id)
      HARNESS.waiters.delete(id)
      try { w.reject(new Error('harness 进程退出')) } catch {}
    }
    for (const [, rec] of HARNESS.sessions) {
      try { rec.done({ ok: false, error: `harness 进程退出${HARNESS.err ? '：' + HARNESS.err.slice(-300) : ''}` }) } catch {}
    }
    HARNESS.sessions.clear()
  })
}

/** 杀掉常驻 harness（下次 ensure 再起） */
export function harnessRestart() {
  const c = HARNESS.child
  HARNESS.child = null
  HARNESS.ready = false
  for (const [, rec] of HARNESS.sessions) {
    try { rec.done({ ok: false, error: 'harness 重起' }) } catch {}
  }
  HARNESS.sessions.clear()
  if (HARNESS.starting) { /* 正在起的那条会自己落到新 child */ }
  if (c) {
    try {
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'])
      else c.kill('SIGKILL')
    } catch {}
  }
}

/** harness 的启动命令：config.lan.harnessConfig.patch 优先（Windows 用），否则照旧从 headless-overlay 抄 */
function harnessLaunch() {
  const s = harnessSettings()
  if (s.patch) {
    return { bin: resolveDsh(), args: ['--profile', s.profile, '--patch', s.patch], profile: s.profile, patch: s.patch }
  }
  return sessionLaunch({ profile: s.profile })
}

/** 确保常驻 harness 在跑（boot 一次；并发调用共享同一次启动） */
export function harnessEnsure() {
  if (!harnessEnabled()) return Promise.resolve(null)
  if (HARNESS.child && HARNESS.child.exitCode === null && HARNESS.ready) return Promise.resolve(HARNESS)
  if (HARNESS.starting) return HARNESS.starting
  HARNESS.starting = (async () => {
    harnessRestart()
    const s = harnessSettings()
    const launch = harnessLaunch()
    const child = spawn(launch.bin, launch.args, {
      cwd: s.cwd,
      env: { ...process.env, WORLD_EYE_APP: '1', WORLD_EYE_NO_LAN: '1', WORLD_EYE_LAN_WARM: '1' },
      shell: process.platform === 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    HARNESS.child = child
    HARNESS.ready = false
    HARNESS.served = 0
    HARNESS.err = ''
    harnessAttach(child)
    child.stdin.on('error', () => {})
    const init = { cwd: s.cwd, provider: s.provider, model: s.model }
    if (s.reasoningEffort !== undefined) init.reasoningEffort = s.reasoningEffort
    try {
      await harnessRequest('initialize', init, 60000)
    } catch (e) {
      try { if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']); else child.kill('SIGKILL') } catch {}
      if (HARNESS.child === child) { HARNESS.child = null; HARNESS.ready = false }
      throw new Error(`常驻 harness boot 失败：${e && e.message ? e.message : e}${HARNESS.err ? '；' + HARNESS.err.slice(-400) : ''}`)
    }
    if (HARNESS.child !== child) throw new Error('harness 在 boot 途中被换掉')
    HARNESS.ready = true
    HARNESS.startedAt = Date.now()
    HARNESS.lastUsed = Date.now()
    return HARNESS
  })()
  return HARNESS.starting.finally(() => { HARNESS.starting = null })
}

/** 在常驻 harness 上跑一句（新会话；onChunk 推的是完整的 assistant 消息，不是 token 增量） */
async function harnessRun(text, { timeoutSec, signal, onChunk } = {}) {
  if (sessionRunning >= 2) return { ok: false, busy: true, error: '这台已经在跑两个会话了，稍等', impl: 'harness' }
  const s = harnessSettings()
  const limit = Math.max(10, Math.min(600, Number(timeoutSec) || SESSION_DEFAULT_SEC))
  const t0 = Date.now()
  sessionRunning += 1
  let released = false
  const release = () => { if (!released) { released = true; sessionRunning -= 1 } }
  try {
    try { await harnessEnsure() } catch (e) {
      release()
      return { ok: false, error: `常驻 harness 起不来：${e && e.message ? e.message : e}`, impl: 'harness' }
    }
    if (!HARNESS.child) { release(); return null }
    const sid = 'lan-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex')
    const rec = { out: '', startedAt: t0, firstAt: 0, onChunk, done: null, timer: null }
    const result = new Promise((resolve) => {
      let settled = false
      rec.done = (extra = {}) => {
        if (settled) return
        settled = true
        clearTimeout(rec.timer)
        release()
        resolve({
          device: deviceId(), profile: s.profile, ms: Date.now() - t0,
          output: rec.out.slice(-12000), impl: 'harness',
          ...(rec.firstAt ? { firstChunkMs: rec.firstAt } : {}),
          ...extra,
        })
      }
      rec.timer = setTimeout(() => {
        // sdk 没有「取消单会话」，卡住就整条重起（boot 一次 8s，比永远卡着强）
        rec.done({ ok: false, timeout: true, error: `超时 ${limit}s` })
        harnessRestart()
      }, limit * 1000)
      if (signal) {
        if (signal.aborted) { rec.done({ ok: false, aborted: true, error: '请求端断了' }); return }
        signal.addEventListener('abort', () => rec.done({ ok: false, aborted: true, error: '请求端断了' }), { once: true })
      }
      HARNESS.sessions.set(sid, rec)
    })
    try {
      await harnessRequest('session/prompt', { sessionId: sid, contentBlocks: [{ type: 'text', text }] })
    } catch (e) {
      rec.done({ ok: false, error: `prompt 失败：${e && e.message ? e.message : e}` })
    }
    HARNESS.lastUsed = Date.now()
    HARNESS.served += 1
    if (HARNESS.served > s.maxSessions) setTimeout(() => { try { harnessRestart() } catch {} }, 8000).unref?.()
    return result
  } catch (e) {
    release()
    return { ok: false, error: `harness 会话失败：${e && e.message ? e.message : e}`, impl: 'harness' }
  }
}

/**
 * 选一条路跑一句：默认走常驻 harness；请求显式要别的 profile、或 harness 被关掉时走旧的
 * CLI 路径（冷起，慢但 profile 随便换）。
 */
export async function runSessionAuto(prompt, opts = {}) {
  const text = String(prompt || '').trim()
  if (!text) return Promise.reject(new Error('prompt 不能为空'))
  const wantProfile = opts.profile ? String(opts.profile) : ''
  if (harnessEnabled()) {
    const s = harnessSettings()
    if (!wantProfile || wantProfile === s.profile) {
      const r = await harnessRun(text, opts)
      if (r) return r
    }
  }
  return runLocalSession(prompt, opts)
}

/**
 * 在本机跑一个 dsh 会话。
 * onChunk(chunk, isErr) —— 有就边跑边吐（流式）；signal 断 → 杀子进程。
 */
export function runLocalSession(prompt, { profile, timeoutSec, cwd, signal, onChunk } = {}) {
  const text = String(prompt || '').trim()
  if (!text) return Promise.reject(new Error('prompt 不能为空'))
  if (text.length > SESSION_MAX_PROMPT) throw new Error(`prompt 太长（>${SESSION_MAX_PROMPT} 字）`)
  const limit = Math.max(10, Math.min(600, Number(timeoutSec) || SESSION_DEFAULT_SEC))
  const launch = sessionLaunch({ profile })
  const t0 = Date.now()
  if (sessionRunning >= 2) return Promise.resolve({ ok: false, busy: true, error: '这台已经在跑两个会话了，稍等' })
  sessionRunning += 1
  const warmChild = claimWarm(profile)
  const child = warmChild || spawn(launch.bin, [...launch.args, text], {
    cwd: cwd || process.env.HOME || process.cwd(),
    env: { ...process.env, WORLD_EYE_APP: '1', WORLD_EYE_NO_LAN: '1', WORLD_EYE_LAN_WARM: '0' },
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (warmChild) {
    // 热进程：stdout/stderr 上的缓冲监听不要了，改成给这一句转发
    warmChild.stdout.removeAllListeners('data')
    warmChild.stderr.removeAllListeners('data')
  }
  return new Promise((res) => {
    let out = ''
    let done = false
    let timer = null
    const kill = () => {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'])
        else child.kill('SIGKILL')
      } catch {}
    }
    const onAbort = () => { kill(); finish({ ok: false, aborted: true, error: '请求端断了' }) }
    const finish = (extra) => {
      if (done) return
      done = true
      sessionRunning -= 1
      if (timer) clearTimeout(timer)
      if (signal) { try { signal.removeEventListener('abort', onAbort) } catch {} }
      res({ device: deviceId(), profile: launch.profile, ms: Date.now() - t0, output: out.slice(-12000), ...extra })
      // 冷启动跑完补一个热进程，下一句就不用再等 boot
      if (!warmChild) { try { spawnWarm() } catch {} }
    }
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }
    timer = setTimeout(() => { kill(); finish({ ok: false, timeout: true, error: `超时 ${limit}s` }) }, limit * 1000)
    child.stdout.on('data', (d) => {
      const s = d.toString()
      out += s
      try { onChunk?.(s, false) } catch {}
    })
    child.stderr.on('data', (d) => {
      const s = d.toString()
      out += s
      try { onChunk?.(s, true) } catch {}
    })
    child.on('error', (e) => finish({ ok: false, error: `起不来 ${launch.bin}：${e && e.message ? e.message : e}` }))
    child.on('close', (code) => finish({ ok: code === 0, code }))
    if (warmChild) {
      try {
        warmChild.stdin.write(text + '\n')
        warmChild.stdin.end()
      } catch (e) {
        finish({ ok: false, error: `热进程 stdin 写不进去：${e && e.message ? e.message : e}` })
      }
    }
  })
}

/** 客户端：让同网段的某台跑一句；默认流式（边跑边回调，首块早到） */
export async function requestSession(peer, prompt, { profile, timeoutSec, onChunk, stream = true } = {}) {
  if (!peer || !peer.host || !peer.port) throw new Error('要一台发现到的设备（带 host/port）')
  const limit = Math.max(10, Math.min(600, Number(timeoutSec) || SESSION_DEFAULT_SEC))
  const r = await fetch(`http://${peer.host}:${peer.port}/lan/v1/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-we-token': getToken(),
      accept: stream ? 'application/x-ndjson' : 'application/json',
    },
    body: JSON.stringify({ prompt, profile, timeoutSec: limit, stream }),
    signal: AbortSignal.timeout(limit * 1000 + 15000),
  })
  const ctype = String(r.headers.get('content-type') || '')
  if (!stream || !ctype.includes('ndjson')) {
    const body = await r.json().catch(() => ({}))
    if (body && typeof body.output === 'string' && onChunk) onChunk(body.output, false)
    return { ok: r.ok && body.ok !== false, http: r.status, ...body, streamed: false }
  }
  const dec = new TextDecoder()
  let buf = ''
  let out = ''
  let doneObj = null
  const handle = (line) => {
    const t = line.trim()
    if (!t) return
    let o
    try { o = JSON.parse(t) } catch { return }
    if (o.hello) return
    if (o.done) { doneObj = o; return }
    if (typeof o.chunk === 'string') {
      out += o.chunk
      try { onChunk?.(o.chunk, !!o.err) } catch {}
    }
  }
  const reader = r.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1) }
  }
  if (buf.trim()) handle(buf)
  const o = doneObj || {}
  return {
    ok: o.ok !== false && r.ok,
    http: r.status,
    device: o.device,
    profile: o.profile || profile,
    ms: o.ms,
    code: o.code,
    error: o.error,
    timeout: o.timeout,
    aborted: o.aborted,
    output: out,
    streamed: true,
  }
}

/* ─────────────────────────── 直连（HTTP） ─────────────────────────── */

function authorized(req) {
  const token = getToken()
  const got = String(req.headers['x-we-token'] || req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!got || got.length !== token.length) return false
  return createHash('sha256').update(got).digest('hex') === createHash('sha256').update(token).digest('hex')
}

/* ── 私网来源闸 + 鉴权失败限速（2026-11-26 安全底账 §二.2 / §二.3）─────────
   规矩（主人定的）：LAN 口只认私网来源，来源不是私网一律 403，不看令牌；
   同一 IP 1 分钟内 10 次鉴权失败 → 封 10 分钟，成功不计数。 */
const AUTH_FAILS = new Map() // ip -> { hits: number[], until: number }
export const AUTH_FAIL_WINDOW_MS = 60_000
export const AUTH_FAIL_LIMIT = 10
export const AUTH_BLOCK_MS = 10 * 60_000

export function normalizeAddr(addr) {
  const s = String(addr || '')
  return s.startsWith('::ffff:') ? s.slice(7) : s
}

export function isPrivateAddress(addr) {
  const ip = normalizeAddr(addr)
  if (!ip) return false
  if (ip === '::1' || ip === 'localhost') return true
  if (ip.startsWith('fe80:') || ip.startsWith('fd') || ip.startsWith('fc')) return true // link-local / ULA
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  if (a === 127 || a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true // 链路本地（手机热点直连也会落到这类）
  return false
}

export function authBlocked(ip, now = Date.now()) {
  const e = AUTH_FAILS.get(normalizeAddr(ip))
  return !!(e && e.until > now)
}

export function noteAuthFailure(ip, now = Date.now()) {
  const key = normalizeAddr(ip)
  const e = AUTH_FAILS.get(key) || { hits: [], until: 0 }
  e.hits = e.hits.filter((t) => now - t < AUTH_FAIL_WINDOW_MS)
  e.hits.push(now)
  if (e.hits.length >= AUTH_FAIL_LIMIT) {
    e.until = now + AUTH_BLOCK_MS
    e.hits = []
  }
  AUTH_FAILS.set(key, e)
  return e
}

export function resetAuthGuard() { AUTH_FAILS.clear() }

export function startService({ onTask, host = '0.0.0.0', port = SERVICE_PORT } = {}) {
  const mesh = createMeshApi({ root: ROOT, readBody })
  const handleAgent = makeTaskHttp({ store: () => taskAuthority(ROOT) })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://lan')
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(obj))
    }
    // 来源不是私网 → 直接 403（不看令牌）；被封的 IP → 429
    const remote = normalizeAddr(req.socket.remoteAddress)
    const authOk = () => {
      if (!isPrivateAddress(remote)) {
        send(403, { ok: false, error: 'private_network_only', remote })
        return false
      }
      if (authBlocked(remote)) {
        send(429, { ok: false, error: 'too_many_failed_auth', retryAfterSec: AUTH_BLOCK_MS / 1000 })
        return false
      }
      if (!authorized(req)) {
        noteAuthFailure(remote)
        send(401, { ok: false, error: 'unauthorized' })
        return false
      }
      return true
    }
    if (url.pathname === '/lan/v1/hello' && req.method === 'GET') {
      // An unauthenticated discovery probe reveals no identity and consumes no
      // password-guess allowance. All requests carrying credentials use authOk.
      if (isPrivateAddress(remote) && !req.headers['x-we-token'] && !req.headers.authorization) {
        return send(401, { ok: false, error: 'unauthorized' })
      }
      if (!authOk()) return
      // 客户端一握手就把下一句要用的常驻 harness 备好（不占别人的班，只在这台真被连的时候）
      try { harnessEnsure().catch(() => {}) } catch {}
      return send(200, { ok: true, ...helloPayload(), addresses: lanAddresses().map((a) => a.address), impl: harnessEnabled() ? 'harness' : 'cli' })
    }
    if (url.pathname === '/lan/v1/ping' && req.method === 'GET') {
      if (!authOk()) return
      return send(200, { ok: true, from: deviceId(), ts: Date.now() })
    }
    if (url.pathname === '/lan/v1/warm' && req.method === 'GET') {
      if (!authOk()) return
      return send(200, { ok: true, warm: warmStatus(), harness: harnessStatus(), profile: sessionProfile() })
    }
    if (url.pathname === '/lan/v1/status' && req.method === 'GET') {
      if (!authOk()) return
      return send(200, {
        ok: true,
        device: { id: deviceId(), name: hostname(), role: deviceRole(), platform: `${platform()}-${release()}` },
        peers: Object.values(readPeers()),
        ts: Date.now(),
      })
    }
    /* App 直接走 LAN 读设备表（2026-11-26 01:0x 接作业卡 §三.0②）：
       和控制台 8791 的 /api/devices 是同一份投影（含 adb 通道、计数），不反代网页、不经过 VPS。
       动态 import 是为了 lib → console 之间不起静态环（lan.mjs 是 App 和控制台两边都在用的底座）。 */
    if (url.pathname === '/lan/v1/devices' && req.method === 'GET') {
      if (!authOk()) return
      try {
        const { buildDirectory } = await import('../console/devices-api.mjs')
        return send(200, { ok: true, directory: buildDirectory(ROOT) })
      } catch (error) {
        return send(500, { ok: false, error: String(error?.message || error) })
      }
    }
    /* 手机 App「互联」页（2026-11-27 23:5x）：App 的 MeshApi 打 `/.dsh-mesh/v1/*`。
       和 /lan/v1/devices 同一份投影（collectDevices），只是换成 App 认的形状。
       鉴权沿用上面这套：只认私网来源 + 令牌 + 失败封 IP，不另开口子。 */
    if (agentRoute(url.pathname)) {
      if (!isPrivateAddress(remote)) return send(403, { ok: false, error: 'private_network_only' })
      if (authBlocked(remote)) return send(429, { ok: false, error: 'too_many_failed_auth' })
      const reply = res.writeHead.bind(res)
      res.writeHead = (status, ...headers) => {
        if (status === 401) noteAuthFailure(remote)
        return reply(status, ...headers)
      }
      return await handleAgent(req, res, url.pathname)
    }
    if (url.pathname === MESH_PREFIX || url.pathname.startsWith(`${MESH_PREFIX}/`)) {
      if (!authOk()) return
      try {
        return await mesh(req, res, url)
      } catch (error) {
        return send(500, { ok: false, error: String(error?.message || error) })
      }
    }
    /* App「看片与评论」（R-A26④，2026-11-28 23:5x）：和宿主那条一样只读搬运。
       挂在 LAN 口是为了不用重启宿主就能验：`launchctl kickstart` 一下就生效。 */
    if (url.pathname === MEDIA_PREFIX || url.pathname.startsWith(`${MEDIA_PREFIX}/`)) {
      if (!authOk()) return
      try {
        const media = createMediaApi()
        return await media(req, res, url)
      } catch (error) {
        return send(500, { ok: false, error: String(error?.message || error) })
      }
    }
    /* App 选主机（R3，2026-11-28）：把这台机器的 dsh web 交出来。
       手机连的不是这个 LAN 口，而是它指的那台 dsh web；令牌每次重启都变，
       所以现问现给，别让 App 存一份。没开就照实说 dsh_web_off，不编地址。 */
    if (url.pathname === '/lan/v1/host' && req.method === 'GET') {
      const peer = String(req.socket.remoteAddress || '').replace(/^::ffff:/i, '')
      const loopback = peer === '::1' || peer.startsWith('127.')
      if (!req.socket.encrypted && !loopback) return send(403, { ok: false, error: 'secure_transport_required' })
      if (!authOk()) return
      const info = readDshWeb()
      if (!info) return send(200, { ok: false, error: 'dsh_web_off' })
      if (!loopback && !info.baseUrl.startsWith('https://')) {
        return send(403, { ok: false, error: 'secure_transport_required' })
      }
      return send(200, {
        ok: true,
        dsh: { baseUrl: info.baseUrl, token: info.token, name: hostname() },
      })
    }
    if (url.pathname === '/lan/v1/session' && req.method === 'POST') {
      if (!authOk()) return
      const body = await readBody(req)
      if (!body || typeof body.prompt !== 'string') {
        return send(400, { ok: false, error: 'bad_json', hint: '{"prompt":"…","profile":"world-eye","timeoutSec":120,stream:true}' })
      }
      const wantStream = body.stream === true
        || String(req.headers.accept || '').includes('ndjson')
        || String(req.headers.accept || '').includes('event-stream')
      if (!wantStream) {
        try {
          const r = await runSessionAuto(body.prompt, { profile: body.profile, timeoutSec: body.timeoutSec, cwd: body.cwd })
          return send(r.ok ? 200 : (r.busy ? 429 : 504), r)
        } catch (e) {
          return send(400, { ok: false, error: String(e && e.message ? e.message : e) })
        }
      }
      // 流式：连接立刻回 hello（不让 App 干等到第一块），child 吐一块转一块；客户端断开就杀子进程
      const t0 = Date.now()
      try { req.socket?.setNoDelay?.(true) } catch {}
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      })
      try { res.flushHeaders?.() } catch {}
      const writeLine = (o) => { try { res.write(JSON.stringify(o) + '\n') } catch {} }
      writeLine({ hello: true, t: 0, device: deviceId(), profile: String(body.profile || sessionProfile()) })
      const ac = new AbortController()
      res.on('close', () => { if (!res.writableEnded) { try { ac.abort() } catch {} } })
      let r
      try {
        r = await runSessionAuto(body.prompt, {
          profile: body.profile,
          timeoutSec: body.timeoutSec,
          cwd: body.cwd,
          signal: ac.signal,
          onChunk: (chunk, isErr) => writeLine({ t: Date.now() - t0, chunk, ...(isErr ? { err: true } : {}) }),
        })
      } catch (e) {
        writeLine({ done: true, ok: false, ms: Date.now() - t0, error: String(e && e.message ? e.message : e) })
        return res.end()
      }
      writeLine({
        done: true, ok: r.ok, ms: r.ms, code: r.code, profile: r.profile,
        error: r.error, timeout: r.timeout, aborted: r.aborted,
        impl: r.impl, firstChunkMs: r.firstChunkMs,
      })
      return res.end()
    }
    /* 被控端（2026-11-25 23:5x 主人：「每台都能被别的设备看着画面、点着鼠标键盘、还能敲命令行」）：
       同一条 LAN 通道、同一把 token，不引第三方远控。实现都在 lib/screen-lan.mjs。 */
    if (url.pathname === '/lan/v1/screen' && req.method === 'GET') {
      if (!authOk()) return
      const frame = await getFrame({ width: url.searchParams.get('w') })
      if (!frame.ok) return send(frame.code === 'no_desktop' ? 501 : 503, { ok: false, code: frame.code, error: frame.error })
      res.writeHead(200, {
        'content-type': frame.mime,
        'cache-control': 'no-store',
        'x-frame-ms': String(frame.ms),
        'x-frame-width': String(frame.width),
        'x-frame-cached': frame.cached ? '1' : '0',
      })
      return res.end(frame.buffer)
    }
    if (url.pathname === '/lan/v1/screen/input' && req.method === 'POST') {
      if (!authOk()) return
      const body = await readBody(req).catch(() => null)
      if (!body) return send(400, { ok: false, error: 'bad_json' })
      const out = applyInput(body)
      return send(out.ok ? 200 : (out.code === 'locked' ? 423 : 400), out)
    }
    if (url.pathname === '/lan/v1/exec' && req.method === 'POST') {
      if (!authOk()) return
      const body = await readBody(req).catch(() => null)
      if (!body) return send(400, { ok: false, error: 'bad_json' })
      const out = await runExec(body)
      return send(out.ok ? 200 : (out.code === 'timeout' ? 504 : 400), out)
    }
    if (url.pathname === '/lan/v1/screen/capabilities' && req.method === 'GET') {
      if (!authOk()) return
      return send(200, { ok: true, ...screenCapabilities() })
    }
    send(404, { ok: false, error: 'not_found' })
  })
  // 端口被占（同一台机器另一个实例）不算错：局域网里有一份在听就够了
  server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE') return
    try { console.error('[we-lan] service error:', e && e.message ? e.message : e) } catch {}
  })
  try {
    server.listen(port, host, () => {})
  } catch {}
  const onExit = () => { killWarm(); harnessRestart() }
  process.once('exit', onExit)
  const onSignal = () => { killWarm(); harnessRestart(); process.exit(0) }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  const sweeper = setInterval(() => {
    // 常驻 harness 是主路：闲置太久就收掉，不白占内存；热池是旧路（默认关）
    if (harnessEnabled()) {
      const s = harnessSettings()
      if (HARNESS.child && HARNESS.sessions.size === 0 && Date.now() - HARNESS.lastUsed > s.idleMs) {
        try { harnessRestart() } catch {}
      }
      return
    }
    if (!WARM.child) { try { spawnWarm() } catch {}; return }
    if (Date.now() - WARM.spawnedAt > warmIdleMs()) { killWarm(); try { spawnWarm() } catch {} }
  }, 60_000)
  sweeper.unref?.()
  server.on('close', () => clearInterval(sweeper))
  return server
}

/* ─────────────────────────── CLI ─────────────────────────── */

async function cmdServe() {
  const { peers } = startDiscovery({
    onPeer: (p) => console.log(`[found] ${p.id} ${p.host}:${p.port} (${p.name})`),
  })
  startService()
  console.log(`[we-lan] id=${deviceId()} role=${deviceRole()} port=${SERVICE_PORT} discovery=${DISCOVERY_PORT}`)
  console.log(`[we-lan] token=${getToken()}`)
  console.log(`[we-lan] waiting for peers...`)
  const timer = setInterval(() => {
    const list = Object.values(peers)
    if (list.length) console.log(`[peers] ${list.map((p) => `${p.id}@${p.host}`).join(', ')}`)
  }, 15000)
  timer.unref?.()
}

async function cmdDiscover() {
  const seconds = Number(arg('seconds', 6))
  const { peers } = startDiscovery()
  await new Promise((r) => setTimeout(r, seconds * 1000))
  const list = Object.values(peers)
  if (!list.length) console.log('[we-lan] no peers in %ds (same subnet? firewall?)', seconds)
  for (const p of list) console.log(`${p.id}\t${p.host}:${p.port}\t${p.role}\t${p.name}\t${p.platform}`)
  process.exit(0)
}

async function cmdPing() {
  const target = process.argv.slice(3).find((x) => !x.startsWith('--'))
  const peers = Object.values(readPeers())
  const p = peers.find((x) => x.id === target)
  if (!p) { console.error(`[we-lan] unknown peer "${target}"; known: ${peers.map((x) => x.id).join(', ') || '(none)'}`); process.exit(2) }
  const res = await fetch(`http://${p.host}:${p.port}/lan/v1/ping`, { headers: { 'x-we-token': getToken() } })
  console.log(JSON.stringify(await res.json(), null, 2))
}

async function cmdSession() {
  const rest = process.argv.slice(3).filter((x) => !x.startsWith('--'))
  const target = rest[0]
  const prompt = rest.slice(1).join(' ').trim()
  if (!target || !prompt) {
    console.error('usage: node lib/lan.mjs session <deviceId> "<prompt>" [--seconds 120] [--profile world-eye] [--stream]')
    process.exit(2)
  }
  const p = Object.values(readPeers()).find((x) => x.id === target)
  if (!p) {
    console.error(`[we-lan] unknown peer "${target}"; known: ${Object.values(readPeers()).map((x) => x.id).join(', ') || '(none)'}`)
    process.exit(2)
  }
  const live = has('stream')
  let firstAt = 0
  const t0 = Date.now()
  const r = await requestSession(p, prompt, {
    profile: arg('profile', undefined),
    timeoutSec: Number(arg('seconds', SESSION_DEFAULT_SEC)),
    onChunk: live ? (chunk, isErr) => {
      if (!firstAt) { firstAt = Date.now() - t0; console.error(`[we-lan] 首块 ${firstAt}ms`) }
      process.stdout.write(chunk)
    } : undefined,
  })
  if (live) console.error('\n---')
  const { output, ...summary } = r
  console.log(JSON.stringify({ ...summary, firstChunkMs: firstAt || undefined, chars: (output || '').length }, null, 2))
  process.exit(r.ok ? 0 : 1)
}

async function main() {
  const cmd = process.argv[2] || 'discover'
  if (cmd === 'serve') return cmdServe()
  if (cmd === 'discover') return cmdDiscover()
  if (cmd === 'ping') return cmdPing()
  if (cmd === 'session') return cmdSession()
  if (cmd === 'token') return console.log(getToken())
  console.error('usage: node lib/lan.mjs serve|discover [--seconds N]|ping <id>|session <id> "<prompt>" [--seconds N] [--stream]|token')
  process.exit(2)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) main()
