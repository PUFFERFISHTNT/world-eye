/**
 * lib/degrade-search.mjs —— 搜不到时降一级再说（不是给假结果，是给「砍掉了什么」）
 * ============================================================================
 * 来自 BV1a3sA6fEyp（comfyui-workbench 0.7.0）的一条做法：搜索 0 条时不要直接空手回去，
 * 从关键词尾部逐字砍，砍到实词就停手，把「砍掉了什么」和「换成什么再搜」一起交回去。
 *
 * 我们为什么要：eye_recall 和 B站/抖音搜索天天 miss。miss 的时候我常常换个说法再搜一次，
 * 白跑一趟；这一步替我把「换说法」变成一个便宜、可解释的降级。
 *
 * 硬规矩（HANDOFF 施工单 B）：
 *   1. **原 query 先搜**，命中就原样返回，degraded=false —— 正常路径一点不变。
 *   2. 只有 0 条才降级；降级结果必须带 `dropped`（砍掉了哪几个字）和 `tried`（每一步几条）。
 *      **不许把降级结果伪装成原命中** —— 调用方要把 degraded/dropped 一起交给我看。
 *   3. 预算：默认 3 跳、800ms。超预算立刻停，返回已试过的，不再拖。
 *   4. 停手条件：剩下 ≤ minChars 字；或砍完尾部的虚词/问句尾巴后，尾巴已经落在实词上
 *      （「插件的降级搜索怎么写」→ 砍掉「怎么写」→「插件的降级搜索」就停，不砍进「插件」）。
 *
 * 用法：
 *   const r = await degrade('插件的降级搜索怎么写', (q) => searchFn(q), { minChars: 2, maxHops: 3, budgetMs: 800 })
 *   // r = { hits, degraded, dropped, tried:[{query,hits,ms}], suggest, timedOut, ms }
 * ============================================================================
 */

/** 尾部虚词 / 问句尾巴（长的放前面，先匹配长的） */
export const TAIL_STOP = [
  '怎么弄', '怎么写', '怎么办', '怎么做', '怎么用', '是什么', '是啥', '有哪些', '有没有', '能不能',
  '可不可以', '为什么', '怎么样', '什么意思', '是什么意思', '什么意思啊', '说的是什么', '指什么',
  '什么', '怎么', '如何', '多少', '哪些', '哪个', '请问', '一下',
  '我想问', '想问', '的话', '了吗', '好了吗', '吗', '呢', '吧', '啊', '呀', '哦', '嘛', '呗',
  '请', '帮', '给我', '我想', '我要', '看看', '查查', '找找', '关于', '相关', '的', '了', '着',
  '过', '是', '和', '与', '或', '在',
]

/** 开头虚词 / 指示词（「那个」「请问」「主人说的」——从前面砍，不伤主词） */
export const HEAD_STOP = [
  '主人说的', '主人说的那个', '那个关于', '关于', '有关', '我想问', '想问', '请问', '帮我', '给我',
  '那些', '这些', '那个', '这个', '那种', '这种', '那', '这', '我们', '我', '你', '主人',
  '怎么', '如何', '为什么', '为啥', '怎样',
]

/** 英文虚词（尾部整词砍，不砍半个单词） */
export const LATIN_STOP = new Set([
  'the', 'a', 'an', 'of', 'to', 'for', 'in', 'on', 'with', 'about', 'from',
  'how', 'what', 'why', 'when', 'where', 'which', 'who', 'is', 'are', 'was', 'were', 'be',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'i', 'we', 'you', 'it', 'they',
  'and', 'or', 'but', 'please', 'me', 'my', 'our',
])

const PUNCT = /[\s?？!！。.．,，、;；:：…~～\-—_/\\|]+$/
const isCJK = (ch) => /[\u3400-\u9fff]/.test(ch)

