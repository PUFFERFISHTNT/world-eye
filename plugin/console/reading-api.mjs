import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { sendJson } from './http/router.mjs'

export function createReadingApi({ root: ROOT, readText, readJson, dayKey, logEdit, buildBookGraph }) {
  /* ── 读书（2026-11-02 20:3x 主人：「写读书笔记，专门放在控制台的一个栏目里面，
   * 每本书为一个整体，底下可以有很多，标上日期」）─────────────────────────
   * 存储是文件、不是数据库（跟着记忆一起 sync）：
   *   reading/<slug>/book.json     书的元信息
   *   reading/<slug>/notes/*.md    一篇笔记一个文件，文件名带日期
   *   reading/<slug>/media/*       封面和书里的图（笔记里写 ![](media/xxx.jpg)）
   * 只读给页面看；写的口只有「加一篇笔记」，落在本地。 */
  const READING_DIR = join(ROOT, 'reading')
  const readingClean = (s) => String(s || '').replace(/[^\w\u4e00-\u9fa5.-]/g, '').replace(/^\.+/, '').slice(0, 80)
  const readingFile = (s) => String(s || '').replace(/[^\w\u4e00-\u9fa5.-]/g, '').replace(/^\.+/, '').slice(0, 90)

  function readingEntry(slug, file) {
    const body = readText(join(READING_DIR, slug, 'notes', file))
    const t = body.match(/^#\s+(.+)$/m)
    const id = file.replace(/\.md$/, '')
    const date = (id.match(/\d{4}-\d{2}-\d{2}/) || [''])[0] || id.slice(0, 10)
    /* 同一天常有好几篇（文件名带时分），卡片上把时间也露出来，不然一排都是同一个日期 */
    const tm = id.match(/-(\d{2})(\d{2})$/)
    /* 标题在条目头上已经显示一次了，正文里去掉同样的开头，别读两遍 */
    const text = t ? body.replace(/^#\s+.+\n?/m, '') : body
    return { id, date, time: tm ? `${tm[1]}:${tm[2]}` : '', title: t ? t[1].trim() : '', body: text, words: text.replace(/\s/g, '').length }
  }

  function readingBooks() {
    let dirs = []
    try { dirs = readdirSync(READING_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return [] }
    const out = []
    for (const slug of dirs) {
      const dir = join(READING_DIR, slug)
      const meta = readJson(join(dir, 'book.json'), {}) || {}
      let files = []
      try { files = readdirSync(join(dir, 'notes')).filter((f) => f.endsWith('.md')).sort() } catch { /* 没笔记的书也留着 */ }
      const entries = files.map((f) => readingEntry(slug, f))
      const coverName = meta.cover || 'cover.jpg'
      out.push({
        slug,
        title: meta.title || slug,
        author: meta.author || '',
        status: meta.status || '在读',
        progress: meta.progress || '',
        source: meta.source || '',
        started: meta.started || '',
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        cover: existsSync(join(dir, 'media', readingFile(coverName))) ? `/api/reading/${encodeURIComponent(slug)}/media/${encodeURIComponent(coverName)}` : '',
        count: entries.length,
        words: entries.reduce((a, e) => a + e.words, 0),
        lastDate: entries.length ? entries[entries.length - 1].date : '',
      })
    }
    return out.sort((a, b) => String(b.lastDate || '').localeCompare(String(a.lastDate || '')))
  }

  function readingBook(slug) {
    const s = readingClean(slug)
    if (!s || !existsSync(join(READING_DIR, s))) return null
    const dir = join(READING_DIR, s)
    const meta = readJson(join(dir, 'book.json'), {}) || {}
    let files = []
    try { files = readdirSync(join(dir, 'notes')).filter((f) => f.endsWith('.md')).sort() } catch { /* 空书 */ }
    return {
      book: {
        slug: s, title: meta.title || s, author: meta.author || '', status: meta.status || '在读',
        progress: meta.progress || '', source: meta.source || '', started: meta.started || '',
        tags: Array.isArray(meta.tags) ? meta.tags : [],
      },
      entries: files.map((f) => readingEntry(s, f)),
      /* 这本书的知识点网（2026-11-03 04:5x）：有 points 才给，前端据此在书页上放「知识网」入口。 */
      graph: (() => {
        try {
          const g = buildBookGraph(ROOT, s)
          if (!g.nodes.length) return null
          return { points: g.stats.points, relations: g.stats.relations, chapters: g.stats.chapters, loadBearing: g.stats.loadBearing.slice(0, 3) }
        } catch { return null }
      })(),
    }
  }

  /* 读书笔记全文搜索（2026-11-02 20:5x 主人：「并加上搜索功能。可以搜索关键词去看」）。
   * 全本地、纯子串匹配：中文按字面，英文不分大小写；空格分开的多个词，全中的排前面。
   * 不做倒排索引 —— 现在十几篇笔记，每次读一遍文件比维护索引省事，也不会搜到旧版本。 */
  const readingPlain = (s) => String(s || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[\s|:-]{3,}$/gm, ' ')
    .replace(/[*`>#|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  function readingSearch(q, onlyBook) {
    const terms = String(q || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)
    if (!terms.length) return { q: '', terms: [], total: 0, hits: [] }
    let dirs = []
    try { dirs = readdirSync(READING_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch { /* 没这目录 */ }
    const one = readingClean(onlyBook)
    if (one) dirs = dirs.filter((d) => d === one)
    const hits = []
    for (const slug of dirs) {
      const dir = join(READING_DIR, slug)
      const meta = readJson(join(dir, 'book.json'), {}) || {}
      let files = []
      try { files = readdirSync(join(dir, 'notes')).filter((f) => f.endsWith('.md')).sort() } catch { continue }
      for (const f of files) {
        const e = readingEntry(slug, f)
        const hay = `${e.title}\n${e.body}`.toLowerCase()
        const plain = readingPlain(e.body)
        const plainLow = plain.toLowerCase()
        let score = 0, matched = 0, firstPos = -1
        for (const t of terms) {
          const inTitle = e.title.toLowerCase().includes(t)
          let count = 0, idx = hay.indexOf(t)
          while (idx >= 0 && count < 20) { count++; idx = hay.indexOf(t, idx + t.length) }
          if (inTitle || count) matched++
          if (inTitle) score += 8
          if (count) score += Math.min(count, 6) * (inTitle ? 1 : 2)
          if (firstPos < 0) {
            const p = plainLow.indexOf(t)
            if (p >= 0) firstPos = p
          }
        }
        if (!matched) continue
        const pos = firstPos < 0 ? 0 : firstPos
        const from = Math.max(0, pos - 40)
        const snippet = `${from ? '…' : ''}${plain.slice(from, pos + 120)}${pos + 120 < plain.length ? '…' : ''}`
        hits.push({ book: slug, bookTitle: meta.title || slug, id: e.id, date: e.date, time: e.time, title: e.title, words: e.words, matched, score, snippet })
      }
    }
    hits.sort((a, b) => b.matched - a.matched || b.score - a.score || String(b.date).localeCompare(String(a.date)))
    return { q: String(q), terms, total: hits.length, hits: hits.slice(0, 60) }
  }

  function saveReadingNote(slug, b) {
    const s = readingClean(slug)
    if (!s || !existsSync(join(READING_DIR, s))) return { ok: false, error: '没有这本书' }
    const body = String(b.body ?? '')
    if (!body.trim()) return { ok: false, error: '正文是空的' }
    const dir = join(READING_DIR, s, 'notes')
    mkdirSync(dir, { recursive: true })
    const date = (String(b.date || '').match(/^\d{4}-\d{2}-\d{2}/) || [dayKey()])[0]
    const now = new Date()
    const stamp = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`
    const rawId = String(b.id || `${date}-${stamp}`).replace(/[^\w-]/g, '')
    const id = rawId.slice(0, 40) || `${date}-${stamp}`
    writeFileSync(join(dir, `${id}.md`), body.replace(/\r\n/g, '\n').replace(/\n*$/, '\n'))
    logEdit({ kind: 'reading-note', book: s, note: id })
    return { ok: true, id, date }
  }

  function sendReadingMedia(res, slug, file) {
    const s = readingClean(slug)
    const f = readingFile(file)
    if (!s || !f) return sendJson(res, 404, { error: 'no such image' })
    const p = join(READING_DIR, s, 'media', f)
    if (!existsSync(p)) return sendJson(res, 404, { error: 'no such image' })
    const type = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' }[extname(p).toLowerCase()] || 'application/octet-stream'
    try {
      res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=120' })
      res.end(readFileSync(p))
    } catch { sendJson(res, 500, { error: 'read failed' }) }
  }
  return { readingBooks, readingBook, readingSearch, saveReadingNote, sendReadingMedia }
}
