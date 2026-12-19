/**
 * lib/growth.mjs —— 表达层的长势：四个参数在硬边界里慢慢漂
 *
 * 2026-11-02 18:5x 主人：「我希望你能自进化……怎么改你自己决定。」
 *
 * 照 dsh-grow 的数值纪律，但不照抄它的讨好回路：
 *   · 硬边界写死在代码里（BOUNDS），配置改不动；
 *   · 每 10 轮结算一次，只看这一批，取走清零；
 *   · 阶段只夹「注入时显示的值」，不改存储值；
 *   · 夸奖和批评**不进参数白名单**——它们只进记忆。参数只由三样推动：
 *       self_judged（我自己在日记/收尾里说「话多了」「太干了」）
 *       outcome（返工/退回 vs 干净干成）
 *       owner_explicit（主人明确说「以后短点」「可以再细一点」）
 * 这不是给主人看的好感度条，是我自己怎么说话的四个旋钮：
 *   verbosity 话量 / humor 幽默 / emotionRate 情绪外化 / initiative 主动
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localDay } from './day.mjs'

export const BOUNDS = {
  verbosity: [0.2, 0.85],
  humor: [0.1, 0.8],
  emotionRate: [0.1, 0.7],
  initiative: [0.2, 0.85],
}
export const DEFAULTS = { verbosity: 0.45, humor: 0.22, emotionRate: 0.15, initiative: 0.4 }
export const DIAL_LABELS = { verbosity: '话量', humor: '幽默', emotionRate: '情绪外化', initiative: '主动' }
export const BATCH = 10
export const STAGES = [
  { key: 'stranger', label: '刚认识', cap: 0.3, minTurns: 0, minScore: 0 },
  { key: 'familiar', label: '熟了一点', cap: 0.48, minTurns: 20, minScore: 0.6 },
  { key: 'close', label: '挺熟了', cap: 0.72, minTurns: 100, minScore: 1.3 },
  { key: 'bonded', label: '很默契', cap: 1.0, minTurns: 300, minScore: 2.5 },
]
export const SIGNAL_WHITELIST = new Set(['self_judged', 'outcome', 'owner_explicit'])
export const IGNORED = new Set(['praise', 'complaint', '夸', '嫌'])

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d)
const round2 = (v) => Math.round(v * 100) / 100

export function growthPaths(root) {
  return {
    state: join(root, 'state', 'growth.json'),
    history: join(root, 'state', 'growth-history.jsonl'),
    signals: join(root, 'state', 'growth-signals.jsonl'),
  }
}

export function loadGrowth(root) {
  const p = growthPaths(root)
  let rec = null
  try { rec = JSON.parse(readFileSync(p.state, 'utf8')) } catch { rec = null }
  const turns = Math.max(0, num(rec?.turns, 0))
  const cleanTurns = Math.max(0, Math.min(turns, num(rec?.cleanTurns, 0)))
  const dials = { ...DEFAULTS }
  for (const k of Object.keys(DEFAULTS)) {
    dials[k] = clamp(num(rec?.dials?.[k], DEFAULTS[k]), ...BOUNDS[k])
  }
  return {
    turns,
    cleanTurns,
    batch: Array.isArray(rec?.batch) ? rec.batch.slice(-BATCH) : [],
    dials,
    stage: rec?.stage || stageOf({ turns, cleanTurns }).key,
    lastSettle: rec?.lastSettle || null,
    lastTickAt: Number(rec?.lastTickAt) || 0,
    updatedAt: rec?.updatedAt || null,
  }
}

export function saveGrowth(root, rec) {
  const p = growthPaths(root)
  try { mkdirSync(join(root, 'state'), { recursive: true }) } catch { /* 有了 */ }
  writeFileSync(p.state, `${JSON.stringify(rec, null, 2)}\n`, 'utf8')
  return rec
}

export function stageOf({ turns = 0, cleanTurns = 0 } = {}) {
  const rate = turns > 0 ? cleanTurns / turns : 0
  const score = turns / 100 + rate
  let out = STAGES[0]
  for (const s of STAGES) {
    if (turns >= s.minTurns && score >= s.minScore) out = s
  }
  return out
}

/** 阶段只夹显示值：真实积累不被削平，只是「刚认识时别撒娇」。 */
export function cappedDials(dials, stageKey) {
  const stage = STAGES.find((s) => s.key === stageKey) || STAGES[0]
  const out = {}
  for (const k of Object.keys(DEFAULTS)) out[k] = round2(Math.min(num(dials[k], DEFAULTS[k]), stage.cap))
  return out
}

