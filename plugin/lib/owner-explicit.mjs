/**
 * lib/owner-explicit.mjs —— 主人当场说「短点 / 细点」：从会话消息里认 owner_explicit 信号
 *
 * 长势（lib/growth.mjs）只认三类推动：self_judged / outcome / owner_explicit。
 * 前两样能在写日记时用 eye_write 的 signal 顺手入队；owner_explicit 以前只能手动
 * eye_growth tick 时传。这里补上那一条：会话 pre-step 拿到新来的 user 消息 → 认出
 * 主人明确的表达要求 → 入队（queueSignals），下一次自动长势记轮时一起带走。
 *
 * 只认在说我说话方式的小句：
 *   short  → owner_explicit:short   「以后短点」「你说得太长了」「少说点」
 *   detail → owner_explicit:detail  「可以再细一点」「下次说详细点」「展开说说」
 *
 * 认不准就不认（漏一条只是少一次 −0.02，错一条会把旋钮往反方向推）：
 *   · 说的是别的东西：「这个视频太长了」「这篇文章太细了」（对象词命中且没在说我）
 *   · 疑问/假设：「会不会太长了」「是不是太细了」
 *   · 夸奖/批评：「你真棒」「太干了」——不进来
 */

const CLAUSE_SPLIT = /[。！!？?；;\n]+/
const SUB_SPLIT = /[，,]+/

/**
 * 最新一条 direct user 消息的正文（role=user 且 source.kind=user；别的来源不算主人亲口）。
 * 只取最后一条：pre-step 拿到的 messages 是整个会话的列表，要是把所有 user 消息拼起来，
 * 之后每一轮都会把旧话重认一遍、重复入队。
 */
export function userTextFromMessages(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user' || m.source?.kind !== 'user') continue
    if (typeof m.content === 'string') return m.content.slice(0, 8000)
    if (!Array.isArray(m.content)) continue
    const t = m.content
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text).join('\n')
    if (t) return t.slice(0, 8000)
  }
  return ''
}

/** 小句里说的是别的东西（视频/文章/文档…）且没提「你/您（说/写/…）」→ 不算 */
const OTHER_OBJECT = /(视频|片子|影片|短片|电影|MV|文章|文档|书|这集|那集|一集|第[0-9一二三四五六七八九十]+集|课|讲座|论文|报告|日志|代码|文件|标题|简介|封面|歌词|旁白|字幕|稿子|剧本|表格|名单|计划|方案|简历|作业|题面)/
const ABOUT_MY_WORDS = /(你|您)(?:说|写|回|讲|发的|的话|这句|这条|这段)/
const HYPOTHETICAL = /(会不会|是不是|有没有)/

const SHORT = [
  // 以后 / 下次 + 表达要求（「以后短点」「下次少说点」；别把「长短跑」里的短算进来）
  /(?:以后|今后|下次|往后|平时)[^。！？\n]{0,10}(?:简短|少说|少写|啰嗦)/,
  /(?:以后|今后|下次|往后|平时)[^。！？\n]{0,10}(?<!长)短(?:一点|点|些)/,
  // 你（说的/话/这条）太长了
  /(?:你|您)(?:说话|回话|回复|写的|说的|回的|话|这句|这条|这段|的话).{0,4}(?:太|有点|那么|这么)(?:长|多|啰嗦)/,
  // 说得太长了 / 写太长了
  /(?:说话|回复|说|写|回)(?:得|的)?(?:太|有点太?|挺)(?:长|多|啰嗦)/,
  // 说短点 / 写短一点 / 写得简短一些（要到小句结尾：别把「答案写短版」算进来）
  /(?:说|写|回)(?:得|的)?(?:短|简短|精简)(?:一点|点|一些|些)?(?:吧|啊|嘛)?$/,
  // 少说点 / 少写点（句尾，不带后面的宾语）
  /(?:少说|少写|少回)(?:一点|点|些)?(?:吧|啊|嘛)?$/,
  // 不用写那么长 / 别太啰嗦 / 不必太详细（「长/多」要带说写回的动词：别把「别太长」的视频时长算进来）
  /(?:别|不要|不用|不必)(?:写|说|回|讲)(?:得|的)?(?:太|那么|这么)?(?:长|啰嗦|多)(?:了)?$/,
  /(?:别|不要)(?:太|那么|这么)?啰嗦(?:了)?$/,
  /(?:别|不要|不用|不必)(?:写|说|讲|回)?(?:得|的)?(?:太|那么|这么)?(?:详细|细)(?:了)?$/,
  // 单独的「短点」「简短点」
  /^(?:短|简短|精简)(?:一点|点|些)?(?:吧|啊|嘛)?$/,
]

const DETAIL = [
  // 以后/下次 + 细/详细/具体
  /(?:以后|今后|下次|往后|平时)[^。！？\n]{0,10}(?:细|详细|具体|展开)/,
  // 可以再细一点 / 能不能详细点 / 再细一点（要到小句结尾：别把「再详细看看」算进来）
  /(?:可以|能不能|能|再|多)(?:说|写|讲|回)?(?:得|的)?(?:再|更)?(?:详细|细|具体)(?:一点|点|些)?(?:说说|讲讲)?(?:吗|吧|啊|嘛)?$/,
  // 说详细点 / 写得具体一点（要到小句结尾：别把「讲具体的房间号」算进来）
  /(?:说|写|讲|回)(?:得|的)?(?:详细|具体)(?:一点|点|些)?(?:吧|啊|嘛)?$/,
  // 详细点讲 / 具体讲解 / 详细讲解一下（要到小句结尾：别把「具体讲义」算进来）
  /(?:详细|具体)(?:一点|点|些)?(?:说|讲|写|回)(?:说|讲|写|解)?(?:一下)?(?:吧|啊|嘛)?$/,
  // 多讲点 / 再多说点（句尾，要量词：别把「让他再写」算进来）
  /(?:多|再)(?:说|讲|写)(?:一点|点|些)(?:吧|啊|嘛)?$/,
  // 展开说说
  /展开(?:说|讲|写)/,
]

/** 「不详细讲 / 别写详细……」这类否定句不是在要细节（「别写详细」前面已算 short） */
const NEG_DETAIL = /(?:不|没|没有|别|不要|不用|不必)(?:写|说|讲|回)?(?:得|的)?(?:太|那么|这么)?(?:详细|具体|细)/

/** 「我说的有点多」是主人说他自己，不是对我的表达要求 */
const SELF_SPEECH = /我(?:说|写|讲|回)(?:的|得)/

/** 一段主人原话 → ['owner_explicit:short' | 'owner_explicit:detail', ...]（去重，最多各一条） */
export function ownerExplicitSignals(text) {
  const t = String(text || '').trim()
  if (!t) return []
  const out = new Set()
  const clauses = t.split(CLAUSE_SPLIT)
    .flatMap((c) => c.split(SUB_SPLIT))
    .map((c) => c.replace(/\s+/g, ''))
    .filter(Boolean)
  for (const c of clauses) {
    if (OTHER_OBJECT.test(c) && !ABOUT_MY_WORDS.test(c)) continue
    if (HYPOTHETICAL.test(c)) continue
    if (SELF_SPEECH.test(c)) continue
    if (SHORT.some((re) => re.test(c))) { out.add('owner_explicit:short'); continue }
    if (!NEG_DETAIL.test(c) && DETAIL.some((re) => re.test(c))) out.add('owner_explicit:detail')
  }
  return [...out]
}
