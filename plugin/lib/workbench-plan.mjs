/**
 * lib/workbench-plan.mjs —— 工坊的「方案表」（2026-11-03 重做第一刀）
 * ============================================================================
 * 主人 2026-11-03 09:0x：「其实就是工坊那一块，但是现在工坊我觉得做的不太好得重做，
 * 而且没融入现在的工作流程里面」。参照 BV1Bxxy6WEfz《外置大脑》的做法：
 *
 *   ① 先把大活拆成一份「项目经理式表格」：先做什么、后做什么、每步怎么验收、
 *      哪一步必须停下来问主人。这一步是聊出来的，不是机器编的。
 *   ② 一行命令启动调度，之后一个小任务一个小任务往下推，每做完一块自己先验，
 *      错了自己回头修，不需要人工点「继续」。
 *   ③ 标了「停」的步骤自己来问；全跑完汇总。
 *
 * 落盘：workbench/plans/<planId>.json
 * 一张 plan 的每个步骤跑起来就是一个普通工单（tasks.jsonl），多带 planId / stepIndex 两个字段，
 * 这样控制台的工人灯、日志、产物扫描都不用改。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const nowIso = () => new Date().toISOString()
const plansDir = (root) => join(root, 'workbench', 'plans')
const slug = (s) => String(s || 'plan').replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)

export function savePlan(plan, root) {
  mkdirSync(plansDir(root), { recursive: true })
  const file = join(plansDir(root), `${plan.id}.json`)
  const clean = { ...plan, updatedAt: nowIso(), createdAt: plan.createdAt || nowIso() }
  writeFileSync(file, JSON.stringify(clean, null, 2) + '\n')
  return clean
}

export function loadPlan(id, root) {
  const file = join(plansDir(root), `${slug(id)}.json`)
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

export function listPlans(root) {
  try {
    return readdirSync(plansDir(root))
      .filter((f) => f.endsWith('.json'))
      .map((f) => { try { return JSON.parse(readFileSync(join(plansDir(root), f), 'utf8')) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

/** 新建一张方案表：steps 里每步至少要有 title / worker / task，check 可选。 */
export function makePlan({ id, title, steps = [], note = '', root }) {
  if (!Array.isArray(steps) || !steps.length) throw new Error('方案表至少要一步')
  const plan = {
    id: slug(id || title),
    title: String(title || id || '未命名方案'),
    note: String(note || ''),
    status: 'ready', // ready | running | paused | done | failed
    createdAt: nowIso(),
    steps: steps.map((s, i) => ({
      id: String(s.id || `s${i + 1}`),
      index: i,
      title: String(s.title || `第 ${i + 1} 步`),
      worker: String(s.worker || 'router'),
      task: String(s.task || s.title || ''),
      check: String(s.check || '').trim(),
      output: String(s.output || '').trim(),
      timeout: Number(s.timeout) > 0 ? Number(s.timeout) : 20,
      onFail: ['retry', 'block', 'escalate'].includes(String(s.onFail)) ? String(s.onFail) : 'retry',
      pause: Boolean(s.pause),
      retries: Number.isFinite(s.retries) ? Number(s.retries) : 1,
      tries: 0,
      status: 'pending', // pending | running | done | failed | waiting
      taskId: '',
      brief: '',
    })),
  }
  return savePlan(plan, root)
}

export function nextStep(plan) {
  return plan.steps.find((s) => s.status === 'pending') || null
}

export function updateStep(plan, stepId, patch, root) {
  const i = plan.steps.findIndex((s) => s.id === stepId)
  if (i < 0) throw new Error(`plan 里没有这一步：${stepId}`)
  plan.steps[i] = { ...plan.steps[i], ...patch }
  const all = plan.steps
  plan.status = all.every((s) => s.status === 'done')
    ? 'done'
    : all.some((s) => s.status === 'running')
      ? 'running'
      : all.some((s) => s.status === 'waiting')
        ? 'paused'
        : all.some((s) => s.status === 'failed')
          ? 'failed'
          : 'ready'
  return savePlan(plan, root)
}

/** 「现在到哪了」：给门房/醒来和主人看的摘要 */
export function planSummary(plan) {
  const done = plan.steps.filter((s) => s.status === 'done').length
  const lines = [`方案 ${plan.id} · ${plan.title} [${plan.status}] ${done}/${plan.steps.length}`]
  for (const s of plan.steps) {
    const mark = { pending: '·', running: '▶', done: '✓', failed: '✗', waiting: '⏸' }[s.status] || '?'
    lines.push(`  ${mark} ${s.title}${s.brief ? ` —— ${String(s.brief).slice(0, 60)}` : ''}`)
  }
  return lines.join('\n')
}

export { plansDir, slug }
