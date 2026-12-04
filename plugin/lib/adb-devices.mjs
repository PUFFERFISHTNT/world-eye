#!/usr/bin/env node
/**
 * lib/adb-devices.mjs —— 手机被控（adb）：把插在这台 Mac 上的安卓机当成一块能看/能点/能敲的屏
 * ============================================================================
 * 主人 23:3x：「Mac 远程控制 Windows、手机、VPS」「只靠我们的插件」。
 * Windows 那台已经能走 LAN（lib/screen-server.mjs）；手机这块暂时没有 LAN 画面能力
 * （rootfs 里的 lan.mjs 只报 lan/hello/status/session，没报 screen），所以它现在的「被控」
 * 只有一条路：**这台 Mac 上的 adb**（USB 或 adb tcpip）。这不是第三方远控，就是 android 自带的调试口。
 *
 * 一条铁律：**坐标不能二次换算**。页面点图时按 naturalWidth/Height 折回像素，所以这里必须给
 * 原生分辨率的帧（`screencap -p` 就是原生），再原样喂回 `input tap x y`。任何缩放都会点偏。
 *
 * 身份：serial 才是身份，名字不是（和 lib/devices.mjs 同一条口径）。
 *   · 显式绑定：`state/adb-links.json`（{ "phone-noh": "EXAMPLE-SERIAL-ONLY" } 或 { pairs: [{key, serial}] }）优先；
 *   · 自动对上：只有「恰好一台在线 adb」+「恰好一行安卓味设备」时才认，并在投影里标 adbAuto，
 *     让页面能说「按唯一一台自动对上」——不做悄悄猜的匹配。
 *
 * 能力：frame（screencap）/ input（tap·swipe·text·keyevent）/ exec（adb shell）。
 * 手机锁屏时 frame 照样给（锁屏画面也是画面），输入会被系统拒——如实回执，不假装点到了。
 * ============================================================================
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/* 控制台是 launchd 拉起来的，PATH 里没有 /opt/homebrew/bin —— 直接 `adb` 会 ENOENT，
   于是设备表里静默少了一台手机。所以自己找一遍（找不到才退回 PATH 里的名字）。 */
const ADB_CANDIDATES = [
  '/opt/homebrew/bin/adb',
  '/usr/local/bin/adb',
  join(homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
  '/usr/lib/android-sdk/platform-tools/adb',
]
let adbPath = ''
function resolveAdb() {
  if (adbPath) return adbPath
  const fromEnv = process.env.WE_ADB
  if (fromEnv) return (adbPath = fromEnv)
  for (const candidate of ADB_CANDIDATES) {
    try {
      if (statSync(candidate).isFile()) return (adbPath = candidate)
    } catch {}
  }
  return (adbPath = 'adb')
}
const LIST_TTL_MS = 20_000
const FRAME_TTL_MS = 300
const FRAME_MAX_MS = 4_000
const INPUT_MAX_MS = 6_000
const EXEC_DEFAULT_SEC = 20
const EXEC_MAX_SEC = 60
const MAX_BUFFER = 40 * 1024 * 1024

/* 帧的编码（2026-11-26 04:0x）：手机 `screencap -p` 给的是 PNG，实心桌面 1.6MB、1.09 秒一帧，
   页面每 0.9 秒轮一次，光解码就吃满一个核。macOS 自带的 sips 转 JPEG 只要 ~70ms：
   同一帧 303213 → 192207 字节（浅色锁屏实测），彩色界面省得更多。
   **分辨率一位不动**（还是原生 1152×2376）——坐标那一条铁律没变，这里只换容器格式。 */
const SIPS_CANDIDATES = ['/usr/bin/sips', '/usr/local/bin/sips']
const JPEG_QUALITY = 70
const JPEG_MAX_MS = 3_000
let sipsPath = ''
function resolveSips() {
  if (sipsPath) return sipsPath
  for (const candidate of SIPS_CANDIDATES) {
    try {
      if (statSync(candidate).isFile()) return (sipsPath = candidate)
    } catch {}
  }
  return (sipsPath = '')
}

/** 安卓按键名 → keyevent。页面输入的是人话（return/tab/…），这里翻译，别让调用方记 keycode。 */
const KEYCODES = {
  return: 66, enter: 66, tab: 61, esc: 111, escape: 111, space: 62,
  backspace: 67, del: 67, delete: 67, forward_del: 112,
  back: 4, home: 3, menu: 82, power: 26, volup: 24, voldown: 25,
  up: 19, down: 20, left: 21, right: 22,
  app_switch: 187, wakeup: 224, sleep: 223, camera: 27,
}

let listCache = { at: 0, list: [] }
/* format 进缓存键：同一帧的 PNG 与 JPEG 不是一份东西，混用会让「要 PNG 调试」拿到 JPEG。 */
let frameCache = { at: 0, serial: '', format: 'jpeg', buffer: null, width: 0, height: 0 }

function run(file, argv, { timeout = INPUT_MAX_MS } = {}) {
  return execFileSync(file, argv, {
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: MAX_BUFFER,
    encoding: 'buffer',
  })
}

const text = (buf) => String(Buffer.isBuffer(buf) ? buf.toString('utf8') : buf || '')

/** 现在插着的 adb 设备（20 秒缓存；adb 不在就沿用上次，不当错误）。 */
export function listAdbDevices({ now = Date.now(), ttlMs = LIST_TTL_MS, exec = run } = {}) {
  if (listCache.list.length && now - listCache.at < ttlMs) return listCache.list
  let out = ''
  try {
    out = text(exec(resolveAdb(), ['devices', '-l'], { timeout: 2_500 }))
  } catch {
    // adb 没装 / server 起不来 / 超时：保留上次结果（多半是空），不抛
    return listCache.list
  }
  const list = []
  for (const raw of out.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('List of devices')) continue
    const m = /^(\S+)\s+(device|offline|unauthorized|no permissions)\b(.*)$/.exec(line)
    if (!m) continue
    const rest = m[3] || ''
    const pick = (k) => {
      const hit = new RegExp(`(?:^|\\s)${k}:(\\S+)`).exec(rest)
      return hit ? hit[1] : ''
    }
    list.push({
      serial: m[1],
      state: m[2],
      model: pick('model'),
      device: pick('device'),
      product: pick('product'),
      transport: pick('transport_id'),
    })
  }
  listCache = { at: now, list }
  return list
}

