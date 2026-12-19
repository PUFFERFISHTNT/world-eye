import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createStore } from '../../lib/store.mjs'
import { localDay } from '../../lib/day.mjs'
import { writeDoc } from '../../lib/docs.mjs'
import { readMood, feelMood } from '../../lib/mood-store.mjs'
import * as growth from '../../lib/growth.mjs'
import { ownerExplicitSignals, userTextFromMessages } from '../../lib/owner-explicit.mjs'
import { outcomeFeedbackSignals } from '../../lib/outcome-auto.mjs'
import * as caps from '../../lib/capabilities.mjs'
import * as neuron from '../../lib/neuron.mjs'
import { personaStatus, startPersona, stopPersona, personaCard, SELF_FILES } from '../../lib/persona.mjs'
import { buildContextSection } from '../../lib/context.mjs'
import { buildProjection, writeProjection, readProjection } from '../../lib/project.mjs'
import { registerPersonaMemoryTools } from '../../tools.mjs'
import { createConsoleApp } from '../../console/app.mjs'
import { apply as applyPlugin } from '../../index.js'

const pluginDir = fileURLToPath(new URL('../../', import.meta.url))
const fresh = async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-memory-sys-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home, store: createStore({ home, pluginDir }) }
}

test('心情六通道：记一次有方向有冲量，重复触发不重复计分，没给词只记话', async (t) => {
  const { home } = await fresh(t)
  const before = readMood(home)
  assert.equal(before.value, 55)
  const r1 = feelMood(home, { mood: '特别开心', note: '测试', strength: 3 })
  assert.ok(r1.value > 55)
  assert.ok(r1.delta > 0)
  assert.ok(r1.channelsView.length >= 1)
  const r2 = feelMood(home, { mood: '特别开心', note: '测试', strength: 3 })
  assert.equal(r2.duplicate, true)
  const r3 = feelMood(home, { mood: '', note: '只是随口一句' })
  assert.equal(r3.word, '')
  assert.equal(r3.delta, 0)
  const r4 = feelMood(home, { mood: '有点累', note: '跑了一天', strength: 2 })
  assert.ok(r4.value < r1.value)
  assert.ok(readMood(home).history.length >= 3)
})

test('长势（自进化）：10 轮结算，只认三类信号，夸奖不进参数，边界夹住', async (t) => {
  const { home } = await fresh(t)
  const v0 = growth.loadGrowth(home)
  assert.equal(v0.dials.verbosity, growth.DEFAULTS.verbosity)
  for (let i = 0; i < 9; i += 1) growth.settleTurn(home, { clean: true, signals: ['praise:好棒'] })
  assert.equal(growth.loadGrowth(home).turns, 9)
  const r = growth.settleTurn(home, { clean: true, signals: ['self_judged:verbosity_down', 'owner_explicit:short'] })
  assert.equal(growth.loadGrowth(home).turns, 10)
  assert.ok(r.moved.length >= 1)
  const v1 = growth.loadGrowth(home)
  assert.ok(v1.dials.verbosity < v0.dials.verbosity)
  assert.ok(v1.dials.verbosity >= growth.BOUNDS.verbosity[0])
  assert.equal(v1.batch.length, 0)
  // 拒绝类的信号被忽略
  const r2 = growth.settleBatch({ dials: { ...growth.DEFAULTS }, batch: [{ clean: true, signals: ['praise:x'] }] }, {})
  assert.ok(r2.ignored.includes('praise:x'))
  assert.equal(r2.moved.length, 0)
})

test('自动长势：maybeAutoTick 时间闸；上次 tick 后写过记忆就算一轮', async (t) => {
  const { home, store } = await fresh(t)
  const first = growth.maybeAutoTick(home, { at: Date.now() })
  assert.equal(first.sketched, false)
  assert.equal(first.reason, 'first-tick')
  // 时间闸：刚 tick 过，再进来直接跳
  const soon = growth.maybeAutoTick(home, { at: Date.now() })
  assert.equal(soon.sketched, false)
  assert.equal(soon.reason, 'too-soon')
  // 把 lastTickAt 往回拨 1 小时：还没产出 → no-output
  const rewind = (ms) => {
    const s = growth.loadGrowth(home)
    growth.saveGrowth(home, { ...s, lastTickAt: Date.now() - ms })
  }
  rewind(3600_000)
  const noOut = growth.maybeAutoTick(home)
  assert.equal(noOut.reason, 'no-output')
  assert.equal(growth.loadGrowth(home).turns, 0)
  // 写一条记忆 = 有产出 → 记一轮干净
  store.remember({ gist: '自动长势测试：写了一条记忆算产出' })
  rewind(3600_000)
  const r = growth.maybeAutoTick(home)
  assert.equal(r.sketched, true)
  assert.equal(r.clean, true)
  const g = growth.loadGrowth(home)
  assert.equal(g.turns, 1)
  assert.equal(g.cleanTurns, 1)
})