/** 清洗：去首尾空白、把连续空白压成一个、去掉尾部标点 */
export function normalizeQuery(q) {
  return String(q ?? '').replace(/\s+/g, ' ').trim().replace(PUNCT, '').trim()
}

/** 词数（中文按字，英文按词） */
export function charLen(q) {
  const s = normalizeQuery(q)
  const latin = (s.match(/[A-Za-z]+/g) || []).length
  const cjk = (s.match(/[\u3400-\u9fff]/g) || []).length
  return latin + cjk + (s.match(/[0-9]+/g) || []).length
}

/** 砍掉尾部一个虚词/问句尾巴；没有就返回 null */
export function stripTailStop(q) {
  const s = q
  // 英文整词
  const m = s.match(/([A-Za-z]+)$/)
  if (m && LATIN_STOP.has(m[1].toLowerCase())) return s.slice(0, -m[1].length).replace(/[\s,，、]+$/, '')
  // 中文：最长匹配优先
  for (const w of TAIL_STOP) if (s.endsWith(w)) {
    const rest = s.slice(0, -w.length).replace(/[\s,，、]+$/, '')
    return rest || null
  }
  return null
}

/** 去掉开头的指示词/问句头（「那个」「请问」「主人说的」）；短到 minChars 以下就原样回去 */
export function stripHeadStop(q, minChars = 2) {
  let s = q
  for (const w of HEAD_STOP) {
    if (!s.startsWith(w)) continue
    const rest = s.slice(w.length).replace(/^[\s,，、的]+/, '')
    if (charLen(rest) < minChars) return q
    s = rest
    break
  }
  return s
}

/**
 * 从尾部砍一刀（不砍虚词时用）：中文按 2 字一个「词」砍（砍不动才 1 字），英文砍一个整词。
 */
export function cutTailOne(q) {
  const s = q
  const m = s.match(/([A-Za-z0-9]+)$/)
  if (m && m[1].length > 1) return s.slice(0, -m[1].length).replace(/[\s,，、]+$/, '')
  if (m) return s.slice(0, -1).replace(/[\s,，、]+$/, '')
  // 中文按 2 字一个词砍（「搜索」「降级」这种词不会被劈成半个）
  return s.slice(0, s.length > 3 ? -2 : -1)
}

/**
 * 生成降级候选（按「先长后短」排：长的更精确，短的更容易命中）。
 * ① 反复砍尾部虚词/问句尾巴 —— 砍完正落在实词上（这就是「砍到实词停手」）。
 * ② 砍到最后一个虚词之前（那个哔哔啵啵插件怎么内化 → 那个哔哔啵啵插件）。
 * ③ ②再带走开头的指示词/问句头（→ 哔哔啵啵插件）。
 * ④ 还不够短就按 2 字词往短砍（英文按整词）；砍完尾部不留「的/了/是」。
 * 每档都必须比原 query 短、都不重复、都不低于 minChars。
 */