export function resetAdbCaches() {
  listCache = { at: 0, list: [] }
  frameCache = { at: 0, serial: '', format: 'jpeg', buffer: null, width: 0, height: 0 }
}

/** state/adb-links.json：设备键 → serial。支持平铺表与 pairs 两种写法。 */
export function readAdbLinks(root, read = readFileSync) {
  let spec
  try {
    spec = JSON.parse(read(join(root, 'state', 'adb-links.json'), 'utf8'))
  } catch {
    return {}
  }
  const links = {}
  for (const [key, value] of Object.entries(spec || {})) {
    if (key === 'pairs' || !key || typeof value !== 'string' || !value) continue
    links[key] = value
  }
  const pairs = Array.isArray(spec?.pairs) ? spec.pairs : []
  for (const pair of pairs) {
    if (!pair || !pair.key || !pair.serial) continue
    links[String(pair.key)] = String(pair.serial)
  }
  return links
}

/**
 * 这一行设备该用哪台 adb。
 * 返回 { serial, auto } 或 null。auto=true 表示是「唯一一台」对上的，不是显式绑定。
 */
export function matchAdbSerial(device, { root, list, auto = false } = {}) {
  if (!device || !device.key) return null
  const online = (list || []).filter((d) => d.state === 'device')
  if (!online.length) return null
  if (root) {
    const explicit = readAdbLinks(root)[device.key]
    if (explicit) {
      /* 显式绑定是「我核过这行就是这台」。绑的那台没插着时**不许退回自动对**：
         去猜另一台插着的手机，等于把点击发到别人的屏上。宁可当场说「没对上」。 */
      const hit = online.find((d) => d.serial === explicit)
      return hit ? { serial: hit.serial, auto: false } : null
    }
  }
  if (!auto || online.length !== 1) return null
  return { serial: online[0].serial, auto: true }
}

/** 只有明确报 Android 的远端才可参与自动绑定；旧 Android rootfs 报 Linux 时须显式绑。 */
export function looksAndroid(device) {
  return Boolean(device && device.channel !== 'self' &&
    /^android(?:-|$)/i.test(String(device.platform || '')))
}

function adbArgs(serial, rest) {
  return serial ? ['-s', serial, ...rest] : rest
}

/** PNG 的 IHDR 里就有宽高（偏移 16/20）。不是 PNG 就给 0——别猜，也别去 shell 里问一遍。 */
export function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return { width: 0, height: 0 }
  if (!(buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)) return { width: 0, height: 0 }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/**
 * PNG → JPEG（sips，本机转，不联网、不上传）。
 * 失败就回 null，让调用方退回原 PNG：宁可这一帧大一点，也不能因为转码把画面丢了。
 */
