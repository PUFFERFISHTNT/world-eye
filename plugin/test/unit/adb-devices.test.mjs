/**
 * test/unit/adb-devices.test.mjs —— 手机被控（adb）的合同（2026-11-26 00:5x）
 *
 * 钉住五件事：
 *   ① 身份是 serial，不是名字：只有显式写进 state/adb-links.json 的才算一对；
 *      没写的，只有「adb 恰好一台在线」且「设备表里恰好一行安卓味」才自动对上，并打 auto 标记；
 *   ② 帧必须原样给（不缩放）：页面按 naturalWidth 折回像素，缩放一次点击就偏；
 *      换容器可以（默认 PNG→JPEG，2026-11-26 04:0x），宽高一位不动、转不动就退回 PNG；
 *      adb 回的不是图（未授权提示之类）要当失败，不能把文字当画面发出去；
 *   ③ 输入：click→tap、drag/scroll→swipe、type→空格转 %s、key→KEYCODE_；不认识的键当场拒；
 *   ④ 命令：超时按秒截断、空命令拒、输出只留尾巴；
 *   ⑤ 目录投影里手机那一行换成 channel=adb + canScreen=true；脱敏视图不给 serial。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  adbCapabilities, adbExec, adbFrame, adbInput, clearAdbFrameCache, listAdbDevices,
  looksAndroid, matchAdbSerial, pngSize, readAdbLinks, resetAdbCaches,
} from '../../lib/adb-devices.mjs'
import { applyAdbChannel, buildDirectory } from '../../console/devices-api.mjs'

const SERIAL = 'EXAMPLE-SERIAL-ONLY'
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)])

function root(t) {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-adb-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'state'), { recursive: true })
  return dir
}

/** 假的 adb：按 argv 回，并记下调用。 */
function fakeAdb(handler) {
  const calls = []
  const exec = (file, argv, opts) => {
    calls.push({ file, argv, opts })
    return handler(argv, opts)
  }
  return { exec, calls }
}

/* ───────────────────────── 身份 ───────────────────────── */

test('仅明确为 Android 的远端参与自动绑定', () => {
  assert.equal(looksAndroid({ platform: 'android-14' }), true)
  assert.equal(looksAndroid({ platform: 'android', channel: 'self' }), false)
  assert.equal(looksAndroid({ platform: 'linux-5.10.43' }), false)
  assert.equal(looksAndroid({ platform: 'darwin' }), false)
  assert.equal(looksAndroid({ platform: 'win32-x64' }), false)
  assert.equal(looksAndroid(null), false)
})

test('显式绑定优先；没绑定时只有「唯一一台」才自动对上', (t) => {
  const dir = root(t)
  const device = { key: 'phone-key', platform: 'linux' }
  const two = [{ serial: 'A', state: 'device' }, { serial: 'B', state: 'device' }]

  assert.equal(matchAdbSerial(device, { root: dir, list: two, auto: true }), null, '两台在线时不许猜')
  assert.deepEqual(matchAdbSerial(device, { root: dir, list: [two[0]], auto: true }), { serial: 'A', auto: true })

  writeFileSync(join(dir, 'state', 'adb-links.json'), JSON.stringify({ 'phone-key': 'B' }))
  assert.deepEqual(matchAdbSerial(device, { root: dir, list: two, auto: false }), { serial: 'B', auto: false })
  assert.deepEqual(matchAdbSerial(device, { root: dir, list: two, auto: true }), { serial: 'B', auto: false },
    '显式绑定压过自动对，且如实报 auto=false（不冒充自动）')
  assert.equal(matchAdbSerial(device, { root: dir, list: [two[0]], auto: true }), null,
    '绑了 B 但 B 没插着：不退回「唯一一台」去猜 A')
})

test('adb-links.json 两种写法都认；坏文件当没有', (t) => {
  const dir = root(t)
  const file = join(dir, 'state', 'adb-links.json')
  writeFileSync(file, JSON.stringify({ 'k1': 'S1', pairs: [{ key: 'k2', serial: 'S2' }, { key: 'k3' }] }))
  assert.deepEqual(readAdbLinks(dir), { k1: 'S1', k2: 'S2' })
  writeFileSync(file, '{不是 json')
  assert.deepEqual(readAdbLinks(dir), {})
})

