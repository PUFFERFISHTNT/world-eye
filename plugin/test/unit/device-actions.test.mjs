/**
 * test/unit/device-actions.test.mjs —— 设备页三个动作的合同（P1，2026-11-25）
 *
 * 钉住五件事：
 *   ① 改名只写我们自己的 state/devices-alias.json，键非法/控制字符被挡，空串 = 改回原名；
 *   ② 探测失败也是数据（不抛），30 秒缓存命中不再发请求，连点合并成一次；
 *   ③ ssh 只按 config.hosts 的 key 拼参数，target 形状不对直接拒，不塞进 shell；
 *   ④ 跑一句先回 taskId：空话/超长/本机/无通道/并发上限都当场拒，成功路径不阻塞 HTTP；
 *   ⑤ 目录投影里带 channel 与 actions，页面照它决定按钮能不能按；脱敏视图不给地址也不给动作。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  PROBE_CACHE_MS, aliasPath, awaitTask, clearProbeCache, clearTasks, getTask,
  listTasks, loadAliases, probeDevice, renameDevice, runCommand, sshProbeArgs, startRun,
} from '../../lib/device-actions.mjs'
import { buildDirectory } from '../../console/devices-api.mjs'
import { readPresence } from '../../lib/device-presence.mjs'

const NOW = Date.UTC(2026, 10, 25, 14)
const KEY = 'k'.repeat(24)

function root(t) {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-dvactions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'state'), { recursive: true })
  return dir
}

const lanDevice = { key: KEY, name: 'Mac', channel: 'lan', host: '192.168.1.5', port: 7444 }
const sshDevice = { key: 's'.repeat(24), name: 'VPS', channel: 'ssh', hostId: 'vps', target: 'root@1.2.3.4', port: 2222 }

/* ───────────────────────── 改名 ───────────────────────── */

test('改名写自己的别名表；空串改回原名；坏键和空名被挡', (t) => {
  const dir = root(t)
  assert.deepEqual(loadAliases(dir), {}, '没有文件时是空表')

  const ok = renameDevice(dir, KEY, '  客厅的 Mac  ')
  assert.equal(ok.ok, true)
  assert.equal(ok.alias, '客厅的 Mac', '首尾空白被剪掉')
  assert.deepEqual(JSON.parse(readFileSync(aliasPath(dir), 'utf8')), { [KEY]: '客厅的 Mac' })

  // 控制字符折成空格，不会带进页面/日志。
  const ctrl = renameDevice(dir, KEY, 'Mac\u0000\u001b[31m')
  assert.equal(ctrl.alias, 'Mac [31m')

  const cleared = renameDevice(dir, KEY, '   ')
  assert.equal(cleared.ok, true)
  assert.deepEqual(loadAliases(dir), {}, '空名字 = 改回原名（删掉这条）')

  assert.equal(renameDevice(dir, 'short', 'x').ok, false, '不是目录给的键就拒')
  assert.equal(renameDevice(dir, '../etc/passwd', 'x').ok, false)
  assert.equal(renameDevice(dir, KEY, '\u0000\u0001').ok, false, '只剩控制字符 = 空名')
  assert.deepEqual(loadAliases(dir), {}, '被拒的写法一次都没落盘')

  // 文件坏了不能把页面带崩：当成空表。
  writeFileSync(aliasPath(dir), '{ 不是 json')
  assert.deepEqual(loadAliases(dir), {})
})

test('别名只覆盖显示名，不动设备键和证据', (t) => {
  const dir = root(t)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ device: { name: 'mac' } }))
  writeFileSync(join(dir, 'state', 'host.json'), JSON.stringify({ id: 'local', at: NOW - 1000 }))
  const before = buildDirectory(dir, { now: NOW })
  const local = before.devices[0]
  renameDevice(dir, local.key, '汐的 Mac')
  const after = buildDirectory(dir, { now: NOW })
  const renamed = after.devices.find((device) => device.key === local.key)
  assert.equal(renamed.name, '汐的 Mac')
  assert.equal(renamed.sourceName, local.name, '原名留着，便于认机器')
  assert.equal(renamed.alias, true)
  assert.equal(renamed.status, local.status)
  assert.deepEqual(renamed.evidence, local.evidence)
})

