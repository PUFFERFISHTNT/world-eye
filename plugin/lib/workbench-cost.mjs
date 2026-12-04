/**
 * lib/workbench-cost.mjs —— 工人消耗记账（2026-11-03 01:4x 主人：
 * 「每个工人要记账消耗记得。每次运行都要」「如果工人消耗过多也算异常情况」）
 *
 * 数据源：`~/.dsh/dsh-usage/.world-eye-sessions.json`
 *   = usage-merge 扫 dsh 会话后落的缓存，按 `--<cwd转义>--/session-<uuid>` 分开记
 *     days → provider → model → { inputTokens, outputTokens, cacheReadTokens, calls, cost }。
 * 工人 cwd = <WORLD_EYE_HOME>/workbench/workers/<id>，所以能按工人拆。
 *
 * 不重算 token、不调模型：只读缓存、按时段把「这一次运行」对到工单上。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const USAGE_CACHE = () => join(homedir(), '.dsh', 'dsh-usage', '.world-eye-sessions.json')

const escDir = (p) => String(p || '').replace(/^\/+/, '').replace(/\//g, '-')

/** 所有工人会话的用量：[{ worker, sessionId, mtimeMs, cost, calls, input, output, cacheRead, days }] */
export function allWorkerCosts({ root } = {}) {
  let j = null
  try { j = JSON.parse(readFileSync(USAGE_CACHE(), 'utf8')) } catch { return [] }
  const base = join(root, 'workbench', 'workers')
  const prefix = `--${escDir(base)}-`
  const out = []
  for (const [key, v] of Object.entries(j.files || {})) {
    if (!key.startsWith(prefix)) continue
    const rest = key.slice(prefix.length)            // <id>--/session-<uuid>
    const worker = rest.split('--/')[0]
    const sessionId = (rest.split('/session-')[1] || '').trim()
    let cost = 0
    let calls = 0
    let input = 0
    let output = 0
    let cacheRead = 0
    const days = {}
    for (const [day, providers] of Object.entries(v.days || {})) {
      let dCost = 0
      let dCalls = 0
      for (const models of Object.values(providers || {})) {
        for (const u of Object.values(models || {})) {
          dCost += Number(u.cost) || 0
          dCalls += Number(u.calls) || 0
          input += Number(u.inputTokens) || 0
          output += Number(u.outputTokens) || 0
          cacheRead += Number(u.cacheReadTokens) || 0
        }
      }
      days[day] = { cost: dCost, calls: dCalls }
      cost += dCost
      calls += dCalls
    }
    out.push({ worker, sessionId: `session-${sessionId}`, mtimeMs: Number(v.mtimeMs) || 0, cost, calls, input, output, cacheRead, days })
  }
  return out
}

/** 把一次运行（工单）对到最近的工人会话上：时间窗宽松一点，找不到就 null */
export function costForTask(task, list = []) {
  const t0 = Date.parse(task.startedAt || task.createdAt || 0) || 0
  const t1 = Date.parse(task.updatedAt || 0) || Date.now()
  const mine = list.filter((x) => x.worker === task.to && x.mtimeMs >= t0 - 180e3 && x.mtimeMs <= t1 + 20 * 60e3)
  if (!mine.length) return null
  mine.sort((a, b) => Math.abs(a.mtimeMs - t1) - Math.abs(b.mtimeMs - t1))
  return mine[0]
}

/** 当天每个工人的合计：{ worker: { cost, calls, runs } } */
export function workerTotals(day, list = []) {
  const out = {}
  for (const x of list) {
    const d = x.days?.[day]
    if (!d || !d.calls) continue
    const cur = out[x.worker] || (out[x.worker] = { cost: 0, calls: 0, runs: 0 })
    cur.cost += d.cost
    cur.calls += d.calls
    cur.runs += 1
  }
  return out
}

/** 兜底阈值：工单没写 budget 时才用它（工单一般会带老板按任务量配的 { minutes, calls, cny }）。 */
export const COST_ALERT = { cny: 0.6, calls: 90, cacheRead: 12_000_000 }

/** run 越过这一单的额度线没有。给了 task.budget 就按它算，没给退回兜底阈值。
 *  注意：越线只是「该提醒老板」，不 kill、不判 failed（2026-11-03 02:0x 主人：
 *  「工人如果要用超了，可以向你申请。不要定死上限导致任务失败」）。 */
export function overBudget(run, budget = null) {
  if (!run) return null
  const lim = {
    cny: Number(budget?.cny ?? COST_ALERT.cny),
    calls: Number(budget?.calls ?? COST_ALERT.calls),
    cacheRead: Number(budget?.cacheRead ?? COST_ALERT.cacheRead),
  }
  if (run.cost > lim.cny) return `¥${run.cost.toFixed(2)} > ¥${lim.cny}`
  if (run.calls > lim.calls) return `${run.calls} 次调用 > ${lim.calls}`
  if (run.cacheRead > lim.cacheRead) return `缓存读 ${(run.cacheRead / 1e6).toFixed(1)}M > ${(lim.cacheRead / 1e6).toFixed(0)}M`
  return null
}
