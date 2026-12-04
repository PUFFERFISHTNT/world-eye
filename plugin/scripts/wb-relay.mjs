#!/usr/bin/env node
/**
 * scripts/wb-relay.mjs —— 公共区自动接力
 * ============================================================================
 * 2026-11-03 03:0x 主人：「白名单开吧，这样交接快一点让你省心」「公开区的目的是交接。
 * 一般工人还是在工作区工作」「这个他们得记住」。
 *
 * 实情：工人的沙箱只给一格可写（自己的工作区）；项目根 / public 写不进去。
 * 把权限放开到项目根 = 给工人管理员权限，不做。所以交接改成「自动接力」：
 * 工人用 share 交文件 → 落在自己工作区的 public-outbox/ → 这个常驻进程每 2 秒
 * 把中转箱搬进 projects/<id>/public/<工人>/。对工人来说就是「交出去几秒后就在公共区」。
 *
 * 由 lib/workbench-project.mjs 的 openProject 自动起、closeProject 停；也可以手动跑：
 *   node scripts/wb-relay.mjs [--project pj_xxx] [--interval 2]
 * ============================================================================
 */
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as wbp from '../lib/workbench-project.mjs'

const ROOT = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const argv = process.argv.slice(2)
const flag = (n) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? String(argv[i + 1] || '') : ''
}
const projectId = flag('project')
const interval = Math.max(1, Number(flag('interval') || 2) || 2)

const p0 = projectId ? wbp.loadProject(projectId, ROOT) : wbp.currentProject(ROOT)
if (!p0) {
  console.error('wb-relay: 没有这个项目档')
  process.exit(1)
}
if (p0.status !== 'open') {
  console.error(`wb-relay: ${p0.id} 不是开着的（${p0.status}）`)
  process.exit(0)
}

const pidFile = join(p0.dir, '.relay.pid')
try { writeFileSync(pidFile, String(process.pid)) } catch { /* 写不进也继续跑 */ }
const log = (o) => {
  try { appendFileSync(join(p0.dir, 'records', 'relay.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...o })}\n`) } catch { /* ignore */ }
}
const stop = (why) => {
  try {
    if (Number(String(readFileSync(pidFile, 'utf8')).trim()) === process.pid) unlinkSync(pidFile)
  } catch { /* ignore */ }
  log({ event: 'stop', reason: why })
  process.exit(0)
}
process.on('SIGTERM', () => stop('sigterm'))
process.on('SIGINT', () => stop('sigint'))
log({ event: 'start', pid: process.pid, interval, project: p0.id })

let moved = 0
for (;;) {
  await new Promise((r) => setTimeout(r, interval * 1000))
  let p
  try { p = wbp.loadProject(p0.id, ROOT) } catch { continue }
  if (!p || p.status !== 'open') stop('project-closed')
  try {
    const r = wbp.syncPublic({ project: p, root: ROOT })
    const files = r?.moved || []
    if (files.length) {
      moved += files.length
      log({ event: 'moved', count: files.length, total: moved, files: files.map((x) => `${x.worker}:${x.file}`) })
    }
  } catch (e) {
    log({ event: 'error', error: String(e?.message || e) })
  }
}
