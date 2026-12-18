/**
 * lib/semantic.mjs —— 能力舱「语义召回（本地向量）」
 * ============================================================================
 * 世界之眼召回第二路搬进插件（2026-12-19）：本地 Ollama embedding
 * （qwen3-embedding:0.6b）与 BM25 按 0.6/0.4 混分（BM25 0.6 / 语义 0.4）；拿不到向量就静默退回纯 BM25。
 *
 * 三件事：
 *   1. embedText / embedBatch —— 调本地 Ollama /api/embed（默认 127.0.0.1:11434，
 *      model qwen3-embedding:0.6b，可在 config.json 的 embedding 里改）。
 *      超时 / 连不上 / 没装模型 → 返回 null，**不抛错**（静默降级）。
 *   2. 向量缓存（派生层，不是事实源）：memory/vectors.json（id → 文本 hash + 位置）
 *      + memory/vectors.bin（Float32LE 连续存）；文本改了的记录按 hash 失配重算；
 *      记录删了的不留；整个删了用 scripts/semantic-index.mjs 重建。
 *   3. cosine / semanticScores —— 查询向量对池内每条算余弦；store.recall 拿去混分。
 *
 * 配置：config.json 的 embedding: { url, model, timeoutMs }（不写用默认）。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const EMBED_DEFAULTS = Object.freeze({
  url: 'http://127.0.0.1:11434',
  model: 'qwen3-embedding:0.6b',
  timeoutMs: 8000,
})

/** 混合权重（和世界之眼 recall 第二路同口径）：BM25 0.6 + 语义 0.4 */
export const BM25_WEIGHT = 0.6
export const SEM_WEIGHT = 0.4
/** 余弦归一到 0..1 的窗（和世界之眼 COS_FLOOR / COS_TOP 同值：0.42 / 0.82） */
export const SEM_LO = 0.42
export const SEM_HI = 0.82
/** 低于这个余弦当噪声，不给分（跟 SEM_LO 同值） */
export const SEM_FLOOR = 0.42

export const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex')

/** 读 config.json 的 embedding 段（坏的/没写走默认） */
export function embedConfig(cfg) {
  const e = cfg && typeof cfg === 'object' ? (cfg.embedding || cfg.app?.embedding || {}) : {}
  const url = String(e.url || process.env.PERSONA_MEMORY_EMBED_URL || EMBED_DEFAULTS.url).replace(/\/+$/, '')
  const model = String(e.model || process.env.PERSONA_MEMORY_EMBED_MODEL || EMBED_DEFAULTS.model)
  const timeoutMs = Math.max(500, Math.min(60000, Number(e.timeoutMs) || EMBED_DEFAULTS.timeoutMs))
  return { url, model, timeoutMs }
}

/** 一条记忆拿去算向量的文本：摘要在前，标签/为什么/细节随后（截断防超长） */
export function semanticText(r) {
  if (!r) return ''
  const parts = [
    r.gist ? `摘要：${r.gist}` : '',
    Array.isArray(r.tags) && r.tags.length ? `标签：${r.tags.join(' ')}` : '',
    r.why ? `为什么：${String(r.why).slice(0, 400)}` : '',
    r.detail ? `细节：${String(r.detail).slice(0, 1200)}` : '',
  ]
  return parts.filter(Boolean).join('\n')
}

export function textHash(text) { return sha1(text) }

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0
  let dot = 0; let na = 0; let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]; const y = b[i]
    dot += x * y; na += x * x; nb += y * y
  }
  if (!na || !nb) return 0
  return dot / Math.sqrt(na * nb)
}

/** 余弦 → 0..1（按 SEM_LO..SEM_HI 线性夹） */
export function normalizeCosine(sim) {
  const v = (Number(sim) - SEM_LO) / (SEM_HI - SEM_LO)
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0
}

function toVec(v) {
  if (!v) return null
  if (v instanceof Float32Array) return v
  if (Array.isArray(v) && v.length) return Float32Array.from(v)
  return null
}

