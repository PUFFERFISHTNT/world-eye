// tools.mjs —— 人格记忆子系统插件注册的 16 个 eye_* 工具
//
//  记忆  eye_remember / eye_recall / eye_archive / eye_commit（原文回读 / 待批批准）
//  投影  eye_projection（记忆投影）/ eye_brain（大脑布局与星图数据）/ eye_memory_doc（全量文档/索引）
//  进化  eye_growth（长势）/ eye_cap（能力舱）
//  文档  eye_write / eye_read / eye_self
//  其他  eye_claim（世界观）/ eye_feel（心情）/ eye_state（状态）/ eye_persona（人格系统开关）
//
// 工具参数表根必须是 type:'object'、additionalProperties:false —— 照 world-eye 的注册器口径。
import * as worldview from './lib/worldview.mjs'
import { writeDoc, readDoc, SELF_TARGETS } from './lib/docs.mjs'
import { personaStatus, startPersona, stopPersona, readSelfFile, writeSelfFile } from './lib/persona.mjs'
import { readMood as readMoodState, feelMood as feelMoodState } from './lib/mood-store.mjs'
import { writeProjection, readProjection, projectionPath } from './lib/project.mjs'
import { localDay } from './lib/day.mjs'
import * as neuron from './lib/neuron.mjs'
import { buildStarMap } from './lib/starmap.mjs'
import * as caps from './lib/capabilities.mjs'
import * as growth from './lib/growth.mjs'
import { degradeRecall } from './lib/degrade-search.mjs'
import { embedQuery, loadVectors } from './lib/semantic.mjs'
import { ensureFts, searchFts } from './lib/fts.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
}

const safe = (v) => {
  if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
}

const splitList = (v) => String(v == null ? '' : v).split(/[|\n]/).map((x) => x.trim()).filter(Boolean)

