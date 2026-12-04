/**
 * lib/alarm.mjs —— 「下次什么时候醒」这张纸条
 * ============================================================================
 * 主人 2026-10-23 18:47：「为啥会出现没给自己定闹钟的情况，修复！」
 * 主人 2026-10-23 18:5x：「兜底改成没有闹钟的时候才触发，其他不触发」
 * 主人 2026-10-23 19:0x：「有闹钟不触发兜底醒来」「尽量一定要写闹钟，找出上一轮没写闹钟的原因」
 *
 * 真相（有日志为证）：不是「忘了写」，是**纸条只有一份，而且一被消费就是空的**——
 *   心跳到点 → 把 next-wake.json 标成 fired → 起那一轮 → 那一轮跑 15~25 分钟的重活（渲染/视频），
 *   这中间纸条是空的。它要是中途崩了、被杀、被额度停、宿主重启，就再没有人排下一张，
 *   兜底窗口又是关着的（主人要的），于是从那一刻起永久沉默。
 *   wake-system.md 又把「定闹钟」写在流程**最后**，长轮最容易死在收尾之前。
 *
 * 所以这个模块只做一件事，并且做成**唯一判定**（宿主心跳、醒来收尾、launchd 巡检共用）：
 *   「手边有没有一份还活着的计划？没有才补，有就一律不碰。」
 *   · 活计划 = status=planned（或其它非终态）且 at 合法；
 *   · fired / done / stale / 坏 at / 文件缺失 → 都算「没有闹钟」；
 *   · 主动 skip 算一个决定，不算缺（但兜底窗口关着时，skip 就是真的不醒）。
 * 写入用「临时文件 + rename」，多个写入者（宿主、醒来轮、launchd）撞在一起也不会写坏。
 * ============================================================================
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 已消费 / 已作废的状态。这些状态下纸条是空的。 */
export const PLAN_DEAD = ['done', 'fired', 'stale']

/** 这份计划还算数吗（还没到期也算，过期未消费也算 —— 那是「有安排但没醒」） */
export function planLive(p) {
  if (!p || typeof p !== 'object') return false
  if (!p.at) return false
  if (!Number.isFinite(Date.parse(p.at))) return false
  return !PLAN_DEAD.includes(String(p.status || ''))
}

/** 有没有闹钟。没有 → 才允许兜底。 */
export function alarmMissing(p) {
  if (!p || typeof p !== 'object') return true
  if (String(p.status || '') === 'skip') return false
  return !planLive(p)
}