/* ───────────────────────── 帧 ───────────────────────── */

test('帧原样给（不缩放）、转不成 JPEG 就退回 PNG、PNG 魔数不对就当失败', () => {
  resetAdbCaches()
  let n = 0
  const { exec, calls } = fakeAdb(() => { n += 1; return Buffer.concat([PNG, Buffer.from(String(n))]) })
  const now = 1_000_000
  // convert 给 null = 这台机器没有 sips（或转失败）：必须原样交 PNG，不许多一道手把帧弄没
  const first = adbFrame(SERIAL, { now, exec, convert: () => null })
  assert.equal(first.ok, true)
  assert.equal(first.mime, 'image/png')
  assert.equal(first.cached, undefined)
  assert.deepEqual(calls[0].argv, ['-s', SERIAL, 'exec-out', 'screencap', '-p'], '带 serial，且用 exec-out')

  const notImage = adbFrame(SERIAL, { now: now + 900, exec: () => Buffer.from('x'.repeat(120)), convert: () => null })
  assert.equal(notImage.ok, false)
  assert.equal(notImage.code, 'not_image')

  clearAdbFrameCache()
  assert.equal(adbFrame(SERIAL, { now: now + 10_000, exec, convert: () => null }).cached, undefined, '清缓存后必重新截')
})

test('帧默认装成 JPEG，但宽高一位不动；缓存按格式分开', () => {
  resetAdbCaches()
  const sized = Buffer.alloc(24 + 300, 7)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(sized, 0)
  sized.writeUInt32BE(1152, 16)
  sized.writeUInt32BE(2376, 20)
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(400, 9)])
  const { exec, calls } = fakeAdb(() => sized)
  let converted = 0
  const convert = (buf) => { converted += 1; return buf === sized ? jpeg : null }
  const now = 2_000_000

  const shot = adbFrame(SERIAL, { now, exec, convert })
  assert.equal(shot.mime, 'image/jpeg', '默认 JPEG：省的是页面每 0.9 秒解一次 PNG 的力气')
  assert.deepEqual({ w: shot.width, h: shot.height }, { w: 1152, h: 2376 }, '宽高原样带回去（坐标折回靠它）')
  assert.equal(shot.buffer, jpeg, '交出去的就是转好的那份')
  assert.equal(shot.pngBytes, sized.length, '顺带报 PNG 原大小，验收时能算省了多少')
  assert.equal(converted, 1)

  const again = adbFrame(SERIAL, { now: now + 100, exec, convert })
  assert.equal(again.cached, true, '300ms 内同格式不重复截')
  assert.equal(calls.length, 1)

  const pngWanted = adbFrame(SERIAL, { now: now + 120, exec, convert, format: 'png' })
  assert.equal(pngWanted.mime, 'image/png', 'fmt=png 原样给 PNG（调试/截图用）')
  assert.equal(calls.length, 2, '缓存键里有格式：换格式要重新截一次，不能拿 JPEG 冒充 PNG')

  const backToJpeg = adbFrame(SERIAL, { now: now + 140, exec, convert })
  assert.equal(backToJpeg.mime, 'image/jpeg')
  assert.equal(calls.length, 3, 'PNG 那份缓存不顶 JPEG 的用')
})

test('pngSize：不是 PNG 或者太短都给 0，不去猜', () => {
  assert.deepEqual(pngSize(Buffer.from('nope')), { width: 0, height: 0 })
  assert.deepEqual(pngSize(null), { width: 0, height: 0 })
  const sized = Buffer.alloc(32, 0)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(sized, 0)
  sized.writeUInt32BE(1080, 16)
  sized.writeUInt32BE(1920, 20)
  assert.deepEqual(pngSize(sized), { width: 1080, height: 1920 })
})

/* ───────────────────────── 输入 ───────────────────────── */

