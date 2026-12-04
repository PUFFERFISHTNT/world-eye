/** 设备目录的页面投影；文件采集集中在 lib/devices.mjs。 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectDevices, deviceKey, observerOf } from '../lib/devices.mjs'
import { loadAliases } from '../lib/device-actions.mjs'
import { listAdbDevices, looksAndroid, readAdbLinks } from '../lib/adb-devices.mjs'

const SOURCE = {
  self: ['self', '本机'],
  heartbeat: ['brain', '心跳台账'],
  host: ['hosts', '主机表'],
  lan: ['lan', '局域网'],
  lease: ['lease', '租约'],
  agent: ['agent', '设备代理'],
  remote: ['remote', 'Remote 登记'],
  adb: ['adb', 'ADB 调试口'],
}
const SOURCE_STATE_TEXT = { ok: '可用', stale: '记录已旧或不完整', unavailable: '不可用' }
const STATUS_TEXT = { online: '在线', unknown: '未知', offline: '离线' }
const PLATFORM_TEXT = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', android: 'Android', unknown: '未知' }
const ROLE_TEXT = { host: '主机', client: '客户端', worker: '工人' }
const CHANNEL_TEXT = { self: '本机', lan: '局域网', ssh: 'SSH', adb: 'ADB（USB 调试）', '': '无通道' }
const BY_NAME = new Intl.Collator('zh-CN')

/* 动作能不能按，是看「有没有通道」，不是看设备在不在线——
   不在线的设备更值得探一次；探测失败本身就是答案。 */
function runReason(device, redact) {
  if (redact) return '脱敏视图里不执行动作'
  if (device.channel === 'self') return '本机：话直接在这儿说'
  if (device.channel === 'ssh' && !device.hostId) return '这台不在 config.hosts 里，没法定通道'
  return '没有可用的执行通道（只有地址或只有台账）'
}

function actionsOf(device, redact) {
  const canProbe = !redact && (device.channel === 'self' || device.channel === 'lan' || device.channel === 'ssh')
  const canRun = !redact && (device.channel === 'lan' || (device.channel === 'ssh' && Boolean(device.hostId)))
  return [
    {
      id: 'probe', label: '探测', enabled: canProbe,
      reason: canProbe ? '' : redact ? '脱敏视图里不执行动作' : '只有台账记录，没有能探测的地址',
      hint: device.channel === 'lan' ? 'LAN ping，3 秒超时' : device.channel === 'ssh' ? 'SSH echo，8 秒超时' : '看本机进程',
    },
    {
      id: 'run', label: '跑一句', enabled: canRun, reason: canRun ? '' : runReason(device, redact),
      hint: device.channel === 'lan' ? '走局域网直连，在那台自己的脑上跑' : '走 SSH 跑一句',
    },
    { id: 'rename', label: '改名', enabled: !redact, reason: redact ? '脱敏视图里不执行动作' : '', hint: '只改我们这边的显示名' },
  ]
}


function rank(device) {
  if (device.enrollment === 'revoked' || device.revokedAt != null) return 4
  if (device.isLeaseOwner) return 0
  if (device.status === 'online' || device.online === true) return 1
  if (device.status === 'offline' || device.online === false) return 3
  return 2
}

/** 同档同名时保留输入顺序；不改变调用方手里的数组。 */
/* 显式绑定表 state/device-links.json（2026-11-26 00:5x）：
   同一台机器常常既有「心跳台账」一条、又有「局域网 hello」一条，默认各算一行（lib/devices.mjs 的原则：
   名字相同不是身份）。这张表是「我核过了，这两条是同一台」的落账处 —— 只写进去的才合并，
   没写的仍然各算一行。格式：
     { "pairs": [ { "a": {"source":"heartbeat","id":"example-windows"},
                    "b": {"source":"lan","id":"example-windows"}, "as": "example-windows" } ] }
   读不到/写错就当没有：宁可贵一点看见两行，也不悄悄合错一台。 */
export function linkTable(root, readFile = readFileSync) {
  let spec
  try { spec = JSON.parse(readFile(join(root, 'state', 'device-links.json'), 'utf8')) } catch { return undefined }
  const pairs = Array.isArray(spec?.pairs) ? spec.pairs : []
  if (!pairs.length) return undefined
  const observer = observerOf(root)
  const links = new Map()
  for (const pair of pairs) {
    const sides = [pair?.a, pair?.b].filter((side) => side && side.source && side.id)
    if (sides.length !== 2) continue
    const as = String(pair.as || `linked:${sides[0].source}:${sides[0].id}`)
    for (const side of sides) links.set(deviceKey(String(side.source), observer, String(side.id)), as)
  }
  return links.size ? links : undefined
}

export function sortDevices(list) {
  return [...list].sort((a, b) => rank(a) - rank(b) || BY_NAME.compare(a.name, b.name))
}

/**
 * 手机的被控通道（2026-11-26 00:5x）：手机 rootfs 里的 lan.mjs 只报 lan/hello/status/session，
 * 没有 screen，所以它的画面只能从「插在这台 Mac 上的 adb」来。这一层只做一件事：
 * 把**已经对上身份**的那一行设备的 channel 换成 adb、canScreen 打开，其余字段一概不动。
 *
 * 身份不放松：显式写了 state/adb-links.json 的才算一对；没写的，只有「adb 里恰好一台在线」
 * 且「设备表里恰好一行明确为 Android」时才认。旧手机若只报 Linux，须显式绑定。
 * 红act 视图（redact）里照样给通道，但不带 serial。
 */