/* ───────────────────────── 探测 ───────────────────────── */

test('探测本机直接通；失败返回数据不抛；30 秒内再点走缓存', async (t) => {
  const dir = root(t)
  clearProbeCache()

  const self = await probeDevice(dir, { key: 'i'.repeat(24), name: '本机', channel: 'self' }, { now: NOW })
  assert.equal(self.ok, true)
  assert.equal(self.ms, 0)

  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return { ok: true, status: 200, json: async () => ({ ok: true, from: 'mac' }) }
  }
  const first = await probeDevice(dir, lanDevice, { now: NOW, fetchImpl })
  assert.equal(first.ok, true)
  assert.equal(first.cached, false)
  assert.match(first.detail, /LAN 直连 192\.168\.1\.5:7444/)
  const second = await probeDevice(dir, lanDevice, { now: NOW + 1000, fetchImpl })
  assert.equal(second.cached, true, '30 秒内再点不重复发请求')
  assert.equal(calls, 1)
  const after = await probeDevice(dir, lanDevice, { now: NOW + PROBE_CACHE_MS + 1, fetchImpl })
  assert.equal(after.cached, false)
  assert.equal(calls, 2, '缓存过点才真探')
})

test('探测的三种失败各有说法：401 / 超时 / 连不上；没有地址不瞎连', async (t) => {
  const dir = root(t)
  clearProbeCache()

  const denied = await probeDevice(dir, lanDevice, {
    now: NOW,
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: 'unauthorized' }) }),
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'unauthorized')
  assert.match(denied.error, /令牌/)

  clearProbeCache()
  const timeout = await probeDevice(dir, { ...lanDevice, key: 't'.repeat(24) }, {
    now: NOW,
    fetchImpl: async () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e },
  })
  assert.equal(timeout.code, 'timeout')
  assert.match(timeout.error, /超时（3 秒）/)

  clearProbeCache()
  const down = await probeDevice(dir, { ...lanDevice, key: 'd'.repeat(24) }, {
    now: NOW,
    fetchImpl: async () => { throw new TypeError('fetch failed') },
  })
  assert.equal(down.code, 'unreachable')
  assert.match(down.error, /连不上/)

  const noAddr = await probeDevice(dir, { key: 'n'.repeat(24), channel: 'lan' }, { now: NOW })
  assert.equal(noAddr.code, 'no_address')
})

test('连点两下合并成一次：第二次拿到同一个 promise，不重复连', async (t) => {
  const dir = root(t)
  clearProbeCache()
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const fetchImpl = async () => {
    calls += 1
    await gate
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const a = probeDevice(dir, lanDevice, { now: NOW, fetchImpl })
  const b = probeDevice(dir, lanDevice, { now: NOW, fetchImpl })
  release()
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(calls, 1, '同一秒两下只连一次')
  assert.equal(ra.ok, true)
  assert.equal(rb.ok, true)
})

test('ssh 参数只按 config.hosts 拼；target 形状不对当场拒', () => {
  const args = sshProbeArgs({ target: 'root@1.2.3.4', port: 2222 }, '~/.ssh/id_ed25519')
  assert.deepEqual(args.slice(0, 2), ['-p', '2222'])
  assert.ok(args.includes('-i'))
  assert.equal(args[args.length - 2], 'root@1.2.3.4')
  assert.equal(args[args.length - 1], 'echo WE_OK')
  assert.equal(args.includes('BatchMode=yes'), true)

  assert.throws(() => sshProbeArgs({ target: '' }), /缺 target/)
  assert.throws(() => sshProbeArgs({ target: 'root@1.2.3.4; rm -rf /' }), /形状不对/)
  assert.throws(() => sshProbeArgs({ target: 'root@$(whoami)' }), /形状不对/)
})

test('ssh 探测：通/不通/超时都落成一句话', async (t) => {
  const dir = root(t)
  clearProbeCache()
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    hosts: { vps: { name: 'VPS', kind: 'ssh', target: 'root@1.2.3.4', port: 2222, key: '~/k' } },
  }))
  const device = { ...sshDevice, key: 's'.repeat(24) }

  const ok = await probeDevice(dir, device, {
    now: NOW,
    run: async (file, args) => {
      assert.equal(file, 'ssh')
      assert.ok(args.includes('-i'), '带 -i 指钥匙')
      assert.ok(args.join(' ').endsWith('-i ' + join(process.env.HOME || '', 'k') + ' root@1.2.3.4 echo WE_OK'), '钥匙按 ~ 展开，target 是独立参数')
      return { ok: true, stdout: 'WE_OK\n' }
    },
  })
  assert.equal(ok.ok, true)
  assert.match(ok.detail, /SSH 通到 root@1\.2\.3\.4/)

  clearProbeCache()
  const bad = await probeDevice(dir, device, {
    now: NOW,
    run: async () => ({ ok: false, stderr: 'Permission denied (publickey).\n', code: 255 }),
  })
  assert.equal(bad.code, 'unreachable')
  assert.match(bad.error, /Permission denied/)

  clearProbeCache()
  const slow = await probeDevice(dir, device, {
    now: NOW,
    run: async () => ({ ok: false, timedOut: true, code: -1 }),
  })
  assert.equal(slow.code, 'timeout')
})

