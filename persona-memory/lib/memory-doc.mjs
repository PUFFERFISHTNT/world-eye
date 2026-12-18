/**
 * lib/memory-doc.mjs —— 把记忆库渲染成「全文版」markdown（给飞书「记忆库」用）
 * ============================================================================
 * 2026-10-24 13:19 主人：「没事记忆库里面就放全文，不要少」。
 * 之前推的是 memory/index.md（85 条的总数 + 最近 20 条一句话），他在飞书里
 * 想看某条细节还得回来问我。现在改成全量：每条记忆的 gist、detail、why、
 * 标签、来源/标题/链接、时间、id 全部渲染出来。
 *
 * 这里是**纯函数**：只读 records.jsonl + archive/records-*.jsonl，不写文件、
 * 不发网络请求。core.mjs 在同步 feishu 的 memory 那本时调用它。
 *
 * 两个必须注意的小坑：
 *   · 飞书 docx 的 markdown 解析器会把成对的 $...$ 当公式、把行首 -/#/|/> 当结构；
 *     所以这里把字段都压成一行、加「细节：/为什么记：」前缀，并把 $ 换成全角＄；
 *   · 空行/空字段不产生块（飞书拒收空 text_run，一批里有一个就整批失败）。
 * ============================================================================
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

const flat = (v) => String(v ?? '')
  .replace(/\r/g, '')
  .replace(/\s*\n+\s*/g, ' ')
  .replace(/\$/g, '＄')          // 别让飞书把成对的 $ 当 KaTeX 公式吞掉
  .replace(/\s+/g, ' ')
  .trim()

const stamp = (iso) => {
  const d = new Date(String(iso || ''))
  if (Number.isNaN(d.getTime())) return ''
  const p = Object.fromEntries(FMT.formatToParts(d).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}
const dayOf = (iso) => stamp(iso).slice(0, 10)

const readLines = (file) => {
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try { out.push(JSON.parse(s)) } catch { /* 坏行跳过，别让一行坏整篇 */ }
  }
  return out
}

/** @returns {string} 全量记忆的 markdown（按天分组、时间倒序） */
export function memoryFullMarkdown({ memoryDir, now = new Date() } = {}) {
  if (!memoryDir) throw new Error('memoryFullMarkdown 需要 memoryDir')
  const hot = readLines(join(memoryDir, 'records.jsonl'))
  let archNames = []
  try { archNames = readdirSync(join(memoryDir, 'archive')).filter((n) => /^records-\d{4}-\d{2}\.jsonl$/.test(n)).sort() } catch { archNames = [] }
  const archived = archNames.flatMap((name) => readLines(join(memoryDir, 'archive', name)))
  const all = [...hot, ...archived]
  if (!all.length) return ''

  const rows = all
    .map((r) => ({
      ...r,
      __ts: Number.isFinite(Date.parse(String(r.ts || ''))) ? Date.parse(String(r.ts)) : 0,
      __day: flat(r.day) || dayOf(r.ts),
    }))
    .sort((a, b) => b.__ts - a.__ts)

  const byDay = new Map()
  for (const r of rows) {
    const d = r.__day || '未知日期'
    if (!byDay.has(d)) byDay.set(d, [])
    byDay.get(d).push(r)
  }
  const days = [...byDay.entries()].sort((a, b) => {
    const ta = Math.max(...a[1].map((r) => r.__ts))
    const tb = Math.max(...b[1].map((r) => r.__ts))
    return tb - ta
  })

  const out = []
  out.push(`## 全量 ${rows.length} 条（含归档 ${archived.length} 条）`)
  out.push('')
  // ⭐ 2026-10-24 14:5x：这里原来写「自动生成于 时:分」，每次渲染都变 → hash 每次不同，
  //   feishu 的 10 分钟 sweep 每轮都把 6 万字整篇重写一遍。只留日期，内容没变就跳过。
  out.push(`每条都保留 gist、细节、为什么记、标签、来源/标题/链接、时间与 id；按时间倒序。生成于 ${stamp(now.toISOString()).slice(0, 10)}。`)
  out.push('')
  out.push('> 这是全文版。要按关键词找，用 eye_recall；要逐条读，往下翻或按日期看。')
  out.push('')

  for (const [day, list] of days) {
    out.push(`## ${day} · ${list.length} 条`)
    out.push('')
    for (const r of list) {
      const hhmm = stamp(r.ts).slice(11) || '--:--'
      const gist = flat(r.gist) || flat(r.title) || '(无标题)'
      // ⭐ 2026-11-06：原来一条记忆压成 4 个块（小标题 + 细节 + 为什么 + 标签行），
      //   1148 条 = 4600+ 块，飞书整篇重写时报 1770007「too many children in block」，
      //   从 06:07 起每 10 分钟失败一次、连续 3 次被闸挡住不再重试。
      //   改成一条记忆 = 一个段落块（字段全保留，只是并到一行），总数降到 ~1180。
      const parts = [`**${hhmm} · ${flat(r.kind) || 'note'}**　${gist}`]
      const detail = flat(r.detail)
      if (detail) parts.push(`细节：${detail}`)
      const why = flat(r.why)
      if (why) parts.push(`为什么记：${why}`)
      const bits = []
      const tags = Array.isArray(r.tags) ? r.tags.map(flat).filter(Boolean) : []
      if (tags.length) bits.push(`标签：${tags.join('、')}`)
      if (flat(r.source)) bits.push(`来源：${flat(r.source)}`)
      if (flat(r.title)) bits.push(`标题：${flat(r.title)}`)
      const link = flat(r.url) || flat(r.ref)
      if (link) bits.push(`链接：${link}`)
      if (stamp(r.ts)) bits.push(`时间：${stamp(r.ts)}`)
      if (flat(r.id)) bits.push(`id：${flat(r.id)}`)
      if (bits.length) parts.push(bits.join(' ｜ '))
      out.push(parts.join(' '))
      out.push('')
    }
    out.push('---')
    out.push('')
  }

  out.push(`（共 ${rows.length} 条；热 ${hot.length} / 归档 ${archived.length}；本页每次同步自动重写，不删任何一条。）`)
  return out.join('\n')
}

/** 给命令行/自检用：node lib/memory-doc.mjs [memoryDir] */
if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] || join(process.env.PERSONA_MEMORY_HOME || process.env.WORLD_EYE_HOME || join(process.env.HOME || '', '.dsh', 'persona-memory'), 'memory')
  const md = memoryFullMarkdown({ memoryDir: dir })
  if (!existsSync(join(dir, 'records.jsonl'))) {
    console.error(`找不到 ${join(dir, 'records.jsonl')}`)
    process.exit(1)
  }
  console.log(md)
}
