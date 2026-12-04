import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

/** FastAI 中转的 key：不放代码里，从 state/fastai-key.txt 读（600 权限）；环境变量优先。 */
export const FASTAI_KEY = process.env.FASTAI_TOKEN || (() => {
  try { return readFileSync(join(homedir(), '.dsh', 'world-eye', 'state', 'fastai-key.txt'), 'utf8').trim() } catch { return '' }
})()

// Preserve Terra as the preferred model, but only at genuine decision points.
export const DECIDE_MODELS = [
  {
    model: 'gpt-6.1-terra', via: 'fastai',
    url: process.env.FASTAI_BASE || 'https://www.fastaitoken.com/v1/chat/completions',
    key: FASTAI_KEY, maxTokens: 512,
    label: 'gpt-6.1-terra（FastAI · 收费，单独记账）',
  },
  { model: 'glm-4.5-flash', via: 'relay', url: process.env.CABIN_RELAY_URL || 'http://127.0.0.1:8899/v1/chat/completions',
    key: '', maxTokens: 10000, label: 'glm-4.5-flash（本机免费反代）' },
]

export const DECIDE_PARAMS = { temperature: 0.8, reasoning: false }
export const DECISION_MIN_MS = 8 * 60_000
export const PAID_BACKOFF_MS = 20 * 60_000
export const STEP_TRIGGER = {
  decide: '距上次模型决策至少 8 分钟，并且没有待走的计划、照料或玩家互动；收费入口失败后退避 20 分钟',
  step: '间隙由游戏和本地规则接续；原生任务按游戏回执结步',
}

export const isCareStep = step => /^(hungry|thirsty|night-routine|local:rest|local:earn)/.test(String(step?.via || ''))

const mealWindowStart = hour => [[7, 9], [11, 13], [17, 19]].find(([start, end]) => hour >= start && hour < end)?.[0]
// This is the optional meal at a usual mealtime. Hunger always takes priority.
export function scheduledMealDue(satiety, lastMealAt, now = new Date()) {
  const startHour = mealWindowStart(now.getHours())
  if (startHour === undefined || !Number.isFinite(satiety) || satiety >= 75) return false
  const start = new Date(now)
  start.setHours(startHour, 0, 0, 0)
  const at = Number(lastMealAt)
  return !(at <= now.getTime() && at >= Math.min(start.getTime(), now.getTime() - 30 * 60_000))
}

export function modelDecisionDue({ queue, game, lastAt, now = Date.now() }) {
  if (!game?.connected || game.paused || game.player?.mode === 'player') return false
  if (queue.pending?.length || queue.running?.decisionId || isCareStep(queue.running)) return false
  if (['buy', 'eat'].includes(queue.running?.verb)) return false
  if (queue.running && /^(nap|sleep)$/.test(queue.running.use || '')) return false
  if (game.doing && !queue.running?.processId) return false
  if (game.processes?.some(p => p.kind === 'body' && ['queued', 'running'].includes(p.status) &&
      p.id !== queue.running?.processId)) return false
  const last = Date.parse(lastAt || '')
  return !Number.isFinite(last) || now - last >= DECISION_MIN_MS
}

/** 循环默认间隔（分钟）。2026-11-12 00:05 主人：「新的策略不是没有动作了就执行吗」——
 *  所以不是定时拼，而是一分钟看一眼，「手上空了」才补一步。 */
export const LOOP_INTERVAL_MIN = 1

/** 旧行为表那套的进程名（面板显示「还在不在跑」）。 */
export const LEGACY_SCRIPT = 'world-life.mjs'

/* ── 干久了要起身（2026-11-15 11:0x）────────────────────────────────
 * 主人凌晨说「行为就那几个」。真凶之一在意图这一层：我一整天是 working，
 * 游戏就只在 activity=working 的那几行里挑——家里只有 type(4) 和 read_files(2)，
 * 于是她一天到晚对着电脑。人不会连着敲四小时不动。
 * 写 intent 时插一段起身：连续干活 55 分钟 → 换 exercising / caring / watching，
 * 7 分钟，再回去干活。只动 activity，不改 room.json（那是我真实在干什么）。
 * 传 statePath 是为了能在 tests 里拿临时文件跑，别碰真状态。 */
export const BREAK_ACTS = ['exercising', 'caring', 'watching']
export const BREAK_AFTER_MIN = 55
export const BREAK_FOR_MIN = 7

export function breakActivity(base, statePath, now = Date.now(), rand = Math.random) {
  const read = () => {
    try { return JSON.parse(readFileSync(statePath, 'utf8')) || {} } catch { return {} }
  }
  const write = (o) => { try { writeFileSync(statePath, JSON.stringify(o) + '\n') } catch { /* 写不进去不影响主流程 */ } }
  let brk = read()
  if (base !== 'working') {
    if (brk.until || brk.workSince) write({})
    return base
  }
  if (brk.until && now < Number(brk.until)) return String(brk.act || BREAK_ACTS[0])
  if (!brk.workSince) { write({ workSince: now }); return base }
  if (now - Number(brk.workSince) >= BREAK_AFTER_MIN * 60_000) {
    const act = BREAK_ACTS[Math.floor(rand() * BREAK_ACTS.length)]
    write({ workSince: now, act, until: now + BREAK_FOR_MIN * 60_000 })
    return act
  }
  return base
}
