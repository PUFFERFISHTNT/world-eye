/**
 * lib/door-gate.mjs —— 门房在跑的时候，别让醒来会话撞进来
 * ============================================================================
 * 主人 2026-10-26 18:34（原话）：
 *   「门房在工作的时候，如果正好醒来会话正好到醒来的时间时。暂时延迟。
 *     等门房会话完成后5分钟之后启动如果门房没在运行就正常启动。
 *     要考虑一个门房会话启动之后过一分钟，门房又启动了，那么要重新算这5分钟。」
 *
 * 判定只看**门房这一班的起止**，不看值守进程（值守是一直在的，永远「在跑」）。
 * 两个证据，谁在谁说了算：
 *   1. door-activity.json —— scripts/door-attendant.mjs 在 spawn / exit 时写的；
 *      {active, pid, startedAt, endedAt, seq}。这是主渠道，end 时间精确到 exit 那一刻。
 *   2. door/session.lock  —— 旧版值守、或 activity 文件丢了时的兜底；{pid, at}。
 *
 * 边界（都按主人的话办）：
 *   · 门房在跑 → 到点的醒来不醒，纸条**不消费**（还留在 planned，门房结束后照样醒）；
 *   · 门房结束 → 从**最后一班**的 endedAt 起再数 doorDelayMinutes（默认 5 分钟）；
 *   · 数到一半又起了一班 → active 盖掉倒计时，等这一班结束重新数 5 分钟（自然满足「重新算」）；
 *   · pid 已经死了但文件还写着 active → 按「刚结束」处理（endedAt=now），给 5 分钟宽限，不会立刻撞进去。
 * ============================================================================
 */
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { doorPaths } from './door-ledger.mjs'

export const DOOR_DELAY_DEFAULT = 5
export const DOOR_ACTIVITY = 'door-activity.json'

export const doorActivityFile = () => join(doorPaths().dir, DOOR_ACTIVITY)

const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }

function writeJsonAtomic(file, obj) {
  try {
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    renameSync(tmp, file)
    return true
  } catch { return false }
}

/** pid 还活着吗（EPERM 也算活着：不是我们的进程但确实在） */
export function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  try { process.kill(n, 0); return true } catch (e) { return e?.code === 'EPERM' }
}

/** 门房这一班开始了。seq 每开一班 +1，方便日志/设置页看出换过几班。 */
export function markDoorStart({ pid = 0, at = Date.now() } = {}) {
  const old = readJson(doorActivityFile()) || {}
  const row = {
    active: true,
    pid: Number(pid) || 0,
    startedAt: at,
    endedAt: 0,
    seq: (Number(old.seq) || 0) + 1,
    updatedAt: at,
  }
  writeJsonAtomic(doorActivityFile(), row)
  return row
}

/** 门房这一班结束了。上一班迟到的 exit 回调不许把新一班的 active 抹掉。 */
export function markDoorEnd({ pid = 0, code = 0, at = Date.now(), reason = 'exit' } = {}) {
  const file = doorActivityFile()
  const old = readJson(file) || {}
  if (old.active === true && Number(old.pid) && Number(pid) && Number(old.pid) !== Number(pid)) {
    return old
  }
  const row = {
    active: false,
    pid: Number(pid) || Number(old.pid) || 0,
    startedAt: Number(old.startedAt) || 0,
    endedAt: at,
    code: Number(code) || 0,
    reason: String(reason || 'exit'),
    seq: Number(old.seq) || 0,
    updatedAt: at,
  }
  writeJsonAtomic(file, row)
  return row
}

/**
 * 门房现在什么状态（不判断延迟窗口）：
 *   { active, startedAt, endedAt, pid, source }
 * source: activity / lock / activity-stale —— 出问题时知道该看哪份证据。
 */
export function doorState(now = Date.now()) {
  const { dir } = doorPaths()
  const actFile = join(dir, DOOR_ACTIVITY)
  const act = readJson(actFile)
  let active = false
  let startedAt = 0
  let endedAt = 0
  let pid = 0
  let source = ''

  if (act && typeof act === 'object') {
    source = 'activity'
    pid = Number(act.pid) || 0
    startedAt = Number(act.startedAt) || 0
    if (act.active === true) {
      if (pidAlive(pid)) {
        active = true
      } else {
        // 进程已经没了，但文件没来得及改：当作「刚刚结束」，宁可多等 5 分钟也不撞进去
        source = 'activity-stale'
        endedAt = Number(act.endedAt) || now
      }
    } else {
      endedAt = Number(act.endedAt) || 0
    }
  }

  // 兜底：锁文件。activity 文件不存在（旧版值守）或说没在跑时，锁里活着的 pid 仍然算在跑。
  const lockFile = join(dir, 'session.lock')
  let lock = null
  if (existsSync(lockFile)) {
    lock = readJson(lockFile)
    if (lock && pidAlive(lock.pid)) {
      active = true
      startedAt = Math.max(startedAt, Number(lock.at) || 0)
      pid = Number(lock.pid)
      source = source || 'lock'
    } else if (lock && !lock.active) {
      // 锁里 pid 死了：不知道确切的结束时刻，用锁文件 mtime 兜（比 now 保守）
      if (!endedAt) {
        try { endedAt = statSync(lockFile).mtimeMs } catch { endedAt = now }
        source = source || 'lock-stale'
      }
    }
  }

  return { active, startedAt, endedAt, pid, source }
}