test('自评信号入队：只是先排着，自动长势记轮时带走；非白名单不进队列，没记不成轮就留着', async (t) => {
  const { home, store } = await fresh(t)
  const first = growth.maybeAutoTick(home, { at: Date.now() })
  assert.equal(first.reason, 'first-tick')
  const q = growth.queueSignals(home, 'praise:好棒,self_judged:verbosity_down', { src: 'test' })
  assert.deepEqual(q.queued, ['self_judged:verbosity_down'])
  assert.deepEqual(q.ignored, ['praise:好棒'])
  assert.equal(q.pending, 1)
  assert.equal(growth.pendingSignals(home).length, 1)
  // 30 分钟闸没过：队列留着，不记轮
  const soon = growth.maybeAutoTick(home)
  assert.equal(soon.reason, 'too-soon')
  assert.equal(growth.pendingSignals(home).length, 1)
  // 时间闸过、有产出：记一轮，队里的信号带进这一批，队列清空
  store.remember({ gist: '自评信号自动长势测试：写了一条记忆' })
  const s = growth.loadGrowth(home)
  growth.saveGrowth(home, { ...s, lastTickAt: Date.now() - 3600_000 })
  const r = growth.maybeAutoTick(home)
  assert.equal(r.sketched, true)
  assert.deepEqual(r.tookSignals, ['self_judged:verbosity_down'])
  const g = growth.loadGrowth(home)
  assert.deepEqual(g.batch.at(-1).signals, ['self_judged:verbosity_down'])
  assert.equal(growth.pendingSignals(home).length, 0, '记完一轮队列清空')
})

test('本机日期：默认「今天」按本机时区（不是 UTC）；自动长势读当天 comms', async (t) => {
  const { home } = await fresh(t)
  assert.equal(localDay(new Date(2026, 11, 19, 0, 30)), '2026-12-19')
  const w = writeDoc(home, 'journal', '本机日期测试')
  assert.equal(w.path, join(home, 'journal', 'public', `${localDay()}.md`))
  // 干净 home 只放一条今天 comms 的说话：自动长势靠它认「有产出」
  const { home: home2 } = await fresh(t)
  const at = new Date()
  const first = growth.maybeAutoTick(home2, { at: at.getTime() })
  assert.equal(first.reason, 'first-tick')
  const s = growth.loadGrowth(home2)
  growth.saveGrowth(home2, { ...s, lastTickAt: at.getTime() - 3600_000 })
  mkdirSync(join(home2, 'comms'), { recursive: true })
  const p2 = (n) => String(n).padStart(2, '0')
  const hms = `${p2(at.getHours())}:${p2(at.getMinutes())}:${p2(at.getSeconds())}`
  writeFileSync(join(home2, 'comms', `${localDay(at)}.md`), `- ${hms} [feishu] 我发给主人：测试\n`, 'utf8')
  const r = growth.maybeAutoTick(home2, { at: at.getTime() })
  assert.equal(r.sketched, true)
  assert.equal(r.wrote, true)
})

