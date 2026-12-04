/**
 * 汐 · 在场登记簿（2026-11-02 02:1x，门房/醒来合并 P2）
 *
 * 问题：醒来会话跑着的时候主人说一句话，值守只认门房锁（session.lock），
 * 锁不在就另起一个门房 —— 于是两个我同时在跑、同时花同一份钱。
 *
 * 办法：两种轮次（在岸 / 出海）都在 `~/.dsh/world-eye/state/live-session.json`
 * 写一条登记：pid、插话 socket、在干什么。值守先读它：pid 活着、socket 在，
 * 就把话 steer 进去；只有查不到活会话时才起新的。
 *
 * 为什么用 pid + socket 双探活：进程被 SIGKILL 来不及清文件，只信文件会
 * 把话送给一个死人；只信 pid 又会把「进程在、socket 没起」当活人。两个都在才算。
 */
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/* 2026-11-02：WORLD_EYE_STATE_DIR 只给隔离自测用（比如在岸/出海插话链路）。
 * 生产不设这个变量，路径和以前一模一样；设了就整套登记簿 + socket 搬到一个临时目录，
 * 不会抢正在跑的那一班的耳朵。 */
export const STATE_DIR = process.env.WORLD_EYE_STATE_DIR
  ? String(process.env.WORLD_EYE_STATE_DIR)
  : join(homedir(), '.dsh', 'world-eye', 'state')
export const LIVE_SESSION = join(STATE_DIR, 'live-session.json')
export const STEER_SOCK = join(STATE_DIR, 'steer.sock')

function ensureDir() {
  mkdirSync(STATE_DIR, { recursive: true })
}

/** 写登记簿：原子写（先临时文件再 rename），值守永远读不到半个 JSON。 */
export function writeLiveSession({
  kind = 'away',
  pid = process.pid,
  sock = STEER_SOCK,
  cwd = '',
  log = '',
  task = '',
  tideRunAt,
} = {}) {
  ensureDir()
  const rec = {
    kind: kind === 'present' ? 'present' : 'away',
    pid: Number(pid),
    sock: String(sock),
    cwd: String(cwd || ''),
    log: String(log || ''),
    task: String(task || ''),
    ...(Number.isSafeInteger(tideRunAt) && tideRunAt > 0 ? { tideRunAt } : {}),
    startedAt: Date.now(),
    updatedAt: Date.now(),
  }
  const tmp = `${LIVE_SESSION}.${rec.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8')
  renameSync(tmp, LIVE_SESSION)
  try { chmodSync(LIVE_SESSION, 0o600) } catch { /* ignore */ }
  return rec
}

/** 会话还活着时刷新一句「在干什么」；pid 不匹配就不动（别覆盖别人的登记）。 */
export function touchLiveSession(task, pid = process.pid) {
  const cur = readLiveSession({ probe: false })
  if (!cur || Number(cur.pid) !== Number(pid)) return null
  try {
    writeFileSync(LIVE_SESSION, JSON.stringify({ ...cur, task: String(task || cur.task || ''), updatedAt: Date.now() }, null, 2), 'utf8')
    return true
  } catch { return null }
}

/** 只清自己那一条：别把接班会话的登记删了。 */
export function clearLiveSession(pid = process.pid) {
  try {
    const cur = readLiveSession({ probe: false })
    if (!cur) return false
    if (Number(cur.pid) !== Number(pid)) return false
    rmSync(LIVE_SESSION, { force: true })
    return true
  } catch { return false }
}

/**
 * 读登记簿。默认探活：pid 在、socket 在、登记不太旧。
 * `probe:false` 只读文件（清理/调试用，别拿它判断「有没有人在跑」）。
 */
export function readLiveSession({ probe = true, maxAgeMin = 24 * 60 } = {}) {
  let rec
  try { rec = JSON.parse(readFileSync(LIVE_SESSION, 'utf8')) } catch { return null }
  if (!rec || !rec.pid || !rec.sock) return null
  if (maxAgeMin && Date.now() - Number(rec.startedAt || 0) > maxAgeMin * 60000) return null
  if (probe) {
    try { process.kill(Number(rec.pid), 0) } catch { return null }
    if (!existsSync(rec.sock)) return null
  }
  return rec
}

export function liveSessionPath() {
  return LIVE_SESSION
}

const awayShiftPath = (root) => join(root, 'state', 'wake-active.json')
const readAwayRow = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
const sameAwayShift = (a, b) => a && b && (
  a.wakeId && b.wakeId ? a.wakeId === b.wakeId : a.startedAt === b.startedAt
)
const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e?.code === 'EPERM' }
}

// Reserve before spawning or consuming an alarm. Link a complete record so a
// competing launcher never reads a half-written PID and assumes nobody is home.
export function claimAwayShift(root, row) {
  const path = awayShiftPath(root)
  const tmp = `${path}.${process.pid}.tmp`
  mkdirSync(join(root, 'state'), { recursive: true })
  if (readAwayShift(root)) return false
  writeFileSync(tmp, JSON.stringify(row))
  try {
    for (let i = 0; i < 2; i++) {
      try { linkSync(tmp, path); return true } catch (e) {
        if (e?.code !== 'EEXIST') throw e
        if (i || readAwayShift(root)) return false
        // Stale records are rare. Serialize their cleanup separately: without
        // this, a second reaper could unlink the winner's newly acquired claim.
        const reaping = `${path}.reaping`
        try { linkSync(tmp, reaping) } catch (err) { if (err?.code === 'EEXIST') return false; throw err }
        try { if (!readAwayShift(root)) rmSync(path, { force: true }) }
        finally { rmSync(reaping, { force: true }) }
      }
    }
    return false
  } finally { rmSync(tmp, { force: true }) }
}

// The socket can disappear between attempts while the same shift owns the work.
export function writeAwayShift(root, row) {
  const path = awayShiftPath(root)
  const current = readAwayRow(path)
  if (!sameAwayShift(current, row)) return claimAwayShift(root, row)
  if (current.recovering && current.pid !== row.pid && isAlive(current.pid)) return false
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(row))
  try { renameSync(tmp, path); return true }
  finally { rmSync(tmp, { force: true }) }
}

export function clearAwayShift(root, startedAt) {
  const path = awayShiftPath(root)
  try {
    const row = JSON.parse(readFileSync(path, 'utf8'))
    if (row.startedAt === startedAt) rmSync(path, { force: true })
  } catch { /* already cleared */ }
}

export function readAwayShift(root) {
  try {
    const row = readAwayRow(awayShiftPath(root))
    return isAlive(row?.pid) || isAlive(row?.childPid) ? row : null
  } catch { return null }
}

/** Fresh headless processes also check the slot, even when started by an old desktop host. */
export function admitAwayKernel(root, { wakeId, pid, parentPid, resume, startedAt }) {
  const current = readAwayShift(root)
  if (current) {
    if (current.wakeId) return current.wakeId === wakeId
    return current.pid === pid || current.pid === parentPid
  }
  return !resume && claimAwayShift(root, { pid, startedAt, wakeId })
}
