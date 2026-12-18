/**
 * lib/fts.mjs —— 能力舱「SQLite FTS 索引」
 * ============================================================================
 * 世界之眼 recall 第三路搬进插件（2026-12-19）：派生层 memory/index.sqlite（node:sqlite FTS5）。
 *
 *   · 事实源只有 memory/records.jsonl（含 archive/*.jsonl，调用方把 all() 传进来）；
 *     index.sqlite 可以随时删掉重建，删了不影响任何一条记忆，不是事实源。
 *   · node:sqlite 是实验特性，**用到才加载**；拿不到 / 索引坏了 → 一律返回 null，
 *     召回自然退回 BM25 / 语义两路，不报错。
 *   · 和 store.mjs 的 tokenize 同一套分词（中文二字滑窗 + 英文整词），字段权重用
 *     重复进 body 近似：gist×3 / tags×2 / why×2 / title×1 / detail×1。
 *
 * 用法：
 *   buildFtsIndex({ home, records })              增量：按内容 hash 补/改/删
 *   buildFtsIndex({ home, records, rebuild: true })  整库重建
 *   searchFts(home, '额度 算错', { limit: 60 })    → [{ id, score, ts }]（按 bm25 排好）
 *   ftsStats(home)
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const requireBuiltin = createRequire(import.meta.url)
let DatabaseSyncCtor = null
let sqliteTried = false
function databaseSync() {
  if (!sqliteTried) {
    sqliteTried = true
    try { DatabaseSyncCtor = requireBuiltin('node:sqlite').DatabaseSync } catch { DatabaseSyncCtor = null }
  }
  if (!DatabaseSyncCtor) throw new Error('node:sqlite 不可用（这个 Node 没带）')
  return DatabaseSyncCtor
}

const SCHEMA_VERSION = 1
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS docs (
  id TEXT PRIMARY KEY, ts TEXT, day TEXT, kind TEXT,
  gist TEXT, detail TEXT, why TEXT, tags TEXT, title TEXT,
  source TEXT, url TEXT, visibility TEXT, supersedes TEXT,
  hash TEXT, file TEXT
);
CREATE INDEX IF NOT EXISTS docs_ts ON docs(ts);
CREATE INDEX IF NOT EXISTS docs_day ON docs(day);
CREATE INDEX IF NOT EXISTS docs_kind ON docs(kind);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
  id UNINDEXED, body, tokenize = 'unicode61 remove_diacritics 2'
);
`

export function ftsPaths(home) {
  const dir = join(home, 'memory')
  return { dir, db: join(dir, 'index.sqlite') }
}

/** 和 store.mjs 的 tokenize 同一套：拉丁词（≥2 字，纯数字 <3 位不当词）+ 中文二元组（单字查询用单字） */
export function tokensOf(q) {
  const s = String(q || '').toLowerCase()
  const out = new Set()
  for (const w of s.split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 2) continue
    if (/^\d+$/.test(w) && w.length < 3) continue
    out.add(w)
  }
  const han = [...s.matchAll(/[\u4e00-\u9fa5]{2,}/g)].map((m) => m[0])
  for (const run of han) for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2))
  const single = s.replace(/[^\u4e00-\u9fa5]/g, '')
  if (single.length === 1) out.add(single)
  return [...out]
}

/** 字段加权后的可搜索正文：跟 BM25 的词频权重同向（粗但稳） */
export function bodyOf(r) {
  const toks = (text, w = 1) => Array.from({ length: w }, () => tokensOf(text).join(' ')).join(' ')
  return [
    toks(r.gist, 3),
    toks((r.tags || []).join(' '), 2),
    toks(r.why, 2),
    toks(r.title, 1),
    toks(r.detail, 1),
  ].join(' ').replace(/\s+/g, ' ').trim()
}

const hashOf = (r) => createHash('sha1')
  .update(`${r.gist || ''}\u0000${r.detail || ''}\u0000${r.why || ''}\u0000${(r.tags || []).join(',')}\u0000${r.title || ''}\u0000${r.ts || ''}`)
  .digest('hex').slice(0, 16)

const ensureSchema = (db) => {
  db.exec(SCHEMA)
  const row = db.prepare('SELECT v FROM meta WHERE k = ?').get('schema')
  const v = Number(row?.v || 0)
  if (v !== SCHEMA_VERSION) {
    db.exec('DROP TABLE IF EXISTS docs_fts')
    db.exec('DROP TABLE IF EXISTS docs')
    db.exec(SCHEMA)
    db.prepare('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)').run('schema', String(SCHEMA_VERSION))
  }
}

