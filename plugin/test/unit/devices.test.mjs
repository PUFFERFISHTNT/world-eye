import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectDevices, deviceKey } from '../../lib/devices.mjs'
import { buildDirectory, findDevice, sortDevices } from '../../console/devices-api.mjs'

const NOW = Date.UTC(2026, 10, 25, 12)
const MAC_SEEN = NOW - 60_000
const OLD_SEEN = NOW - 3 * 60 * 60_000

function write(root, path, value) {
  writeFileSync(join(root, path), JSON.stringify(value))
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'world-eye-devices-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'devices'))
  mkdirSync(join(root, 'state'))
  // 旧心跳用文件名作 ID；LAN 恰好用了同一个 ID，没有绑定也应各是一行。
  write(root, 'devices/mac.json', { name: 'Mac', platform: 'darwin', host: '192.168.1.4', lastSeen: MAC_SEEN })
  write(root, 'devices/win.json', { name: 'Windows', platform: 'win32', lastSeen: OLD_SEEN })
  write(root, 'state/lan-peers.json', {
    mac: { id: 'mac', name: 'Mac', host: '192.168.1.5', port: 7444, lastSeen: NOW - 4000, caps: ['run'] },
  })
  write(root, 'config.json', {
    device: { name: 'Mac' },
    hosts: { vps: { name: 'VPS', kind: 'ssh', target: 'eye@192.168.1.6', port: 2222, online: true } },
  })
  write(root, 'state/host.json', { id: 'local', at: NOW - 1000 })
  return root
}

const fromSource = (dir, source) => dir.devices.find((device) => device.evidence.some((item) => item.source === source))

test('同名同 ID 默认跨源独立；显式绑定后合成一条并保留证据', (t) => {
  const root = fixture(t)
  const dir = collectDevices(root, { now: NOW })
  /* 4 而不是 5：本机采集进程（self）与「本机心跳台账」说的是同一台机器，按 config.device.name 合并成一条。
     其余跨源（心跳 vs LAN）仍各是一行——名字相同不算身份，这条原则没放松。 */
  assert.equal(dir.devices.length, 4)
  const hb = fromSource(dir, 'heartbeat')
  const lan = fromSource(dir, 'lan')
  const local = fromSource(dir, 'self')
  assert.equal(hb.name, lan.name)
  assert.equal(local.name, lan.name)
  assert.equal(local, hb, 'self 与同名的本机心跳应该是同一条')
  assert.notEqual(hb.key, lan.key)
  assert.notEqual(local.key, lan.key)
  assert.notEqual(deviceKey('lan', '观察端 A', 'mac'), deviceKey('lan', '观察端 B', 'mac'))
  assert.notEqual(deviceKey('lan', '观察端 A', 'example-node-lan'), deviceKey('lan', '观察端 A', 'example-node'))

  const linked = collectDevices(root, { now: NOW, links: new Map([[hb.key, 'paired-mac'], [lan.key, 'paired-mac']]) })
  assert.equal(linked.devices.length, 3)
  const mac = linked.devices.find((device) => device.key === 'paired-mac')
  assert.deepEqual(mac.evidence.map(({ source, at }) => [source, at]), [['self', NOW], ['heartbeat', MAC_SEEN], ['lan', NOW - 4000]])
  assert.equal(mac.online, true)
  assert.deepEqual([mac.host, mac.port], ['192.168.1.5', 7444])
})

test('新旧心跳、LAN 和静态 SSH 均不构成在线，只有自身进程在线', (t) => {
  /* adb 传空：单测不能跟着这台机器 USB 上插没插手机变结果（2026-11-26 00:5x 真被插着的手机干出两条红）。 */
  const dir = buildDirectory(fixture(t), { now: NOW, adb: [] })
  const mac = fromSource(dir, 'brain')
  const old = dir.devices.find((device) => device.name === 'Windows')
  const lan = fromSource(dir, 'lan')
  const ssh = fromSource(dir, 'hosts')
  const local = fromSource(dir, 'self')
  assert.equal(dir.generatedAt, NOW)
  assert.deepEqual(dir.counts, { total: 4, online: 1, unknown: 3, offline: 0, revoked: 0, leaseOwner: '' })
  for (const device of [old, lan, ssh]) assert.equal(device.status, 'unknown')
  /* 本机这条有 self 的活证据，所以在线；心跳本身仍然是历史，不因为它新就算活着。 */
  assert.equal(mac.status, 'online')
  const macBeat = mac.evidence.find((item) => item.source === 'brain')
  assert.match(macBeat.detail, /^近期心跳/)
  assert.equal(macBeat.signal, 'history')
  assert.equal(old.lastSeenText, '3 小时前')
  assert.equal(old.evidence[0].detail, '心跳记录已过时')
  assert.equal(lan.evidence[0].signal, 'candidate')
  assert.deepEqual(lan.capabilities, {})
  assert.equal(ssh.statusText, '未知')
  assert.equal(local.status, 'online')
  assert.equal(local.selected, true)
  assert.equal(findDevice(dir, mac.key), mac)
  assert.equal(findDevice(dir, 'Mac'), null)
})

