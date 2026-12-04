/**
 * lib/world-memory.mjs —— 小屋记忆，单独存一层
 * ==================================================================
 * 2026-12-03 17:1x 主人：「记忆库里面的每日记忆咋全被小屋的事件刷屏了，
 *   把真实世界的记忆和小屋事件的记忆分开存。你全部修复一下。」
 *
 * 病根（迁移时量到的）：scripts/world-life-memory.mjs 每凑够几件事就重写一次
 *   「今天在小屋」的滚动记忆，写进 memory/records.jsonl。一天 200–450 件小事，
 *   于是同一天被写成 279 次（11-28 285 条、12-02 279 条），主记忆库被刷屏，
 *   真实世界的记忆被挤到后面，索引/投影/向量里也全是它。
 *
 * 现在分两层：
 *   · memory/records.jsonl         真实世界的记忆（原来的主库，一条不多加）
 *   · memory/world/records.jsonl   小屋过日子的记忆（这个文件，一天一条，当天就地更新）
 *   · memory/world/index.md        给人看的小屋月历（最后 14 天，一天一行）
 *
 * 规矩：
 *   · 小屋流水只进这里，**绝不**再写主库；主库的 remember() 不知道这层存在。
 *   · 一天只有一条：同一天再写，是把那条换掉，不是追加。
 *   · 不删历史：换掉的那条留在 memory/world/archive/records-YYYY-MM.jsonl。
 *
 * 只依赖 node:fs / node:path，方便被脚本和插件同时引用。
 */
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, writeFileSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'

export const WORLD_TAG = '小屋'
export const WORLD_LANE = 'world'

const ROOT = (root = '') => root || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')

export const worldDir = (root = '') => join(ROOT(root), 'memory', 'world')
export const worldRecordsPath = (root = '') => join(worldDir(root), 'records.jsonl')
export const worldArchivePath = (root = '', month = new Date().toISOString().slice(0, 7)) =>
  join(worldDir(root), 'archive', `records-${month}.jsonl`)
export const worldIndexPath = (root = '') => join(worldDir(root), 'index.md')

const ensure = (dir) => { try { mkdirSync(dir, { recursive: true }) } catch { /* 已经有了 */ } }
const readJsonl = (file) => {
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 半行坏行跳过 */ }
  }
  return out
}
const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 10)
const atomicWrite = (file, text) => {
  ensure(dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

/** 这条是不是「小屋过日子」的流水（迁移和读侧兜底都用这一条判据）。 */
export function isWorldLifeRecord(r) {
  if (!r || typeof r !== 'object') return false
  if (r.lane === WORLD_LANE) return true
  if (/^小屋\.生活\./.test(String(r.factKey || ''))) return true
  const tags = Array.isArray(r.tags) ? r.tags.map(String) : []
  if (tags.includes(WORLD_TAG) && tags.includes('生活')) return true
  return /^小屋 \d{4}-\d{2}-\d{2}/.test(String(r.gist || '')) && /在小屋做成/.test(String(r.detail || ''))
}

/** 读小屋记忆（新的在后）。默认只读热的；deep=true 连归档一起。 */
export function readWorldRecords(root = '', { deep = false } = {}) {
  const hot = readJsonl(worldRecordsPath(root))
  if (!deep) return hot
  const rows = []
  const archDir = join(worldDir(root), 'archive')
  if (existsSync(archDir)) {
    try {
      for (const name of readdirSync(archDir).sort()) {
        if (!/^records-\d{4}-\d{2}\.jsonl$/.test(name)) continue
        rows.push(...readJsonl(join(archDir, name)))
      }
    } catch { /* 没有归档目录 */ }
  }
  return [...rows, ...hot].sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
}

/** 写一天的小屋记忆：同一天只留一条（就地替换，旧的那条进归档）。 */
export function writeWorldRecord(root = '', rec = {}) {
  const dir = worldDir(root)
  ensure(dir)
  ensure(join(dir, 'archive'))
  const day = String(rec.day || new Date().toISOString().slice(0, 10))
  const file = worldRecordsPath(root)
  const rows = readJsonl(file)
  const dayOf = (r) => r.day || String(r.ts || '').slice(0, 10)
  const prev = rows.filter((r) => dayOf(r) === day)
  const kept = rows.filter((r) => dayOf(r) !== day)
  if (prev.length) {
    try { appendFileSync(worldArchivePath(root, day.slice(0, 7)), prev.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8') } catch { /* 归档写不进也不挡今天的 */ }
  }
  const ts = rec.ts || new Date().toISOString()
  const row = {
    id: rec.id || `w_${ts.replace(/[-:T.Z]/g, '').slice(0, 14)}_${sha(day + Math.random())}`,
    ts,
    day,
    kind: rec.kind || 'note',
    lane: WORLD_LANE,
    gist: String(rec.gist || '').slice(0, 120),
    detail: String(rec.detail || ''),
    why: String(rec.why || ''),
    tags: Array.isArray(rec.tags) ? rec.tags.map(String) : [WORLD_TAG, '生活'],
    source: 'life',
    factKey: rec.factKey || `小屋.生活.${day.replaceAll('-', '')}`,
    evidence: 'witnessed',
    confidence: Number.isFinite(Number(rec.confidence)) ? Number(rec.confidence) : 0.9,
    importance: Number.isFinite(Number(rec.importance)) ? Number(rec.importance) : 0.5,
    visibility: 'private',
  }
  kept.push(row)
  kept.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
  atomicWrite(file, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''))
  try { atomicWrite(worldIndexPath(root), renderWorldIndex(kept)) } catch { /* 索引不挡写入 */ }
  return { ok: true, id: row.id, day, replaced: prev.length, total: kept.length }
}

/** 小屋月历：最后 14 天，一天一行。 */
export function renderWorldIndex(rows = [], { days = 14 } = {}) {
  const byDay = new Map()
  for (const r of rows) {
    const day = r.day || String(r.ts || '').slice(0, 10)
    if (!day) continue
    byDay.set(day, r)
  }
  const picked = [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, days)
  return [
    '# 小屋记忆（单独一层）',
    '',
    `> 自动生成 · ${new Date().toISOString().replace('T', ' ').slice(0, 16)} · 共 ${byDay.size} 天`,
    '> 小屋过日子的事只写这里，不写 `memory/records.jsonl`（真实世界的记忆）。',
    '> 一天一条，当天就地更新；旧的在 `memory/world/archive/`。',
    '',
    ...picked.map(([day, r]) => `- ${day} · ${r.gist || ''}`),
    '',
  ].join('\n')
}

/** 读一眼统计。 */
export function worldMemoryStats(root = '') {
  const rows = readWorldRecords(root, { deep: true })
  const days = new Set(rows.map((r) => r.day || String(r.ts || '').slice(0, 10)))
  return { records: rows.length, days: days.size, file: worldRecordsPath(root) }
}
