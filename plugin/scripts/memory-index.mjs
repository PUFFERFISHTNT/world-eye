#!/usr/bin/env node
/**
 * scripts/memory-index.mjs —— 记忆的分层索引（纯本地，不花一个 token）
 * ============================================================================
 * 主人 2026-10-24 11:0x：「你看看怎么优化记忆读取和存储逻辑，因为后面日志越来越多，
 * 你全部读取就消耗很大……有些信息虽然归档但是你想要还是能够找回读取的。」
 *
 * 做法（不引入向量库、不调模型）：
 *   · memory/records.jsonl 只留「热」记录；超过 --archive-days（默认 120 天）的
 *     原样搬到 memory/archive/records-YYYY-MM.jsonl，一条都不删；
 *   · 每次重建一份**紧凑索引** memory/index.jsonl（id/时间/类型/一句话/标签/在哪个文件），
 *     这是全量记忆的目录，体积只有原文的零头；
 *   · 再写一份给人/给醒来那轮看的 memory/index.md（最近 20 条 + 分类计数），
 *     醒来读这一份就够，不再 head 整份 distilled。
 *
 * 归档不是遗忘：eye_recall 仍然会读 archive/records-*.jsonl，索引里也留着 id。
 *
 * 用法：
 *   node scripts/memory-index.mjs                 # 归档 + 重建索引
 *   node scripts/memory-index.mjs --no-archive    # 只重建索引
 *   node scripts/memory-index.mjs --archive-days 90
 * ============================================================================
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createMemoryWriter } from '../kernel/memory-write-lock.mjs'

const home = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const memDir = join(home, 'memory')
const hotFile = join(memDir, 'records.jsonl')
const archDir = join(memDir, 'archive')
const indexJsonl = join(memDir, 'index.jsonl')
const indexMd = join(memDir, 'index.md')

const argv = process.argv.slice(2)
const noArchive = argv.includes('--no-archive')
const daysArg = argv.indexOf('--archive-days')
// ⭐ 2026-10-26：归档阈值跟着 config.memory.archiveDays 走（默认 120 天），
//    命令行 --archive-days 仍然优先。归档 = 遗忘的落地形态：不删、默认召回不读。
const cfgFile = join(home, 'config.json')
let cfgArchiveDays = 120
try { cfgArchiveDays = Number(JSON.parse(readFileSync(cfgFile, 'utf8'))?.memory?.archiveDays) || 120 } catch { /* 用默认 */ }
const ARCHIVE_DAYS = Math.max(7, Number(daysArg >= 0 ? argv[daysArg + 1] : cfgArchiveDays) || 120)
const now = new Date()
const invalid = (code) => Object.assign(new Error(code), { code })

