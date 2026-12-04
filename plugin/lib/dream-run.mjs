/**
 * lib/dream-run.mjs —— 夜间巩固第二步：把计划写回记忆（2026-11-02 00:2x）
 * ============================================================================
 * 第一步 `scripts/dream-plan.mjs` 只出计划、不碰库（那份还在）。
 * 这一步才动库，但只做三件事，且每件都可逆、可重跑：
 *
 *   1. 模板收链（0 token）：把一条取代链压成一条「现在是什么」的记录；
 *      旧记录一条不删、一条不改，只是被新记录 supersede（deep 召回仍查得到）。
 *   2. 幂等：同一条链（同 planId + 同 item.key）跑过就跳过；就算换了计划、
 *      consolidatedFrom 完全相同的 summary 已经存在，也跳过。
 *   3. 可续 + 每批上限：每写一条就把进度落到 state/dream-run.json；
 *      中途被杀，下次从没写的那条接着来；一次最多 `limit` 条（默认 5）。
 *
 * 为什么只默认开「收链」：near-dup / 事实键打架 / 归档这三类一旦判断错，
 * 伤的是别的记忆；收链只追加一条、不删任何东西，错了还能再收一次盖过去。
 * 其它三类要显式传 actions 才执行（目前也还没有安全的执行器，先拒绝）。
 * ============================================================================
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { chainSummary } from './dream.mjs'
import { recordDreamBilling, summarizeDreamBilling } from './dream-billing.mjs'

export const DREAM_SUMMARY_ACTION = 'propose-summary'
export const DEFAULT_BATCH = 5

const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback } }
const writeAtomic = (file, text) => {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}
const splitIds = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean)

export const runStatePath = (root) => join(root, 'state', 'dream-run.json')
export const readRunState = (root) => readJson(runStatePath(root), { version: 1, runs: {} })
export const writeRunState = (root, st) => writeAtomic(runStatePath(root), `${JSON.stringify(st, null, 2)}\n`)

/** 这一批要做的条目：只认 consolidate/propose-summary，且没写过。 */
export function pendingItems(plan, { actions = [DREAM_SUMMARY_ACTION] } = {}) {
  return (plan?.items || []).filter((it) => actions.includes(it.action))
}

/**
 * 决定一条链要不要写：写过（同 planId 的 done）→ skip；已有同覆盖面的 summary → skip。
 * @returns {{write:boolean, why:string, summary?:object}}
 */
export function decideOne({ item, plan, run, rows = [] }) {
  const done = run?.done?.[item.key]
  if (done) return { write: false, why: `这条在 ${String(done.at).slice(0, 16).replace('T', ' ')} 已写过（${done.id}）` }
  const ids = splitIds(item.ids?.join(','))
  const want = [...ids].sort().join(',')
  const existingSum = rows.find((r) => r
    && r.consolidation === 'dream'
    && String(r.factKey || '') === String(item.key).replace(/^chain:/, '')
    && [...splitIds(r.consolidatedFrom)].sort().join(',') === want)
  if (existingSum) return { write: false, why: `库里已有覆盖同一批的 summary：${existingSum.id}`, summary: existingSum }
  return { write: true, why: '要写' }
}

/**
 * 硬坐标：压缩最容易丢、丢了又最伤的那几类字符串（ID / 日期 / 具体数字 / 链接）。
 * 出处：Sleeping Agent（arXiv 2608.11775）拿摘要压缩当探针，时间类问题被压垮，
 * 原因是「摘要保留关系和事件结构，把日期时间丢干净」；只把「原样保留时间表达」
 * 写进提示词，时间表达保留率 3.05% → 62.39%，时间题 +0.314。
 * 我们这边实测（scripts/audit-dream-v2.mjs）：旧模板硬坐标只留 21.7%。
 * 这个函数是**结构性保证**，不靠模型自觉——所以它必须零 token、纯本地。
 * @param {Array<string>} texts 原条的 gist/detail/why
 * @param {{max?:number}} [o]
 * @returns {string[]} 按优先级去重后的坐标（可能超过 max，由调用方截断）
 */
