#!/usr/bin/env node
// scripts/growth.mjs —— 自进化长势（能力舱 growth-dials）的命令行：view / tick / cue / init / auto / signal / pending
//   node scripts/growth.mjs             # view：当前阶段 / 四个旋钮（显示值）/ 最近一次结算
//   node scripts/growth.mjs cue         # 一句话（投影里用的那条）
//   node scripts/growth.mjs tick --clean [signals] [--why=…]
//       手动记一轮：--clean = 干净收尾；signals 逗号分隔，如 self_judged:verbosity_down,owner_explicit:short
//       只有三类信号算数：self_judged / outcome / owner_explicit（夸奖批评不进参数）。
//   node scripts/growth.mjs init [--turns N]   # 第一次启用：按历史账本（没有就用 N）seed 轮次
//   node scripts/growth.mjs auto                 # 自动 tick：上次 tick 之后有产出（记忆/日记/简报）就记一轮；可挂 cron
//   node scripts/growth.mjs signal <sig> [more…] # 把自评信号入队（下一次 auto 记轮时一起带走）
//   node scripts/growth.mjs pending              # 看队列里还挂着几条
// 数据目录：$PERSONA_MEMORY_HOME（默认 ~/.dsh/persona-memory；没设时跟 $WORLD_EYE_HOME）。
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as growth from '../lib/growth.mjs'

const home = process.env.PERSONA_MEMORY_HOME || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'persona-memory')
const argv = process.argv.slice(2)
const cmd = (argv[0] || 'view').toLowerCase()

if (cmd === 'view') {
  const v = growth.growthView(home)
  console.log(`长势：${v.stageLabel || v.stage || '—'}（#${v.turns || 0} 轮 · 每 ${growth.BATCH} 轮结算）`)
  console.log(`  ${growth.growthLine(home) || ''}`)
  console.log(`  显示值：${JSON.stringify(v.shown)}`)
  console.log(`  存储值：${JSON.stringify(v.dials)}`)
  if (v.lastSettle?.moved?.length) console.log(`  刚调过：${v.lastSettle.moved.join('；')}${v.lastSettle.why ? `（${v.lastSettle.why}）` : ''}`)
} else if (cmd === 'cue') {
  console.log(growth.growthCue(home))
} else if (cmd === 'tick') {
  const clean = argv.includes('--clean')
  const whyArg = argv.find((x) => x.startsWith('--why='))
  const signals = argv.slice(1).filter((x) => !x.startsWith('--')).join(',')
    .split(/[,，\n]/).map((x) => x.trim()).filter(Boolean)
  const r = growth.settleTurn(home, { clean, signals, why: whyArg ? whyArg.slice(6) : '' })
  console.log(JSON.stringify({ ok: true, stage: r.stage, moved: r.moved, ignored: r.ignored, growth: growth.growthView(home) }, null, 2))
} else if (cmd === 'init') {
  const i = argv.indexOf('--turns')
  const turns = i >= 0 ? Math.max(0, Number(argv[i + 1]) || 0) : 0
  const rec = growth.seedGrowth(home, { turns })
  console.log(`长势初始化：${rec.turns} 轮 / 干净 ${rec.cleanTurns} · ${rec.stage}`)
} else if (cmd === 'auto') {
  const r = growth.autoTick(home, { actor: 'script' })
  console.log(JSON.stringify({ ok: true, ...r, growth: growth.growthView(home) }, null, 2))
} else if (cmd === 'signal') {
  const r = growth.queueSignals(home, argv.slice(1).filter((x) => !x.startsWith('--')), { src: 'cli' })
  console.log(JSON.stringify(r, null, 2))
} else if (cmd === 'pending') {
  const list = growth.pendingSignals(home)
  console.log(JSON.stringify({ ok: true, pending: list.length, signals: list }, null, 2))
} else {
  console.error('用法：node scripts/growth.mjs [view | cue | tick [--clean] [signals] [--why=…] | init [--turns N] | auto | signal <sig> | pending]')
  process.exit(1)
}
