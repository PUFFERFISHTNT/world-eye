// lib/store.mjs —— 记忆库：只追加的 records.jsonl、归档、召回、记忆卡、索引
//
// 数据都在 $HOME（默认 ~/.dsh/persona-memory，可用 PERSONA_MEMORY_HOME / WORLD_EYE_HOME 改）：
//   memory/records.jsonl                  热库，一行一条 JSON
//   memory/archive/records-YYYY-MM.jsonl  归档（默认召回不读，deep=true 才翻）
//   memory/card.md                        记忆卡（兼容旧版一屏快照）
//   memory/projection.md                  记忆投影（lib/project.mjs；每次写完自动刷新）
//   memory/index.jsonl / index.md         紧凑索引（buildIndex 生成）
//   state/recall-hits.json                每条被回捞过几次 + 最近一次 { n, last }
//   state/memory-activation.jsonl         谁在什么时候被激活（召回/写入；给大脑图点亮）
//
// 一条记忆：id / ts / day / kind / gist / detail / why / tags / fingerprint /
//          factKey / supersedes / evidence / confidence / importance / emotion /
//          longTerm / pinned / visibility / title / url / ref / source / consolidation
//
// 规则（与世界之眼现行口径一致）：
//   · 只追加，不改历史；改口用 factKey（同一键只留最新，旧的标 replaced）或 supersedes。
//   · 写入侧：fingerprint 去重（归档里的同句再记一次 = 搬回热的）；tag 归一；factKey 规范化
//     （必须是「对象.方面」，键里不放具体值，万能尾巴拒收）；同键旧条自动写进 supersedes。
//   · 召回：BM25（IDF + 长度归一，gist 3 / tags 2 / why 2 / title 1 / detail 1）
//     × 留存强度 retentionOf（memory-rank：长期事实不衰减、pattern 3×、point 1×）
//     × 来源可信度（inferred 0.78 / relayed 0.92）× 重要度情绪（0.85–1.05）
//     + 共用 tag 联想 + 数学问句/状态问句微调；默认不返回已被取代的旧事实（deep=true 才翻）。
//   · 归档按状态判：长期事实 / pinned / 已压进粗条 / 最近窗口内被真回捞 ≥2 次都不沉底。
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeProjection } from './project.mjs'
import { buildTagIndex, normalizeTags, tagKey, tagNotes } from './tags.mjs'
import { hasAnswerNumber, isStateQuery, retentionOf, wantsNumber, freshnessOf } from './memory-rank.mjs'
import { memoryFullMarkdown } from './memory-doc.mjs'
import { BM25_WEIGHT, cosine, loadVectors, normalizeCosine, SEM_FLOOR, SEM_WEIGHT } from './semantic.mjs'

export const KINDS = ['insight', 'note', 'question', 'correction', 'preference', 'world']
export const EVIDENCE = ['witnessed', 'relayed', 'inferred', 'unknown']

const BM25_K1 = 1.2
const BM25_B = 0.75
const DECAY_HALF_DAYS = 45
/** FTS 命中给的名次加成上限（乘性，最多 +15%；实测 RRF 会掉 hit@1，所以只做轻加成） */
const FTS_BOOST = 0.15

/* ── 事实键：只在明确给且像「对象.方面」时才算；绝不从正文猜 ───────────── */
const GENERIC_KEY_TAIL = ['内容', '相关', '其他', '其它', '的事', '记录', '情况', '事项', '东西', '事情', '杂项', '各种', '综合']

export function normFactKey(k) {
  let s = String(k == null ? '' : k).trim()
  if (!s) return ''
  s = s.replace(/[．。｡：:｜|]/g, '.').replace(/\s+/g, '').toLowerCase()
  s = s.replace(/^[`'"「『\[(（]+/, '').replace(/[`'"」』\])）]+$/, '')
  s = s.replace(/[/／>＞-]{1}(?=[^.]*$)/, '.')
  if (s.length > 24) s = s.slice(0, 24)
  const seg = s.split('.')
  if (seg.length < 2) return ''
  if (GENERIC_KEY_TAIL.includes(seg[seg.length - 1])) return ''
  return s
}

const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex')

export function storePaths(home) {
  return {
    home,
    memoryDir: join(home, 'memory'),
    records: join(home, 'memory', 'records.jsonl'),
    archiveDir: join(home, 'memory', 'archive'),
    card: join(home, 'memory', 'card.md'),
    projection: join(home, 'memory', 'projection.md'),
    indexJsonl: join(home, 'memory', 'index.jsonl'),
    indexMd: join(home, 'memory', 'index.md'),
    staged: join(home, 'memory', 'staged.jsonl'),
    hits: join(home, 'state', 'recall-hits.json'),
    activation: join(home, 'state', 'memory-activation.jsonl'),
  }
}

function readJsonl(file) {
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过，不拖垮整库 */ }
  }
  return out
}

function writeJsonl(file, rows) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
  renameSync(tmp, file)
}

