#!/usr/bin/env node
// scripts/memory-index.mjs —— 归档老的 + 重建紧凑索引（纯本地，不花一个 token）
//   node scripts/memory-index.mjs                  # 归档（默认 120 天）+ 重建索引
//   node scripts/memory-index.mjs --no-archive     # 只重建索引
//   node scripts/memory-index.mjs --days 90        # 改归档线
// 归档不是遗忘：一条都不删，默认召回不读，deep=true 还能翻。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../lib/store.mjs'
import { readConfig } from '../lib/config.mjs'

const home = process.env.PERSONA_MEMORY_HOME || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'persona-memory')
const argv = process.argv.slice(2)
const noArchive = argv.includes('--no-archive')
const i = argv.indexOf('--days')
const cfgDays = Number(readConfig(home).memory?.archiveDays) || 120
const days = Math.max(7, Number(i >= 0 ? argv[i + 1] : cfgDays) || 120)
const store = createStore({ home, pluginDir: new URL('..', import.meta.url).pathname })

const before = store.stats()
let archived = { moved: 0 }
if (!noArchive) archived = store.archiveRun({ days })
const idx = store.buildIndex()
const after = store.stats()
console.log(`记忆索引: ${home}`)
console.log(`  归档线 ${days} 天 · 这次搬走 ${archived.moved} 条（一条没删）`)
console.log(`  热 ${before.hot} → ${after.hot} · 归档 ${before.archived} → ${after.archived} · 活着的 ${after.hot - after.superseded}`)
console.log(`  索引 ${idx.jsonl} / ${idx.markdown}（共 ${idx.total} 条）`)