export function readPlan(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

export function writePlan(file, obj) {
  try {
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    renameSync(tmp, file)   // 原子替换：读到一半不会拿到半张纸条
    return true
  } catch { return false }
}

/**
 * 只在「没有闹钟」时补一份。
 * 返回 { ok, action: 'keep' | 'fill' | 'error', plan, minutes }
 */
export function fillIfMissing(file, { now = new Date(), minutes = 90, tag = '', wakeId = '', why = '' } = {}) {
  const cur = readPlan(file)
  if (!alarmMissing(cur)) return { ok: true, action: 'keep', plan: cur }
  const mins = Math.max(10, Number(minutes) || 90)
  const at = new Date(now.getTime() + mins * 60_000).toISOString()
  const plan = {
    at,
    why: why || `自动兜底（${tag || 'fill'}）：这一轮收尾时手边一份闹钟都没有，替你排一个；下次醒来记得自己定。`,
    setAt: now.toISOString(),
    status: 'planned',
    auto: true,
    autoReason: tag || '',
    wakeId,
  }
  if (!writePlan(file, plan)) return { ok: false, action: 'error' }
  return { ok: true, action: 'fill', plan, minutes: mins }
}

/** 给人看的一句话：现在到底有没有闹钟 */
export function alarmState(file) {
  const p = readPlan(file)
  if (!p) return { ok: false, at: null, note: '没有闹钟纸条：下一次醒来没人知道' }
  if (String(p.status || '') === 'skip') {
    return { ok: false, at: null, skipped: true, note: `这一轮主动 skip（${p.why || '没写原因'}）——兜底窗口关着时等于真的不醒` }
  }
  if (alarmMissing(p)) {
    return { ok: false, at: p.at || null, status: String(p.status || ''), note: `计划已消费/失效（status=${p.status || '?'}），手边没有下一张` }
  }
  return {
    ok: true,
    at: p.at,
    why: p.why || '',
    setAt: p.setAt || '',
    auto: Boolean(p.auto),
    autoReason: p.autoReason || '',
    wakeId: p.wakeId || '',
    overdueMin: Math.max(0, Math.round((Date.now() - Date.parse(p.at)) / 60_000)),
  }
}

/**
 * 「有没有一个我正跑着」——主人 2026-10-23 19:1x 补的最后一条边界：
 *   兜底 = 有闹钟不触发，无闹钟才触发，**但不包括 agent 正在运行时的无闹钟**。
 * 也就是说：一轮还在跑、纸条空着（刚被消费成 fired），那是正常状态，不许插手；
 * 它自己会在散场前写。只有当「没有我在跑」且「没有闹钟」时才补。
 * 只确认带出海任务标记的进程；要清理还须与本机登记的当前班相符。
 * 返回 true=在跑 / false=没在跑 / null=查不出来（查不出来时按「在跑」处理，宁可不动）。
 */
export function agentRunning() {
  const p = agentProbe()
  if (!p.ok) return null
  return p.zombie ? false : p.pids.length > 0
}

/**
 * 2026-10-30 09:4x —— 主人问「怎么以后调抖音不再卡」时补的第二道闸。
 *
 * 事故现场：06:45 那轮的 dsh 进程跑完了、会话文件 06:52 就再没动过一个字节，
 * 但进程本身因为一个没被关掉的 Python 子进程（ref 住事件循环）永远不退。
 * 老的 agentRunning() 只会 `ps` 找 `--profile world-eye` ⇒ 它「在」，就永远算「有一轮在跑」
 * ⇒ 08:30 的纸条每 5 分钟被跳过一次，一共跳过 14 次，一整个早上静默。
 *
 * 所以判定不能只看「进程在不在」，要看「这一轮还在不在动」：
 *   醒来会话文件（session.v4.jsonl.zstd）**最近 N 分钟一次都没写** ⇒ 判为僵死。
 * N 默认 25 分钟（`wake.zombieMinutes` 可调）：dsh 每走一步都会写会话文件，
 * 单步超过 25 分钟才会误判，而那种情况本来就该有人看一眼。
 *
 * 返回 { ok, pids, sessionAgeMin, zombie, reason }：
 *   ok=false          → 查不出来（ps 挂了），调用方按「在跑」处理，宁可不动
 *   pids.length === 0 → 没在跑
 *   zombie            → 进程在，但会话已经 N 分钟没动 = 尸体
 */
/** 门房当前那一班的 pid（~/.dsh/world-eye-door/session.lock）。拿不到返回 0。
 *  2026-10-30 15:2x：巡检绝不能碰它 —— 门房被杀 = 主人看到「又卡死、又不干活」。 */
export function doorSessionPid() {
  try {
    const j = JSON.parse(readFileSync(join(homedir(), '.dsh', 'world-eye-door', 'session.lock'), 'utf8'))
    return Number(j.pid) || 0
  } catch { return 0 }
}

/** QQ 轻班的 pid：它不写门房的 session.lock，单独记在 state/qq.lock。
 *  2026-11-11 00:4x 事故：QQ 班也是 `--profile world-eye`，prompt 里没有 door-task 标记，
 *  被 agentProbe 当成「醒来轮」；醒来会话几十分钟没跑 → 巡检每刀都砍在 QQ 班上
 *  （16:23/16:28/16:33 连着三次 SIGKILL，主人看到的就是「QQ 不回话了」）。
 *  判据加两重：qq.lock 里那个 pid ＋ 命令行里的「QQ 聊天窗口」任务标记。 */
export function qqSessionPid() {
  try {
    const root = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
    const j = JSON.parse(readFileSync(join(root, 'state', 'qq.lock'), 'utf8'))
    return Number(j.pid) || 0
  } catch { return 0 }
}

// BSD ps escapes newlines in a prompt; Linux ps displays them as spaces.
const wakeTaskMarker = /(?:^|\s|\\012)world-eye:wake-task:v1(?=$|\s|\\012)/
const isOtherLane = /world-eye:door-task|QQ 聊天窗口|run-tide-attendant\.mjs|dsh-web-lan\.mjs|alarm-guard\.mjs/

export function selectWakeProcesses(processList, { doorPid = 0, qqPid = 0 } = {}) {
  const rows = String(processList).split('\n').flatMap(line => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return fields ? [{ pid: Number(fields[1]), ppid: Number(fields[2]), cmd: fields[3] }] : []
  })
  const byPid = new Map(rows.map(row => [row.pid, row]))
  return rows.filter(({ pid, cmd }) => {
    if (!wakeTaskMarker.test(cmd) || !/--profile\s+[a-zA-Z0-9_-]+(?=\s|$)/.test(cmd)) return false
    for (let current = pid, hop = 0; current > 1 && hop < 12; hop++) {
      if (current === doorPid || current === qqPid) return false
      const row = byPid.get(current)
      if (!row) break
      if (isOtherLane.test(row.cmd) || /worker-run\.mjs|workbench[\\/]workers/.test(row.cmd)) return false
      current = row.ppid
    }
    return true
  }).map(({ pid }) => pid)
}

