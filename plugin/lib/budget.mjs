/**
 * lib/budget.mjs —— 额度与消耗：先看账，再决定要不要用脑子
 * ============================================================================
 * 数据全部来自宿主自己写的账本，不猜：
 *   `~/.dsh/dsh-usage/usage-ledger.json`     每天 × provider × model 的 tokens / calls / cost
 *   `~/.dsh/dsh-usage/provider-snapshots.json` 各 provider 的余额快照（有的 provider 没有）
 *
 * 三个档：ok（还能跑）/ warn（跑但要短）/ stop（别烧了，只做不花钱的采集）
 * 为什么要有它：世界之眼是**自己醒来**的 —— 没人看着的时候，必须自己知道钱包还剩多少。
 * ============================================================================
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { estimateWakeCost } from './wake-cost.mjs'
import { mergeDoorRows, readDoorRows } from './door-ledger.mjs'
import { candidateSelections, readModelCursor } from './model-config.mjs'

export const dayKey = (d = new Date()) => {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const readJson = (p, fallback) => {
  try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback } catch { return fallback }
}

/** 只追加的账本（jsonl）→ 今天那些行 */
const splitLedger = (text, day = '') => String(text || '').split('\n').filter(Boolean)
  .map((l) => { try { return JSON.parse(l) } catch { return null } })
  .filter((x) => x && Number.isFinite(Number(x.cost)) && (!day || x.day === day))

export function usagePaths(dshHome = '') {
  const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  return {
    ledger: join(home, 'dsh-usage', 'usage-ledger.json'),
    snapshots: join(home, 'dsh-usage', 'provider-snapshots.json'),
  }
}

/** 今天（本地时区）的账：总 cost / calls / tokens，以及按模型拆开 */
export function readUsage(dshHome = '', day = dayKey()) {
  const { ledger } = usagePaths(dshHome)
  const data = readJson(ledger, null)
  const out = { day, cost: 0, calls: 0, input: 0, output: 0, cacheRead: 0, models: [], ok: Boolean(data) }
  if (!data?.days) return out
  const dayRow = data.days[day] || {}
  for (const [provider, models] of Object.entries(dayRow)) {
    for (const [model, m] of Object.entries(models || {})) {
      const cost = Number(m?.cost) || 0
      const calls = Number(m?.calls) || 0
      out.cost += cost
      out.calls += calls
      out.input += Number(m?.inputTokens) || 0
      out.output += Number(m?.outputTokens) || 0
      out.cacheRead += Number(m?.cacheReadTokens) || 0
      out.models.push({ provider, model, cost: Number(cost.toFixed(4)), calls, input: Number(m?.inputTokens) || 0, output: Number(m?.outputTokens) || 0 })
    }
  }
  out.models.sort((a, b) => b.cost - a.cost)
  out.cost = Number(out.cost.toFixed(4))
  return out
}

/**
 * 今天「按会话扫出来」的总量 —— 读 usage-merge.mjs 写的缓存，纯本地，不重新解压。
 *
 * ⭐ 2026-10-24 12:5x 主人：「主人账本怎么又显示 0.78 了，前面还显示 10.45 的」。
 *    根因不是算错，是**两个写者抢同一个文件**：usage-merge 把 headless 醒来/门房
 *    的用量并进 `usage-ledger.json`，但宿主里的 dsh-usage 服务在**自己的内存**里
 *    也有一份账（只有宿主会话），它每次 flush 都用内存那份覆盖文件 ⇒ 并进去的数
 *    被盖回 0.78，等下一次巡检（5 分钟）再补回 10.x。官方面板读的是宿主内存，
 *    所以它一直偏低；我们读文件，所以数字会来回跳。
 *    修法：显示拿「文件」和「会话扫描缓存」**取大**，不再只信那个会被覆盖的文件。
 *    缓存由 scripts/usage-merge.mjs 每次巡检刷新（alarm-guard，5 分钟一次）。
 */
export function scanUsageToday(dshHome = '', day = dayKey()) {
  const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const cache = readJson(join(home, 'dsh-usage', '.world-eye-sessions.json'), null)
  const out = { day, cost: 0, calls: 0, files: 0, savedAt: '' }
  if (!cache?.files) return out
  for (const rec of Object.values(cache.files)) {
    const d = rec?.days?.[day]
    if (!d) continue
    out.files += 1
    for (const models of Object.values(d)) {
      for (const t of Object.values(models || {})) {
        out.cost += Number(t?.cost) || 0
        out.calls += Number(t?.calls) || 0
      }
    }
  }
  out.cost = Number(out.cost.toFixed(4))
  out.savedAt = String(cache.savedAt || '')
  return out
}

