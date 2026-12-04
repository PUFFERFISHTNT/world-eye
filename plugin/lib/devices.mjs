/** P0 设备台账：只读本机证据；不在这里探测，也不把旧记录当成连接。
 *  静态主机的「在线」来自别人探完落盘的证据（lib/device-presence.mjs，6 分钟有效）。 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { PRESENCE_FRESH_MS, presenceView, readPresence } from './device-presence.mjs'

const HEARTBEAT_RECENT_MS = 15 * 60_000
const LAN_DISCOVERY_MS = 30_000
const NO_LINKS = new Map()

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const idText = (value) => typeof value === 'string' ? value : ''
const label = (value) => idText(value).trim().slice(0, 200)

function readObject(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (record(value)) return { value }
  } catch (error) {
    if (error.code === 'ENOENT') return { code: 'missing' }
  }
  return { code: 'unreadable' }
}

function timestamp(value, now) {
  const at = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN
  // 丢掉无效和偏差过大的时间；小幅时钟超前最多显示为「刚刚」。
  return Number.isSafeInteger(at) && at > 0 && at <= now + 120_000 ? Math.min(at, now) : null
}

const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url')

/** 按来源、作用域、外部 ID 精确编码；不折大小写，不截后缀，也不公开主机名或路径。 */
/** 观察端命名空间（= 这台机器 + 数据根）。显式绑定表要自己算 key 时用它，别再复制一遍 digest。 */
export function observerOf(root) {
  return digest([hostname(), resolve(root)])
}

export function deviceKey(source, namespace, externalId) {
  return digest([source, namespace, externalId])
}

function platformOf(value) {
  const os = idText(value).toLowerCase().split('-')[0]
  return ['darwin', 'win32', 'linux', 'android'].includes(os) ? os : 'unknown'
}

const sourceView = (source, state, observedAt, code) =>
  ({ source, state, observedAt, ...(code ? { code } : {}) })

function activitySource(source, rows, incomplete, now) {
  const latest = rows.reduce((max, row) => Math.max(max, row.at ?? 0), 0)
  if (incomplete && !rows.length) return sourceView(source, 'unavailable', null, 'unreadable')
  // 能读到旧证据仍可显示；部分损坏也不该吞掉同源的其余记录。
  const stale = incomplete || (rows.length > 0 && !rows.some((row) => row.expiresAt !== null && row.expiresAt >= now))
  return sourceView(source, stale ? 'stale' : 'ok', latest || (rows.length ? null : now), incomplete ? 'partial' : undefined)
}

function readHeartbeats(root, now) {
  const rows = []
  let entries
  try {
    entries = readdirSync(join(root, 'devices'), { withFileTypes: true })
  } catch (error) {
    return { rows, source: sourceView('heartbeat', 'unavailable', null, error.code === 'ENOENT' ? 'missing' : 'unreadable') }
  }
  let incomplete = false
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const { value: hb } = readObject(join(root, 'devices', entry.name))
    const externalId = idText(hb?.id) || entry.name.slice(0, -5)
    if (!hb || !externalId) {
      incomplete = true
      continue
    }
    const at = timestamp(hb.lastSeen, now)
    // 旧写入器用文件名作记录键；显示名可以变，近期心跳始终只是历史。
    const expiresAt = at === null ? null : at + HEARTBEAT_RECENT_MS
    rows.push({
      source: 'heartbeat', externalId, name: label(hb.name) || label(externalId), at, expiresAt,
      host: idText(hb.host), platform: platformOf(hb.platform), signal: 'history',
      text: at === null ? '心跳时间没记录' : expiresAt >= now ? '近期心跳' : '心跳记录已过时',
    })
  }
  return { rows, source: activitySource('heartbeat', rows, incomplete, now) }
}

