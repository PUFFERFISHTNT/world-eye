/**
 * lib/phone.mjs —— 手机（Android / adb）这一路的底层
 * ============================================================================
 * 2026-11-05 21:0x 主人：「做一个管理手机页面在控制台，当你开始使用手机的时候，
 * 能够实时显示手机的画面，和各种状态，和手机的设备管理。最多一起显示两个。」
 *
 * 设计：
 *   · 注册表在 state/phones.json（一台一条，通道写在 transports 里），这里只读它 + 看一眼 adb 实况；
 *   · 截图走 `adb exec-out screencap -p`，出来是 PNG 原图（1152×2376 ≈ 250–300KB），
 *     用 macOS 的 sips 缩到 520 宽再给页面（1.5 秒一张，两台也就 100KB/s，本机跑）；
 *   · 同一台设备同一时刻只允许一个 screenshot 在跑（页面开两个标签、或者两个 request 撞上时共用同一个 Promise），
 *     免得 adb 挤在一起把 daemon 拖死；
 *   · adb 子进程一律剥掉 HTTP(S)_PROXY —— 本机 daemon 是 127.0.0.1:5037，走代理会卡住。
 *
 * 不做的事：不在这里存密码。锁屏密码在 state/secrets.json（600 权限），只给别处读。
 * ============================================================================
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { homedir } from 'node:os'

const ROOT = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const REGISTRY = join(ROOT, 'state', 'phones.json')

const ADB = (() => {
  const cands = [process.env.ADB_BIN, '/opt/homebrew/bin/adb', '/usr/local/bin/adb', 'adb'].filter(Boolean)
  for (const c of cands) { try { if (c === 'adb' || existsSync(c)) return c } catch { /* 继续找 */ } }
  return 'adb'
})()

/* 干净 env：剥代理、固定 HOME（adb 的 key 在 ~/.android 下） */
function cleanEnv() {
  const env = { ...process.env }
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy']) delete env[k]
  return env
}

function runFile(bin, args, { timeout = 6000, binary = false } = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, env: cleanEnv(), maxBuffer: 24 * 1024 * 1024, encoding: binary ? 'buffer' : 'utf8' }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        killed: Boolean(err?.killed),
        out: stdout ?? (binary ? Buffer.alloc(0) : ''),
        err: String(stderr || err?.message || '').slice(0, 800),
      })
    })
  })
}

export const adb = (args, opt) => runFile(ADB, args, opt)

/* ── 注册表 ────────────────────────────────────────────────────────────── */

export function readRegistry() {
  try { return JSON.parse(readFileSync(REGISTRY, 'utf8')) } catch { return { phones: [] } }
}

/* `adb devices -l` → Map(serial → {state, model, device, transport}) */
export async function listDevices() {
  const r = await adb(['devices', '-l'])
  const map = new Map()
  if (!r.ok) return { ok: false, error: r.err || 'adb 不可用', devices: map }
  for (const line of String(r.out).split('\n').slice(1)) {
    const s = line.trim()
    if (!s) continue
    const parts = s.split(/\s+/)
    const serial = parts[0]
    const state = parts[1] || ''
    const kv = {}
    for (const p of parts.slice(2)) { const i = p.indexOf(':'); if (i > 0) kv[p.slice(0, i)] = p.slice(i + 1) }
    map.set(serial, { serial, state, model: kv.model || '', device: kv.device || '', transport: kv.transport_id || '' })
  }
  return { ok: true, devices: map }
}

/* 端点自动重连：注册表里登记的 WiFi / 额外 tcp 端点（组网、隧道）都可以是 "ip:port"。
 * 没在线就试一次 adb connect，同一端点 15 秒内不重试（页面 4 秒刷一次，别把 adb 打爆）。 */
const lastConnectTry = new Map()
async function ensureEndpoints(phone, live) {
  const picked = pickSerial(phone, live.devices)
  if (live.devices.get(picked.serial)?.state === 'device') return false
  const t = phone.transports || {}
  const eps = [t.wifi, ...(Array.isArray(t.tcp) ? t.tcp : t.tcp ? [t.tcp] : [])].filter(Boolean)
  let tried = false
  for (const ep of eps) {
    const at = lastConnectTry.get(ep) || 0
    if (Date.now() - at < 15000) continue
    lastConnectTry.set(ep, Date.now())
    tried = true
    await adb(['connect', ep], { timeout: 3000 })
  }
  return tried
}

/* 一台注册设备该用哪条通道：prefer 优先，其次哪条活（device）用哪条，都没有就按 prefer 给个串 */
export function pickSerial(phone, live) {
  const t = phone.transports || {}
  const pref = phone.prefer === 'usb' ? ['usb', 'wifi'] : ['wifi', 'usb']
  const order = [...new Set([...pref, 'usb', 'wifi'])]
  for (const k of order) if (t[k] && live.get(t[k])?.state === 'device') return { serial: t[k], via: k }
  for (const k of order) if (t[k] && live.get(t[k])) return { serial: t[k], via: k }
  const k = order.find((x) => t[x]) || 'usb'
  return { serial: t[k] || '', via: k }
}