test('index.js 注入：人格开着才注入；注入时按 30 分钟闸自动长势（人格没开不乱记）', async (t) => {
  const { home, store } = await fresh(t)
  const oldEnv = process.env.PERSONA_MEMORY_HOME
  process.env.PERSONA_MEMORY_HOME = home
  t.after(() => { if (oldEnv === undefined) delete process.env.PERSONA_MEMORY_HOME; else process.env.PERSONA_MEMORY_HOME = oldEnv })
  let textFn = null
  const ctx = {
    tools: { register: (d) => d },
    logger: { info: () => {} },
    inject: (_names, cb) => cb({
      effect: (fn) => fn(),
      systemPrompt: { section: (def) => { textFn = def.text; return def } },
    }),
  }
  applyPlugin(ctx)
  assert.equal(typeof textFn, 'function')
  assert.equal(textFn(), '', '人格没启动不注入')
  assert.equal(growth.loadGrowth(home).lastTickAt || 0, 0, '人格没启动不自动长势')
  startPersona({ home, pluginDir })
  assert.ok(textFn().length > 0, '人格启动后才注入')
  assert.ok(growth.loadGrowth(home).lastTickAt > 0, '第一次注入只记基线')
  store.remember({ gist: '注入钩子测试：写了一条记忆' })
  const s = growth.loadGrowth(home)
  growth.saveGrowth(home, { ...s, lastTickAt: Date.now() - 3600_000 })
  textFn()
  assert.equal(growth.loadGrowth(home).turns, 1)
})

test('长势 cue 说清动了哪颗旋钮（lastSettle.moved，不是记轮来由）', async (t) => {
  const { home } = await fresh(t)
  const s = growth.loadGrowth(home)
  growth.saveGrowth(home, {
    ...s, stage: 'familiar',
    dials: { ...growth.DEFAULTS, emotionRate: 0.4 },
    lastSettle: { at: new Date().toISOString(), turn: 10, moved: ['主动 0.40→0.42（这批大多干净收尾）'], why: '自动：session 有产出' },
  })
  const cue = growth.growthCue(home)
  assert.ok(cue.includes('主动 0.40→0.42'), cue)
  assert.ok(!cue.includes('session 有产出'), cue)
})

test('自动长势结算后投影当场刷新：这一轮注入里就看到刚变的旋钮', async (t) => {
  const { home, store } = await fresh(t)
  const oldEnv = process.env.PERSONA_MEMORY_HOME
  process.env.PERSONA_MEMORY_HOME = home
  t.after(() => { if (oldEnv === undefined) delete process.env.PERSONA_MEMORY_HOME; else process.env.PERSONA_MEMORY_HOME = oldEnv })
  let textFn = null
  const ctx = {
    tools: { register: (d) => d },
    logger: { info: () => {} },
    inject: (_names, cb) => cb({
      effect: (fn) => fn(),
      systemPrompt: { section: (def) => { textFn = def.text; return def } },
    }),
  }
  applyPlugin(ctx)
  startPersona({ home, pluginDir })
  textFn() // 基线 tick
  // 摆好：批次里已有 9 轮干净，记一条记忆后正好满 10 轮结算；情绪外化放在能出 cue 的档
  const s = growth.loadGrowth(home)
  growth.saveGrowth(home, {
    ...s, turns: 19, cleanTurns: 19,
    batch: Array.from({ length: 9 }, () => ({ at: new Date().toISOString(), clean: true, signals: [] })),
    dials: { ...growth.DEFAULTS, emotionRate: 0.37 },
  })
  store.remember({ gist: '自动长势结算：这一轮满 10 轮' })
  const s2 = growth.loadGrowth(home)
  growth.saveGrowth(home, { ...s2, lastTickAt: Date.now() - 3600_000 })
  assert.equal(readProjection(home).includes('刚变了一点'), false, '结算前的投影还没这句')
  const text = textFn()
  assert.ok(text.includes('刚变了一点：主动 0.40→0.42'), text)
  assert.ok(text.includes('情绪露得多一点'), text)
  assert.ok(!text.includes('session 有产出'), text)
  const g = growth.loadGrowth(home)
  assert.equal(g.turns, 20)
  assert.ok(g.lastSettle?.moved?.length >= 1)
  assert.equal(caps.usage(home)['growth-dials']?.note, 'auto-tick')
})

