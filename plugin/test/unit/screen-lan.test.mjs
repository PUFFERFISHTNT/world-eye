/**
 * test/unit/screen-lan.test.mjs —— 被控端三个口（画面 / 输入 / 命令行）的合同
 * ============================================================================
 * 主人 2026-11-25 23:3x：「每台都能被别的设备看着画面、点着鼠标键盘、还能敲命令行」
 * 「优先同局域网」「记得要低延迟哦」。
 *
 * 这里不真截屏、不真点鼠标（那是 e2e 的事），只钉住：
 *   ① 帧：宽度夹紧、450ms 内复用、非 macOS 老实说 no_desktop；
 *   ② 输入：只认那六个动作、锁屏拒、成功就作废帧缓存（点完马上能看见结果）；
 *   ③ 命令行：空/超长当场拒、超时 SIGKILL、输出只留尾巴、命令进动作日志；
 *   ④ 能力自述：帧/输入/命令三件事各自能不能。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  applyInput, clearFrameCache, execLimits, frameCacheMs, frameDefaults,
  getFrame, runExec, screenCapabilities, shellOf,
} from '../../lib/screen-lan.mjs'

function root(t) {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-screenlan-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const old = process.env.WORLD_EYE_HOME
  process.env.WORLD_EYE_HOME = dir
  t.after(() => {
    if (old === undefined) delete process.env.WORLD_EYE_HOME
    else process.env.WORLD_EYE_HOME = old
  })
  return dir
}

const fakeFrame = (tag) => ({ ok: true, buffer: Buffer.from(tag), mime: 'image/jpeg' })

test('帧：宽度夹在 320~1600；450ms 内同宽度复用，换宽度重截', async (t) => {
  root(t)
  clearFrameCache()
  assert.equal(frameCacheMs, 450)
  let calls = 0
  const capture = async (w) => { calls += 1; return fakeFrame(`w${w}`) }

  const first = await getFrame({ width: 1100, now: 1000, capture })
  assert.equal(first.ok, true)
  assert.equal(first.cached, false)
  assert.equal(first.width, 1100)
  assert.equal(calls, 1)

  const again = await getFrame({ width: 1100, now: 1400, capture })
  assert.equal(again.cached, true, '400ms 内直接给现成帧')
  assert.equal(calls, 1, '没有重复截屏')

  await getFrame({ width: 1100, now: 1000 + 451, capture })
  assert.equal(calls, 2, '过了窗口才重截')

  const narrow = await getFrame({ width: 10, now: 9000, capture })
  assert.equal(narrow.width, frameDefaults.FRAME_MIN_W, '太小的夹到下限')
  const wide = await getFrame({ width: 99999, now: 9100, capture })
  assert.equal(wide.width, frameDefaults.FRAME_MAX_W, '太大的夹到上限')
})

test('帧：取不到就是一句话，不抛；非 macOS 明说没接桌面', async (t) => {
  root(t)
  clearFrameCache()
  const fail = await getFrame({ width: 800, now: 1, capture: async () => ({ ok: false, code: 'capture_empty', error: '截屏文件是空的' }) })
  assert.equal(fail.ok, false)
  assert.equal(fail.code, 'capture_empty')

  const boom = await getFrame({ width: 800, now: 2, capture: async () => { throw new Error('权限') } })
  assert.equal(boom.ok, false)
  assert.match(boom.error, /权限/)

  // 生产路径（不注入 capture）在非 darwin 上必须返回 no_desktop。
  clearFrameCache()
  const real = await getFrame({ width: 800 })
  if (process.platform === 'darwin') assert.equal(typeof real.ok, 'boolean')
  else assert.equal(real.code, 'no_desktop')
})

test('输入：只认六个动作；锁屏拒；成功后帧缓存作废', async (t) => {
  root(t)
  const seen = []
  const okAct = (payload) => { seen.push(payload); return { ok: true, action: payload.action, out: 'ok' } }

  const none = applyInput({}, { act: okAct })
  assert.equal(none.code, 'bad_action')

  const click = applyInput({ action: 'click', x: 10, y: 20 }, { act: okAct })
  if (process.platform !== 'darwin') {
    assert.equal(click.code, 'no_desktop')
    assert.equal(seen.length, 0, '旧入口在非 macOS 上不能调用底层输入')
    return
  }
  assert.equal(click.ok, true)
  assert.deepEqual([seen[0].action, seen[0].x, seen[0].y], ['click', 10, 20])

  const locked = applyInput({ action: 'type', text: 'hi' }, { act: () => ({ ok: false, locked: true, error: '屏幕锁着' }) })
  assert.equal(locked.code, 'locked')
  assert.equal(locked.locked, true)

  const failed = applyInput({ action: 'key', key: 'return' }, { act: () => ({ ok: false, error: '注入失败' }) })
  assert.equal(failed.code, 'inject_failed')

  // 点完立刻作废帧：下一帧一定是新的。
  clearFrameCache()
  await getFrame({ width: 600, now: 50, capture: async () => fakeFrame('a') })
  applyInput({ action: 'move', x: 1, y: 2 }, { act: okAct })
  const after = await getFrame({ width: 600, now: 60, capture: async () => fakeFrame('b') })
  assert.equal(after.cached, false)
})

test('命令行：空话/超长当场拒；跑通回 stdout；命令写进动作日志', async (t) => {
  const dir = root(t)
  const empty = await runExec({ cmd: '   ' })
  assert.equal(empty.code, 'empty_cmd')

  const long = await runExec({ cmd: 'x'.repeat(execLimits.EXEC_MAX_CMD + 1) })
  assert.equal(long.code, 'too_long')

  const out = await runExec({ cmd: 'printf "WE_OK\\n"', timeoutSec: 10 })
  assert.equal(out.ok, true)
  assert.match(out.stdout, /WE_OK/)
  assert.equal(typeof out.ms, 'number')

  const log = join(dir, 'state', 'screen-actions.log')
  assert.ok(existsSync(log), '动作日志要落盘（事后能查我动过哪里）')
  assert.match(readFileSync(log, 'utf8'), /exec \d+s printf "WE_OK\\n"/)
})

test('命令行：超时 SIGKILL 并明确说超时，不让孩子挂着', async (t) => {
  root(t)
  const started = Date.now()
  const out = await runExec({ cmd: 'sleep 5', timeoutSec: 1 })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'timeout')
  assert.ok(Date.now() - started < 4000, '结束得比 5 秒快')
})

test('按平台选壳：win32 走 powershell，其余走登录 shell', () => {
  const win = shellOf('win32')
  assert.equal(win.file, 'powershell')
  assert.deepEqual(win.args('dir'), ['-NoProfile', '-Command', 'dir'])
  const posix = shellOf('linux')
  assert.deepEqual(posix.args('ls'), ['-lc', 'ls'])
})

test('能力自述：帧 / 输入 / 命令三件事各自说清楚', () => {
  const caps = screenCapabilities()
  assert.equal(caps.exec, true)
  assert.equal(caps.platform, process.platform)
  assert.equal(caps.frame, process.platform === 'darwin')
  assert.equal(caps.input, process.platform === 'darwin')
  assert.ok(caps.locked === null || typeof caps.locked === 'boolean')
})