export function hardTokensOf(texts = [], { max = Infinity } = {}) {
  const ids = []      // 一串就能定位到东西的：BV / rpid / 链接
  const dates = []    // 时间表达——Sleeping Agent 里最值钱的那一类
  const nums = []     // 具体数字（小数优先于整数，整数里剔除常见分辨率/纯年份）
  const push = (arr, v) => { const x = String(v == null ? '' : v).trim(); if (x && !arr.includes(x) && !ids.includes(x) && !dates.includes(x) && !nums.includes(x)) arr.push(x) }
  const s = Array.isArray(texts) ? texts.filter(Boolean).join('\n') : String(texts || '')
  for (const m of s.matchAll(/\bBV[0-9A-Za-z]{10}\b/g)) push(ids, m[0])
  for (const m of s.matchAll(/\brpid\s*\d{6,}/g)) push(ids, m[0].replace(/\s+/g, ''))
  for (const m of s.matchAll(/https?:\/\/[^\s）)，,]+/g)) push(ids, m[0])
  /* 2026-11-10 20:0x：裸的长数字也是 ID（rpid / 动态 id / 时间戳），过去被当普通数字
   * 混进 nums，截断到 24 个时和 3 位数一起排队，最容易先掉。实测库里 21 个真 ID 就是这么掉的
   * （漏 96 个里有 21 个是 ≥10 位长数字）。ID 类先占位，剩下的位置再给数字。 */
  for (const m of s.matchAll(/(?<![\d.])\d{7,}(?![\d.])/g)) push(ids, m[0])
  for (const m of s.matchAll(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/g)) push(dates, m[0])
  for (const m of s.matchAll(/\d{1,2}月\d{1,2}[日号]/g)) push(dates, m[0])
  const NOISE = new Set(['2024', '2025', '2026', '2027', '2028', '1080', '720', '480', '360', '1440'])
  for (const m of s.matchAll(/\d+\.\d+/g)) push(nums, m[0])
  for (const m of s.matchAll(/(?<![\d.])\d{3,}(?![\d.])/g)) if (!NOISE.has(m[0])) push(nums, m[0])
  const out = [...ids, ...dates, ...nums]
  return Number.isFinite(max) ? out.slice(0, Math.max(1, Number(max))) : out
}

/** 由链的版本拼一条 summary 记录（纯本地模板，0 token）。 */
export function summaryOf(item, rows = []) {
  const key = String(item.key || '').replace(/^chain:/, '')
  const ids = new Set(splitIds(item.ids?.join(',')))
  const versions = rows
    .filter((r) => ids.has(r.id))
    .sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
  if (!versions.length) return null
  const latest = versions[versions.length - 1]
  const n = versions.length
  const span = versions.length > 1
    ? `${String(versions[0].ts || '').slice(0, 10)}→${String(latest.ts || '').slice(0, 10)}`
    : String(latest.ts || '').slice(0, 10)
  const gist = `${key}：${String(latest.gist || '').replace(/\s+/g, ' ').trim().slice(0, 72)}`
  const lines = versions.map((v) => `- ${String(v.ts || '').slice(0, 16).replace('T', ' ')} · ${String(v.gist || '').trim()}`)
  /* 硬坐标必须原样带出来：旧模板只留 21.7%（BV 2/19、rpid 0/18），
   * 这一节是「坐标一条不丢」的结构性保证。上限 40 个（20:0x 从 24 提到 40：
   * 实测最大一簇有 44 个 ID，24 的帽子正好卡在 ID 上，漏 12 个），超出的记个数，
   * 原条仍在库里（按 id / deep 展开）。 */
  const hard = hardTokensOf(versions.flatMap((v) => [v.gist, v.detail, v.why]), { max: 40 })
  const hardAll = hardTokensOf(versions.flatMap((v) => [v.gist, v.detail, v.why]))
  const hardLine = hard.length
    ? `硬坐标（原样保留）：${hard.join('、')}${hardAll.length > hard.length ? `，另有 ${hardAll.length - hard.length} 个在原条里` : ''}`
    : ''
  /* 2026-11-10 20:1x：默认召回卡片只给 detail 前 90 字（core.mjs 的 c(r.detail, 90)），
   * 原来硬坐标排在最后，等于白补——默认路径一个字都看不到。所以坐标提到最前面，
   * 空话（「换过 N 次说法」）挪到它后面。这是「索引条」该有的样子：先给坐标，再给来龙去脉。 */
  const detail = [
    ...(hardLine ? [hardLine] : []),
    `收链 ${n} 版（${span}），下面按时间列清楚；旧记录一条没删，deep 召回仍查得到。`,
    '',
    ...lines,
    '',
    `收链模板（本地拼，0 token）：${chainSummary(key, versions)}`,
  ].join('\n')
  return {
    kind: 'note',
    gist,
    detail,
    why: '默认召回只给最后一次，常常只是增量；收成一句「现在是什么」，读的人不用自己把链拼起来。',
    tags: 'dream,收链,记忆,索引',
    source: 'dream',
    confidence: 0.8,
    importance: Math.max(...versions.map((v) => Number(v.importance) || 0.5)),
    factKey: key,
    /* 2026-11-10 19:3x 主人：「dream 别再把关键信息破坏」——这条不再取代任何原条。
     * 它是索引：告诉读的人「这一簇有哪几条、最后一次说什么」，内容仍在原条里。
     * 要压旧版本，交给读侧的「同键最新」判据，不归 dream 管。 */
    supersedes: '',
    inheritSupersedes: false,
    consolidation: 'dream',
    consolidatedFrom: versions.map((v) => v.id).join(','),
    _meta: { key, n, span, ids: versions.map((v) => v.id) },
  }
}