/* ── 状态 ──────────────────────────────────────────────────────────────── */

function parseBattery(out) {
  const g = (k) => { const m = String(out).match(new RegExp(`^\\s*${k}:\\s*(.+)$`, 'm')); return m ? m[1].trim() : '' }
  return {
    level: Number(g('level')) || null,
    status: ({ 1: '未知', 2: '充电中', 3: '放电中', 4: '未充电', 5: '已充满' })[g('status')] || g('status') || '',
    tempC: g('temperature') ? Number(g('temperature')) / 10 : null,
    voltage: g('voltage') ? Number(g('voltage')) / 1000 : null,
  }
}

function parseForeground(out) {
  const s = String(out)
  /* Android 12：`topResumedActivity=ActivityRecord{… com.tencent.mm/.ui.LauncherUI t42}` */
  let m = s.match(/topResumedActivity=ActivityRecord\{\S+\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/)
  if (!m) m = s.match(/mResumedActivity: ActivityRecord\{\S+\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/)
  if (!m) m = s.match(/mCurrentFocus=Window\{\S+\s+u0\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/)
  if (!m) return { pkg: '', cls: '' }
  return { pkg: m[1], cls: m[2] }
}

async function deviceStatus(serial, timeout = 7000) {
  const [bat, ip, fg, sz, pw, pol] = await Promise.all([
    adb(['-s', serial, 'shell', 'dumpsys', 'battery'], { timeout }),
    adb(['-s', serial, 'shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0'], { timeout }),
    adb(['-s', serial, 'shell', 'dumpsys', 'activity', 'activities'], { timeout: timeout + 3000 }),
    adb(['-s', serial, 'shell', 'wm', 'size'], { timeout }),
    /* 亮屏/熄屏：整份 dumpsys power 有 160KB，让手机自己 grep 完只回来一行 */
    adb(['-s', serial, 'shell', 'dumpsys power | grep -m1 mWakefulness='], { timeout }),
    /* 锁屏：dumpsys window policy 只有 2.5KB，KeyguardStateMonitor 里 mIsShowing */
    adb(['-s', serial, 'shell', 'dumpsys window policy'], { timeout }),
  ])
  const ipm = String(ip.out).match(/inet\s+(\d+\.\d+\.\d+\.\d+)/)
  const szm = String(sz.out).match(/Override size:\s*(\d+)x(\d+)/) || String(sz.out).match(/(\d+)x(\d+)/)
  const wm = String(pw.out).match(/mWakefulness=(\w+)/)
  const lm = String(pol.out).match(/mIsShowing=(true|false)/)
  return {
    battery: bat.ok ? parseBattery(bat.out) : null,
    wifi: ipm ? ipm[1] : '',
    foreground: fg.ok ? parseForeground(fg.out) : { pkg: '', cls: '' },
    screen: szm ? `${szm[1]}x${szm[2]}` : '',
    awake: wm ? wm[1] === 'Awake' : null,
    locked: lm ? lm[1] === 'true' : null,
    errors: [bat, ip, fg, sz].filter((x) => !x.ok).map((x) => x.err).filter(Boolean).slice(0, 2),
  }
}

/* ── 截图 ──────────────────────────────────────────────────────────────── */

const inflight = new Map() // serial → Promise<Buffer|null>

async function shotOnce(serial, width = 520) {
  const r = await adb(['-s', serial, 'exec-out', 'screencap', '-p'], { timeout: 8000, binary: true })
  const buf = r.out
  if (!buf || !Buffer.isBuffer(buf) || buf.length < 1000) return null
  /* PNG 头校验：有的 EMI 固件会吐出 \r\n 混进二进制（老问题），坏图直接丢，别让页面闪个裂图 */
  if (buf[0] !== 0x89 || buf.toString('ascii', 1, 4) !== 'PNG') return null
  if (!width) return buf
  /* 缩放用本机 sips，不引第三方依赖 */
  const dir = mkdtempSync(join(tmpdir(), 'ph-'))
  const src = join(dir, 'a.png')
  const dst = join(dir, 'b.png')
  try {
    await writeFile(src, buf)
    const z = await runFile('/usr/bin/sips', ['-Z', String(width), src, '--out', dst], { timeout: 5000 })
    if (!z.ok || !existsSync(dst)) return buf
    return await readFile(dst)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

/* 同一台设备只跑一个截图；后来的请求直接复用正在进行的那次 */
export function screenshot(serial, width = 520) {
  if (!serial) return Promise.resolve(null)
  const key = `${serial}@${width}`
  if (inflight.has(key)) return inflight.get(key)
  const p = shotOnce(serial, width).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

/* ── 写动作 ────────────────────────────────────────────────────────────── */

export async function connectWifi(phone) {
  const addr = phone?.transports?.wifi
  if (!addr) return { ok: false, error: '这台没有登记 wifi 地址' }
  const r = await adb(['connect', addr], { timeout: 10000 })
  return { ok: /connected to|already connected/i.test(r.out) && !/failed|cannot/i.test(r.out), out: r.out.trim(), err: r.err }
}

export async function disconnectWifi(phone) {
  const addr = phone?.transports?.wifi
  if (!addr) return { ok: false, error: '这台没有登记 wifi 地址' }
  const r = await adb(['disconnect', addr], { timeout: 6000 })
  return { ok: true, out: r.out.trim(), err: r.err }
}

/* 亮屏（KEYCODE_WAKEUP=224）：只是把屏幕点亮，不输密码、不解锁。 */
export async function wakeScreen(phone) {
  const live = await listDevices()
  const picked = pickSerial(phone, live.devices)
  if (!picked.serial || live.devices.get(picked.serial)?.state !== 'device') return { ok: false, error: '设备不在线' }
  const r = await adb(['-s', picked.serial, 'shell', 'input', 'keyevent', '224'], { timeout: 6000 })
  return { ok: r.ok, out: r.out.trim(), err: r.err }
}

/* USB → WiFi：手机自己切 tcpip 5555，然后本机 connect（手机上还要再点一次允许） */
export async function enableTcpip(phone) {
  const usb = phone?.transports?.usb
  if (!usb) return { ok: false, error: '这台没有登记 usb 序列号' }
  const r = await adb(['-s', usb, 'tcpip', '5555'], { timeout: 8000 })
  return { ok: /restarting in TCP mode|tcpip/i.test(r.out + r.err), out: (r.out + r.err).trim().slice(0, 300) }
}

/* ── 页面要的一份快照 ──────────────────────────────────────────────────── */

let snapInflight = null
/* 页面 4 秒拉一次；开两个标签页时别让 adb 命令叠两倍 —— 正在算的那一次直接复用。 */
export function snapshot(opts = {}) {
  if (snapInflight) return snapInflight
  snapInflight = snapshotOnce(opts).finally(() => { snapInflight = null })
  return snapInflight
}

async function snapshotOnce({ withStatus = true } = {}) {
  const reg = readRegistry()
  let live = await listDevices()
  let tried = false
  for (const p of reg.phones || []) if (await ensureEndpoints(p, live)) tried = true
  if (tried) { await new Promise((r) => setTimeout(r, 600)); live = await listDevices() }
  const phones = []
  for (const p of reg.phones || []) {
    const picked = pickSerial(p, live.devices)
    const dev = picked.serial ? live.devices.get(picked.serial) : null
    const online = dev?.state === 'device'
    const row = {
      alias: p.alias,
      model: dev?.model || p.model || '',
      brand: p.brand || '',
      serial: picked.serial,
      via: picked.via,
      state: dev?.state || 'offline',
      online,
      unauthorized: dev?.state === 'unauthorized',
      note: p.note || '',
      transports: p.transports || {},
      prefer: p.prefer || '',
      battery: null, wifi: '', foreground: null, screen: p.screen || '', awake: null, locked: null,
    }
    if (online && withStatus) {
      const st = await deviceStatus(picked.serial)
      row.battery = st.battery
      row.wifi = st.wifi
      row.foreground = st.foreground
      row.screen = st.screen || row.screen
      row.awake = st.awake
      row.locked = st.locked
    }
    phones.push(row)
  }
  return { ok: live.ok, adbError: live.ok ? '' : live.error, at: new Date().toISOString(), phones, limit: 2 }
}

export function phoneByAlias(alias) {
  const reg = readRegistry()
  return (reg.phones || []).find((p) => p.alias === alias) || (reg.phones || [])[0] || null
}

/* 给页面判断「现在该用哪个 serial 取图」；via 可以强制走 usb / wifi（调试时用） */
export async function resolveSerial(alias, { via = '' } = {}) {
  const phone = phoneByAlias(alias)
  if (!phone) return { phone: null, serial: '', state: 'unknown' }
  const live = await listDevices()
  const picked = via && phone.transports?.[via]
    ? { serial: phone.transports[via], via }
    : pickSerial(phone, live.devices)
  return { phone, serial: picked.serial, via: picked.via, state: live.devices.get(picked.serial)?.state || 'offline' }
}

/* 把所有登记过的端点都试一遍（页面上的「重连」、命令行 connect 都用它） */
export async function connectAll(phone) {
  const t = phone?.transports || {}
  const eps = [t.wifi, ...(Array.isArray(t.tcp) ? t.tcp : t.tcp ? [t.tcp] : [])].filter(Boolean)
  const out = []
  for (const ep of eps) {
    const r = await adb(['connect', ep], { timeout: 6000 })
    out.push({ endpoint: ep, ok: /connected to|already connected/i.test(r.out) && !/failed|cannot/i.test(r.out), out: (r.out || r.err || '').trim().slice(0, 120) })
  }
  return { ok: out.some((x) => x.ok), tried: out }
}