test('人格系统：默认关；按钮启动建模板/登记链/才注入；前缀 hash 稳定，改了人格才变', async (t) => {
  const { home } = await fresh(t)
  const before = personaStatus({ home, pluginDir })
  assert.equal(before.enabled, false)
  assert.equal(buildContextSection({ home, pluginDir }).text, '')
  const started = startPersona({ home, pluginDir })
  assert.equal(started.enabled, true)
  assert.equal(started.chain.rows, 1)
  assert.equal(started.chain.ok, true)
  for (const f of SELF_FILES) assert.equal(started.files.find((x) => x.name === f).exists, true)
  assert.equal(startPersona({ home, pluginDir }).already, true)
  assert.ok(personaCard({ home, pluginDir }).length > 0)
  const ctx1 = buildContextSection({ home, pluginDir })
  const ctx2 = buildContextSection({ home, pluginDir })
  assert.ok(ctx1.text.length > 0)
  assert.equal(ctx1.prefixHash, ctx2.prefixHash, '前缀 hash 应稳定')
  assert.ok(ctx1.projectionChars <= 1200)
  assert.ok(ctx1.estTokens > 0)
  const stopped = stopPersona({ home, pluginDir })
  assert.equal(stopped.enabled, false)
  assert.equal(buildContextSection({ home, pluginDir }).text, '')
})

test('记忆投影：cue 把相关旧记忆捞进来，写完记忆自动刷新文件', async (t) => {
  const { home, store } = await fresh(t)
  store.remember({ gist: '老周喜欢在周三下午去钓鱼', tags: '朋友' })
  store.remember({ longTerm: true, gist: '用户住在海边' })
  store.remember({ kind: 'question', gist: '要不要换工作' })
  const built = buildProjection(store, { home, pluginDir, cue: '老周 钓鱼 几点' })
  assert.ok(built.markdown.includes('长期事实'))
  assert.ok(built.markdown.includes('老周喜欢在周三下午去钓鱼'))
  assert.ok(built.data.cuePicked.some((r) => r.gist.includes('钓鱼')))
  assert.ok(built.markdown.includes('要么') || built.markdown.includes('要不要换工作'))
  const out = writeProjection(store, { home, pluginDir })
  assert.ok(out.chars > 0)
})

test('大脑布局：factKey 聚节点、同前缀分团、带 imp/fresh 与坐标，都在脑轮廓内', async (t) => {
  const { home, store } = await fresh(t)
  store.remember({ gist: '项目A 进度一', factKey: '项目A.进度', tags: '项目A' })
  store.remember({ gist: '项目A 进度二', factKey: '项目A.进度', tags: '项目A' })
  store.remember({ gist: '项目A 预算一', factKey: '项目A.预算', tags: '项目A' })
  store.remember({ gist: '项目B 一条', factKey: '项目B.进度', tags: '项目B' })
  const rows = store.hot()
  const g = neuron.buildGraph(rows, { limit: 50, includeSingles: true })
  assert.ok(g.nodes.length >= 3)
  assert.ok(g.stats.superseded >= 1)
  const layout = neuron.brainLayout(g.nodes)
  for (const n of layout.nodes) {
    assert.ok(Number.isFinite(n.bx) && Number.isFinite(n.by))
    assert.equal(neuron.inBrain(n.bx, n.by), true, `${n.id} 应在脑轮廓内`)
    assert.ok(n.imp >= 0 && n.imp <= 1 && n.fresh >= 0 && n.fresh <= 1)
  }
  assert.ok(neuron.brainContour(60).length > 20)
  assert.ok(neuron.brainGyri(4).length >= 0)
  // 召回激活记录在 readActivation 里能看到 warm
  store.recall({ query: '项目A' })
  const act = neuron.loadActivation(home)
  assert.ok(act.byId.size >= 1)
})

test('控制台 HTTP：overview / projection / starmap(brain) / growth / capabilities / health / memory', async (t) => {
  const { home, store } = await fresh(t)
  store.remember({ gist: '控制台测试记忆', factKey: '测试.项' })
  const server = createConsoleApp({ home, pluginDir, store })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const get = async (p) => (await fetch(base + p)).json()
  const post = async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()

  const ov = await get('/api/overview')
  assert.equal(ov.ok, true)
  assert.equal(ov.memory.total, 1)
  assert.ok(ov.context && typeof ov.context.prefixHash === 'string')
  const pr = await get('/api/projection')
  assert.equal(pr.ok, true)
  assert.ok(pr.markdown.includes('控制台测试记忆'))
  const br = await get('/api/starmap?mode=brain')
  assert.equal(br.mode, 'brain')
  assert.ok(Array.isArray(br.nodes) && br.nodes.length >= 1)
  assert.ok(Array.isArray(br.lobes) && br.lobes.length >= 1)
  const gm = await get('/api/starmap?mode=memory')
  assert.ok(Array.isArray(gm.clusters))
  const gr = await get('/api/growth')
  assert.equal(gr.ok, true)
  const caps = await get('/api/capabilities')
  assert.ok(caps.capabilities.length >= 6)
  const offId = caps.capabilities.find((x) => x.status === 'active').id
  const toggled = await post('/api/capabilities', { id: offId, enabled: false })
  assert.equal(toggled.ok, true)
  assert.equal((await get('/api/capabilities')).capabilities.find((x) => x.id === offId).enabled, false)
  await post('/api/capabilities', { id: offId, enabled: true })
  const health = await get('/api/health')
  assert.ok(health.score >= 0 && health.score <= 100)
  const mem = await get('/api/memory?q=控制台')
  assert.equal(mem.records[0].gist, '控制台测试记忆')
  const page = await fetch(base + '/')
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.ok(html.includes('人格记忆') && html.includes('starmap-view.js'), '控制台页面换了新 UI（星图用 starmap-view.js）')
})

