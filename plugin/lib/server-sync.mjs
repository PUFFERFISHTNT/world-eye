/**
 * 会合服务端同步（R-A24 / R-A25 的客户端那一半）
 * ============================================================================
 * 2026-11-26 主人：「只要 Mac，Windows，手机安装了世界之眼插件和 DSH 或者 APP，
 * 就可以互相连上」。
 *
 * 分工要清楚，别做成一件事：
 *   - 同一个局域网里：`lib/lan.mjs` 的 UDP hello 已经够了，**不经过任何服务器**；
 *   - 跨网段/跨 NAT：才需要 VPS 上那台 `world-eye-server` 当会合点。
 * 所以这里只做三件事：① 把自己登记上去；② 拉回别人；③ 把「服务器那条路通不通」
 * 如实报出来。**服务器挂了绝不能影响本机任何功能**，所以所有失败都只是返回
 * `{ok:false}`，不抛、不重试到死、不阻塞调用方。
 *
 * 鉴权：令牌从 config.server.token 或环境变量 WORLD_EYE_SERVER_TOKEN 取；
 * 只发 Bearer，不塞 URL（免得 token 进日志）。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { hostname, platform as osPlatform } from 'node:os'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TIMEOUT_MS = 6000

/** 这台机器在会合服务端上的稳定 ID：主机名 + 平台，不暴露 IP。 */
export function selfDeviceId() {
  return `dev-${createHash('sha256').update(`${hostname()}|${osPlatform()}`).digest('hex').slice(0, 16)}`
}

/** 读 config.server：{ url, token, enabled }；读不到就当没配，静默跳过。 */
export function serverConfig(root = join(homedir(), '.dsh', 'world-eye')) {
  const envUrl = String(process.env.WORLD_EYE_SERVER_URL || '').trim()
  const envToken = String(process.env.WORLD_EYE_SERVER_TOKEN || '').trim()
  if (envUrl) return { url: envUrl.replace(/\/+$/, ''), token: envToken, source: 'env' }
  try {
    const cfg = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))
    const s = cfg?.server || {}
    const url = String(s.url || '').trim().replace(/\/+$/, '')
    if (!url) return null
    return { url, token: String(s.token || envToken || '').trim(), source: 'config' }
  } catch {
    return null
  }
}

async function call(cfg, path, init = {}) {
  const headers = { ...(init.body ? { 'content-type': 'application/json' } : {}) }
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(`${cfg.url}${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) }, signal: ctl.signal })
    const text = await res.text()
    let body = null
    try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 300) } }
    return { ok: res.ok, status: res.status, body }
  } catch (error) {
    return { ok: false, status: 0, error: error?.name === 'AbortError' ? '超时' : String(error?.message || error) }
  } finally {
    clearTimeout(timer)
  }
}

export async function registerSelf(cfg, extra = {}) {
  if (!cfg?.url) return { ok: false, error: '没配服务端地址' }
  const payload = {
    id: selfDeviceId(),
    name: hostname(),
    platform: osPlatform(),
    role: 'host',
    caps: ['devices', 'lan', 'screen'],
    ...extra,
  }
  const r = await call(cfg, '/api/devices/register', { method: 'POST', body: JSON.stringify(payload) })
  return { ...r, device: r.body?.device || null }
}

export async function fetchDevices(cfg) {
  if (!cfg?.url) return { ok: false, error: '没配服务端地址' }
  const r = await call(cfg, '/api/devices')
  return { ...r, devices: r.body?.devices || [], counts: r.body?.counts || null }
}

/**
 * 一次完整同步：登记 → 拉回。任何一步失败都照实回，供 UI 显示「服务器那条路通不通」，
 * 不冒充「没有别的设备」。
 */
export async function syncOnce({ root, extra } = {}) {
  const cfg = serverConfig(root)
  if (!cfg) return { ok: false, configured: false, error: '没配服务端（config.server.url 为空）' }
  const reg = await registerSelf(cfg, extra)
  if (!reg.ok) return { ok: false, configured: true, stage: 'register', error: reg.error || `HTTP ${reg.status}`, url: cfg.url }
  const list = await fetchDevices(cfg)
  if (!list.ok) return { ok: false, configured: true, stage: 'devices', error: list.error || `HTTP ${list.status}`, url: cfg.url }
  return {
    ok: true, configured: true, url: cfg.url, source: cfg.source,
    self: reg.device, counts: list.counts,
    devices: list.devices.map((d) => ({ key: d.key, name: d.name, platform: d.platform, online: d.online, lastSeen: d.lastSeenText || '' })),
  }
}
