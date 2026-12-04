/**
 * resume-guard.mjs —— 续跑没起来时的兜底（死人开关）
 * ============================================================================
 * 主人 2026-11-25 03:3x：
 *   「自己写兜底，遇到这种报错如果没续班续班没起来就立马拉起一个会话检查作为兜底」
 *
 * 分工：
 *   · `resume-session.mjs` 负责「撞错就地续同一个会话」；
 *   · 本脚本是它旁边的死神开关：跟它同时起来，先睡 grace 秒，然后看账本
 *     （state/resume-session.json）里那一次到底成没成：
 *        - status=ok            → 收工，什么都不做
 *        - status=running 且进程还活着 → 再等一轮，最多 3 轮
 *        - 没起来 / 进程死了 / 一直 running 不见结果 → **立刻拉一个会话去查**，
 *          那个会话的任务就是：看日志找出为什么没接上，然后把活接上，再报主人一句。
 *   · 兜底自己也只能起一次：写 state/resume-guard.json 防重入，同一件事 30 分钟内不重复拉起。
 *
 * 用法（由 resume-session.mjs 拉起，不手跑）：
 *   node scripts/resume-guard.mjs --kind door --since 1795546800000 [--grace 150]
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { kernelLaunch } from '../lib/kernel.mjs'
import { tideRunMayContainNativeText } from '../lib/host/presence-mailbox.mjs'

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const WORLD = process.env.WORLD_EYE_HOME || join(HOME, 'world-eye')
const STATE = join(WORLD, 'state', 'resume-session.json')
const GUARD = join(WORLD, 'state', 'resume-guard.json')
const LOG = join(WORLD, 'logs', 'resume.log')

const arg = (n, d = '') => {
  const i = process.argv.indexOf(`--${n}`)
  if (i < 0) return d
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : 'true'
}
const KIND = arg('kind', 'door') === 'wake' ? 'wake' : 'door'
const SINCE = Number(arg('since', 0)) || Date.now()
const RUN_AT = Number(arg('run-at', SINCE))
const privateTideTarget = () => Boolean(process.env.WORLD_EYE_TIDE_ATTEMPT) ||
  tideRunMayContainNativeText(WORLD, { kind: KIND === 'wake' ? 'away' : 'present', at: RUN_AT })
const GRACE = Math.max(30, Number(arg('grace', 150)) || 150)

const say = (m) => {
  const line = `[${new Date().toISOString()}] [guard/${KIND}] ${m}`
  try { appendFileSync(LOG, line + '\n') } catch { /* ignore */ }
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) || {} } catch { return {} } }
const writeJson = (p, o) => {
  try { mkdirSync(join(WORLD, 'state'), { recursive: true }); writeFileSync(p, JSON.stringify(o, null, 2), 'utf8') } catch { /* ignore */ }
}
const pidAlive = (pid) => {
  if (!pid) return false
  try { process.kill(Number(pid), 0); return true } catch { return false }
}

/** ~/.dsh/sessions/--Users-example-.dsh-world-eye--/（和 resume-session.mjs 同一套转义） */
function sessionsRoot(cwd) {
  let real = cwd
  try { real = realpathSync(cwd) } catch { /* 保底用原样 */ }
  return join(HOME, 'sessions', `--${real.replace(/^\//, '').replace(/\//g, '-')}--`)
}

/** 会话文件最近还在动吗？
 *  ⭐ 2026-11-25 03:3x 的假警报就出在这儿：续跑子进程活着、账本里却没有 pid
 *  （老版本没写），只查进程必然判死。会话文件还在长 = 那一轮确实在跑。 */
function sessionFresh(sessionId, withinMs) {
  if (!sessionId) return false
  const dir = join(sessionsRoot(KIND === 'door' ? join(HOME, 'world-eye-door') : WORLD), sessionId)
  try {
    let at = 0
    for (const f of readdirSync(dir)) {
      try { at = Math.max(at, statSync(join(dir, f)).mtimeMs || 0) } catch { /* ignore */ }
    }
    return at > Date.now() - withinMs
  } catch { return false }
}

/** 账本读不到时，先看门房到底有没有人在跑：锁主活着，或锁主没了但日志确实还在长。
 *  ⭐ 2026-11-29 02:1x：账本被老链盖住 → entry=null → 兜底又拉一班，和活着的门房撞车。
 *  兜底前先看实况，有人就不兜。日志要「两次采样在长」才算，刚死的不算活人，免得漏兜。 */
