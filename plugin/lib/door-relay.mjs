/**
 * 门房对话中继客户端（Door Relay）
 * ============================================================================
 * 2026-12-25 主人第二问：门房对话走我们自己的 VPS 中继，不经过飞书。
 *
 * 服务端：vps/src/door-relay.mjs（/v1/health、POST /v1/messages、GET /v1/messages?since=…）
 * 配置：<world-eye>/state/door-relay.json = { "url": "https://<host>/door-relay", "token": "…" }
 *
 * 这一份是「薄客户端」：只管读配置、发一条、拉一批。不做重试、不排队 ——
 * 调用方（DSH GO 面板的 data/actions、Mac 门房值守）自己决定失败了怎么办。
 * ============================================================================
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const DOOR_RELAY_STATE_FILE = 'state/door-relay.json'

/** 配置文件的绝对路径（world.root 下）。 */
export function doorRelayConfigPath(root) {
  return join(root, ...DOOR_RELAY_STATE_FILE.split('/'))
}

/**
 * 读中继配置。没配、坏了、字段不全都回 null（调用方据此显示「还没配置」）。
 * @param {string} root world-eye 根
 * @returns {{url: string, token: string} | null}
 */
export function readDoorRelayConfig(root) {
  try {
    const j = JSON.parse(readFileSync(doorRelayConfigPath(root), 'utf8'))
    const url = String(j?.url || '').trim().replace(/\/+$/, '')
    const token = String(j?.token || '').trim()
    if (!/^https?:\/\//i.test(url)) return null
    if (token.length < 16) return null
    return { url, token }
  } catch { return null }
}

function authHeaders(conf) {
  return { authorization: `Bearer ${conf.token}` }
}

/**
 * 发一条消息。
 * @returns {Promise<{ok:boolean, seq?:number, id?:string, at?:number, duplicate?:boolean, error?:string}>}
 */
export async function relaySend(conf, { from = 'owner', text = '', id = '' } = {}, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  if (!conf?.url || !conf?.token) return { ok: false, error: 'door-relay: 没有配置' }
  try {
    const body = { from, text: String(text) }
    if (id) body.id = String(id)
    const res = await fetchImpl(`${conf.url}/v1/messages`, {
      method: 'POST',
      headers: { ...authHeaders(conf), 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || !json?.ok) return { ok: false, status: res.status, error: String(json?.error || `http ${res.status}`) }
    return json
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/**
 * 拉消息。
 * @param {{since?:number, limit?:number, from?:string, wait?:number, tail?:number}} query
 * @returns {Promise<{ok:boolean, messages?:object[], lastSeq?:number, now?:number, more?:boolean, error?:string}>}
 */
export async function relayFetch(conf, { since = 0, limit = 50, from = '', wait = 0, tail = 0 } = {}, { timeoutMs = 0, fetchImpl = fetch } = {}) {
  if (!conf?.url || !conf?.token) return { ok: false, error: 'door-relay: 没有配置' }
  try {
    const q = new URLSearchParams()
    if (tail > 0) q.set('tail', String(tail))
    else { q.set('since', String(Math.max(0, Number(since) || 0))); q.set('limit', String(limit)) }
    if (from) q.set('from', String(from))
    if (wait > 0) q.set('wait', String(wait))
    // 长轮询的 HTTP 超时要比 wait 多留几秒，别让客户端先把连接掐了
    const ms = timeoutMs > 0 ? timeoutMs : Math.max(8000, (Number(wait) || 0) * 1000 + 8000)
    const res = await fetchImpl(`${conf.url}/v1/messages?${q}`, {
      headers: authHeaders(conf),
      signal: AbortSignal.timeout(ms),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || !json?.ok) return { ok: false, status: res.status, error: String(json?.error || `http ${res.status}`) }
    return json
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 把消息时间（ms）写成 HH:MM（本地时区）。 */
export function relayClock(at, locale = 'zh') {
  const d = new Date(Number(at) || 0)
  if (Number.isNaN(d.getTime()) || !at) return ''
  const pad = (n) => String(n).padStart(2, '0')
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (locale?.toLowerCase().startsWith('en')) return hm
  const now = new Date()
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`
}

/**
 * 中继上的设置（2026-12-25 04:0x：手机「门房」面板的「只走中继」开关）。
 * 现在只有 `relayOnly` 一个布尔：true = 门房回话只走中继、不发飞书。
 * @returns {Promise<{ok:boolean, settings?:{relayOnly:boolean}, error?:string}>}
 */
export async function relayGetSettings(conf, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  if (!conf?.url || !conf?.token) return { ok: false, error: 'door-relay: 没有配置' }
  try {
    const res = await fetchImpl(`${conf.url}/v1/settings`, {
      headers: authHeaders(conf),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || !json?.ok) return { ok: false, status: res.status, error: String(json?.error || `http ${res.status}`) }
    return json
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 改中继上的设置（目前只认 relayOnly: boolean）。 */
export async function relaySetSettings(conf, patch = {}, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  if (!conf?.url || !conf?.token) return { ok: false, error: 'door-relay: 没有配置' }
  try {
    const res = await fetchImpl(`${conf.url}/v1/settings`, {
      method: 'POST',
      headers: { ...authHeaders(conf), 'content-type': 'application/json' },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || !json?.ok) return { ok: false, status: res.status, error: String(json?.error || `http ${res.status}`) }
    return json
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}
