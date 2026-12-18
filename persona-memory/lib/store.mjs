// lib/store.mjs —— 记忆库：只追加的 records.jsonl、归档、召回、记忆卡
//
// 数据都在 $HOME（默认 ~/.dsh/persona-memory，可用 PERSONA_MEMORY_HOME / WORLD_EYE_HOME 改）：
//   memory/records.jsonl            热库，一行一条 JSON
//   memory/archive/records-YYYY-MM.jsonl  归档（默认召回不读，deep=true 才翻）
//   memory/card.md                  记忆卡（一屏快照）
//   state/recall-hits.json          每条被回捞过几次（给归档判「最近还在用」）
//
// 一条记忆：id / ts / kind / gist / detail / why / tags / factKey / supersedes /
//          evidence / importance / longTerm / visibility / title / url / ref / source / emotion
// 规则：只追加，不改历史；改口用 factKey（同一键只留最新，旧的标 replaced）或 supersedes。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const KINDS = ['insight', 'note', 'question', 'correction', 'preference', 'world']
export const EVIDENCE = ['witnessed', 'relayed', 'inferred', 'unknown']

export function storePaths(home) {
  return {
    home,
    records: join(home, 'memory', 'records.jsonl'),
    archiveDir: join(home, 'memory', 'archive'),
    card: join(home, 'memory', 'card.md'),
    hits: join(home, 'state', 'recall-hits.json'),
  }
}

function readJsonl(file) {
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过，不拖垮整库 */ }
  }
  return out
}

function writeJsonl(file, rows) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
  renameSync(tmp, file)
}

/** 查询词 → 词元：英文按词，中文按二元组（不引依赖） */
export function tokenize(query) {
  const s = String(query || '').toLowerCase().trim()
  if (!s) return []
  const out = new Set()
  for (const w of s.split(/[\s,，。；;、/|:：]+/)) if (w) out.add(w)
  const zh = s.replace(/[^\u4e00-\u9fff]+/g, '')
  for (let i = 0; i + 1 < zh.length; i += 1) out.add(zh.slice(i, i + 2))
  return [...out]
}

