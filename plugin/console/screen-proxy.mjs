/**
 * console/screen-proxy.mjs —— 控制台这一侧的「看/点/敲」转发（2026-11-25 P1 远程控制）
 * ============================================================================
 * 页面只认一件事：给设备 key，拿画面/发输入/跑命令。
 * 至于那台是同网段的 LAN 设备（走 /lan/v1/screen*），还是本机（直接调 lib/screen-lan.mjs），
 * 由这里决定。VPS 那种只有 SSH、没有桌面的，老实回「无桌面」，不假装能看。
 *
 * 低延迟：帧转发 3.5 秒硬超时（截屏 ~240ms + 局域网 ~几 ms），输入 3 秒；
 * 命令行按调用方给的秒数，最多 60 秒。绝不把请求挂死在一个睡着的设备上。
 * ============================================================================
 */
import { getToken } from '../lib/lan.mjs'
import { applyInput, getFrame, runExec } from '../lib/screen-lan.mjs'
import { adbExec, adbFrame, adbInput } from '../lib/adb-devices.mjs'

export const FRAME_TIMEOUT_MS = 3500
export const INPUT_TIMEOUT_MS = 3000
export const EXEC_MAX_WAIT_MS = 65_000

const isImage = (type) => /^image\//i.test(String(type || ''))

function bad(code, error) {
  return { ok: false, code, error }
}

/** 这个 key 现在能不能被看/被点/被敲；不能就给出人话。 */
export function targetOf(device) {
  if (!device) return { ok: false, code: 'no_device', error: '没有这台设备（先刷新设备表）' }
  if (device.channel === 'self') return { ok: true, kind: 'local', device }
  if (device.channel === 'lan') {
    if (!device.host || !device.port) return { ok: false, code: 'no_address', error: 'LAN 记录里没有地址或端口' }
    return { ok: true, kind: 'lan', device }
  }
  /* 手机（2026-11-26）：rootfs 里的 lan.mjs 没报 screen 能力，它的画面只有插在这台 Mac 上的 adb 能给。
     adb 要 serial 才知道是哪台；没有就明说，不去猜一台来点。 */
  if (device.channel === 'adb') {
    if (!device.adbSerial) return { ok: false, code: 'no_adb_serial', error: '这台还没对上 adb 序列号（写进 state/adb-links.json）' }
    return { ok: true, kind: 'adb', device }
  }
  if (device.channel === 'ssh') {
    return { ok: false, code: 'no_desktop', error: '这台只有 SSH、没有桌面：能敲命令行，但看不了画面' }
  }
  return { ok: false, code: 'no_channel', error: '这台只有台账记录，没有能连的地址' }
}

async function callPeer(device, path, { method = 'GET', body, timeoutMs, fetchImpl = fetch } = {}) {
  const started = Date.now()
  const headers = { 'x-we-token': getToken(), accept: 'application/json, image/jpeg' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  let res
  try {
    res = await fetchImpl(`http://${device.host}:${device.port}${path}`, {
      method, headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const timeout = error && error.name === 'TimeoutError'
    return bad(timeout ? 'timeout' : 'unreachable',
      timeout ? `${device.name || device.key} 没在 ${Math.round(timeoutMs / 1000)} 秒内回话` : `连不上 ${device.host}:${device.port}`)
  }
  const ms = Date.now() - started
  const type = res.headers.get('content-type') || ''
  if (isImage(type)) {
    const buffer = Buffer.from(await res.arrayBuffer())
    return { ok: res.ok, buffer, mime: type, ms, peerMs: Number(res.headers.get('x-frame-ms') || 0) || 0, source: 'lan' }
  }
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.ok === false) {
    return { ...bad(String(json.code || `http_${res.status}`), String(json.error || `对面返回 ${res.status}`)), ms }
  }
  return { ok: true, json, ms, source: 'lan' }
}

/** 一帧：本机直接截；LAN 设备转发它的 /lan/v1/screen。 */
export async function screenFrame(device, { width, format, fetchImpl = fetch, adbFrameImpl = adbFrame } = {}) {
  const t = targetOf(device)
  if (!t.ok) return t
  /* 手机帧就给原生分辨率：页面点图时按 naturalWidth 折回像素，缩放一次点击就会偏。
     换的只是容器（PNG→JPEG，2026-11-26 04:0x），宽高一位不动，width/height 照实带回去。 */
  if (t.kind === 'adb') {
    const frame = adbFrameImpl(t.device.adbSerial, format === 'png' ? { format: 'png' } : {})
    if (!frame.ok) return bad(frame.code, frame.error)
    return {
      ok: true, buffer: frame.buffer, mime: frame.mime, ms: frame.ms || 0, peerMs: frame.ms || 0,
      source: 'adb', cached: frame.cached, width: frame.width || 0, height: frame.height || 0,
    }
  }
  if (t.kind === 'local') {
    const frame = await getFrame({ width })
    if (!frame.ok) return bad(frame.code, frame.error)
    return { ok: true, buffer: frame.buffer, mime: frame.mime, ms: frame.ms, peerMs: frame.ms, source: 'local', width: frame.width, cached: frame.cached }
  }
  const q = width ? `?w=${encodeURIComponent(width)}` : ''
  return callPeer(device, `/lan/v1/screen${q}`, { timeoutMs: FRAME_TIMEOUT_MS, fetchImpl })
}

/** 输入：click / move / drag / type / key / scroll。 */
export async function screenInput(device, payload = {}, { fetchImpl = fetch, adbInputImpl = adbInput } = {}) {
  const t = targetOf(device)
  if (!t.ok) {
    // SSH 那台虽然没有画面，但键盘/命令还是能到的——输入不行，命令行走 screenExec。
    return t
  }
  if (t.kind === 'adb') {
    const out = adbInputImpl(t.device.adbSerial, payload)
    return out.ok ? { ok: true, source: 'adb', action: out.action, out: out.out } : out
  }
  if (t.kind === 'local') {
    const out = applyInput(payload)
    return out.ok ? { ok: true, source: 'local', action: out.action } : bad(out.code, out.error)
  }
  const out = await callPeer(device, '/lan/v1/screen/input', { method: 'POST', body: payload, timeoutMs: INPUT_TIMEOUT_MS, fetchImpl })
  return out.ok ? { ok: true, source: 'lan', action: out.json.action, ms: out.ms } : out
}

/** 命令行：本机跑，或让 LAN 那台自己跑（不是从这台 ssh 过去）。SSH 主机按「从那台跑」直连。 */
export async function screenExec(device, { cmd, timeoutSec } = {}, { fetchImpl = fetch, adbExecImpl = adbExec } = {}) {
  const t = targetOf(device)
  if (!t.ok && !(device && device.channel === 'ssh')) return t
  if (t.ok && t.kind === 'adb') {
    const out = adbExecImpl(t.device.adbSerial, { cmd, timeoutSec })
    return out.ok ? { ok: true, source: 'adb', ...out } : out
  }
  if (t.ok && t.kind === 'lan') {
    const out = await callPeer(device, '/lan/v1/exec', { method: 'POST', body: { cmd, timeoutSec }, timeoutMs: EXEC_MAX_WAIT_MS, fetchImpl })
    return out.ok ? { ok: true, source: 'lan', ...out.json, ms: out.ms } : out
  }
  if (device && device.channel === 'ssh') return bad('no_local_shell', '这台只有 SSH：命令行请用「跑一句」或 eye_host 通道；本版命令行只做本机与同网段')
  const out = await runExec({ cmd, timeoutSec })
  return out.ok ? { ok: true, source: 'local', ...out } : { ...out, ok: false, error: out.error || '命令没跑成' }
}