export function applyAdbChannel(devices, root, { adb = listAdbDevices(), redact = false, now = Date.now() } = {}) {
  const online = (adb || []).filter((d) => d && d.state === 'device')
  if (!online.length) return devices
  const links = readAdbLinks(root)
  const androidish = devices.filter((device) => looksAndroid(device))
  const auto = androidish.length === 1 && online.length === 1 &&
    !Object.values(links).includes(online[0].serial)
  const used = new Set()
  const out = devices.map((device) => {
    if (device.channel === 'self') return device
    const explicit = Object.hasOwn(links, device.key) ? links[device.key] : ''
    const hit = explicit ? online.find((entry) => entry.serial === explicit)
      : auto && device === androidish[0] ? online[0] : null
    if (!hit) return device
    used.add(hit.serial)
    return {
      ...device,
      channel: 'adb',
      channelText: CHANNEL_TEXT.adb,
      canScreen: true,
      adbAuto: !explicit,
      ...(redact ? {} : { adbSerial: hit.serial }),
    }
  })
  /* 插着但设备表里没有这一台（手机 Wi-Fi 断了、lan hello 没了）也要能看见：
     「USB 上插着一台」本身就是一次观察，和心跳、lan hello 同级，不该因为别的来源掉了就消失。 */
  for (const entry of online) {
    if (used.has(entry.serial)) continue
    out.push(adbRow(entry, root, { redact, now }))
  }
  return out
}

function adbRow(entry, root, { redact, now }) {
  const observer = observerOf(root)
  const name = entry.model || entry.device || entry.serial
  return {
    key: deviceKey('adb', observer, entry.serial), id: deviceKey('adb', observer, entry.serial), rev: 0, name,
    platform: 'android', platformText: 'Android',
    roles: ['client'], roleTexts: [ROLE_TEXT.client],
    enrollment: 'observed', enrollmentText: '仅观察', revokedAt: null,
    status: 'online', statusText: STATUS_TEXT.online, online: true,
    lastSeenAt: now, lastSeenText: '刚刚',
    capabilities: { console: true },
    canScreen: true,
    evidence: [{ ...sourceLabel({ source: 'adb', state: 'ok', observedAt: now }), text: 'USB 调试口在线' }],
    lanes: [], selected: false, isLeaseOwner: false,
    channel: 'adb', channelText: CHANNEL_TEXT.adb,
    actions: actionsOf({ channel: 'adb' }, redact),
    adbAuto: true,
    ...(redact ? {} : { adbSerial: entry.serial }),
  }
}

function sourceLabel({ source, ...row }) {
  const [id, sourceText] = SOURCE[source]
  return { ...row, source: id, sourceText }
}

export function buildDirectory(root, { now, lease, redact, adb } = {}) {
  const snapshot = collectDevices(root, { now, lease, redact, links: linkTable(root) })
  // 显示名是我们自己的东西：只覆盖人看的那一列，设备键、证据、排序都不动。
  const aliases = loadAliases(root)
  const projected = snapshot.devices.map((device) => {
    const status = device.online === true ? 'online' : device.online === false ? 'offline' : 'unknown'
    const alias = aliases[device.key] || ''
    return {
      key: device.key, id: device.key, rev: 0, name: alias || device.name,
      ...(alias ? { alias: true, sourceName: device.name } : {}),
      platform: device.platform, platformText: PLATFORM_TEXT[device.platform],
      roles: device.roles, roleTexts: device.roles.map((role) => ROLE_TEXT[role]),
      // P0 没接登记和撤权台账，观察到的设备一律没有配对或吊销结论。
      enrollment: 'observed', enrollmentText: '仅观察', revokedAt: null,
      status, statusText: STATUS_TEXT[status], online: device.online,
      lastSeenAt: device.lastSeen, lastSeenText: device.lastSeenText,
      capabilities: device.capabilities,
      canScreen: Boolean(device.canScreen), evidence: device.evidence.map(sourceLabel),
      lanes: device.lanes, selected: device.selected, isLeaseOwner: device.isLeaseOwner,
      channel: device.channel || '', channelText: CHANNEL_TEXT[device.channel || ''] || CHANNEL_TEXT[''],
      actions: actionsOf(device, redact),
      ...(redact ? {} : { host: device.host, port: device.port, target: device.target, ...(device.hostId ? { hostId: device.hostId } : {}) }),
    }
  })
  const sources = [
    ...snapshot.sources,
    { source: 'agent', state: 'unavailable', observedAt: null, code: 'not_connected' },
    { source: 'remote', state: 'unavailable', observedAt: null, code: 'not_connected' },
  ].map((source) => sourceLabel({
    ...source, stateText: source.code === 'not_connected' ? '未接入' : SOURCE_STATE_TEXT[source.state],
  }))
  /* adb 通道叠在投影之后：它只换 channel/canScreen 几列，不参与身份合并（合并归 lib/devices.mjs）。 */
  const devices = applyAdbChannel(projected, root, {
    adb: adb === undefined ? listAdbDevices() : adb, redact, now: snapshot.at || now || Date.now(),
  })
  /* 计数按**最终投影**重算（2026-11-26 00:5x 实测踩到）：adb 那一层叠上来以后行数会变
     （手机插着但台账还没这一台时会多一行），可 counts 还是 collectDevices 的旧数 ——
     页面上「共 3 台」旁边列了 4 行。offline/revoked/leaseOwner 仍取台账口径。 */
  const finalDevices = sortDevices(devices)
  const onlineCount = finalDevices.filter((device) => device.online === true).length
  const counts = {
    ...snapshot.counts,
    total: finalDevices.length,
    online: onlineCount,
    unknown: finalDevices.length - onlineCount,
  }
  return { generatedAt: snapshot.at, devices: finalDevices, counts, sources }
}

/** 列表和详情用同一份投影，只接受稳定的设备键。 */
export function findDevice(dir, key) {
  if (typeof key !== 'string' || !key) return null
  return dir.devices.find((device) => device.key === key || device.id === key) ?? null
}