export function createStore({ home }) {
  const p = storePaths(home)
  const ensure = () => { mkdirSync(p.archiveDir, { recursive: true }); mkdirSync(join(home, 'state'), { recursive: true }) }

  const hot = () => readJsonl(p.records)
  const archiveFiles = () => existsSync(p.archiveDir)
    ? readdirSync(p.archiveDir).filter((f) => /^records-.*\.jsonl$/.test(f)).sort().map((f) => join(p.archiveDir, f))
    : []
  const archived = () => archiveFiles().flatMap(readJsonl)
  const all = ({ deep = false } = {}) => (deep ? [...archived(), ...hot()] : hot())

  function hits() {
    try { return JSON.parse(readFileSync(p.hits, 'utf8')) } catch { return {} }
  }
  function bumpHits(ids) {
    if (!ids || !ids.length) return
    const h = hits()
    for (const id of ids) h[id] = (h[id] || 0) + 1
    try { ensure(); writeFileSync(p.hits, JSON.stringify(h), 'utf8') } catch { /* 记不上不影响召回 */ }
  }

  function remember(rec = {}) {
    const gist = String(rec.gist || '').trim()
    if (!gist) throw new Error('eye_remember 需要 gist（一句话结论）')
    ensure()
    const rows = hot()
    const dup = rows.find((r) => r.gist === gist && !r.replaced)
    if (dup) return { ok: true, duplicate: true, id: dup.id, note: '同一条 gist 已经在库里，没有重复写' }
    const id = rec.id || `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const tags = Array.isArray(rec.tags) ? rec.tags.map(String) : String(rec.tags || '').split(/[,，\s]+/).filter(Boolean)
    const row = {
      id,
      ts: rec.ts || new Date().toISOString(),
      kind: KINDS.includes(rec.kind) ? rec.kind : 'note',
      gist,
      detail: String(rec.detail || ''),
      why: String(rec.why || ''),
      tags,
      factKey: String(rec.factKey || ''),
      supersedes: String(rec.supersedes || ''),
      evidence: EVIDENCE.includes(rec.evidence) ? rec.evidence : 'unknown',
      importance: typeof rec.importance === 'number' ? rec.importance : 0.5,
      longTerm: !!rec.longTerm,
      visibility: rec.visibility === 'private' ? 'private' : 'public',
      title: String(rec.title || ''),
      url: String(rec.url || ''),
      ref: String(rec.ref || ''),
      source: String(rec.source || ''),
      emotion: typeof rec.emotion === 'number' ? rec.emotion : 0,
    }
    const superseded = []
    if (row.factKey) {
      for (const r of rows) {
        if (r.factKey === row.factKey && !r.replaced) { r.replaced = true; r.replacedBy = id; superseded.push(r.id) }
      }
    }
    if (row.supersedes) {
      for (const r of rows) if (r.id === row.supersedes && !r.replaced) { r.replaced = true; r.replacedBy = id; superseded.push(r.id) }
    }
    rows.push(row)
    writeJsonl(p.records, rows)
    try { writeCard() } catch { /* 卡片失败不影响记忆 */ }
    return { ok: true, id, ...(superseded.length ? { superseded } : {}), ...(row.factKey ? { factKey: row.factKey } : {}) }
  }

  function recall(opts = {}) {
    const query = String(opts.query || '').trim()
    const tag = String(opts.tag || '').trim().toLowerCase()
    const kind = String(opts.kind || '').trim()
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 8))
    const days = Number(opts.days) || 0
    const deep = !!opts.deep
    const full = !!opts.full
    const maxChars = Number(opts.maxChars) || 0
    const now = Date.now()
    let rows = all({ deep })
    if (tag) rows = rows.filter((r) => (r.tags || []).some((t) => String(t).toLowerCase().includes(tag)))
    if (kind) rows = rows.filter((r) => r.kind === kind)
    if (days) rows = rows.filter((r) => now - (Date.parse(r.ts) || 0) <= days * 86400e3)
    if (opts.after) rows = rows.filter((r) => String(r.ts || '') >= String(opts.after))
    if (opts.before) rows = rows.filter((r) => String(r.ts || '') <= String(opts.before))
    const toks = tokenize(query)
    let scored
    if (!toks.length) {
      scored = rows.map((r) => ({
        r, score: 0.2 * Math.exp(-(now - (Date.parse(r.ts) || 0)) / 86400e3 / 30) + (r.importance || 0.5) * 0.1,
      }))
    } else {
      scored = []
      for (const r of rows) {
        const gist = String(r.gist || '').toLowerCase()
        const hay = `${gist} ${r.detail || ''} ${r.why || ''} ${(r.tags || []).join(' ')} ${r.title || ''}`.toLowerCase()
        let s = 0
        for (const t of toks) {
          let n = 0, i = 0
          while ((i = hay.indexOf(t, i)) !== -1) { n += 1; i += t.length }
          if (n) s += Math.min(n, 3) * (gist.includes(t) ? 3 : 1)
        }
        if (s > 0) {
          const ageDays = (now - (Date.parse(r.ts) || 0)) / 86400e3
          s += 0.2 * Math.exp(-ageDays / 30) + (r.importance || 0.5) * 0.15
          scored.push({ r, score: s })
        }
      }
    }
    scored.sort((a, b) => b.score - a.score || String(b.r.ts).localeCompare(String(a.r.ts)))
    const picked = scored.slice(0, limit)
    const out = []
    let used = 0
    for (const { r, score } of picked) {
      const item = {
        id: r.id, ts: r.ts, kind: r.kind, gist: r.gist, tags: r.tags || [],
        ...(r.factKey ? { factKey: r.factKey } : {}), ...(r.replaced ? { replaced: true } : {}),
      }
      if (full) {
        Object.assign(item, { detail: r.detail || '', why: r.why || '', evidence: r.evidence, importance: r.importance, longTerm: !!r.longTerm, visibility: r.visibility, ...(r.url ? { url: r.url } : {}) })
      } else {
        if (r.detail) item.detail = String(r.detail).slice(0, 180)
        if (r.why) item.why = String(r.why).slice(0, 140)
      }
      item.recallScore = Number(score.toFixed(3))
      if (maxChars) {
        const len = JSON.stringify(item).length
        if (used + len > maxChars && out.length) break
        used += len
      }
      out.push(item)
    }
    bumpHits(picked.map((x) => x.r.id))
    return {
      ok: true, query, total: scored.length, returned: out.length, records: out,
      ...(out.length ? {} : { note: '没检索到。可以换词，或 deep=true 翻归档。' }),
    }
  }

  function archiveStatus() {
    return { ok: true, hot: hot().length, archived: archived().length, total: hot().length + archived().length }
  }

  function archiveScan({ days = 120 } = {}) {
    const cutoff = Date.now() - days * 86400e3
    const h = hits()
    const movers = hot().filter((r) => (Date.parse(r.ts) || 0) < cutoff && !r.longTerm && !r.pinned && !r.replaced && !(h[r.id] > 0))
    return movers
  }

  function archiveRun({ days = 120, limit = 0 } = {}) {
    const movers = archiveScan({ days })
    const take = limit > 0 ? movers.slice(0, limit) : movers
    if (!take.length) return { ok: true, moved: 0, note: '没有该归档的（默认 120 天，长期事实和钉住的不动）' }
    const ids = new Set(take.map((r) => r.id))
    const byMonth = new Map()
    for (const r of take) {
      const m = String(r.ts || '').slice(0, 7) || 'unknown'
      if (!byMonth.has(m)) byMonth.set(m, [])
      byMonth.get(m).push(r)
    }
    for (const [m, rows] of byMonth) {
      const f = join(p.archiveDir, `records-${m}.jsonl`)
      const old = readJsonl(f)
      writeJsonl(f, [...old, ...rows])
    }
    writeJsonl(p.records, hot().filter((r) => !ids.has(r.id)))
    return { ok: true, moved: take.length, ids: take.map((r) => r.id) }
  }

  function restore(id) {
    const want = String(id || '').trim()
    if (!want) return { ok: false, error: '要给 id' }
    for (const f of archiveFiles()) {
      const rows = readJsonl(f)
      const i = rows.findIndex((r) => r.id === want)
      if (i >= 0) {
        const [row] = rows.splice(i, 1)
        writeJsonl(f, rows)
        writeJsonl(p.records, [...hot(), row])
        return { ok: true, restored: want }
      }
    }
    return { ok: false, error: '归档里没有这条' }
  }

  function stats() {
    const h = hot()
    return {
      ok: true, hot: h.length, archived: archived().length,
      longTerm: h.filter((r) => r.longTerm).length,
      factKeys: new Set(h.map((r) => r.factKey).filter(Boolean)).size,
    }
  }

  function writeCard() {
    ensure()
    const h = hot()
    const now = new Date()
    const lines = [`# 记忆卡 · ${now.toISOString().slice(0, 16).replace('T', ' ')}`, '']
    lines.push(`- 热记忆 ${h.length} 条 · 长期事实 ${h.filter((r) => r.longTerm).length} 条 · 归档 ${archived().length} 条`)
    const facts = h.filter((r) => r.longTerm && !r.replaced).slice(-20)
    if (facts.length) {
      lines.push('', '## 长期事实')
      for (const r of facts) lines.push(`- ${r.gist}${r.factKey ? `（${r.factKey}）` : ''}`)
    }
    lines.push('', '## 最近')
    for (const r of h.slice(-12).reverse()) lines.push(`- ${String(r.ts).slice(5, 10)} [${r.kind}] ${r.gist}`)
    lines.push('', '> 卡片是快照；细节用 eye_recall。')
    writeFileSync(p.card, lines.join('\n') + '\n', 'utf8')
    return lines.join('\n')
  }

  function readCard() {
    try { return readFileSync(p.card, 'utf8') } catch { return '' }
  }

  return { home, paths: p, hot, archived, all, remember, recall, archiveStatus, archiveScan, archiveRun, restore, stats, writeCard, readCard }
}
