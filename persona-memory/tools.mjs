// tools.mjs —— 人格记忆子系统插件注册的 10 个 eye_* 工具
//
//  记忆  eye_remember / eye_recall / eye_archive
//  文档  eye_write / eye_read / eye_self
//  其他  eye_claim（世界观）/ eye_feel（心情）/ eye_state（状态）/ eye_persona（人格系统开关）
//
// 工具参数表根必须是 type:'object'、additionalProperties:false —— 照 world-eye 的注册器口径。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import * as worldview from './lib/worldview.mjs'
import { writeDoc, readDoc, SELF_TARGETS } from './lib/docs.mjs'
import { personaStatus, startPersona, stopPersona, readSelfFile, writeSelfFile } from './lib/persona.mjs'

const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
}

const safe = (v) => {
  if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
}

const splitList = (v) => String(v == null ? '' : v).split(/[|\n]/).map((x) => x.trim()).filter(Boolean)

/* ── 心情：简单词表（不引依赖） ─────────────────────────────────────────── */
const POSITIVE = ['开心', '高兴', '踏实', '好奇', '兴奋', '满足', '轻松', '得意', '来劲', '暖', '安心', '喜欢']
const NEGATIVE = ['累', '闷', '难过', '烦', '焦虑', '沮丧', '生气', '害怕', '委屈', '失落', '不安']

function readMood(home) {
  try { return JSON.parse(readFileSync(join(home, 'state', 'mood.json'), 'utf8')) } catch { return { mood: '', note: '', strength: 0, value: 55, at: null } }
}

function feelMood(home, { mood = '', note = '', strength = 2 } = {}) {
  const s = Math.max(1, Math.min(3, Number(strength) || 2))
  const word = String(mood || '').trim()
  let value = 55
  if (POSITIVE.some((w) => word.includes(w))) value = 55 + 8 * s
  else if (NEGATIVE.some((w) => word.includes(w))) value = 55 - 8 * s
  const rec = { mood: word, note: String(note || '').slice(0, 200), strength: s, value, at: new Date().toISOString() }
  mkdirSync(join(home, 'state'), { recursive: true })
  writeFileSync(join(home, 'state', 'mood.json'), `${JSON.stringify(rec, null, 2)}\n`, 'utf8')
  return rec
}

