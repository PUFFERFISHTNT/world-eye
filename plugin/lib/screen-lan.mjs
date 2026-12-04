/**
 * lib/screen-lan.mjs —— 被控端：屏幕帧 / 输入注入 / 命令行（2026-11-25 门房 P1 远程控制）
 * ============================================================================
 * 主人原话（23:3x）：「每台都能被别的设备看着画面、点着鼠标键盘、还能敲命令行」
 * 「只靠我们的插件，而不是其他的办法」「优先同局域网，VPS 中转太慢」。
 *
 * 所以这不是第三个远控软件，而是 dsh-world-eye 自己的一条 LAN 通道：
 *   GET  /lan/v1/screen?w=1100        → image/jpeg 一帧（x-frame-ms 报耗时）
 *   POST /lan/v1/screen/input         → {action: click|move|drag|type|key|scroll, …}
 *   POST /lan/v1/exec                 → {cmd, timeoutSec} 在**那台机器上**跑命令行
 * 鉴权在这条路由外面（startService 里统一 x-we-token），这里只做「问什么答什么」。
 *
 * 低延迟（主人同一句之后补的「记得要低延迟哦」）：
 *   · 帧走 screencapture -t jpg + sips 缩到目标宽（本机实测 ~240ms/帧）；
 *   · 200ms 内的重复请求直接回同一帧，多开几个页面不重复截屏；
 *   · 不做 WebRTC（要信令、要证书），先把「看得见、点得着、敲得动」跑通。
 *
 * 边界：
 *   · 只有 macOS 这一版采集/输入是实的（bin/screenctl + screencapture，2026-10-26 就在）；
 *     Windows 走 PowerShell 的部分等那台在线再测；Linux 无桌面就老实回 no_desktop。
 *   · exec 只给带 token 的局域网请求；命令、耗时都记进 state/screen-actions.log，事后能查。
 *   · 锁屏时点击/打字照旧拒绝（lib/screen.mjs 的规矩，这里不改）。
 * ============================================================================
 */
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { screenAct, screenLocked, screenShot } from './screen.mjs'

/* 缓存窗口 450ms：页面 350ms 轮询时基本都能直接拿现成帧（延迟≈0），
   后台最多每 450ms 真截一次 → 实际 ~2.2 fps、每秒约 2 次截屏的 CPU。 */
const FRAME_CACHE_MS = 450
const FRAME_DEFAULT_W = 1100
const FRAME_MIN_W = 320
const FRAME_MAX_W = 1600
const EXEC_MAX_CMD = 800
const EXEC_DEFAULT_SEC = 15
const EXEC_MAX_SEC = 60
const EXEC_OUT_KEEP = 8000

const HOME = () => process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const LOG = () => join(HOME(), 'state', 'screen-actions.log')

const SCREENCAPTURE = existsSync('/usr/sbin/screencapture') ? '/usr/sbin/screencapture' : 'screencapture'
const SIPS = existsSync('/usr/bin/sips') ? '/usr/bin/sips' : 'sips'

let cached = null // { at, buffer, width, ms }

export const frameCacheMs = FRAME_CACHE_MS

function clampWidth(value) {
  const n = Math.round(Number(value))
  return Number.isFinite(n) && n > 0 ? Math.min(FRAME_MAX_W, Math.max(FRAME_MIN_W, n)) : FRAME_DEFAULT_W
}

function runFile(file, args, timeout = 8000) {
  try {
    return { ok: true, out: execFileSync(file, args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 }) }
  } catch (error) {
    return { ok: false, out: '', error: String(error?.stderr || error?.message || error) }
  }
}

/** macOS 一帧：截 jpg → 缩到 width。两个进程都短命，超时就当这一帧失败。 */
export function macFrame(width, { run = runFile } = {}) {
  if (process.platform !== 'darwin') return { ok: false, code: 'no_desktop', error: '这台不是 macOS，本版采集还没接它的桌面' }
  const raw = join(tmpdir(), `we-screen-${process.pid}.jpg`)
  const out = join(tmpdir(), `we-screen-${process.pid}-${width}.jpg`)
  const shot = run(SCREENCAPTURE, ['-x', '-t', 'jpg', raw], 5000)
  if (!shot.ok) return { ok: false, code: 'capture_failed', error: `截屏失败：${shot.error}` }
  let bytes = 0
  try { bytes = statSync(raw).size } catch {}
  if (!bytes) return { ok: false, code: 'capture_empty', error: '截屏文件是空的（权限或桌面没起来）' }
  const resized = run(SIPS, ['-Z', String(width), raw, '--out', out], 5000)
  const path = resized.ok ? out : raw
  try {
    const buffer = readFileSync(path)
    return { ok: true, buffer, mime: 'image/jpeg', bytes: buffer.length }
  } catch (error) {
    return { ok: false, code: 'read_failed', error: `读帧失败：${error && error.message}` }
  }
}

/**
 * 取一帧。200ms 内重复请求回缓存；换宽度就重新截。
 * capture 可注入（单测不真截屏）。
 */
