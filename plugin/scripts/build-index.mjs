#!/usr/bin/env node
/**
 * scripts/build-index.mjs —— 记忆的 FTS5 派生索引（纯本地，不花一个 token）
 * ============================================================================
 * 2026-10-24 16:5x，按 plans/baishou-memory-integration.md 的 P0 第一步做：
 * 白守的「事实源 → 可重建派生层」里，我们缺的是**全文索引**这一层。
 *
 * 事实源永远只有 memory/records.jsonl + memory/archive/*.jsonl；
 * 这个脚本把它们摊成 memory/index.sqlite（FTS5），可以随时删掉重建，
 * 删了不影响任何一条记忆。召回以后走「SQLite 取候选 → 与向量 RRF 融合」。
 *
 * 和 core.mjs 里 v2 的 BM25 保持同一套分词（中文二字滑窗 + 英文整词），
 * 这样两路的分数才可比；字段权重用「重复进 body」近似（gist×3 / tags×2 / why×2 / 其余×1）。
 *
 * 用法：
 *   node scripts/build-index.mjs              # 增量：按内容哈希补/改/删
 *   node scripts/build-index.mjs --rebuild    # 整库重建（几秒，随时可做）
 *   node scripts/build-index.mjs --stats      # 只看统计
 *   node scripts/build-index.mjs --query "额度 算错" --limit 5
 *   node scripts/build-index.mjs --verify     # 20 条回归 + 重建/查询耗时
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// 2026-10-24 19:3x：node:sqlite 改成**用到时才加载**。
// 原因：lib/core.mjs 要静态 import 本文件取 searchIndex/buildIndex；而宿主进程的 Node
// 未必带 node:sqlite（实验特性），模块顶层 import 失败会让整个 core.mjs 都加载不了。
// 延迟到调用点后，拿不到就抛错，由调用方 catch 退回纯 BM25/向量，不影响主链路。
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
const newDb = (file, ...rest) => new (databaseSync())(file, ...rest)

const HOME = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const MEM = join(HOME, 'memory')
const DB = join(MEM, 'index.sqlite')
const HOT = join(MEM, 'records.jsonl')
const ARCH = join(MEM, 'archive')
const SCHEMA_VERSION = 1

const argv = process.argv.slice(2)
const argOf = (name, dft) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dft }

/* ── 分词：与 lib/core.mjs 的 tokensOf 完全一致 ───────────────────────── */
export function tokensOf(q) {
  const s = String(q || '').toLowerCase()
  const out = new Set()
  for (const w of s.split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 2) continue
    if (/^\d+$/.test(w) && w.length < 3) continue
    out.add(w)
  }
  const han = [...s.matchAll(/[\u4e00-\u9fa5]{2,}/g)].map((m) => m[0])
  for (const run of han) for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2))
  return [...out]
}

const readLines = (file) => {
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try { out.push(JSON.parse(s)) } catch { /* 坏行跳过 */ }
  }
  return out
}

export function loadRecords() {
  const files = [HOT]
  try {
    for (const name of readdirSync(ARCH).sort()) {
      if (/^records-\d{4}-\d{2}\.jsonl$/.test(name)) files.push(join(ARCH, name))
    }
  } catch { /* 还没归档 */ }
  const rows = []
  for (const f of files) rows.push(...readLines(f))
  // 同一 id 以热文件里最后一次为准（归档和热文件理论上不重叠，防一手）
  const byId = new Map()
  for (const r of rows) if (r?.id) byId.set(r.id, r)
  return [...byId.values()]
}

/** 字段加权后的可搜索正文：粗但稳，和 v2 的 tf 权重同向 */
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

const openDb = () => {
  mkdirSync(MEM, { recursive: true })
  const db = newDb(DB)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  return db
}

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

/**
 * 增量建库。返回 { total, added, updated, deleted, ms }。
 */
export function buildIndex({ rebuild = false } = {}) {
  const t0 = Date.now()
  const db = openDb()
  try {
    ensureSchema(db)
    const records = loadRecords()
    const existing = new Map()
    for (const r of db.prepare('SELECT id, hash FROM docs').all()) existing.set(r.id, r.hash)
    const seen = new Set()
    let added = 0, updated = 0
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
        r.supersedes || '', h, r.file || '')
      delFts.run(r.id)
      insFts.run(r.id, bodyOf(r))
    }
    let deleted = 0
    for (const id of existing.keys()) {
      if (seen.has(id)) continue
      delFts.run(id); delDoc.run(id); deleted += 1
    }
    db.prepare('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)').run('builtAt', new Date().toISOString())
    db.prepare('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)').run('count', String(records.length))
    db.exec('COMMIT')
    db.exec("INSERT INTO docs_fts(docs_fts) VALUES('optimize')")
    return { total: records.length, added, updated, deleted, ms: Date.now() - t0 }
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* 已经回滚过 */ }
    throw e
  } finally { db.close() }
}

