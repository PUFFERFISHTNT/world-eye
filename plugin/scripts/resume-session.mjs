/**
 * resume-session.mjs —— 撞错就地续跑（同一个会话，不重开）
 * ============================================================================
 * 主人 2026-11-25 03:0x：
 *   「503 为啥自动切换 API 继续运行」「中间 API 出问题不自动切换继续而是中断」
 *   「必须立马出现任何报错都要自动切换 API 继续运行禁止中断」
 *   「就是让你出现这个问题的时候继续以那个会话的上下文延续继续下去啊」
 *   「通过切换 API」
 *
 * 病根（11-25 03:0x 查清）：
 *   · 内核自己只会对**同一个 provider** 重试 5 次（session 里 llm/retry retry:1…5），
 *     五次都在 euueu 上撞 503，然后 turn/end reason=error，进程收工。
 *   · 插件这边的「降级」只在**进程退出之后**挪游标，下一班/下一轮才换 API；
 *     而且那一班是**新会话**，上下文靠上一班最后十行 crumbs 拼 —— 所以看起来就是「断了、重来」。
 *
 * 这个脚本干的事：
 *   1. 找到刚刚死掉的那个内核会话目录（~/ .dsh/sessions/--<cwd 转义>--/session-*，按 mtime 取最新）；
 *   2. 优先换到本次还没失败的渠道；临时故障退避，余额或凭证错误本次跳过；
 *   3. `dsh --profile <profile> --patch <overlay> --session-id <那个会话> "<续跑提示>"` 起新进程 ——
 *      **同一个会话**，历史、工具结果、看过的东西全在；
 *   4. 还失败就退避再换下一档，直到成功或用完尝试次数。
 *
 * 用法（由门房/出海的退出处理调用，不手跑）：
 *   node scripts/resume-session.mjs --kind door --cwd ~/.dsh/world-eye-door --since 1795546800000
 *   node scripts/resume-session.mjs --kind wake --cwd ~/.dsh/world-eye --since 1795546800000 --dry
 * ============================================================================
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { realpathSync } from 'node:fs'

import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

import { kernelLaunch } from '../lib/kernel.mjs'
import { markDoorEnd, markDoorStart, pidAlive } from '../lib/door-gate.mjs'
import { doorPaths } from '../lib/door-ledger.mjs'
import { acquireForWake, release, renew } from '../lib/lease.mjs'
import { holdWakeChildren } from '../lib/host/wake-children.mjs'
import { clearAwayShift, readAwayShift, writeAwayShift } from '../lib/live-session.mjs'
import { WAKE_TASK_MARKER } from '../lib/wake-prompt.mjs'
import { thinkingCardArgs } from '../lib/thinking-card.mjs'
import { recoveryRoutes, routeKey, upstreamFailure } from '../lib/resume-routes.mjs'
import { tideRunMayContainNativeText } from '../lib/host/presence-mailbox.mjs'
import {
  candidateSelections, describeSelection, noteModelFailure, resetCursorOnSuccess,
  readModelCursor, readModelProbe, readWorldConfig, writeModelCursor, writeModelOverlay,
} from '../lib/model-config.mjs'

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const WORLD = process.env.WORLD_EYE_HOME || join(HOME, 'world-eye')

function arg(name, def = '') {
  const i = process.argv.indexOf(`--${name}`)
  if (i < 0) return def
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : 'true'
}
const has = (name) => process.argv.includes(`--${name}`)

const KIND = arg('kind', 'door') === 'wake' ? 'wake' : 'door'
const legacyCwd = resolve(KIND === 'door' ? doorPaths().dir : WORLD)
const CWD = resolve(arg('cwd', legacyCwd))
const SINCE = Number(arg('since', 0)) || Date.now()
const RUN_AT = Number(arg('run-at', SINCE))
const real = path => { try { return realpathSync(path) } catch { return path } }
const privateTideTarget = () => Boolean(process.env.WORLD_EYE_TIDE_ATTEMPT) ||
  real(CWD) !== real(legacyCwd) ||
  tideRunMayContainNativeText(WORLD, { kind: KIND === 'wake' ? 'away' : 'present', at: RUN_AT })
const DRY = has('dry')
const PROBE = has('probe')
const MAX = Number(arg('max', 6)) || 6
const RESUME_LOG = join(WORLD, 'logs', 'resume.log')
const STATE = join(WORLD, 'state', 'resume-session.json')
const LOCK = join(CWD, 'session.lock')
const manageDoor = KIND === 'door' && !DRY && !PROBE && real(CWD) === real(legacyCwd)
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }
const cancelled = () => KIND === 'door'
  ? Number(readJson(join(CWD, 'stop.json'))?.at || 0) >= SINCE
  : Boolean(wakeId && readJson(join(WORLD, 'state', 'wake-stop.json'))?.wakeId === wakeId)
let ownsDoor = false
let ownsAway = false
let outputLog = ''
let ownGate
let ownChildren
let inheritedGate
let wakeLeaseLost = false
const inheritedOwner = process.env.WORLD_EYE_WAKE_LEASE_OWNER
const confirmWakeLease = () => {
  if (KIND !== 'wake' || DRY) return true
  if (wakeLeaseLost) return false
  if (ownChildren) return ownChildren.confirm()
  let result
  try { if (inheritedGate) result = renew(inheritedGate) } catch { /* lack of proof is a loss */ }
  if (result?.reachable === true && result.ok === true) return true
  wakeLeaseLost = true
  return false
}

