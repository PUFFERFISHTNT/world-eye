/**
 * lib/task-budget.mjs —— 一单给多少资源（2026-11-03 02:0x 主人两句话定的）
 *   「不同工人每次任务的消耗额度和调用上限由你来决定给他每次任务，你根据任务量分配资源」
 *   「要考虑到当前模型的单价情况，峰还是谷时」
 *
 * 口径：
 *   · calls / minutes 由派单人按任务量给；默认只是兜底。
 *   · cny 没手动给时，按「这单的调用数 × 本机实测的单次 token 结构 × 当前峰谷价」估出来，
 *     再留一倍缓冲 —— 峰时自动翻倍、谷时自动减半，不写死一个数。
 *   · 越过这组数只提醒老板（console 的 wdCostCheck），不 kill、不判 failed；
 *     工人差几步就交时用 report --outcome waiting 来申请追加（主人 02:0x）。
 */
import { allWorkerCosts } from './workbench-cost.mjs'
import { isPeak, routeBilled, spendOf } from './price.mjs'

export const DEFAULT_BUDGET = { minutes: 20, calls: 30 }

/** 工人会话的平均单次 token 结构（缓存读是大头，必须算进来） */
function workerTokenMix(root) {
  let calls = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  try {
    for (const x of allWorkerCosts({ root }) || []) {
      calls += Number(x.calls) || 0
      input += Number(x.input) || 0
      output += Number(x.output) || 0
      cacheRead += Number(x.cacheRead) || 0
    }
  } catch { /* 读不到就用兜底 */ }
  if (!calls) return { inputTokens: 900, outputTokens: 500, cacheReadTokens: 60000, sampleCalls: 0 }
  return { inputTokens: input / calls, outputTokens: output / calls, cacheReadTokens: cacheRead / calls, sampleCalls: calls }
}

/** 现在的价：峰/谷 + 这条模型路线要不要钱 */
export function priceRegime({ provider = 'deepseek-official', model = 'deepseek-flash', atMs = Date.now() } = {}) {
  const peak = isPeak(atMs)
  const billed = routeBilled(provider, model)
  return { peak, billed, atMs, label: billed ? (peak ? '峰时' : '谷时') : '免费路线' }
}

/** 估这单多少钱：calls × 单次（按当前峰谷价），再给一倍缓冲 */
export function estimateTaskCny({ calls = 30, provider, model, atMs = Date.now(), root } = {}) {
  const regime = priceRegime({ provider, model, atMs })
  if (!regime.billed) return { cny: 0, perCall: 0, regime, perCallTokens: null }
  const mix = workerTokenMix(root)
  const perCall = spendOf(mix, atMs, model)
  const cny = Math.max(0.05, Math.round(perCall * calls * 2 * 100) / 100)
  return { cny, perCall, regime, perCallTokens: mix }
}

/** 组合成工单上的 budget：手动给了就用手动值，没给就用估计值 */
export function makeTaskBudget({ minutes, calls, cny, provider, model, atMs = Date.now(), root } = {}) {
  const c = Math.max(1, Number(calls) || DEFAULT_BUDGET.calls)
  const m = Math.max(1, Number(minutes) || DEFAULT_BUDGET.minutes)
  const est = estimateTaskCny({ calls: c, provider, model, atMs, root })
  const manual = Number(cny)
  const cnyFinal = Number.isFinite(manual) && manual > 0 ? manual : est.cny
  return {
    minutes: m,
    calls: c,
    cny: cnyFinal,
    price: { peak: est.regime.peak, billed: est.regime.billed, label: est.regime.label, estCny: est.cny, perCall: est.perCall },
  }
}
