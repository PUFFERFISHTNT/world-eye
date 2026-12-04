#!/usr/bin/env node
/**
 * hindsight-sync.mjs —— 把世界之眼的事实账本，增量送进 Hindsight
 * ============================================================================
 * 主人 2026-10-22 23:4x：「你的世界之眼记忆会同步到服务啊（吗）」
 *
 * ⭐ 2026-11-01 23:0x 重写（原来那版在 Hindsight 里写了 257 张空壳页）：
 *   · 旧版 POST /knowledge-base/pages 带 content —— 那个接口**根本没有 content 字段**
 *     （见 Hindsight OpenAPI 的 CreatePageRequest：只有 name/source_query/tags/trigger），
 *     正文要 Hindsight 自己 refresh 生成；我们传的正文被丢掉，于是每批新记录都多一张
 *     「汐 · 记忆 …（N 条）」空页，一天能写 29 张，检索里全是 No content yet。
 *   · 新版改成写**记忆文档**（POST /memories）：这才是真正会进记忆图、会被别的窗口
 *     召回的东西。知识页交给 Hindsight 自己合成，我们不越俎代庖。
 *
 * 送什么（一天最多一篇，第二天凌晨推前一天的定稿）：
 *   · 每个 factKey 的最新值（一件事现在的结论）
 *   · 没有 factKey 的长期事实（约定/喜好/画像）
 *   · 当天新增的 preference / correction（新定的规矩）
 *   不送：全部 note/insight 原文（Hindsight 本来就有我们的对话）、私人日记（隐私）
 *
 * 用法：node scripts/hindsight-sync.mjs [--dry] [--force]
 * 幂等：cursor 在 ~/.dsh/world-eye/.hindsight-sync.json 的 ledgerDay；
 *       同一天重跑默认跳过，--force 才重推（document_id 固定，重推是同一篇）。
 * ============================================================================
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createAuxiliaryMemory } from '../lib/host/auxiliary-memory.mjs'

const HOME = homedir()
const ROOT = process.env.WORLD_EYE_HOME || join(HOME, '.dsh', 'world-eye')
const CFG = process.env.HINDSIGHT_CONFIG || join(HOME, '.hindsight', 'coding-agent.json')
const CURSOR = join(ROOT, '.hindsight-sync.json')
const DRY = process.argv.includes('--dry')
const FORCE = process.argv.includes('--force')
const log = (...a) => console.log(...a)

const loadCursor = () => { try { return JSON.parse(readFileSync(CURSOR, 'utf8')) } catch { return { records: 0, ledgerDay: '' } } }
const saveCursor = (c) => { try { writeFileSync(CURSOR, JSON.stringify(c, null, 2), 'utf8') } catch {} }

const pad = (n) => String(n).padStart(2, '0')
const localDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const prevDay = () => { const d = new Date(Date.now() - 86400e3); return localDay(d) }

async function health(api) {
  try {
    const r = await fetch(`${api}/health`, { signal: AbortSignal.timeout(4000) })
    return r.ok
  } catch { return false }
}

/* ── 账本正文（纯函数，便于 --dry 看和单测）──────────────────────────── */
export function buildLedger(records = [], day = '', { maxChars = 12000 } = {}) {
  const rows = records.filter((r) => r && r.id)
  const superseded = new Set()
  for (const r of rows) for (const id of String(r.supersedes || '').split(',')) if (id.trim()) superseded.add(id.trim())
  const live = rows.filter((r) => !superseded.has(r.id))
  const line = (r) => {
    const key = r.factKey ? `〔${r.factKey}〕` : ''
    return `- ${key}${r.gist || ''}`
  }
  // ① 每个 factKey 只留最新一条；② 其余长期事实；③ 当天新定的规矩
  const byKey = new Map()
  for (const r of live) {
    const k = String(r.factKey || '').trim()
    if (!k) continue
    const cur = byKey.get(k)
    if (!cur || (Date.parse(r.ts) || 0) > (Date.parse(cur.ts) || 0)) byKey.set(k, r)
  }
  const rank = (r) => [r.longTerm ? 1 : 0, Number(r.importance) || 0.5, Date.parse(r.ts) || 0]
  const keyed = [...byKey.entries()].map(([, r]) => r).sort((a, b) => {
    const x = rank(a); const y = rank(b)
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]
  })
  const free = live
    .filter((r) => !r.factKey && r.longTerm)
    .sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))
  const fresh = live
    .filter((r) => (r.day || String(r.ts || '').slice(0, 10)) === day && ['preference', 'correction'].includes(r.kind))
    .sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))

  const out = []
  const head = [
    `# 汐 · 事实账本 ${day}`,
    '',
    '来源：世界之眼当前公开摘要。只列**现在有效**的长期事实与约定；私密记录、正文和被取代的旧说法不列。',
  ]
  out.push(...head)
  let used = out.join('\n').length
  // 按「回答问题最常用」分预算：现在的结论 > 长期约定 > 今天新定的规矩。
  // 306 条事实键塞不进一篇，所以每节都是节选，末尾写清节选了几条。
  const sections = [
    { title: '事实键 · 现在的最新值', list: keyed, share: 0.58 },
    { title: '长期约定与喜好', list: free, share: 0.27 },
    { title: '今天新定的规矩', list: fresh, share: 0.15 },
  ]
  for (const sec of sections) {
    if (!sec.list.length) continue
    const cap = used + Math.floor((maxChars - used) * (sec.share / sections.reduce((n, x) => n + x.share, 0)))
    const block = ['', `## ${sec.title}`]
    let blockLen = block.join('\n').length
    let shown = 0
    for (const r of sec.list) {
      const text = line(r)
      if (used + blockLen + text.length + 1 > cap && shown >= 3) break
      block.push(text)
      blockLen += text.length + 1
      shown += 1
    }
    if (shown < sec.list.length) block.push(`（节选 ${shown}/${sec.list.length} 条，按长期/重要/新鲜排序）`)
    used += blockLen
    out.push(...block)
  }
  return out.join('\n')
}