// A desktop host loaded before the update passes only the launch time. Keep its
// wake identity until the host itself naturally loads the new plugin.
const legacyWake = KIND === 'wake' && !arg('wake-reason')
const wakeEntry = legacyWake && readJson(join(WORLD, 'state.json'))?.wakes
const wakeMatches = Array.isArray(wakeEntry) ? wakeEntry.filter((entry) => {
  const created = Date.parse(entry?.ts || '')
  return created <= SINCE + 500 && created >= SINCE - 60_000
}) : []
const wakeReason = arg('wake-reason') || (wakeMatches.length === 1 ? wakeMatches[0].reason : '')
const wakeId = arg('wake-id') || (wakeMatches.length === 1 ? wakeMatches[0].ts : '')
const otherAway = (active) => active && active.pid !== process.pid && (active.recovering || active.startedAt !== SINCE)

function startRecoveryCard(cfg) {
  const dir = join(WORLD, 'logs')
  const file = KIND === 'door' ? join(dir, `resume-present-${SINCE}.log`) : join(dir, 'wake.log')
  const script = join(dirname(fileURLToPath(import.meta.url)), 'door-thinking-card.mjs')
  let from = 0
  try { from = statSync(file).size } catch { /* a new log starts at zero */ }
  if (privateTideTarget()) return
  const argv = thinkingCardArgs({ cfg, script, log: file, pid: process.pid,
    kind: KIND === 'wake' ? 'away' : 'present', from, resume: true, since: SINCE,
    context: join(doorPaths().dir, KIND === 'wake' ? 'context-away.json' : 'context.json'),
  })
  if (!argv) return
  let fd
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(file, '')
    outputLog = file
    fd = openSync(join(dir, `card-resume-${KIND}-${SINCE}.log`), 'a')
    const card = spawn(process.execPath, [...argv, '--run-at', String(RUN_AT)], {
      detached: true, stdio: ['ignore', fd, fd],
      env: { ...process.env, WORLD_EYE_HOME: WORLD, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    })
    card.on('error', (e) => say(`续跑思考卡片起不来：${e?.code || 'spawn-error'}`))
    card.unref()
    if (KIND === 'wake' && card.pid) writeFileSync(join(WORLD, 'state', 'away-card.json'), JSON.stringify({ pid: process.pid, at: Date.now(), from }))
  } catch (e) {
    say(`续跑思考卡片起不来：${e?.code || 'error'}`)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function reserveDoor() {
  if (!manageDoor) return true
  const row = { pid: process.pid, at: Date.now(), startedAt: SINCE, channel: 'feishu', resume: true }
  const store = () => writeFileSync(LOCK, JSON.stringify(row), { flag: 'wx' })
  let existing = readJson(LOCK)
  if (Number(existing?.pid) !== process.pid) {
    // 新值守会原子交下锁；这里只兼容还在内存里的旧值守。
    try { store() } catch (e) {
      if (e?.code !== 'EEXIST') throw e
      existing = readJson(LOCK)
      if (!existing?.pid || pidAlive(existing.pid)) return false
      if (Number(readJson(LOCK)?.pid) !== Number(existing.pid)) return false
      rmSync(LOCK)
      try { store() } catch (err) { if (err?.code === 'EEXIST') return false; throw err }
    }
  }
  ownsDoor = true
  markDoorStart({ pid: process.pid, at: SINCE })
  return true
}

function releaseDoor() {
  if (!ownsDoor || Number(readJson(LOCK)?.pid) !== process.pid) return
  markDoorEnd({ pid: process.pid, reason: 'resume-end' })
  rmSync(LOCK, { force: true })
}

const say = (m) => {
  const line = `[${new Date().toISOString()}] [${KIND}] ${m}`
  if (!DRY && !PROBE) try { appendFileSync(RESUME_LOG, line + '\n') } catch { /* ignore */ }
  try { console.log(line) } catch { /* ignore */ }
}

function readState() {
  try { return JSON.parse(readFileSync(STATE, 'utf8')) || {} } catch { return {} }
}
/** ⭐ 2026-11-29 02:1x 修：账本被「收得晚的老链」盖回去。
 *  实况：01:31 那条续跑（at=1795884673313）在 02:16:36 才落 ok，把 02:10 这条
 *  （at=1795889361358）整条盖掉；死神开关读到 at 比 since 还旧 → 判「压根没起来」
 *  → 又拉一个兜底门房，两个门房同时跑。
 *  定规：同一个 kind 的账只许往新写，at 比已记的旧就跳过。 */
function writeState(patch) {
  if (DRY || PROBE || privateTideTarget()) return
  try {
    const cur = readState()
    for (const [k, v] of Object.entries(patch)) {
      const prev = cur[k]
      if (prev && typeof prev.at === 'number' && typeof v?.at === 'number' && v.at < prev.at) {
        say(`账本不倒退：${k} 这次 at=${v.at} 比已记的 ${prev.at} 旧，跳过写入`)
        delete patch[k]
      }
    }
    if (!Object.keys(patch).length) return
    mkdirSync(join(WORLD, 'state'), { recursive: true })
    const tmp = `${STATE}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ ...cur, ...patch }, null, 2), 'utf8')
    renameSync(tmp, STATE)
  } catch { /* ignore */ }
}

/** ~/.dsh/sessions/--Users-example-.dsh-world-eye--/session-<uuid>/ */
function sessionsRoot(cwd) {
  let real = cwd
  try { real = realpathSync(cwd) } catch { /* 保底用原样 */ }
  // /a/b → --a-b--（开头的斜杠不要，否则会多一条横线）
  return join(process.env.DSH_SESSIONS_DIR || join(HOME, 'sessions'), `--${real.replace(/^\//, '').replace(/\//g, '-')}--`)
}

/** 新班用启动标记绑定自身，避免同 cwd 的 QQ 或旧班写得更晚时串会话。 */
function findDeadSession(cwd, sinceMs, marker) {
  const dir = sessionsRoot(cwd)
  if (!existsSync(dir)) return ''
  let best = ''
  let bestAt = 0
  const legacy = []
  const matchStart = has('match-start') || (legacyWake && has('since'))
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('session-')) continue
    const p = join(dir, name)
    let at = 0
    // 目录 mtime 只在「加/删文件」时变，会话是往同一个 jsonl 里追加的 —— 得看里面最新的文件
    try {
      at = statSync(p).mtimeMs || 0
      for (const f of readdirSync(p)) {
        try { at = Math.max(at, statSync(join(p, f)).mtimeMs || 0) } catch { /* ignore */ }
      }
    } catch { continue }
    if (at + 120_000 < sinceMs) continue       // 比这一班还早的不要
    if (marker || matchStart) {
      const raw = readSession(cwd, name)
      if (!raw) continue
      const first = raw.split('\n', 1)[0]
      let header
      try { header = JSON.parse(first) } catch { continue }
      const created = typeof header.createdAt === 'number' ? header.createdAt : Date.parse(header.createdAt || '')
      if (header.isSeeded || Number(header.delegationDepth) > 0 || !(created >= sinceMs - 500 && created <= sinceMs + 60_000)) continue
      if (marker) {
        // 精确匹配第一轮的起班消息；续跑或网页引用中出现的标记不算。
        const start = raw.indexOf('"type":"turn/start"')
        const end = start < 0 ? -1 : raw.indexOf('"type":"turn/end"', start)
        if (start >= 0 && raw.slice(start, end < 0 ? undefined : end).split('\n')
          .some((line) => line.includes(marker) && /"type"\s*:\s*"user\/message"/.test(line))) return name
      } else {
        legacy.push(name)
      }
      continue
    }
    if (at > bestAt) { bestAt = at; best = name }
  }
  if (matchStart) return legacy.length === 1 ? legacy[0] : ''
  return best
}

/** 在岸实录：最后一条只有 reasoning，末尾是 DSML 的 parameter / invoke / calls 闭合标签。
 *  DSH 没执行这次工具调用，仍然写 completed。只查当前回合最后一条消息，避免把正文、
 *  较早的思考或已经执行的调用当成丢失。 */
const DSML_CALL_END = /<\/[｜|]DSML[｜|]\s*parameter>\s*<\/[｜|]DSML[｜|]\s*invoke>\s*<\/[｜|]DSML[｜|]\s*calls>\s*$/iu

function lostToolCall(lines, endIndex, turn) {
  for (let i = endIndex - 1; i >= 0; i -= 1) {
    if (!/"(?:assistant\/message|tool\/call|turn\/(?:start|end))"/.test(lines[i])) continue
    let j
    try { j = JSON.parse(lines[i]) } catch { continue }
    if (j?.type === 'turn/start' || j?.type === 'turn/end') return null
    if (j?.data?.turn !== turn) continue
    if (j.type === 'tool/call') return null
    if (j.type !== 'assistant/message') continue
    const { content, source } = j.data.message ?? {}
    if (!Array.isArray(content) || !content.length || !content.every((b) => b?.type === 'reasoning')) return null
    if (!DSML_CALL_END.test(content.map((b) => String(b.text || '')).join('\n'))) return null
    return { kind: 'lost-call', provider: source?.provider, model: source?.model }
  }
  return null
}

/** 这个会话最后一次 turn 是怎么结束的：'error' | 'lost-call' | 'clean' | 'unknown'
 *  ⭐ 这里是「不管什么报错」的关键：不猜日志里的字，直接读内核自己写下的结局。 */
function readSession(cwd, sessionId) {
  const dir = join(sessionsRoot(cwd), sessionId)
  let files
  try {
    if (realpathSync(dir) !== join(realpathSync(sessionsRoot(cwd)), sessionId)) return ''
    files = readdirSync(dir).filter((f) => /^session\..*\.(?:jsonl|zstd)$/.test(f))
      .map((name) => { const path = join(dir, name); return { path, at: statSync(path).mtimeMs } })
      .sort((a, b) => b.at - a.at || Number(b.path.endsWith('.jsonl')) - Number(a.path.endsWith('.jsonl')))
  } catch { return '' }
  for (const { path } of files) try {
    if (realpathSync(path) !== join(realpathSync(dir), path.split(/[\\/]/).at(-1))) continue
    if (!path.endsWith('.zstd')) return readFileSync(path, 'utf8')
    return execFileSync(process.env.ZSTD_BIN || '/opt/homebrew/bin/zstd', ['-dc', path], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 })
  } catch { /* 文件可能正被归档，尝试另一个版本 */ }
  return ''
}

function lastTurnOutcome(sessionId) {
  const text = readSession(CWD, sessionId)
  const lines = text.split('\n')
  const unknown = { kind: 'unknown', end: '' }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!/"turn\/(?:start|end)"/.test(lines[i])) continue
    try {
      const j = JSON.parse(lines[i])
      if (j?.type === 'turn/start') return unknown
      if (j?.type !== 'turn/end') continue
      const kind = j?.data?.reason?.kind || ''
      const end = `${j.seq ?? i}:${j.time ?? ''}:${j.data?.turn ?? ''}`
      if (kind === 'error') {
        let route = {}
        for (let n = i - 1; n >= 0; n -= 1) {
          if (!/"(?:request\/context|turn\/start)"/.test(lines[n])) continue
          let prev
          try { prev = JSON.parse(lines[n]) } catch { continue }
          if (prev?.type === 'turn/start') break
          if (prev?.type === 'request/context' && routeKey(prev.data)) { route = prev.data; break }
        }
        const error = j.data.reason.error
        const failure = upstreamFailure(error)
        const code = [error?.status, error?.code, String(error?.message || '')]
          .map(String).join(' ').match(/\b(?:429|50[0-9]|RATE_LIMIT|TIMEOUT|TRANSPORT|MALFORMED_RESPONSE)\b/i)?.[0]
        say(`这一轮的结局是 error（${code || failure}）`)
        return { kind: 'error', failure, provider: route.provider, model: route.model, end }
      }
      /* completed 也不一定是真收工：工具调用丢在思考通道里，内核就以为说完了 */
      const lost = kind === 'completed' && lostToolCall(lines, i, j.data.turn)
      if (lost) {
        say('这一轮 turn/end 是 completed，但最后一条只有思考、工具调用丢在思考里（假收工）')
        return { ...lost, end }
      }
      return { kind: kind === 'completed' ? 'clean' : 'unknown', end }
    } catch { /* 继续往上找 */ }
  }
  return unknown
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))