test('没有通道的台账设备：探测给 no_channel，不冒充连上', async (t) => {
  const dir = root(t)
  clearProbeCache()
  const out = await probeDevice(dir, { key: KEY, name: '旧记录', channel: '' }, { now: NOW })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'no_channel')
})

test('runCommand 超时自己杀，不让按钮挂着', async () => {
  const started = Date.now()
  const out = await runCommand(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], { timeoutMs: 150 })
  assert.equal(out.timedOut, true)
  assert.ok(Date.now() - started < 3000)
})

/* ───────────────────────── 跑一句 ───────────────────────── */

test('跑一句先回 taskId；空话/超长/本机/缺 hostId 当场拒', (t) => {
  const dir = root(t)
  clearTasks()
  assert.equal(startRun(dir, lanDevice, '   ').code, 'empty_prompt')
  assert.equal(startRun(dir, lanDevice, 'x'.repeat(4001)).code, 'too_long')
  assert.equal(startRun(dir, { key: KEY, channel: 'self' }, '在？').code, 'no_channel')
  assert.equal(startRun(dir, { ...sshDevice, hostId: '' }, '在？').code, 'no_host_id')
  assert.equal(startRun(dir, { key: '', channel: 'lan' }, '在？').code, 'bad_device')
})

test('LAN 跑一句：流式边跑边回字，任务状态从 running 到 done', async (t) => {
  const dir = root(t)
  clearTasks()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const deps = {
    requestSession: async (peer, prompt, opts) => {
      assert.deepEqual(peer, { host: '192.168.1.5', port: 7444 })
      opts.onChunk('在')
      await gate
      opts.onChunk('。')
      return { ok: true, ms: 12 }
    },
  }
  const started = startRun(dir, lanDevice, '只回两个字', { now: NOW, deps })
  assert.equal(started.ok, true)
  assert.equal(started.task.status, 'running')
  assert.match(started.task.id, /^dvt_/)
  assert.equal(getTask(started.task.id).output, '在', '第一块是派发时就回的，不等整句')

  release()
  const done = await awaitTask(started.task.id)
  assert.equal(done.status, 'done')
  assert.equal(done.ok, true)
  assert.equal(done.output, '在。')
  assert.equal(done.ms, 12)
  assert.equal(listTasks().length, 1)
})

test('跑一句失败留错误文案；同时最多两条', async (t) => {
  const dir = root(t)
  clearTasks()
  const fails = startRun(dir, lanDevice, '跑个会失败的', {
    now: NOW,
    deps: { requestSession: async () => ({ ok: false, http: 504, error: '对面忙' }) },
  })
  const failed = await awaitTask(fails.task.id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, '对面忙')

  // 两条长跑占满并发位：第三条当场 429 语义。
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const slow = { requestSession: async () => { await gate; return { ok: true, ms: 1 } } }
  const a = startRun(dir, lanDevice, '一', { now: NOW, deps: slow })
  const b = startRun(dir, lanDevice, '二', { now: NOW, deps: slow })
  const c = startRun(dir, lanDevice, '三', { now: NOW, deps: slow })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(c.ok, false)
  assert.equal(c.code, 'busy')
  release()
  await Promise.all([awaitTask(a.task.id), awaitTask(b.task.id)])
  assert.equal(startRun(dir, lanDevice, '再来', { now: NOW, deps: slow }).ok, true, '前两条回来了就能再发')
})

