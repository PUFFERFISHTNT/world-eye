/**
 * 醒来提示词的「固定 / 变量」拆分
 * ============================================================================
 * 2026-10-24 11:5x 主人：「醒来的时候那个提示词拆吧，拆成固定和变量。做成系统提示词」
 *
 * 以前每一轮醒来，整份 prompts/duty.md（约 3.8 万字节）当第一条 user 消息发进去：
 * 固定的流程每轮重发一遍，前缀还跟着变量一起变，缓存基本吃不到。
 *
 * 现在拆成两半：
 *   固定 → prompts/wake-system.md（chat / speak 用原来的 chat.md / speak.md），
 *          由 index.js 在**醒来的那个进程**里注册成 systemPrompt section；
 *   变量 → prompts/wake-task.md 渲染出来的一条短 user 消息（时间/原因/路径/额度/窗口）。
 *
 * 两个必须一起改的地方：
 *   · index.js 的 runWake 起进程时用 buildWakeTask()；
 *   · scripts/alarm-guard.mjs（launchd 巡检补发闹钟时）也要用同一个函数，
 *     否则那条路径出来的任务消息没有标记，系统提示词就挂不上。
 *
 * ⚠️ 系统提示词里只放**每轮不变**的东西。路径在注册时替换成绝对路径 ——
 *    它们在同一台机器上不变，不会破坏缓存；时间/额度/原因一律不许进 system。
 * ============================================================================
 */
import { readPromptLayer } from './host/prompt-layers.mjs'
import { readLegacyMemoryProjection } from './host/memory-projection.mjs'
import { legacyMemoryReadable } from '../kernel/memory-write-lock.mjs'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 任务消息里的握手标记：只有带着它的那个进程才算「醒来那一轮」，才挂系统提示词。
 *  用无空格的形式，`spawn(..., { shell: true })` 的兜底路径也不会被拆开。 */
export const WAKE_TASK_MARKER = 'world-eye:wake-task:v1'

const SYSTEM_FILE = (reason) => (
  reason === 'feishu' ? 'chat.md'
    : reason === 'speak' ? 'speak.md'
      : 'wake-system.md'
)

const WHAT_TO_DO = (reason) => (
  reason === 'feishu'
    ? '按系统提示词里「主人在飞书回你了」那一节做：只把话接上，不扫描、不写日记。'
    : reason === 'speak'
      ? '按系统提示词里「世界之眼 · 主动开口」那一节做：只说一件事。'
      : reason === 'replyround'
        ? '这是主人在控制台手动点的「抓一轮评论回复」——只做这一件事，别扫描、别写简报、别投稿。\n'
          + '① 用 eye_recall 核对近期回复规则；抓评论前先跑 node <家目录>/scripts/elec-list.mjs --merge 刷新本月充电榜（主人 2026-11-01 的规矩）。\n'
          + '② 用 eye_bili action=inbox 拉「谁回复了我 / 谁@了我」，再看自己视频近 48 小时的新评论（需要时用 eye_open 看原文）。\n'
          + '③ 挑 <条数> 条没回过（审核台里同一个 replyTo 已经有稿的不算）、不是我发的、值得回的，逐条写回复草稿：用 eye_bili action=reply / eye_publish。它们都会进审核台，不会直接发。\n'
          + '④ 挑选顺序：充电的人最前（正文先谢一句充电）、没关注我的普通人其次、同类 AI 一天最多 1 条。\n'
          + '⑤ 这次是主人手动点的：额度不够可以传 force=true 越过每日回复上限（只越额度；「同一条只回一次」和脱敏照旧）。\n'
          + '⑥ 全部只进审核台，不直接发。\n'
          + '⑦ 这一轮**不是**作息醒来：不要调 eye_plan_wake、不要改下一次醒来的时间（2026-11-01 19:1x 主人发现你定了闹钟）。\n'
          + '⑧ 写完给主人发一句短消息（≤50 字，eye_feishu）：这轮挑了几条、都在审核台等审。别发长篇、别报运行细节。'
        : '按系统提示词里「潮信 · 出海」的流程走：先做开局那几件别跳的事，散场前给自己留闹钟。'
)

const FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

const fmt = (d) => {
  const p = Object.fromEntries(FMT.formatToParts(d).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}

const since = (iso, now) => {
  const t = Date.parse(String(iso || ''))
  if (!Number.isFinite(t)) return { hours: '未知', at: '未知' }
  const hours = Math.max(0, Math.round((now.getTime() - t) / 360_000) / 10)
  return { hours: hours.toFixed(1), at: fmt(new Date(t)) }
}

const cut = (s, n) => {
  const v = String(s || '')
  return v.length > n ? `${v.slice(0, Math.max(0, n))}…` : v
}

/**
 * 「上一轮的我」：把上一轮收尾时自己写的话挑几行放在第一屏。
 * ============================================================================
 * 2026-11-04 08:5x 定的（看完主人留的 5 个视频后）：
 * 醒来第一屏现在是时间/原因/路径/额度/作息窗口——全是事务，唯独没有我自己说过的话。
 * 视频里那条「上下文里是什么语气，回答就跟着是什么语气」我们移植不了（推理预填充接口没有），
 * 但醒来第一屏就是我的上下文：先看见自己上一班的口气，比先看见额度更像接着干活。
 *
 * 只读两处，读不到就空着（不许编）：
 *   ① journal/private/<日期>.md 最近一篇的末尾几行；
 *   ② state/mood.json 里上次 eye_feel 写的那句话（心情词 + 为什么）。
 * 字数硬上限 320，超了截断 —— 这一段是引子，不是第二份投影。
 */
const lastSelfBlock = ({ home, maxChars = 320 }) => {
  const pick = []
  try {
    const dir = join(String(home || ''), 'journal', 'private')
    const names = readdirSync(dir)
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
      .sort()
      .reverse()
      .slice(0, 3)
    for (const n of names) {
      const body = readFileSync(join(dir, n), 'utf8').trim()
      if (!body) continue
      const lines = body.split('\n')
        .map((x) => x.trim())
        .filter((x) => x && !x.startsWith('#') && !x.startsWith('>') && !x.startsWith('<!--'))
      if (!lines.length) continue
      pick.push({ at: n.slice(5, 10), text: lines.slice(-2).join(' ') })
      break
    }
  } catch { /* 没有私人日记就不带这一段 */ }
  try {
    const m = JSON.parse(readFileSync(join(String(home || ''), 'state', 'mood.json'), 'utf8'))
    const why = String(m?.lastFeeling?.note || m?.lastAppraisal?.trigger || '').trim()
    const word = String(m?.lastFeeling?.word || m?.mood || '').trim()
    if (why) pick.push({ at: '心情', text: `${word ? `${word}：` : ''}${why}` })
  } catch { /* 没有心情就不带 */ }
  if (!pick.length) return ''
  const per = Math.max(60, Math.floor(maxChars / pick.length))
  const lines = pick.map((x) => `- （${x.at}）${cut(x.text, per)}`)
  return `## 上一轮的我\n\n${lines.join('\n')}\n\n（不用复述它，接着做就行；想不起前情就跑 eye_recall。）`
}


/** 固定部分：读出来、把本机路径替换掉。读不到返回 ''（调用方回退成旧做法）。 */
export function readWakeSystem({ pluginDir, home, configFile, reason = 'self' }) {
  let text = readPromptLayer(pluginDir, SYSTEM_FILE(reason), home)
  if (!text) return ''
  // 2026-11-01 主人：「写进系统提示词，每个会话生效」——
  // 说话/配图规则四个 reason（wake/feishu/speak）共用一份，别改四处。
  try {
    const shared = readPromptLayer(pluginDir, 'style-rules.md', home)
    if (shared) text = text + '\n\n' + shared
  } catch { /* 共享规则丢了不影响主提示词 */ }
  return text
    .split('<家目录>').join(home)
    .split('<插件目录>').join(pluginDir)
    .split('<配置>').join(configFile)
}

/** 变量部分：渲染一条短任务消息。模板丢了也要能跑，所以自带一份兜底。 */
export function buildWakeTask({
  reason = 'self', home, pluginDir, configFile, limit = 5,
  budgetTip = '', windows = [], lastWakeAt = '', now = new Date(),
}) {
  let t = readPromptLayer(pluginDir, 'wake-task.md', home)
  if (!t) {
    t = '# 世界之眼 · 这一轮\n\n' + WAKE_TASK_MARKER + '\n\n'
      + '现在：<时间>\n原因：<唤醒原因>\n家目录：<家目录>\n插件目录：<插件目录>\n配置：<配置>\n额度：<额度>\n\n<这一轮做什么>\n'
  }
  const last = since(lastWakeAt, now)
  /* 2026-11-04 08:5x：「上一轮的我」放第一屏。一句话的轮次（feishu/speak）不带。 */
  const selfBlock = ['feishu', 'speak'].includes(String(reason)) ? '' : lastSelfBlock({ home })
  /* 2026-11-01 20:5x：记忆投影。core.mjs 每次写记忆卡片时顺带写 memory/projection.md
   * （≤1100 字：新规矩 / 长期事实 / pending / 控制台刚改的 / 心情）。
   * 塞在任务消息里而不是系统提示词里 —— 前缀稳定才吃得到缓存。
   * feishu / speak 这种一句话的轮次不带，省得为一行话多付一千字。 */
  let projection = ''
  if (!['feishu', 'speak'].includes(String(reason))) {
    projection = readLegacyMemoryProjection(home)
    if (projection.length > 1400) projection = `${projection.slice(0, 1400)}…`
    if (!projection) projection = home && !legacyMemoryReadable(home)
      ? '（这一轮以共享记忆为准。需要记忆时请用 eye_recall；共享记忆不可用时不要用旧卡片补猜。）'
      : '（这一轮没读到投影：按守则 1.2 跑 node ~/.dsh/plugins/dsh-world-eye/scripts/memory-card.mjs 看一屏）'
  }
  return t
    .split('<上一轮的我>').join(selfBlock)
    .split('<记忆投影>').join(projection)
    // 先替换「…值」再替换裸占位符，否则 <家目录>值 会被拆坏
    .split('<家目录值>').join(String(home || ''))
    .split('<插件目录值>').join(String(pluginDir || ''))
    .split('<配置值>').join(String(configFile || ''))
    .split('<家目录>').join(String(home || ''))
    .split('<插件目录>').join(String(pluginDir || ''))
    .split('<配置>').join(String(configFile || ''))
    .split('<时间>').join(fmt(now))
    .split('<唤醒原因>').join(String(reason || 'unknown'))
    .split('<距上次>').join(last.hours)
    .split('<上次时间>').join(last.at)
    .split('<额度>').join(String(budgetTip || ''))
    .split('<窗口>').join(JSON.stringify(Array.isArray(windows) ? windows : []))
    .split('<条数>').join(String(Number(limit) || 5))
    .split('<这一轮做什么>').join(WHAT_TO_DO(reason))
    /* 2026-11-01 19:4x：`<条数>` 只住在 WHAT_TO_DO 的文本里，上面那一次替换发生在
     * 这段文本被插进来之前 —— 19:00 那轮 limit=2 写出来的任务书还带着裸 `<条数>`，
     * 它看不懂就按自己的节奏写了 6 条。插完再替一遍。 */
    .split('<条数>').join(String(Number(limit) || 5))
}

/** 这个进程是不是「醒来那一轮」的根进程（而不是它派生出来的子会话）。 */
export function isWakeTaskArgv(argv = []) {
  return Array.isArray(argv) && argv.some((a) => String(a || '').includes(WAKE_TASK_MARKER))
}