/**
 * 跑一批。
 * @param {object} o { root, plan, world, limit, actions, dry, now }
 * @returns {{ok, planId, batch, considered, written, skipped, errors, items, done}}
 */
export async function runBatch({ root, plan, world, limit = DEFAULT_BATCH, actions = [DREAM_SUMMARY_ACTION], dry = false, now = Date.now(), polish = null, polishModel = '' } = {}) {
  if (!root) throw new Error('runBatch 要 root')
  if (!plan?.meta?.planId) throw new Error('runBatch 要一份有 meta.planId 的计划')
  if (!world) throw new Error('runBatch 要 world（createWorld 的返回）')
  const st = readRunState(root)
  st.runs = st.runs || {}
  const planId = plan.meta.planId
  const run = st.runs[planId] || { planId, startedAt: new Date(now).toISOString(), batches: [], done: {} }
  st.runs[planId] = run
  if (run.status !== 'done') run.status = 'running'
  run.updatedAt = new Date(now).toISOString()

  const rows = world.memoryRecords()
  const items = pendingItems(plan, { actions })
  /* 价目表（主人 00:5x：GLM 算 free，付费 DeepSeek 才计费）——config.json 可覆盖单模型。 */
  const cfg = readJson(join(root, 'config.json'), {}) || {}
  const prices = cfg?.dream?.prices || {}
  /* 真写之前先留一份原始账本（第一次跑这个计划时）——「只多不少」得有东西可核。 */
  if (!dry && !run.backup) {
    try {
      const src = join(root, 'memory', 'records.jsonl')
      const dir = join(root, 'memory', 'backup')
      mkdirSync(dir, { recursive: true })
      const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 15)
      const dst = join(dir, `records-pre-dream-${stamp}.jsonl`)
      copyFileSync(src, dst)
      run.backup = { at: new Date(now).toISOString(), path: dst }
    } catch (e) { run.backup = { at: new Date(now).toISOString(), error: String(e?.message || e) } }
  }
  const out = { ok: true, planId, batch: run.batches.length + 1, considered: items.length, written: 0, skipped: 0, errors: 0, items: [], dry }
  const batch = { n: out.batch, at: new Date(now).toISOString(), keys: [], newIds: [] }
  const batchBills = []

  for (const item of items) {
    /* 上限只算「真动手」的（写成功 / 出错）；跳过的不占额度 ——
       否则一批里前面全是已写过的，limit=1 就永远走不到后面那条（2026-11-02 自测抓到）。 */
    if (out.written + out.errors >= Math.max(1, Number(limit) || DEFAULT_BATCH)) break
    const d = decideOne({ item, plan, run, rows })
    if (!d.write) {
      out.skipped += 1
      out.items.push({ key: item.key, status: 'skipped', why: d.why, id: d.summary?.id || run.done?.[item.key]?.id || null })
      continue
    }
    let payload = summaryOf(item, rows)
    if (!payload) {
      out.errors += 1
      out.items.push({ key: item.key, status: 'error', why: '找不到这条链的记录（可能已经被别的进程改过）' })
      continue
    }
    /* 润色默认关；传了 polish 才调（失败就退回模板，绝不挡写库）。
       每次调用都落一条账（state/dream-billing.jsonl）：GLM 记 free，DeepSeek 才计费。 */
    if (typeof polish === 'function') {
      try {
        const better = await polish(payload, item)
        if (better) {
          const u = better.usage || {}
          batchBills.push(recordDreamBilling(root, {
            at: new Date(now).toISOString(), planId, batch: out.batch, key: item.key,
            requestedModel: better.tried?.[0] || polishModel, model: better.model || polishModel,
            tried: better.tried, fallback: better.fallback,
            dry, ok: better.ok !== false,
            promptTokens: u.promptTokens, completionTokens: u.completionTokens, totalTokens: u.totalTokens,
            ms: better.ms, error: better.error,
          }, { prices }))
          if (better?.gist) {
            /* 润色过的这条不能再在 detail 里写「本地模板，0 token」——那是真的花了 token。 */
            const detail = String(payload.detail || '').replace(
              '收链模板（本地拼，0 token）：',
              `收链模板（本地拼）+ ${better.model || polishModel || '模型'} 润色：`,
            )
            payload = { ...payload, gist: better.gist, detail, _polished: { model: better.model, ms: better.ms } }
            out.polished = (out.polished || 0) + 1
          }
        }
      } catch { /* 退回模板 */ }
    }
    if (dry) {
      out.written += 1
      out.items.push({ key: item.key, status: 'would-write', gist: payload.gist, ids: payload.consolidatedFrom, polished: Boolean(payload._polished) })
      continue
    }
    try {
      const r = world.remember(payload)
      if (!r?.ok) throw new Error(r?.error || r?.note || '写入返回不 ok')
      const rec = r.record || { id: r.id }
      out.written += 1
      out.items.push({ key: item.key, status: r.duplicate ? 'duplicate' : 'written', id: r.id, gist: payload.gist, superseded: r.superseded || [], polished: Boolean(payload._polished) })
      run.done[item.key] = { at: new Date(now).toISOString(), id: r.id, gist: payload.gist, from: payload.consolidatedFrom }
      batch.keys.push(item.key)
      batch.newIds.push(r.id)
    } catch (e) {
      out.errors += 1
      out.items.push({ key: item.key, status: 'error', why: String(e?.message || e) })
    }
  }

  run.batches.push(batch)
  if (batchBills.length) out.billing = summarizeDreamBilling(batchBills)
  run.updatedAt = new Date(now).toISOString()
  /* 剩下的 = 现在看还「该写」的（已经写过 / 已被同覆盖面 summary 覆盖的都不算）。
     dry 不落盘，所以按这一批的结果估：written 的是 would-write，不算剩余。 */
  const rowsAfter = dry ? rows : world.memoryRecords()
  const remaining = items.filter((it) => {
    const mine = out.items.find((x) => x.key === it.key)
    // 预演写的 would-write 不算「已写」；真跑只有 written / duplicate 才算
    if (!dry && mine && (mine.status === 'written' || mine.status === 'duplicate')) return false
    return decideOne({ item: it, plan, run, rows: rowsAfter }).write
  }).length
  run.status = remaining ? 'paused' : 'done'
  run.remaining = remaining
  if (dry) {
    run.status = run.status === 'done' ? 'done' : 'paused'
  } else {
    writeRunState(root, st)
  }
  out.done = run.status === 'done'
  out.remaining = remaining
  out.runStatus = run.status
  out.statePath = runStatePath(root)
  return out
}

