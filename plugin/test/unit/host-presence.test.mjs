/**
 * test/unit/host-presence.test.mjs —— 静态主机的「在场」证据（2026-11-28）
 *
 * 病根：主人一句「VPS 是腾讯云服务器是一直在线的」，可 App「互联」页把它画成离线。
 * 不是网络，是台账里只有 config.hosts 那行配置、没有任何证据，页面只能显示「未探测」。
 *
 * 钉住三件事：
 *   ① 探测结果落盘、合并写、坏文件当空表（不能把台账别的来源带塌）；
 *   ② 「新鲜」和「可达」是两件事：过期不算在线，失败只说明那一次没通；
 *   ③ 台账（devices.mjs）读这份证据：6 分钟内的成功 = online true，过时回到「未探测」。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { test } from 'node:test'
import { PRESENCE_FRESH_MS, presencePath, presenceView, readPresence, writePresence } from '../../lib/device-presence.mjs'
import { collectDevices } from '../../lib/devices.mjs'

const NOW = Date.UTC(2026, 10, 28, 2, 40)

function root(t) {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-presence-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function config(dir) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    device: { name: 'mac' },
    hosts: { vps: { name: 'VPS 汐', kind: 'ssh', target: 'root@1.2.3.4', port: 2222 } },
  }))
}

const vpsOf = (dir) => collectDevices(dir, { now: NOW }).devices.find((device) => device.name === 'VPS 汐')

test('落盘、合并、原子换名：一条不覆盖另一条，不留临时文件', (t) => {
  const dir = root(t)
  assert.deepEqual(readPresence(dir), {}, '文件不存在时是空表')
  writePresence(dir, 'vps', { ok: true, at: NOW, channel: 'ssh', ms: 42, detail: 'SSH 通' })
  writePresence(dir, 'win', { ok: false, at: NOW, channel: 'lan', error: '超时' })
  const all = readPresence(dir)
  assert.deepEqual(Object.keys(all).sort(), ['vps', 'win'])
  assert.equal(all.vps.ok, true)
  assert.equal(all.win.error, '超时')
  assert.equal(readdirSync(join(dir, 'state')).filter((name) => name.includes('.tmp')).length, 0)
  assert.equal(writePresence(dir, '', { ok: true }).ok, false, '没 id 不写')
})

test('坏文件当空表，不抛', (t) => {
  const dir = root(t)
  mkdirSync(join(dir, 'state'), { recursive: true })
  writeFileSync(presencePath(dir), '{ 半截')
  assert.deepEqual(readPresence(dir), {})
  writeFileSync(presencePath(dir), '[]')
  assert.deepEqual(readPresence(dir), {})
})

test('新鲜度与可达分开判：过期、失败、时钟超前都不算在线', () => {
  assert.deepEqual(presenceView(null, { now: NOW }), { known: false, fresh: false, reachable: false, at: null, entry: null, ageMs: 0 })
  const ok = presenceView({ ok: true, at: NOW - 1000 }, { now: NOW })
  assert.equal(ok.fresh, true)
  assert.equal(ok.reachable, true)
  const stale = presenceView({ ok: true, at: NOW - PRESENCE_FRESH_MS - 1 }, { now: NOW })
  assert.equal(stale.fresh, false, '过期')
  assert.equal(stale.reachable, false, '过期不冒充在线')
  const failed = presenceView({ ok: false, at: NOW - 500, error: '超时' }, { now: NOW })
  assert.equal(failed.fresh, true, '刚探过，知道它刚不通')
  assert.equal(failed.reachable, false, '失败不算在线')
  const future = presenceView({ ok: true, at: NOW + 10 * 60_000 }, { now: NOW })
  assert.equal(future.fresh, false, '时钟超前的证据不采信')
})

test('台账读在场证据：6 分钟内的成功 = 在线；过时回到未探测；失败说清没通', (t) => {
  const dir = root(t)
  config(dir)
  assert.equal(vpsOf(dir).online, null, '没有任何证据时是未知，不是在线')
  assert.match(vpsOf(dir).evidence[0].detail, /未探测/)

  writePresence(dir, 'vps', { ok: true, at: NOW - 30_000, channel: 'ssh', ms: 1900, detail: 'SSH 通到 root@1.2.3.4（1900ms）' })
  const online = vpsOf(dir)
  assert.equal(online.online, true, '探过并且通了 = 在线')
  assert.equal(online.channel, 'ssh', '它仍然是 ssh 那台，不能被当成真机')
  assert.equal(online.lastSeen, NOW - 30_000)
  assert.match(online.evidence[0].detail, /探测可达/)

  writePresence(dir, 'vps', { ok: false, at: NOW - 10_000, channel: 'ssh', error: 'SSH 超时（8 秒）' })
  const down = vpsOf(dir)
  assert.equal(down.online, null)
  assert.match(down.evidence[0].detail, /探测没通/)
  assert.match(down.evidence[0].detail, /超时/)

  writePresence(dir, 'vps', { ok: true, at: NOW - PRESENCE_FRESH_MS - 60_000, channel: 'ssh', ms: 10 })
  const old = vpsOf(dir)
  assert.equal(old.online, null, '过期的成功不再算在线')
  assert.match(old.evidence[0].detail, /未探测/)
})

test('局域网邻居：发现只是喊过一嗓子，回话才算人在（401 也算回话）', (t) => {
  const dir = root(t)
  config(dir)
  mkdirSync(join(dir, 'state'), { recursive: true })
  writeFileSync(join(dir, 'state', 'lan-peers.json'), JSON.stringify({
    phone: { id: 'phone', name: 'localhost', host: '192.168.1.9', port: 47824, lastSeen: NOW - 5000, caps: ['lan'] },
  }))
  const phone = () => collectDevices(dir, { now: NOW }).devices.find((device) => device.name === 'phone')
  assert.equal(phone().online, null, '只有发现记录时是未知')
  assert.match(phone().evidence[0].detail, /候选/)

  writePresence(dir, 'lan:192.168.1.9:47824', {
    ok: false, responded: true, at: NOW - 2000, channel: 'lan', error: '对方不认这把令牌（两边 state/lan-token.txt 不一致）',
  })
  const rejected = phone()
  assert.equal(rejected.online, true, '有 HTTP 回应就是醒着')
  assert.match(rejected.evidence[0].detail, /有回应/)
  assert.match(rejected.evidence[0].detail, /不一致/)

  writePresence(dir, 'lan:192.168.1.9:47824', { ok: true, responded: true, at: NOW - 1000, channel: 'lan', ms: 12, detail: 'LAN 直连 192.168.1.9:47824 回应 12ms' })
  assert.match(phone().evidence[0].detail, /探测可达/)
})
