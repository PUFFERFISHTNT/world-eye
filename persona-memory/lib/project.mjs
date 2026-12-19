// lib/project.mjs —— 记忆投影：一屏快照（心情 / 长期事实 / 手边事实 / 问题 / 最近 / 长势 / 人格）
//
// 投影不是第二本记忆库，是给「下一次醒来的我」看的一屏：从 records.jsonl + mood.json +
// 人格状态 + 长势现算出来，写到 memory/projection.md。每次 remember / feel / 归档 / 人格开关都会刷新。
// 线索因子（cue）：这一轮在聊什么，就把相关旧记忆捞进「和这句有关的」——固定「最近 N 条」
// 会漏掉几天前记过、正好被问到的事。细节永远用 eye_recall 查；投影只指路。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readMood } from './mood-store.mjs'
import { personaStatus } from './persona.mjs'
import { growthCue } from './growth.mjs'
import { localStamp } from './day.mjs'

/** 本地小工具（不 import store.mjs，避免 store ←→ project 循环依赖） */
const tokenize = (q) => {
  const s = String(q || '').toLowerCase()
  const out = new Set()
  for (const w of s.split(/[^\p{L}\p{N}]+/u)) if (w.length >= 2 && !(/^\d+$/.test(w) && w.length < 3)) out.add(w)
  for (const m of s.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const run = m[0]
    for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2))
  }
  return [...out]
}

const supersededSetOf = (records) => {
  const set = new Set()
  for (const r of records) {
    if (r?.consolidation) continue
    if (r?.replaced) set.add(r.id)
    for (const id of String(r?.supersedes || '').split(',')) if (id.trim()) set.add(id.trim())
  }
  const newest = new Map()
  for (const r of records) {
    if (r?.consolidation || !r?.factKey) continue
    const t = Date.parse(r.ts) || 0
    const cur = newest.get(r.factKey)
    if (!cur || t >= cur.t) newest.set(r.factKey, { id: r.id, t })
  }
  for (const r of records) {
    if (r?.consolidation || !r?.factKey) continue
    const win = newest.get(r.factKey)
    if (win && r.id !== win.id) set.add(r.id)
  }
  return set
}

const clip = (s, n) => {
  const a = [...String(s || '').replace(/\s+/g, ' ').trim()]
  return a.length > n ? `${a.slice(0, n).join('')}…` : a.join('')
}
const day = (ts) => String(ts || '').slice(0, 16).replace('T', ' ')
const byTsDesc = (a, b) => String(b.ts || '').localeCompare(String(a.ts || ''))

export function projectionPath(home) { return join(home, 'memory', 'projection.md') }

