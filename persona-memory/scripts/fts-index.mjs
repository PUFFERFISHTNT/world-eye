#!/usr/bin/env node
// scripts/fts-index.mjs —— 能力舱 fts-index：派生索引 memory/index.sqlite（SQLite FTS5）
//   node scripts/fts-index.mjs              # 增量：按内容 hash 补/改/删
//   node scripts/fts-index.mjs --rebuild    # 整库重建
//   node scripts/fts-index.mjs --stats      # 只看统计
//   node scripts/fts-index.mjs --query "额度 算错" --limit 5
//
// 这个索引是**派生层**：事实源永远只有 memory/records.jsonl（+ archive/）；
// index.sqlite 删了不影响任何一条记忆，重跑这个脚本就能重建。
// 需要 Node 带 node:sqlite（22.13+ 实验特性）；没有就报错退出，不影响召回走 BM25/语义两路。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../lib/store.mjs'
import { buildFtsIndex, searchFts, ftsStats, ftsPaths } from '../lib/fts.mjs'

const home = process.env.PERSONA_MEMORY_HOME || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'persona-memory')
const argv = process.argv.slice(2)
const argOf = (name, dft) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dft }
const p = ftsPaths(home)

if (argv.includes('--stats')) {
  console.log(JSON.stringify({ ...ftsStats(home), db: p.db }, null, 2))
  process.exit(0)
}

const store = createStore({ home, pluginDir: new URL('..', import.meta.url).pathname })
const records = store.all({ deep: true })

if (argv.includes('--query')) {
  const query = argOf('--query', '')
  const limit = Number(argOf('--limit', 5)) || 5
  const t0 = Date.now()
  const hits = searchFts(home, query, { limit })
  const byId = new Map(records.map((r) => [r.id, r]))
  console.log(`query=${JSON.stringify(query)} hits=${hits?.length ?? 'no-index'} ${Date.now() - t0}ms`)
  for (const h of hits || []) {
    const r = byId.get(h.id)
    console.log(`  ${h.score.toFixed(3)}  ${r?.day || ''}  [${r?.kind}] ${r?.gist}`)
  }
  process.exit(0)
}

const rebuild = argv.includes('--rebuild')
const res = buildFtsIndex({ home, records, rebuild })
if (!res.ok) {
  console.error(`FTS 索引没建成：${res.error}（${res.ms}ms）`)
  process.exit(1)
}
console.log(`FTS 索引：${home}`)
console.log(`  ${res.total} 条记录 → 新增 ${res.added} · 更新 ${res.updated} · 删除 ${res.deleted} · ${res.ms}ms`)
console.log(`  文件 ${p.db}`)