function liveDoorNow() {
  if (KIND !== 'door') return 0
  try {
    const lock = JSON.parse(readFileSync(join(HOME, 'world-eye-door', 'session.lock'), 'utf8'))
    if (lock?.pid && pidAlive(lock.pid)) return Number(lock.pid)
    if (lock?.log) {
      const s1 = statSync(lock.log).size
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200) } catch { /* ignore */ }
      if (statSync(lock.log).size > s1) return -1
    }
  } catch { /* ignore */ }
  return 0
}

/** 这一次（>= since）的续跑账本 */
function currentEntry() {
  const all = readJson(STATE)
  const e = all[KIND]
  if (!e || Number(e.at || 0) < SINCE - 5000) return null
  return e
}

async function main() {
  if (privateTideTarget()) return
  await sleep(GRACE * 1000)

  const freshMs = Math.max(300_000, GRACE * 2000)
  const aliveNow = (e) => pidAlive(e?.runnerPid) || pidAlive(e?.pid)
    || (!e?.runnerPid && !e?.pid && sessionFresh(e?.sessionId, freshMs))
  for (let round = 0; ; round += 1) {
    if (privateTideTarget()) return
    const entry = currentEntry()
    const stop = KIND === 'door' && readJson(join(HOME, 'world-eye-door', 'stop.json'))
    if (Number(stop?.at || 0) >= SINCE || entry?.status === 'cancelled') {
      say('主人已停止原会话，兜底不用管'); return
    }
    if (entry && Number(entry.at) > SINCE) { say('已有更新的续跑，旧兜底收手'); return }
    if (entry?.status === 'ok' || entry?.status === 'clean') { say('会话已正常结束，兜底不用管'); return }
    if (entry?.status === 'running' && aliveNow(entry)) {
      if (round >= 3) { say('续跑一直在跑，兜底收手'); return }
      say(`续跑还在跑（内核 ${entry.pid || '-'}，续跑器 ${entry.runnerPid || '-'}）→ 再等一轮 ${round + 1}/3`)
      await sleep(GRACE * 1000)
      continue
    }
    const live = liveDoorNow()
    if (live) { say(`门房已有会话在跑（pid=${live}），兜底不另开一班`); return }
    say(`续跑没成（status=${entry?.status || '无'} pid=${entry?.pid || '-'}）→ 兜底`)
    break
  }

  if (process.argv.includes('--same-session-only')) {
    say('故障仍未恢复，保留原会话供检查，不另外起模型会话')
    return
  }

  // 防重入：同一件事 30 分钟内只兜一次
  const g = readJson(GUARD)
  if (Number(g.at || 0) > Date.now() - 30 * 60_000) { say('30 分钟内已经兜过一次，这次不重复起'); return }
  if (privateTideTarget()) return

  const dsh = kernelLaunch()
  const prompt = [
    '（这是**兜底**，不是主人新派的话。）',
    `刚才有一次续跑没接上：kind=${KIND}，起始时间戳 ${SINCE}（${new Date(SINCE).toISOString()}）。`,
    '',
    '你要做的三件事，按顺序：',
    '1. 查为什么没接上：看 ~/.dsh/world-eye/logs/resume.log、这一班的日志（~/.dsh/world-eye-door/logs/ 或 ~/.dsh/world-eye/logs/wake.log）最后几十行，',
    '   判断是「上游还在挂 / 换档也没用 / 续跑脚本自己崩了 / 会话文件找不到」。',
    '2. 把活接上：能找到那个会话就用 `dsh --profile world-eye --session-id <会话> "继续…"` 接着做；',
    '   接不上就把该做的下一步做完（别从头上重来，先看交接和 pending）。',
    '3. 用 eye_feishu（门房窗口）或 eye_push（出海窗口）跟主人说一句：卡在哪、我怎么接的、现在到哪一步。',
    '',
    '注意：不许把「兜底会话起来了」当成已经解决；要真的把活往前推。',
  ].join('\n')

  try {
    if (privateTideTarget()) return
    const child = spawn(dsh.command, [...dsh.args, '--profile', dsh.profile || 'world-eye', '--patch', join(WORLD, 'headless-overlay.yml'), prompt], {
      cwd: KIND === 'door' ? join(HOME, 'world-eye-door') : WORLD,
      shell: dsh.shell || false,
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        ...(dsh.env || {}),
        DSH_PERMISSION_MODE: 'danger-full-access',
        WORLD_EYE_HOME: WORLD,
        DSH_WORLD_EYE_WAKE: 'guard',
      },
    })
    child.unref()
    writeJson(GUARD, { at: Date.now(), kind: KIND, since: SINCE, pid: child.pid })
    say(`已拉起兜底会话 pid=${child.pid || '无'}`)
  } catch (e) {
    say(`兜底也起不来：${e?.message || e}（这条最要紧，得人看）`)
    process.exitCode = 1
  }
}

main().catch((e) => say(`guard 自己出错：${e?.stack || e}`))