function readLanPeers(root, now) {
  const { value: peers, code } = readObject(join(root, 'state', 'lan-peers.json'))
  const presence = readPresence(root)
  const rows = []
  if (!peers) return { rows, source: sourceView('lan', 'unavailable', null, code) }
  let incomplete = false
  for (const peer of Object.values(peers)) {
    const externalId = idText(peer?.id)
    if (!record(peer) || !externalId) {
      incomplete = true
      continue
    }
    const at = timestamp(peer.lastSeen, now)
    const expiresAt = at === null ? null : at + LAN_DISCOVERY_MS
    const candidate = expiresAt !== null && expiresAt >= now
    /* 发现（UDP 广播）只说明它喊过一嗓子；真问过一句、它回话了才算「人在」。
       令牌不一致时它回 401——那也是活的，只是两边还不互认（R7 那条）。 */
    const probe = presenceView(presence[`lan:${idText(peer.host)}:${Number(peer.port) || 0}`], { now })
    const alive = probe.reachable || probe.responded
    // UDP 和旧共享令牌没有确认设备身份，发现也不代表任一端可派活。
    rows.push({
      // 「localhost」是默认自称（手机装完没改名），显示成机器 ID 才认得出是哪台。
      source: 'lan', externalId, name: GENERIC_NAMES.test(String(peer.name || '')) ? label(externalId) : (label(peer.name) || label(externalId)), at, expiresAt,
      host: idText(peer.host), port: Number(peer.port) || 0, platform: platformOf(peer.platform),
      caps: Array.isArray(peer.caps) ? peer.caps.filter((c) => typeof c === 'string').slice(0, 16) : [],
      role: ['host', 'client', 'worker'].includes(peer.role) ? peer.role : undefined,
      reachable: alive,
      expiresAt: alive ? (probe.at ?? expiresAt) + PRESENCE_FRESH_MS : expiresAt,
      signal: alive ? 'reachable' : candidate ? 'candidate' : 'history',
      text: probe.reachable
        ? `探测可达 · LAN 直连 · ${agoText(probe.at, now)}`
        : alive
          ? `有回应 · ${label(probe.entry?.error) || '令牌不一致'} · ${agoText(probe.at, now)}`
          : candidate ? '局域网发现（候选）' : '局域网发现记录已过时',
    })
  }
  return { rows, source: activitySource('lan', rows, incomplete, now) }
}

function readHosts(root, now) {
  const config = readObject(join(root, 'config.json'))
  const selection = readObject(join(root, 'state', 'host.json'))
  const presence = readPresence(root)
  const selectedId = idText(selection.value?.id) || 'local'
  const rows = []
  const cfg = config.value
  const hosts = cfg?.hosts
  const entries = Array.isArray(hosts)
    ? hosts.map((host) => [idText(host?.id), host])
    : record(hosts) ? Object.entries(hosts) : []
  let incomplete = (hosts != null && !record(hosts) && !Array.isArray(hosts)) || selection.code === 'unreadable'
  for (const [externalId, host] of entries) {
    if (externalId === 'local') continue // 静态配置不能冒充采集进程本身。
    if (!externalId || !record(host)) {
      incomplete = true
      continue
    }
    const selected = selectedId === externalId
    /* 静态配置本身不是活性证据（2026-11-25 的口径没变）；变的是现在探测结果会落盘：
       「VPS 一直在线」这种事得有人真的问过它一句才算数（state/host-probe.json）。 */
    const probe = presenceView(presence[externalId], { now })
    const reachable = probe.reachable
    const probed = probe.known && probe.fresh
    const ago = probed ? agoText(probe.at, now) : ''
    rows.push({
      source: 'host', externalId, name: label(host.name) || label(externalId), role: 'host',
      at: reachable ? probe.at : (selected ? timestamp(selection.value?.at, now) : null),
      expiresAt: reachable ? probe.at + PRESENCE_FRESH_MS : null, selected,
      host: idText(host.host), port: Number(host.port) || 0, target: idText(host.target),
      signal: reachable ? 'reachable' : 'history',
      reachable,
      text: reachable
        ? `探测可达 · ${label(probe.entry?.detail) || (probe.entry?.channel === 'ssh' ? 'SSH' : probe.entry?.channel || '网络')} · ${ago}`
        : probed && probe.entry?.ok === false
          ? `探测没通 · ${label(probe.entry?.error) || '没有回话'}${probe.at ? ` · ${ago}` : ''}`
          : !host.kind || host.kind === 'ssh' ? 'SSH 配置（未探测）' : '静态主机（未探测）',
    })
  }
  return {
    rows, selectedId, localName: label(cfg?.device?.name) || '本机',
    source: cfg
      ? sourceView('host', incomplete ? 'stale' : 'ok', now, incomplete ? 'partial' : undefined)
      : sourceView('host', 'unavailable', null, config.code),
  }
}