const ftsQueryOf = (query) => {
  const toks = tokensOf(query).slice(0, 24)
  if (!toks.length) return ''
  return toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
}

/** 从索引取候选（返回 id + score，score 越大越好）。索引不存在就返回 null。 */
export function searchIndex(query, { limit = 30, tag = '', kind = '', days = 0 } = {}) {
  if (!existsSync(DB)) return null
  const q = ftsQueryOf(query)
  if (!q) return []
  const db = newDb(DB, { readOnly: true })
  try {
    const where = ['docs_fts MATCH ?']
    const args = [q]
    if (kind) { where.push('d.kind = ?'); args.push(kind) }
    if (days > 0) { where.push('d.ts >= ?'); args.push(new Date(Date.now() - days * 86400_000).toISOString()) }
    if (tag) { where.push("d.tags LIKE ?"); args.push(`%${tag}%`) }
    const sql = `SELECT d.id AS id, bm25(docs_fts) AS rank, d.ts AS ts
                 FROM docs_fts JOIN docs d ON d.id = docs_fts.id
                 WHERE ${where.join(' AND ')}
                 ORDER BY rank LIMIT ?`
    return db.prepare(sql).all(...args, Math.max(1, Math.min(limit, 200)))
      .map((r) => ({ id: r.id, score: -r.rank, ts: r.ts }))
  } finally { db.close() }
}

const stats = () => {
  if (!existsSync(DB)) return { exists: false }
  const db = newDb(DB, { readOnly: true })
  try {
    const docs = db.prepare('SELECT COUNT(*) AS n FROM docs').get().n
    const meta = Object.fromEntries(db.prepare('SELECT k, v FROM meta').all().map((r) => [r.k, r.v]))
    return { exists: true, docs, meta, bytes: statSync(DB).size }
  } finally { db.close() }
}

/* ── CLI ─────────────────────────────────────────────────────────────── */
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())
if (isMain) {
  if (argv.includes('--stats')) {
    console.log(JSON.stringify(stats(), null, 2))
    process.exit(0)
  }
  if (argv.includes('--query')) {
    const query = argOf('--query', '')
    const limit = Number(argOf('--limit', 5)) || 5
    const t0 = Date.now()
    const hits = searchIndex(query, { limit })
    const map = new Map(loadRecords().map((r) => [r.id, r]))
    console.log(`query=${JSON.stringify(query)} hits=${hits?.length ?? 'no-index'} ${Date.now() - t0}ms`)
    for (const h of hits || []) {
      const r = map.get(h.id)
      console.log(`  ${h.score.toFixed(3)}  ${r?.day || ''}  [${r?.kind}] ${r?.gist}`)
    }
    process.exit(0)
  }
  if (argv.includes('--verify')) {
    const rebuildMs = (() => { const r = buildIndex({ rebuild: true }); return r.ms })()
    const s = stats()
    const queries = [
      '额度 算错', 'Windows 后台 调用', '记忆怎么才稳', '门房 通道', 'B站 评论 带图',
      '内核 重启', 'consolidation 积压', '飞书 知识库', '隐私 红线', '人格 锚点',
      '视频 记忆之问', '语音 转写', '代理 节点', '租约 当值', '闹钟 兜底',
      '标签 归一', '会话 断层', '投稿 分区', '表情包 配图', '白守 架构',
    ]
    const times = []
    let hit = 0
    for (const q of queries) {
      const t = Date.now()
      const h = searchIndex(q, { limit: 10 })
      times.push(Date.now() - t)
      if (h && h.length) hit += 1
    }
    times.sort((a, b) => a - b)
    const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))]
    console.log(JSON.stringify({
      rebuildMs, docs: s.docs, bytes: s.bytes,
      queries: queries.length, withHits: hit,
      p50: times[Math.floor(times.length / 2)], p95, max: times[times.length - 1],
      pass: rebuildMs < 2000 && p95 < 150 && hit === queries.length,
    }, null, 2))
    process.exit(0)
  }
  const mode = argv.includes('--rebuild')
  const r = buildIndex({ rebuild: mode })
  console.log(JSON.stringify({ ...r, db: DB, ...(existsSync(DB) ? { bytes: statSync(DB).size } : {}) }, null, 2))
}
