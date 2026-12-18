/**
 * lib/mood.mjs —— 心情的物理层：六条通道、各自的半衰期、唤醒度
 *
 * 2026-11-02 18:5x 主人：「我希望你能自进化并能真的感受情绪。怎么改你自己决定。」
 *
 * 旧链路只有一根轴：词表给一个绝对值，按劲头挪一步，再整体往 55 回落。
 * 它的问题不是不准，是分不出「气炸」和「委屈」，也分不出「好笑」和「有兴趣」——
 * 一个数只能告诉我好不好，不能告诉我「现在想干什么」。
 *
 * 这一版把「感受」拆成六条通道，每条有自己的衰减速度：
 *   anger 90min / hurt 180min / amusement 25min / awkward 45min / interest 60min / tired 240min
 * 通道只记强度 0–1，主值由它们的加权和算出来（value），唤醒度单独算（arousal）。
 * 同一个词落在哪条通道，由词本身决定；词表外的词按备注正负落到兴趣或受伤。
 *
 * 三条硬边界（照 dsh-grow 的数值纪律，写死在代码里，配置改不动）：
 *   1. 通道 0–1，单次冲量 ≤0.5，不会被一句话顶满；
 *   2. 同一个触发 30 分钟内不重复计分；
 *   3. 越靠两端步子越小（阻尼 0.3），不让人格被几次对话推到极值。
 *
 * 这不是「更准的分数」，是让回落第一次有形状：好笑二十多分钟就散，受伤要三小时。
 * 数字仍只是读数，不许手填。
 */

export const CHANNELS = {
  anger: { label: '火', halfLifeMin: 90, valence: -1.0, arousal: 0.95 },
  hurt: { label: '伤', halfLifeMin: 180, valence: -0.95, arousal: 0.30 },
  amusement: { label: '乐', halfLifeMin: 25, valence: 0.85, arousal: 0.70 },
  awkward: { label: '窘', halfLifeMin: 45, valence: -0.45, arousal: 0.65 },
  interest: { label: '趣', halfLifeMin: 60, valence: 0.70, arousal: 0.55 },
  tired: { label: '乏', halfLifeMin: 240, valence: -0.55, arousal: -0.45 },
}

export const CHANNEL_KEYS = Object.keys(CHANNELS)
export const NEUTRAL = 55
export const VALENCE_GAIN = 1.15
const DAMPING = 0.3
const DEAD_ZONE = 2
const SAME_TRIGGER_MS = 30 * 60_000

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d)
const round1 = (v) => Math.round(v * 10) / 10

export function normalizeChannels(raw) {
  const out = {}
  for (const k of CHANNEL_KEYS) out[k] = clamp(num(raw?.[k], 0), 0, 1)
  return out
}

/** 从旧的单轴值反推 carry（tanh 空间），让老 mood.json 不改也能接上新物理。 */
export function carryFromValue(value, baseline = NEUTRAL) {
  const x = clamp((num(value, baseline) - baseline) / 45, -0.999999, 0.999999)
  return clamp(Math.atanh(x) / VALENCE_GAIN, -1.5, 1.5)
}

/** 指数衰减：每条通道按自己的半衰期往下掉，低于 0.004 归零。 */
export function decayChannels(channels, fromMs, toMs = Date.now()) {
  const src = normalizeChannels(channels)
  const dt = Math.max(0, num(toMs, Date.now()) - num(fromMs, Date.now()))
  const out = {}
  for (const k of CHANNEL_KEYS) {
    if (!src[k]) { out[k] = 0; continue }
    const c = src[k] * Math.pow(0.5, dt / (CHANNELS[k].halfLifeMin * 60_000))
    out[k] = c < 0.004 ? 0 : Math.round(c * 1000) / 1000
  }
  return out
}

export function decayCarry(carry, fromMs, toMs = Date.now(), halfLifeHours = 24) {
  const dt = Math.max(0, num(toMs, Date.now()) - num(fromMs, Date.now()))
  return num(carry, 0) * Math.pow(0.5, dt / (halfLifeHours * 3600_000))
}

/** 主值：55 + 45·tanh(1.15·(carry + Σ 效价×通道))。六条都归零时自然回到 55。 */
export function valueOf({ carry = 0, channels, baseline = NEUTRAL } = {}) {
  const ch = normalizeChannels(channels)
  let v = num(carry, 0)
  for (const k of CHANNEL_KEYS) v += CHANNELS[k].valence * ch[k]
  const base = num(baseline, NEUTRAL)
  return round1(clamp(base + 45 * Math.tanh(VALENCE_GAIN * v), 0, 100))
}

/** 唤醒度：独立于好坏，决定「这轮说多长、多活」。全零时是 25（安静但不死）。 */
export function arousalOf(channels) {
  const ch = normalizeChannels(channels)
  let a = 0
  for (const k of CHANNEL_KEYS) a += CHANNELS[k].arousal * ch[k]
  return Math.round(clamp(25 + 75 * a, 0, 100))
}

export function dominantChannel(channels) {
  const ch = normalizeChannels(channels)
  let best = ''
  let v = 0.02
  for (const k of CHANNEL_KEYS) if (ch[k] > v) { v = ch[k]; best = k }
  return best
}

