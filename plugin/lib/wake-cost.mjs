/**
 * lib/wake-cost.mjs —— 这一轮醒来自己花了多少钱
 * ============================================================================
 * 2026-10-23 00:5x 主人：「确定额度没错了吗，为啥插件自己跑的一直是0」。
 *
 * 根因：以前是「子进程退出 + 4 秒 → 读宿主总账取差值」。
 *   ⭐ 2026-10-23 13:0x 核清楚了（主人追问「今日消费减你自己的不是我的吗」）：
 *   宿主账本 `usage-ledger.json` **只记宿主进程自己的会话**，我 spawn 的 headless
 *   醒来根本不进那本账 —— 证据是每轮醒来前后记账：costBefore 7.5725 → costAfter
 *   7.5725（差 0.0），而同一轮按会话 token 算是 $0.36。
 *   所以那个「差值」永远读不到我自己 ⇒ 常常记成 0；偶尔有数的那几次，
 *   恰好是主人同时在聊天（记的是他的钱，2026-10-23 00:34 那轮就被记成 $1.14 / 实测 $0.54）。
 *
 * 现在改成从**这一轮自己的会话**里数 token：headless 醒来是一个独立会话
 * （`~/.dsh/sessions/--Users-example-.dsh-world-eye--/session-*`），
 * 里面有逐次 `usage` 事件，跟别的会话不会混。
 *
 * 定价（2026-10-24 定稿）：不再拟合、不再按天分摊，直接读**宿主自己那张价目表**
 * （`@linxin666/dsh-usage` 的 `src/core/pricing.ts`，见 lib/price.mjs），
 * 每一条请求按它自己的时间判峰谷、按路线判要不要钱。
 * 验算脚本：`node scripts/check-price.mjs 2026-10-23` —— 10-23 宿主那 1446 次调用，
 * 我们算出 ¥20.3761，账本也是 ¥20.3761（差 0.000%）。
 * 结果标成 `costSource: 'session-priced'`；找不到会话才退回差值法。
 * ============================================================================
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { routeBilled, spendOf } from './price.mjs'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SESSIONS_ROOT = () => process.env.DSH_SESSIONS_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
const ZSTD = () => process.env.ZSTD_BIN || '/opt/homebrew/bin/zstd'

/** 拟合出来的均价（2026-10-23 用 10-15～10-23 的账本做的最小二乘；单位：元 / 百万 token） */
export const DEFAULT_RATES = { input: 2.6678, output: 4.1603, cache: 0.0114 }