function buildArgs(sessionId, sel, outcome = '') {
  const dsh = kernelLaunch()
  const args = [...dsh.args, '--profile', dsh.profile || 'world-eye']
  const overlay = join(WORLD, 'headless-overlay.yml')
  if (existsSync(overlay)) args.push('--patch', overlay)
  if (sel) args.push('--patch', writeModelOverlay(WORLD, KIND, sel))
  args.push('--session-id', sessionId)
  args.push(outcome === 'lost-call' ? [
    '（这不是新任务，是接着上一轮没做完的继续。）',
    '上一轮你**把工具调用写进了思考里**：内核只收到一段思考，没有任何工具调用，',
    '于是当成「这一轮说完了」直接收工 —— 不是你收工，也不是用户取消。',
    '会话原样接过来了，上下文都在。现在直接调用工具，把刚才那一步做完；不要在思考里模拟调用。',
    '**长内容不许塞进一个工具调用**：单个参数超过约 1500 字就分几段写（先 write 开头，再多次追加），',
    '交接单、日记这类长文件一律分 3～5 段写完。',
    '如果上一轮其实已经做完了，就说清楚做完了什么、把该留的交接/待办写掉，然后正常收工。',
  ].join('\n') : [
    '（这不是新任务，是接着上一轮没做完的继续。）',
    '上一轮被上游 API 掐断在半路（不是你收工，也不是用户取消）。',
    '现在换了另一个 API 通道，会话原样接过来了。',
    '',
    '接着最后那一步继续做，别从头重来、别重新调研已经查过的东西；',
    '用真正的工具调用继续；如果某一步可能已经写入，先确认结果再重试。',
    '如果上一轮其实已经做完了，就说清楚做完了什么、把该留的交接/待办写掉，然后正常收工。',
  ].join('\n'))
  if (KIND === 'wake' && wakeReason) args[args.length - 1] += `\n\n${WAKE_TASK_MARKER}`
  if (KIND === 'door') args[args.length - 1] += '\n\n开工前检查门房 live 队列，接住 API 切换时排队的插话。'
  return { args, dsh, sel }
}

