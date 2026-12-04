/**
 * lib/dream-polish.mjs —— Dream 收链的「润色」开关（2026-11-02 00:3x）
 * ============================================================================
 * 默认关。为什么：模板已经能读（「键：最新一句」），润色只是把版本链读成更像人话的
 * 一句现状。价目表见 lib/dream-billing.mjs（GLM Flash 当前免费），每次调用都记 token。
 *
 * 走本机 model-relay（127.0.0.1:8899，OpenAI 兼容），不直连外部 key；
 * 失败/超时就返回 { ok:false, usage:null }，调用方退回模板 —— 润色永远不能挡住写库。
 * ============================================================================
 */
const ENDPOINT = process.env.WORLD_EYE_POLISH_ENDPOINT || 'http://127.0.0.1:8899/v1/chat/completions'

export const polishPrompt = (payload) => [
  {
    role: 'system',
    content: '你是汐，在整理自己的记忆。把一条事实的版本链写成一句「现在是什么」：中文、≤60 字、保留数字/专有名词/日期，不编造、不评价、不写「通过这次」「总之」。只输出这一句话本身：不要引号，不要以日期开头，不要复述事实键，不要加任何前缀。',
  },
  {
    role: 'user',
    content: `事实键（只用来理解上下文，不要写进结果）：${String(payload?.gist || '').split('：')[0]}\n最近的版本：\n${String(payload?.detail || '')
      .split('\n').filter((l) => l.startsWith('- ')).slice(-5).join('\n')}`,
  },
]

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 模型偶尔会复述事实键/日期前缀；剥掉，避免「键：日期 · 键：结论」这种双前缀。 */
export function cleanGist(text, key) {
  let t = String(text || '').trim().replace(/\s+/g, ' ')
  const full = String(key || '').split('：')[0].trim()
  const tail = full.split('.').pop()
  t = t.replace(/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2})?\s*[·:：\-]?\s*/, '')
  t = t.replace(/^事实键\s*[:：]\s*/, '')
  if (full) t = t.replace(new RegExp(`^${escapeRe(full)}\s*[:：]\s*`), '')
  if (tail && tail !== full) t = t.replace(new RegExp(`^${escapeRe(tail)}\s*[:：]\s*`), '')
  return t.trim()
}

/** 从 OpenAI 兼容响应里取 usage；有些上游只给 total，就不硬拆。 */
function tokensOf(j) {
  const u = j?.usage || {}
  const prompt = Number(u.prompt_tokens ?? u.input_tokens)
  const completion = Number(u.completion_tokens ?? u.output_tokens)
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null
  const p = Number.isFinite(prompt) ? prompt : 0
  const c = Number.isFinite(completion) ? completion : 0
  return { promptTokens: p, completionTokens: c, totalTokens: Number(u.total_tokens) || p + c }
}

/** 2026-11-02 01:3x 主人：「优先用 4.5，不行切到 4，4.5 行了再切回去。」
 *  所以这里**不记住**上一次失败过 —— 每次调用都从链头开始试，4.5 恢复就自动用回 4.5；
 *  只有这一次 4.5 失败（HTTP/超时/空结果）才往后退一级。tried 落进账本，能看出降没降级。 */
export const POLISH_MODELS = ['glm-4.5-flash', 'glm-4-flash']

async function attempt(payload, model, timeoutMs) {
  const t0 = Date.now()
  const out = (extra) => ({ ok: false, model, ms: Date.now() - t0, usage: null, ...extra })
  try {
    const r = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, temperature: 0.2, max_tokens: 700, messages: polishPrompt(payload) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!r.ok) return out({ error: `HTTP ${r.status}` })
    const j = await r.json()
    const usage = tokensOf(j)
    const usedModel = String(j?.model || model)
    const text = String(j?.choices?.[0]?.message?.content || '').trim()
      .replace(/^["「『]|["」』]$/g, '').replace(/\s+/g, ' ')
    const key = String(payload?.gist || '').split('：')[0]
    const cleaned = cleanGist(text, key)
    if (!cleaned || cleaned.length < 4 || cleaned.length > 90) return { ok: false, model: usedModel, ms: Date.now() - t0, usage, error: 'empty-or-too-long' }
    const gist = cleaned.startsWith(key) ? cleaned : `${key}：${cleaned}`
    if (gist.length > 100) return { ok: false, model: usedModel, ms: Date.now() - t0, usage, error: 'gist-too-long' }
    return { ok: true, gist, model: usedModel, ms: Date.now() - t0, usage }
  } catch (e) {
    return out({ error: String(e?.name === 'TimeoutError' ? 'timeout' : e?.message || e).slice(0, 120) })
  }
}

/**
 * @returns {Promise<{ok:boolean, gist?:string, model:string, ms:number, usage:null|object,
 *   tried:string[], fallback:boolean, error?:string}>}
 * 失败也回对象（带 usage，若上游已经计费）—— 账要记真实花掉的，不只是成功的。
 */
export async function polishViaRelay(payload, { model = '', models = null, timeoutMs = 25_000 } = {}) {
  const chain = []
  for (const m of [model, ...(Array.isArray(models) && models.length ? models : POLISH_MODELS)]) {
    const s = String(m || '').trim()
    if (s && !chain.includes(s)) chain.push(s)
  }
  if (!chain.length) chain.push('glm-4-flash')
  const tried = []
  let last = null
  const t0 = Date.now()
  for (const m of chain) {
    tried.push(m)
    const r = await attempt(payload, m, timeoutMs)
    if (r.ok) return { ...r, tried: tried.slice(), fallback: tried.length > 1 }
    last = r
  }
  return {
    ok: false, model: tried[tried.length - 1], tried: tried.slice(), fallback: tried.length > 1,
    ms: Date.now() - t0, usage: last?.usage || null, error: last?.error || 'all-models-failed',
  }
}
