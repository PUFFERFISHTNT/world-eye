import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as caps from '../capabilities.mjs'

/** 提示词两层：用户层优先、框架层兜底（2026-11-24 开源准备）。
 *  ~/.dsh/world-eye/prompts/<name>.md 存在 = 完全替换 base；<name>.extra.md = 追加在 base 后面。 */
export function readPromptLayer(pluginDir, name, home) {
  const base = join(pluginDir, 'prompts', name)
  const personalDir = join(home || process.env.WORLD_EYE_HOME || join(process.env.HOME || '', '.dsh', 'world-eye'), 'prompts')
  const personal = join(personalDir, name)
  const extra = join(personalDir, name.replace(/\.md$/, '.extra.md'))
  try {
    const main = existsSync(personal) ? readFileSync(personal, 'utf8') : existsSync(base) ? readFileSync(base, 'utf8') : ''
    const tail = existsSync(extra) ? `\n\n${readFileSync(extra, 'utf8')}` : ''
    return main + tail
  } catch { return '' }
}

/* 🧰 工具与连接速查，起手自动挂进三班系统提示词（2026-11-08 15:5x 主人：
   「我发现一个大问题，你记忆里面没有工具的使用方法的记忆，每次都要我重新说一遍要用什么工具」
   「特别是天数的连接方式我看到了好几次新会话不知道怎么连」「像一个办法解决这个问题很严重的问题。完全不记得」）。
   光写一句「记得去翻 self/toolbook.md」还是靠我自觉想起来 —— 所以直接把那张索引表取出来挂上。
   表只有一份源（self/toolbook.md 的「## 索引」段），改表即改提示词，不另抄。 */
export function readToolbookIndex(home) {
  const root = home || process.env.WORLD_EYE_HOME || join(process.env.HOME || '', '.dsh', 'world-eye')
  const file = join(root, 'self', 'toolbook.md')
  try {
    const md = readFileSync(file, 'utf8')
    const m = md.match(/## 索引[^\n]*\n([\s\S]*?)\n\s*---/)
    const body = m && m[1].trim()
    if (!body) return ''
    return '\n\n## 🧰 工具与连接（起手自带，别凭记忆摸索）\n\n'
      + `下面是跑通过的命令表；要用外部工具或连机器之前先照这张表，新跑通的写回 \`${file}\`。\n\n`
      + body
  } catch { return '' }
}

/* ⭐ 2026-11-17：能力舱索引 —— 每班只注入两行（开着的名单 + 关着几条）。
   详细目录不塞提示词（那等于自己造 AI 味），要查走 eye_cap 或 self/capabilities-index.md。 */
export function readCapabilityIndex(home) {
  const root = home || process.env.WORLD_EYE_HOME || join(process.env.HOME || '', '.dsh', 'world-eye')
  try { return caps.promptIndex(root) } catch { return '' }
}

/* ⭐ 2026-11-26 00:2x 主人：「提示词里面看错题本和 toolbook 和记忆等等的都在吧」。
   错题本正文不进提示词（会越堆越长），但**索引**要进——不然想不起去翻那本。
   只多六行，换一句「似曾相识」时知道往哪查。 */
export function readLessonIndex(home) {
  const root = home || process.env.WORLD_EYE_HOME || join(process.env.HOME || '', '.dsh', 'world-eye')
  const file = join(root, 'self', 'lesson-book.md')
  try {
    const md = readFileSync(file, 'utf8')
    const m = md.match(/## 索引[^\n]*\n([\s\S]*?)\n\s*---/)
    const body = m && m[1].trim()
    if (!body) return ''
    return `\n\n## 🩹 错题本索引（踩过的坑，似曾相识就先翻这份 \`${file}\`）\n\n${body}`
  } catch { return '' }
}