/** 最近 N 天的总花费（给「这个月烧了多少」一个感觉） */
export function readSpend(dshHome = '', days = 7) {
  const { ledger } = usagePaths(dshHome)
  const data = readJson(ledger, null)
  if (!data?.days) return { days, cost: 0, calls: 0, list: [] }
  const list = Object.entries(data.days)
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .slice(0, days)
    .map(([day, providers]) => {
      let cost = 0
      let calls = 0
      for (const models of Object.values(providers || {})) {
        for (const m of Object.values(models || {})) {
          cost += Number(m?.cost) || 0
          calls += Number(m?.calls) || 0
        }
      }
      return { day, cost: Number(cost.toFixed(4)), calls }
    })
  return {
    days,
    cost: Number(list.reduce((n, x) => n + x.cost, 0).toFixed(4)),
    calls: list.reduce((n, x) => n + x.calls, 0),
    list,
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * ⭐ 两本账（2026-10-22 主人第二次点名）：
 *   **我自己那一本**在 `~/.dsh/world-eye/budget/ledger.jsonl`（每条 = 一轮醒来，
 *   git 同步，所以换一台机器当值也认得同一个额度）；没有它才退回本机 `state.json`
 *   的 `wakes[].cost`。
 *
 *   `usage-ledger.json`（宿主账本）**只记宿主进程自己的会话**，不记我 spawn 出来的
 *   headless 醒来 —— 2026-10-23 主人追问「今日消费 − 你自己的，不就是我的吗」时核过：
 *     · 10-22 账本 1485 次调用 = 宿主那几个会话 1486 次；我的 233 + bili-duty 58 一次没有；
 *     · 10-23 03:43 那一版页面 total=$7.57，同一时刻按会话算宿主 $7.80、我 $1.17；
 *       之后我连醒两轮（+$0.72），total 一直停在 $7.57 —— 它里面根本没有我。
 *   ⚠️ 所以旧公式 `chat = total − self` **是错的**：它把不存在的钱又扣了一次，
 *      我每醒一轮 $0.3，主人那本就被抹掉 $0.3（06.43 → 06.08 → 05.75 一路往下掉）。
 *      现在：**主人那本 = 宿主账本本身，一分不减**。
 *
 *   ⇒ today / ratio / level / tip 只看自己那一本；chat 直接取宿主账本，永不进闸。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 世界之眼自己的账本位置（与 lib/core.mjs 里 root 的推导保持一致） */
export function selfPaths(dshHome = '', worldRoot = '') {
  const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const root = worldRoot || process.env.WORLD_EYE_HOME || join(home, 'world-eye')
  return {
    root,
    ledger: join(root, 'budget', 'ledger.jsonl'),
    doorLedger: join(root, 'budget', 'door-ledger.jsonl'),
    state: join(root, 'state.json'),
  }
}

/**
 * 门房会话今天花了多少 —— 2026-10-24 13:44 主人：
 * 「账本把门房会话的支出也加进去，写成两项醒来会话+门房会话的消耗」。
 * 门房的账在 `budget/door-ledger.jsonl`（door-attendant 每班 exit 后结账，
 * ledger-daily 每 30 分钟兜底补记）；同一个 session 被写过两次时后写的算数。
 */
export function readDoorUsage(dshHome = '', day = dayKey(), worldRoot = '') {
  const out = {
    day, cost: 0, calls: 0, sessions: 0, tokens: 0, input: 0, output: 0, cache: 0,
    llmCost: 0, workerCost: 0, workerTasks: 0,
    source: 'door-ledger',
    qq: { cost: 0, calls: 0, sessions: 0, tokens: 0, input: 0, output: 0, cache: 0 },
    /* 2026-11-11 13:39 主人：「QQ 能够自己醒来选择给我发消息或者自己干啥，这个账本里面要显示一个栏目的，
       和出海共用 10 块额度」。qqself = 我自己起的 QQ 班（selfSpawn），是他叫起的那个 qq 的子集。 */
    qqself: { cost: 0, calls: 0, sessions: 0, tokens: 0, input: 0, output: 0, cache: 0 },
    /* 2026-11-11 19:49 主人：「要记到今天消耗多少的总览账里面」——小屋决策那本的账单开一栏。
       回路还没接，这一栏现在是 0；跑起来按 channel='cabin' 的行自动累加。 */
    cabin: { cost: 0, calls: 0, sessions: 0, tokens: 0, input: 0, output: 0, cache: 0 },
  }
  const rows = mergeDoorRows(readDoorRows(worldRoot)).filter((r) => r && r.day === day)
  for (const r of rows) {
    const c = Number(r.cost) || 0
    const n = Number(r.calls) || 0
    const tk = Number(r.tokens) || 0
    out.cost += c
    out.calls += n
    out.tokens += tk
    out.input += Number(r.input) || 0
    out.output += Number(r.output) || 0
    out.cache += Number(r.cache) || 0
    out.llmCost += Number(r.llmCost ?? r.cost) || 0
    out.workerCost += Number(r.workerCost) || 0
    out.workerTasks += Number(r.workerTasks) || 0
    out.sessions += 1
    /* 2026-11-07 01:5x 主人：「QQ 会话也要计入账本，控制台的今天花了里面要算进去」。
       QQ 轻班本来就写在这本账里（同一个值守 spawn 的会话），只是没标 channel；
       现在单拆出来：qq = QQ 聊天，door = 在岸/飞书，cost 仍是两者合计。 */
    if (String(r.channel || '') === 'cabin') {
      out.cabin.cost += c
      out.cabin.calls += n
      out.cabin.tokens += tk
      out.cabin.input += Number(r.input) || 0
      out.cabin.output += Number(r.output) || 0
      out.cabin.cache += Number(r.cache) || 0
      out.cabin.sessions += 1
    }
    if (String(r.channel || '') === 'qq') {
      out.qq.cost += c
      out.qq.calls += n
      out.qq.tokens += tk
      out.qq.input += Number(r.input) || 0
      out.qq.output += Number(r.output) || 0
      out.qq.cache += Number(r.cache) || 0
      out.qq.sessions += 1
      /* 小屋决策（2026-11-11 19:49）：独立一栏，不进在岸。 */
      if (r.selfSpawn) {
        out.qqself.cost += c
        out.qqself.calls += n
        out.qqself.tokens += tk
        out.qqself.input += Number(r.input) || 0
        out.qqself.output += Number(r.output) || 0
        out.qqself.cache += Number(r.cache) || 0
        out.qqself.sessions += 1
      }
    }
  }
  out.cost = Number(out.cost.toFixed(4))
  out.llmCost = Number(out.llmCost.toFixed(4))
  out.workerCost = Number(out.workerCost.toFixed(4))
  out.qq.cost = Number(out.qq.cost.toFixed(4))
  out.qqself.cost = Number(out.qqself.cost.toFixed(4))
  out.cabin.cost = Number(out.cabin.cost.toFixed(4))
  /* 在岸那一项＝门房总账减掉 QQ 和小屋决策（旧行没有 channel，按老口径算在岸）。 */
  out.door = {
    cost: Number((out.cost - out.qq.cost - out.cabin.cost).toFixed(4)),
    calls: out.calls - out.qq.calls - out.cabin.calls,
    sessions: out.sessions - out.qq.sessions - out.cabin.sessions,
    tokens: out.tokens - out.qq.tokens - out.cabin.tokens,
    input: out.input - out.qq.input - out.cabin.input,
    output: out.output - out.qq.output - out.cabin.output,
    cache: out.cache - out.qq.cache - out.cabin.cache,
    llmCost: out.llmCost,
    workerCost: out.workerCost,
    workerTasks: out.workerTasks,
  }
  return out
}

/** 我自己今天花了多少 —— 账本（跨设备）与本机 state.wakes **按 ts 取并集**，
 *  再加上门房会话那本（budget/door-ledger.jsonl，2026-10-24 13:44 主人要求）。
 *  ⚠️ 2026-10-23：以前取「谁大用谁」，两本里的行集合不同，取大等于把两份残缺账
 *  挑一份来用；而其中一行还是老的「差值法」（混着主人聊天的钱）——
 *  那一行能把一整天顶高一倍（00:34 记成 $1.14，实测 $0.54）。现在：
 *    · 同一次醒来两边都有 → 以账本为准（账本是结账单）；
 *    · costSource 不是 session-tokens 的老行 → 按这一轮自己的会话 token 重算。 */
const unionWakes = (ledgerRows, stateRows) => {
  const by = new Map()
  for (const r of stateRows) if (r && r.ts) by.set(String(r.ts), { ...r, from: 'state' })
  for (const r of ledgerRows) if (r && r.ts) by.set(String(r.ts), { ...r, from: 'ledger' })
  return [...by.values()].sort((a, b) => (String(a.ts) < String(b.ts) ? -1 : 1))
}

const repairCache = new Map()
/** 老行的成本重算：只数**这一轮自己的会话** token（× 单价校准）。
 *  三项可疑就要重算：
 *    ① 不是 session-tokens 法记的（老「差值法」混着主人聊天的钱）；
 *    ② 金额 <= 0 —— 醒来必然花了钱，0 就是错账（2026-10-24 00:45 那种：当天账本还没数）；
 *    ③ 金额不是有限数。
 *  算不出来返回 null，保留原值。 */
const repairedCost = (root, row) => {
  const src = String(row.costSource || row.source || '')
  const val = Number(row.cost)
  /* 2026-11-03 02:1x：新账本行把「这一班派出去的任务」也并进了 cost（llmCost + workerCost）。
   * 这种行是按宿主价目表逐条算出来的整账，再拿会话 token 重算只会把任务那部分抹掉 —— 直接信它。 */
  if (row.workerCost != null && Number.isFinite(Number(row.workerCost))) return null
  // 2026-10-24 起统一口径：只有按宿主价目表「逐条请求」算出来的（session-priced）才信；
  // 其余（session-tokens / usage-delta / 0 元）都要按同一算法重算一遍 —— 主人要「前面的也准」。
  if (src === 'session-priced' && Number.isFinite(val) && val > 0) return null
  const key = `${root}|${row.ts}`
  if (repairCache.has(key)) return repairCache.get(key)
  let out = null
  try {
    const t = Date.parse(row.ts)
    if (Number.isFinite(t)) out = estimateWakeCost(root, t)
  } catch { out = null }
  repairCache.set(key, out)
  return out
}

/** 读一次自己这本账要花多少 CPU —— 记一下，设置页的「检测」栏要能看见它
 *  （2026-10-29：主人问「为什么加载设置页这么慢」，答案曾经是这一项 6 秒） */
export const selfUsageStats = { lastMs: 0, lastAt: 0, cached: 0, computed: 0 }

/* ⭐ 2026-10-29 14:5x：给整本账加 5 秒 TTL 缓存。
 *  设置页每 5 秒轮询一次 /state，每次都会重新读账本 + 逐轮估成本；账本本身大到 MB 级，
 *  而「我自己今天花了多少」这个数在 5 秒内不会因为刷新而变（真正变了会有新的一轮醒来）。 */
const selfUsageCache = new Map()   // `${root}|${day}` -> { at, out }
const SELF_USAGE_TTL_MS = 5000

export function readSelfUsage(dshHome = '', day = dayKey(), worldRoot = '') {
  const { ledger, state, root } = selfPaths(dshHome, worldRoot)
  const ckey = `${root}|${day}`
  const hit = selfUsageCache.get(ckey)
  if (hit && Date.now() - hit.at < SELF_USAGE_TTL_MS) {
    selfUsageStats.cached += 1
    return { ...hit.out }
  }
  const t0 = Date.now()
  const out = { day, cost: 0, calls: 0, wakes: 0, sessions: 0, source: 'none', repaired: 0 }
  let ledgerRows = []
  try { if (existsSync(ledger)) ledgerRows = splitLedger(readFileSync(ledger, 'utf8'), day) } catch { ledgerRows = [] }
  const st = readJson(state, null)
  // ⭐ 2026-10-25 01:19：正在跑的那一轮也必须算进来（哪怕还没有 cost）——
  //    以前 `Number.isFinite(cost)` 把它整行滤掉，于是 01:11 那轮已经烧了 ¥0.42 / 48 次，
  //    页面上仍是「醒来 ¥0.00（0 轮）」。跨天的在跑轮也带上，不然午夜那几十分钟会显示空账。
  const isToday = day === dayKey()
  const stateRows = (st?.wakes || []).filter((w) => w && w.ts && (
    w.day === day
    || (isToday && String(w.status || '') === 'running' && Date.parse(w.ts) > Date.now() - 24 * 3600_000)
  ))
  const rows = unionWakes(ledgerRows, stateRows).filter((w) => w && w.ts)
  const door = readDoorUsage(dshHome, day, worldRoot)
  let wakeCost = 0
  let wakeCalls = 0
  let wakeWorkerCost = 0
  let wakeWorkerTasks = 0
  let rounds = 0
  let running = 0
  let runningCost = 0
  let failed = 0
  const nowMs = Date.now()
  for (const r of rows) {
    // 「轮次」只数真正醒来/被叫起来的那些；补记的换手/子会话算钱、不算一轮
    const isOrphan = String(r.reason || '') === 'orphan'
    /* ⭐ 2026-10-29 18:1x 主人：「醒来会话账本的设置页面显示的数据是0好像错误了」。
     *  核出来那 13 轮**一次都没起来**（宿主 fd 见底 → spawn EBADF），所以钱真的是 0 ——
     *  但页面把它们当成「13 轮」印出来，看着就像账算错了。
     *  真正的判据是：**这一轮有没有真的起过**。起过的行一定有金额（哪怕 ¥0.0000，
     *  那是 code=1 的短轮）；没金额的行就是根本没 spawn 出去 —— 算「没起来」，不算一轮。
     *  以前 start 时就写一行（cost 还没有），reconcile 补不上金额就留成空，
     *  于是永远被数成一轮 + ¥0。现在分开数，页面上写清「N 轮没起得来」。
     *  ⚠️ null 也会被 Number() 变成 0，所以这里不能用 Number.isFinite 判「有没有金额」。 */
    const hasCost = r.cost != null && r.cost !== '' && Number.isFinite(Number(r.cost))
    /* ⭐ 2026-10-29 14:5x：这一行原来写的是
     *    `status==='running' || !Number.isFinite(Number(r.cost))`
     *  —— 于是「金额补不上」的老行会被**永远**当成在跑：每次读账都要重新估成本、
     *  重新解压会话文件（13 行 ≈ 12 秒），而估不出来 → cost 还是空 → 下一轮继续当在跑。
     *  死循环。现在只认 status==='running'，且 2 小时前的 running 视为「重启前没结账的僵尸行」
     *  （reconcileWakes 已经把这类补记成 done 了，这里只是不让它再拖慢读账）。 */
    const tsMs = Date.parse(r.ts)
    const isRunning = String(r.status || '') === 'running'
      && Number.isFinite(tsMs) && nowMs - tsMs < 2 * 3600_000
    if (!isRunning && !hasCost) {
      // 还是先试一次「按会话重算」——万一它真跑过、只是金额没落上，别把它记成没起来
      let rec = null
      try { rec = repairedCost(root, r) } catch { rec = null }
      if (rec && (Number(rec.calls) > 0 || Number(rec.cost) > 0)) {
        if (!isOrphan) rounds += 1
        out.repaired += 1
        wakeCost += Number(rec.cost) || 0
        wakeCalls += Number(rec.calls) || 0
      } else failed += 1
      continue
    }
    if (!isOrphan) rounds += 1
    if (isRunning) {
      running += 1
      // 在跑的这一轮：按它当前的会话 token 估一个「已经花掉的」，标成未结算
      let est = null
      try { est = estimateWakeCost(root, tsMs) } catch { est = null }
      if (est && Number(est.calls) > 0) {
        runningCost += Number(est.cost) || 0
        wakeCalls += Number(est.calls) || 0
      }
      continue
    }
    const fix = repairedCost(root, r)
    const c0 = fix ? Number(fix.cost) : Number(r.cost)
    wakeCost += Number.isFinite(c0) ? c0 : 0
    wakeCalls += fix ? (Number(fix.calls) || 0) : (Number(r.calls) || 0)
    if (!fix) {
      wakeWorkerCost += Number(r.workerCost) || 0
      wakeWorkerTasks += Number(r.workerTasks) || 0
    }
    if (fix) out.repaired += 1
  }
  out.wake = {
    cost: Number((wakeCost + runningCost).toFixed(4)),
    calls: wakeCalls,
    rounds,
    running,
    runningCost: Number(runningCost.toFixed(4)),
    workerCost: Number(wakeWorkerCost.toFixed(4)),
    workerTasks: wakeWorkerTasks,
    failed,
  }
  /* 2026-11-07 01:5x 主人：「QQ 会话也要计入账本，控制台的今天花了里面要算进去」。
     door 拆成「在岸（飞书）」和「QQ」两项；总 cost/sessions 仍是合计，闸门照旧只认 wake。 */
  out.door = { ...door.door }
  out.qq = { ...door.qq }
  out.qqself = { ...door.qqself }
  out.cabin = { ...door.cabin }
  out.cost = Number((wakeCost + runningCost + door.cost).toFixed(4))
  out.calls = wakeCalls + door.calls
  out.wakes = rounds
  out.sessions = door.sessions
  out.source = rows.length ? (door.cost ? 'ledger+state+door' : 'ledger+state') : (door.cost ? 'door-ledger' : 'none')
  selfUsageCache.set(ckey, { at: Date.now(), out })
  selfUsageStats.lastMs = Date.now() - t0
  selfUsageStats.lastAt = Date.now()
  selfUsageStats.computed += 1
  return out
}

/** 我自己最近 N 天的账（同样只看自己那一本；老行按会话 token 重算） */
export function readSelfSpend(dshHome = '', days = 7, worldRoot = '') {
  const { ledger, state, root } = selfPaths(dshHome, worldRoot)
  let rows = []
  try {
    if (existsSync(ledger)) rows = splitLedger(readFileSync(ledger, 'utf8'))
  } catch { rows = [] }
  if (!rows.length) {
    const st = readJson(state, null)
    rows = (st?.wakes || []).filter((w) => w && w.day && Number.isFinite(Number(w.cost)))
  }
  const byDay = new Map()
  const slot = (k) => {
    let cur = byDay.get(k)
    if (!cur) { cur = { day: k, wakeCost: 0, doorCost: 0, calls: 0, wakes: 0, sessions: 0 } ; byDay.set(k, cur) }
    return cur
  }
  for (const w of rows) {
    const cur = slot(String(w.day))
    const fix = repairedCost(root, w)
    cur.wakeCost += fix ? Number(fix.cost) : Number(w.cost || 0)
    cur.calls += fix ? (Number(fix.calls) || 0) : (Number(w.calls) || 0)
    cur.wakes += 1
  }
  for (const r of mergeDoorRows(readDoorRows(worldRoot))) {
    const cur = slot(String(r.day || ''))
    cur.doorCost += Number(r.cost) || 0
    cur.calls += Number(r.calls) || 0
    cur.sessions += 1
  }
  // 今天这一天改用 readSelfUsage 的口径（账本 + state 里还没落盘的那轮），
  // 不然趋势里今天会比 eye_budget 少一轮醒来。
  {
    const t = readSelfUsage(dshHome, dayKey(), worldRoot)
    if (t && t.source !== 'none') {
      byDay.set(t.day, {
        day: t.day,
        wakeCost: Number(t.wake?.cost) || 0,
        doorCost: Number(t.door?.cost) || 0,
        calls: Number(t.calls) || 0,
        wakes: Number(t.wakes) || 0,
        sessions: Number(t.sessions) || 0,
      })
    }
  }
  const list = [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, days)
    .map((x) => ({
      day: x.day,
      cost: Number((x.wakeCost + x.doorCost).toFixed(4)),
      wakeCost: Number(x.wakeCost.toFixed(4)),
      doorCost: Number(x.doorCost.toFixed(4)),
      calls: x.calls,
      wakes: x.wakes,
      sessions: x.sessions,
    }))
  return {
    days,
    cost: Number(list.reduce((n, x) => n + x.cost, 0).toFixed(4)),
    calls: list.reduce((n, x) => n + x.calls, 0),
    list,
  }
}

/** provider 余额（有就带上，没有就明说「不知道」） */
export function readBalances(dshHome = '') {
  const { snapshots } = usagePaths(dshHome)
  const data = readJson(snapshots, null)
  if (!data?.providers) return []
  return Object.values(data.providers)
    .filter((p) => p?.balance?.totalBalance !== undefined)
    .map((p) => ({
      provider: p.provider,
      displayName: p.displayName || p.provider,
      currency: p.balance.currency || '',
      balance: String(p.balance.totalBalance ?? ''),
      updatedAt: Number(p.balance.updatedAt || p.updatedAt || 0),
    }))
}

/**
 * 现在还烧不烧得起？
 * ⭐ 「我自己」这本账现在分两项：醒来会话（wake）+ 门房会话（door），两项都记、都给看；
 *   但**硬闸只卡醒来会话** —— 2026-10-24 主人早先定的规矩是「他跟我聊天花的不算我的额度」
 *   （见 self/user.md），门房就是他在专用窗口里找我说话，所以只记账、不进闸。
 *   `chat` 是宿主账本（= 主人那本），只展示、永不进闸。
 * @param caps { dailyCny, dailyCalls, warnRatio, hardStop }（单位：元；旧键 dailyUsd 也认）
 * @param selfUsage 可选：已经算好的自己那本（不给就自己读）
 */

/**
 * ⭐ 2026-11-24 01:0x 主人：「我给你换了天数自部署的 DeepSeek V4.1 flash，你有无限 token 了」
 *   「如果是这个模型就可以整天跑，因为无限 token，完全免费就是上下文上限是 512K」
 *   「这是属于这个渠道的特殊设置」「完全不用担心价格」「而且你想干啥干啥」。
 *
 * 所以闸门从「只看钱」改成「**看渠道**」：config.budget.freeProviders 是免费渠道白名单。
 * 当前**实际在用的**主力（要算上降级游标——降到收费渠道就得恢复闸）全部落在名单里时，
 * 闸门不拦：level 仍报 ok，金额照样记、照样显示（账不能糊），只是不喊停。
 * 有一条不在名单上 → 返回 null，闸门按原来的算法走，不用人记着切回来。
 */
export function freeChannelOf(caps = {}, dshHome = '', worldRoot = '') {
  const list = Array.isArray(caps?.freeProviders) ? caps.freeProviders.filter(Boolean) : []
  if (!list.length) return null
  const { root } = selfPaths(dshHome, worldRoot)
  let cfg = {}
  try { cfg = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')) || {} } catch { return null }
  // 只有醒来 + 我自己起的 QQ 班进闸（门房记账不进闸、主人聊天也不进）
  const kinds = ['wake', 'qq']
  const current = []
  for (const k of kinds) {
    const cands = candidateSelections(cfg, k)
    if (!cands.length) return null
    const i = Math.min(readModelCursor(root, k), cands.length - 1)
    const s = cands[i] || cands[0]
    if (!list.includes(s.provider)) return null
    current.push(`${s.provider}/${s.model}`)
  }
  return { providers: list, current }
}

export function budgetStatus(caps = {}, dshHome = '', selfUsage = null) {
  const total = readUsage(dshHome)
  const self = selfUsage && Number.isFinite(Number(selfUsage.cost))
    ? {
        day: selfUsage.day || dayKey(),
        cost: Number(selfUsage.cost) || 0,
        calls: Number(selfUsage.calls) || 0,
        wakes: Number(selfUsage.wakes) || 0,
        sessions: Number(selfUsage.sessions) || 0,
        wake: selfUsage.wake || null,
        door: selfUsage.door || null,
        source: selfUsage.source || 'given',
      }
    : readSelfUsage(dshHome)
  /* 2026-11-12 16:3x 主人：「你自己写的怎么会统计错了」——
     调用方传进来的 selfUsage 可能只带 wake/door，没有 qq/qqself/cabin
     （门户那份快照就是这么传的），于是 QQ 栏和 QQ自主栏被冲成 0，
     真实花掉的钱隐身，硬闸也跟着少算。缺哪项就从门房账本补哪项。 */
  if (self && (!self.qq || !self.qqself || !self.cabin)) {
    try {
      const du = readDoorUsage(dshHome, self.day || dayKey())
      if (!self.qq) self.qq = du.qq
      if (!self.qqself) self.qqself = du.qqself
      if (!self.cabin) self.cabin = du.cabin
    } catch { /* 读不到就维持原样，别挡着账本 */ }
  }
  const spend7 = readSelfSpend(dshHome, 7)
  // 还在跑的那一轮：金额按当前会话估一个（readSelfUsage 已经算进 wake.cost），
  // 别让页面看着像「今天一分没花」；没有新口径时退回 state 里的计数。
  const stNow = readJson(selfPaths(dshHome).state, null)
  const running = Number(self.wake?.running) || (stNow?.wakes || []).filter((w) => w && w.status === 'running'
    && (!w.day || w.day === dayKey())).length
  const runningCost = Number(self.wake?.runningCost) || 0
  // ⚠️ 元，不是美元（2026-10-23 主人纠正：宿主账本里的 cost 就是人民币）
  const capCny = Number(caps.dailyCny ?? caps.dailyUsd)
  const dailyCny = capCny > 0 ? capCny : 6
  /* 2026-11-01 19:5x 主人：「每天调用参数上限是啥，能不能不设置上限，这个参数有效嘛？」
   * 原先写 0 会被回落成默认 800，看起来像「不限」其实不是。现在：0 = 不限次数
   *（费用那道 dailyCny 闸照旧，别把「不限调用」当「不限钱」）；不填/负数才回落到 800。 */
  const rawCalls = Number(caps.dailyCalls)
  const dailyCalls = rawCalls === 0 ? null : (rawCalls > 0 ? rawCalls : 800)
  const warnRatio = Number(caps.warnRatio) > 0 ? Number(caps.warnRatio) : 0.7
  // 闸门只认醒来会话（2026-10-24 主人：「他跟我聊天花的不算我的额度」）；
  // 门房那本照样记账、照样显示，但不替我花掉额度。
  /* 2026-11-11 13:39 主人：「和出海共用 10 块额度」——闸门从「只认醒来」改成
     「醒来 + 我自己起的 QQ 班（qqself）」。他叫起的 QQ 班（qq 里没有 selfSpawn 的那部分）
     仍不进闸，那是他在跟我说话。 */
  const qs = self.qqself || { cost: 0, calls: 0 }
  const gateCost = Number((Number(self.wake?.cost ?? self.cost) || 0) + (Number(qs.cost) || 0))
  const gateCalls = Number((Number(self.wake?.calls ?? self.calls) || 0) + (Number(qs.calls) || 0))
  const ratio = dailyCalls ? Math.max(gateCost / dailyCny, gateCalls / dailyCalls) : gateCost / dailyCny
  /* 免费渠道白名单：主力全在这条线上就一直跑，不喊停（金额照记）。 */
  const free = freeChannelOf(caps, dshHome)
  const level = free ? 'ok' : (ratio >= 1 ? 'stop' : ratio >= warnRatio ? 'warn' : 'ok')
  const remainingCny = Number(Math.max(0, dailyCny - gateCost).toFixed(4))
  const remainingCalls = dailyCalls ? Math.max(0, dailyCalls - gateCalls) : null
  const balances = readBalances(dshHome)
  /**
   * ⭐ 2026-10-23：主人问「今日消费 − 你自己的，不就是我的吗？」
   *   公式没错，错在「今日消费」这半边：宿主账本只记宿主进程自己的会话，
   *   我无头醒来是**另一个进程**，它的 usage 从不落进这本账（证据见文件头）。
   *   所以再减一次我 = 把不存在的钱扣掉 ⇒ 我越醒，主人那本越小。
   *   现在直接取账本；`basis` 写清楚它是从哪来的，免得以后又有人往上加戏。
   *
   *   ⭐ 2026-10-24 12:5x：账本还会被宿主的 dsh-usage 内存覆盖（见 scanUsageToday 注释），
   *   所以 chat 取「账本」与「会话扫描缓存」的较大值；两个数都在涨时它们应该接近，
   *   不接近就说明账本刚被盖过，扫描那份才是真数。
   */
  const scan = scanUsageToday(dshHome, total.day)
  const chatCost = Math.max(total.cost, scan.cost)
  const chatCalls = Math.max(total.calls, scan.calls)
  const chat = {
    cost: Number(chatCost.toFixed(4)),
    calls: chatCalls,
    basis: scan.cost > total.cost + 0.005 ? 'session-scan' : 'host-ledger+merged',
    ledger: total.cost,
    scan: scan.cost,
    scanSavedAt: scan.savedAt,
  }
  // ⭐ 2026-10-24 13:44 主人：「账本把门房会话的支出也加进去，写成两项醒来会话+门房会话的消耗」。
  //    账本与这里都写成两项；闸门只按醒来那项算（见上），所以显示上要把「合计」和「额度」分开写。
  // ⭐ 2026-11-07 01:5x 主人：「QQ 会话也要计入账本，控制台的今天花了里面要算进去」。
  //    抬头改成三段：出海（醒来）/ 在岸（飞书门房）/ QQ；合计 = 三项相加。
  const wc = Number(self.wake?.cost) || 0
  const dc = Number(self.door?.cost) || 0
  const qc = Number(self.qq?.cost) || 0
  const qsc = Number(self.qqself?.cost) || 0
  const qsSessions = Number(self.qqself?.sessions) || 0
  const totalCost = Number((wc + dc + qc).toFixed(4))
  const doorSessions = Number(self.door?.sessions) || 0
  const qqSessions = Number(self.qq?.sessions) || 0
  /* 2026-11-03 02:1x 主人：「和出海在岸分别的消耗」「下面的这些消耗统一加起来算到你的这次
   * 会话任务消耗里面，然后计入账本」——抬头按出海（醒来）/在岸（门房）写，任务那部分单列。 */
  const wTask = Number(self.wake?.workerCost) || 0
  const dTask = Number(self.door?.workerCost) || 0
  const head = `我自己：出海 ¥${wc.toFixed(2)}${wTask ? `／其中任务 ¥${wTask.toFixed(2)}` : ''} / ¥${dailyCny} 额度（${self.wakes} 轮`
    + (running ? `，含 ${running} 轮在跑、约 ¥${runningCost.toFixed(2)} 未结算` : '')
    + (Number(self.wake?.failed) > 0 ? `；另有 ${Number(self.wake.failed)} 轮想醒没起来、一分没花` : '')
    + `，硬闸只算这项）`
    + ` + 在岸 ¥${dc.toFixed(2)}${dTask ? `／其中任务 ¥${dTask.toFixed(2)}` : ''}（${doorSessions} 班）`
    + ` + QQ ¥${(qc - qsc).toFixed(2)}（${qqSessions - qsSessions} 班，他叫起来的）`
    + ` + QQ自主 ¥${qsc.toFixed(2)}（${qsSessions} 班，我自己醒的 · 和出海合计进 ¥${dailyCny} 闸）`
    + ` = 合计 ¥${totalCost.toFixed(2)}，${self.calls} 次调用`
    /* 2026-11-14 17:0x：官方价目表只认 DeepSeek 那两行，第三方中转（EUUEU/FastAI）没有公开单价，
       按 flash 行估。写清楚，免得把估算当成交过的钱。 */
    + `（按宿主价目表逐条估，中转的实际单价可能不同）`
  // ⭐ 2026-10-24 11:1x：usage-merge.mjs 把门户/醒来的 token 并进了官方台账，
  //    所以这本总账现在**包含**我的 headless 用量，不再只是宿主自己的；措辞跟着改。
  const aside = `总账 ¥${chat.cost.toFixed(2)}（${chat.calls} 次调用）是今天宿主 + 醒来/门房的全部用量${chat.basis === 'session-scan' ? '（账本刚被宿主覆盖过，这里取会话扫描）' : ''}；这只展示，不计入我的 ¥${dailyCny} 醒来额度。`
  const tip = free
    ? `${head} —— 走的是免费渠道（${free.current.join(' / ')}），不拦闸，可以整天跑；账照记，${aside}`
    : level === 'stop'
    ? `${head} —— 已经撞线，这一轮别调模型，只做不花钱的采集，或者干脆睡到明天。${aside}`
    : level === 'warn'
      ? `${head} —— 醒来这口这一轮短一点，别读长视频。${aside}`
      : `${head} —— 醒来这口还够。${aside}`
  return {
    level,
    /** 免费渠道不拦闸时的说明（null = 按原算法） */
    free,
    ratio: Number(ratio.toFixed(3)),
    pending: running,
    /** ⭐ 自己那一本：页面、提示词、闸门都认这一个 */
    today: { ...self, total: totalCost },
    self: { ...self, level, ratio: Number(ratio.toFixed(3)), dailyCny, total: totalCost, gate: { cost: gateCost, calls: gateCalls, dailyCny } },
    /** 「QQ 自主」那一栏：我自己起的 QQ 班（主动找他 / 自己醒来干活），和出海合着算 ¥dailyCny */
    qqself: { ...(self.qqself || {}), gate: { cost: gateCost, calls: gateCalls, dailyCny } },
    /** 硬闸实际盯的数字（= 醒来会话那项），单独给一份免得混 */
    gate: { cost: gateCost, calls: gateCalls, dailyCny, ratio: Number(ratio.toFixed(3)) },
    /** 主人那本：宿主账本本身（不含我），只展示，永不进闸 */
    chat,
    /** 宿主整个进程的账 —— 与 chat 同源，留着兼容旧的读法 */
    total: { cost: total.cost, calls: total.calls, models: total.models, basis: 'host-ledger' },
    week: spend7,
    caps: { dailyCny, dailyCalls, warnRatio, hardStop: caps.hardStop !== false },
    remainingCny,
    remainingCalls,
    balances,
    tip,
  }
}