export function registerPersonaMemoryTools(ctx, deps) {
  const { home, store, pluginDir } = deps
  const register = ctx?.tools?.register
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
    if (typeof register !== 'function') { say(`ctx.tools.register 不在，${spec.name} 没挂上`); return null }
    return register(def)
  }

  /* ── 记忆 ─────────────────────────────────────────────────────────── */

  tool({
    name: 'eye_remember',
    description: '把一件事写进记忆库（只追加）。kind：insight（想明白的）/ note（记住的事实）/ question（还没想通的）/ correction（推翻旧判断，带 supersedes）/ preference（喜好）/ world（世界的样子）。'
      + 'gist 一句话结论；detail 细节；why 为什么值得记住——三样都写。'
      + '同一个事实变了：带 factKey="对象.方面"（键里不放值），旧的自动标「已被取代」。'
      + 'evidence：witnessed（亲历/亲跑）/ relayed（转述）/ inferred（推断）/ unknown。',
    parameters: {
      kind: { type: 'string', description: 'insight / note / question / correction / preference / world' },
      gist: { type: 'string', description: '一句话结论（≤60 字最好）' },
      detail: { type: 'string', description: '细节：看到了什么、怎么想的' },
      why: { type: 'string', description: '为什么值得记住' },
      tags: { type: 'string', description: '标签，逗号分隔' },
      factKey: { type: 'string', description: '事实键「对象.方面」；同一个键只留最新，旧条自动标 replaced' },
      supersedes: { type: 'string', description: 'kind=correction 时：被推翻的那条 id' },
      evidence: { type: 'string', description: 'witnessed / relayed / inferred / unknown' },
      importance: { type: 'number', description: '0–1，这条有多重要' },
      longTerm: { type: 'boolean', description: 'true=长期事实（永远不会被归档）' },
      visibility: { type: 'string', description: 'public（可公开说）/ private（只给自己看）' },
      title: { type: 'string', description: '原标题（可选）' },
      url: { type: 'string', description: '原始链接（可选）' },
      ref: { type: 'string', description: '来源标识（BV号 / URL / id）' },
      source: { type: 'string', description: '来源类型：bilibili / web / life …' },
      emotion: { type: 'number', description: '-1–1：这件事带多强的情绪' },
    },
    async execute(args) { return store.remember(args) },
  })

  tool({
    name: 'eye_recall',
    description: '向记忆库查过去的事实、细节和更正。先用具体关键词；默认查热库，deep=true 连归档一起翻。'
      + 'tag 只在这个标签里找；kind 只找某一类；days 只看最近 N 天；full=true 给整条 detail/why；maxChars 控制返回量。',
    parameters: {
      query: { type: 'string', description: '想回忆什么' },
      tag: { type: 'string', description: '只在这个标签里找' },
      kind: { type: 'string', description: '只找某一类（insight/note/question/correction/preference/world）' },
      limit: { type: 'number', description: '返回几条（默认 8）' },
      days: { type: 'number', description: '只看最近 N 天' },
      before: { type: 'string', description: '只要这个时间以前的（YYYY-MM-DD）' },
      after: { type: 'string', description: '只要这个时间以后的（YYYY-MM-DD）' },
      deep: { type: 'boolean', description: 'true = 连归档里很久以前的一起搜' },
      full: { type: 'boolean', description: 'true = 返回整条记录（detail/why 不截断）' },
      maxChars: { type: 'number', description: '字符预算' },
    },
    async execute(args) { return store.recall(args) },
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

  /* ── 文档 ─────────────────────────────────────────────────────────── */

  tool({
    name: 'eye_write',
    description: '写东西。target：brief（简报）/ journal（公开日记）/ private（私人日记）/ letter（信）/ identity（我是谁）/ anchor / style-rules / voice / questions（没想通的问题）/ taste（口味）/ capabilities（我会什么）/ goals（目标与进度）/ privacy（隐私红线）。'
      + '简报和日记默认追加，identity / anchor / style-rules / voice / privacy 默认覆盖。',
    parameters: {
      target: { type: 'string', description: 'brief / journal / private / letter / identity / anchor / style-rules / voice / questions / taste / capabilities / goals / privacy' },
      content: { type: 'string', description: '正文（markdown 可以）' },
      append: { type: 'boolean', description: 'true=追加 false=覆盖（留空按 target 的默认）' },
      day: { type: 'string', description: '写哪一天（YYYY-MM-DD，默认今天）' },
    },
    async execute(args) {
      return writeDoc(home, String(args.target || 'brief'), args.content, { append: typeof args.append === 'boolean' ? args.append : null, day: String(args.day || new Date().toISOString().slice(0, 10)) })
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
      return readDoc(home, String(args.target || 'brief'), { day: String(args.day || new Date().toISOString().slice(0, 10)), days: Number(args.days) || 1 })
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
    async execute(args) { return { ok: true, ...feelMood(home, args) } },
  })

  tool({
    name: 'eye_state',
    description: '看自己的状态：记忆条数、人格系统开没开、连续性链、心情、最近记忆卡。',
    parameters: {},
    async execute() {
      const st = personaStatus({ home, pluginDir })
      return { ok: true, home, memory: store.stats(), persona: { enabled: st.enabled, startedAt: st.startedAt, chain: st.chain, line: st.line, cardChars: st.cardChars }, mood: readMood(home) }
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
      if (a === 'start') return startPersona({ home, pluginDir })
      if (a === 'stop') return stopPersona({ home, pluginDir })
      return personaStatus({ home, pluginDir })
    },
  })
}