export function convertFrameToJpeg(png, { sips = resolveSips(), exec = runFile } = {}) {
  if (!sips) return null
  const base = join(tmpdir(), `we-adb-frame-${process.pid}`)
  const src = `${base}.png`
  const out = `${base}.jpg`
  try {
    writeFileSync(src, png)
    exec(sips, ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(JPEG_QUALITY), src, '--out', out], { timeout: JPEG_MAX_MS })
    const buffer = readFileSync(out)
    // JPEG 魔数：FF D8 FF。给了别的就当没转成。
    if (buffer.length < 100 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null
    return buffer
  } catch {
    return null
  } finally {
    try { rmSync(src, { force: true }) } catch {}
    try { rmSync(out, { force: true }) } catch {}
  }
}

function runFile(file, argv, { timeout = JPEG_MAX_MS } = {}) {
  return execFileSync(file, argv, { timeout, stdio: 'ignore' })
}

/**
 * 一帧：**原生分辨率**（不缩放，坐标才不跑偏），默认装成 JPEG 交付。
 * 300ms 内同格式重复请求直接给缓存；JPEG 转不动就退回 PNG，如实报 mime。
 */
export function adbFrame(serial, { now = Date.now(), exec = run, convert = convertFrameToJpeg, format = 'jpeg' } = {}) {
  const want = format === 'png' || !convert ? 'png' : 'jpeg'
  if (frameCache.buffer && frameCache.serial === serial && frameCache.format === want && now - frameCache.at < FRAME_TTL_MS) {
    return { ok: true, buffer: frameCache.buffer, mime: want === 'jpeg' ? 'image/jpeg' : 'image/png', cached: true, width: frameCache.width, height: frameCache.height }
  }
  const started = Date.now()
  let buffer
  try {
    buffer = exec(resolveAdb(), adbArgs(serial, ['exec-out', 'screencap', '-p']), { timeout: FRAME_MAX_MS })
  } catch (error) {
    const timedOut = Boolean(error && (error.killed || error.signal))
    return {
      ok: false,
      code: timedOut ? 'timeout' : 'adb_failed',
      error: timedOut ? `adb 截屏超时（${FRAME_MAX_MS}ms）` : `adb 截屏失败：${String((error && error.message) || error).slice(0, 200)}`,
    }
  }
  if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
    return { ok: false, code: 'empty_frame', error: 'adb 没给画面（手机可能锁屏或没授权）' }
  }
  // PNG 魔数：0x89 'P' 'N' 'G'。给了别的就说明 adb 回的是文字（未授权提示之类）。
  if (!(buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)) {
    return { ok: false, code: 'not_image', error: `adb 没回图：${text(buffer).slice(0, 160)}` }
  }
  const { width, height } = pngSize(buffer)
  let mime = 'image/png'
  let pngBytes = buffer.length
  if (want === 'jpeg') {
    const jpg = convert(buffer)
    if (jpg) {
      buffer = jpg
      mime = 'image/jpeg'
    } else {
      pngBytes = 0 // 没转成就别报省了多少
    }
  }
  frameCache = { at: now, serial, format: want, buffer, width, height }
  return { ok: true, buffer, mime, ms: Date.now() - started, width, height, pngBytes }
}

export function clearAdbFrameCache() {
  frameCache = { at: 0, serial: '', format: 'jpeg', buffer: null, width: 0, height: 0 }
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n) : null
}