test('工具注册：16 个 eye_* 工具挂上，参数根都是 object/additionalProperties:false，关键 execute 能跑', async (t) => {
  const { home, store } = await fresh(t)
  const names = []
  const defs = new Map()
  const ctx = { tools: { register: (def) => { names.push(def.name); defs.set(def.name, def); return def } } }
  registerPersonaMemoryTools(ctx, { home, store, pluginDir, say: () => {} })
  assert.equal(names.length, 16)
  for (const n of ['eye_remember','eye_recall','eye_archive','eye_commit','eye_projection','eye_brain','eye_memory_doc','eye_growth','eye_cap','eye_write','eye_read','eye_self','eye_claim','eye_feel','eye_state','eye_persona']) {
    assert.ok(names.includes(n), n)
  }
  for (const def of defs.values()) {
    assert.equal(def.parameters.type, 'object')
    assert.equal(def.parameters.additionalProperties, false)
  }
  const capDef = defs.get('eye_cap')
  assert.ok(!/不注册工具/.test(capDef.description), 'eye_cap 说明别再写「关着的不注册工具」')
  assert.ok(/调用时跳过/.test(capDef.description) && /立刻生效/.test(capDef.description))
  const run = (n, args) => defs.get(n).execute(args || {})
  const mem = await run('eye_remember', { gist: '工具测试一条' })
  assert.equal(mem.ok, true)
  const rec = await run('eye_recall', { query: '工具测试' })
  assert.ok(rec.records.length >= 1)
  const staged = await run('eye_remember', { gist: '工具待批一条', commit: false })
  assert.equal(staged.staged, true)
  const list = await run('eye_commit', { action: 'list' })
  assert.equal(list.staged.length, 1)
  assert.equal((await run('eye_commit', { action: 'approve', id: staged.id })).ok, true)
  const raw = await run('eye_commit', { action: 'read', id: staged.id })
  assert.equal(raw.ok, true)
  const proj = await run('eye_projection', { action: 'build', cue: '工具' })
  assert.ok(proj.markdown.includes('工具测试一条'))
  const brain = await run('eye_brain', { mode: 'brain' })
  assert.equal(brain.mode, 'brain')
  assert.ok(Array.isArray(brain.nodes))
  const doc = await run('eye_memory_doc', { action: 'index' })
  assert.equal(doc.ok, true)
  const gr = await run('eye_growth', { action: 'tick', clean: true })
  assert.equal(gr.ok, true)
  /* 写日记顺手自评：入队、非白名单被挡；等自动长势记轮带走 */
  const wr = await run('eye_write', { target: 'journal', content: '今天话有点多。', signal: 'self_judged:verbosity_down,praise:好棒' })
  assert.equal(wr.ok, true)
  assert.deepEqual(wr.signals.queued, ['self_judged:verbosity_down'])
  assert.deepEqual(wr.signals.ignored, ['praise:好棒'])
  assert.equal(growth.pendingSignals(home).length, 1)
  const cap = await run('eye_cap', { action: 'list' })
  assert.ok(cap.capabilities.length >= 6)
  const feel = await run('eye_feel', { mood: '踏实', note: '测试' })
  assert.ok(feel.value > 0)
  /* 能力舱「最近使用」不能只接 degrade/semantic/fts：mood/growth/brain/memory-doc 也要记上 */
  const used = caps.usage(home)
  for (const id of ['brain-layout', 'memory-doc', 'growth-dials', 'mood-channels']) {
    assert.ok(used[id]?.n >= 1, `${id} 的最近使用要记上`)
  }
  const st = await run('eye_state', {})
  assert.equal(st.ok, true)
  assert.ok(st.health && typeof st.health.score === 'number')
  const per = await run('eye_persona', { action: 'start' })
  assert.equal(per.enabled, true)
})

