/**
 * lib/dream-billing.mjs —— Dream 的逐条 token 账（2026-11-02 01:0x）
 * ============================================================================
 * 为什么单独一本：主人 2026-11-02 00:5x「dream单独要有一个计费窗口统计」。
 * 模板收链是本地拼的，0 token；只有开润色才真的调模型。所以这里记的是
 * **每一次润色调用**的账：谁（模型）、多少 token、按什么价、花了多少、是不是试跑。
 *
 * 计价口径（主人 2026-11-02 00:5x 定）：
 *   · GLM 模型 → 免费，¥0（token 照记，账上写「free」）；
 *   · DeepSeek → 按宿主同一张价目表（lib/price.mjs）计费，峰谷价随调用时刻；
 *   · 其它模型 → 不猜，cny=null、标「未定价」。
 * 也可以在 config.json 的 `dream.prices` 里显式覆盖某模型（元 / 百万 token）：
 *   "dream": { "prices": { "some-model": [0.5, 1.0] } }
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spendOf } from './price.mjs'

/** 显式价目（元 / 百万 token，[输入, 输出]）优先于按模型名分类。 */
export const DEFAULT_PRICES = {}

export const billingPath = (root) => join(root, 'state', 'dream-billing.jsonl')

const isGlm = (model) => /glm/i.test(String(model || ''))
const isDeepseek = (model) => /deepseek/i.test(String(model || ''))

/** 这条模型怎么计价：{ kind: 'free'|'deepseek'|'table'|'unknown', input, output, priced } */
export function dreamPrice(model, prices = {}) {
  const key = String(model || '').toLowerCase().trim()
  const table = { ...DEFAULT_PRICES, ...(prices || {}) }
  const hit = table[key]
  if (Array.isArray(hit) && hit.length >= 2) {
    return { kind: 'table', input: Number(hit[0]) || 0, output: Number(hit[1]) || 0, priced: true }
  }
  if (isGlm(key)) return { kind: 'free', input: 0, output: 0, priced: true }
  if (isDeepseek(key)) return { kind: 'deepseek', input: null, output: null, priced: true }
  return { kind: 'unknown', input: 0, output: 0, priced: false }
}

export function priceDreamTokens({ model, promptTokens = 0, completionTokens = 0, at = Date.now() } = {}, prices = {}) {
  const p = dreamPrice(model, prices)
  if (!p.priced) return null
  if (p.kind === 'free') return 0
  if (p.kind === 'deepseek') {
    /* 与宿主的醒来账同一张表、同一套峰谷时钟：输入按 inputMiss、输出按 output。 */
    return spendOf({ inputTokens: Number(promptTokens) || 0, outputTokens: Number(completionTokens) || 0 }, Number(at) || Date.now(), String(model))
  }
  const cny = (Number(promptTokens) || 0) * p.input / 1e6 + (Number(completionTokens) || 0) * p.output / 1e6
  return Math.round(cny * 1e6) / 1e6
}

/**
 * 记一条润色调用。返回落盘的那一行。
 * 调用方给 usage（promptTokens/completionTokens）；cny 不传就按上面的口径算。
 */
export function recordDreamBilling(root, row = {}, { prices = {} } = {}) {
  const promptTokens = Math.max(0, Number(row.promptTokens) || 0)
  const completionTokens = Math.max(0, Number(row.completionTokens) || 0)
  const totalTokens = Math.max(0, Number(row.totalTokens) || 0) || promptTokens + completionTokens
  const at = row.at || new Date().toISOString()
  const kind = dreamPrice(row.model || row.requestedModel, prices).kind
  const cny = row.cny === null || row.cny === undefined
    ? priceDreamTokens({ model: row.model || row.requestedModel, promptTokens, completionTokens, at: Date.parse(at) || Date.now() }, prices)
    : Number(row.cny)
  const line = {
    at,
    planId: row.planId || '',
    batch: Number(row.batch) || 0,
    key: row.key || '',
    requestedModel: row.requestedModel || '',
    model: row.model || row.requestedModel || '',
    /* 2026-11-02 01:3x：4.5 优先、失败降 4 的痕迹。tried 是这次真试过的模型（按顺序），
       fallback=true 表示这次是降级跑成的。旧账没有这两个字段，读的时候按空处理。 */
    tried: Array.isArray(row.tried) ? row.tried.map(String) : [],
    fallback: Boolean(row.fallback),
    billing: kind,
    dry: Boolean(row.dry),
    ok: row.ok !== false,
    promptTokens,
    completionTokens,
    totalTokens,
    cny: Number.isFinite(cny) ? cny : null,
    priced: cny !== null,
    ms: Math.max(0, Number(row.ms) || 0),
    error: row.error ? String(row.error).slice(0, 200) : '',
  }
  const file = billingPath(root)
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${JSON.stringify(line)}\n`)
  return line
}

/** 读回来（坏行跳过，不抛）。 */
export function readDreamBilling(root) {
  const file = billingPath(root)
  if (!existsSync(file)) return []
  const out = []
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const s = raw.trim()
    if (!s) continue
    try {
      const j = JSON.parse(s)
      if (j && j.at) out.push(j)
    } catch { /* 坏行跳过 */ }
  }
  return out
}

/** 合计：调用数、token、已知价目合计、未定价条数、试跑条数、免费条数。 */
export function summarizeDreamBilling(rows = []) {
  const sum = {
    calls: 0, dryCalls: 0, failed: 0, freeCalls: 0,
    promptTokens: 0, completionTokens: 0, totalTokens: 0,
    cny: 0, priced: 0, unpriced: 0,
  }
  for (const r of rows) {
    sum.calls += 1
    if (r.dry) sum.dryCalls += 1
    if (r.ok === false) sum.failed += 1
    if (r.billing === 'free') sum.freeCalls += 1
    sum.promptTokens += Number(r.promptTokens) || 0
    sum.completionTokens += Number(r.completionTokens) || 0
    sum.totalTokens += Number(r.totalTokens) || 0
    if (r.cny !== null && r.cny !== undefined && Number.isFinite(Number(r.cny))) {
      sum.cny += Number(r.cny); sum.priced += 1
    } else sum.unpriced += 1
  }
  sum.cny = Math.round(sum.cny * 1e6) / 1e6
  return sum
}