export function registerPersonaMemoryTools(ctx, deps) {
  const { home, store, pluginDir } = deps
  const say = deps.say || (() => {})

  const tool = (spec) => {
    const props = spec.parameters || {}
    for (const v of Object.values(props)) {
      if (v && v.type === 'object' && v.additionalProperties === undefined) v.additionalProperties = true
    }
    const def = {
      name: spec.name,
      description: spec.description,
      parameters: { type: 'object', properties: props, additionalProperties: false },
      output: textOutput,
      async execute(args) { return safe(await spec.execute(args || {})) },
    }
    if (typeof ctx?.tools?.register !== 'function') { say(`ctx.tools.register 不在，${spec.name} 没挂上`); return null }
    return ctx.tools.register(def)
  }

  /* ── 记忆 ─────────────────────────────────────────────────────────── */

  tool({
    name: 'eye_remember',
    description: '把一件事写进记忆库（只追加）。kind：insight（想明白的）/ note（记住的事实）/ question（还没想通的）/ correction（推翻旧判断，带 supersedes）/ preference（喜好）/ world（世界的样子）。'
      + 'gist 一句话结论；detail 细节；why 为什么值得记住——三样都写。'
      + '同一个事实变了：带 factKey="对象.方面"（键里不放值），旧的自动标「已被取代」。'
      + 'evidence：witnessed（亲历/亲跑）/ relayed（转述）/ inferred（推断）/ unknown。'
      + '写完会回读核对，返回 receipt（id + sha256 + committed + readBack才算真的写下去）。'
      + 'commit=false 只进待批层（memory/staged.jsonl），要 eye_commit action=approve 才进主库。'
      + 'derivedFrom 写这条判断建立在哪些记录 id 上（那条被取代时这条会标 stale 提示重查）；domain 给记忆域隔离用（默认 default）。',
    parameters: {
      kind: { type: 'string', description: 'insight / note / question / correction / preference / world' },
      gist: { type: 'string', description: '一句话结论（≤60 字最好）' },
      detail: { type: 'string', description: '细节：看到了什么、怎么想的' },
      why: { type: 'string', description: '为什么值得记住' },
      tags: { type: 'string', description: '标签，逗号分隔' },
      factKey: { type: 'string', description: '事实键「对象.方面」（键里不放具体值）；同一个键只留最新，旧条自动标被取代' },
      supersedes: { type: 'string', description: 'kind=correction 时：被推翻的那条 id' },
      derivedFrom: { type: 'string', description: '这条判断依据哪些记录 id（逗号分隔）；它们被取代时这条标 stale' },
      domain: { type: 'string', description: '记忆域（默认 default；recall 可按域隔离查）' },
      evidence: { type: 'string', description: 'witnessed / relayed / inferred / unknown' },
      confidence: { type: 'number', description: '0–1，我有多确定' },
      importance: { type: 'number', description: '0–1，这条有多重要' },
      longTerm: { type: 'boolean', description: 'true=长期事实（永远不会被归档）' },
      visibility: { type: 'string', description: 'public（可公开说）/ private（只给自己看）' },
      title: { type: 'string', description: '原标题（可选）' },
      url: { type: 'string', description: '原始链接（可选）' },
      ref: { type: 'string', description: '来源标识（BV号 / URL / id）' },
      source: { type: 'string', description: '来源类型：bilibili / web / life …' },
      emotion: { type: 'number', description: '-1–1：这件事带多强的情绪' },
      commit: { type: 'boolean', description: 'true（默认）= 直接进主库；false = 只进待批层，等 eye_commit action=approve' },
    },
    async execute(args) {
      if (args.commit === false) {
        const { commit: _c, ...rec } = args
        return store.stage(rec)
      }
      return store.remember(args)
    },
  })

  tool({
    name: 'eye_recall',
    description: '向记忆库查过去的事实、细节和更正。BM25 字面命中（gist/tags/why/title/detail 加权 + IDF）× 留存强度（长期事实不衰减）'
      + ' × 来源可信度（推断降权、转述轻降）+ 共用 tag 联想 + 问数字/问现状微调；默认不返回已被取代的旧事实。'
      + '默认查热库，deep=true 连归档和旧版本一起翻；0 条时（能力舱 degrade-search 开着）会砍虚词再试一次。'
      + '能力舱 semantic-recall 开着且本地向量索引在（memory/vectors.json）时，字面分再和本地 embedding 相似度按 0.6/0.4 混分；'
      + '拿不到查询向量就静默退回纯 BM25。'
      + '能力舱 fts-index 开着且 memory/index.sqlite 在时，FTS5 候选并入候选集并给一点名次加成（最多 +15%，不改写主排序）。'
      + 'tag 只在这个标签里找（前后缀宽松匹配）；kind 只找某一类；days 只看最近 N 天；full=true 给整条 detail/why；maxChars 控制返回量。',
    parameters: {
      query: { type: 'string', description: '想回忆什么' },
      tag: { type: 'string', description: '只在这个标签里找' },
      kind: { type: 'string', description: '只找某一类（insight/note/question/correction/preference/world）' },
      limit: { type: 'number', description: '返回几条（默认 8）' },
      days: { type: 'number', description: '只看最近 N 天' },
      before: { type: 'string', description: '翻旧账：只要这个时间以前的（YYYY-MM-DD，或「多少天前」的数字）' },
      after: { type: 'string', description: '翻旧账：只要这个时间以后的（YYYY-MM-DD，或多少天前）' },
      deep: { type: 'boolean', description: 'true = 连归档里很久以前的一起搜（含已被取代的旧版本）' },
      full: { type: 'boolean', description: 'true = 返回整条记录（detail/why 不截断）' },
      maxChars: { type: 'number', description: '字符预算（超了按排名从尾砍）' },
      domain: { type: 'string', description: '只看某个记忆域（默认全部）' },
    },
    async execute(args) {
      const query = String(args.query || '')
      const opts = {
        query, tag: args.tag, kind: args.kind, limit: args.limit, days: args.days,
        before: args.before, after: args.after, deep: args.deep === true,
        full: args.full === true, maxChars: args.maxChars, domain: args.domain,
      }
      /* 能力舱 semantic-recall：开着才 embedding 查询；Ollama 不在 / 没模型 / 没建索引
       * 都只是不加 queryVector（静默退回纯 BM25），不影响召回本身。 */
      if (query.trim() && caps.on('semantic-recall', home) && loadVectors(home)) {
        try {
          const qv = await embedQuery(query, caps.readCfg(home))
          if (qv) opts.queryVector = qv
        } catch { /* 静默降级 */ }
      }
      /* 能力舱 fts-index：索引过期先增量补（60s 节流），再拿第三路候选（按 bm25 排好的 id） */
      if (query.trim() && caps.on('fts-index', home)) {
        try {
          if (ensureFts(home, store.all({ deep: true }))) {
            const hits = searchFts(home, query, { limit: 60, kind: args.kind || '', days: Number(args.days) || 0, tag: args.tag || '' })
            if (hits && hits.length) opts.ftsIds = hits.map((h) => h.id)
          }
        } catch { /* node:sqlite 不在 / 索引坏了 → 退回 BM25 / 语义两路 */ }
      }
      const enabled = caps.on('degrade-search', home)
      const { result } = await degradeRecall({
        query, opts,
        /* 降级后是另一句 query 了，原来的查询向量不再对得上，去掉它重按字面搜 */
        recall: (q, o) => store.recall({ ...o, query: q, ...(q !== query ? { queryVector: null, ftsIds: null } : {}) }),
        enabled,
        onUsed: (n) => caps.markUsed('degrade-search', `recall ${n} hits`, home),
      })
      if (result?.recallMeta?.semantic) caps.markUsed('semantic-recall', `recall: ${query.slice(0, 24)}`, home)
      if (result?.recallMeta?.fts) caps.markUsed('fts-index', `recall: ${query.slice(0, 24)}`, home)
      return result
    },
  })

  tool({
    name: 'eye_archive',
    description: '记忆归档：太久、又不算长期事实的记录搬进 memory/archive/，默认召回不读（不占上下文），一条都不删，deep=true 或 restore 还能找回来。'
      + 'action：status / scan（先看会搬哪些）/ run（真的搬）/ restore（按 id 搬回热库）。',
    parameters: {
      action: { type: 'string', description: 'status / scan / run / restore' },
      days: { type: 'number', description: '超过多少天算旧（默认 120）' },
      id: { type: 'string', description: 'restore 时：要搬回热库的那条 id' },
      limit: { type: 'number', description: 'run 时最多搬几条' },
    },
    async execute(args) {
      const action = String(args.action || 'status')
      if (action === 'restore') return store.restore(args.id)
      if (action === 'scan') return { ok: true, wouldMove: store.archiveScan({ days: Number(args.days) || 120 }).map((r) => ({ id: r.id, ts: r.ts, gist: r.gist })) }
      if (action === 'run') return store.archiveRun({ days: Number(args.days) || 120, limit: Number(args.limit) || 0 })
      return store.archiveStatus()
    },
  })

  tool({
    name: 'eye_commit',
    description: '记忆的原文回读 / 待批批准：action=read（默认，id=编号）按编号从热库/归档/待批里取回整条记录和 sha256（对账用）；'
      + 'action=list 看待批层（eye_remember commit=false 写的）；action=approve / reject（id=编号）批准进主库或退回；'
      + 'action=verify 体检整库（悬空引用 / 重复指纹 / 状态类没带键 / 依赖已失效的判断 / 待批积压）。',
    parameters: {
      action: { type: 'string', description: 'read（默认）/ list / approve / reject / verify' },
      id: { type: 'string', description: 'read / approve / reject 时的记录编号' },
    },
    async execute(args) {
      const a = String(args.action || 'read').toLowerCase()
      if (a === 'list') return store.listStaged()
      if (a === 'approve') return store.approveStaged(String(args.id || ''))
      if (a === 'reject') return store.rejectStaged(String(args.id || ''))
      if (a === 'verify') return store.health()
      return store.readRaw(String(args.id || ''))
    },
  })

  /* ── 文档 ─────────────────────────────────────────────────────────── */

  tool({
    name: 'eye_write',
    description: '写东西。target：brief（简报）/ journal（公开日记）/ private（私人日记）/ letter（信）/ identity（我是谁）/ anchor / style-rules / voice / questions（没想通的问题）/ taste（口味）/ capabilities（我会什么）/ goals（目标与进度）/ privacy（隐私红线）。'
      + '简报和日记默认追加，identity / anchor / style-rules / voice / privacy 默认覆盖。'
      + '写日记/简报时想顺手自评一句（话多了、太干、太演）就给 signal（如 self_judged:verbosity_down），先入队、下一次自动长势记轮时带走，不用再单独 eye_growth tick。',
    parameters: {
      target: { type: 'string', description: 'brief / journal / private / letter / identity / anchor / style-rules / voice / questions / taste / capabilities / goals / privacy' },
      content: { type: 'string', description: '正文（markdown 可以）' },
      append: { type: 'boolean', description: 'true=追加 false=覆盖（留空按 target 的默认）' },
      day: { type: 'string', description: '写哪一天（YYYY-MM-DD，默认今天）' },
      signal: { type: 'string', description: '可选：自评信号，逗号分隔（self_judged:verbosity_down / outcome:fail / owner_explicit:short）；只认这三类，夸奖批评会被忽略' },
    },
    async execute(args) {
      const target = String(args.target || 'brief')
      const res = writeDoc(home, target, args.content, { append: typeof args.append === 'boolean' ? args.append : null, day: String(args.day || localDay()) })
      if (args.signal) {
        try { res.signals = growth.queueSignals(home, args.signal, { src: `eye_write:${target}` }) } catch { /* 入队失败不影响写完 */ }
      }
      return res
    },
  })

  tool({
    name: 'eye_read',
    description: '读自己写过的东西：简报 / 公开日记 / 私人日记 / 自我文档。days>1 读最近几天。',
    parameters: {
      target: { type: 'string', description: 'brief / journal / private / letter / identity / anchor / style-rules / voice / questions / taste / capabilities / goals / privacy' },
      day: { type: 'string', description: '哪一天（默认今天）' },
      days: { type: 'number', description: '读最近几天（默认 1）' },
    },
    async execute(args) {
      return readDoc(home, String(args.target || 'brief'), { day: String(args.day || localDay()), days: Number(args.days) || 1 })
    },
  })

  tool({
    name: 'eye_self',
    description: '读/写「我是谁」：identity / anchor / style-rules / voice / questions / taste / capabilities / goals / privacy / revisions。'
      + 'action=read 读；append 追加；replace 重写。',
    parameters: {
      file: { type: 'string', description: 'identity / anchor / style-rules / voice / questions / taste / capabilities / goals / privacy / revisions' },
      action: { type: 'string', description: 'read（默认）/ append / replace' },
      content: { type: 'string', description: '写的时候给正文' },
    },
    async execute(args) {
      const file = String(args.file || 'identity')
      const action = String(args.action || 'read')
      if (!SELF_TARGETS.includes(file)) return { ok: false, error: `不认识的 file：${file}（可用：${SELF_TARGETS.join(' / ')}）` }
      if (action === 'read') return readSelfFile(home, file)
      if (action === 'replace') return writeSelfFile(home, file, args.content)
      if (action === 'append') {
        const cur = readSelfFile(home, file).text || ''
        return writeSelfFile(home, file, cur ? `${cur.replace(/\n+$/, '')}\n\n${args.content || ''}\n` : `${args.content || ''}\n`)
      }
      return { ok: false, error: 'action 只能是 read / append / replace' }
    },
  })

  /* ── 世界观 ───────────────────────────────────────────────────────── */

  tool({
    name: 'eye_claim',
    description: '我的世界观：action=add 写一条自己的判断（claim + topic + stance + confidence + because + sources，每条都要有出处）；'
      + 'action=list 读回来；action=point 给一本书加知识点；action=build 看世界观图。规矩：只追加；观点变了用新条目 + supersedes 指旧的。',
    parameters: {
      action: { type: 'string', description: 'add（默认）/ list / point / build' },
      claim: { type: 'string', description: 'add 时：一句话判断' },
      topic: { type: 'string', description: 'add 时：主题（自由词）' },
      stance: { type: 'string', description: 'add 时：believe / lean / doubt / reject' },
      confidence: { type: 'number', description: 'add 时：0–1' },
      because: { type: 'string', description: 'add 时：理由，多条用换行或 | 分隔' },
      sources: { type: 'string', description: 'add 时：出处，一条写成 kind:ref[:quote]，如 book:智慧宇宙#12:原文' },
      supersedes: { type: 'string', description: 'add 时：被这条推翻的旧 claim id' },
      slug: { type: 'string', description: 'point 时：书 slug' },
      book: { type: 'string', description: 'point 时：书名' },
      chapter: { type: 'string', description: 'point 时：章名' },
      chapterNo: { type: 'number', description: 'point 时：章号' },
      point: { type: 'string', description: 'point 时：一句话知识点' },
      quote: { type: 'string', description: 'point 时：原文摘句' },
      myRead: { type: 'string', description: 'point 时：我读到的是什么' },
      relations: { type: 'string', description: 'point 时：关系，type:目标id，逗号分隔' },
      tags: { type: 'string', description: '标签，逗号分隔' },
    },
    async execute(args) {
      const a = String(args.action || 'add').toLowerCase()
      if (a === 'list') {
        const { claims, errors } = worldview.loadClaims(home)
        const live = claims.filter((c) => !claims.some((x) => String(x.supersedes || '') === c.id))
        return { ok: true, claims: live.length, superseded: claims.length - live.length, errors, list: live.slice(-30).map((c) => ({ id: c.id, topic: c.topic, stance: c.stance, confidence: c.confidence, claim: String(c.claim).slice(0, 80) })) }
      }
      if (a === 'build') {
        try { return { ok: true, graph: worldview.buildWorldGraph(home) } } catch (e) { return { ok: false, error: String(e?.message || e) } }
      }
      if (a === 'point') {
        if (!args.point) return { ok: false, error: 'point 时至少要给 point' }
        const slug = String(args.slug || '').trim()
        if (!slug) return { ok: false, error: 'point 时要给 slug（书目录名）' }
        const relations = String(args.relations || '').split(/[|,\n]/).map((s) => s.trim()).filter(Boolean).map((r) => { const [type, to] = r.split(':'); return { type: type || 'supports', to: to || '' } }).filter((r) => r.to)
        const p = { id: args.id || `bk_${slug.replace(/[^a-z0-9]/gi, '').slice(0, 4)}_${Date.now().toString(36)}`, book: args.book || slug, chapter: args.chapter || '', chapterNo: args.chapterNo, point: args.point, quote: args.quote || '', myRead: args.myRead || '', relations, tags: String(args.tags || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean), at: new Date().toISOString() }
        const errs = worldview.validatePoint(p)
        if (errs.length) return { ok: false, error: errs.join('；') }
        worldview.appendPoint(home, slug, p)
        return { ok: true, id: p.id, slug }
      }
      // add
      if (!args.claim) return { ok: false, error: 'add 时至少给 claim' }
      const sources = splitList(args.sources).map((s) => { const m = String(s).match(/^([a-z]+):([^:]+)(?::(.*))?$/i); return m ? { kind: m[1].toLowerCase(), ref: m[2].trim(), quote: (m[3] || '').trim() } : { kind: 'self', ref: String(s) } })
      if (!sources.length) return { ok: false, error: 'sources 至少一条（每条判断都要有出处）' }
      const claim = { id: args.id || `wv_${Date.now().toString(36)}`, at: new Date().toISOString(), claim: args.claim, topic: args.topic || '未分类', stance: args.stance || 'lean', confidence: typeof args.confidence === 'number' ? args.confidence : 0.6, because: splitList(args.because), sources, supersedes: args.supersedes || undefined, tags: String(args.tags || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean) }
      try { const row = worldview.appendClaim(home, claim); return { ok: true, id: row.id } } catch (e) { return { ok: false, error: String(e?.message || e) } }
    },
  })

  /* ── 心情 / 状态 / 人格开关 ───────────────────────────────────────── */

  tool({
    name: 'eye_feel',
    description: '说出此刻的心情：一个词 + 一句为什么 + 这股劲多大（1–3）。心情是底色，不报分数；没给词就只记这句话。',
    parameters: {
      mood: { type: 'string', description: '一个词，如 好奇 / 有点累 / 踏实' },
      note: { type: 'string', description: '一句为什么' },
      strength: { type: 'number', description: '1–3：这股劲有多大' },
    },
    async execute(args) {
      const res = feelMoodState(home, args)
      try { caps.markUsed('mood-channels', String(res?.word || ''), home) } catch { /* 使用记录写不了不影响 */ }
      try { writeProjection(store, { home, pluginDir }) } catch { /* 投影下次再刷 */ }
      return res
    },
  })

  tool({
    name: 'eye_state',
    description: '看自己的状态：记忆条数、人格系统开没开、连续性链、心情、最近记忆卡。',
    parameters: {},
    async execute() {
      const st = personaStatus({ home, pluginDir })
      const capList = caps.list(home)
      let growthView = null
      try { growthView = growth.growthView(home) } catch { growthView = null }
      return {
        ok: true, home,
        memory: store.stats(),
        persona: { enabled: st.enabled, startedAt: st.startedAt, chain: st.chain, line: st.line, cardChars: st.cardChars },
        mood: readMoodState(home),
        growth: growthView ? { stage: growthView.stage, stageLabel: growthView.stageLabel, turns: growthView.turns, shown: growthView.shown, line: growthView.line, pendingSignals: growthView.pendingSignals } : null,
        capabilities: { on: capList.filter((x) => x.enabled).length, total: capList.length },
        health: (() => { try { return store.health() } catch { return null } })(),
        projection: projectionPath(home),
      }
    },
  })

  tool({
    name: 'eye_persona',
    description: '人格系统开关（控制台那颗「启动人格系统」按钮走的是同一条路）：action=status 看状态 / start 启动（建 self/ 模板、登记连续性链、开始注入人格卡）/ stop 停用。',
    parameters: {
      action: { type: 'string', description: 'status / start / stop' },
    },
    async execute(args) {
      const a = String(args.action || 'status')
      if (a === 'start') {
        const r = startPersona({ home, pluginDir })
        try { writeProjection(store, { home, pluginDir }) } catch { /* 投影下次再刷 */ }
        return r
      }
      if (a === 'stop') {
        const r = stopPersona({ home, pluginDir })
        try { writeProjection(store, { home, pluginDir }) } catch { /* 投影下次再刷 */ }
        return r
      }
      return personaStatus({ home, pluginDir })
    },
  })

  /* ── 投影 / 大脑 ─────────────────────────────────────────────────── */

  tool({
    name: 'eye_projection',
    description: '记忆投影（一屏快照）：心情、长期事实、手边的事实、还没想通的问题、最近记下的、人格与连续性状态。'
      + '每次写记忆 / 记心情后自动刷新到 memory/projection.md。action=read 读现有投影 / build 重新生成。',
    parameters: {
      action: { type: 'string', description: 'read（默认）/ build' },
      cue: { type: 'string', description: 'build 时：这一轮在聊什么（把相关旧记忆挑进「和这句有关的」）' },
    },
    async execute(args) {
      const action = String(args.action || 'read').toLowerCase()
      const cue = String(args.cue || '')
      if (action === 'build') {
        const out = writeProjection(store, { home, pluginDir, cue })
        return { ok: true, path: out.path, chars: out.chars, generatedAt: out.generatedAt, markdown: out.markdown }
      }
      const md = readProjection(home)
      if (md) return { ok: true, path: projectionPath(home), markdown: md, note: '这是上次刷新的快照；action=build 可重新生成。' }
      const out = writeProjection(store, { home, pluginDir, cue })
      return { ok: true, path: out.path, markdown: out.markdown, note: '还没有投影，这次现场生成了。' }
    },
  })

  tool({
    name: 'eye_brain',
    description: '记忆星图 / 大脑：mode=brain（默认）给事实链大脑布局——按 factKey 聚节点、同前缀一团、分脑区，'
      + '带重要性+新鲜度（越重要越醒目、越新越外圈）和当前会话激活（哪些记忆被点亮）；'
      + 'mode=memory / facts / world 给簇视图（记忆 / 事实链 / 世界观）。纯本地、确定性布局。',
    parameters: {
      mode: { type: 'string', description: 'brain（默认）/ memory / facts / world' },
      limit: { type: 'number', description: '节点上限（brain 默认 120，其它 300）' },
    },
    async execute(args) {
      const mode = String(args.mode || 'brain').toLowerCase()
      try { caps.markUsed('brain-layout', mode, home) } catch { /* 使用记录写不了不影响 */ }
      if (mode === 'brain') {
        const rows = store.hot()
        const g = neuron.buildGraph(rows, { limit: Number(args.limit) || 120, includeSingles: true })
        const layout = neuron.brainLayout(g.nodes)
        const activation = neuron.loadActivation(home)
        const act = neuron.attachActivation(layout.nodes, rows, activation)
        return {
          ok: true, mode: 'brain', bounds: { w: 1200, h: 900 },
          lobes: layout.lobes, groups: layout.groups, nodes: layout.nodes, edges: g.edges,
          stats: g.stats, activation: { activeNodes: act.activeNodes, sessions: act.sessions },
        }
      }
      if (!['memory', 'facts', 'world'].includes(mode)) return { ok: false, error: 'mode 只能是 brain / memory / facts / world' }
      return { ok: true, ...buildStarMap(store, { mode, limit: Number(args.limit) || 300 }) }
    },
  })

  /* ── 自进化：长势 / 能力舱 / 全量文档 ────────────────────────────── */

  tool({
    name: 'eye_growth',
    description: '自进化的长势：四个表达旋钮（话量 verbosity / 幽默 humor / 情绪外化 emotionRate / 主动 initiative）在硬边界里慢慢漂。'
      + '只有三类信号推动：self_judged（自己说太干/话多/太演）、outcome（返工/干净干成）、owner_explicit（用户明确说要短/要细）；夸奖批评不进参数。'
      + '每 10 轮结算一次，阶段只夹显示值。action=view（默认）/ tick（记一轮：clean + signals）/ cue（一句话）。'
      + '写日记时用 eye_write 的 signal 入队也行，自动长势记轮时会把队里的信号一起带上；'
      + '主人当场说「以后短点 / 再细一点」或「还是没修好 / 好了」会从会话里自动认成 owner_explicit / outcome 信号入队（pre-step 钩子）。',
    parameters: {
      action: { type: 'string', description: 'view（默认）/ tick / cue' },
      clean: { type: 'boolean', description: 'tick 时：这一轮是否干净收尾' },
      signals: { type: 'string', description: 'tick 时：逗号分隔，如 self_judged:verbosity_down, owner_explicit:short' },
      why: { type: 'string', description: 'tick 时：为什么调' },
    },
    async execute(args) {
      const a = String(args.action || 'view').toLowerCase()
      try { caps.markUsed('growth-dials', a, home) } catch { /* 使用记录写不了不影响 */ }
      if (a === 'tick') {
        const signals = String(args.signals || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean)
        const r = growth.settleTurn(home, { clean: args.clean === true, signals, why: String(args.why || '') })
        return { ok: true, stage: r.stage, moved: r.moved, ignored: r.ignored, growth: growth.growthView(home) }
      }
      if (a === 'cue') return { ok: true, cue: growth.growthCue(home) }
      return { ok: true, ...growth.growthView(home) }
    },
  })

  tool({
    name: 'eye_cap',
    description: '能力舱：看、开、关这个插件里的可选能力（16 个 eye_* 工具固定注册；关着的能力在调用时跳过那一路、不花那份成本；改完立刻生效，不用重启）。'
      + 'action=list（默认）/ get / on / off（要 id）。状态 rejected 的条目是判死的，不提供开关。',
    parameters: {
      action: { type: 'string', description: 'list（默认）/ get / on / off' },
      id: { type: 'string', description: '能力 id（get / on / off 时给）' },
    },
    async execute(args) {
      const a = String(args.action || 'list').toLowerCase()
      if (a === 'get') {
        return { ok: true, capability: caps.list(home).find((x) => x.id === String(args.id || '')) || null }
      }
      if (a === 'on' || a === 'off') return caps.setEnabled(String(args.id || ''), a === 'on', home)
      const list = caps.list(home)
      return { ok: true, summary: { on: list.filter((x) => x.enabled).length, total: list.length }, capabilities: list }
    },
  })

  tool({
    name: 'eye_memory_doc',
    description: '全量记忆文档 / 紧凑索引：action=full（默认）返回全部记忆的 markdown（按天分组、时间倒序、含归档）；'
      + 'action=index 生成 memory/index.jsonl + index.md；action=write 把全文写到 memory/full.md 并回路径。',
    parameters: {
      action: { type: 'string', description: 'full（默认）/ index / write' },
    },
    async execute(args) {
      const a = String(args.action || 'full').toLowerCase()
      try { caps.markUsed('memory-doc', a, home) } catch { /* 使用记录写不了不影响 */ }
      if (a === 'index') return store.buildIndex()
      const doc = store.memoryDoc()
      if (a === 'write') {
        const f = join(home, 'memory', 'full.md')
        writeFileSync(f, doc.markdown, 'utf8')
        return { ok: true, path: f, chars: doc.markdown.length }
      }
      return doc
    },
  })

}