test('主人明确的表达要求：只认在说我说话方式的小句（短 / 细），别的不算', async () => {
  const sig = ownerExplicitSignals
  assert.deepEqual(sig('以后短点'), ['owner_explicit:short'])
  assert.deepEqual(sig('以后说话短一点'), ['owner_explicit:short'])
  assert.deepEqual(sig('你写得太长了。'), ['owner_explicit:short'])
  assert.deepEqual(sig('你这条回复太长了'), ['owner_explicit:short'])
  assert.deepEqual(sig('不用写那么长'), ['owner_explicit:short'])
  assert.deepEqual(sig('少说点'), ['owner_explicit:short'])
  assert.deepEqual(sig('可以再细一点'), ['owner_explicit:detail'])
  assert.deepEqual(sig('下次说详细点'), ['owner_explicit:detail'])
  assert.deepEqual(sig('展开说说'), ['owner_explicit:detail'])
  assert.deepEqual(sig('多讲点'), ['owner_explicit:detail'])
  assert.deepEqual(sig('主人怎么挑的也别写的详细'), ['owner_explicit:short'])
  assert.deepEqual(sig('记忆那个部分可以再讲的详细一点'), ['owner_explicit:detail'])
  for (const no of ['这个视频太长了', '这篇文章很详细', '你好棒', '会不会太长了', '刚才那个视频是不是太长了',
    '帮我写个详细点的计划', '这本书的插曲很细', '你回复评论少一点机械化用语', '不要写细节', '',
    // 真主人原话里差点误伤的几句（6739 条全扫时捞出来收紧的）
    '我说的有点多，记得都记录下来一个个做', '不要讲具体的房间号', '再详细看看乡愁',
    '优先把live2D做的精细一点', '你下次能不能不要一个任务长短跑', '视频时长可以压缩一点，别太长',
    '你为什么让他再写', '但是里面没有具体讲义啊', '同型（题面照抄，答案写短版）']) {
    assert.deepEqual(sig(no), [], no)
  }
})

test('index.js pre-step：主人当场说「以后短点」→ owner_explicit 入队，自动长势记轮带走', async (t) => {
  const { home, store } = await fresh(t)
  const oldEnv = process.env.PERSONA_MEMORY_HOME
  process.env.PERSONA_MEMORY_HOME = home
  t.after(() => { if (oldEnv === undefined) delete process.env.PERSONA_MEMORY_HOME; else process.env.PERSONA_MEMORY_HOME = oldEnv })
  let textFn = null
  let preStep = null
  const ctx = {
    tools: { register: (d) => d },
    logger: { info: () => {} },
    inject: (_names, cb) => cb({
      effect: (fn) => fn(),
      systemPrompt: { section: (def) => { textFn = def.text; return def } },
      on: (evt, fn) => { if (evt === 'agent/pre-step') preStep = fn; return () => {} },
    }),
  }
  applyPlugin(ctx)
  assert.equal(typeof preStep, 'function')
  const msg = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  // 人格没启动：不收
  await preStep({ messages: [msg('以后短点')], turn: 1 }, () => {})
  assert.equal(growth.pendingSignals(home).length, 0, '人格没启动不收')
  startPersona({ home, pluginDir })
  textFn() // 第一次注入：记基线
  assert.equal(growth.loadGrowth(home).lastTickAt > 0, true)
  await preStep({ messages: [msg('以后短点')], turn: 2 }, () => {})
  assert.deepEqual(growth.pendingSignals(home).map((x) => x.sig), ['owner_explicit:short'])
  // 同一 turn 的同一段话重入（pre-step 多步回调）不重复入队
  await preStep({ messages: [msg('以后短点')], turn: 2 }, () => {})
  assert.equal(growth.pendingSignals(home).length, 1)
  // 不是主人亲口（source.kind 不是 user）不认
  await preStep({ messages: [{ role: 'user', source: { kind: 'tool' }, content: [{ type: 'text', text: '可以再细一点' }] }], turn: 3 }, () => {})
  assert.equal(growth.pendingSignals(home).length, 1)
  /* pre-step 的 messages 是整个会话的历史：旧的那句「以后短点」还在前面，新一轮只该看最新一条，
     不能把旧话再认一遍 */
  const history = [msg('以后短点'), { role: 'assistant', content: [{ type: 'text', text: '好' }] }, msg('今天天气怎么样')]
  assert.equal(userTextFromMessages(history), '今天天气怎么样')
  await preStep({ messages: history, turn: 4 }, () => {})
  assert.equal(growth.pendingSignals(home).length, 1, '旧消息不能重认')
  // 最新一条还是同一段话（pre-step 多步回调）不重复入队
  await preStep({ messages: history, turn: 5 }, () => {})
  assert.equal(growth.pendingSignals(home).length, 1)
  // 自动长势记轮：写记忆算产出，把队里的 owner_explicit 带进这一批、清空队列
  const s = growth.loadGrowth(home)
  growth.saveGrowth(home, { ...s, lastTickAt: Date.now() - 3600_000 })
  store.remember({ gist: 'pre-step 信号测试：写一条记忆算产出' })
  textFn()
  const g = growth.loadGrowth(home)
  assert.equal(g.turns, 1)
  assert.deepEqual(g.batch[0].signals, ['owner_explicit:short'])
  assert.equal(growth.pendingSignals(home).length, 0)
})

