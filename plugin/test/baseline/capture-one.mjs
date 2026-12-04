/**
 * test/baseline/capture-one.mjs —— 只跑一条车道的捕获（capture-tools.mjs 会为每条车道起一个本进程）
 *
 * 为什么一条车道一个进程：index.js 在 apply 时读环境变量，车道由环境决定；
 * 同进程换 env 再 import 会撞上 ESM 模块缓存，抓出来的矩阵是串的。
 *
 * 用法：node test/baseline/capture-one.mjs --lane desktop
 * 输出：stdout 只有一份 JSON；沙箱日志走 stderr。
 */

import { writeSync } from 'node:fs'
import { makeSandbox, snapshotTools, declaredToolNames, LANES } from './bootstrap.mjs'

const args = process.argv.slice(2)
const lane = (() => {
  const i = args.indexOf('--lane')
  return i >= 0 ? args[i + 1] : 'desktop'
})()

if (!LANES[lane]) {
  process.stderr.write(`不认识的车道：${lane}\n`)
  process.exit(2)
}

const sandbox = makeSandbox({ lane })
let out
try {
  const captured = await sandbox.capture()
  out = {
    lane,
    pluginDir: undefined,
    tools: snapshotTools(captured.tools),
    toolNames: captured.tools.map((t) => t.name).sort(),
    declared: declaredToolNames(),
    effects: [...new Set(captured.effects)].sort(),
    injects: captured.injects,
    sections: captured.sections.map((s) => ({ name: s?.name, order: s?.order, chars: String(s?.text || '').length })),
    logs: captured.logs,
    worldRoot: captured.worldRoot,
  }
} catch (e) {
  process.stderr.write(`捕获失败（${lane}）：${e?.stack || e}\n`)
  sandbox.dispose()
  process.exit(1)
}

process.stderr.write(`[${lane}] 工具 ${out.toolNames.length} 个；effect ${out.effects.length}；inject ${out.injects.length}\n`)
for (const line of out.logs.slice(0, 40)) process.stderr.write(`  · ${line}\n`)
sandbox.dispose()

writeSync(1, JSON.stringify(out, null, 2) + '\n')
process.exit(0)