test('SSH 跑一句走 runOnHost 并把输出贴回任务', async (t) => {
  const dir = root(t)
  clearTasks()
  const deps = {
    runOnHost: async (rootArg, prompt, opts) => {
      assert.equal(rootArg, dir)
      assert.equal(opts.hostId, 'vps')
      assert.ok(opts.timeoutSec >= 10)
      return { ok: true, ms: 33, output: `收到：${prompt}` }
    },
  }
  const started = startRun(dir, sshDevice, '报个到', { now: NOW, deps })
  const done = await awaitTask(started.task.id)
  assert.equal(done.status, 'done')
  assert.equal(done.output, '收到：报个到')
})

/* ───────────────────────── 目录投影 ───────────────────────── */

test('目录里带通道和动作：本机不能跑话、有地址的 LAN 能探测也能跑、脱敏视图不给地址', (t) => {
  const dir = root(t)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    device: { name: 'mac' },
    hosts: { vps: { name: 'VPS', kind: 'ssh', target: 'root@1.2.3.4', port: 2222 } },
  }))
  writeFileSync(join(dir, 'state', 'host.json'), JSON.stringify({ id: 'local', at: NOW }))
  writeFileSync(join(dir, 'state', 'lan-peers.json'), JSON.stringify({
    peer: { id: 'peer', name: 'Win', host: '192.168.1.9', port: 7444, lastSeen: NOW - 1000 },
  }))
  const view = buildDirectory(dir, { now: NOW })
  const local = view.devices.find((device) => device.channel === 'self')
  const lan = view.devices.find((device) => device.channel === 'lan')
  const ssh = view.devices.find((device) => device.channel === 'ssh')
  assert.ok(local && lan && ssh, '三种通道都在')
  const act = (device, id) => device.actions.find((item) => item.id === id)
  assert.equal(act(local, 'run').enabled, false)
  assert.match(act(local, 'run').reason, /本机/)
  assert.equal(act(lan, 'probe').enabled, true)
  assert.equal(act(lan, 'run').enabled, true)
  assert.equal(act(lan, 'rename').enabled, true)
  assert.equal(act(ssh, 'run').enabled, true)
  assert.equal(ssh.hostId, 'vps', '动作层要拿 hostId 回 config.hosts 取钥匙')
  assert.equal(lan.channelText, '局域网')

  const redacted = buildDirectory(dir, { now: NOW, redact: true })
  const hidden = JSON.stringify(redacted)
  assert.doesNotMatch(hidden, /192\.168\.|root@/)
  for (const device of redacted.devices) {
    for (const action of device.actions) assert.equal(action.enabled, false, '脱敏视图里动作一律不可按')
  }
})

test('ssh 探测成功了落一行在场证据；LAN 那台不冒名写进静态主机表', async (t) => {
  const dir = root(t)
  clearProbeCache()
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    hosts: { vps: { name: 'VPS', kind: 'ssh', target: 'root@1.2.3.4', port: 2222, key: '~/k' } },
  }))
  await probeDevice(dir, { ...sshDevice, key: 'p'.repeat(24) }, { now: NOW, run: async () => ({ ok: true, stdout: 'WE_OK\n' }) })
  const all = readPresence(dir)
  assert.equal(all.vps.ok, true)
  assert.equal(all.vps.channel, 'ssh')
  assert.equal(all.vps.at, NOW)

  clearProbeCache()
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ from: 'phone' }) })
  await probeDevice(dir, { ...lanDevice, key: 'q'.repeat(24) }, { now: NOW, fetchImpl })
  // 局域网邻居另存一条（键带 lan: 前缀），不挤进 config.hosts 那一格。
  assert.deepEqual(Object.keys(readPresence(dir)).sort(), ['lan:192.168.1.5:7444', 'vps'])
  assert.equal(readPresence(dir)['lan:192.168.1.5:7444'].ok, true)
})
