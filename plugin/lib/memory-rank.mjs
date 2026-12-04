/**
 * lib/memory-rank.mjs —— 召回排序的纯函数层（2026-11-01 22:0x）
 * ============================================================================
 * 为什么单独一层：SeekMemory 的 strength/score 是**公式**，公式要和 I/O 分开，
 * 才能被单测、被 bench 反复调用而不碰线上记忆库。
 *
 * 对标 github.com/NeverENG/Seekmemory：
 *   strength.py  R(t) = exp(-t / S)
 *                S = 30 × salience × (1 + 0.5×hits) × shape × emotion
 *                salience = weight 0.3–3；shape：point 1 / span 1.2 / pattern 3 / rule 999
 *   score.py     3.0×字面 + 2.0×tag + 1.5×情绪 + 1.0×weight + 0.5×新鲜度 + 1.5×activation
 *                − 2.0×「最近用过」
 *
 * 我们的适配（不照抄常数，因为量纲不同）：
 *   · 证据分（BM25+向量）决定「能不能进来」，这里只决定「谁排前面」；
 *   · 长期事实用 rule 档不再衰减；insight/correction 用 pattern 档；note 用 point；
 *   · 旧记录没有 importance/emotion 字段 → 给中位默认值，不迁移、不改写；
 *   · 保留 0.5 的地板：老普通记录只是排后面，不会掉出可达范围（SeekMemory 纯 exp 会趋近 0，
 *     我们的库还承担「翻旧账」，地板是兼容性取舍）。
 * ============================================================================
 */

/** shape 档位：rule 永不衰减；pattern 3×；span 1.2×；point 1× */
export const SHAPES = { point: 1, span: 1.2, pattern: 3, rule: 999 }

const LONG_TERM_KINDS = new Set(['preference', 'correction', 'world'])

/** 与 core.mjs 的 isLongTerm 同一口径（旧记录没 longTerm 字段时按 kind/tag 推断） */
export function isLongTermRecord(r) {
  if (!r) return false
  return Boolean(
    LONG_TERM_KINDS.has(String(r.kind || ''))
    || r.longTerm === true || r.pinned === true
    || (r.tags || []).some((t) => /长期|画像|身份|锚点|设定/.test(String(t))),
  )
}

export function shapeOf(r) {
  if (!r) return SHAPES.point
  if (isLongTermRecord(r)) return SHAPES.rule
  const kind = String(r.kind || '')
  if (kind === 'insight' || kind === 'correction') return SHAPES.pattern
  if ((r.detail || '').length >= 240) return SHAPES.span
  return SHAPES.point
}

/** importance 0–1 → salience 0.3–3.0；旧记录缺字段按 0.5 */
export function salienceOf(r) {
  const raw = Number(r && r.importance)
  const imp = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5
  return 0.3 + 2.7 * imp
}

/** 情绪强度 −1–1 → 0.85–1.15 的温和系数；旧记录缺字段按 0 */
export function emotionFactorOf(r) {
  const raw = Number(r && r.emotion)
  const emo = Number.isFinite(raw) ? Math.min(1, Math.abs(raw)) : 0
  return 0.85 + 0.3 * emo
}

/** 命中次数：SeekMemory 的 activation，封顶 10 次，避免老条目靠次数霸榜 */
export function activationOf(hits) {
  return Math.max(0, Math.min(10, Number(hits) || 0))
}

/**
 * 留存强度 0–1。
 * @param {object} r 记忆记录（可为旧 schema，缺字段走默认）
 * @param {{ageDays:number, hits?:number}} opts
 */
export function strengthOf(r, { ageDays = 0, hits = 0 } = {}) {
  if (!r) return 0
  if (isLongTermRecord(r)) return 1
  const sal = salienceOf(r)
  const act = activationOf(hits)
  const shape = shapeOf(r)
  const emo = emotionFactorOf(r)
  const sDays = 30 * sal * (1 + 0.5 * act) * shape * emo
  const age = Math.max(0, Number(ageDays) || 0)
  return Math.exp(-age / Math.max(1e-6, sDays))
}

/** 排序用的留存系数：地板 0.5，和 v2 的「不归零」口径一致 */
export function retentionOf(r, opts) {
  return 0.5 + 0.5 * strengthOf(r, opts)
}

/** 查询是不是在问一个数（人数/条数/字数/天数/额度…） */
export function wantsNumber(q) {
  const s = String(q || '')
  return /多少|几条|几个|几人|多少次|多少天|多少字|上限|额度|余额|人数|条数|总数|几个人/.test(s)
}

/** 记录的一句话摘要里有没有「像答案」的数；只做温和加成，不改变谁能进来 */
export function hasAnswerNumber(r) {
  return /\d/.test(String((r && r.gist) || ''))
}

/** 查询是不是在问「现在/最新」的状态（用于轻微新鲜度加成） */
export function isStateQuery(q) {
  return /现在|目前|当前|最新|今天|这会儿|如今/.test(String(q || ''))
}

/** 14 天新鲜度 0–1（SeekMemory score.py 的 freshness） */
export function freshnessOf(ageDays, halfLifeDays = 14) {
  return Math.exp(-Math.max(0, Number(ageDays) || 0) / Math.max(1e-6, halfLifeDays))
}
