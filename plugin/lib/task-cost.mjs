/**
 * lib/task-cost.mjs —— 把工坊任务的消耗归到「哪一侧派的单」上
 * ============================================================================
 * 2026-11-03 02:1x 主人两句话：
 *   「下面的这些消耗你统一加起来算到你的这次会话任务消耗里面，然后计入账本」
 *   「和出海在岸分别的消耗」
 *
 * 做法：工单在派出去时记 `side`（door=在岸 / wake=出海 / host=控制台等其它入口），
 * 结账时按「这一班的起止时间窗」把窗内这一侧的任务消耗（工人会话按 usage 缓存定价）
 * 加起来，和会话自己的 token 钱写进同一行账里（llmCost + workerCost = cost）。
 * 旧单没有 side 字段，按 host 记，不硬塞到哪一侧（账要能对上，不猜）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as wb from './workbench.mjs'
import { allWorkerCosts, costForTask } from './workbench-cost.mjs'

/* 2026-11-03 02:3x 实测抓到的坑：调用方经常传空 root（syncDoorLedger('') 就是），
 * 而 allWorkerCosts 用 join(root,'workbench','workers') 拼前缀 —— 空 root 会拼成相对路径，
 * 一条工人会话都对不上，任务消耗永远记成 0。这里统一归一化成世界之眼的根。 */
const rootOf = (root) => root || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')

/** 时间窗内的任务消耗（可按侧过滤）。返回逐单明细，方便对账。 */
export function taskRows({ root, fromMs = 0, toMs = Date.now(), side = '' } = {}) {
  const r = rootOf(root)
  let tasks = []
  try { tasks = wb.state(r).tasks || [] } catch { return [] }
  const costs = allWorkerCosts({ root: r })
  const out = []
  for (const t of tasks) {
    const at = Date.parse(t.startedAt || t.createdAt || 0) || 0
    if (!at || at < fromMs - 120e3 || at > toMs + 120e3) continue
    const s = t.side || 'host'
    if (side && s !== side) continue
    const c = costForTask(t, costs)
    if (!c) continue
    out.push({ id: t.id, worker: t.to, side: s, cost: Number(c.cost) || 0, calls: Number(c.calls) || 0, at: t.startedAt || t.createdAt || '' })
  }
  return out
}

/** 时间窗内某一侧的合计：{ cost, calls, tasks, rows } */
export function taskCostInWindow({ root, side = '', fromMs = 0, toMs = Date.now() } = {}) {
  const rows = taskRows({ root, side, fromMs, toMs })
  const cost = Math.round(rows.reduce((a, r) => a + r.cost, 0) * 1e6) / 1e6
  const calls = rows.reduce((a, r) => a + r.calls, 0)
  return { cost, calls, tasks: rows.length, rows }
}

/** 今天按侧分的任务合计（给页面/预算看的）：{ door, wake, host } */
export function taskTotalsBySide({ root, day = '' } = {}) {
  const want = day || new Date().toISOString().slice(0, 10)
  const out = { door: { cost: 0, calls: 0, tasks: 0 }, wake: { cost: 0, calls: 0, tasks: 0 }, host: { cost: 0, calls: 0, tasks: 0 } }
  for (const r of taskRows({ root, fromMs: 0, toMs: Date.now() })) {
    const d = String(r.at || '').slice(0, 10)
    if (d && d !== want) continue
    const s = out[r.side] || out.host
    s.cost += r.cost
    s.calls += r.calls
    s.tasks += 1
  }
  return out
}
