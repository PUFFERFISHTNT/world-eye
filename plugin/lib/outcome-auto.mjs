/**
 * lib/outcome-auto.mjs —— 从主人当场的话里认 outcome 信号（返工/退回 vs 干净干成）
 *
 * 长势（lib/growth.mjs）只认三类推动：self_judged / outcome / owner_explicit。
 * outcome 以前只有两条来源：自动长势按「有产出 / 失败」记的 clean，和 eye_write 的 signal。
 * 这里补上「主人当场对结果的说法」：
 *   · 退回/返工 → outcome:fail    「不对」「还是没修好」「你又搞错了」「没生效」
 *   · 干净干成 → outcome:clean   「可以了」「好了」「搞定」「成了」
 *
 * 宁漏勿错（错一条会把旋钮往反方向推）：
 *   · 提前叮嘱（「别搞错了」「顺序别搞错」）不算——活还没干呢；
 *   · 主人说他自己（「我看错了」「我搞错了」）不算；
 *   · 系统卡顿（「又卡住了」「崩了」）不算——那是机器的问题，不是活没干好；
 *   · 新任务里的「重做 / 重新写」（「重做设置页面」）不算——那是交代新活；
 *   · 疑问（「是不是没修好？」）不算；
 *   · 长消息（> 400 字，多半是需求描述）不认。
 */

const CLAUSE_SPLIT = /[。！!？?；;\n]+/
const SUB_SPLIT = /[，,]+/

/** 整条就是一个「确认好了」的短语（「对了我想起来了…」不算，要整条只有它） */
const CLEAN_OK = /^(?:好了|可以了|行了|成了|搞定|没问题|对了|这回对了|这下好了|好了可以了|ok了|OK了|好使了)[。！!～~.\s]*$/

/** 主人说他自己看错 / 说错 / 搞错——不是在退我的活 */
const SELF_WRONG = /(?:我|俺|自己)(?:刚刚|刚才|刚|也|先)?(?:看|说|写|听|记|搞|弄|点|选|按)(?:错了|错|偏)/

/** 小句开头就是否定（「不对…」「错了」「不行，…」「还是没修好」「完全没改」） */
const FAIL_START = /^(?:不对|错了|不行(?:不行|啊|呀|哦|这)|不行(?=$|[，,。！!～~\s])|还是不对|还是不行|还是没好|还是没修好|还是没修复|还是没弄好|没修好|没弄好|没做好|没改好|没改对|全部都没改对|完全没改|完全没按照|你(?:又)?搞错|改错文件了|没对)/

/** 带「还是 / 又」的返工（「还是不对」「又错了」「怎么又自己瞎改了」） */
const RE_AGAIN_BAD = /(?:还是|又|怎么又|怎么还|咋又)(?:不对|错|坏|没(?:修|弄|做|改|发|回复|生效|同步|更新|对)|不行|瞎改|乱改|(?:自己)?(?:瞎|乱)改)/

/** 明确说活没干成 / 没按要求（「没修好」「没生效」「完全没按照」） */
const RE_NOT_DONE = /(?:没修好|没弄好|没做好|没改好|没改对|没跑通|没搞定|没生效|没同步|没更新|没按我说的|没按我的要求|没照我说的|全部都没改对|完全没改|完全没按照|没改啊|没做啊)/

/** 直接说你搞错了（「你搞错了」「你又搞错了啊」「你搞错位置了」） */
const RE_YOU_WRONG = /(?:你|又)(?:又)?(?:搞错|弄错|改错|修错|写错)/

/** 提前叮嘱 / 提醒（「别搞错了」「不要搞错」「顺序别搞错」「记住不要搞错」）——活还没干，不算退回 */
const ADVICE = /(?:别|不要|千万|不能|记住|记得|注意|小心)[^，,。！!？?]{0,6}(?:搞错|弄错|写错|改错|漏|忘)/

const isQuestion = (c) => /(?:吗|嘛|么)$/.test(c) || /(?:是不是|会不会|有没有)/.test(c)

/** 一段主人原话 → ['outcome:fail'] / ['outcome:clean'] / []（去重，最多各一条；有 fail 就只报 fail） */
export function outcomeFeedbackSignals(text) {
  const t = String(text || '').trim()
  if (!t || t.length > 400) return []
  if (CLEAN_OK.test(t)) return ['outcome:clean']
  let fail = false
  const clauses = t.split(CLAUSE_SPLIT)
    .flatMap((c) => c.split(SUB_SPLIT))
    .map((c) => c.replace(/\s+/g, ''))
    .filter(Boolean)
  for (const c of clauses) {
    if (SELF_WRONG.test(c)) continue
    if (isQuestion(c) && !RE_AGAIN_BAD.test(c)) continue
    if (FAIL_START.test(c)) { fail = true; break }
    if (ADVICE.test(c)) continue
    if (RE_AGAIN_BAD.test(c) || RE_NOT_DONE.test(c) || RE_YOU_WRONG.test(c)) { fail = true; break }
  }
  return fail ? ['outcome:fail'] : []
}