export function wakeProcessState(pids, entries, readAge, zombieMinutes = 25) {
  const report = (sessionAgeMin, zombie, reason) => ({ ok: true, pids, sessionAgeMin, zombie, reason })
  if (!pids.length) return report(null, false, '没有醒来进程')
  const active = Array.isArray(entries) ? entries.filter(entry => entry?.status === 'running') : []
  const registered = pids.map(pid => active.filter(entry => entry.pid === pid))
  // A process carrying a wake task may still be starting or completing. Treat
  // it as alive, but never signal it based on stale snapshots or another run.
  if (registered.some(rows => rows.length !== 1)) return report(null, false, '有醒来进程，尚未取得本机班次登记')
  const newest = Math.max(...registered.map(([entry]) => Date.parse(entry.ts)))
  if (!Number.isFinite(newest)) return report(null, false, '醒来登记没有可核对的启动时间')
  const ageMin = readAge(newest)
  if (ageMin === null) return report(null, false, '此班还没有会话文件')
  const zombie = ageMin >= zombieMinutes
  return report(ageMin, zombie, zombie
    ? `进程在，但本班会话 ${Math.round(ageMin)} 分钟没动（阈值 ${zombieMinutes} 分钟）`
    : `本班会话 ${Math.round(ageMin)} 分钟前还在动`)
}

export function agentProbe({ zombieMinutes = 25 } = {}) {
  let processList
  try { processList = execFileSync('ps', ['-Aww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 4000 }) }
  catch { return { ok: false, pids: [], sessionAgeMin: null, zombie: false, reason: 'ps 查不出来' } }
  const pids = selectWakeProcesses(processList, { doorPid: doorSessionPid(), qqPid: qqSessionPid() })
  if (!pids.length) return wakeProcessState(pids, null, wakeSessionAgeMin, zombieMinutes)
  const home = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
  let entries
  try { entries = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).wakes } catch { /* no verified owner */ }
  return wakeProcessState(pids, entries, wakeSessionAgeMin, zombieMinutes)
}

/**
 * 醒来会话文件多少分钟前更新过（取最新那一份）。返回 null = 找不到 / 刚起还没落盘。
 * 目录名由 cwd 派生：`--Users-example-.dsh-world-eye--`；门房是 `…-world-eye-door--`，这里排除。
 */
function wakeSessionAgeMin(startedAt) {
  let best = Infinity
  try {
    const base = join(homedir(), '.dsh', 'sessions')
    for (const dirent of readdirSync(base, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      if (!/-\.dsh-world-eye--$/.test(dirent.name)) continue
      const dir = join(base, dirent.name)
      let subs = []
      try { subs = readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const sub of subs) {
        if (!sub.isDirectory()) continue
        try {
          const modified = statSync(join(dir, sub.name, 'session.v4.jsonl.zstd')).mtimeMs
          if (modified >= startedAt) best = Math.min(best, Date.now() - modified)
        } catch { /* 这个会话没有归档文件，跳过 */ }
      }
    }
  } catch { return null }
  if (!Number.isFinite(best)) return null
  return best / 60_000
}