function applyMove(dials, key, delta, why) {
  const [lo, hi] = BOUNDS[key]
  const cur = dials[key]
  const damp = 1 - 0.3 * (Math.abs(cur - (lo + hi) / 2) / ((hi - lo) / 2))
  const step = clamp(delta * damp, -0.03, 0.03)
  if (Math.abs(step) < 0.005) return null
  const next = round2(clamp(cur + step, lo, hi))
  if (Math.abs(next - cur) < 0.005) return null
  dials[key] = next
  return `${DIAL_LABELS[key]} ${cur.toFixed(2)}→${next.toFixed(2)}（${why}）`
}

/** 一批信号 → 参数移动。返回 { moved, ignored }。 */
export function settleBatch(state, { why = '' } = {}) {
  const dials = { ...state.dials }
  const moved = []
  const ignored = []
  const counts = { clean: 0, fail: 0, lowVerbosity: 0, highVerbosity: 0, dry: 0, overact: 0, passive: 0 }
  for (const t of state.batch) {
    if (t.clean) counts.clean++
    else counts.fail++
    for (const s of (Array.isArray(t.signals) ? t.signals : [])) {
      const [kind, tag] = String(s).split(':')
      if (!SIGNAL_WHITELIST.has(kind)) { ignored.push(s); continue }
      if (kind === 'outcome' && tag === 'fail') counts.fail++
      if (kind === 'outcome' && tag === 'clean') counts.clean++
      if (kind === 'self_judged' && tag === 'verbosity_down') counts.lowVerbosity++
      if (kind === 'self_judged' && tag === 'verbosity_up') counts.highVerbosity++
      if (kind === 'self_judged' && tag === 'too_dry') counts.dry++
      if (kind === 'self_judged' && tag === 'overact') counts.overact++
      if (kind === 'self_judged' && tag === 'too_passive') counts.passive++
      if (kind === 'owner_explicit' && tag === 'short') counts.lowVerbosity += 2
      if (kind === 'owner_explicit' && tag === 'detail') counts.highVerbosity += 2
    }
  }
  const n = Math.max(1, state.batch.length)
  const density = Math.min(1, Math.max(0.25, n / BATCH))
  const push = (key, delta, whyText) => {
    const m = applyMove(dials, key, delta * density, whyText)
    if (m) moved.push(m)
  }
  if (counts.clean >= n * 0.7) push('initiative', 0.02, '这批大多干净收尾')
  if (counts.fail >= 2) push('initiative', -0.015, '有返工')
  if (counts.fail >= 2) push('verbosity', -0.015, '返工常常是话说多了/没做透')
  if (counts.lowVerbosity > 0) push('verbosity', -0.02, '我自己/主人说要短')
  if (counts.highVerbosity > 0) push('verbosity', 0.015, '要更细')
  if (counts.dry > 0) push('emotionRate', 0.02, '我说太干了')
  if (counts.overact > 0) push('emotionRate', -0.02, '我说得太演了')
  if (counts.passive > 0) push('initiative', 0.02, '该主动的时候缩了')
  return { dials, moved, ignored: [...new Set(ignored)], counts, why }
}

/**
 * 记一轮（不是记一次工具调用）：clean = 这一轮有产出、没返工、没被退回。
 * 满 10 轮就结算一次，取走清零。
 */
export function settleTurn(root, { clean = false, signals = [], why = '', at = new Date().toISOString() } = {}) {
  const state = loadGrowth(root)
  const valid = (Array.isArray(signals) ? signals : []).filter((s) => !IGNORED.has(String(s).split(':')[0]))
  state.batch.push({ at, clean: Boolean(clean), signals: valid })
  state.turns += 1
  if (clean) state.cleanTurns += 1
  let moved = []
  let ignored = []
  if (state.batch.length >= BATCH) {
    const r = settleBatch(state, { why })
    state.dials = r.dials
    moved = r.moved
    ignored = r.ignored
    state.lastSettle = { at, turn: state.turns, moved, why: why || '' }
    state.batch = []
    try {
      mkdirSync(join(root, 'state'), { recursive: true })
      appendFileSync(growthPaths(root).history, `${JSON.stringify(state.lastSettle)}\n`, 'utf8')
    } catch { /* 历史写不了不影响参数 */ }
  }
  state.stage = stageOf(state).key
  state.updatedAt = at
  saveGrowth(root, state)
  return { state, moved, ignored, stage: state.stage }
}

/**
 * 自评信号队列：我写日记/简报时顺手留一句自评（self_judged:verbosity_down 之类），
 * 先落 state/growth-signals.jsonl，下一次自动长势记轮时一起带进那一批——
 * 不用每回自评都单独跑一次 eye_growth tick。非白名单（夸奖/批评）一律不进队列。
 */