export async function getFrame({ width, now = Date.now(), capture } = {}) {
  const w = clampWidth(width)
  if (cached && cached.width === w && now - cached.at < FRAME_CACHE_MS) {
    return { ok: true, buffer: cached.buffer, mime: 'image/jpeg', ms: 0, cached: true, width: w }
  }
  const started = Date.now()
  const grab = capture || ((want) => macFrame(want))
  let frame
  try {
    frame = await grab(w)
  } catch (error) {
    return { ok: false, code: 'capture_failed', error: `截屏失败：${error && error.message}`, ms: Date.now() - started }
  }
  if (!frame || !frame.ok) {
    return { ok: false, code: (frame && frame.code) || 'capture_failed', error: (frame && frame.error) || '截屏失败', ms: Date.now() - started }
  }
  const ms = Date.now() - started
  cached = { at: now, buffer: frame.buffer, width: w, ms }
  return { ok: true, buffer: frame.buffer, mime: frame.mime || 'image/jpeg', ms, cached: false, width: w }
}

export function clearFrameCache() {
  cached = null
}

/** 输入注入：只认 screen.mjs 里那几个动作，别在这里发明新语义。 */
export function applyInput(payload = {}, { act = screenAct } = {}) {
  const action = String(payload.action || '')
  if (!action) return { ok: false, code: 'bad_action', error: 'action 没给（click / move / drag / type / key / scroll）' }
  if (process.platform !== 'darwin') {
    return { ok: false, code: 'no_desktop', error: '这台的输入注入还没接（本版只做了 macOS）' }
  }
  const result = act({
    action,
    x: payload.x, y: payload.y, x2: payload.x2, y2: payload.y2,
    text: payload.text, key: payload.key, mods: payload.mods,
    dx: payload.dx, dy: payload.dy,
  })
  // 点完/打完立刻作废帧缓存：下一帧是新的，能马上看见自己点出来的结果。
  if (result && result.ok) clearFrameCache()
  if (result && result.locked) return { ok: false, code: 'locked', locked: true, error: result.error }
  return result && result.ok
    ? { ok: true, action, out: String(result.out || '').slice(0, 400), locked: Boolean(result.locked) }
    : { ok: false, code: 'inject_failed', error: (result && result.error) || '注入失败' }
}

/** 只给局域网里带 token 的调用方；命令写进动作日志，事后能查。 */
function logLine(text) {
  try {
    mkdirSync(dirname(LOG()), { recursive: true })
    appendFileSync(LOG(), `${new Date().toISOString()} ${text}\n`, 'utf8')
  } catch {}
}

export function shellOf(platform = process.platform) {
  if (platform === 'win32') return { file: 'powershell', args: (cmd) => ['-NoProfile', '-Command', cmd] }
  return { file: process.env.SHELL || '/bin/zsh', args: (cmd) => ['-lc', cmd] }
}

/** 在那台机器上跑一句命令行。超时 SIGKILL，输出只留尾巴。 */
export function runExec({ cmd, timeoutSec } = {}, { spawnImpl = spawn, platform = process.platform } = {}) {
  const text = String(cmd == null ? '' : cmd).trim()
  if (!text) return Promise.resolve({ ok: false, code: 'empty_cmd', error: '要跑什么命令？' })
  if (text.length > EXEC_MAX_CMD) return Promise.resolve({ ok: false, code: 'too_long', error: `命令太长了（>${EXEC_MAX_CMD} 字）` })
  const seconds = Math.round(Number(timeoutSec))
  const limitSec = Number.isFinite(seconds) && seconds > 0 ? Math.min(EXEC_MAX_SEC, seconds) : EXEC_DEFAULT_SEC
  const { file, args } = shellOf(platform)
  logLine(`exec ${limitSec}s ${text.replace(/\n/g, ' ⏎ ').slice(0, 300)}`)
  const started = Date.now()
  return new Promise((resolve) => {
    let done = false
    let stdout = ''
    let stderr = ''
    const finish = (value) => {
      if (done) return
      done = true
      resolve({ ...value, ms: Date.now() - started })
    }
    let child
    try {
      child = spawnImpl(file, args(text), { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      return finish({ ok: false, code: 'spawn_failed', error: String(error && error.message) })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish({ ok: false, code: 'timeout', error: `超时 ${limitSec}s，已经杀掉`, stdout, stderr })
    }, limitSec * 1000)
    timer.unref?.()
    child.stdout?.on('data', (chunk) => { stdout = (stdout + String(chunk)).slice(-EXEC_OUT_KEEP) })
    child.stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-EXEC_OUT_KEEP) })
    child.on('error', (error) => {
      clearTimeout(timer)
      finish({ ok: false, code: 'spawn_failed', error: String(error && error.message), stdout, stderr })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish({ ok: code === 0, code, stdout, stderr })
    })
  })
}

/** 给 /lan/v1/screen 路由用：一台机器现在能不能被看/被点/被敲。 */
export function screenCapabilities() {
  const locked = process.platform === 'darwin' ? screenLocked() : null
  return {
    frame: process.platform === 'darwin',
    input: process.platform === 'darwin',
    exec: true,
    platform: process.platform,
    locked,
  }
}

export const frameDefaults = { FRAME_DEFAULT_W, FRAME_MIN_W, FRAME_MAX_W }
export const execLimits = { EXEC_MAX_CMD, EXEC_DEFAULT_SEC, EXEC_MAX_SEC }
