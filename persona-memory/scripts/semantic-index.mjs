#!/usr/bin/env node
// scripts/semantic-index.mjs —— 语义召回（能力舱 semantic-recall）的向量索引：增量重建
//   node scripts/semantic-index.mjs          # 增量：文本 hash 没变的复用，缺的/改过的才算
//   node scripts/semantic-index.mjs --full   # 全部重算（换模型 / 改过 embedding 文本时用）
//   node scripts/semantic-index.mjs --check  # 只看缓存状态，不调 Ollama、不写文件
//
// 向量索引是**派生层**：memory/vectors.json + memory/vectors.bin；事实源仍是 memory/records.jsonl。
// 删掉这两个文件不影响记忆，重跑这个脚本就能重建。需要本地 Ollama（默认 qwen3-embedding:0.6b，
// 在 config.json 的 embedding 里改 url/model）。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../lib/store.mjs'
import { readConfig } from '../lib/config.mjs'
import { loadVectors, semanticText, textHash, updateVectors, vectorPaths, embedConfig } from '../lib/semantic.mjs'

const home = process.env.PERSONA_MEMORY_HOME || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'persona-memory')
const argv = process.argv.slice(2)
const full = argv.includes('--full')
const check = argv.includes('--check')
const cfg = readConfig(home)
const store = createStore({ home, pluginDir: new URL('..', import.meta.url).pathname })
const records = store.all({ deep: true })
const p = vectorPaths(home)

if (check) {
  const cache = loadVectors(home, { fresh: true })
  const { model } = embedConfig(cfg)
  let fresh = 0; let stale = 0; let missing = 0
  for (const r of records) {
    const text = semanticText(r)
    if (!text) continue
    const e = cache?.items?.get(r.id)
    if (!e) missing += 1
    else if (e.h === textHash(text) && cache.model === model) fresh += 1
    else stale += 1
  }
  console.log(`语义向量索引：${home}`)
  console.log(`  缓存 ${cache ? `${cache.items.size} 条 · dim ${cache.dim} · model ${cache.model} · ${cache.updatedAt}` : '还没建'}`)
  console.log(`  当前模型 ${model} · 记录 ${records.length} 条：最新 ${fresh} / 过时 ${stale} / 缺 ${missing}`)
  console.log(`  文件 ${p.json}${cache ? '' : '（不存在）'} · ${p.bin}`)
  process.exit(0)
}

const res = await updateVectors({
  home, records, cfg, force: full, batchSize: 4,
  onProgress: ({ done, total }) => {
    if (total >= 40 && (done % 40 === 0 || done === total)) console.log(`  … ${done}/${total}`)
  },
})
if (!res.ok) {
  console.error(`语义向量索引没建成：${res.error || '未知错误'}（${res.ms}ms，失败 ${res.failed} 次）`)
  console.error(`  Ollama 地址 ${embedConfig(cfg).url} · 模型 ${embedConfig(cfg).model}`)
  process.exit(1)
}
console.log(`语义向量索引：${home}`)
console.log(`  ${res.total} 条记录 → 复用 ${res.reused} · 新算 ${res.embedded} · 失败 ${res.failed} · dim ${res.dim} · model ${res.model} · ${res.ms}ms`)
console.log(`  文件 ${p.json} / ${p.bin}`)