test('click→tap、drag→swipe、type 的空格转 %s、key 翻成 KEYCODE_', () => {
  const { exec, calls } = fakeAdb(() => Buffer.from(''))
  assert.equal(adbInput(SERIAL, { action: 'click', x: 12.6, y: 40 }, { exec }).ok, true)
  assert.deepEqual(calls.at(-1).argv, ['-s', SERIAL, 'shell', 'input', 'tap', '13', '40'], '坐标四舍五入，且必须带 serial')
  assert.equal(adbInput(SERIAL, { action: 'drag', x: 1, y: 2, x2: 3, y2: 4 }, { exec }).ok, true)
  assert.deepEqual(calls.at(-1).argv.slice(-8), ['shell', 'input', 'swipe', '1', '2', '3', '4', '220'])
  assert.equal(adbInput(SERIAL, { action: 'type', text: 'hello world' }, { exec }).ok, true)
  assert.equal(calls.at(-1).argv.at(-1), 'hello%sworld', '空格必须是 %s，否则只打进第一个词')
  assert.equal(adbInput(SERIAL, { action: 'key', key: 'return' }, { exec }).ok, true)
  assert.equal(calls.at(-1).argv.at(-1), 'KEYCODE_RETURN')
  assert.equal(adbInput(SERIAL, { action: 'key', key: 'KEYCODE_HOME' }, { exec }).ok, true)
  assert.equal(calls.at(-1).argv.at(-1), 'KEYCODE_HOME')
})

test('输入的拒绝路径：缺坐标、未知键、鼠标移动、空文本、adb 失败', () => {
  const ok = fakeAdb(() => Buffer.from(''))
  assert.equal(adbInput(SERIAL, { action: 'click', x: 1 }, { exec: ok.exec }).code, 'bad_point')
  assert.equal(adbInput(SERIAL, { action: 'key', key: 'hyper' }, { exec: ok.exec }).code, 'unknown_key')
  assert.equal(adbInput(SERIAL, { action: 'move' }, { exec: ok.exec }).code, 'unsupported', '触摸屏没有鼠标移动')
  assert.equal(adbInput(SERIAL, { action: 'type', text: '' }, { exec: ok.exec }).code, 'empty_text')
  assert.equal(adbInput(SERIAL, { action: 'zoom' }, { exec: ok.exec }).code, 'bad_action')
  const broken = fakeAdb(() => { throw new Error('adb: device offline') })
  const out = adbInput(SERIAL, { action: 'click', x: 1, y: 2 }, { exec: broken.exec })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'inject_failed')
})

/* ───────────────────────── 命令 ───────────────────────── */

test('命令：空拒、超长拒、成功给 stdout、超时给 timeout', () => {
  const { exec, calls } = fakeAdb(() => Buffer.from('NOH-AN01\n'))
  assert.equal(adbExec(SERIAL, { cmd: 'getprop ro.product.model' }, { exec }).stdout, 'NOH-AN01\n')
  assert.deepEqual(calls.at(-1).argv, ['-s', SERIAL, 'shell', 'getprop ro.product.model'])
  assert.equal(adbExec(SERIAL, { cmd: '   ' }, { exec }).code, 'empty_cmd')
  assert.equal(adbExec(SERIAL, { cmd: 'x'.repeat(2100) }, { exec }).code, 'too_long')

  const boom = Object.assign(new Error('timeout'), { killed: true, stdout: Buffer.from('part'), stderr: Buffer.from('') })
  const slow = fakeAdb(() => { throw boom })
  const out = adbExec(SERIAL, { cmd: 'sleep 99', timeoutSec: 1 }, { exec: slow.exec })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'timeout')
  assert.equal(out.stdout, 'part', '超时也要把已经出来的输出带回去')
})

/* ───────────────────────── 设备表 ───────────────────────── */

test('listAdbDevices 解析 -l 的三列；unauthorized 也算一行但不给能力', () => {
  resetAdbCaches()
  const { exec } = fakeAdb(() => Buffer.from(
    'List of devices attached\n'
    + `${SERIAL}       device usb:1 product:NOH-AN01 model:NOH_AN01 device:HWNOH transport_id:28\n`
    + 'emulator-5554  unauthorized usb:2 transport_id:3\n'))
  const list = listAdbDevices({ now: 5_000, ttlMs: 0, exec })
  assert.equal(list.length, 2)
  assert.deepEqual(list[0], { serial: SERIAL, state: 'device', model: 'NOH_AN01', device: 'HWNOH', product: 'NOH-AN01', transport: '28' })
  assert.equal(list[1].state, 'unauthorized')

  const caps = adbCapabilities(SERIAL, { list })
  assert.deepEqual({ frame: caps.frame, input: caps.input, exec: caps.exec }, { frame: true, input: true, exec: true })
  const denied = adbCapabilities('emulator-5554', { list })
  assert.equal(denied.frame, false)
  assert.match(denied.reason, /允许调试/)
  assert.equal(adbCapabilities('nope', { list }).frame, false)
})

