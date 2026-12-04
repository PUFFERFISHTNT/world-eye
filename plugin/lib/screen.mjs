/**
 * 汐的眼睛和手（macOS 本机）
 * ============================================================================
 * 主人 2026-10-26 19:22：「你自己给自己配一个操作电脑鼠标移动点击和截取看我的屏幕的功能」
 *
 * 底下是 bin/screenctl（scripts/screenctl.swift 编的，只用系统框架）+ 系统的 screencapture。
 * 没有 cliclick：brew 在这台机器上拉不动 GitHub。
 *
 * 规矩（自己给自己定的，别越界）：
 *   · 截图落在 ~/.dsh/world-eye/screen/，只给自己看；要发出去得走 eye_feishu/eye_push 并问主人。
 *   · 屏幕锁着的时候不点、不打字（点了落在锁屏上，等于白点还可能误触），先回报「锁着」。
 *   · 每次点/打字都记一行到 state/screen-actions.log，事后能查我到底动过哪里。
 * ============================================================================
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = join(HERE, '..', 'bin', 'screenctl')
// 2026-11-07 00:2x：screencapture 在 /usr/sbin，DSH 进程的 PATH 里没有它（/usr/sbin 不进 PATH）。
// 先找绝对路径，找不到再退回裸名字（旧行为不变）。
const SCREENCAPTURE = existsSync('/usr/sbin/screencapture') ? '/usr/sbin/screencapture' : 'screencapture'
const HOME = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const SHOTS = join(HOME, 'screen')
const ACTLOG = join(HOME, 'state', 'screen-actions.log')

function run(bin, args, timeout = 20000) {
  try {
    return { ok: true, out: execFileSync(bin, args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 }) }
  } catch (e) {
    return { ok: false, out: '', error: String(e?.stderr || e?.message || e) }
  }
}

function act(args) {
  const r = run(BIN, args)
  try {
    mkdirSync(dirname(ACTLOG), { recursive: true })
    appendFileSync(ACTLOG, `${new Date().toISOString()} ${args.join(' ')}\n`, 'utf8')
  } catch {}
  return r
}

export function screenLocked() {
  const r = run(BIN, ['locked'])
  return r.ok ? r.out.trim() === 'locked' : null
}

export function screenWindows() {
  const r = run(BIN, ['windows'])
  if (!r.ok) return { ok: false, error: r.error }
  try {
    const d = JSON.parse(r.out)
    return { ok: true, locked: screenLocked(), count: d.count, windows: d.windows.filter((w) => w.layer === 0 || w.layer < 25) }
  } catch (e) { return { ok: false, error: String(e?.message || e) } }
}

export function screenShot({ out = '', region = '' } = {}) {
  mkdirSync(SHOTS, { recursive: true })
  const path = out || join(SHOTS, `shot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
  const args = ['-x', '-o', path]
  if (region) args.push('-R', String(region))
  const r = run(SCREENCAPTURE, args, 30000)
  if (!r.ok) return { ok: false, error: r.error, path }
  let bytes = 0
  try { bytes = statSync(path).size } catch {}
  const locked = screenLocked()
  return {
    ok: true, path, bytes, locked,
    note: locked
      ? '屏幕锁着，这张拍到的是锁屏（不是你以为的桌面）。要真看内容，等主人解锁后我再拍。'
      : '截好了；用 read_image 看这张图。',
  }
}

export function screenAct({ action, x, y, x2, y2, text = '', key = '', mods = [], dx = 0, dy = 0 } = {}) {
  const a = String(action || '')
  if (!a) return { ok: false, error: 'action 没给' }
  const locked = screenLocked()
  const needsPointer = ['move', 'click', 'dclick', 'rightclick', 'drag', 'scroll', 'type', 'key']
  if (locked && needsPointer.includes(a)) {
    return { ok: false, locked: true, error: '屏幕锁着（loginwindow 盖在前面）。锁屏上点击/打字没有意义，先等主人解锁。' }
  }
  let r
  if (a === 'pos') r = run(BIN, ['pos'])
  else if (a === 'move') r = act(['move', String(Number(x) || 0), String(Number(y) || 0)])
  else if (a === 'click') r = act(['click', String(Number(x) || 0), String(Number(y) || 0)])
  else if (a === 'rightclick') r = act(['click', String(Number(x) || 0), String(Number(y) || 0), 'right'])
  else if (a === 'dclick') r = act(['dclick', String(Number(x) || 0), String(Number(y) || 0)])
  else if (a === 'drag') r = act(['drag', String(Number(x) || 0), String(Number(y) || 0), String(Number(x2) || 0), String(Number(y2) || 0)])
  else if (a === 'scroll') r = act(['scroll', String(Number(dx) || 0), String(Number(dy) || 0)])
  else if (a === 'type') r = act(['type', String(text)])
  else if (a === 'key') r = act(['key', String(key), ...(Array.isArray(mods) ? mods : [])])
  else return { ok: false, error: `不认识的 action：${a}` }
  if (!r.ok) return { ok: false, error: r.error }
  return { ok: true, action: a, out: r.out.trim(), locked }
}
