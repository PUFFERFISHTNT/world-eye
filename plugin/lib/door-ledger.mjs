/**
 * lib/door-ledger.mjs —— 门房会话自己的账本
 * ============================================================================
 * 2026-10-24 13:44 主人：「账本把门房会话的支出也加进去，写成两项醒来会话+门房会话的消耗」。
 *
 * 背景：`budget/ledger.jsonl` 只记**无头醒来**那一轮（index.js 在子进程 exit 后结账）；
 * 门房是 door-attendant.mjs 直接 spawn 的另一个会话（cwd 是 `~/.dsh/world-eye-door`），
 * 不经过那条结账路径，所以它的钱一直不在「我自己」这本账里。
 *
 * 这里单独开一本 `budget/door-ledger.jsonl`（同样只追加、随 git 跨设备）：
 *   · door-attendant 在每一班 exit 后调 recordDoorSession() 结账；
 *   · ledger-daily 每 30 分钟调 syncDoorLedger() 兜底 —— 值守进程重启/被杀导致
 *     漏结的那几班，会在下一次扫描时从会话文件里补出来。
 * 成本算法与醒来完全一致（lib/wake-cost.mjs：逐条请求、按请求自己的时间判峰谷）。
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { sessionCreatedAt, sessionDirName, sessionFilePath, sessionUsageOfFile, sessionUsageFor } from './wake-cost.mjs'
import { taskCostInWindow } from './task-cost.mjs'

const pad = (n) => String(n).padStart(2, '0')
export const localDay = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 门房会话区 + 门房账本的位置（与 scripts/door-attendant.mjs 的 DOOR 推导一致） */
export function doorPaths(worldRoot = '') {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const root = worldRoot || process.env.WORLD_EYE_HOME || join(home, 'world-eye')
  const dir = process.env.WORLD_EYE_DOOR || join(home, 'world-eye-door')
  return { root, dir, ledger: join(root, 'budget', 'door-ledger.jsonl') }
}

/** 账本里所有门房行（坏行跳过，不抛） */
export function readDoorRows(worldRoot = '') {
  const { ledger } = doorPaths(worldRoot)
  let text = ''
  try { text = existsSync(ledger) ? readFileSync(ledger, 'utf8') : '' } catch { return [] }
  const out = []
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      const r = JSON.parse(s)
      if (r && Number.isFinite(Number(r.cost))) out.push(r)
    } catch { /* 坏行跳过 */ }
  }
  return out
}

/** 同一个会话可能被「结账」和「补记」各写一次 —— 读者按 session 认，后写的算数 */
export function mergeDoorRows(rows = []) {
  const by = new Map()
  for (const r of rows) {
    const k = String(r.session || r.ts || '')
    const prev = by.get(k)
    /* 后写的算数；但 channel 这种「只在正式结账那一刻知道」的字段，
       别被后来的补记行（它分不出飞书/QQ）抹掉。 */
    by.set(k, prev ? { ...prev, ...r, channel: r.channel || prev.channel } : r)
  }
  return [...by.values()]
}

export function appendDoorRow(worldRoot, row) {
  const { ledger } = doorPaths(worldRoot)
  mkdirSync(dirname(ledger), { recursive: true })
  appendFileSync(ledger, JSON.stringify(row) + '\n')
  return row
}

/** 把这一班派出去的工坊任务（在岸侧）的钱并进这一行的总额。
 *  2026-11-03 02:1x 主人：「下面的这些消耗你统一加起来算到你的这次会话任务消耗里面，然后计入账本」。
 *  llmCost + workerCost = cost；读者（budget.mjs）照旧读 cost，所以账本上看得到任务那部分。 */
function withTaskCost(row, { root, fromMs, toMs = Date.now() }) {
  let tc = { cost: 0, calls: 0, tasks: 0 }
  try { tc = taskCostInWindow({ root, side: 'door', fromMs, toMs }) } catch { /* 算不出就只记会话本身 */ }
  const llm = Number(row.cost) || 0
  return {
    ...row,
    llmCost: Number(llm.toFixed(4)),
    workerCost: Number((tc.cost || 0).toFixed(4)),
    workerCalls: tc.calls || 0,
    workerTasks: tc.tasks || 0,
    cost: Number((llm + (tc.cost || 0)).toFixed(4)),
    calls: (Number(row.calls) || 0) + (tc.calls || 0),
  }
}