test('adb 不在（命令抛）时退回上次结果，不当成错误炸出去', () => {
  resetAdbCaches()
  const { exec } = fakeAdb(() => { throw new Error('ENOENT adb') })
  assert.deepEqual(listAdbDevices({ now: 9_000, ttlMs: 0, exec }), [])
})

/* ───────────────────────── 投影 ───────────────────────── */

test('投影：手机那行换 adb 通道并开画面，其他机器一个字不动', () => {
  const devices = [
    { key: 'local', name: '本机', platform: 'linux', channel: 'self', canScreen: true },
    { key: 'phone', name: 'phone-noh', platform: 'android', channel: 'lan', canScreen: false },
    { key: 'vps', name: 'VPS', platform: 'linux', channel: 'ssh', canScreen: true },
  ]
  const adb = [{ serial: SERIAL, state: 'device' }]
  const out = applyAdbChannel(devices, '/nonexistent-root', { adb })
  const phone = out.find((d) => d.key === 'phone')
  assert.equal(phone.channel, 'adb')
  assert.equal(phone.channelText, 'ADB（USB 调试）')
  assert.equal(phone.canScreen, true)
  assert.equal(phone.adbAuto, true)
  assert.equal(phone.adbSerial, SERIAL)
  assert.deepEqual(out.find((d) => d.key === 'vps'), devices[2], 'VPS 那行原样')
  assert.deepEqual(out.find((d) => d.key === 'local'), devices[0], '本机那行原样')
})

test('投影：旧手机可显式绑定；拔掉它后不会把另一台手机当成它', (t) => {
  const dir = root(t)
  const devices = [
    { key: 'old', name: '旧手机', platform: 'linux', channel: 'lan' },
    { key: 'new', name: '新手机', platform: 'android', channel: 'lan' },
  ]
  writeFileSync(join(dir, 'state', 'adb-links.json'), JSON.stringify({ old: SERIAL, new: 'OTHER' }))
  const [old, other] = applyAdbChannel(devices, dir, { adb: [{ serial: SERIAL, state: 'device' }] })
  assert.equal(old.adbSerial, SERIAL)
  assert.equal(old.adbAuto, false)
  assert.deepEqual(other, devices[1])
  const unplugged = applyAdbChannel(devices, dir, { adb: [{ serial: 'UNLISTED', model: 'USB phone', state: 'device' }] })
  assert.deepEqual(unplugged.slice(0, 2), devices)
  assert.equal(unplugged[2].adbSerial, 'UNLISTED')
})

test('投影：脱敏视图给通道但不给 serial；adb 没插时一行都不动', () => {
  const devices = [{ key: 'phone', name: 'phone-noh', platform: 'android', channel: '', canScreen: false }]
  const redacted = applyAdbChannel(devices, '/nonexistent-root', { adb: [{ serial: SERIAL, state: 'device' }], redact: true })
  assert.equal(redacted[0].channel, 'adb')
  assert.equal(redacted[0].adbSerial, undefined, '脱敏视图里不给序列号')
  assert.deepEqual(applyAdbChannel(devices, '/nonexistent-root', { adb: [] }), devices, '没插手机时原样返回')
})

test('buildDirectory 能注入 adb 列表：插着但台账里没有的那台也要列出来', (t) => {
  const dir = root(t)
  const snapshot = buildDirectory(dir, { now: Date.UTC(2026, 10, 25, 16), adb: [{ serial: SERIAL, state: 'device', model: 'NOH_AN01' }] })
  const rows = snapshot.devices.filter((device) => device.channel === 'adb')
  assert.equal(rows.length, 1, 'USB 上插着一台就是一次观察，台账没有也要能看见')
  assert.equal(rows[0].name, 'NOH_AN01')
  assert.equal(rows[0].canScreen, true)
  assert.equal(rows[0].adbSerial, SERIAL)
  assert.deepEqual(snapshot.devices.filter((d) => d.channel === 'adb' && d.adbSerial === SERIAL).length, 1, '不重复列两遍')
})
