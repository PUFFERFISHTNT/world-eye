import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 设备在场证据（state/host-probe.json）
 * ============================================================================
 * 2026-11-28 02:3x，主人一句「VPS 是腾讯云服务器是一直在线的」。
 * 现场：App「互联」页把「VPS 汐」列成离线——可它 SSH 通、插件 0.1.8 在跑、
 * 会合服务器 `/.dsh-mesh/v1/status` 直接回 200。问题不在机器，在台账：
 * `config.hosts` 里那条 SSH 配置永远只有「配置记录」这一种证据，
 * `lib/devices.mjs` 的 readHosts 只能给它 `signal: 'history'`、`online: null`，
 * 页面就把它画成灰的。人来点「探测」也只有内存里 30 秒，读完就没了。
 *
 * 这份文件补的就是缺的那条证据：探测（ssh echo / LAN ping）之后落盘，
 * 台账读它，给「最近探测可达」的主机一个 `online: true`。
 *
 * 口径：
 *   - 只认 `PRESENCE_FRESH_MS` 内的探测；过了就回「未探测」，不拿旧成功冒充在线，
 *     也不因为一次失败就把机器判死刑（失败只说明那一次没通）。
 *   - 失败也落盘（ok: false + error），页面说得清是超时还是拒绝，而不是「未知」。
 *   - 原子写；文件坏了当没有，不影响台账别的来源。
 */

export const PRESENCE_FILE = 'state/host-probe.json'
/** 多久算新鲜：定时探测 2 分钟一轮，连着丢 3 轮（6 分钟）才不再采信。 */
export const PRESENCE_FRESH_MS = 6 * 60_000

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export function presencePath(root) {
  return join(root, PRESENCE_FILE)
}

/** 读整张在场表；坏文件当空表（台账还有别的来源，不该被一份缓存带塌）。 */
export function readPresence(root) {
  try {
    const value = JSON.parse(readFileSync(presencePath(root), 'utf8'))
    return record(value) ? value : {}
  } catch {
    return {}
  }
}

/** 单独一条：晚到的探测结果只覆盖自己那一行。 */
export function readPresenceOf(root, id) {
  const all = readPresence(root)
  return record(all[String(id || '')]) ? all[String(id)] : null
}

/**
 * 写一条探测结果（合并写、原子换名）。
 * @param {string} root 数据根
 * @param {string} id config.hosts 里的主机 id（如 vps）
 * @param {{ok:boolean, at?:number, channel?:string, ms?:number, detail?:string, error?:string, code?:string}} entry
 */
export function writePresence(root, id, entry) {
  const key = String(id || '').trim()
  if (!key) return { ok: false, error: '没有主机 id' }
  const at = Number(entry && entry.at) || Date.now()
  const value = {
    ok: entry.ok === true,
    at,
    channel: String((entry && entry.channel) || ''),
    ms: Number((entry && entry.ms) || 0),
    detail: String((entry && entry.detail) || '').slice(0, 300),
    ...(entry && entry.error ? { error: String(entry.error).slice(0, 300) } : {}),
    ...(entry && entry.code ? { code: String(entry.code).slice(0, 60) } : {}),
    ...(entry && entry.responded === true ? { responded: true } : {}),
  }
  const all = { ...readPresence(root), [key]: value }
  try {
    mkdirSync(join(root, 'state'), { recursive: true })
    const target = presencePath(root)
    const tmp = `${target}.tmp-${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, 'utf8')
    renameSync(tmp, target)
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
  return { ok: true, id: key, entry: value }
}

/** 台账设备的在场键：静态主机用 config.hosts 的 id，局域网邻居用地址+端口。
 *  两种前缀分开，免得一台主机的 id 恰好长成 `192.168.1.5:47824` 时互相覆盖。 */
export function presenceIdOf(device) {
  const hostId = String((device && device.hostId) || '').trim()
  if (hostId) return hostId
  const host = String((device && device.host) || '').trim()
  const port = Number(device && device.port) || 0
  return host && port ? `lan:${host}:${port}` : ''
}

/**
 * 一条证据新不新鲜、算不算「可达」。
 * @returns {{known:boolean, fresh:boolean, reachable:boolean, at:number|null, entry:object|null, ageMs:number}}
 */
export function presenceView(entry, { now = Date.now(), freshMs = PRESENCE_FRESH_MS } = {}) {
  if (!record(entry)) return { known: false, fresh: false, reachable: false, at: null, entry: null, ageMs: 0 }
  const at = Number(entry.at)
  if (!Number.isFinite(at) || at <= 0 || at > now + 120_000) {
    return { known: true, fresh: false, reachable: false, at: null, entry, ageMs: 0 }
  }
  const ageMs = Math.max(0, now - at)
  const fresh = ageMs <= freshMs
  /* responded = 对方有 HTTP 回应（哪怕是 401）：端口后面有活着的进程。
     reachable 比它更严：不但回了，而且认这把令牌、这次探测成功。 */
  const responded = entry.responded === true || entry.ok === true
  return { known: true, fresh, reachable: fresh && entry.ok === true, responded: fresh && responded, at, entry, ageMs }
}