/** 这一班门房花了多少（startTs = spawn 那一刻）；找不到会话返回 null */
export function recordDoorSession(worldRoot, startTs, extra = {}) {
  const { dir } = doorPaths(worldRoot)
  const su = sessionUsageFor(dir, startTs)
  if (!su) return null
  const session = basename(dirname(su.file))
  return appendDoorRow(worldRoot, withTaskCost({
    kind: 'door',
    day: localDay(Number(su.createdAt) || startTs),
    ts: new Date(Number(su.createdAt) || startTs).toISOString(),
    session,
    cost: Number(su.cost.toFixed(4)),
    calls: su.calls,
    /* 2026-11-07 01:5x 主人：「现在出海、在岸、QQ 每种会话的提示词消耗为多少」——
       token 也落进账本，以后问「各烧了多少」不用再回头看会话文件。 */
    tokens: Number(su.tokens) || 0,
    input: Number(su.input) || 0,
    output: Number(su.output) || 0,
    cache: Number(su.cache) || 0,
    source: 'session-priced',
    ...extra,
  }, { root: worldRoot, fromMs: Number(su.createdAt) || startTs }))
}

/**
 * 兜底补账：门房会话区里凡是账本还没有的会话，且已经停了 `minAgeSec` 秒以上，
 * 就按会话 token 补一行。给 ledger-daily 每 30 分钟跑一次。
 * @returns { added: row[], scanned: number }
 */
export function syncDoorLedger(worldRoot = '', { minAgeSec = 120, sinceMs = 0 } = {}) {
  const { dir } = doorPaths(worldRoot)
  const rows = mergeDoorRows(readDoorRows(worldRoot))
  const bySession = new Map(rows.map((r) => [String(r.session || ''), r]).filter(([k]) => k))
  const known = new Set(bySession.keys())
  const base = join(process.env.DSH_SESSIONS_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions'), sessionDirName(dir))
  let names = []
  try { names = readdirSync(base).filter((n) => n.startsWith('session-')) } catch { return { added: [], scanned: 0 } }
  const added = []
  let scanned = 0
  const today = localDay(Date.now())
  for (const name of names) {
    const file = sessionFilePath(join(base, name))
    if (!file) continue
    const created = sessionCreatedAt(file)
    if (!created) continue
    if (sinceMs && created < sinceMs - 60_000) continue
    const prev = bySession.get(name)
    scanned += 1
    if (!prev) {
      // 还在写 = 这一班没结束，等下一轮再结（避免把半场的账记成整场）
      if (minAgeSec > 0 && Date.now() - created < minAgeSec * 1000) continue
    } else if (localDay(created) !== today) {
      // 今天以前的班已经结过：不再反复重算（省 CPU，也避免行数膨胀）
      continue
    }
    const su = sessionUsageOfFile(file, created)
    if (!su) continue
    const row = withTaskCost({
      kind: 'door',
      day: localDay(created),
      ts: new Date(created).toISOString(),
      session: name,
      cost: Number(su.cost.toFixed(4)),
      calls: su.calls,
      tokens: Number(su.tokens) || 0,
      input: Number(su.input) || 0,
      output: Number(su.output) || 0,
      cache: Number(su.cache) || 0,
      source: 'session-priced',
      backfilled: true,
      /* 补记分不出这一班是飞书还是 QQ —— 沿用已结账那一行记下的 channel，
         别让「按 session 取最后一行」把 QQ 的标签抹掉。 */
      ...(prev?.channel ? { channel: prev.channel } : {}),
    }, { root: worldRoot, fromMs: created })
    if (prev) {
      // ⭐ 只修「补记时截到半场」的那种：今天还在长的会话，金额变了就补一行
      //    （读者按 session 取最后一行；值守进程退出时的正式结账会把它盖成最终值）
      if (Math.abs(Number(prev.cost) - row.cost) < 0.0001) continue
      row.corrected = true
    }
    added.push(appendDoorRow(worldRoot, row))
  }
  return { added, scanned }
}
