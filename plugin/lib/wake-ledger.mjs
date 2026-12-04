/**
 * lib/wake-ledger.mjs —— 醒来会话的兜底补账
 * ============================================================================
 * 2026-10-25 01:19 主人：「这个醒来时候的计费额度又算的不对了吧，轮次也不对，
 * 门房你也核验看看，修复这个bug。这个bug出现好几次了」。
 *
 * 根因有两层：
 *  ① **在跑的那一轮根本不进账**：`state.wakes` 里 status='running' 的行没有 cost，
 *     `readSelfUsage` 用 `Number.isFinite(cost)` 过滤，整行被丢掉 —— 所以明明 01:11
 *     那轮已经烧了 ¥0.42 / 48 次调用，页面上还是「醒来 ¥0.00（0 轮）」。
 *  ② **不在醒来主路径上的会话永远不结账**：换手（eye_reload）、崩溃、被杀的醒来、
 *     子会话，都跑在 `sessions/--Users-…-.dsh-world-eye--/` 里，花的钱一样是我的，
 *     但 index.js 只在「自己 spawn 的那一轮正常退出」时写账本。核出来 10-24 有 8 个
 *     这样的会话（00:37 换手 ¥0.0399、12:39 ¥0.3794 …）一分没记。
 *
 * 这里照 door-ledger.mjs 的做法补：扫醒来会话目录，凡是账本和 state 都没有的会话，
 * 过了 `minAgeSec`（默认 10 分钟，避免把还在写的当整场）就按会话 token 补一行。
 * 只追加、幂等：同一 session 宁可漏写也不重复（ts 相差 120 秒内算同一轮）。
 * 由 scripts/ledger-daily.mjs 每 30 分钟兜底跑一次。
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { localDay } from './door-ledger.mjs'
import { sessionCreatedAt, sessionDirName, sessionFilePath, sessionUsageOfFile } from './wake-cost.mjs'
import { taskCostInWindow } from './task-cost.mjs'

const MATCH_MS = 120_000

export function wakePaths(worldRoot = '') {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const root = worldRoot || process.env.WORLD_EYE_HOME || join(home, 'world-eye')
  return { root, ledger: join(root, 'budget', 'ledger.jsonl'), state: join(root, 'state.json') }
}

const readRows = (file) => {
  let text = ''
  try { text = existsSync(file) ? readFileSync(file, 'utf8') : '' } catch { return [] }
  const out = []
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      const r = JSON.parse(s)
      if (r && r.ts && Number.isFinite(Number(r.cost))) out.push(r)
    } catch { /* 坏行跳过 */ }
  }
  return out
}

/**
 * 补记醒来会话。返回 { added:[row], scanned }。
 * @param opts.minAgeSec 文件最后修改时间至少过去这么久才算「这一轮结束了」（默认 600 秒）
 * @param opts.sinceMs   只看这个时间之后创建的会话（默认 3 天前）
 * @param opts.device    账本里的设备名
 */
export function syncWakeLedger(worldRoot = '', { minAgeSec = 600, sinceMs = 0, device = 'mac' } = {}) {
  const { root, ledger, state } = wakePaths(worldRoot)
  const known = readRows(ledger).map((r) => Date.parse(r.ts)).filter(Number.isFinite)
  let st = null
  try { st = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : null } catch { st = null }
  const stateRows = (st?.wakes || []).filter((w) => w && w.ts)
  const near = (ts, list) => list.some((t) => Math.abs(t - ts) < MATCH_MS)

  const base = join(process.env.DSH_SESSIONS_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions'), sessionDirName(root))
  let names = []
  try { names = readdirSync(base).filter((n) => n.startsWith('session-')) } catch { return { added: [], scanned: 0 } }
  const floor = sinceMs || (Date.now() - 3 * 86_400_000)
  const added = []
  let scanned = 0
  for (const name of names) {
    const file = sessionFilePath(join(base, name))
    if (!file) continue
    const created = sessionCreatedAt(file)
    if (!created || created < floor) continue
    scanned += 1
    if (near(created, known)) continue
    // state 里明确还在跑的，也先不结；它正常退出会自己写账
    const stRow = stateRows.find((w) => Math.abs(Date.parse(w.ts) - created) < MATCH_MS)
    if (stRow && String(stRow.status || '') === 'running') continue
    // state 里已结、只是账本没落上（index.js 先写 state 再写账本，中间被杀就会这样）：
    // 用 state 的金额补一行 —— 读的人按 ts 去重，不会和 state 重复计。
    if (stRow && Number(stRow.cost) > 0) {
      const row = {
        day: localDay(created),
        // ⭐ 用 state 那一行的 ts（= 会话真正开始的时刻），不要用文件 createdAt：
        //    两者差几秒，读的人按 ts 去重就对不上，会把这笔钱算两遍。
        ts: stRow.ts,
        device,
        reason: stRow.reason || 'orphan',
        cost: Number(Number(stRow.cost).toFixed(4)),
        calls: Number(stRow.calls) || 0,
        source: 'session-priced',
        backfilled: true,
        fromState: true,
        session: name,
      }
      mkdirSync(dirname(ledger), { recursive: true })
      appendFileSync(ledger, JSON.stringify(row) + '\n')
      added.push(row)
      continue
    }
    // 还在写就不结（文件 mtime 太新），下一轮再看
    let mtime = 0
    try { mtime = statSync(file).mtimeMs } catch { continue }
    if (Date.now() - mtime < minAgeSec * 1000) continue
    const su = sessionUsageOfFile(file, created)
    if (!su || !su.calls) continue
    const day = localDay(created)
    /* 这一轮（出海侧）派出去的工坊任务也归到这一轮头上（2026-11-03 02:1x 主人）。 */
    let tc = { cost: 0, calls: 0, tasks: 0 }
    try { tc = taskCostInWindow({ root: worldRoot, side: 'wake', fromMs: created, toMs: Date.now() }) } catch { /* 算不出就只记会话 */ }
    const row = {
      day,
      ts: new Date(created).toISOString(),
      device,
      reason: stRow?.reason || 'orphan',
      llmCost: Number(su.cost.toFixed(4)),
      workerCost: Number((tc.cost || 0).toFixed(4)),
      workerCalls: tc.calls || 0,
      workerTasks: tc.tasks || 0,
      cost: Number((su.cost + (tc.cost || 0)).toFixed(4)),
      calls: su.calls + (tc.calls || 0),
      source: 'session-priced',
      backfilled: true,
      session: name,
    }
    mkdirSync(dirname(ledger), { recursive: true })
    appendFileSync(ledger, JSON.stringify(row) + '\n')
    added.push(row)
  }
  return { added, scanned }
}