export function degradeCandidates(query, { minChars = 2, maxHops = 3 } = {}) {
  const q0 = normalizeQuery(query)
  const floor = Math.max(2, minChars)
  const seen = []
  const push = (q) => {
    const s = normalizeQuery(q)
    if (!s || s === q0 || seen.includes(s)) return
    if (charLen(s) < floor) return
    if (charLen(s) >= charLen(q0)) return
    seen.push(s)
  }
  // ① 反复砍尾部虚词
  let a = q0
  for (let i = 0; i < 8; i++) {
    const nxt = stripTailStop(a)
    if (!nxt || charLen(nxt) < floor) break
    a = nxt
  }
  push(a)
  // ② 砍到最后一个虚词之前（虚词得在中段，不能是尾巴上的）
  const SINGLE = new Set(['的', '了', '是', '和', '与', '或', '在', '着', '过'])
  const lastStopCut = (s) => {
    let at = -1
    for (const w of TAIL_STOP) {
      if (SINGLE.has(w)) continue // 「的/了」这种单字不是句子边界，砍出来常是半个词（主人说）
      const i = s.lastIndexOf(w)
      if (i < 1 || i + w.length >= s.length) continue
      if (i < Math.floor(s.length * 0.3)) continue
      if (i > at) at = i
    }
    return at > 0 ? normalizeQuery(s.slice(0, at)) : ''
  }
  push(lastStopCut(a))
  // ③ 再带走开头指示词/问句头
  const headless = stripHeadStop(a, floor)
  push(lastStopCut(headless) || headless)
  // ④ 按 2 字词/整词往短砍
  const trimTail = (s) => {
    let target = s
    for (let i = 0; i < charLen(s); i++) {
      let nxt = cutTailOne(target)
      if (charLen(nxt) >= charLen(target)) break
      // 砍完尾部落在虚词上（…的 / …了 / …是）就再砍一刀
      if (['的', '了', '是', '和', '与', '在', '着', '过'].includes(nxt.slice(-1))) {
        const more = cutTailOne(nxt)
        if (charLen(more) >= floor) nxt = more
      }
      if (charLen(nxt) < floor) break
      target = nxt
    }
    return target
  }
  push(trimTail(headless))
  if (maxHops > 3) push(stripHeadStop(trimTail(a), floor))
  return seen
    .map((q, i) => ({ q, i }))
    .sort((x, y) => (charLen(y.q) - charLen(x.q)) || (x.i - y.i))
    .slice(0, Math.max(1, maxHops))
    .map((x) => x.q)
}

/**
 * 降级搜索。
 * @param {string} query 原查询
 * @param {(q: string) => Promise<any[]|{hits?: any[]}>} searchFn 搜索函数，返回数组（或 {hits:[]}）
 * @param {{minChars?: number, maxHops?: number, budgetMs?: number}} [opts]
 * @returns {Promise<{hits: any[], degraded: boolean, dropped: string, tried: Array<{query: string, hits: number, ms: number}>, suggest: string, timedOut: boolean, ms: number}>}
 */
export async function degrade(query, searchFn, opts = {}) {
  const minChars = Math.max(2, Number(opts.minChars) || 2)
  const maxHops = Math.max(1, Math.min(6, Number(opts.maxHops) || 3))
  const budgetMs = Math.max(100, Number(opts.budgetMs) || 800)
  /* assumeMiss=true：调用方**已经搜过原词且 0 条**（比如 recall 那条路），别再花一整趟重搜。
     这一条是实测逼出来的：recall 一次 ~500ms，重复搜一遍就等于白花半秒。 */
  const assumeMiss = opts.assumeMiss === true
  const q0 = normalizeQuery(query)
  const t0 = Date.now()
  const tried = []
  const call = async (q) => {
    const s = Date.now()
    const raw = await searchFn(q)
    const hits = Array.isArray(raw) ? raw : Array.isArray(raw?.hits) ? raw.hits : []
    tried.push({ query: q, hits: hits.length, ms: Date.now() - s })
    return hits
  }

  if (!q0) return { hits: [], degraded: false, dropped: '', tried, suggest: '查询是空的', timedOut: false, ms: 0 }
  // ① 原 query 先搜 —— 命中就原样返回（调用方已经证明 miss 时跳过这一步）
  if (!assumeMiss) {
    const first = await call(q0)
    if (first.length) {
      return { hits: first, degraded: false, dropped: '', tried, suggest: '', timedOut: false, ms: Date.now() - t0 }
    }
  }
  // ② 0 条才降级
  const cands = degradeCandidates(q0, { minChars, maxHops })
  let timedOut = false
  for (const q of cands) {
    /* 预算按「上一跳实测耗时」预测下一跳：已经花了 + 下一跳要花的 > 预算，就别开这一跳。
       只看「已经花了多少」不够 —— 一次 recall 500ms，800ms 预算里塞得下两跳吗？塞不下。 */
    const lastMs = tried.length ? tried[tried.length - 1].ms : 0
    if (Date.now() - t0 + lastMs > budgetMs) { timedOut = true; break }
    const hits = await call(q)
    if (hits.length) {
      // dropped 按「原 query 去掉剩下的部分」算，别用 indexOf 猜（同字重复时会错）
      const droppedText = droppedFrom(q0, q)
      return {
        hits, degraded: true, dropped: droppedText, tried,
        suggest: `原词没搜到；砍掉「${droppedText || '尾部'}」后搜「${q}」，命中 ${hits.length} 条`,
        timedOut: false, ms: Date.now() - t0,
      }
    }
  }
  const last = tried[tried.length - 1]?.query || q0
  return {
    hits: [], degraded: true, dropped: '', tried, timedOut,
    suggest: `砍到「${last}」还是没搜到（${timedOut ? '超预算' : '试完 ' + tried.length + ' 次'}）；换个说法或去 Hindsight 翻`,
    ms: Date.now() - t0,
  }
}

