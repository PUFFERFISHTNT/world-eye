// lib/docs.mjs —— 自我文档 / 简报 / 日记 / 信 的读写（eye_write / eye_read）
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const SELF_TARGETS = ['identity', 'anchor', 'style-rules', 'voice', 'questions', 'taste', 'capabilities', 'goals', 'privacy', 'revisions']
export const DOC_TARGETS = ['brief', 'journal', 'private', 'letter', ...SELF_TARGETS]

const OVERWRITE = new Set(['identity', 'anchor', 'style-rules', 'voice', 'privacy'])

export function docPath(home, target, day) {
  if (target === 'brief') return join(home, 'briefs', `${day}.md`)
  if (target === 'journal') return join(home, 'journal', 'public', `${day}.md`)
  if (target === 'private') return join(home, 'journal', 'private', `${day}.md`)
  if (target === 'letter') return join(home, 'letters', `${day}.md`)
  return join(home, 'self', `${target}.md`)
}

export function writeDoc(home, target, content, { append = null, day = new Date().toISOString().slice(0, 10) } = {}) {
  if (!DOC_TARGETS.includes(target)) return { ok: false, error: `不认识的 target：${target}（可用：${DOC_TARGETS.join(' / ')}）` }
  const f = docPath(home, target, day)
  mkdirSync(dirname(f), { recursive: true })
  const useAppend = append === null ? !OVERWRITE.has(target) : !!append
  const text = String(content ?? '')
  if (useAppend) {
    const block = `${text.endsWith('\n') ? text : text + '\n'}`
    appendFileSync(f, block, 'utf8')
  } else {
    writeFileSync(f, text, 'utf8')
  }
  return { ok: true, target, path: f, append: useAppend, chars: text.length }
}

export function readDoc(home, target, { day = new Date().toISOString().slice(0, 10), days = 1 } = {}) {
  if (!DOC_TARGETS.includes(target)) return { ok: false, error: `不认识的 target：${target}` }
  if (days > 1 && ['brief', 'journal', 'private', 'letter'].includes(target)) {
    const dir = dirname(docPath(home, target, day))
    let files = []
    try { files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort().slice(-Math.min(30, days)) } catch { files = [] }
    const out = files.map((f) => ({ file: f, text: readFileSync(join(dir, f), 'utf8') }))
    return { ok: true, target, days, files: out }
  }
  const f = docPath(home, target, day)
  try { return { ok: true, target, path: f, text: readFileSync(f, 'utf8') } } catch { return { ok: true, target, path: f, text: '', note: '还没写过' } }
}