const readLines = (file) => {
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const out = []
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    let row
    try { row = JSON.parse(s) } catch { throw invalid('LEGACY_MEMORY_INVALID_ROW') }
    if (!row || Array.isArray(row) || typeof row.id !== 'string' || !row.id) throw invalid('LEGACY_MEMORY_INVALID_ROW')
    out.push(row)
  }
  return out
}
const writeJsonl = (file, rows) => {
  mkdirSync(join(file, '..'), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
  renameSync(tmp, file)
}

function rebuildLocalIndex() {
  mkdirSync(memDir, { recursive: true })
  const hot = readLines(hotFile)

  /* ── 1) 归档：把超过阈值的记录从热文件搬进按月文件（不删） ─────────────
   * ⭐ 2026-10-26：长期事实永不归档（跟 lib/core.mjs 的 isLongTerm 同口径）——
   *    preference / correction / world、longTerm/pinned、画像/身份/锚点/设定标签。
   *    不这么做的话，每天巡检会把主人的喜好和设定当成旧笔记一起淡掉。 */
  const LONG_TERM_KINDS = new Set(['preference', 'correction', 'world'])
  const isLongTerm = (r) => Boolean(r && (
    LONG_TERM_KINDS.has(String(r.kind || ''))
    || r.longTerm === true || r.pinned === true
    || (r.tags || []).some((t) => /长期|画像|身份|锚点|设定/.test(String(t)))
  ))
  let moved = 0
  let keptLongTerm = 0
  if (!noArchive) {
    const cutoff = Date.now() - ARCHIVE_DAYS * 86400_000
    const stay = []
    const byMonth = new Map()
    for (const r of hot) {
      const ts = Date.parse(r.ts) || 0
      if (ts && ts < cutoff && !isLongTerm(r)) {
        const month = String(r.ts).slice(0, 7) || 'unknown'
        if (!byMonth.has(month)) byMonth.set(month, [])
        byMonth.get(month).push(r)
        moved += 1
      } else {
        if (ts && ts < cutoff) keptLongTerm += 1
        stay.push(r)
      }
    }
    if (moved) {
      const additions = []
      for (const [month, rows] of byMonth) {
        const file = join(archDir, `records-${month}.jsonl`)
        const seen = new Map(readLines(file).map((r) => [r.id, r]))
        const add = []
        for (const row of rows) {
          if (seen.has(row.id)) {
            if (!isDeepStrictEqual(seen.get(row.id), row)) throw invalid('LEGACY_MEMORY_ARCHIVE_CONFLICT')
            continue
          }
          seen.set(row.id, row)
          add.push(row)
        }
        if (add.length) additions.push([file, add])
      }
      if (additions.length) {
        mkdirSync(archDir, { recursive: true })
        for (const [file, add] of additions) {
          appendFileSync(file, add.map((r) => JSON.stringify(r)).join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
        }
      }
      writeJsonl(hotFile, stay)
    }
  }

  /* ── 2) 重建索引（热 + 冷都在里面） ──────────────────────────────────── */
  const hotAfter = readLines(hotFile)
  const archAfter = (() => {
    try { return readdirSync(archDir).filter((n) => /^records-\d{4}-\d{2}\.jsonl$/.test(n)).sort() } catch { return [] }
  })()
  const rows = [
    ...hotAfter.map((r) => ({ ...r, __file: 'records.jsonl' })),
    ...archAfter.flatMap((name) => readLines(join(archDir, name)).map((r) => ({ ...r, __file: name }))),
  ]
  const seen = new Set()
  const all = rows
    .filter((r) => r && r.id && !seen.has(r.id) && seen.add(r.id))
    .sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))

  writeJsonl(indexJsonl, all.map((r) => ({
    id: r.id,
    ts: r.ts,
    day: r.day || String(r.ts || '').slice(0, 10),
    kind: r.kind || 'note',
    gist: r.gist || '',
    tags: r.tags || [],
    file: r.__file,
  })))

  const kindCount = {}
  for (const r of all) kindCount[r.kind || 'note'] = (kindCount[r.kind || 'note'] || 0) + 1
  const weekAgo = Date.now() - 7 * 86400_000
  const recent7 = all.filter((r) => (Date.parse(r.ts) || 0) >= weekAgo).length
  // 索引是给人/给下一个我看的，一律用本地时间（2026-10-25 04:40 改：以前打 UTC，
  // 凌晨写的东西会显示成「昨天」，醒来第一眼容易把今天的记录当成旧的）。
  const pad2 = (n) => String(n).padStart(2, '0')
  const localTime = (v) => {
    const d = new Date(v)
    if (Number.isNaN(d.getTime())) return String(v || '').slice(0, 16).replace('T', ' ')
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  const md = [
    `# 记忆索引 · ${localTime(now).slice(0, 10)}`,
    '',
    `全量 ${all.length} 条（热 ${hotAfter.length} / 归档 ${all.length - hotAfter.length}，${archAfter.length} 个月份文件）；最近 7 天 ${recent7} 条。`,
    `分类：${Object.entries(kindCount).map(([k, v]) => `${k} ${v}`).join(' · ')}`,
    '',
    '## 最近 20 条（一句话，够判断要不要展开）',
    ...all.slice(0, 20).map((r) => {
      const tags = (r.tags || []).length ? `  #${(r.tags || []).join(' #')}` : ''
      return `- ${localTime(r.ts)} [${r.kind || 'note'}] ${r.gist}${tags}  \`${r.id}\``
    }),
    '',
    '> 要细节就用 `eye_recall`；很久以前归档的传 `deep:true` 才翻（默认不读，不占上下文）。',
    '> 归档不等于丢了：索引留着 id，`eye_archive restore <id>` 能搬回热的。',
    '> 小屋过日子的记忆单独一层：`memory/world/`（一天一条，月历在 `memory/world/index.md`），不在这份索引里。',
    '',
  ].join('\n')
  writeFileSync(indexMd, md, 'utf8')

  return {
    ok: true,
    total: all.length,
    hot: hotAfter.length,
    archived: all.length - hotAfter.length,
    movedThisRun: moved,
    keptLongTerm,
    archiveDays: ARCHIVE_DAYS,
    indexJsonl,
    indexMd,
  }
}

// Hold the same lock as interactive writes, from the first snapshot read
// through archival and index publication. A frozen checkout stays untouched.
try {
  const result = createMemoryWriter(home)(rebuildLocalIndex)
  if (!result.ok) throw invalid(result.code)
  console.log(JSON.stringify(result, null, 2))
} catch (error) {
  console.error(error.code || 'LEGACY_MEMORY_INDEX_FAILED')
  process.exitCode = 1
}
