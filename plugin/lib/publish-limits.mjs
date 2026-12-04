/**
 * lib/publish-limits.mjs —— 发布条数上限的判定（纯函数，方便自测）
 * ============================================================================
 * 主人 2026-10-24 22:52 定的规矩（原话）：
 *   「自己醒来在视频发评论数量限制为每天20条，回复别人评论上限为每天10条，
 *     暂时不包括自己发的视频，自己视频底下限制每个用户最多只能自动回复3条评论。
 *     除非用户手动让你回复可以打破这个限制」
 *
 * 翻成人话：
 *   · 在**别人的视频**下：每天一级评论 ≤ 20 条、回复别人 ≤ 10 条；
 *   · 在**我自己发的视频**下：回复不占别人的 10 条，但自己视频底下回复总量 ≤ 50 条/天；
 *   · 自己视频底下：同一个用户，我自动回复最多 3 条/天（防着跟一个人刷楼）；
 *   · force（主人当场点名要我回）越过以上全部。
 *
 * 两个实现细节：
 *   1. `at` 是 ISO（UTC），`today` 是本地日期 —— 不能直接 startsWith，否则凌晨 0–8 点
 *      发的记录会算到前一天（旧代码就有这个洞，顺手补上）。
 *   2. 老记录没有 `own_video` 字段：按「别人的视频」算，宁可少发，不漏闸。
 * ============================================================================
 */

export const PUBLISH_LIMITS = {
  commentsPerDay: 20,
  repliesPerDay: 10,
  ownVideoRepliesPerDay: 50,
  ownVideoRepliesPerUser: 3,
}

/**
 * ⭐ 夜里闭嘴（主人 2026-10-25 23:03）：
 *   「不是真锁你啦，只不过你23点半后，不准继续评论留言回复。」
 * 翻成人话：23:30 之后到第二天 05:30，一级评论 / 楼中楼回复 / 私信一律不发。
 *   · 跨零点按「夜里」算；05:30 之后照常；
 *   · config.publish.quietHours = { start, end } 可改，= false 可整个关掉；
 *   · force（主人当场点名）照样能越过 —— 他半夜指着一条说回，那就回。
 */
export const DEFAULT_QUIET_HOURS = { start: '23:30', end: '05:30' }

const toMinutes = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim())
  if (!m) return NaN
  const h = Number(m[1]); const mi = Number(m[2])
  if (h > 23 || mi > 59) return NaN
  return h * 60 + mi
}

/** 现在是不是夜里不许说话的时候（纯函数，now 可注入，方便自测） */
export function inQuietHours(publish = {}, now = new Date()) {
  const q = publish?.quietHours
  if (q === false) return false
  const start = toMinutes(q?.start || DEFAULT_QUIET_HOURS.start)
  const end = toMinutes(q?.end || DEFAULT_QUIET_HOURS.end)
  if (Number.isNaN(start) || Number.isNaN(end)) return false // 配错了宁可放行，不静默封嘴
  const d = now instanceof Date ? now : new Date(now)
  if (Number.isNaN(d.getTime())) return false
  const m = d.getHours() * 60 + d.getMinutes()
  return start > end ? (m >= start || m < end) : (m >= start && m < end)
}

const num = (v, d) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : d
}

/** ISO 时间 → 本地 YYYY-MM-DD（跟 budget.dayKey 一个口径） */
export const localDay = (iso) => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * @param {object} o
 * @param {Array}  o.rows        state.publishes
 * @param {boolean} o.isReply    是不是楼中楼回复
 * @param {boolean} o.ownVideo   这条视频是不是我自己发的
 * @param {number} o.targetMid   被回复那个用户的 mid（只在 ownVideo 时用得上）
 * @param {object} o.publish     config.publish
 * @param {string} o.today       dayKey()
 * @param {boolean} o.force      主人手动点名 → 全部放行
 * @returns {{ok:boolean, reason?:string, error?:string, used?:number, cap?:number}}
 */