/** 增量建库：records 传 store.all({ deep: true })（含归档）。返回 { ok, total, added, updated, deleted, ms } */
export function buildFtsIndex({ home, records = [], rebuild = false } = {}) {
  const t0 = Date.now()
  const p = ftsPaths(home)
  let db
  try {
    mkdirSync(p.dir, { recursive: true })
    db = new (databaseSync())(p.db)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    ensureSchema(db)
    const existing = new Map()
    for (const r of db.prepare('SELECT id, hash FROM docs').all()) existing.set(r.id, r.hash)
    const seen = new Set()
    let added = 0; let updated = 0
    const insDoc = db.prepare(`INSERT OR REPLACE INTO docs
      (id, ts, day, kind, gist, detail, why, tags, title, source, url, visibility, supersedes, hash, file)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const delFts = db.prepare('DELETE FROM docs_fts WHERE id = ?')
    const insFts = db.prepare('INSERT INTO docs_fts (id, body) VALUES (?, ?)')
    const delDoc = db.prepare('DELETE FROM docs WHERE id = ?')
    db.exec('BEGIN')
    if (rebuild) {
      db.exec('DELETE FROM docs'); db.exec('DELETE FROM docs_fts')
      existing.clear()
    }
    for (const r of records) {
      if (!r?.id) continue
      const h = hashOf(r)
      seen.add(r.id)
      if (existing.get(r.id) === h) continue
      if (existing.has(r.id)) updated += 1; else added += 1
      insDoc.run(r.id, r.ts || '', r.day || '', r.kind || '', r.gist || '', r.detail || '', r.why || '',
        JSON.stringify(r.tags || []), r.title || '', r.source || '', r.url || '', r.visibility || '',
        r.supersedes || '', h, r.__archived ? 'archive' : 'hot')
      delFts.run(r.id)
      insFts.run(r.id, bodyOf(r))
    }
    let deleted = 0
    for (const id of existing.keys()) {
      if (seen.has(id)) continue
      delFts.run(id); delDoc.run(id); deleted += 1
    }
    db.prepare('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)').run('builtAt', new Date().toISOString())
    db.prepare('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)').run('count', String(seen.size))
    db.exec('COMMIT')
    try { db.exec("INSERT INTO docs_fts(docs_fts) VALUES('optimize')") } catch { /* optimize 失败不影响 */ }
    return { ok: true, total: seen.size, added, updated, deleted, ms: Date.now() - t0 }
  } catch (e) {
    try { db?.exec('ROLLBACK') } catch { /* 已经回滚过 */ }
    return { ok: false, error: String(e?.message || e), total: 0, added: 0, updated: 0, deleted: 0, ms: Date.now() - t0 }
  } finally { try { db?.close() } catch { /* ignore */ } }
}

const ftsQueryOf = (query) => {
  const toks = tokensOf(query).slice(0, 24)
  if (!toks.length) return ''
  return toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
}

/** 从索引取候选（id + score，score 越大越好）。索引不存在 / 坏 / 没 sqlite → null */
export function searchFts(home, query, { limit = 60, kind = '', days = 0, tag = '' } = {}) {
  const p = ftsPaths(home)
  if (!existsSync(p.db)) return null
  const q = ftsQueryOf(query)
  if (!q) return []
  let db
  try {
    db = new (databaseSync())(p.db, { readOnly: true })
    const where = ['docs_fts MATCH ?']
    const args = [q]
    if (kind) { where.push('d.kind = ?'); args.push(kind) }
    if (days > 0) { where.push('d.ts >= ?'); args.push(new Date(Date.now() - days * 86400_000).toISOString()) }
    if (tag) { where.push('d.tags LIKE ?'); args.push(`%${tag}%`) }
    const sql = `SELECT d.id AS id, bm25(docs_fts) AS rank, d.ts AS ts
                 FROM docs_fts JOIN docs d ON d.id = docs_fts.id
                 WHERE ${where.join(' AND ')}
                 ORDER BY rank LIMIT ?`
    return db.prepare(sql).all(...args, Math.max(1, Math.min(limit, 200)))
      .map((r) => ({ id: r.id, score: -r.rank, ts: r.ts }))
  } catch { return null } finally { try { db?.close() } catch { /* ignore */ } }
}

export function ftsStats(home) {
  const p = ftsPaths(home)
  if (!existsSync(p.db)) return { exists: false }
  let db
  try {
    db = new (databaseSync())(p.db, { readOnly: true })
    const docs = db.prepare('SELECT COUNT(*) AS n FROM docs').get().n
    const meta = Object.fromEntries(db.prepare('SELECT k, v FROM meta').all().map((r) => [r.k, r.v]))
    return { exists: true, docs, meta, bytes: statSync(p.db).size }
  } catch (e) { return { exists: true, error: String(e?.message || e) } } finally { try { db?.close() } catch { /* ignore */ } }
}

const refreshState = new Map() // db 路径 → 上次尝试补建的时间（别让一个 home 的节流挡住另一个）
/**
 * 索引过期（records 比 db 新）时补建一次，60 秒里只试一次。
 * 拿不到 sqlite / 建库失败 → 返回 false，调用方照旧退回两路召回。
 */
export function ensureFts(home, records, { throttleMs = 60_000 } = {}) {
  const p = ftsPaths(home)
  const now = Date.now()
  let dbMtime = 0
  try { dbMtime = statSync(p.db).mtimeMs } catch { dbMtime = 0 }
  let recMtime = 0
  try { recMtime = statSync(join(p.dir, 'records.jsonl')).mtimeMs } catch { recMtime = 0 }
  if (dbMtime && !(recMtime > dbMtime + 1000)) return true
  const last = refreshState.get(p.db) || 0
  if (now - last < throttleMs) return Boolean(dbMtime)
  refreshState.set(p.db, now)
  try {
    const r = buildFtsIndex({ home, records })
    return Boolean(r.ok)
  } catch { return false }
}

export default { tokensOf, bodyOf, buildFtsIndex, searchFts, ftsStats, ensureFts, ftsPaths }