/** 按这一轮的话（cue）挑相关旧记忆：IDF 加权 + 近因/重要度小权重；最新 3 条永远保留。 */
function pickByCue(live, cue, n, exclude = new Set()) {
  const terms = tokenize(cue).slice(0, 40)
  if (!terms.length) return []
  const hayOf = (r) => `${r.gist || ''} ${(r.tags || []).join(' ')} ${r.title || ''}`.toLowerCase()
  const hays = live.map(hayOf)
  const stats = terms.map((t) => {
    let df = 0
    for (const s of hays) if (s.includes(t)) df += 1
    return { t, df, idf: Math.log((live.length + 1) / (df + 1)) }
  }).filter((x) => x.df > 0)
  if (!stats.length) return []
  const maxIdf = Math.max(...stats.map((s) => s.idf)) || 1
  const now = Date.now()
  return live
    .filter((r) => !exclude.has(r.id))
    .map((r) => {
      const hay = hayOf(r)
      let s = 0
      for (const { t, idf } of stats) if (hay.includes(t)) s += idf / maxIdf
      if (s <= 0) return null
      const age = Math.max(0, (now - (Date.parse(r.ts) || 0)) / 86400e3)
      const score = s / (s + 2) + 0.12 * Math.exp(-age / 10) + 0.08 * (Number.isFinite(Number(r.importance)) ? Number(r.importance) : 0.5)
      return { r, score }
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || (Date.parse(b.r.ts) || 0) - (Date.parse(a.r.ts) || 0))
    .slice(0, n)
    .map((x) => x.r)
}

/** 现算一份投影：既给 markdown，也给结构化数据（控制台 / 测试用）。 */
export function buildProjection(store, { home, pluginDir, cue = '', now = Date.now(), limits = {} } = {}) {
  const maxFacts = Number(limits.maxFacts) || 12
  const maxRecent = Number(limits.maxRecent) || 8
  const maxQuestions = Number(limits.maxQuestions) || 8
  const maxKeys = Number(limits.maxKeys) || 10
  const maxCue = Number(limits.maxCue) || 6

  const rows = store.hot()
  const superseded = typeof store.supersededSetOf === 'function' ? store.supersededSetOf(rows) : supersededSetOf(rows)
  const live = rows.filter((r) => !superseded.has(r.id))
  const mood = readMood(home, { now })
  const longTerm = live.filter((r) => r.longTerm)
  const openQuestions = live.filter((r) => r.kind === 'question')

  const facts = longTerm
    .slice()
    .sort((a, b) => (Number(b.importance) || 0.5) - (Number(a.importance) || 0.5) || byTsDesc(a, b))
    .slice(0, maxFacts)

  // 手边的事实：同一个 factKey 的最新一条（live 里已经挤掉旧的）
  const latestByKey = new Map()
  for (const r of live) {
    if (!r.factKey) continue
    const old = latestByKey.get(r.factKey)
    if (!old || String(r.ts || '') >= String(old.ts || '')) latestByKey.set(r.factKey, r)
  }
  const keyFacts = [...latestByKey.values()]
    .filter((r) => !r.longTerm)
    .sort(byTsDesc)
    .slice(0, maxKeys)

  const recent = live.slice().sort(byTsDesc).slice(0, maxRecent)
  const cueText = String(cue || '').trim().slice(0, 600)
  const cuePicked = cueText ? pickByCue(live, cueText, maxCue) : []

  let persona = null
  if (pluginDir) {
    try {
      const st = personaStatus({ home, pluginDir })
      persona = {
        enabled: !!st.enabled, startedAt: st.startedAt || null,
        chainRows: st.chain?.rows ?? 0, chainOk: !!st.chain?.ok,
        line: st.line || '', cardChars: st.cardChars || 0,
      }
    } catch { persona = null }
  }

  let growth = ''
  try { growth = growthCue(home) } catch { growth = '' }

  const stats = {
    hot: rows.length, live: live.length, longTerm: longTerm.length,
    factKeys: latestByKey.size, questions: openQuestions.length,
    archived: (() => { try { return store.stats().archived } catch { return 0 } })(),
  }

  const md = []
  md.push(`# 记忆投影 · ${localStamp(new Date(now))}`)
  md.push('')
  if (mood.word) {
    const ch = (mood.channelsView || []).map((c) => `${c.label} ${c.value.toFixed(2)}`).join(' / ')
    md.push(`心情：${mood.word} ${mood.value}${mood.note ? ` · ${clip(mood.note, 60)}` : ''}${ch ? `（${ch}）` : ''}`)
  } else {
    md.push('心情：还没记过')
  }
  if (growth) md.push(`长势：${growth}`)
  md.push('')
  md.push(`> 热记忆 ${stats.hot} 条（活着 ${stats.live}）· 长期事实 ${stats.longTerm} 条 · 事实键 ${stats.factKeys} 个 · 归档 ${stats.archived} 条`)
  if (persona) {
    md.push(`> 人格：${persona.enabled ? `已启动（连续性 #${persona.chainRows}${persona.chainOk ? '' : '，链断了'}）` : '未启动（控制台「人格」页按钮启动）'}`)
  }
  md.push('')

  if (cuePicked.length) {
    md.push(`## 和这句有关的`)
    for (const r of cuePicked) md.push(`- ${clip(r.gist, 90)}（${String(r.ts || '').slice(5, 10)}）`)
    md.push('')
  }
  if (facts.length) {
    md.push('## 长期事实')
    for (const r of facts) md.push(`- ${clip(r.gist, 90)}${r.factKey ? `（${r.factKey}）` : ''}`)
    md.push('')
  }
  if (keyFacts.length) {
    md.push('## 手边的事实')
    for (const r of keyFacts) md.push(`- ${clip(r.gist, 90)}（${r.factKey} · ${String(r.ts || '').slice(5, 10)}）`)
    md.push('')
  }
  if (openQuestions.length) {
    md.push('## 还没想通的问题')
    for (const r of openQuestions.slice(-maxQuestions).reverse()) md.push(`- ${clip(r.gist, 90)}`)
    md.push('')
  }
  if (recent.length) {
    md.push('## 最近记下的')
    for (const r of recent) md.push(`- ${String(r.ts || '').slice(5, 10)} [${r.kind}] ${clip(r.gist, 80)}`)
    md.push('')
  }
  md.push('> 这是快照，细节用 eye_recall；deep=true 连归档一起翻。')

  return {
    ok: true,
    path: projectionPath(home),
    generatedAt: new Date(now).toISOString(),
    markdown: `${md.join('\n')}\n`,
    data: {
      stats, cue: cueText,
      mood: { word: mood.word, note: mood.note, value: mood.value, arousal: mood.arousal, channels: mood.channelsView },
      growth, persona, cuePicked, facts, keyFacts,
      questions: openQuestions.slice(-maxQuestions), recent,
    },
  }
}

/** 生成并原子写入 memory/projection.md。 */
export function writeProjection(store, opts = {}) {
  const built = buildProjection(store, opts)
  const home = opts.home || store.home
  const file = projectionPath(home)
  mkdirSync(join(home, 'memory'), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, built.markdown, 'utf8')
  renameSync(tmp, file)
  return { ok: true, path: file, chars: built.markdown.length, markdown: built.markdown, data: built.data, generatedAt: built.generatedAt }
}

export function readProjection(home) {
  try { return readFileSync(projectionPath(home), 'utf8') } catch { return '' }
}