async function retainLedger(base, content, day) {
  if (DRY) { log(`[dry] 会写一篇账本 ${day}（${content.length} 字，${content.split('\n').length} 行）`); return { ok: true, dry: true } }
  try {
    const r = await fetch(`${base}/memories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        items: [{
          content,
          context: '世界之眼事实账本：长期事实、约定、以及每件事现在的结论（不是原始对话）',
          document_id: `world-eye:ledger:${day}`,
          timestamp: new Date(`${day}T00:00:00Z`).toISOString(),
          tags: ['source:world-eye', `day:${day}`],
        }],
        async: true,
      }),
      signal: AbortSignal.timeout(120000),
    })
    const j = await r.json().catch(() => ({}))
    return { ok: r.ok, operation: j.operation_id, error: r.ok ? undefined : `HTTP ${r.status}` }
  } catch { return { ok: false, error: 'HINDSIGHT_UNAVAILABLE' } }
}

async function main() {
  let base
  if (!DRY) {
    if (!existsSync(CFG)) { log('没有 Hindsight 配置，跳过'); return }
    const cfg = JSON.parse(readFileSync(CFG, 'utf8'))
    const api = (cfg.apiUrl || 'http://127.0.0.1:8890').replace(/\/$/, '')
    const bank = encodeURIComponent(cfg.bankId || 'personal::world-eye')
    base = `${api}/v1/default/banks/${bank}`
    if (!(await health(api))) { log('Hindsight 不可用，这一轮跳过'); return }
  }
  const cursor = loadCursor()
  const today = localDay()
  const { rows, generation } = await createAuxiliaryMemory(ROOT).catalog('ledger')
  if (cursor.ledgerDay === today && cursor.generation === generation && !FORCE && !DRY) {
    log(`今天（${today}）已经推过 ${cursor.ledgerDoc || ''}，跳过`)
    return
  }
  const day = prevDay()
  const content = buildLedger(rows, day)
  log(`账本 ${day}：${rows.length} 条记录 → ${content.length} 字 / ${content.split('\n').length} 行`)

  const r = await retainLedger(base, content, day)
  log(r.ok ? (DRY ? `[dry] 不写：${day}` : `✓ 已写进 Hindsight：${day} ${r.operation || ''}`) : `✗ 失败：${r.error}`)
  if (r.ok && !DRY) {
    cursor.ledgerDay = today
    cursor.ledgerDoc = day
    cursor.records = rows.length
    cursor.generation = generation
    cursor.at = new Date().toISOString()
    saveCursor(cursor)
  }
}

if (process.argv[1] && process.argv[1].endsWith('hindsight-sync.mjs')) {
  main().catch((e) => { log(`未同步事实账本：${e?.code || 'MEMORY_LEDGER_ERROR'}`); process.exitCode = 1 })
}