export function agoText(value, now = Date.now()) {
  const at = Number(value)
  if (!Number.isFinite(at) || at <= 0) return '没记录'
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / 1440)} 天前`
}

function readLease(lease, now) {
  if (!record(lease) || lease.reachable === false || lease.ok === false || lease.failOpen) {
    return { source: sourceView('lease', 'unavailable', null, 'no_snapshot') }
  }
  const at = lease.observedAt == null ? now : timestamp(lease.observedAt, now)
  const ttl = lease.ttlLeft ?? lease.secondsLeft // 旧接口两种写法，单位都为秒。
  const expiresAt = lease.expiresAt ?? (ttl == null ? null : at + Number(ttl) * 1000)
  const stale = at === null || (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= now))
  return {
    source: sourceView('lease', stale ? 'stale' : 'ok', at),
    owner: stale ? '' : idText(lease.owner), expiresAt: stale ? null : expiresAt,
  }
}

function evidenceOf(row, observer, now, redact) {
  const address = row.host && row.port ? `${row.host}:${row.port}` : row.host
  // 脱敏时从已知的安全字段重建说明，地址、SSH 用户和目标不会混进自由文本。
  const detail = [row.text, row.selected ? '已选中' : '', redact ? '' : row.target || address].filter(Boolean).join(' · ')
  return {
    source: row.source, observer, at: row.at,
    // LAN 的 at 是 UDP 接收时间；心跳的 at 来自对端，不能冒充本机采样时间。
    observedAt: row.source === 'lan' || row.source === 'lease' ? row.at ?? now : now,
    expiresAt: row.expiresAt, signal: row.signal, atText: agoText(row.at, now), detail,
  }
}

function publicName(name, addresses) {
  // 广播名或配置名也可能直接使用端点；这种情形显示通用标签。
  const lower = name.toLowerCase()
  const hasAddress = /\b\d{1,3}(?:\.\d{1,3}){3}\b|(?:[a-f\d]{0,4}:){2}[a-f\d:]|:\/\//i.test(name)
    || addresses.some((address) => lower === address || (/[.:@]/.test(address) && lower.includes(address)))
  return hasAddress ? '设备（地址已隐藏）' : name
}

/**
 * links 是可信调用方可选传入的 Map：三键生成的 key → 已验证的设备 ID。
 * P0 默认空表；采集文件里没有能自行宣称跨源身份的字段。
 */
const GENERIC_NAMES = /^(localhost|unknown|unnamed|host)$/i

/** 机器名宽松比较：折叠大小写、点、下划线和空格，并去掉末尾 '-lan'；例如 example-node-lan 与 example-node。 */
function sameName(a, b) {
  const norm = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').replace(/-lan$/, '')
  const x = norm(a)
  return Boolean(x) && x === norm(b)
}

export function collectDevices(root, { now = Date.now(), lease, redact = false, links = NO_LINKS } = {}) {
  const observer = digest([hostname(), resolve(root)])
  const heartbeats = readHeartbeats(root, now)
  const lan = readLanPeers(root, now)
  const hosts = readHosts(root, now)
  const leaseView = readLease(lease, now)
  // 本机只有这一条活性证据，范围仅限当前采集进程；选中本机不会改变活性。
  const self = {
    source: 'self', externalId: 'local', name: hosts.localName, role: 'host', platform: platformOf(process.platform),
    at: now, expiresAt: null, selected: hosts.selectedId === 'local', signal: 'live', text: '本机采集进程',
  }
  /* 本机采集进程和本机心跳台账说的是同一台机器：名字对得上就把 self 证据挂到心跳那条上。
     不对名字而按「名字像」硬合并是不对的（两台都叫 mac 是可能的），所以只认本机配置里的 device.name。 */
  const localHeartbeat = heartbeats.rows.find((row) => sameName(row.externalId, hosts.localName) || sameName(row.name, hosts.localName))
  const observations = [self, ...heartbeats.rows, ...lan.rows, ...hosts.rows]
  const groups = new Map()
  const scopedKey = (source, id) => deviceKey(source, observer, id)
  const resolvedKey = (source, id) => {
    if (source === 'self' && localHeartbeat) return links.get(scopedKey('heartbeat', localHeartbeat.externalId)) ?? scopedKey('heartbeat', localHeartbeat.externalId)
    const key = scopedKey(source, id)
    return links.get(key) ?? key
  }
  for (const row of observations) {
    const key = resolvedKey(row.source, row.externalId)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }

  // 旧租约 owner 与心跳写入器共用设备记录键。只查这个命名空间的精确外部 ID
  // 或显式绑定；不回退到显示名、LAN ID 或 SSH 标签，也不因此合并设备。
  const leaseKey = leaseView.owner
    ? links.get(scopedKey('lease', leaseView.owner)) ?? resolvedKey('heartbeat', leaseView.owner)
    : ''
  const leaseOwner = groups.has(leaseKey) ? leaseKey : ''
  const addresses = redact
    ? observations.flatMap(({ host, target }) => [host, target, target?.split('@').at(-1)]).filter(Boolean).map((address) => address.toLowerCase())
    : []
  const devices = [...groups].map(([key, rows]) => {
    const live = rows.some((row) => row.signal === 'live')
    /* 探过并且通了，是「在线」；但它不是本机，channel 仍按 ssh / lan 算，
       所以这里不把 reachable 并进 live（那会把 VPS 画成「本机」）。 */
    const reachable = !live && rows.some((row) => row.reachable === true)
    const lastSeen = rows.reduce((latest, row) => (row.source === 'host' && !row.reachable) ? latest : Math.max(latest, row.at ?? 0), 0) || null
    const isLeaseOwner = key === leaseOwner
    const name = rows[0].name
    // 地址与端口取自同一条证据，不能把心跳的地址和另一条 LAN 的端口拼在一起。
    const endpoint = rows.find((row) => row.host && row.port)
      ?? rows.find((row) => row.host)
      ?? rows.find((row) => row.target || row.port)
    /* 动作通道（P1，2026-11-25）：页面按「怎么够得着」决定按钮能不能按。
       self 只能看；ssh 认 config.hosts 的 id（改名/吊销都不动上游）；lan 要 host+port 才真的连得上。 */
    const channel = live ? 'self'
      : rows.some((row) => row.target) ? 'ssh'
        : endpoint && endpoint.host && endpoint.port ? 'lan' : ''
    const hostRow = rows.find((row) => row.source === 'host' && row.target)
    const evidence = rows.map((row) => evidenceOf(row, observer, now, redact))
    if (isLeaseOwner) evidence.push(evidenceOf({
      source: 'lease', at: leaseView.source.observedAt, expiresAt: leaseView.expiresAt, signal: 'history', text: '当值租约',
    }, observer, now, redact))
    return {
      key, name: redact ? publicName(name, addresses) : name,
      platform: rows.find((row) => row.platform && row.platform !== 'unknown')?.platform ?? 'unknown',
      roles: [...new Set(rows.map((row) => row.role).filter(Boolean))],
      capabilities: live ? { console: true } : {},
      /* 能不能被看/被点（2026-11-26）：本机当然能；LAN 对端要自己 hello 里带 screen 能力。
         老版本手机只报 lan/hello/status/session，页面上就不给它摆一个点了没反应的画面框。 */
      canScreen: live || rows.some((row) => Array.isArray(row.caps) && row.caps.includes('screen')),
      channel,
      ...(channel === 'ssh' && !redact ? { hostId: hostRow?.externalId || '' } : {}),
      online: live || reachable ? true : null,
      lastSeen, lastSeenText: agoText(lastSeen, now),
      selected: rows.some((row) => row.selected), isLeaseOwner,
      lanes: isLeaseOwner ? [{ lane: 'shore', holder: key, epoch: 0, phase: 'active', expiresAt: leaseView.expiresAt }] : [],
      evidence,
      ...(redact ? {} : {
        host: endpoint?.host || '',
        port: endpoint?.port || 0,
        target: rows.find((row) => row.target)?.target || '',
      }),
    }
  })
  const online = devices.filter((device) => device.online === true).length
  return {
    at: now, devices,
    // P0 没有可信的断连或吊销来源，不能从历史超时推算离线。
    counts: { total: devices.length, online, unknown: devices.length - online, offline: 0, revoked: 0, leaseOwner },
    sources: [sourceView('self', 'ok', now), heartbeats.source, lan.source, hosts.source, leaseView.source],
  }
}
