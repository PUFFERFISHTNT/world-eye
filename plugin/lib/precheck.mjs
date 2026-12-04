/**
 * lib/precheck.mjs —— 「大动作前置查证」闸（轻量版）
 * ============================================================================
 * 来历（HANDOFF-插件内化-1117 施工单 D）：github.com/wonderandyou/dsh-research 的做法 ——
 * 动手之前先查一遍（社区/记忆），没查过就改文件/跑命令会被拦一次。
 *
 * 我们只抄一半，而且抄得更轻（主人 2026-11-03「效率要升不要降」）：
 *   · 只在三类动作前触发：**改 >200 行的文件 / 跑 >5 分钟的命令 / 发公开内容**；
 *   · **一次任务最多查一次**（同一个会话 sid 记一笔就过）；
 *   · 查不到也放行，但记一条日志 —— 闸的目的是「不要凭印象出手」，不是把人堵死；
 *   · 绝不做成「每次工具调用都拦」：那是纯变慢，谁都会烦。
 *
 * 状态落在 state/precheck.json（按 sessionId 记，只留最近 40 条，别把它写成账本）。
 * ============================================================================
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOME = (h) => h || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const stateFile = (h) => join(HOME(h), 'state', 'precheck.json')
const logFile = (h) => join(HOME(h), 'logs', 'precheck.log')

/** 三条线（写成常量，改口径只改这里） */
export const LIMITS = {
  editLines: 200,     // 改超过这么多行的文件
  commandMinutes: 5,  // 跑预计超过这么多分钟的命令
  publishChars: 60,   // 公开发出去、超过这么多字（评论/动态/简介）
  maxKeep: 40,        // 状态文件只留最近 40 个会话
}

/** 这次动作算哪一类大动作（不是大动作 → null） */
export function classify({ action = '', lines = 0, chars = 0, minutes = 0, kind = '' } = {}) {
  const a = String(action || '').toLowerCase()
  const k = String(kind || '').toLowerCase()
  if (k === 'publish' || a === 'publish' || a === 'upload' || a === 'reply' || a === 'comment' || a === 'dynamic') {
    return Number(chars) > LIMITS.publishChars ? 'publish' : null
  }
  if (k === 'edit' || /^(edit|write|patch|refactor)/.test(a) || a.includes('file')) {
    return Number(lines) >= LIMITS.editLines ? 'edit' : null
  }
  if (k === 'command' || /^(run|exec|command|bash|shell|ssh)/.test(a)) {
    return Number(minutes) >= LIMITS.commandMinutes ? 'command' : null
  }
  return null
}

/** 会话 id：门房/醒来每班一个（值守注入了 DSH_WORLD_EYE_SESSION_ID）；没有就按进程算 */
export function currentSession(env = process.env) {
  return String(env.DSH_WORLD_EYE_SESSION_ID || env.WORLD_EYE_SESSION_ID || `pid-${process.pid}`)
}

function readState(home) {
  try { return JSON.parse(readFileSync(stateFile(home), 'utf8')) || {} } catch { return {} }
}

function writeState(state, home) {
  try {
    mkdirSync(join(HOME(home), 'state'), { recursive: true })
    const entries = Object.entries(state.sessions || {})
    entries.sort((a, b) => Date.parse(b[1]?.at || 0) - Date.parse(a[1]?.at || 0))
    const trimmed = Object.fromEntries(entries.slice(0, LIMITS.maxKeep))
    const tmp = `${stateFile(home)}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ ...state, sessions: trimmed }, null, 2), 'utf8')
    renameSync(tmp, stateFile(home))
  } catch { /* 状态写不进去不该挡住正事 */ }
}

/** 这个会话查过了吗 */
export function checked(sessionId, home) {
  const s = readState(home).sessions?.[String(sessionId || '')]
  return s && s.at ? s : null
}

/**
 * 该不该拦？
 * @returns {{gate:boolean, kind?:string, why?:string, reason?:string, how?:string}}
 */
export function shouldGate({ action = '', lines = 0, chars = 0, minutes = 0, kind = '', sessionId = '', home = '' } = {}) {
  const sid = String(sessionId || currentSession())
  const k = classify({ action, lines, chars, minutes, kind })
  if (!k) return { gate: false, reason: 'not-big-enough' }
  const prior = checked(sid, home)
  if (prior) return { gate: false, reason: 'already-checked', kind: k, checkedAt: prior.at, topic: prior.topic || '' }
  const label = k === 'edit' ? `改 >${LIMITS.editLines} 行的文件`
    : k === 'command' ? `跑 >${LIMITS.commandMinutes} 分钟的命令`
      : `发公开内容（>${LIMITS.publishChars} 字）`
  return {
    gate: true, kind: k,
    why: `${label} —— 大动作，先查一次再动手（本班只查一次）`,
    how: 'eye_precheck action=check topic="这次要做什么" kind=' + k + '（查完自动记账，下一次就放行）',
  }
}

/** 记一笔「这一班查过了」 */
export function markChecked(sessionId, { topic = '', kind = '', hits = 0, home = '' } = {}) {
  const sid = String(sessionId || currentSession())
  const state = readState(home)
  state.sessions = { ...(state.sessions || {}) }
  state.sessions[sid] = { at: new Date().toISOString(), topic: String(topic).slice(0, 160), kind: String(kind || ''), hits: Number(hits) || 0 }
  writeState(state, home)
  return state.sessions[sid]
}

/** 查证日志：一条一行，只给以后翻账用（不参与判断） */
export function logCheck({ topic = '', kind = '', sessionId = '', hits = 0, notes = '' } = {}, home) {
  try {
    mkdirSync(join(HOME(home), 'logs'), { recursive: true })
    const line = JSON.stringify({ at: new Date().toISOString(), session: String(sessionId || currentSession()), kind, topic: String(topic).slice(0, 160), hits, notes: String(notes).slice(0, 240) })
    appendFileSync(logFile(home), `${line}\n`, 'utf8')
    return true
  } catch { return false }
}

/** 最近的查证记录（自检/控制台用） */
export function recent(n = 10, home) {
  try {
    const rows = readFileSync(logFile(home), 'utf8').trim().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    return rows.slice(-Math.max(1, n))
  } catch { return [] }
}

export default { LIMITS, classify, shouldGate, markChecked, checked, currentSession, logCheck, recent }
