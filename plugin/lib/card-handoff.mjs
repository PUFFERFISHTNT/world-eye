/**
 * lib/card-handoff.mjs —— 「上一班收尾」自动接续（卡片之间不靠运气）
 * ============================================================================
 * 2026-11-07 01:5x 主人：「总感觉你对之前一个卡片的信息了解的不全如果没做交接」
 *             「有没有什么办法能解决这个问题」
 *
 * 病根：普通换班（说完一句就收工）**不写交接单**，只有上下文到 line 250k 才写
 * handover note；新卡片手里只有记忆投影 + pending，上一班改了什么、最后跟主人
 * 说了什么、日志里怎么收的尾，确实会断。
 *
 * 这个模块不要求模型多写一个字：直接从盘上已有的三处抓——
 *   ① comms/<日期>.md 里上一班最后发给主人的话（那是按规矩写的两块收尾）；
 *   ② attendant.log 里上一班接的活（「门房：接单 pid=… → 原话」）；
 *   ③ 上一班 door-*.log 的尾部（改了什么 / 验证过 / 待验收，原样但截断）。
 *
 * 拼成一段 markdown，由 door-task 模板的 <上一班> 占位符塞进新班任务。
 * ============================================================================
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const pad = (n) => String(n).padStart(2, '0')

function dayKey(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function readText(f, max = 4_000_000) {
  try {
    if (!existsSync(f)) return ''
    const st = statSync(f)
    if (st.size > max) {
      // 大文件只读尾部（attendant.log 会到几 MB）
      const fd = readFileSync(f)
      return fd.subarray(Math.max(0, fd.length - max)).toString('utf8')
    }
    return readFileSync(f, 'utf8')
  } catch { return '' }
}

/** ① 上一班最后发给主人的话（comms 日记，直接过滤 inbound 回执） */
export function lastSpokenToOwner(root, { maxLines = 2, maxChars = 480 } = {}) {
  const out = []
  const now = new Date()
  for (let i = 0; i < 2 && out.length < maxLines; i += 1) {
    const d = new Date(now.getTime() - i * 86400_000)
    const f = join(root, 'comms', `${dayKey(d)}.md`)
    const text = readText(f)
    if (!text) continue
    const rows = []
    for (const line of text.split('\n')) {
      const m = line.match(/^-\s+(\d{2}:\d{2}:\d{2})\s+\[[a-z]+\]\s+我发给主人：(.*)$/)
      if (!m) continue
      if (/\[inbound\]/.test(line)) continue
      rows.push({ at: m[1], text: String(m[2] || '').trim() })
    }
    for (let j = rows.length - 1; j >= 0 && out.length < maxLines; j -= 1) {
      out.push({ day: dayKey(d), ...rows[j] })
    }
  }
  return out.map((r) => `- ${r.at} ${String(r.text).slice(0, maxChars)}`)
}

/** ② 上一班接的活（值守日志里最后几条「接单」） */
export function lastTasks(doorDir, { maxLines = 3, maxChars = 160 } = {}) {
  const text = readText(join(doorDir, 'attendant.log'), 800_000)
  if (!text) return []
  const rows = []
  const re = /门房：接单 pid=\d+ → ([\s\S]*?)(?=\n\[|$)/g
  let m
  while ((m = re.exec(text))) {
    const body = String(m[1] || '').replace(/\s+/g, ' ').trim()
    if (body) rows.push(body)
  }
  return rows.slice(-maxLines).reverse().map((t) => `- ${t.slice(0, maxChars)}`)
}

/** ③ 上一班日志尾部（doorPrompt 调用时还没建本班日志，最新一份就是上一班） */
export function lastDoorLogTail(doorDir, { chars = 1500 } = {}) {
  try {
    const dir = join(doorDir, 'logs')
    if (!existsSync(dir)) return ''
    const files = readdirSync(dir)
      .filter((f) => /^(door|qq)-.*\.log$/.test(f))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    if (!files.length) return ''
    const text = readText(join(dir, files[0].f), 2_000_000)
    const tail = text.slice(-chars).trim()
    return tail
  } catch { return '' }
}

/** 拼成一段给新班看的 markdown；没有可用信息时返回 ''（模板那行就空着） */
export function prevCardSummary({ root, doorDir, tailChars = 1500 } = {}) {
  if (!root || !doorDir) return ''
  const said = lastSpokenToOwner(root)
  const tasks = lastTasks(doorDir)
  const tail = lastDoorLogTail(doorDir, { chars: tailChars })
  if (!said.length && !tasks.length && !tail) return ''
  const parts = []
  parts.push('> 这一段是**自动接的**，不是上一班手写的交接：上一班说了什么、接了什么活、日志怎么收的尾都在下面。')
  if (tasks.length) parts.push(`**上一班接的活（最近的在上）**\n${tasks.join('\n')}`)
  if (said.length) parts.push(`**上一班最后对主人说的话（最近的在上）**\n${said.join('\n')}`)
  if (tail) {
    /* 用 ~~~ 包，别让尾部里本身就有的 ``` 把模板的代码块提前闭合。 */
    const safe = String(tail).replace(/~~~/g, '~~ ~')
    parts.push('**上一班日志尾部（原样，可能夹着思考；要细节去翻那班日志）**\n~~~\n' + safe + '\n~~~')
  }
  return parts.join('\n\n') + '\n'
}