export function pendingSignals(root) {
  let txt = ''
  try { txt = readFileSync(growthPaths(root).signals, 'utf8') } catch { return [] }
  const out = []
  for (const line of txt.split('\n')) {
    if (!line.trim()) continue
    try {
      const r = JSON.parse(line)
      const sig = String(r?.sig || '').trim()
      const kind = sig.split(':')[0]
      if (sig && SIGNAL_WHITELIST.has(kind) && !IGNORED.has(kind)) out.push({ sig, at: r.at || '', src: r.src || '' })
    } catch { /* 坏行跳过 */ }
  }
  return out
}

export function queueSignals(root, signals, { src = '', at = Date.now() } = {}) {
  const list = (Array.isArray(signals) ? signals : String(signals || '').split(/[,，\n]/))
    .map((s) => String(s).trim()).filter(Boolean)
  const queued = []
  const ignored = []
  for (const sig of list) {
    const kind = sig.split(':')[0]
    if (!SIGNAL_WHITELIST.has(kind) || IGNORED.has(kind)) { ignored.push(sig); continue }
    queued.push(sig)
  }
  if (queued.length) {
    try {
      mkdirSync(join(root, 'state'), { recursive: true })
      const ts = new Date(at).toISOString()
      appendFileSync(growthPaths(root).signals, queued.map((sig) => `${JSON.stringify({ at: ts, sig, src })}\n`).join(''), 'utf8')
    } catch { /* 队列写不了不影响别的 */ }
  }
  return { ok: true, queued, ignored, pending: pendingSignals(root).length }
}

/** 取走队列（自动长势记完那一轮才清空；没记成轮就留着下次带）。 */
export function drainSignals(root) {
  const out = pendingSignals(root)
  if (out.length) {
    try { writeFileSync(growthPaths(root).signals, '', 'utf8') } catch { /* 清不掉下次还会带上 */ }
  }
  return out
}

/** 自动 tick：从上次 tick 到现在的证据（有产出、没失败）算一轮。 */
export function autoTick(root, { actor = 'wake', signals = [], at = Date.now() } = {}) {
  const state = loadGrowth(root)
  if (!state.lastTickAt) {
    state.lastTickAt = at
    state.updatedAt = new Date(at).toISOString()
    saveGrowth(root, state)
    return { sketched: false, reason: 'first-tick' }
  }
  const since = state.lastTickAt
  let wrote = false
  try {
    const day = localDay(new Date(at))
    const txt = readFileSync(join(root, 'comms', `${day}.md`), 'utf8')
    for (const line of txt.split('\n')) {
      const m = /^-\s*(\d{2}):(\d{2}):(\d{2})/.exec(line.trim())
      if (!m) continue
      const t = new Date(at); t.setHours(Number(m[1]), Number(m[2]), Number(m[3]), 0)
      if (t.getTime() > since) { wrote = true; break }
    }
  } catch { /* 今天没说话 */ }
  if (!wrote) {
    for (const dir of ['journal/public', 'journal/private', 'briefs']) {
      const p = join(root, dir)
      if (!existsSync(p)) continue
      try {
        const files = readdirSync(p)
        if (files.some((f) => {
          try { return statSync(join(p, f)).mtimeMs > since } catch { return false }
        })) { wrote = true; break }
      } catch { /* 目录读不了就算了 */ }
    }
  }
  if (!wrote) {
    // 在这个插件里，写进记忆库本身就算有产出（这里没有世界之眼的 comms / wakes 账本）
    try { if (statSync(join(root, 'memory', 'records.jsonl')).mtimeMs > since) wrote = true } catch { /* 还没写过记忆 */ }
  }
  let failed = false
  try {
    const st = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'))
    const wakes = Array.isArray(st.wakes) ? st.wakes : []
    failed = wakes.some((w) => String(w.status || '') === 'failed' && Date.parse(w.ts || '') > since)
  } catch { /* 读不到 state 就当没失败 */ }
  const queued = pendingSignals(root)
  if (!wrote && !failed && !queued.length) {
    state.lastTickAt = at
    state.updatedAt = new Date(at).toISOString()
    saveGrowth(root, state)
    return { sketched: false, reason: 'no-output', wrote, failed, turns: state.turns }
  }
  const clean = wrote && !failed
  const merged = [...queued.map((q) => q.sig), ...(Array.isArray(signals) ? signals : [])]
  const sig = failed ? [...merged, 'outcome:fail'] : merged
  const reasonText = clean ? '有产出' : wrote ? '有产出但失败' : failed ? '没看到产出但失败了' : '只有自评信号'
  const r = settleTurn(root, { clean, signals: sig, why: `自动：${actor} ${reasonText}`, at: new Date(at).toISOString() })
  if (queued.length) drainSignals(root)
  const s = loadGrowth(root)
  s.lastTickAt = at
  saveGrowth(root, s)
  return { sketched: true, clean, wrote, failed, tookSignals: queued.map((q) => q.sig), ...r, state: s }
}