async function runOnce(sessionId, sel, index, attempt, outcome = '') {
  if (privateTideTarget() || !confirmWakeLease()) return null
  const { args, dsh } = buildArgs(sessionId, sel, outcome)
  if (DRY) {
    say(`[dry] 会用 ${describeSelection(sel)} 续跑会话 ${sessionId}`)
    return 0
  }
  say(`续跑会话 ${sessionId} → ${describeSelection(sel)}`)
  return await new Promise((ok) => {
    let child
    let fd = 'ignore'
    if (outputLog) try { fd = openSync(outputLog, 'a') } catch { /* card output must not prevent recovery */ }
    try {
      if (privateTideTarget()) return ok(null)
      child = spawn(dsh.command, args, {
        cwd: CWD,
        shell: dsh.shell || false,
        detached: Boolean(ownChildren) && process.platform !== 'win32',
        stdio: ['ignore', fd, fd],
        env: {
          ...process.env,
          ...(dsh.env || {}),
          DSH_PERMISSION_MODE: 'danger-full-access',
          WORLD_EYE_RESUME: '1',
          WORLD_EYE_HOME: WORLD,
          ...(KIND === 'door' ? {
            DSH_WORLD_EYE_WAKE: 'door',
            WORLD_EYE_DOOR_CHANNEL: 'feishu',
            DSH_WORLD_EYE_SESSION_ID: String(SINCE),
            WORLD_EYE_SHIFT_ID: String(SINCE),
          } : wakeReason ? {
            DSH_WORLD_EYE_WAKE: wakeReason,
            DSH_WORLD_EYE_WAKE_ID: wakeId,
            WORLD_EYE_WAKE_STARTED_AT: String(SINCE),
            DSH_WORLD_EYE_SESSION_ID: wakeId,
          } : {}),
        },
      })
    } catch (e) {
      say(`起不来：${e?.message || e}`)
      return ok(-1)
    } finally {
      if (typeof fd === 'number') closeSync(fd)
    }
    /* ⭐ 2026-11-25 03:3x 的教训：账本只写了 status=running、没写 pid，
     *   死神开关（resume-guard）一查 pidAlive(undefined)=false，就判「续跑没成」，
     *   在续跑明明活着的时候又拉了一个兜底会话。pid 必须落账。 */
    ownChildren?.own(child)
    writeState({
      [KIND]: {
        at: SINCE, updatedAt: Date.now(), sessionId, attempt: attempt || 1,
        index, status: 'running', pid: child.pid, runnerPid: process.pid, total: MAX,
      },
    })
    child.on('error', (e) => { say(`子进程错：${e?.message || e}`); ok(-1) })
    child.on('close', (code, sig) => {
      ownChildren?.own(null)
      if (code !== 0) say(`续跑这一段又断了：code=${code} sig=${sig || '-'}`)
      ok(code ?? -1)
    })
  })
}