test('outcomeFeedbackSignals：当场退回 / 确认才认，叮嘱、自指、卡顿、新任务不算', () => {
  const sig = outcomeFeedbackSignals
  for (const s of ['不对啊，你去看看动漫角色的嘴，不是这样的啊这样重叠了啊', '还是没修好', '没修好啊',
    '你又搞错了啊', '你完全没改啊', '全部都没改对', '不行不行，不能加噪音', '怎么又自己瞎改了', '没生效']) {
    assert.deepEqual(sig(s), ['outcome:fail'], s)
  }
  for (const s of ['可以了', '好了', '好了！', '搞定', '成了']) assert.deepEqual(sig(s), ['outcome:clean'], s)
  for (const s of ['又卡住了', '别搞错了', '顺序别搞错', '我看错了', '是不是没修好？', '好的', '以后短点',
    '重做设置页面', '']) assert.deepEqual(sig(s), [], s)
})

test('index.js pre-step：主人当场退回 / 确认 → outcome 信号入队，自动长势记轮带走', async (t) => {
  const { home, store } = await fresh(t)
  const oldEnv = process.env.PERSONA_MEMORY_HOME
  process.env.PERSONA_MEMORY_HOME = home
  t.after(() => { if (oldEnv === undefined) delete process.env.PERSONA_MEMORY_HOME; else process.env.PERSONA_MEMORY_HOME = oldEnv })
  let textFn = null
  let preStep = null
  const ctx = {
    tools: { register: (d) => d },
    logger: { info: () => {} },
    inject: (_names, cb) => cb({
      effect: (fn) => fn(),
      systemPrompt: { section: (def) => { textFn = def.text; return def } },
      on: (evt, fn) => { if (evt === 'agent/pre-step') preStep = fn; return () => {} },
    }),
  }
  applyPlugin(ctx)
  const msg = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  startPersona({ home, pluginDir })
  textFn()
  await preStep({ messages: [msg('还是没修好')], turn: 1 }, () => {})
  assert.deepEqual(growth.pendingSignals(home).map((x) => x.sig), ['outcome:fail'])
  await preStep({ messages: [msg('好了')], turn: 2 }, () => {})
  assert.deepEqual(growth.pendingSignals(home).map((x) => x.sig), ['outcome:fail', 'outcome:clean'])
  const s = growth.loadGrowth(home)
  growth.saveGrowth(home, { ...s, lastTickAt: Date.now() - 3600_000 })
  store.remember({ gist: 'outcome pre-step 测试：写一条记忆算产出' })
  textFn()
  const g = growth.loadGrowth(home)
  assert.equal(g.turns, 1)
  assert.deepEqual(g.batch[0].signals, ['outcome:fail', 'outcome:clean'])
  assert.equal(growth.pendingSignals(home).length, 0)
})
