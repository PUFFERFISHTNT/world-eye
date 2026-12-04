/**
 * lib/chat-flow.mjs —— 聊天节奏（从 astrbot_plugin_group_chat_plus 抄的那套，去掉 AstrBot 依赖）
 * ============================================================================
 * 主人 2026-11-06 23:5x：「群聊那套你也抄进去」「虽然有可能不用群聊功能」。
 * 原插件（Him666233/astrbot_plugin_group_chat_plus，203★）里有用的不是那 1.4 万行，
 * 是这四件机制（我们只抄机制，不搬框架）：
 *
 *   ① 会话隔离：每个 chat_key（私聊=qq:private:<uid>，群=qq:group:<gid>）各自的
 *      注意力/概率/冷却，互不串味。对应它的 attention_manager / probability_manager。
 *   ② 等待窗口（GWW）：连发几条先攒一个窗口，再合成一轮回；不是来一条回一条。
 *      （我们的 qq-window 已经按 2.5 秒做了，这里给群聊也用同一个常数。）
 *   ③ 读空气：群里不是每条都接 —— 被 @/点名/话题接得住才开口；概率 + 注意力 + 冷却
 *      三层闸。私聊不走这层（他直接找你，就该回）。
 *   ④ 像人一点：回得别太秒（打字延迟），半夜少说，刚回完的一小段时间更愿意接话
 *      （after_reply boost）。对应它的 time_period / frequency / typing 三块。
 *
 * 这里全是纯函数 + 一个可持久化的 state 对象，不联网、不花模型钱，能单测。
 * 群聊投递（send_group_msg）暂未接线：config.qq.group.enabled=false 时一行都不跑。
 * ============================================================================
 */

export const CHAT_WAIT_MS = 2500          // 等待窗口：连发合并（和 qq-window 一致）

/** 一天里的时段系数（抄它的 time_period 思路：早上/白天正常，深夜降） */
export function timePeriodFactor(date = new Date()) {
  const h = date.getHours()
  if (h >= 0 && h < 7) return 0.25
  if (h < 9) return 0.7
  if (h < 12) return 1.0
  if (h < 14) return 0.9
  if (h < 18) return 1.0
  if (h < 23) return 1.2
  return 0.5
}

/** 注意力衰减：elapsed 秒后按半衰期往下掉（对应 attention_manager 的指数衰减） */
export function decayAttention(score, elapsedSec, halfLifeSec = 3600) {
  const s = Math.max(0, Math.min(1, Number(score) || 0))
  const hl = Math.max(60, Number(halfLifeSec) || 3600)
  return Math.max(0, Math.min(1, s * Math.pow(0.5, Math.max(0, elapsedSec) / hl)))
}

/** 收到一条消息：给这个人的注意力加一点（上限 1），返回新值 */
export function bumpAttention(score, step = 0.12) {
  return Math.max(0, Math.min(1, (Number(score) || 0) + Math.max(0, step)))
}

/**
 * 私聊 / 群聊的「要不要接」判断。
 * 私聊：永远接（他直接找你，没有读空气这回事）。
 * 群聊：被 @ / 命中关键词 → 直接接；否则过概率 × 注意力 × 时段 × 冷却。
 * @returns {{reply:boolean, why:string, probability:number}}
 */
export function shouldReply({
  isPrivate = true,
  isAtMe = false,
  matchedKeyword = false,
  probability = 0.02,
  attention = 0.2,
  now = Date.now(),
  lastReplyAt = 0,
  minGapMs = 8000,
  cooldownMs = 0,
  date = new Date(now),
  random = Math.random,
} = {}) {
  if (isPrivate) return { reply: true, why: 'private', probability: 1 }
  if (isAtMe) return { reply: true, why: 'at-me', probability: 1 }
  if (matchedKeyword) return { reply: true, why: 'keyword', probability: 1 }
  if (cooldownMs > 0 && now - Number(lastReplyAt || 0) < cooldownMs) {
    return { reply: false, why: 'cooldown', probability: 0 }
  }
  if (minGapMs > 0 && now - Number(lastReplyAt || 0) < minGapMs) {
    return { reply: false, why: 'min-gap', probability: 0 }
  }
  const p = Math.max(0, Math.min(1, (Number(probability) || 0) * (0.5 + (Number(attention) || 0)) * timePeriodFactor(date)))
  const hit = random() < p
  return { reply: hit, why: hit ? 'probability-hit' : 'probability-miss', probability: p }
}

/** 刚回完的一小段时间里，下一句更愿意接（after_reply boost，带过期） */
export function probabilityAfterReply({
  base = 0.02,
  repliedAt = 0,
  now = Date.now(),
  afterReply = 0.6,
  windowSec = 180,
} = {}) {
  const fresh = repliedAt && now - repliedAt < Math.max(0, windowSec) * 1000
  return fresh ? Math.max(Number(base) || 0, Number(afterReply) || 0) : Number(base) || 0
}

/** 打字延迟：像人一样别秒回（按字数估，封顶 4 秒）；私聊最小 1.2 秒 */
export function typingDelayMs(text, { now = Date.now(), seed = 0 } = {}) {
  const n = String(text || '').length
  const base = 500 + n * 18 + (seed % 7) * 60
  return Math.max(1200, Math.min(4000, base))
}

/** 时段限频：深夜上限减半（对应 frequency_adjuster） */
export function rateCap(maxPerHour, date = new Date()) {
  const f = timePeriodFactor(date)
  return Math.max(1, Math.round((Number(maxPerHour) || 30) * (f >= 1 ? 1 : 0.6)))
}

/** 干净的 chat_key：私聊 / 群聊分开，不串上下文 */
export const chatKey = ({ chatType = 'private', userId = '', groupId = '' } = {}) =>
  chatType === 'group' ? `qq:group:${groupId}` : `qq:private:${userId}`

/** 可持久化的小状态（每个 chat_key 一格，别把飞书/出海的东西塞进来） */
export function emptyChatState() {
  return { attention: {}, lastReply: {}, lastMessage: {}, repliedAt: 0 }
}

export function noteMessage(state, { userId = '', now = Date.now() } = {}) {
  const s = state || emptyChatState()
  const uid = String(userId || '')
  if (!uid) return s
  const prev = s.attention[uid] || { score: 0, at: 0 }
  s.attention[uid] = {
    score: bumpAttention(decayAttention(prev.score, (now - Number(prev.at || now)) / 1000), 0.12),
    at: now,
  }
  s.lastMessage[uid] = now
  return s
}