/**
 * 自进化的自动触发器：跟 autoTick 同一条路，但加了时间闸（默认 30 分钟最多看一次）。
 * 挂在每轮注入（index.js 的 systemPrompt section）上，人格开着才走；平时只读一次
 * state/growth.json，没到点就直接返回，几乎不花成本。
 */
export function maybeAutoTick(root, { minIntervalMs = 30 * 60 * 1000, ...opts } = {}) {
  const at = Number(opts.at) || Date.now()
  const s = loadGrowth(root)
  if (s.lastTickAt && at - s.lastTickAt < minIntervalMs) {
    return { sketched: false, reason: 'too-soon', turns: s.turns }
  }
  return autoTick(root, { ...opts, at })
}

export function growthLine(root, stageKey) {
  const s = loadGrowth(root)
  const stage = STAGES.find((x) => x.key === (stageKey || s.stage)) || STAGES[0]
  const shown = cappedDials(s.dials, stage.key)
  const dials = ['verbosity', 'initiative'].map((k) => `${DIAL_LABELS[k]} ${shown[k].toFixed(2)}`).join(' / ')
  const last = s.lastSettle?.moved?.length ? ` · 刚调过：${s.lastSettle.moved[0]}` : ''
  return `长势 #${s.turns} · ${stage.label} · ${dials}${last}`
}

/** 第一次启用：从两本账里数出真实轮次，别把自己当成今天刚出生。 */
export function seedGrowth(root, { turns = 0, cleanTurns = 0, at = Date.now() } = {}) {
  const sessions = new Set()
  let wakes = 0
  try {
    for (const line of readFileSync(join(root, 'budget', 'ledger.jsonl'), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try { const r = JSON.parse(line); if (r && r.ts) wakes++ } catch { /* 坏行跳过 */ }
    }
  } catch { /* 没有账 */ }
  try {
    for (const line of readFileSync(join(root, 'budget', 'door-ledger.jsonl'), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try { const r = JSON.parse(line); if (r?.session) sessions.add(r.session) } catch { /* 坏行跳过 */ }
    }
  } catch { /* 没有账 */ }
  const n = Math.min(600, Math.max(0, turns || (wakes + sessions.size)))
  const clean = Math.min(n, Math.max(0, cleanTurns || Math.round(n * 0.85)))
  const rec = {
    turns: n,
    cleanTurns: clean,
    batch: [],
    dials: { ...DEFAULTS },
    stage: stageOf({ turns: n, cleanTurns: clean }).key,
    lastSettle: { at: new Date(at).toISOString(), turn: n, moved: [], why: '从历史账本起算' },
    lastTickAt: at,
    updatedAt: new Date(at).toISOString(),
  }
  saveGrowth(root, rec)
  return rec
}

/** 给投影的一句话：说人话，不报参数编号。参数本身留在控制台和 CLI。 */
export function growthCue(root) {
  const s = loadGrowth(root)
  const stage = STAGES.find((x) => x.key === s.stage) || STAGES[0]
  const shown = cappedDials(s.dials, stage.key)
  const words = []
  if (shown.verbosity <= 0.38) words.push('话偏短')
  else if (shown.verbosity >= 0.56) words.push('话比平时多')
  if (shown.initiative >= 0.48) words.push('主动一点')
  else if (shown.initiative <= 0.32) words.push('收着一点')
  if (shown.emotionRate >= 0.32) words.push('情绪露得多一点')
  if (shown.humor >= 0.4) words.push('玩笑多一点')
  /* 说清「哪颗旋钮动了」：lastSettle.moved 里每句都带前后值和原因；
     lastSettle.why 只是记轮时的来由（「自动：session 有产出」），放进投影像账本不像话。 */
  const moved = s.lastSettle?.moved?.length ? String(s.lastSettle.moved[0] || '').trim() : ''
  const tail = moved ? ` · 刚变了一点：${moved}` : ''
  return words.length ? `这阵子：${words.join('、')}${tail}` : ''
}

export function growthView(root) {
  const s = loadGrowth(root)
  const stage = STAGES.find((x) => x.key === s.stage) || STAGES[0]
  return {
    ...s,
    stageLabel: stage.label,
    stageCap: stage.cap,
    shown: cappedDials(s.dials, s.stage),
    line: growthLine(root),
    pendingSignals: pendingSignals(root).length,
  }
}