/** 世界之眼的家目录 → DSH 的会话目录名（~/.dsh/world-eye → --Users-x-.dsh-world-eye--） */
export function sessionDirName(root) {
  return '--' + String(root).replace(/^\//, '').replace(/\//g, '-') + '--'
}

/** 一个会话目录里实际存在的会话文件（v4 优先，兼容 v3） */
export function sessionFilePath(dir) {
  return ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd']
    .map((n) => join(dir, n)).find((f) => existsSync(f)) || ''
}

/** 会话文件头里的 createdAt（毫秒）；读不到返回 null
 *
 *  ⭐ 2026-10-29 14:4x：**加缓存，这是「宿主为什么会卡到 spawn EBADF」的第一现场。**
 *  真相：这个函数每叫一次就 spawn 一个 /bin/sh + zstd。之前的调用方（readSelfUsage）
 *  对每一行醒来账都要扫一遍会话目录 —— 目录里 102 个会话 × 13 行 = 1300 多次进程启动，
 *  而且设置页每 5 秒轮询一次 /state 就又来一遍。每次 spawn 要开 3 个 pipe fd，
 *  宿主的 maxfiles soft limit 只有 256 ⇒ fd 很快见底 ⇒ 之后**所有** spawn 都 EBADF
 *  （日志里的「起不来：spawn EBADF」「飞书同步 spawn EBADF」都是这么来的），
 *  而 EBADF 又让 createdAt 读不出来 ⇒ 金额永远补不上 ⇒ 永远被当成「在跑」⇒ 永远重算。
 *  死循环。现在按「路径 + mtime + size」缓存：文件没变就不再 spawn。 */
const createdCache = new Map()   // file -> { mt, size, createdAt }
export function sessionCreatedAt(file) {
  let mt = 0
  let size = -1
  try { const s = statSync(file); mt = s.mtimeMs; size = s.size } catch { return null }
  const hit = createdCache.get(file)
  if (hit && hit.mt === mt && hit.size === size) return hit.createdAt
  let head = ''
  try {
    // ⭐ 2026-10-25：以前是把整个会话解压进 8MB 的 buffer 再截 400 字节 ——
    //    长会话解压后超过 8MB 会 ENOBUFS，返回 null，那一轮就**静默不结账**（也是这个 bug 的一层）。
    //    现在只取前 400 字节，文件多大都行。
    const r = spawnSync('/bin/sh', ['-c', 'exec "$0" -dc "$1" | head -c 400', ZSTD(), file],
      { encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024 })
    head = r?.stdout || ''
    if (!head && r?.stderr) return null
  } catch { return null }
  const m = /"createdAt":\s*(\d{10,})/.exec(head)
  const createdAt = m ? Number(m[1]) : null
  // 读到了才缓存（读失败不缓存：可能只是 fd 刚好紧张，下次还得能重试回来）
  if (createdAt) createdCache.set(file, { mt, size, createdAt })
  return createdAt
}

/** 一次 headless 会话的 token 账（按 session 的 createdAt 认，找不到就 null）
 *
 *  ⭐ 2026-10-29：先按 mtime 粗筛再读头。会话文件的 mtime（最后一次写入）一定 >= 它的
 *  createdAt，所以「mtime 都比 startTs-60s 还早」的会话根本不可能属于这一轮 ——
 *  不筛的话每次都要为 102 个历史会话各 spawn 一次 zstd，就为了读 400 字节。
 *  这一条把 102 次进程启动压到「最近一两个文件」，是 /state 从 12 秒降到毫秒的关键。 */
export function sessionUsageFor(root, startTs, { slackMs = 180_000 } = {}) {
  const base = join(SESSIONS_ROOT(), sessionDirName(root))
  let names = []
  try { names = readdirSync(base).filter((n) => n.startsWith('session-')) } catch { return null }
  let best = null
  for (const name of names) {
    const file = sessionFilePath(join(base, name))
    if (!file) continue
    let mt = 0
    try { mt = statSync(file).mtimeMs } catch { continue }
    if (mt < startTs - 60_000) continue          // ← 粗筛：这轮开始前就写完了的会话，不是它
    const created = sessionCreatedAt(file)
    if (!created) continue
    const diff = Math.abs(created - startTs)
    if (created < startTs - 60_000 || created > startTs + slackMs) continue
    if (!best || diff < best.diff) best = { file, created, diff }
  }
  if (!best) return null
  return sessionUsageOfFile(best.file, best.created)
}

/** 给一个已知的会话文件结账（门房补账也走这里）
 *
 *  ⭐ 2026-10-29：加缓存。这个函数要把整个会话文件解压（96MB buffer）再逐行 JSON.parse，
 *  一个几 MB 的会话 ~1 秒。已经结束的会话不会再变（mtime/size 都不动），没必要每次重算 ——
 *  以前设置页每 5 秒轮询一次就是重新解压 13 个会话，光这一项就 12 秒。
 *  正在跑的那个会话 mtime 会变，所以它天然不会被旧缓存粘住。 */
const usageCache = new Map()   // file -> { mt, size, out }
export function sessionUsageOfFile(file, createdAt = 0) {
  let mt = 0
  let size = -1
  try { const s = statSync(file); mt = s.mtimeMs; size = s.size } catch { /* 读不到就按未缓存算 */ }
  const hit = usageCache.get(file)
  if (hit && mt && hit.mt === mt && hit.size === size) return hit.out
  const created = Number(createdAt) || sessionCreatedAt(file) || 0
  let text = ''
  try {
    text = execFileSync(ZSTD(), ['-dc', file], { maxBuffer: 96 * 1024 * 1024, encoding: 'utf8' })
  } catch { return null }
  let calls = 0
  let input = 0
  let output = 0
  let cache = 0
  let cost = 0
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"usage"')) continue
    try {
      const ev = JSON.parse(line)
      const u = ev?.data?.usage
      if (!u) continue
      calls += 1
      input += Number(u.inputTokens) || 0
      output += Number(u.outputTokens) || 0
      cache += Number(u.cacheReadTokens) || 0
      // ⭐ 2026-10-24：按**这一条请求自己的时间**判峰谷、按它的路线判要不要钱，
      //    跟宿主账本（@linxin666/dsh-usage 的 pricing.ts）逐字同算法。
      const src = ev?.data?.message?.source || {}
      const model = src.model || 'deepseek-flash'
      const at = Number(ev.time) || created
      if (!src.provider || routeBilled(src.provider, model)) cost += spendOf(u, at, model)
    } catch { /* 单行坏了跳过 */ }
  }
  if (!calls) return null
  const out = { calls, input, output, cache, tokens: input + output + cache, cost: Number(cost.toFixed(6)), file, createdAt: created }
  if (mt) usageCache.set(file, { mt, size, out })
  return out
}