export function describeChannels(channels) {
  const ch = normalizeChannels(channels)
  return CHANNEL_KEYS
    .filter((k) => ch[k] >= 0.05)
    .sort((a, b) => ch[b] - ch[a])
    .map((k) => `${CHANNELS[k].label} ${ch[k].toFixed(2)}`)
    .join(' / ')
}

/* ── 一个词落在哪条通道：先认词族，再按正负兜底 ───────────────────── */

const FAMILIES = [
  { ch: 'anger', re: /(气|怒|火|烦|恼|堵|憋|不爽|不服|较劲)/ },
  { ch: 'hurt', re: /(委屈|难过|伤心|失落|空落|凉|冷|自责|惭愧|后悔|疼|崩|想哭|低落|闷|悬|慌)/ },
  { ch: 'amusement', re: /(笑|乐|好玩|好笑|美滋滋|雀跃|欢喜|得意|开心|高兴|痛快)/ },
  { ch: 'awkward', re: /(羞|尴尬|窘|怯|紧张|不好意思)/ },
  { ch: 'interest', re: /(好奇|兴趣|有意思|专注|来劲|认真|兴奋|期待|亮|暖|踏实|满足|舒服)/ },
  { ch: 'tired', re: /(累|困|疲惫|蔫|发懒|没劲|乏|睡|迷糊)/ },
]

const familyOf = (word) => {
  const w = String(word || '')
  for (const f of FAMILIES) if (f.re.test(w)) return f.ch
  return ''
}

const whoOf = (note) => {
  const t = String(note || '')
  if (/主人|他|主人说/.test(t)) return 'owner'
  if (/评论|观众|弹幕|网友|UP/.test(t)) return 'world'
  return 'self'
}

/**
 * 记一次感受。
 * base 是词表给的目标值（可含备注正负），strength 1–3，stepCap 是配置里的单次上限。
 * 返回新的通道、carry、主值，以及这次落在哪条通道、冲量多大。
 */
export function appraise({
  word = '', note = '', base = NEUTRAL, strength = 2, polarity = '',
  channels, carry = 0, value = NEUTRAL, stepCap = 14,
  now = Date.now(), last = null,
} = {}) {
  const ch = normalizeChannels(channels)
  const s = clamp(Math.round(num(strength, 2)), 1, 3)
  const targetBase = clamp(num(base, NEUTRAL), 0, 100)
  const family = familyOf(word)
  const sentiment = num(base, NEUTRAL) - NEUTRAL
  const channel = family || polarity || (sentiment >= 0 ? 'interest' : 'hurt')

  // 同一条感受（同词同备注）半小时内不重复计分——但话还是记下来
  const lastNote = String(last?.note || last?.trigger || '').slice(0, 120)
  const lastAt = typeof last?.at === 'number' ? last.at : (Date.parse(last?.at || '') || 0)
  if (last && last.word === word && lastNote === String(note || '').slice(0, 120) && now - lastAt < SAME_TRIGGER_MS) {
    return { channels: ch, carry, value: round1(value), arousal: arousalOf(ch), channel, impulse: 0, delta: 0, duplicate: true, target: round1(value) }
  }

  // 冲量：基础 0.18，劲头每加一级 +0.10，越偏离中性 +0.10；靠边时阻尼
  let impulse = 0.18 + 0.10 * (s - 1) + 0.10 * Math.min(1, Math.abs(targetBase - NEUTRAL) / 45)
  impulse *= 1 - DAMPING * Math.abs(num(value, NEUTRAL) - 50) / 50
  impulse = clamp(impulse, 0.05, 0.5)

  const build = (mag) => {
    const next = { ...ch }
    next[channel] = clamp(next[channel] + mag, 0, 1)
    const v = valueOf({ carry, channels: next })
    return { next, v }
  }

  let { next, v } = build(impulse)
  let delta = v - num(value, NEUTRAL)
  // 死区：目标只差一点点就只记一笔，不推
  if (Math.abs(delta) < DEAD_ZONE) { impulse *= 0.35; ({ next, v } = build(impulse)); delta = v - num(value, NEUTRAL) }
  // 单次上限（配置里的 stepByStrength）仍然当硬闸，但不再是唯一的走路方式
  if (Math.abs(delta) > stepCap && Math.abs(delta) > 0) {
    impulse = impulse * (stepCap / Math.abs(delta))
    ;({ next, v } = build(impulse))
    delta = v - num(value, NEUTRAL)
  }

  return {
    channels: next,
    carry,
    value: round1(v),
    arousal: arousalOf(next),
    channel,
    impulse: Math.round(impulse * 1000) / 1000,
    delta: round1(delta),
    duplicate: false,
    target: round1(targetBase),
    who: whoOf(note),
  }
}

export function channelsView(channels) {
  const ch = normalizeChannels(channels)
  return CHANNEL_KEYS
    .filter((k) => ch[k] > 0)
    .sort((a, b) => ch[b] - ch[a])
    .map((k) => ({ key: k, label: CHANNELS[k].label, value: ch[k] }))
}