/**
 * 门房最近几班各跑了多久（分钟）。只给设置页估「延后到几点」用：
 * 每班一份 door-<开始毫秒>.log，文件的 mtime 就是收工那一刻。
 * excludeStart：正在跑的那一班要排掉（它的 mtime 还在往上涨，算出来的时长只会偏短）。
 */
export function doorRecentDurations(limit = 8, excludeStart = 0) {
  const { dir } = doorPaths()
  const logDir = join(dir, 'logs')
  let names = []
  try { names = readdirSync(logDir).filter((f) => /^door-\d+\.log$/.test(f)) } catch { return [] }
  const rows = []
  for (const f of names) {
    const start = Number((f.match(/^door-(\d+)\.log$/) || [])[1])
    if (!start || (excludeStart && Math.abs(start - Number(excludeStart)) < 2000)) continue
    let end = 0
    try { end = statSync(join(logDir, f)).mtimeMs } catch { continue }
    if (!end || end <= start) continue
    rows.push({ start, minutes: Math.round((end - start) / 60_000) })
  }
  rows.sort((a, b) => a.start - b.start)
  return rows.slice(-Math.max(1, limit)).map((r) => r.minutes)
}

/** 门房一班一般跑多久（分钟，中位数）。没有历史就返回 0，调用方自己决定要不要显示估算。 */
export function doorMedianMinutes(limit = 8, excludeStart = 0) {
  const d = doorRecentDurations(limit, excludeStart).sort((a, b) => a - b)
  if (!d.length) return 0
  return d[Math.floor((d.length - 1) / 2)]
}

/**
 * 醒来闸。
 *   blocked=true  → 这一跳不要醒（到点的纸条先别消费）
 *   reason        → door-running（门房在跑）/ door-just-ended（门房刚结束，还在 5 分钟里）
 *   resumeAt      → 预计最早可以醒的时刻（ms；门房在跑时是 0，因为还说不准）
 *   minutesLeft   → 还要等几分钟（给人看）
 */
export function doorGate({ now = Date.now(), delayMinutes = DOOR_DELAY_DEFAULT } = {}) {
  const delay = Math.max(0, Number(delayMinutes))
  let st = doorState(now)
  /* ⭐ 2026-10-30 19:0x：值守先死、没来得及写 markDoorEnd —— activity 里留着 active=true 和
   *  一个死 pid，endedAt 还是 0。doorState 把那读成「刚刚结束」，于是**每一次**检查都算出
   *  resumeAt=now+5min：醒来被无限推迟（18:36–19:00 就是这么卡住的，主人发消息没回、醒来也不来）。
   *  这里替上一班补一次收尾：endedAt 落地成固定时刻，只等一次 5 分钟，之后正常放行。 */
  if (st.source === 'activity-stale') {
    try {
      const act = readJson(doorActivityFile())
      // 只有「active 但 endedAt 还是空的」才需要补写；已经落过 endedAt 的照旧按它算。
      if (act && act.active === true && !Number(act.endedAt)) {
        markDoorEnd({ pid: Number(act.pid) || 0, reason: 'pid-dead-stale', at: now })
        st = doorState(now)
      }
    } catch { /* 补写失败就按旧行为走，不影响主流程 */ }
  }
  const seen = join(doorPaths().dir, 'door-seen.json')
  if (st.active) {
    // 记下「最后一次看见门房在跑」。旧版值守不写 door-activity.json 时，
    // 锁一删就再也算不出「刚收工」——这份就是给那种场面兜底的（最多早 1 分钟起算）。
    writeJsonAtomic(seen, { at: now, pid: st.pid, source: st.source })
    return { ...st, blocked: true, reason: 'door-running', resumeAt: 0, minutesLeft: null }
  }
  if (!st.endedAt) {
    const lastSeen = Number(readJson(seen)?.at) || 0
    // 只认最近 30 分钟内的「在跑」证据：太久以前的不能当成刚收工，否则会莫名拦一整天。
    if (lastSeen && now - lastSeen < 30 * 60_000) {
      st = { ...st, endedAt: lastSeen, source: st.source || 'seen-fallback' }
    }
  }
  const resumeAt = st.endedAt ? st.endedAt + delay * 60_000 : 0
  if (resumeAt && now < resumeAt) {
    return {
      ...st,
      blocked: true,
      reason: 'door-just-ended',
      resumeAt,
      minutesLeft: Math.max(1, Math.ceil((resumeAt - now) / 60_000)),
    }
  }
  return { ...st, blocked: false, reason: '', resumeAt: 0, minutesLeft: 0 }
}