function appendJsonl(file, rows) {
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

/** 查询词 → 词元：拉丁词（≥2 字，纯数字 <3 位不当词）+ 中文二元组（单字查询用单字）。 */
export function tokenize(query) {
  const s = String(query || '').toLowerCase()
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

/** 量词扩展：「分几层」→ 分层/层级；「多少人」→ 人数…（只补几个常见说法，不改记录）。 */
const QUERY_EXPANSIONS = [
  [/分几层|几层|多少层/, ['分层', '层级']],
  [/多少人|几人|多少个人/, ['人数']],
  [/几条|多少条/, ['条数']],
  [/几个|多少个/, ['个数']],
  [/多少天|几天/, ['天数']],
  [/多少字|几个字/, ['字数']],
  [/多少次|几次/, ['次数']],
]
export function expandQueryTokens(q, base) {
  const out = new Set(base)
  for (const [re, adds] of QUERY_EXPANSIONS) if (re.test(String(q || ''))) for (const a of adds) out.add(a)
  return [...out]
}

/** 已被取代的集合：显式 supersedes + （读侧兜底）同 factKey 只认 ts 最新那条；consolidation 索引条不参赛。 */
export function supersededSetOf(records = [], { byKey = true } = {}) {
  const set = new Set()
  for (const r of records) {
    if (r?.consolidation) continue
    if (r?.replaced === true) set.add(r.id)
    for (const id of String(r?.supersedes || '').split(',')) {
      const v = id.trim()
      if (v) set.add(v)
    }
  }
  if (byKey) {
    const newestByKey = new Map()
    for (const r of records) {
      if (r?.consolidation) continue
      const k = r?.factKey
      if (!k) continue
      const t = Date.parse(r.ts) || 0
      const cur = newestByKey.get(k)
      if (!cur || t >= cur.t) newestByKey.set(k, { id: r.id, t })
    }
    for (const r of records) {
      if (r?.consolidation) continue
      const k = r?.factKey
      if (!k) continue
      const win = newestByKey.get(k)
      if (win && r.id !== win.id) set.add(r.id)
    }
  }
  return set
}

const parseTimeArg = (v) => {
  if (v === '' || v == null) return 0
  const str = String(v).trim()
  if (!str) return 0
  if (!/^\d{4}-\d{2}-\d{2}/.test(str)) {
    const n = Number(str)
    if (Number.isFinite(n)) return Date.now() - n * 86400e3
  }
  const t = Date.parse(str)
  return Number.isFinite(t) ? t : 0
}

export function createStore({ home, pluginDir = '' }) {
  const p = storePaths(home)
  const ensure = () => { mkdirSync(p.archiveDir, { recursive: true }); mkdirSync(join(home, 'state'), { recursive: true }) }

  /* 词频缓存：每条记录的字段词频只切一次，records.jsonl 变了（mtime/size）才重切。
     recall 的主要耗时原来在「每查一次把 2400+ 条的 gist/detail/why/title 全切一遍」上。 */
  let tfCache = { key: '', map: new Map() }
  const tfOf = (r) => {
    const tf = new Map()
    const add = (text, w) => { for (const t of tokenize(text)) tf.set(t, (tf.get(t) || 0) + w) }
    add(r.gist, 3); add((r.tags || []).join(' '), 2); add(r.why, 2); add(r.title, 1); add(r.detail, 1)
    let len = 0
    for (const v of tf.values()) len += v
    return { tf, len }
  }
  const cachedTf = (allRows) => {
    let key = 'none'
    try {
      const st = statSync(p.records)
      key = `${st.mtimeMs}:${st.size}:${allRows.length}`
    } catch { key = `rows:${allRows.length}` }
    if (tfCache.key !== key) {
      const map = new Map()
      for (const r of allRows) if (r?.id) map.set(r.id, tfOf(r))
      tfCache = { key, map }
    }
    return tfCache.map
  }

  let api = null
  const refreshProjection = (opts = {}) => {
    try { writeProjection(api || { home, hot: () => [] }, { home, pluginDir, ...opts }) } catch { /* 快照可以下次再刷 */ }
  }

  const hot = () => readJsonl(p.records)
  const archiveFiles = () => existsSync(p.archiveDir)
    ? readdirSync(p.archiveDir).filter((f) => /^records-.*\.jsonl$/.test(f)).sort().map((f) => join(p.archiveDir, f))
    : []
  const archived = () => archiveFiles().flatMap(readJsonl)
  const all = ({ deep = false } = {}) => (deep ? [...archived().map((r) => ({ ...r, __archived: true })), ...hot()] : hot())

  /* ── 命中记录（激活/留存强度用）────────────────────────────────── */
  function hits() {
    let raw = {}
    try { raw = JSON.parse(readFileSync(p.hits, 'utf8')) } catch { raw = {} }
    const out = {}
    for (const [id, v] of Object.entries(raw || {})) {
      if (typeof v === 'number') out[id] = { n: v, last: '' }
      else if (v && typeof v === 'object') out[id] = { n: Number(v.n) || 0, last: String(v.last || '') }
    }
    return out
  }
  function bumpHits(ids) {
    if (!ids || !ids.length) return
    const h = hits()
    const now = new Date().toISOString()
    for (const id of ids) {
      const cur = h[id] || { n: 0, last: '' }
      h[id] = { n: cur.n + 1, last: now }
    }
    try { ensure(); writeFileSync(p.hits, JSON.stringify(h), 'utf8') } catch { /* 记不上不影响召回 */ }
  }

  /* ── 激活记录（大脑图「当下点亮」）────────────────────────────── */
  function logActivation(ids = [], why = '') {
    if (!ids.length) return
    const session = String(process.env.PERSONA_MEMORY_SESSION || 'session')
    const now = new Date().toISOString()
    try {
      appendJsonl(p.activation, ids.map((id) => ({ at: now, id, session, why })))
      // 文件太大就只留最近 8000 行（派生层，可丢旧）
      const lines = readFileSync(p.activation, 'utf8').split('\n').filter(Boolean)
      if (lines.length > 10000) writeFileSync(p.activation, `${lines.slice(-8000).join('\n')}\n`, 'utf8')
    } catch { /* 激活记录不影响读写 */ }
  }

  /* ── 记录一条记忆 ──────────────────────────────────────────────── */
  function remember(rec = {}) {
    if (rec.commit === false) return stage(rec)
    const rawTags = Array.isArray(rec.tags) ? rec.tags.map(String) : String(rec.tags || '').split(/[,，\s]+/).filter(Boolean)
    const kind = KINDS.includes(rec.kind) ? rec.kind : 'note'
    const gist = String(rec.gist || '').trim()
    if (!gist) throw new Error('记不住：gist 不能为空（一句话说清记了什么）')
    const detail = String(rec.detail || '').trim()
    const history = hot()
    const tagIndex = buildTagIndex(history)
    const tags = normalizeTags(rawTags, tagIndex)
    const notes = tagNotes(rawTags, tagIndex)
    // fingerprint 用归一后的句子（去空白/标点、小写），标点变体也当同一条
    const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, '').replace(/[，。！？、；：""''（）【】,.!?;:()\[\]]/g, '')
    const fp = sha1(`${kind}|${norm(gist)}`).slice(0, 10)
    const dup = history.find((r) => r.fingerprint === fp && r.kind !== 'correction')
    if (dup) return { ok: true, id: dup.id, duplicate: true, note: '同一句话已经记过了（没重复写）' }

    const id = `m_${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}_${sha1(gist + Math.random()).slice(0, 10)}`
    const factKey = normFactKey(rec.factKey || rec.key)
    // 「谁已经被取代」只按显式 supersedes 算；同键旧条自动继承进这次的新记录
    const supersededBefore = supersededSetOf(history, { byKey: false })
    let inherited = ''
    if (factKey && rec.inheritSupersedes !== false) {
      const priors = history
        .filter((r) => r && r.id !== id && r.factKey === factKey && !supersededBefore.has(r.id))
        .sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))
      inherited = priors.map((r) => r.id).join(',')
    }
    const explicitSupersedes = String(rec.supersedes || '').trim()
    const ts = rec.ts || new Date().toISOString()
    const row = {
      id,
      ts,
      day: String(ts).slice(0, 10),
      kind,
      gist,
      detail,
      why: String(rec.why || '').trim(),
      tags,
      source: String(rec.source || '').trim(),
      ref: String(rec.ref || '').trim(),
      url: String(rec.url || '').trim(),
      title: String(rec.title || '').trim(),
      confidence: Number.isFinite(Number(rec.confidence)) ? Math.max(0, Math.min(1, Number(rec.confidence))) : 0.6,
      visibility: rec.visibility === 'private' ? 'private' : 'public',
      supersedes: [explicitSupersedes, inherited].filter(Boolean).join(','),
      fingerprint: fp,
      ...(EVIDENCE.includes(String(rec.evidence || '').trim()) ? { evidence: String(rec.evidence).trim() } : {}),
      ...(factKey ? { factKey } : {}),
      ...(Number.isFinite(Number(rec.importance)) ? { importance: Math.max(0, Math.min(1, Number(rec.importance))) } : {}),
      ...(Number.isFinite(Number(rec.emotion)) ? { emotion: Math.max(-1, Math.min(1, Number(rec.emotion))) } : {}),
      ...(rec.longTerm === true || rec.pinned === true ? { longTerm: true } : {}),
      ...(rec.domain ? { domain: String(rec.domain).slice(0, 40) } : {}),
      ...(rec.derivedFrom ? { derivedFrom: Array.isArray(rec.derivedFrom) ? rec.derivedFrom.map(String) : String(rec.derivedFrom).split(',').map((x) => x.trim()).filter(Boolean) } : {}),
      ...(rec.consolidation ? { consolidation: String(rec.consolidation).slice(0, 24) } : {}),
      ...(rec.consolidatedFrom ? { consolidatedFrom: String(rec.consolidatedFrom).slice(0, 4000) } : {}),
    }
    ensure()
    appendFileSync(p.records, `${JSON.stringify(row)}\n`, 'utf8')
    // 回执：写完马上回读核对，确认这条真的落盘了（看到回执才算写下去）
    let readBack = false
    try {
      const tail = readFileSync(p.records, 'utf8').trimEnd().split('\n').pop()
      const back = JSON.parse(tail)
      readBack = back?.id === id && sha256(JSON.stringify(back)) === sha256(JSON.stringify(row))
    } catch { readBack = false }
    if (!readBack) return { ok: false, error: 'WRITE_NOT_VERIFIED', id, note: '写完回读没对上，这条不当作已写；再看一眼 memory/records.jsonl' }
    logActivation([id], 'remember')

    /* 状态/进度类的话没带键 → 以后过时没人能取代它，返回里明说一句 */
    const STATE_WORDS = /(还没|没发|未发|待发|待定|进行中|未完成|还没做|没上线|未上线|尚未|正在|等.{0,4}(确认|拍板|审))/
    const stateWarn = !factKey && STATE_WORDS.test(`${gist} ${detail}`)
      ? '这条是状态/进度类的话，但没带 factKey —— 以后它过时了不会被自动取代。建议带键，比如 状态.<对象>（键里不写具体值）。'
      : ''
    try { writeCard() } catch { /* 卡片失败不影响记忆 */ }
    refreshProjection()
    return {
      ok: true, id, record: row,
      receipt: { id, sha256: sha256(JSON.stringify(row)), committed: true, readBack: true, at: row.ts },
      ...(factKey ? { factKey, superseded: inherited ? inherited.split(',') : [] } : {}),
      ...(notes.length ? { tagNotes: notes } : {}),
      ...(stateWarn ? { warning: stateWarn } : {}),
    }
  }

  /* ── 召回 ──────────────────────────────────────────────────────── */
  function recall(opts = {}) {
    const query = String(opts.query || '').trim()
    const tag = String(opts.tag || '').trim()
    const kind = String(opts.kind || '').trim()
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 8))
    const days = Number(opts.days) || 0
    const deep = !!opts.deep
    const full = !!opts.full
    const maxChars = Number(opts.maxChars) || 0
    const now = Date.now()

    const everything = all({ deep: true })
    const hotRows = everything.filter((r) => !r.__archived)
    let pool = deep ? everything : hotRows
    const archivedTotal = everything.length - hotRows.length

    const beforeTs = parseTimeArg(opts.before)
    const afterTs = parseTimeArg(opts.after)
    const supersededAll = supersededSetOf(everything)
    const supersededHidden = deep ? 0 : pool.filter((r) => supersededAll.has(r.id)).length
    if (!deep) pool = pool.filter((r) => !supersededAll.has(r.id))
    if (beforeTs || afterTs) {
      pool = pool.filter((r) => {
        const t = Date.parse(r.ts) || 0
        if (beforeTs && t >= beforeTs) return false
        if (afterTs && t < afterTs) return false
        return true
      })
    }

    // tag 查询侧归一 + 前后缀（差 ≤2 字）兜底
    const wantTag = tagKey(tag)
    const tagHit = (r) => {
      if (!tag) return true
      return (r.tags || []).some((raw) => {
        const k = tagKey(raw)
        if (!k) return false
        if (k === wantTag) return true
        if (wantTag.length < 2 || k.length < 2) return false
        const short = k.length <= wantTag.length ? k : wantTag
        const long = k.length <= wantTag.length ? wantTag : k
        return long.length - short.length <= 2 && (long.startsWith(short) || long.endsWith(short))
      })
    }
    const since = days > 0 ? now - days * 86400e3 : 0
    const domain = String(opts.domain || '').trim()
    const rows = pool.filter((r) => {
      if (kind && r.kind !== kind) return false
      if (tag && !tagHit(r)) return false
      if (domain && String(r.domain || 'default') !== domain) return false
      const ts = Date.parse(r.ts) || 0
      return !(since && ts < since)
    })

    /* ── 语义召回（能力舱 semantic-recall）：调用方带了查询向量、本地又有向量缓存才走；
     *    没给 / 没缓存 / 模型不在 → sem=null，下面完全按原 BM25 走（静默降级）。
     *    混分：0.6 × BM25 归一 + 0.4 × 余弦归一（BM25_WEIGHT / SEM_WEIGHT），之后照旧乘留存/来源/情绪。 ── */
    const qv = opts.queryVector instanceof Float32Array
      ? opts.queryVector
      : (Array.isArray(opts.queryVector) && opts.queryVector.length ? Float32Array.from(opts.queryVector) : null)
    let sem = null
    if (qv && qv.length) {
      try {
        const cache = loadVectors(home)
        if (cache && cache.dim === qv.length && cache.items.size) {
          const scores = new Map()
          for (const r of rows) {
            const e = cache.items.get(r.id)
            if (e && e.v && e.v.length === qv.length) scores.set(r.id, cosine(qv, e.v))
          }
          if (scores.size) sem = { scores, model: cache.model, dim: cache.dim }
        }
      } catch { sem = null }
    }
    const semScore = (r) => (sem ? (sem.scores.get(r.id) ?? -1) : -1)
    const semHit = (r) => Boolean(sem) && semScore(r) >= SEM_FLOOR
    const semWeight = sem ? SEM_WEIGHT : 0
    /* 第三路候选（FTS5）由工具层按能力舱 fts-index 传进来。
     * 实测（2474 条真记忆副本，40 条查询）：三路 RRF 名次融合会把 BM25 的强字面命中压平，
     * hit@1 33/40 → 20/40、只 FTS+BM25 两路 RRF 掉到 10/40 —— 所以 FTS **不改写主排序**，
     * 只做两件事：① 分层预筛时把 FTS 命中算作候选；② 给 FTS 命中的记录一个很轻的名次加成
     * （×(1 + FTS_BOOST·名次因子)，最多 +15%）。BM25 没分的（被预筛切掉的不算）给 0.25 底分。 */
    const ftsIds = Array.isArray(opts.ftsIds) ? opts.ftsIds.filter((id) => typeof id === 'string' && id) : null
    const ftsRank = ftsIds && ftsIds.length ? new Map(ftsIds.slice(0, 60).map((id, i) => [id, i])) : null
    const useFts = Boolean(ftsRank && ftsRank.size)
    const ftsBoost = Number.isFinite(Number(opts.ftsBoost)) ? Math.max(0, Math.min(1, Number(opts.ftsBoost))) : FTS_BOOST
    const ftsFactor = (r) => {
      if (!ftsRank) return 0
      const i = ftsRank.get(r.id)
      return i === undefined ? 0 : Math.max(0, 1 - i / 60)
    }
    const MODE = sem ? 'hybrid-local' : 'bm25-local'

    const baseToks = tokenize(query)
    const toks = expandQueryTokens(query, baseToks)
    const cap = Math.max(1, Math.min(limit, 50))

    if (!toks.length) {
      const scored = rows.map((r) => ({
        r,
        score: 0.2 * Math.exp(-(now - (Date.parse(r.ts) || 0)) / 86400e3 / 30) + (r.importance || 0.5) * 0.1,
        matched: [],
      }))
      scored.sort((a, b) => b.score - a.score || String(b.r.ts).localeCompare(String(a.r.ts)))
      const picked = scored.slice(0, cap)
      const out = formatResults(picked, { full, maxChars })
      bumpHits(picked.map((x) => x.r.id))
      logActivation(picked.map((x) => x.r.id), 'recall')
      return {
        ok: true, query, mode: MODE, total: scored.length, returned: out.records.length,
        archivedTotal, supersededHidden, records: out.records,
        ...(out.truncated ? { truncatedByChars: true } : {}),
        ...(out.records.length ? {} : { note: '没检索到。可以换词，或 deep=true 翻归档。' }),
      }
    }

    /* ── 分层预筛：长期事实 / 最近活跃 / 最近回捞过的 / 字面含查询词的先进候选；
     *    候选里字面命中 <2 条就退回全库重算（翻旧账那条路不堵）。 ── */
    let scanRows = rows
    let tiered = null
    const hitsTable = hits()
    const MIN_CAND = Math.max(50, Number(opts.tune?.tieredMin) || 200)
    const TIER_DAYS = Math.max(1, Number(opts.tune?.tieredDays) || 240)
    if (rows.length > MIN_CAND * 1.2 && opts.tune?.tiered !== false) {
      const cut = now - TIER_DAYS * 86400e3
      const keep = []
      const rest = []
      for (const r of rows) {
        const ts = Date.parse(r.ts) || 0
        const lastUsed = Date.parse(hitsTable[r.id]?.last || '') || 0
        let ok = Boolean(r.longTerm) || Boolean(r.pinned) || lastUsed >= cut || ts >= cut
        if (!ok) {
          const hay = `${r.gist || ''} ${(r.tags || []).join(' ')} ${r.why || ''} ${r.title || ''} ${r.detail || ''}`.toLowerCase()
          ok = toks.some((t) => hay.includes(t))
        }
        if (!ok && semHit(r)) ok = true
        if (!ok && ftsRank && ftsRank.has(r.id)) ok = true
        if (ok) keep.push(r); else rest.push(r)
      }
      if (keep.length < MIN_CAND) {
        rest.sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))
        keep.push(...rest.slice(0, MIN_CAND - keep.length))
      }
      if (keep.length < rows.length) {
        tiered = { scanned: rows.length, candidates: keep.length, minCand: MIN_CAND, days: TIER_DAYS, escalated: false }
        scanRows = keep
      }
    }

    // 字段加权词频：gist 3 / tags 2 / why 2 / title 1 / detail 1（有缓存，只切一次）
    const tfMap = cachedTf(everything)
    const docs = scanRows.map((r) => {
      const hit = tfMap.get(r.id)
      if (hit) return { r, tf: hit.tf, len: hit.len }
      const d = tfOf(r)
      return { r, tf: d.tf, len: d.len }
    })
    if (!docs.length) {
      return { ok: true, query, mode: MODE, total: 0, archivedTotal, supersededHidden, returned: 0, records: [], note: '这个范围里没有记录。' }
    }
    const avgLen = docs.reduce((a, d) => a + d.len, 0) / docs.length || 1
    const df = new Map()
    for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1)
    const N = docs.length
    const idf = (t) => Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5))

    const bmRows = docs.map((d) => {
      let base = 0
      for (const t of toks) {
        const f = d.tf.get(t) || 0
        if (!f) continue
        base += idf(t) * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * d.len) / avgLen)))
      }
      const hit = toks.filter((t) => d.tf.has(t))
      const age = (now - (Date.parse(d.r.ts) || 0)) / 86400e3
      return { r: d.r, base, hit, age }
    })

    if (tiered && bmRows.filter((x) => x.base > 0 || semHit(x.r)).length < 2) {
      const res = recall({ ...opts, tag, kind, limit, days, before: opts.before, after: opts.after, deep, full, maxChars, tune: { ...(opts.tune || {}), tiered: false } })
      if (res?.recallMeta?.tiered) res.recallMeta.tiered.escalated = true
      return res
    }

    const maxBase = bmRows.reduce((m, x) => Math.max(m, x.base), 0) || 1
    const scored = bmRows
      .filter((x) => x.base > 0 || semHit(x.r) || ftsFactor(x.r) > 0)
      .map((x) => {
        const baseN = x.base / maxBase
        // 语义混分：0.6 BM25 归一 + 0.4 余弦归一；纯 BM25 时 evidence 就是 baseN
        const sim = sem ? semScore(x.r) : -1
        const semN = sem ? normalizeCosine(sim) : 0
        let evidence = sem ? BM25_WEIGHT * baseN + SEM_WEIGHT * semN : baseN
        // FTS 只给温和加成，不改写主排序（见上）
        const fN = ftsFactor(x.r)
        if (fN > 0) evidence = evidence > 0 ? evidence * (1 + ftsBoost * fN) : 0.25 * fN
        // 留存强度：长期事实不衰减；反之 exp(-age/S)，S 吃 salience/shape/emotion/activation
        const h = hitsTable[x.r.id]
        const ageDays = opts.tune?.strength === false
          ? null
          : x.age
        const retention = ageDays === null
          ? Math.exp(-x.age / DECAY_HALF_DAYS)
          : retentionOf(x.r, { ageDays, hits: h?.n || 0 })
        return { ...x, baseN, semN, score: evidence * retention }
      })
      /* 纯语义（BM25=0）进来的要过两道闸：余弦高于地板，混分后还要够 0.12，别让噪声借道 */
      .filter((x) => x.base > 0 || x.score > 0.12)

    for (const x of scored) {
      const imp = Number.isFinite(Number(x.r.importance)) ? Number(x.r.importance) : 0.5
      const emo = Number.isFinite(Number(x.r.emotion)) ? Math.abs(Number(x.r.emotion)) : 0
      x.score *= 0.85 + 0.15 * imp + 0.05 * emo
    }
    // 来源可信度：推断降权最重，转述轻降；只动先后，不动谁能进来
    for (const x of scored) {
      const ev = x.r.evidence
      if (ev === 'inferred') x.score *= 0.78
      else if (ev === 'relayed') x.score *= 0.92
    }
    // 压缩降权：被压进粗条的旧记录乘 0.3（字面强命中的不压，deep 翻旧账不压）
    if (!deep) {
      for (const x of scored) {
        if (!x.r.compressedInto) continue
        if (x.baseN >= 0.6) continue
        x.score *= 0.3
      }
    }
    // 查询意图微调：问数字的，摘要里真有数字的更可能是答案；问现在的，给新鲜的一点加成
    const askNum = wantsNumber(query)
    const askState = isStateQuery(query)
    for (const x of scored) {
      if (askNum && hasAnswerNumber(x.r)) x.score *= 1.10
      if (askState) x.score *= 1 + 0.15 * freshnessOf(x.age, 7)
    }
    // 联想：命中记录共用 tag 的加一点（封顶 0.12）
    const hitTags = new Set()
    for (const x of scored) for (const t of x.r.tags || []) if (t) hitTags.add(t)
    for (const x of scored) {
      const own = (x.r.tags || []).filter((t) => hitTags.has(t)).length
      if (own > 0) x.score += Math.min(0.12, own * 0.03) * Math.exp(-x.age / DECAY_HALF_DAYS)
    }

    scored.sort((a, b) => b.score - a.score || String(b.r.ts).localeCompare(String(a.r.ts)) || String(a.r.id).localeCompare(String(b.r.id)))
    const picked = scored.slice(0, cap).map((x) => ({ r: x.r, score: x.score, matched: (x.hit || []).slice(0, 4) }))
    const out = formatResults(picked, { full, maxChars })
    bumpHits(picked.map((x) => x.r.id))
    logActivation(picked.map((x) => x.r.id), 'recall')
    return {
      ok: true, query, mode: MODE,
      total: scored.length, returned: out.records.length,
      archivedTotal, supersededHidden,
      ...((tiered || sem || useFts) ? {
        recallMeta: {
          ...(tiered ? { tiered } : {}),
          ...(sem ? { semantic: { model: sem.model, weight: semWeight, pool: sem.scores.size } } : {}),
          ...(useFts ? { fts: { hits: ftsIds.length, boost: ftsBoost } } : {}),
        },
      } : {}),
      records: out.records,
      ...(out.truncated ? { truncatedByChars: true } : {}),
      ...(out.records.length ? {} : { note: '没检索到。可以换词，或 deep=true 翻归档。' }),
    }
  }

  function formatResults(picked, { full = false, maxChars = 0 } = {}) {
    const out = []
    let used = 0
    let truncated = false
    const sup = supersededSetOf(all({ deep: true }))
    for (const { r, score, matched } of picked) {
      const item = {
        id: r.id, ts: r.ts, kind: r.kind, gist: r.gist, tags: r.tags || [],
        ...(r.factKey ? { factKey: r.factKey } : {}),
        ...(r.domain ? { domain: r.domain } : {}),
        ...(r.__archived ? { archived: true } : {}),
        ...(r.replaced || sup.has(r.id) ? { superseded: true } : {}),
        ...((r.derivedFrom || []).some((d) => sup.has(d)) ? { stale: true } : {}),
      }
      if (full) {
        Object.assign(item, {
          detail: r.detail || '', why: r.why || '', evidence: r.evidence, confidence: r.confidence,
          importance: r.importance, emotion: r.emotion, longTerm: !!r.longTerm, visibility: r.visibility,
          supersedes: r.supersedes || '', ...(r.url ? { url: r.url } : {}), ...(r.title ? { title: r.title } : {}),
        })
      } else {
        if (r.detail) item.detail = String(r.detail).slice(0, 180)
        if (r.why) item.why = String(r.why).slice(0, 140)
      }
      item.recallScore = Number((score || 0).toFixed(3))
      if (matched && matched.length) item.matched = matched
      if (maxChars) {
        const len = JSON.stringify(item).length
        if (used + len > maxChars && out.length) { truncated = true; break }
        used += len
      }
      out.push(item)
    }
    return { records: out, truncated }
  }

  /* ── 归档（按状态，不拿排序分做生命周期决定）────────────────────── */
  function archiveStatus() {
    const h = hot()
    const a = archived()
    const sup = supersededSetOf(all())
    return {
      ok: true, hot: h.length, archived: a.length, total: h.length + a.length,
      superseded: [...h, ...a].filter((r) => sup.has(r.id)).length,
      note: '归档不占上下文：默认 recall 不读；要找用 deep=true。',
    }
  }

  function archiveScan({ days = 120 } = {}) {
    const cutDays = Math.max(7, Number(days) || 120)
    const cutoff = Date.now() - cutDays * 86400e3
    const h = hits()
    const keptWarm = []
    const movers = []
    for (const r of hot()) {
      const ts = Date.parse(r.ts) || 0
      if (!ts || ts >= cutoff || r.longTerm || r.pinned === true || r.compressedInto) continue
      const hh = h[r.id]
      const hitsN = Number(hh?.n) || 0
      const lastUsed = Date.parse(hh?.last || '') || 0
      if (hitsN >= 2 && lastUsed >= cutoff) { keptWarm.push({ id: r.id, hits: hitsN, lastUsed: hh.last, gist: r.gist }); continue }
      movers.push(r)
    }
    return movers
  }

  function archiveRun({ days = 120, limit = 0 } = {}) {
    const movers = archiveScan({ days })
    const take = limit > 0 ? movers.slice(0, limit) : movers
    if (!take.length) return { ok: true, moved: 0, note: '没有该归档的（默认 120 天，长期事实 / pinned / 最近回捞 ≥2 次的不动）' }
    const ids = new Set(take.map((r) => r.id))
    const byMonth = new Map()
    for (const r of take) {
      const m = String(r.ts || '').slice(0, 7) || 'unknown'
      if (!byMonth.has(m)) byMonth.set(m, [])
      byMonth.get(m).push(r)
    }
    for (const [m, rows] of byMonth) {
      const f = join(p.archiveDir, `records-${m}.jsonl`)
      const old = readJsonl(f)
      const seen = new Set(old.map((r) => r.id))
      writeJsonl(f, [...old, ...rows.filter((r) => !seen.has(r.id))])
    }
    writeJsonl(p.records, hot().filter((r) => !ids.has(r.id)))
    refreshProjection()
    return { ok: true, moved: take.length, ids: take.map((r) => r.id) }
  }

  function restore(id) {
    const want = String(id || '').trim()
    if (!want) return { ok: false, error: '要给 id' }
    for (const f of archiveFiles()) {
      const rows = readJsonl(f)
      const i = rows.findIndex((r) => r.id === want)
      if (i >= 0) {
        const [row] = rows.splice(i, 1)
        writeJsonl(f, rows)
        writeJsonl(p.records, [...hot(), { ...row, restoredAt: new Date().toISOString() }])
        refreshProjection()
        return { ok: true, restored: want }
      }
    }
    return { ok: false, error: '归档里没有这条' }
  }

  function stats() {
    const h = hot()
    const a = archived()
    const allRows = [...h, ...a]
    const sup = supersededSetOf(allRows)
    const byKind = {}
    for (const r of h) byKind[r.kind || 'note'] = (byKind[r.kind || 'note'] || 0) + 1
    return {
      ok: true, hot: h.length, archived: a.length, total: h.length + a.length,
      longTerm: h.filter((r) => r.longTerm).length,
      factKeys: new Set(h.map((r) => r.factKey).filter(Boolean)).size,
      superseded: allRows.filter((r) => sup.has(r.id)).length,
      byKind,
    }
  }

  /* ── 信念修正：被纠正的那条之上建的判断，要能一起标出来重查 ──────────
   * 学了 Amadeus × Mnemosyne 的「依赖失效传播」：新记录用 derivedFrom 记它建立在哪些 id 上；
   * 被依赖的记录一旦被取代（旧版本 / 显式 supersedes），依赖它的记录标 stale，
   * 但不删不改历史 —— 读的时候标出来，让人（或我）决定要不要重记一条。
   */
  function dependentsOf(id) {
    const want = String(id || '').trim()
    if (!want) return []
    const rows = all({ deep: true })
    const sup = supersededSetOf(rows)
    const byDeps = new Map()
    for (const r of rows) {
      for (const dep of r.derivedFrom || []) {
        if (!byDeps.has(dep)) byDeps.set(dep, [])
        byDeps.get(dep).push(r)
      }
    }
    const out = []
    const seen = new Set()
    const walk = (src, why, depth) => {
      if (depth > 8) return
      for (const r of byDeps.get(src) || []) {
        if (seen.has(r.id)) continue
        seen.add(r.id)
        out.push({ id: r.id, gist: r.gist, kind: r.kind, ts: r.ts, stale: !sup.has(r.id) || sup.has(r.id), via: src, reason: why, depth })
        walk(r.id, why, depth + 1)
      }
    }
    walk(want, 'dependency-superseded', 0)
    return out
  }

  /** 重放体检：把「依赖一条已被取代的旧事实」的活记录挑出来（只读，不改）。 */
  function staleDependents() {
    const rows = all({ deep: true })
    const sup = supersededSetOf(rows)
    const byId = new Map(rows.map((r) => [r.id, r]))
    const out = []
    for (const r of rows) {
      if (r.__archived) continue
      const deps = r.derivedFrom || []
      if (!deps.length) continue
      const dead = deps.filter((d) => sup.has(d) || !byId.has(d))
      if (dead.length && !sup.has(r.id)) {
        out.push({ id: r.id, gist: r.gist, derivedFrom: deps, invalid: dead, note: '它依据的旧记录已被取代或找不到，需要重查' })
      }
    }
    return out
  }

  /* ── 卡片 / 投影 / 索引 / 全量文档 ─────────────────────────────── */
  function writeCard() {
    ensure()
    const h = hot()
    const sup = supersededSetOf(h)
    const live = h.filter((r) => !sup.has(r.id))
    const now = new Date()
    const lines = [`# 记忆卡 · ${now.toISOString().slice(0, 16).replace('T', ' ')}`, '']
    lines.push(`- 热记忆 ${h.length} 条 · 长期事实 ${h.filter((r) => r.longTerm).length} 条 · 归档 ${archived().length} 条`)
    const facts = live.filter((r) => r.longTerm).slice(-20)
    if (facts.length) {
      lines.push('', '## 长期事实')
      for (const r of facts) lines.push(`- ${r.gist}${r.factKey ? `（${r.factKey}）` : ''}`)
    }
    lines.push('', '## 最近')
    for (const r of live.slice(-12).reverse()) lines.push(`- ${String(r.ts).slice(5, 10)} [${r.kind}] ${r.gist}`)
    lines.push('', '> 卡片是快照；细节用 eye_recall。')
    writeFileSync(p.card, lines.join('\n') + '\n', 'utf8')
    return lines.join('\n')
  }
  function readCard() {
    try { return readFileSync(p.card, 'utf8') } catch { return '' }
  }

  /* ── 回执 / 原文回读（学了灵枢的「看到回执才算真的写下去」）───────── */
  const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex')

  /** 回读原文：按编号从热库/归档里取回整条记录，带 sha256（对账用）。 */
  function readRaw(id) {
    const want = String(id || '').trim()
    if (!want) return { ok: false, error: '要给 id' }
    const find = (file, source) => {
      if (!existsSync(file)) return null
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const r = JSON.parse(line)
          if (r?.id === want) return { source, record: r, raw: line, sha256: sha256(line) }
        } catch { /* 坏行跳过 */ }
      }
      return null
    }
    const inHot = find(p.records, 'hot')
    if (inHot) {
      const sup = supersededSetOf(hot())
      const supBy = (() => {
        for (const r of hot()) {
          if (String(r.supersedes || '').split(',').map((x) => x.trim()).includes(want) || r.replacedBy === want) return r.id
        }
        return ''
      })()
      return { ok: true, ...inHot, superseded: sup.has(want), supersededBy: supBy || null }
    }
    for (const f of archiveFiles()) {
      const hit = find(f, `archive:${f.slice(f.lastIndexOf('/') + 1)}`)
      if (hit) return { ok: true, ...hit, archived: true }
    }
    const st = readJsonl(p.staged).find((r) => r?.id === want)
    if (st) return { ok: true, source: 'staged', record: st, raw: JSON.stringify(st), sha256: sha256(JSON.stringify(st)), staged: true }
    return { ok: false, error: '没有这条（热库 / 归档 / 待批里都没有）', id: want }
  }

  /* ── 三把钥匙：写（stage）→ 批准（commit）→ 读（recall）；写的人不能顺手批自己 ── */
  function stage(rec = {}) {
    const gist = String(rec.gist || '').trim()
    if (!gist) return { ok: false, error: 'gist 不能为空' }
    const now = new Date().toISOString()
    const id = `s_${now.replace(/[-:T.Z]/g, '').slice(0, 14)}_${sha1(gist + Math.random()).slice(0, 8)}`
    const row = {
      id, ts: rec.ts || now, stagedAt: now,
      kind: KINDS.includes(rec.kind) ? rec.kind : 'note',
      gist, detail: String(rec.detail || '').trim(), why: String(rec.why || '').trim(),
      tags: Array.isArray(rec.tags) ? rec.tags : String(rec.tags || '').split(/[,，\s]+/).filter(Boolean),
      ...(rec.factKey ? { factKey: String(rec.factKey) } : {}),
      source: String(rec.source || ''), ref: String(rec.ref || ''), url: String(rec.url || ''), title: String(rec.title || ''),
      ...(rec.evidence ? { evidence: String(rec.evidence) } : {}),
      ...(Number.isFinite(Number(rec.importance)) ? { importance: Number(rec.importance) } : {}),
      ...(Number.isFinite(Number(rec.confidence)) ? { confidence: Number(rec.confidence) } : {}),
      ...(rec.longTerm === true ? { longTerm: true } : {}),
      status: 'pending',
    }
    appendJsonl(p.staged, [row])
    const raw = JSON.stringify(row)
    // 回执：写下去马上回读一遍，确认在文件里
    const readBack = readJsonl(p.staged).some((r) => r.id === id)
    return { ok: readBack, id, staged: true, committed: false, receipt: { id, sha256: sha256(raw), committed: false, readBack, at: now }, note: '已进待批层（memory/staged.jsonl）；要 eye_commit action=approve 批准才进主库，召回默认看不到。' }
  }

  function listStaged() {
    return { ok: true, staged: readJsonl(p.staged).filter((r) => r.status !== 'rejected' && r.status !== 'approved') }
  }

  function resolveStaged(id, ok) {
    const want = String(id || '').trim()
    if (!want) return { ok: false, error: '要给 id' }
    const rows = readJsonl(p.staged)
    const i = rows.findIndex((r) => r.id === want && r.status === 'pending')
    if (i < 0) return { ok: false, error: '待批层里没有这条 pending 记录' }
    if (!ok) {
      rows[i] = { ...rows[i], status: 'rejected', rejectedAt: new Date().toISOString() }
      writeJsonl(p.staged, rows)
      return { ok: true, id: want, status: 'rejected' }
    }
    const { id: _sid, stagedAt, status, ...rec } = rows[i]
    const saved = remember(rec) // 进主库（走同一套去重/事实键/回执）
    if (!saved?.ok) return { ok: false, error: saved?.error || '批准写入失败' }
    rows[i] = { ...rows[i], status: 'approved', approvedAt: new Date().toISOString(), committedId: saved.id }
    writeJsonl(p.staged, rows)
    return { ok: true, id: want, status: 'approved', committedId: saved.id, saved }
  }

  /* ── 自愈评分：只读体检（不删不改）───────────────────────────────── */
  function health() {
    const h = hot()
    const allRows = all({ deep: true })
    const byId = new Map(allRows.map((r) => [r.id, r]))
    const issues = []
    let dangling = 0
    for (const r of allRows) {
      for (const sid of String(r.supersedes || '').split(',').map((x) => x.trim()).filter(Boolean)) {
        if (!byId.has(sid)) dangling += 1
      }
    }
    if (dangling) issues.push({ id: 'dangling-supersedes', count: dangling, note: 'supersedes 指向不存在的记录' })
    const seen = new Map()
    let dupFp = 0
    for (const r of h) {
      if (!r.fingerprint) continue
      if (seen.has(r.fingerprint)) dupFp += 1
      seen.set(r.fingerprint, true)
    }
    if (dupFp) issues.push({ id: 'duplicate-fingerprint', count: dupFp, note: '同一 fingerprint 在热库出现多次' })
    const badTs = allRows.filter((r) => !Number.isFinite(Date.parse(r.ts || ''))).length
    if (badTs) issues.push({ id: 'bad-ts', count: badTs, note: 'ts 无法解析' })
    const stateWords = /(还没|未发|待发|待定|进行中|未完成|还没做|尚未|正在)/
    const noKey = h.filter((r) => !r.factKey && stateWords.test(`${r.gist} ${r.detail || ''}`)).length
    if (noKey) issues.push({ id: 'state-without-factKey', count: noKey, note: '状态类的话没带 factKey，过时了不会被自动取代' })
    const stagedPending = readJsonl(p.staged).filter((r) => r.status === 'pending').length
    if (stagedPending) issues.push({ id: 'staged-pending', count: stagedPending, note: '待批层还有记录等批准' })
    const stale = staleDependents()
    if (stale.length) issues.push({ id: 'stale-dependents', count: stale.length, note: '依赖已被取代旧记录的判断，需要重查', items: stale.slice(0, 5) })
    const score = Math.max(0, 100 - Math.min(100, dangling * 5 + dupFp * 10 + badTs * 5 + Math.min(10, noKey * 0.2) + stagedPending * 2 + stale.length * 3))
    return { ok: true, score, issues, counts: { hot: h.length, archived: allRows.length - h.length, stagedPending, dangling, dupFp, badTs, noKey, stale: stale.length } }
  }

  /** 紧凑索引：memory/index.jsonl（全量目录，含归档）+ memory/index.md（人看的） */
  function buildIndex() {
    ensure()
    const rows = all({ deep: true })
    const hotCount = rows.filter((r) => !r.__archived).length
    const entries = rows
      .slice()
      .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')))
      .map((r) => ({
        id: r.id, ts: r.ts, kind: r.kind, gist: String(r.gist || '').slice(0, 120),
        tags: r.tags || [], ...(r.factKey ? { factKey: r.factKey } : {}),
        file: r.__archived ? 'archive' : 'hot',
      }))
    writeJsonl(p.indexJsonl, entries)
    const byKind = {}
    for (const r of rows) byKind[r.kind || 'note'] = (byKind[r.kind || 'note'] || 0) + 1
    const md = [
      '# 记忆索引',
      '',
      `- 共 ${rows.length} 条 · 热 ${hotCount} · 归档 ${rows.length - hotCount}`,
      `- 分类：${Object.entries(byKind).map(([k, n]) => `${k} ${n}`).join(' · ')}`,
      '',
      '## 最近 20 条',
      ...entries.slice(0, 20).map((e) => `- ${String(e.ts).slice(0, 16).replace('T', ' ')} [${e.kind}] ${e.gist}`),
      '',
      '> 目录在 memory/index.jsonl；全文版用 eye_memory_doc；细节用 eye_recall。',
      '',
    ].join('\n')
    writeFileSync(p.indexMd, md, 'utf8')
    return { ok: true, total: rows.length, hot: hotCount, archived: rows.length - hotCount, jsonl: p.indexJsonl, markdown: p.indexMd }
  }

  function memoryDoc() {
    return { ok: true, markdown: memoryFullMarkdown({ memoryDir: p.memoryDir }) }
  }

  api = {
    home, paths: p, hot, archived, all, remember, recall, archiveStatus, archiveScan, archiveRun, restore,
    stats, writeCard, readCard, buildIndex, memoryDoc, refreshProjection, logActivation, hits, supersededSetOf,
    readRaw, stage, listStaged, approveStaged: (id) => resolveStaged(id, true), rejectStaged: (id) => resolveStaged(id, false), health,
    dependentsOf, staleDependents,
  }
  return api
}