test('旧租约只给精确的心跳记录标当值，不改变在线；过期租约不标', (t) => {
  const root = fixture(t)
  const opts = { now: NOW, lease: { owner: 'mac' }, adb: [] }
  const dir = buildDirectory(root, opts)
  const mac = fromSource(dir, 'brain')
  assert.deepEqual(dir.devices.filter((device) => device.isLeaseOwner), [mac])
  assert.equal(dir.devices[0], mac)
  assert.equal(mac.status, 'online')
  /* 合进 self 的活证据后，「最后上线」是本机现在；心跳自己的时间留在证据里（MAC_SEEN）。 */
  assert.equal(mac.lastSeenAt, NOW)
  assert.equal(mac.evidence.find((item) => item.source === 'brain').at, MAC_SEEN)
  assert.equal(dir.counts.online, 1)
  assert.equal(dir.counts.leaseOwner, mac.id)
  const { lanes: localLeaseRows } = mac
  assert.equal(localLeaseRows[0].holder, mac.id)
  const expired = buildDirectory(root, { ...opts, lease: { ...opts.lease, ttlLeft: 0 } })
  assert.equal(expired.devices.some((device) => device.isLeaseOwner), false)
  assert.equal(expired.sources.find((source) => source.source === 'lease').state, 'stale')
})

test('脱敏省略地址字段且不在证据或地址形式的设备名回显端点', (t) => {
  const root = fixture(t)
  write(root, 'state/lan-peers.json', {
    mac: { id: 'mac', name: '192.168.1.5:7444', host: '192.168.1.5', port: 7444, lastSeen: NOW - 4000 },
  })
  const local = buildDirectory(root, { now: NOW })
  assert.equal(fromSource(local, 'lan').host, '192.168.1.5')
  assert.equal(fromSource(local, 'lan').port, 7444)
  assert.equal(fromSource(local, 'hosts').target, 'eye@192.168.1.6')
  assert.match(fromSource(local, 'hosts').evidence[0].detail, /eye@192\.168\.1\.6/)

  for (const read of [collectDevices, buildDirectory]) {
    const redacted = read(root, { now: NOW, redact: true })
    assert.doesNotMatch(JSON.stringify(redacted), /"(?:host|port|target)"\s*:|192\.168\.|eye@/)
    const candidate = fromSource(redacted, 'lan')
    assert.equal(candidate.key, fromSource(local, 'lan').key)
    assert.equal(candidate.evidence[0].signal, 'candidate')
    assert.match(candidate.evidence[0].detail, /候选/)
  }
})

test('零时间显示「没记录」；缺失、过旧及部分损坏的来源独立报告', (t) => {
  const root = fixture(t)
  write(root, 'devices/win.json', { name: 'Windows', lastSeen: 0 })
  writeFileSync(join(root, 'devices', 'broken.json'), '{')
  write(root, 'state/lan-peers.json', { mac: { id: 'mac', name: 'Mac', lastSeen: NOW - 30_001 } })
  rmSync(join(root, 'config.json'))
  const dir = buildDirectory(root, { now: NOW })
  const old = dir.devices.find((device) => device.name === 'Windows')
  assert.equal(old.lastSeenAt, null)
  assert.equal(old.lastSeenText, '没记录')
  assert.equal(old.evidence[0].atText, '没记录')
  assert.equal(fromSource(dir, 'lan').evidence[0].signal, 'history')
  const sources = Object.fromEntries(dir.sources.map((source) => [source.source, [source.state, source.observedAt]]))
  assert.deepEqual(sources, {
    self: ['ok', NOW],
    brain: ['stale', MAC_SEEN],
    lan: ['stale', NOW - 30_001],
    hosts: ['unavailable', null],
    lease: ['unavailable', null],
    agent: ['unavailable', null],
    remote: ['unavailable', null],
  })
})

test('按当值、在线、未知、离线、已吊销排序；同档按名字，同名保留顺序', () => {
  const list = [
    { id: 'revoked', name: 'A', enrollment: 'revoked', isLeaseOwner: true },
    { id: 'unknown-b', name: 'B', status: 'unknown' },
    { id: 'unknown-a-1', name: 'A', status: 'unknown' },
    { id: 'offline', name: 'A', status: 'offline' },
    { id: 'online', name: 'Z', status: 'online' },
    { id: 'lease', name: 'Z', status: 'unknown', isLeaseOwner: true },
    { id: 'unknown-a-2', name: 'A', status: 'unknown' },
  ]
  const original = list.map((device) => device.id)
  assert.deepEqual(sortDevices(list).map((device) => device.id), [
    'lease', 'online', 'unknown-a-1', 'unknown-a-2', 'unknown-b', 'offline', 'revoked',
  ])
  assert.deepEqual(list.map((device) => device.id), original)
})

test('计数跟着叠上来的 adb 行走，不报台账旧数', (t) => {
  /* 2026-11-26 00:5x 的现场：adb 那一层给「插着但台账没有」的手机补了一行，
     页面列表 4 行、页头却写「共 3 台」。counts 必须按最终投影算。 */
  const dir = buildDirectory(fixture(t), {
    now: NOW, adb: [{ serial: 'USB-1', state: 'device', model: 'Pixel' }],
  })
  assert.equal(dir.devices.length, 5)
  assert.equal(dir.counts.total, dir.devices.length)
  assert.equal(dir.counts.online, dir.devices.filter((device) => device.online === true).length)
  assert.equal(dir.counts.unknown, dir.devices.filter((device) => device.status === 'unknown').length)
  assert.equal(dir.counts.total, 5)
  assert.equal(dir.counts.online, 2)
})