/** 输入：click / drag / scroll / type / key。返回口径与 lib/screen-lan.mjs 的 applyInput 一致。 */
export function adbInput(serial, payload = {}, { exec = run } = {}) {
  const action = String(payload.action || '')
  if (!action) return { ok: false, code: 'bad_action', error: 'action 没给（click / drag / scroll / type / key）' }
  const shell = (argv) => exec(resolveAdb(), adbArgs(serial, ['shell', ...argv]), { timeout: INPUT_MAX_MS })
  let argv
  if (action === 'click' || action === 'tap') {
    const x = num(payload.x)
    const y = num(payload.y)
    if (x == null || y == null) return { ok: false, code: 'bad_point', error: 'click 要 x/y' }
    argv = ['input', 'tap', String(x), String(y)]
  } else if (action === 'drag' || action === 'scroll') {
    let x1 = num(payload.x)
    let y1 = num(payload.y)
    let x2 = num(payload.x2)
    let y2 = num(payload.y2)
    if (action === 'scroll') {
      // 手机上「滚」就是一次滑动：给 dx/dy 或只给方向也能用
      const cx = x1 == null ? Math.round((num(payload.cx) || 540)) : x1
      const cy = y1 == null ? Math.round((num(payload.cy) || 1200)) : y1
      const dy = num(payload.dy)
      if (x2 == null || y2 == null) {
        if (!dy) return { ok: false, code: 'bad_scroll', error: 'scroll 要 dy（或 x2/y2）' }
        x1 = cx; y1 = cy; x2 = cx; y2 = cy + dy
      }
    }
    if ([x1, y1, x2, y2].some((v) => v == null)) return { ok: false, code: 'bad_point', error: `${action} 要 x/y/x2/y2` }
    argv = ['input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(Math.max(80, Math.min(2000, Number(payload.ms) || 220)))]
  } else if (action === 'type') {
    const value = String(payload.text == null ? '' : payload.text)
    if (!value) return { ok: false, code: 'empty_text', error: '要打什么字？' }
    // `input text` 把空格当分隔符：必须换成 %s；引号/反斜杠在 argv 里已经是字面量，不用再转义。
    argv = ['input', 'text', value.replace(/ /g, '%s')]
  } else if (action === 'key') {
    const raw = String(payload.key == null ? '' : payload.key).trim()
    if (!raw) return { ok: false, code: 'empty_key', error: '要按哪个键？' }
    const code = KEYCODES[raw.toLowerCase()]
    const token = code != null ? `KEYCODE_${Object.keys(KEYCODES).find((k) => KEYCODES[k] === code).toUpperCase()}` : (/^keycode_/i.test(raw) ? raw.toUpperCase() : '')
    if (!token) {
      return { ok: false, code: 'unknown_key', error: `不认识这个键：${raw}（能用：${Object.keys(KEYCODES).join(' / ')}）` }
    }
    argv = ['input', 'keyevent', token]
  } else if (action === 'move') {
    return { ok: false, code: 'unsupported', error: '手机是触摸屏，没有「鼠标移动」这一步；用 click / drag' }
  } else {
    return { ok: false, code: 'bad_action', error: `不认识的 action：${action}` }
  }

  try {
    exec(resolveAdb(), adbArgs(serial, ['shell', ...argv]), { timeout: INPUT_MAX_MS })
  } catch (error) {
    return { ok: false, code: 'inject_failed', error: `adb 注入失败：${String((error && error.message) || error).slice(0, 200)}` }
  }
  // 点完立刻作废帧缓存：下一帧就是点之后的样子。
  clearAdbFrameCache()
  return { ok: true, action, out: argv.join(' ') }
}

/** 命令行：adb shell 里跑一句。 */
export function adbExec(serial, { cmd, timeoutSec } = {}, { exec = run } = {}) {
  const command = String(cmd == null ? '' : cmd).trim()
  if (!command) return { ok: false, code: 'empty_cmd', error: '要跑什么命令？' }
  if (command.length > 2000) return { ok: false, code: 'too_long', error: '命令太长了（>2000 字）' }
  const given = Math.round(Number(timeoutSec))
  const limitSec = Number.isFinite(given) && given > 0 ? Math.min(EXEC_MAX_SEC, given) : EXEC_DEFAULT_SEC
  const started = Date.now()
  try {
    const out = exec(resolveAdb(), adbArgs(serial, ['shell', command]), { timeout: limitSec * 1000 })
    return { ok: true, stdout: text(out).slice(-4000), stderr: '', ms: Date.now() - started }
  } catch (error) {
    const stdout = text(error && error.stdout)
    const stderr = text(error && error.stderr)
    if (error && (error.killed || error.signal)) {
      return { ok: false, code: 'timeout', error: `超时 ${limitSec}s`, stdout: stdout.slice(-4000), stderr: stderr.slice(-2000), ms: Date.now() - started }
    }
    return {
      ok: false,
      code: 'adb_failed',
      error: `adb shell 失败：${String((error && error.message) || error).slice(0, 200)}`,
      stdout: stdout.slice(-4000),
      stderr: stderr.slice(-2000),
      ms: Date.now() - started,
    }
  }
}

/** 这台的采集/输入/命令能不能用（页面据此摆不摆按钮）。 */
export function adbCapabilities(serial, { list } = {}) {
  const devices = list || listAdbDevices()
  const hit = serial ? devices.find((d) => d.serial === serial) : null
  if (serial && !hit) return { frame: false, input: false, exec: false, reason: `adb 里没有 ${serial}` }
  if (!hit) return { frame: false, input: false, exec: false, reason: '没插手机（adb devices 是空的）' }
  if (hit.state !== 'device') {
    return { frame: false, input: false, exec: false, reason: hit.state === 'unauthorized' ? '手机上还没点「允许调试」' : `adb 状态：${hit.state}` }
  }
  return { frame: true, input: true, exec: true, serial: hit.serial, model: hit.model, platform: 'android-adb' }
}

export const ADB_KEYCODES = KEYCODES
export { resolveAdb }