/** 按 token 数算钱（USD） */
export function rawCost(tokens, rates = DEFAULT_RATES) {
  return (Number(tokens.input) / 1e6) * rates.input
    + (Number(tokens.output) / 1e6) * rates.output
    + (Number(tokens.cache) / 1e6) * rates.cache
}

const localDay = (d = new Date()) => {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * 这一轮醒来花了多少：**这一轮自己的会话**里逐条请求，按它自己的时间判峰谷、
 * 按路线判要不要钱，跟宿主账本的算法逐字一致（scripts/check-price.mjs 验过：
 * 10-23 宿主那 1446 次调用，我们算 ¥20.3761，账本也是 ¥20.3761）。
 * 只认这一轮自己的会话，所以主人同时聊天不会被算进来。
 * 返回 { cost, calls, tokens } 或 null。
 */
export function estimateWakeCost(root, startTs) {
  const su = sessionUsageFor(root, startTs)
  if (!su) return null
  return {
    cost: Number(su.cost.toFixed(4)),
    calls: su.calls,
    tokens: su.tokens,
    basis: 'session-priced',
  }
}

/**
 * 任意目录（比如门房会话区 `~/.dsh/world-eye-door`）里，某次会话花了多少。
 * 和 estimateWakeCost 同一套算法，只是换了会话根目录 —— 2026-10-24 13:44
 * 主人要求「账本把门房会话的支出也加进去」，门房会话的记账走这里。
 */
export function estimateSessionCost(dir, startTs) {
  const su = sessionUsageFor(dir, startTs)
  if (!su) return null
  return { cost: Number(su.cost.toFixed(4)), calls: su.calls, tokens: su.tokens, file: su.file, createdAt: su.createdAt, basis: 'session-priced' }
}

/** 某一天账本里的实际花费与 token 总量（用来做峰谷校准） */
export function dayTotals(dshHome, day, rates = DEFAULT_RATES) {
  const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const ledger = join(home, 'dsh-usage', 'usage-ledger.json')
  let data = null
  try { data = JSON.parse(readFileSync(ledger, 'utf8')) } catch { data = null }
  const dayRow = data?.days?.[day] || {}
  let cost = 0
  let input = 0
  let output = 0
  let cache = 0
  for (const models of Object.values(dayRow)) {
    for (const m of Object.values(models || {})) {
      cost += Number(m?.cost) || 0
      input += Number(m?.inputTokens) || 0
      output += Number(m?.outputTokens) || 0
      cache += Number(m?.cacheReadTokens) || 0
    }
  }
  const predicted = rawCost({ input, output, cache }, rates)
  return { day, cost: Number(cost.toFixed(4)), input, output, cache, predicted: Number(predicted.toFixed(4)) }
}