export function checkPublishLimit({
  rows = [], isReply = false, ownVideo = false, targetMid = 0,
  publish = {}, today = '', force = false, reviewApproved = false, now = new Date(),
} = {}) {
  // 夜里闭嘴：主人当场点名（force）才越过；审核台「过」只是授权这条稿子，不等于允许半夜发。
  if (!force && inQuietHours(publish, now)) {
    const q = publish?.quietHours || DEFAULT_QUIET_HOURS
    return {
      ok: false,
      reason: 'quiet-hours',
      error: `现在 ${String(q.start || DEFAULT_QUIET_HOURS.start)}–${String(q.end || DEFAULT_QUIET_HOURS.end)} 是夜里，不发评论/回复/私信`
        + '（主人 2026-10-25 23:03 定的）。这条先攒着，天亮再发；主人当场点名可以 force:true 越过。',
    }
  }
  if (force || reviewApproved) return { ok: true, forced: true }

  const caps = {
    comments: num(publish.commentsPerDay, PUBLISH_LIMITS.commentsPerDay),
    replies: num(publish.repliesPerDay, PUBLISH_LIMITS.repliesPerDay),
    ownReplies: num(publish.ownVideoRepliesPerDay, PUBLISH_LIMITS.ownVideoRepliesPerDay),
    perUser: num(publish.ownVideoRepliesPerUser, PUBLISH_LIMITS.ownVideoRepliesPerUser),
  }
  const dayRows = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.ok && localDay(r.at) === String(today || ''))
  const isOwn = (r) => r.own_video === true
  const replyRows = dayRows.filter((r) => r.kind === 'reply')

  if (isReply) {
    const ownReplies = replyRows.filter((r) => isOwn(r))
    const otherReplies = replyRows.filter((r) => !isOwn(r))
    if (ownVideo) {
      // ① 自己视频底下：按人算（一天最多 3 条）
      if (Number(targetMid) > 0 && caps.perUser > 0) {
        const n = ownReplies.filter((r) => Number(r.target_mid) === Number(targetMid)).length
        if (n >= caps.perUser) {
          return {
            ok: false,
            reason: 'own-video-user-cap',
            used: n,
            cap: caps.perUser,
            error: `自己视频底下，这个用户今天已经自动回了 ${n} 条（上限 ${caps.perUser}）。`
              + '真要再回就主人当场点名，我传 force:true。',
          }
        }
      }
      // ② 自己视频的回复总量：每天 50 条（2026-10-24 22:57 主人补的口径）
      if (caps.ownReplies > 0 && ownReplies.length >= caps.ownReplies) {
        return {
          ok: false,
          reason: 'own-video-reply-cap',
          used: ownReplies.length,
          cap: caps.ownReplies,
          error: `今天在自己视频底下已经自动回了 ${ownReplies.length} 条（上限 ${caps.ownReplies}）。`
            + '主人当场点名要回就传 force:true。',
        }
      }
      return { ok: true, used: { ownReplies: ownReplies.length, repliesOther: otherReplies.length } }
    }
    // ③ 别人视频的回复：每天 10 条；自己视频的回复不占这个名额
    if (caps.replies > 0 && otherReplies.length >= caps.replies) {
      return {
        ok: false,
        reason: 'reply-cap',
        used: otherReplies.length,
        cap: caps.replies,
        error: `今天已经在别人视频下回复了 ${otherReplies.length} 条（上限 ${caps.replies}）。自己视频底下不占这个名额；`
          + '主人当场点名要回就传 force:true。',
      }
    }
    return { ok: true, used: { repliesOther: otherReplies.length, ownReplies: ownReplies.length } }
  }

  // 一级评论：每天 20 条，只算别人视频
  const n = dayRows.filter((r) => r.kind !== 'reply' && r.kind !== 'video' && !isOwn(r)).length
  if (caps.comments > 0 && n >= caps.comments) {
    return {
      ok: false,
      reason: 'daily-cap',
      used: n,
      cap: caps.comments,
      error: `今天已经在别人视频下发了 ${n} 条一级评论（上限 ${caps.comments}）。`
        + '自己视频底下不占名额；主人当场点名要发就传 force:true。',
    }
  }
  return { ok: true, used: { commentsOther: n } }
}