/** 一次 embedding 请求（Ollama /api/embed）。失败一律返回 null，不抛错。 */
export async function embedBatch(texts, cfg = {}, { fetchImpl = globalThis.fetch } = {}) {
  const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t || '').trim())
  if (!list.length || list.every((t) => !t)) return []
  const { url, model, timeoutMs } = embedConfig(cfg)
  if (typeof fetchImpl !== 'function') return list.map(() => null)
  try {
    const res = await fetchImpl(`${url}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: list.length === 1 ? list[0] : list }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res || !res.ok) return list.map(() => null)
    const data = await res.json()
    const raw = Array.isArray(data?.embeddings) ? data.embeddings : (data?.embedding ? [data.embedding] : [])
    const out = []
    for (let i = 0; i < list.length; i += 1) out.push(toVec(raw[i] ? (Array.isArray(raw[i]) ? raw[i] : null) : (i === 0 ? data?.embedding : null)))
    return out
  } catch { return list.map(() => null) }
}

/** 把一句查询变成向量；拿不到返回 null（调用方静默退回 BM25） */
export async function embedQuery(query, cfg = {}, opts = {}) {
  const q = String(query || '').trim()
  if (!q) return null
  const out = await embedBatch([q], cfg, opts)
  return out[0] || null
}

export function vectorPaths(home) {
  const dir = join(home, 'memory')
  return { json: join(dir, 'vectors.json'), bin: join(dir, 'vectors.bin'), dir }
}

let _cache = null // { file, mtimeMs, size, value }

/** 读向量缓存（派生层）。没建过/坏了 → null。按 mtime+size 记忆，不用每次重读。 */
export function loadVectors(home, { fresh = false } = {}) {
  const p = vectorPaths(home)
  try {
    if (!existsSync(p.json) || !existsSync(p.bin)) return null
    const st = statSync(p.json); const sb = statSync(p.bin)
    if (!fresh && _cache && _cache.json === p.json && _cache.mtimeMs === st.mtimeMs && _cache.size === st.size && _cache.binSize === sb.size) return _cache.value
    const meta = JSON.parse(readFileSync(p.json, 'utf8'))
    const dim = Number(meta?.dim) || 0
    if (!dim || !meta?.items || typeof meta.items !== 'object') return null
    const buf = readFileSync(p.bin)
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4))
    const items = new Map()
    for (const [id, ent] of Object.entries(meta.items)) {
      const pos = Number(Array.isArray(ent) ? ent[1] : ent?.pos)
      const h = Array.isArray(ent) ? ent[0] : ent?.h
      if (!Number.isInteger(pos) || pos < 0 || pos + dim > f32.length) continue
      items.set(id, { h: String(h || ''), v: f32.subarray(pos, pos + dim) })
    }
    const value = { model: String(meta.model || ''), dim, updatedAt: meta.updatedAt || '', items }
    _cache = { json: p.json, mtimeMs: st.mtimeMs, size: st.size, binSize: sb.size, value }
    return value
  } catch { return null }
}

/** 写向量缓存（原子替换；先 bin 后 json）。entries: [{ id, h, v }] */
export function saveVectors(home, { model = '', dim = 0, entries = [], updatedAt = new Date().toISOString() } = {}) {
  const p = vectorPaths(home)
  const good = entries.filter((e) => e && e.id && e.v && e.v.length === dim)
  const items = {}
  const buf = new Float32Array(good.length * dim)
  good.forEach((e, i) => {
    buf.set(e.v, i * dim)
    items[e.id] = [e.h, i * dim]
  })
  mkdirSync(p.dir, { recursive: true })
  const tmpBin = `${p.bin}.tmp-${process.pid}`
  const tmpJson = `${p.json}.tmp-${process.pid}`
  writeFileSync(tmpBin, Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength))
  writeFileSync(tmpJson, JSON.stringify({ v: 1, model, dim, updatedAt, count: good.length, items }), 'utf8')
  renameSync(tmpBin, p.bin)
  renameSync(tmpJson, p.json)
  _cache = null
  return { ok: true, count: good.length, dim }
}

/** 查询向量 → 池内每条记录的余弦 Map（池里没向量的跳过）。loadVectors 没建过 → null */
export function semanticScores(home, queryVector, rows) {
  const qv = toVec(queryVector)
  if (!qv || !qv.length) return null
  const cache = loadVectors(home)
  if (!cache || cache.dim !== qv.length || !cache.items.size) return null
  const scores = new Map()
  for (const r of rows || []) {
    const e = cache.items.get(r.id)
    if (e && e.v && e.v.length === qv.length) scores.set(r.id, cosine(qv, e.v))
  }
  return scores.size ? { scores, model: cache.model, dim: cache.dim } : null
}

/**
 * 增量重建向量缓存：
 *   · 文本 hash 跟缓存一致 → 复用（不调 Ollama）；
 *   · 新记录 / 文本改过的 → 批量 embedding；
 *   · 缓存里已不在 records 里的 id → 丢掉。
 * 返回 { ok, total, reused, embedded, failed, dim, model, ms, error? }
 */
export async function updateVectors({ home, records = [], cfg = {}, fetchImpl, batchSize = 4, onProgress, force = false } = {}) {
  const t0 = Date.now()
  const { model } = embedConfig(cfg)
  const prev = loadVectors(home, { fresh: true })
  const reusable = !force && prev && prev.model === model ? prev : null
  const kept = new Map()
  const pending = []
  for (const r of records) {
    if (!r || !r.id) continue
    const text = semanticText(r)
    if (!text) continue
    const h = textHash(text)
    const old = reusable?.items?.get(r.id)
    if (old && old.h === h && old.v?.length) kept.set(r.id, { h, v: old.v })
    else pending.push({ r, h, text })
  }
  let embedded = 0; let failed = 0; let timedOut = 0
  for (let i = 0; i < pending.length; i += batchSize) {
    const slice = pending.slice(i, i + batchSize)
    const vecs = await embedBatch(slice.map((x) => x.text), cfg, { fetchImpl })
    let dim = 0
    for (const e of kept.values()) { dim = e.v.length; break }
    if (!dim) for (const v of vecs) if (v) { dim = v.length; break }
    slice.forEach((x, j) => {
      const v = vecs[j]
      if (v && v.length && (!dim || v.length === dim)) { kept.set(x.r.id, { h: x.h, v }); embedded += 1; if (!dim) dim = v.length }
      else { failed += 1; timedOut += 1 }
    })
    onProgress?.({ done: Math.min(i + batchSize, pending.length), total: pending.length, embedded, failed })
    if (vecs.every((v) => !v)) { // Ollama 没响应：别逐批白等，剩下的都记失败
      failed += pending.length - (i + slice.length)
      break
    }
  }
  const entries = [...kept.entries()].map(([id, e]) => ({ id, h: e.h, v: e.v }))
  const dim = entries[0]?.v?.length || 0
  const ms = Date.now() - t0
  if (!dim) {
    return { ok: false, total: records.length, reused: 0, embedded: 0, failed, dim: 0, model, ms, error: '没有拿到任何向量（Ollama 没起 / 模型没拉 / 超时）' }
  }
  saveVectors(home, { model, dim, entries })
  return { ok: true, total: records.length, reused: records.length - pending.length, embedded, failed, dim, model, ms }
}

export default {
  EMBED_DEFAULTS, BM25_WEIGHT, SEM_WEIGHT, SEM_LO, SEM_HI, SEM_FLOOR,
  embedConfig, semanticText, textHash, cosine, normalizeCosine, embedBatch, embedQuery,
  vectorPaths, loadVectors, saveVectors, semanticScores, updateVectors,
}