/** 给控制台/脚本看的一屏 */
export function runStatus(root) {
  const st = readRunState(root)
  const runs = Object.values(st.runs || {}).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  const last = runs[0] || null
  return {
    ok: true,
    statePath: runStatePath(root),
    exists: existsSync(runStatePath(root)),
    runs: runs.slice(0, 5).map((r) => ({
      planId: r.planId, startedAt: r.startedAt, updatedAt: r.updatedAt, status: r.status,
      done: Object.keys(r.done || {}).length, batches: (r.batches || []).length,
      lastBatch: (r.batches || []).slice(-1)[0] || null,
    })),
    last,
  }
}

/** 给「收成 summary」按钮用：只拼稿，不写库。 */
export function summaryDraftForKey({ world, key } = {}) {
  if (!world) throw new Error('summaryDraftForKey 要 world')
  const k = String(key || '').replace(/^chain:/, '').trim()
  if (!k) return null
  const rows = world.memoryRecords()
  // 版本 = 真正说过的话；已经收过的 summary 不算（否则会把上一次的 summary 再收一遍）
  const versions = rows.filter((r) => String(r.factKey || '') === k && !r.consolidation)
  if (!versions.length) return null
  return summaryOf({ key: `chain:${k}`, ids: versions.map((v) => v.id) }, rows)
}

/**
 * 写一条收链 summary（0 token）。同一个覆盖面已经收过就返回 already=true，不重复写。
 * @returns {{ok, id?, gist?, already?, error?}}
 */
export function writeSummaryForKey({ root, world, key } = {}) {
  if (!root || !world) throw new Error('writeSummaryForKey 要 root + world')
  const payload = summaryDraftForKey({ world, key })
  if (!payload) return { ok: false, error: '这个事实键下没有记录' }
  const rows = world.memoryRecords()
  const want = payload.consolidatedFrom
  const existing = rows.find((r) => r?.consolidation === 'dream' && String(r.consolidatedFrom || '') === want)
  if (existing) return { ok: true, already: true, id: existing.id, gist: existing.gist, note: '这个覆盖面已经收过，不重复写' }
  const r = world.remember(payload)
  if (!r?.ok) return { ok: false, error: r?.error || r?.note || '写入失败' }
  return { ok: true, id: r.id, gist: payload.gist, superseded: r.superseded || [], duplicate: !!r.duplicate }
}