async function main() {
  if (privateTideTarget()) return
  // 新值守已登记本进程；正常收工和未找到原会话也要归还这把锁。
  if (manageDoor && Number(readJson(LOCK)?.pid) === process.pid) ownsDoor = true
  if (!DRY && !PROBE && cancelled()) return
  if (KIND === 'wake' && !DRY && !PROBE) {
    const active = readAwayShift(WORLD)
    if (otherAway(active)) {
      say('其他出海仍在运行，跳过重复续跑')
      return
    }
  }
  const forced = arg('session', '')
  const sessionId = /^session-[\w-]+$/.test(forced) && readSession(CWD, forced) ? forced : forced ? '' : findDeadSession(CWD, SINCE, arg('marker'))
  if (PROBE) {
    console.log(JSON.stringify({ sessionId, outcome: sessionId ? lastTurnOutcome(sessionId).kind : 'no-session' }, null, 2))
    return
  }
  if (!sessionId) {
    say(`没找到可续的会话（${sessionsRoot(CWD)}）`)
    writeState({ [KIND]: { at: SINCE, updatedAt: Date.now(), status: 'no-session' } })
    if (!DRY) process.exitCode = 1
    return
  }
  /* ⭐ 主人 2026-11-25：「无论是什么报错导致的会话中断」都要接上。
   *   所以判据不看日志里的字，只看内核自己写下的最后一条 turn/end：
   *   reason.kind==='error' 就是被打断（503/429/超时/断连/上下文超限/其它一切），
   *   'clean' 才是真收工 —— 那种情况直接走，不打扰。 */
  let last = lastTurnOutcome(sessionId)
  if (last.kind === 'clean' && !has('force')) {
    say('这一轮是正常收工的（turn/end 没有 error），不用续')
    if (!DRY && /^\d+$/.test(arg('origin-index'))) resetCursorOnSuccess(WORLD, KIND, Number(arg('origin-index')))
    writeState({ [KIND]: { at: SINCE, updatedAt: Date.now(), sessionId, status: 'clean' } })
    return
  }
  if (!reserveDoor()) {
    say('在岸已有会话在运行，保留原会话，不重复起班')
    return
  }
  if (KIND === 'wake' && !DRY) {
    const active = readAwayShift(WORLD)
    if (otherAway(active)) {
      say('出海已有会话在运行，保留原会话，不重复起轮')
      return
    }
    if (inheritedOwner) {
      if (active?.pid !== process.ppid || active.startedAt !== SINCE ||
          (active.wakeId && active.wakeId !== wakeId)) {
        say('出海续跑未收到本机启动者的班次，拒绝启动')
        process.exitCode = 1
        return
      }
      inheritedGate = { home: WORLD, owner: inheritedOwner }
    } else {
      // A callback from a desktop still running the old code has no
      // supervisor renewal. It must acquire its own fresh lease before resume.
      if (active?.pid && active.pid !== process.pid) return
      ownGate = acquireForWake('recovery', { home: WORLD })
      if (!ownGate.ok) {
        say(`出海续跑没有取得租约：${ownGate.reason}`)
        process.exitCode = 1
        return
      }
      ownChildren = holdWakeChildren(ownGate, () => { wakeLeaseLost = true })
    }
    if (!writeAwayShift(WORLD, { pid: process.pid, startedAt: SINCE, ...(wakeId ? { wakeId } : {}), recovering: true })) return
    ownsAway = !inheritedGate
    if (!confirmWakeLease()) {
      say('出海续跑无法确认租约，保留原会话')
      process.exitCode = 1
      return
    }
  }
  say(`判定：${last.kind === 'error' ? '被报错打断' : last.kind === 'lost-call' ? '工具调用丢在思考里（假收工）' : '结局未知（按打断处理）'} → 续跑`)

  const cfg = readWorldConfig(WORLD)
  const list = candidateSelections(cfg, KIND)
  if (privateTideTarget()) return
  if (!DRY) startRecoveryCard(cfg)
  if (list.length < 2) say('没有配置其他候选，临时故障会在原渠道退避重试')

  // 死神开关：跟续跑同时起来，续跑要是没接上，它拉一个会话去查（主人在 03:3x 点名要的兜底）
  // 平时不跑：只有撞错走到这里才有它；测试用 --no-guard 关掉。
  if (!DRY && !has('no-guard')) try {
    const gp = spawn(process.execPath, [
      join(dirname(fileURLToPath(import.meta.url)), 'resume-guard.mjs'),
      '--kind', KIND, '--since', String(SINCE), '--run-at', String(RUN_AT), '--same-session-only',
    ], { detached: true, stdio: 'ignore', env: { ...process.env, WORLD_EYE_HOME: WORLD } })
    gp.unref()
    say(`兜底看门狗已起 pid=${gp.pid || '无'}`)
  } catch (e) { say(`兜底看门狗没起来：${e?.message || e}`) }

  const findRoute = (key) => key ? list.findIndex((s) => routeKey(s) === key) : -1
  const origin = findRoute(routeKey(last) || arg('origin-route'))
  let previous = origin >= 0 ? origin : /^\d+$/.test(arg('origin-index'))
    ? Math.min(Number(arg('origin-index')), Math.max(0, list.length - 1))
    : Math.min(readModelCursor(WORLD, KIND), Math.max(0, list.length - 1))
  const initialKnown = origin >= 0 || !routeKey(last) || !list.length
  const routes = recoveryRoutes(list, { primaryProbeAt: previous === 0 ? 0 : readModelProbe(WORLD, KIND).at })
  let notedPrimaryFailure = false
  const failed = (index, outcome) => {
    routes.failed(index, outcome, Date.now())
    if (!DRY && list.length > 1 && index === 0 && !notedPrimaryFailure) {
      notedPrimaryFailure = true
      noteModelFailure(WORLD, KIND, outcome.kind === 'lost-call' ? 'lost-call' : outcome.failure)
    }
  }
  if (initialKnown) failed(previous, last)
  let attempt = 0
  let pendingReason = last.kind
  writeState({ [KIND]: { at: SINCE, updatedAt: Date.now(), sessionId, attempt, status: 'running', runnerPid: process.pid, total: MAX } })
  while (attempt < MAX) {
    if (privateTideTarget()) return
    if (!DRY && cancelled()) {
      writeState({ [KIND]: { at: SINCE, updatedAt: Date.now(), sessionId, status: 'cancelled' } })
      return
    }
    const { index: next, wait } = routes.next(previous, Date.now())
    if (next === undefined) {
      if (!wait) { say('所有候选都遇到余额或凭证错误，本次不重复请求'); break }
      say(`${DRY ? '[dry] ' : ''}没有立即可用的候选，等 ${Math.ceil(wait / 1000)}s 再试原会话`)
      if (DRY) return
      const until = Date.now() + wait
      while (!cancelled() && Date.now() < until) {
        if (privateTideTarget()) return
        await sleep(Math.min(1000, Math.max(1, until - Date.now())))
      }
      continue
    }
    if (!DRY) try { writeModelCursor(WORLD, KIND, next) } catch { /* ignore */ }
    attempt += 1
    writeState({
      [KIND]: {
        at: SINCE, updatedAt: Date.now(), sessionId, attempt,
        index: next, status: 'running', runnerPid: process.pid, total: MAX,
      },
    })
    const code = await runOnce(sessionId, list[next], next, attempt, pendingReason)
    if (privateTideTarget()) return
    if (code === null || wakeLeaseLost) {
      writeState({ [KIND]: { at: SINCE, updatedAt: Date.now(), sessionId, status: 'interrupted', reason: 'lease-lost' } })
      process.exitCode = 1
      return
    }
    const resumed = DRY ? { kind: 'clean', end: 'dry' } : lastTurnOutcome(sessionId)
    if (code === 0) {
      // 只有同一个会话出现新的正常收尾才算接回，进程 0 退出不能当成功。
      if (resumed.kind === 'clean' && resumed.end !== last.end) {
        say('续跑成功')
        if (!DRY) resetCursorOnSuccess(WORLD, KIND, next)
        writeState({ [KIND]: { at: SINCE, updatedAt: Date.now(), sessionId, attempt, index: next, status: 'ok' } })
        return
      }
      say('续跑进程退出 0，但会话仍未完成')
    }
    const outcome = resumed.end && resumed.end !== last.end ? resumed : { kind: 'unknown' }
    failed(next, outcome)
    if (outcome.kind === 'lost-call') pendingReason = 'lost-call'
    last = resumed
    previous = next
  }
  if (privateTideTarget()) return
  writeState({ [KIND]: { at: SINCE, updatedAt: Date.now(), sessionId, status: 'fail', tried: attempt } })
  say(`尝试 ${attempt} 次仍未接上，原会话保留为待恢复，不另开会话`)
  process.exitCode = 1
}

main().catch((e) => {
  say(`续跑脚本自己出错：${e?.stack || e}`)
  process.exitCode = 1
}).finally(() => {
  ownChildren?.close()
  if (ownGate?.ok) try { release(ownGate.args) } catch { /* expiry handles disconnect */ }
  if (ownsAway) clearAwayShift(WORLD, SINCE)
  releaseDoor()
})
