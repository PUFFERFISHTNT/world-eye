import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { decisionProgress } from '../../lib/cabin-plans.mjs'
import { cabinNativeEnabled } from '../../lib/cabin-native.mjs'
import { createCabinQueue } from '../../lib/cabin-queue.mjs'
import { DECIDE_MODELS, DECIDE_PARAMS, DECISION_MIN_MS, STEP_TRIGGER } from '../../lib/cabin-strategy.mjs'

// Decision display reads the cabin's receipts, queue and ledger; it never advances the game.
export function createCabinViews({ root, stopped, request }) {
  const readText = (p) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
  const readJson = (p, fallback) => { try { return JSON.parse(readText(p)) } catch { return fallback } }

  function cabinIntentView() {
    const readJ = (p) => { try { return JSON.parse(readText(p)) } catch { return null } }
    const intent = readJ(join(root, 'state', 'cabin-intent.json'))
    const auto = readJ(join(root, 'state', 'cabin-auto.json'))
    const yields = []
    try {
      for (const line of readText(join(root, 'state', 'cabin-yield.jsonl')).split('\n')) {
        const t = line.trim(); if (!t) continue
        try { yields.push(JSON.parse(t)) } catch { /* skip bad line */ }
      }
    } catch { /* 还没有让路记录 */ }
    const fresh = Boolean(intent && Number(intent.at) && Date.now() - Number(intent.at) < Number(intent.ttl || 1800) * 1000)
    return {
      ok: true, at: Date.now(),
      intent: intent ? { ...intent, fresh } : null,
      auto: { enabled: !auto || auto.enabled !== false, at: (auto && auto.at) || null, by: (auto && auto.by) || '' },
      yields: yields.slice(-5),
    }
  }

  let cabinDecisionsCache = { key: '', rows: [] }
  function readCabinDecisions() {
    const file = join(root, 'state', 'cabin-decisions.jsonl')
    try {
      const stat = statSync(file)
      const key = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
      if (key !== cabinDecisionsCache.key) {
        const rows = readText(file).split('\n').flatMap(line => {
          if (!line.trim()) return []
          try {
            const row = JSON.parse(line)
            return row && typeof row === 'object' && !Array.isArray(row) ? [row] : []
          } catch { return [] }
        })
        cabinDecisionsCache = { key, rows }
      }
      return cabinDecisionsCache.rows
    } catch { return [] }
  }

  async function cabinDecisionsView() {
    const offline = stopped()
    const matchRequest = offline ? null : request('/v1/player-matches', undefined, { timeout: 900 })
    const receiptsRequest = offline ? null : request('/v1/events?type=task', undefined, { timeout: 900 })
    const statusRequest = offline ? null : request('/v1/status', undefined, { timeout: 1200 })
    const pad = (n) => String(n).padStart(2, '0')
    const d = new Date()
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    /* 2026-11-12 00:3x：以前用 pgrep -f 子串匹配，QQ 会话那条超长命令行里提到
       「world-life.mjs」也算它「在跑」——面板就报了个假 PID。现在只认「node 跑这个脚本」：
       第一个参数是 node，后面某个参数的文件名正好等于脚本名。 */
    const alive = (script) => {
      try {
        const out = String(execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }) || '')
        const base = (p) => String(p).split('/').pop()
        const hits = []
        for (const line of out.split('\n')) {
          const m = /^\s*(\d+)\s+(.*)$/.exec(line)
          if (!m) continue
          const parts = m[2].trim().split(/\s+/)
          if (!parts.length) continue
          const isNode = /^node(\.exe)?$/.test(base(parts[0]))
          if (isNode && parts.slice(1).some((p) => base(p) === script)) hits.push(Number(m[1]))
        }
        return hits
      } catch { return [] }
    }
    const decisions = readCabinDecisions()
    const rows = []
    try {
      for (const line of readText(join(root, 'budget', 'door-ledger.jsonl')).split('\n')) {
        const t = line.trim(); if (!t) continue
        try { const r = JSON.parse(t); if (r && r.channel === 'cabin' && r.day === day) rows.push(r) } catch { /* skip */ }
      }
    } catch { /* 没账本 */ }
    const today = {
      day,
      count: rows.length,
      tokens: rows.reduce((a, r) => a + (Number(r.tokens) || 0), 0),
      cost: Number(rows.reduce((a, r) => a + (Number(r.cost) || 0), 0).toFixed(6)),
      allFree: rows.length > 0 && rows.every((r) => !(Number(r.cost) > 0)),
      /* 2026-11-12 21:5x：假模型是验证用的，别在「今天用的模型」里显示成 fake。 */
      vias: [...new Set(rows.map((r) => r.via).filter(Boolean))].map((v) => (v === 'fake' ? '假模型（验证用）' : v)),
    }
    const logLines = []
    try {
      const lines = readText(join(root, 'logs', 'cabin-decide.log')).trim().split('\n').filter(Boolean)
      logLines.push(...lines.slice(-30))
    } catch { /* 没日志 */ }
    const loopStatus = readJson(join(root, 'state', 'cabin-loop.json'), null) || {}
    const loopPids = alive('cabin-decide-loop.mjs')
    const legacyPids = alive('world-life.mjs')
    const availability = readJson(join(root, 'state', 'action-availability.json'), {}) || {}
    const mode = loopPids.length ? 'per-step' : (legacyPids.length ? 'table' : 'idle')

    /* 2026-11-12 00:3x（主人 00:12–00:22）：
       面板要按**实测**读策略，不许再写死「每 20 分钟 / 旧表还在跑」；
       行为链队列按 state/cabin-queue.json 渲染，做完的移出（只留 recent 几条）；
       每条都带 by，面板按来源标「新决策 / 旧行为表 / 人」。 */
    let queue = { pending: [], running: null, recent: [], counts: { pending: 0, running: 0, done: 0 } }
    try { queue = createCabinQueue(root).digest() } catch { /* 队列还没建 */ }
    const gen = readJson(join(root, 'state', 'cabin-gen.json'), null) || {}
    let genAlive = false
    try { genAlive = Boolean(gen.pid) && (() => { try { process.kill(Number(gen.pid), 0); return true } catch { return false } })() } catch { genAlive = false }
    const recentLife = []
    try {
      const lines = readText(join(root, 'state', 'world-life.jsonl')).trim().split('\n').slice(-16)
      for (const line of lines) {
        try {
          const r = JSON.parse(line)
          if (!r || !(r.label || r.action || r.cause)) continue
          /* 2026-11-12 21:4x 主人：「小屋控制台的显示内容也要同步更新正确」——
             流水里 dispatch 行的 label 一直是空的，面板就退到 r.action 显示成「use / go / eat」这种原始词。
             这里把能拼的命令（action object use）一起给前端，前端按 catalog 翻成人话。 */
          const raw = String(r.raw || [r.action, r.object, r.use].filter(Boolean).join(' ') || '')
          recentLife.push({
            at: r.at || null, by: r.by || 'unknown', kind: r.kind || '',
            label: String(r.label || r.cause || '').slice(0, 120),
            raw: raw.slice(0, 120),
            action: r.action || null,
          })
        } catch { /* skip */ }
      }
    } catch { /* 没流水 */ }
    const ledger = new Map()
    for (const row of decisions) {
      if (!row.id || !row.ts || new Date(row.ts).toLocaleDateString('sv-SE') !== day) continue
      for (const a of Array.isArray(row.tries) ? row.tries : []) {
        if (!a || typeof a !== "object" || a.skipped) continue
        const model = a.model || '未知模型'
        const t = ledger.get(model) || { model, calls: 0, input: 0, output: 0, cny: 0, measured: 0, priced: 0, estimated: false }
        t.calls++
        if (a.usage) { t.measured++; t.input += a.usage.input || 0; t.output += a.usage.output || 0 }
        if (Number.isFinite(a.usage?.cny)) { t.priced++; t.cny += a.usage.cny; t.estimated ||= a.usage.estimated === true }
        ledger.set(model, t)
      }
    }
    const history = readJson(join(root, 'state', 'cabin-terra-cost.json'), {})?.days?.[day]
    if (history?.calls) {
      const model = 'gpt-6.1-terra'
      const row = ledger.get(model) || { model, calls: 0 }
      ledger.set(model, { ...row, calls: Math.max(row.calls, history.calls), measured: history.calls, priced: history.calls,
        input: history.input, output: history.output, cny: history.cny, estimated: true })
    }
    const intentState = cabinIntentView()
    const here = readJson(join(root, 'state', 'world-here.json'), {}) || {}
    const stats = readJson(join(root, 'state', 'world-stats.json'), {}) || {}
    const byCount = {}
    for (const r of recentLife) byCount[r.by || 'unknown'] = (byCount[r.by || 'unknown'] || 0) + 1
    /* 2026-11-12 00:45 主人：「决策那个能不能用中文写」——把 catalog 的名字和用法一起给前端，
       队列/决策里的 `do go park; use swing swing` 渲染成「去公园 → 荡秋千」，原文放 title。 */
    const catalog = readJson(join(root, 'projects', 'pixel-house', 'cabin-src', 'bridge', 'catalog.json'), {}) || {}
    const labels = { spaces: {}, zones: {}, objects: {}, products: {}, productKind: {} }
    for (const sp of (catalog.spaces || [])) {
      if (!sp || !sp.name) continue
      if (sp.id) labels.spaces[sp.id] = sp.name
      if (sp.scene) labels.spaces[sp.scene] = sp.name
      if (sp.scene === 'qingxi-village') {
        for (const zone of sp.zones || []) if (zone.id && zone.name) labels.zones[zone.id] = zone.name
      }
    }
    for (const o of (catalog.objects || [])) {
      if (!o || !o.id) continue
      labels.objects[o.id] = { name: o.name || o.id, uses: Object.fromEntries((o.uses || []).map((u) => [u.id, u.label || u.id])) }
    }
    for (const p of (catalog.products || [])) {
      if (!p) continue
      if (p.id) { labels.products[p.id] = p.name || p.id; labels.productKind[p.id] = p.kind || '' }
      if (p.name) labels.products[p.name] = p.name
    }
    const { outcomes = [], ...visibleQueue } = queue
    const stepRows = [...outcomes, ...(queue.recent || []), ...(queue.pending || []), queue.running].filter(row => row?.id)
    const progressRows = new Map(stepRows.map(row => [row.id, row]))
    const queueTasks = new Set(stepRows.map(row => row.taskId).filter(Boolean))
    const [receipts, matches, cabinStatus] = await Promise.all([receiptsRequest, matchRequest, statusRequest])
    const { sharedMatchRows } = await import('../../lib/cabin-companion.mjs')
    const shared = sharedMatchRows(matches?.matches)
    const sharedIds = new Set(shared.map(m => m.matchId))
    const gameResults = (Array.isArray(receipts?.events) ? receipts.events : []).filter(e =>
      e.actor === 'xiaojingyu' && ['done', 'failed', 'cancelled'].includes(e.status) && !queueTasks.has(e.id) && !sharedIds.has(e.result?.matchId) &&
      !(e.kind === 'farm' && ['look', 'guide', 'survey', 'work_history'].includes(e.use))).slice(-8).map(e => {
        const result = e.result || {}
        return { id: e.id, label: e.label, doneAt: e.at, status: result.ok === false || result.farmOk === false ? 'failed' : e.status,
          result: String(e.error || result.error || result.text || result.happened?.join('；') ||
            result.results?.map(r => r.text).filter(Boolean).join('；') || '').slice(0, 200) }
      })

    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      today,
      usageToday: { day, models: [...ledger.values()] },
      current: {
        position: { scene: here.scene, zone: here.zone, at: here.at, walking: here.walking === true },
        action: here.label || '', player: matches?.ok ? matches.player : null, stats, auto: intentState.auto, intent: intentState.intent,
        villageWeather: cabinStatus?.connected ? cabinStatus.villageWeather : null,
        recentFarmWork: cabinStatus?.connected ? cabinStatus.recentFarmWork || [] : [],
      },
      decisions: decisions.slice(-40).reverse().map(r => ({ ...r, by: r.by || 'cabin', execution: decisionProgress(r, progressRows) })),
      logLines,
      availability,
      queue: visibleQueue,
      gameResults: [...gameResults, ...shared.slice(-8)],
      recentLife,
      labels,
      strategy: {
        mode,
        trigger: STEP_TRIGGER,
        fallback: (() => {
          /* 2026-11-12 13:3x 主人：「为啥我看是fallback」——面板把兜底次数和最近一次的错因摆出来，
             别只留一个 via=fallback 让人猜。 */
          const todays = decisions.filter((r) => r.ts && new Date(r.ts).toLocaleDateString('sv-SE') === day)
          const fb = todays.filter((r) => r.via === 'fallback')
          const last = fb.length ? fb[fb.length - 1] : null
          const lastTry = last && Array.isArray(last.tries) ? last.tries[last.tries.length - 1] : null
          return {
            count: fb.length,
            total: todays.length,
            lastAt: last ? last.ts : null,
            lastReason: lastTry ? String(lastTry.error || ('选了 ' + (lastTry.action || ''))) : '',
          }
        })(),
        queue: queue.counts,
        gen: { alive: genAlive, pid: gen.pid || null, at: gen.at || null,
          nextEligibleAt: (Date.parse(gen.at || '') || 0) + DECISION_MIN_MS,
          paidBackoffUntil: readJson(join(root, 'state', 'cabin-model-backoff.json'), {})?.until || null },
        lastDecisionAt: decisions.length ? (decisions[decisions.length - 1].ts || null) : null,
        byCount,
        loop: {
          running: loopPids.length > 0,
          pids: loopPids,
          intervalMin: Number(loopStatus.intervalMin) || 1,
          tickSec: Number(loopStatus.tickSec) || 5,
          dry: loopStatus.dry === true,
          startedAt: loopStatus.startedAt || null,
          lastAt: loopStatus.lastAt || loopStatus.updatedAt || null,
          lastAction: loopStatus.lastAction || null,
        },
        legacy: {
          running: legacyPids.length > 0,
          pids: legacyPids,
          script: 'world-life.mjs',
          role: cabinNativeEnabled(root) ? '原生模式不运行旧策略或时间结算' : '仅旧版网页游戏使用',
        },
        models: DECIDE_MODELS.map((m) => ({ model: m.model, url: m.url, label: m.label || m.model, via: m.via || '', maxTokens: m.maxTokens })),
        params: DECIDE_PARAMS,
        /* 2026-11-12 18:0x 主人：「放到小屋的那个账里面显示」——terra 的用量单独一栏
           （$1/M 入 · $5/M 出 · 按 7.1 折），不进总账；cabin-step 每次用它就累进这个文件。 */
        terra: (() => {
          const t = readJson(join(root, 'state', 'cabin-terra-cost.json'), null) || {}
          const days = t.days || {}
          const today0 = days[day] || { calls: 0, input: 0, output: 0, usd: 0, cny: 0 }
          const recent = Object.entries(days).sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 7)
            .map(([d, v]) => ({ day: d, calls: v.calls || 0, cny: v.cny || 0 }))
          const totalCny = Object.values(days).reduce((n, v) => n + (Number(v.cny) || 0), 0)
          return {
            model: 'gpt-6.1-terra', price: t.price || { inPerM: 1, outPerM: 5, cny: 7.1 },
            today: { calls: today0.calls || 0, input: today0.input || 0, output: today0.output || 0, usd: today0.usd || 0, cny: today0.cny || 0 },
            recent, totalCny: Number(totalCny.toFixed(4)),
            note: '单独一栏，不进总账',
          }
        })(),
      },
    }
  }

  return { intent: cabinIntentView, decisions: cabinDecisionsView }
}