/** 「原 query 砍掉了什么」：按字符比对后缀（同字重复也不会错） */
export function droppedFrom(original, kept) {
  const a = normalizeQuery(original)
  const b = normalizeQuery(kept)
  if (!b || b === a) return ''
  if (a.startsWith(b)) return a.slice(b.length).replace(/^[\s,，、]+/, '')
  if (a.endsWith(b)) return a.slice(0, a.length - b.length).replace(/[\s,，、]+$/, '')
  // 不连续（第三档允许从中间砍）：按公共前缀算
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return a.slice(i).replace(/^[\s,，、]+/, '')
}

/** 把降级结果包成一句话（给我看的，不是给机器看的） */
export function degradeNote(r) {
  if (!r || !r.degraded) return ''
  if (r.hits.length) return `⚠️ 原词 0 条，砍掉「${r.dropped}」后命中 ${r.hits.length} 条（${r.tried.map((x) => `${x.query}:${x.hits}`).join(' / ')}）`
  return `⚠️ 降级也没搜到：${r.tried.map((x) => `${x.query}:${x.hits}`).join(' / ')}${r.timedOut ? '（超预算停手）' : ''}`
}


/**
 * eye_recall 的降级包装（施工单 B 的接线点，单独拎出来才能量「前后」）。
 * 正常命中 → 原样返回（只多一次 returned 判断）；0 条 → 降级搜，命中就把结果换成降级结果并标 degraded。
 * @param {{query:string, opts?:object, recall:(q:string, opts:object)=>any, enabled?:boolean, onUsed?:(n:number)=>void}} p
 */
export async function degradeRecall({ query, opts = {}, recall, enabled = true, onUsed = null, minChars = 2, maxHops = 3, budgetMs = 800 }) {
  const first = recall(query, opts)
  if (!enabled || first?.returned !== 0) return { result: first, degrade: null }
  /* 降级那一跳：assumeMiss（原词已经搜过）、learn:false（别把砍过的词记进命中账本） */
  const d = await degrade(query, (q) => {
    const rr = recall(q, { ...opts, learn: false })
    return rr && rr.returned ? [rr] : []
  }, { minChars, maxHops, budgetMs, assumeMiss: true })
  if (d.hits.length) {
    const hit = d.hits[0]
    hit.degraded = { from: query, dropped: d.dropped, tried: d.tried, elapsedMs: d.ms }
    hit.note = degradeNote(d) + (hit.note ? `\n${hit.note}` : '')
    if (onUsed) { try { onUsed(hit.returned) } catch { /* 记账失败不影响结果 */ } }
    return { result: hit, degrade: d }
  }
  first.degraded = { from: query, tried: d.tried, timedOut: d.timedOut, note: degradeNote(d) }
  return { result: first, degrade: d }
}

export default { degrade, degradeCandidates, droppedFrom, degradeNote, normalizeQuery, charLen, degradeRecall }
