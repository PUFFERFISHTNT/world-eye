/**
 * lib/price.mjs —— 按宿主自己的价目表给 token 定价（人民币）
 * ============================================================================
 * 2026-10-24 主人：「这种算法要准，而且要保证正确，前面的如果用这个算法也能算准」。
 *
 * 宿主账本（`~/.dsh/dsh-usage/usage-ledger.json`）里的 cost 是
 * `@linxin666/dsh-usage` 这个插件算的，算法在它的
 * `src/core/pricing.ts`：**DeepSeek 官方价目表 + 峰谷时钟**，
 * 每条请求按它自己跑的那个时段（北京时间）计价。我们不再用拟合单价。
 *
 *   deepseek-flash（V4.1-Flash），元 / 百万 token：
 *     cacheHit  谷 0.02   峰 0.04
 *     inputMiss 谷 1.0    峰 2.0
 *     output    谷 4.0    峰 8.0
 *   deepseek-v4-pro（2026-09-14 12:00 北京之前才按自己的价，之后并到 flash 行）：
 *     cacheHit  0.15 / 0.3    inputMiss 4.5 / 9.0    output 13.5 / 27.0
 *
 * 峰时 = 北京时间**周一到周五** 09:00–12:00 与 14:00–18:00，**且当天不是法定节假日**；
 * 其余时段（含周末、节假日整天）按谷时半价。节假日不是能推出来的（国务院每年发），
 * 所以直接读那个插件自带的表；表里没有的年份按「没有节假日」算 —— 与它文档里的
 * 默认口径一致（宁可高估，不低估）。
 *
 * 一句话：**同一个算法，同一张价目表，按每条请求的时间定价**，所以算出来的数
 * 跟宿主账本记的是同一个口径（见 scripts/check-price.mjs 的对照）。
 * ============================================================================
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const BEIJING_OFFSET_MS = 8 * 3_600_000
/** 北京时间的峰时段（分钟数，左闭右开） */
const PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]]
/** [谷时, 峰时]，元 / 百万 token */
const FLASH = { cacheHit: [0.02, 0.04], inputMiss: [1.0, 2.0], output: [4.0, 8.0] }
const PRO = { cacheHit: [0.15, 0.3], inputMiss: [4.5, 9.0], output: [13.5, 27.0] }
/** deepseek-v4-pro 从这一刻起由 V4.1-Flash 承接、按 flash 行计费 */
const PRO_FOLDED_AT_MS = Date.UTC(2026, 8, 14, 4, 0)

const dayOf = (ms) => {
  const d = new Date(ms + BEIJING_OFFSET_MS)
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${d.getUTCFullYear()}-${m}-${day}`
}

/** 那个插件自带的节假日表（读源码里的日期字符串；找不到就当没有节假日） */
let holidayCache = null
export function holidays() {
  if (holidayCache) return holidayCache
  const cands = [
    join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', '@linxin666', 'dsh-usage', 'src', 'core', 'holidays.ts'),
    join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', '@linxin666', 'dsh-usage', 'lib', 'index.js'),
  ]
  const out = new Set()
  for (const p of cands) {
    try {
      if (!existsSync(p)) continue
      const text = readFileSync(p, 'utf8')
      for (const m of text.matchAll(/"(\d{4}-\d{2}-\d{2})"/g)) out.add(m[1])
      if (out.size) break
    } catch { /* 读不到就换下一个 */ }
  }
  holidayCache = out
  return out
}

/** 这一刻是不是峰时（北京时间；周末/节假日整天谷时） */
export function isPeak(atMs, cal = holidays()) {
  const d = new Date(atMs + BEIJING_OFFSET_MS)
  const weekday = d.getUTCDay()
  if (weekday < 1 || weekday > 5) return false
  if (cal.has(dayOf(atMs))) return false
  const minute = d.getUTCHours() * 60 + d.getUTCMinutes()
  return PEAK_WINDOWS.some(([from, to]) => minute >= from && minute < to)
}

const priceFor = (model, atMs) => (String(model || '').includes('v4-pro') && atMs < PRO_FOLDED_AT_MS ? PRO : FLASH)

/**
 * 一次请求的钱（元），与宿主的算法逐字一致：
 *   (cacheRead × cacheHit + (input + cacheWrite) × inputMiss + output × output) / 1e6
 * 四舍五入到 1e-6（账本就是这么记的）。
 */
export function spendOf(tokens = {}, atMs = Date.now(), model = 'deepseek-flash', cal = holidays()) {
  const price = priceFor(model, atMs)
  const col = isPeak(atMs, cal) ? 1 : 0
  const spend = ((Number(tokens.cacheReadTokens) || 0) * price.cacheHit[col]
    + ((Number(tokens.inputTokens) || 0) + (Number(tokens.cacheWriteTokens) || 0)) * price.inputMiss[col]
    + (Number(tokens.outputTokens) || 0) * price.output[col]) / 1e6
  return Math.round(spend * 1e6) / 1e6
}

/**
 * 这条路要不要钱？
 *
 * ⭐ 2026-11-14 16:5x 主人：「不是，你这个出海账本显示是错的啊」—— 根因就在这段旧逻辑。
 *    旧做法：去宿主账本里看「最近 8 天这个 provider+model 记过 token、却一分钱没记」⇒ 判免费。
 *    可宿主的 @linxin666/dsh-usage 只给 DeepSeek 家族定价（pricing.ts 原话：
 *    `ids from other providers never reach this function`）—— 第三方中转（EUUEU、FastAI）
 *    在它那本账里永远是 0 元。于是 EUUEU 跑的那几轮出海/在岸全被当成免费，整本账抹成 0：
 *    今天 4 轮出海 875 次调用、2.4 亿 token，账上 ¥0.00，按官方 flash 价其实是 ¥16.30。
 *
 *    现在反过来：**只有白名单里的路线才算免费**（自己的卡、免费反代、预付的 token plan），
 *    别的路线一律按价目表算；不知道单价的中转按 flash 行估（不知道时宁可高估）。
 *    以后加免费路线往 FREE_ROUTES 补一行 —— 漏补的后果是多记一笔、看得见，
 *    不会像旧逻辑那样把花钱的路线静默记成 0。
 */
const FREE_ROUTES = [
  [/^iluvatar-dsv41(-direct|-sub2api)?$/, /^dsv41$/],   // 天数自建 V4.1（自己的卡，不花现金）；-sub2api 是同一台机器的腾讯云反代，2026-11-29 补
  [/^qwen38$/, /^qwen38$/],                    // 天数自建 Qwen3.8
  [/^glm53$/, /^glm53$/],                      // 天数自建 GLM-5.3
  [/^workbuddy$/, /^(?:hy4free|deepseek-v4\.1-flash)$/],   // WorkBuddy 免费反代（hy4free；2026-12-07 起三车道用的 deepseek-v4.1-flash 也是 free 档，实测 credit 0，见 toolbook §45）
  [/^zhipu-glm$/, /^glm-4(\.5)?-flash$/],      // 智谱免费档
  [/aliyun-token-plan/, /.*/],                 // 预付的 token plan（钱已经付过了）
]

export function routeBilled(provider, model) {
  const p = String(provider || '')
  const m = String(model || '')
  if (!p) return true
  return !FREE_ROUTES.some(([rp, rm]) => rp.test(p) && rm.test(m))
}

/** 给页面/提示词看的价目表快照（同一张表，别处不用再硬编码） */
export const PRICE_BOOK = { flash: FLASH, pro: PRO, peakWindows: PEAK_WINDOWS, beijingOffsetMs: BEIJING_OFFSET_MS }
