/**
 * test/baseline/capture-tools.mjs —— R0「记录基线」的入口
 * ============================================================================
 * 跑四条车道（desktop / wake / door / qq），把每条车道的工具注册矩阵落成 JSON。
 * 产出的东西就是以后重构（R1 抽注册器、R2 迁域）的对照基线：
 *   · 47 个工具是否都在（名字、描述全文、JSON Schema、参数个数）
 *   · 每条车道暴露哪几个（桌面 / 醒来 / 门房 / QQ）
 *   · ctx.effect 注册了哪些（写入效果表的第一列）、ctx.inject 要哪些服务
 *
 * 用法：
 *   node test/baseline/capture-tools.mjs                    # 落 test/baseline/out/
 *   node test/baseline/capture-tools.mjs --out /tmp/we-r0   # 落别处
 *   node test/baseline/capture-tools.mjs --check            # 只核对，不写文件（CI 用）
 *
 * ⚠️ 这一轮只捕获注册、不开真实 effect。真实 effect / 网络 / 子进程的效果表要另跑一轮
 *    （手册 §2：隔离用户或虚拟机里挂 effect、网络 fixture 和随机端口）。
 *    凡还没隔离的调用一律标 NOT_CAPTURED，不算通过。
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { declaredToolNames, LANES } from './bootstrap.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d }
const outDir = argOf('--out', join(HERE, 'out'))
const checkOnly = args.includes('--check')

const result = { generatedAt: new Date().toISOString(), node: process.version, lanes: {}, problems: [] }

for (const lane of Object.keys(LANES)) {
  process.stderr.write(`\n=== 捕获 ${lane} ===\n`)
  let raw
  try {
    raw = execFileSync(process.execPath, [join(HERE, 'capture-one.mjs'), '--lane', lane], {
      encoding: 'utf8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'inherit'], // 子进程日志直接漏到当前 stderr
    })
  } catch (e) {
    result.problems.push(`车道 ${lane} 捕获失败：${e?.message || e}`)
    continue
  }
  const one = JSON.parse(raw)
  result.lanes[lane] = {
    toolNames: one.toolNames,
    tools: one.tools,
    effects: one.effects,
    injects: one.injects,
    sections: one.sections,
    logs: one.logs,
  }
}

/* ── 对账：源码声明的 47 个 vs 捕获到的并集 ───────────────────────── */
const declared = declaredToolNames()
const union = new Set()
for (const lane of Object.values(result.lanes)) for (const n of lane.toolNames) union.add(n)
const missing = declared.filter((n) => !union.has(n))
const extra = [...union].filter((n) => !declared.includes(n))

result.declared = declared
result.union = [...union].sort()
result.coverage = { declared: declared.length, captured: union.size, missing, extra }
result.matrix = Object.fromEntries(
  Object.keys(result.lanes).map((lane) => {
    const set = new Set(result.lanes[lane].toolNames)
    return [lane, declared.map((n) => (set.has(n) ? 1 : 0))]
  }),
)

/* ── 设计口径的硬检查（手册 §2 R0 的「合并前证明」）───────────────── */
if (declared.length !== 47) result.problems.push(`源码工具数不是 47，是 ${declared.length}（手册基线要重记）`)
if (union.size !== 47) result.problems.push(`四车道并集不是 47，是 ${union.size}`)
if (missing.length) result.problems.push(`没捕获到：${missing.join(', ')}`)
if (extra.length) result.problems.push(`多出来的：${extra.join(', ')}`)
for (const lane of Object.keys(result.lanes)) {
  if (!result.lanes[lane].toolNames.length) result.problems.push(`车道 ${lane} 一个工具都没挂上`)
}
// QQ 车道的白名单在 index.js 里写死一份，门房/桌面不该被它过滤
for (const lane of ['desktop', 'door', 'wake']) {
  const names = result.lanes[lane]?.toolNames || []
  if (names.includes('eye_standby')) result.problems.push(`${lane} 不该挂 eye_standby（只在 QQ 车道）`)
  if (names.includes('eye_qq_handover')) result.problems.push(`${lane} 不该挂 eye_qq_handover（只在 QQ 车道）`)
}
// 门房/桌面必须看见设计护栏类工具
for (const must of ['eye_cap', 'eye_precheck', 'eye_reload']) {
  for (const lane of ['desktop', 'door']) {
    if (!(result.lanes[lane]?.toolNames || []).includes(must)) result.problems.push(`${lane} 缺 ${must}`)
  }
}

const pad = (s, n) => String(s).padEnd(n)
if (!checkOnly) {
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'matrix.json'), JSON.stringify(result, null, 2), 'utf8')
  for (const [lane, one] of Object.entries(result.lanes)) {
    writeFileSync(join(outDir, `tools.${lane}.json`), JSON.stringify(one, null, 2), 'utf8')
  }
  process.stderr.write(`\n基线已写到 ${outDir}\n`)
}

/* ── 控制台摘要 ──────────────────────────────────────────────── */
const laneNames = Object.keys(result.lanes)
process.stderr.write('\n车道 × 工具数\n')
for (const lane of laneNames) process.stderr.write(`  ${pad(lane, 9)} ${result.lanes[lane]?.toolNames.length ?? 0}\n`)

process.stderr.write('\n矩阵（1=该车道挂上）\n')
process.stderr.write(`  ${pad('工具', 16)} ${laneNames.map((l) => pad(l, 8)).join('')}\n`)
for (const [i, name] of declared.entries()) {
  const row = laneNames.map((l) => pad(result.matrix[l][i] || 0, 8)).join('')
  process.stderr.write(`  ${pad(name, 16)} ${row}\n`)
}

process.stderr.write(`\n覆盖：${result.coverage.captured}/${result.coverage.declared}\n`)
if (result.problems.length) {
  process.stderr.write('\n❌ 问题：\n')
  for (const p of result.problems) process.stderr.write(`  · ${p}\n`)
  process.exit(1)
}
process.stderr.write('\n✅ 47/47，四车道矩阵无缺口\n')
process.exit(0)
