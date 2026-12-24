import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  attachDshGo, devicesData, doorData, doorView, memoryData, memorySourceData, memorySourceLines, memoryView,
  meshTaskRows, plainProjection, stripData, stripHtmlComments, tasksData,
} from '../../lib/host/dshgo.mjs'

const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'we-dshgo-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

test('dshGo 清单：两个胶囊（上限 2）+ 一个加号面板工具 + 状态条 + 四个面板 + 四个设置入口，id 全插件唯一', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  const m = pkg.dshGo
  assert.equal(m.v, 1)
  const all = [
    ...m.contributes['composer.actions'], ...m.contributes['composer.tools'], ...m.contributes['composer.strip'],
    ...m.contributes['settings.items'], ...m.contributes.panels,
  ]
  assert.equal(new Set(all.map((x) => x.id)).size, all.length)
  // 桥接对 composer.actions 的上限是 2/插件（manifest.js LIMITS.perPlugin）：超了第 3 个直接丢，
  // 所以「她记得什么」改挂 composer.tools（加号面板），门房胶囊留在胶囊行。
  assert.deepEqual(m.contributes['composer.actions'].map((x) => x.id), ['xi', 'open-door'])
  assert.ok(m.contributes['composer.actions'].length <= 2)
  assert.deepEqual(m.contributes['composer.tools'].map((x) => x.id), ['open-memory'])
  assert.equal(m.contributes['composer.tools'][0].panel, 'memory')
  assert.deepEqual(m.contributes.panels.map((p) => p.id), ['memory', 'devices', 'tasks', 'door'])
  assert.equal(m.contributes.panels.every((p) => p.placement.includes('session.tab')), true)
  const settings = m.contributes['settings.items']
  const panelIds = new Set(m.contributes.panels.map((p) => p.id))
  assert.equal(settings.length, 4)
  assert.equal(settings.every((s) => s.group === 'plugins' && s.kind === 'panel' && panelIds.has(s.panel)), true)
  assert.deepEqual(settings.map((s) => s.panel), ['memory', 'devices', 'tasks', 'door'])
})

test('她记得什么：投影去注释、去井号；最近记下的带 kind 与日期', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, 'memory'), { recursive: true })
  writeFileSync(join(root, 'memory', 'projection.md'),
    '<!-- 记忆投影 · 12-23 -->\n# 记忆投影 · 12-23 19:54\n\n## 长期事实\n- 一\n- 二\n')
  const world = { recall: () => ({ records: [{ id: '1', kind: 'note', gist: '记一句', ts: '2026-12-23T01:02:03Z' }] }) }
  const d = await memoryData({ root, world, locale: 'zh-CN' })
  assert.ok(d.projection.startsWith('记忆投影'))
  assert.equal(d.projection.includes('<!--'), false)
  assert.equal(d.projection.includes('##'), false)
  assert.equal(d.recentCount, '1')
  assert.equal(d.recent[0].title, '记一句')
  assert.match(d.recent[0].subtitle, /记住的/)
  assert.equal(stripHtmlComments('a\n<!-- b -->\nc').includes('<!--'), false)
  assert.equal(plainProjection('## 标题\n正文'), '标题\n正文')
  assert.equal(memoryView('en').type, 'stack')
})

test('设备：collectDevices 那一份，有数就给 metric', (t) => {
  const root = tmp(t)
  const d = devicesData(root, 'zh-CN')
  assert.equal(Number.isInteger(Number(d.total)), true)
  assert.ok(Array.isArray(d.devices))
  assert.ok(d.devices.length >= 1)
})

test('任务：dispatch 没有时读 tasks/*.json，按时间倒序', (t) => {
  const root = tmp(t)
  mkdirSync(join(root, 'tasks'), { recursive: true })
  writeFileSync(join(root, 'tasks', 'a.json'), JSON.stringify({ id: 'a', title: '旧任务', target: 'mac', status: 'done', updatedAt: '2026-12-20T01:00:00Z' }))
  writeFileSync(join(root, 'tasks', 'b.json'), JSON.stringify({ id: 'b', title: '新任务', target: 'vps', status: 'running', updatedAt: '2026-12-23T01:00:00Z' }))
  const rows = meshTaskRows(root)
  assert.deepEqual(rows.map((r) => r.id), ['b', 'a'])
  const d = tasksData(root, 'zh-CN')
  assert.equal(d.total, '2')
  assert.equal(d.tasks[0].title, '新任务')
  assert.match(d.tasks[0].subtitle, /在跑/)
})

test('状态条：≤24 字，带人格与设备', (t) => {
  const root = tmp(t)
  const s = stripData({ root, sessionPersona: () => ({ status: 200, on: true, label: '汐' }), sessionId: 's1', locale: 'zh-CN' })
  assert.ok([...s.text].length <= 24)
  assert.match(s.text, /汐 开/)
  assert.match(s.text, /设备 \d+\/\d+ 在线/)
  const off = stripData({ root, sessionPersona: () => ({ status: 503 }), sessionId: 's1', locale: 'zh-CN' })
  assert.equal(off.text.includes('汐'), false)
})

test('attachDshGo：注册 5 个入口，视图能取、数据能推、汐胶囊能翻人格', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, 'memory'), { recursive: true })
  writeFileSync(join(root, 'memory', 'projection.md'), '# 记忆投影\n- 一条\n')
  const regs = { panels: new Map(), strips: new Map(), handlers: new Map() }
  const ctx = {
    inject: (deps, cb) => cb({
      dshGo: {
        on: (id, fn) => regs.handlers.set(id, fn),
        panel: (id, def) => regs.panels.set(id, def),
        strip: (id, fn) => regs.strips.set(id, fn),
      },
    }),
  }
  let on = false
  const sessionPersona = (id, wanted) => {
    if (wanted === undefined) return { status: 200, on, label: '汐' }
    on = wanted
    return { status: 200, on, label: '汐' }
  }
  const ok = attachDshGo({ ctx, world: { root, recall: () => ({ records: [] }) }, sessionPersona })
  assert.equal(ok, true)
  assert.deepEqual([...regs.panels.keys()], ['memory', 'devices', 'tasks', 'door'])
  assert.equal(regs.strips.has('world-eye-strip'), true)
  assert.equal(regs.handlers.has('xi'), true)

  const view = regs.panels.get('memory').view({}, { locale: 'zh-CN' })
  assert.equal(view.type, 'stack')

  const data = await new Promise((resolve) => {
    const cancel = regs.panels.get('memory').data({}, (d) => resolve(d), { locale: 'zh-CN' })
    t.after(() => { try { cancel() } catch { /* ignore */ } })
  })
  assert.match(data.projection, /记忆投影/)

  assert.deepEqual(regs.handlers.get('xi')({ sessionId: 's1' }, { locale: 'zh-CN' }), { toast: '汐 已开' })
  assert.deepEqual(regs.handlers.get('xi')({ sessionId: 's1' }, { locale: 'zh-CN' }), { toast: '汐 已关' })
  assert.equal(regs.handlers.get('xi')({}, { locale: 'zh-CN' }).toast, '先打开一个对话再点')
})

test('配对记忆来源：配了 Mac 就报水位；没配对点同步只回「还没配对」', async (t) => {
  const root = tmp(t)
  assert.equal(memorySourceData(root).kind, 'local')
  assert.match(memorySourceLines(root, 'zh-CN').source, /本机/)
  assert.match(memorySourceLines(root, 'zh-CN').persona, /还没拉过/)

  mkdirSync(join(root, 'state', 'memory-authority'), { recursive: true, mode: 0o700 })
  writeFileSync(join(root, 'state', 'memory-authority', 'binding.json'), JSON.stringify({
    generation: 'gen-1',
    paired: { base: 'https://192.168.40.3:47826', keyPin: 'a'.repeat(64),
      hostId: '11111111-1111-1111-1111-111111111111', peerId: '22222222-2222-2222-2222-222222222222',
      credential: 'b'.repeat(64) },
  }), { mode: 0o600 })
  writeFileSync(join(root, 'state', 'pair-memory.json'), JSON.stringify({
    generation: 'gen-1', cursor: { generation: 'gen-1', scope: 'public', limit: 20, seq: 7, digest: 'd'.repeat(64) },
    records: [], pulledAt: '2026-12-23T13:45:00.000Z',
  }), { mode: 0o600 })
  assert.deepEqual(memorySourceData(root).kind, 'paired')
  assert.equal(memorySourceData(root).seq, 7)
  assert.match(memorySourceLines(root, 'zh-CN').source, /Mac · 水位 7/)

  // 没配对的设备：memory 面板的「同步」按钮只回一句「还没配对」，不发请求
  const bare = tmp(t)
  const regs = { panels: new Map() }
  const ctx = { inject: (deps, cb) => cb({ dshGo: {
    on: () => {}, panel: (id, def) => regs.panels.set(id, def), strip: () => {},
  } }) }
  attachDshGo({ ctx, world: { root: bare, recall: () => ({ records: [] }) } })
  const result = await regs.panels.get('memory').actions.sync({}, { locale: 'zh-CN' })
  assert.equal(result.toast, '这台设备还没配对 Mac 的共享记忆')
})

test('门房面板：没配中继就说没配；配了读最后 20 条；v2 有输入框、老 App 退回 v1', async (t) => {
  const root = tmp(t)
  assert.match((await doorData({ root, locale: 'zh-CN' })).state, /还没配中继/)
  assert.equal(doorView('zh-CN', {}).v, 1)
  assert.equal(doorView('zh-CN', { components: ['textField', 'form'] }).v, 2)

  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'door-relay.json'), JSON.stringify({ url: 'https://relay.example/door-relay', token: 'x'.repeat(24) }))
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (init?.method === 'POST') return new Response(JSON.stringify({ ok: true, seq: 3 }), { status: 200 })
    return new Response(JSON.stringify({ ok: true, lastSeq: 3, messages: [
      { seq: 2, from: 'owner', text: '在吗', at: Date.now() - 60_000 },
      { seq: 3, from: 'door', text: '在', at: Date.now() },
    ] }), { status: 200 })
  }
  const d = await doorData({ root, locale: 'zh-CN', fetchImpl })
  assert.equal(d.messages.length, 2)
  assert.equal(d.messages[0].title, '在吗')
  assert.match(d.messages[0].subtitle, /^我 · /)
  assert.match(d.messages[1].subtitle, /^汐 · /)
  assert.match(d.state, /已连上 · 水位 3/)
  assert.match(calls[0].url, /\/v1\/messages\?tail=20$/)
  assert.equal(calls[0].init.headers.authorization, `Bearer ${'x'.repeat(24)}`)

  // 中继连不上：不抛，给一行「中继连不上」
  const off = await doorData({ root, locale: 'zh-CN', fetchImpl: async () => { throw new Error('offline') } })
  assert.match(off.state, /中继连不上/)

  // 面板的 send：没配置时只回一句 toast；配置了回 pending + result
  const regs = { panels: new Map() }
  const ctx = { inject: (deps, cb) => cb({ dshGo: { on: () => {}, panel: (id, def) => regs.panels.set(id, def), strip: () => {} } }) }
  attachDshGo({ ctx, world: { root, recall: () => ({ records: [] }) } })
  const empty = regs.panels.get('door').actions.send({}, { locale: 'zh-CN', value: { values: { 'data.draft': '  ' } } })
  assert.equal(empty.toast, '先写一句再发')
  const pending = regs.panels.get('door').actions.send({}, { locale: 'zh-CN', value: { values: { 'data.draft': '你好' } } })
  assert.equal(pending.pending.label, '发送中')
  assert.equal(typeof pending.result, 'function')
})

test('门房面板：只走中继开关 —— data 读 /v1/settings，v2 有 options，action 写 settings', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'door-relay.json'), JSON.stringify({ url: 'https://relay.example/door-relay', token: 'x'.repeat(24) }))
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), init })
    if (String(url).endsWith('/v1/settings')) {
      return new Response(JSON.stringify({ ok: true, settings: { relayOnly: true } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, lastSeq: 1, messages: [] }), { status: 200 })
  }
  const d = await doorData({ root, locale: 'zh-CN', fetchImpl })
  assert.equal(d.relayOnly, 'on')
  assert.ok(seen.some((c) => /\/v1\/settings$/.test(c.url)))

  const v2 = doorView('zh-CN', { components: ['textField', 'form'] })
  const json = JSON.stringify(v2)
  assert.match(json, /"id":"setRelayOnly"/)
  assert.match(json, /data\.relayOnly/)
  assert.match(json, /只走中继/)

  const regs = { panels: new Map() }
  const ctx = { inject: (deps, cb) => cb({ dshGo: { on: () => {}, panel: (id, def) => regs.panels.set(id, def), strip: () => {} } }) }
  attachDshGo({ ctx, world: { root, recall: () => ({ records: [] }) } })
  const act = regs.panels.get('door').actions.setRelayOnly({}, { locale: 'zh-CN', value: { value: 'on' } })
  assert.equal(act.pending.label, '保存中')
  assert.equal(typeof act.result, 'function')
  // 延后结果只允许 insert / copy / toast / patch：refresh 会被桥拒掉（/runtime/effects/0 + violation）。
  const oldFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init })
    return new Response(JSON.stringify({ ok: true, settings: { relayOnly: true } }), { status: 200 })
  }
  try {
    const effects = await act.result()
    assert.equal(effects.some((e) => e.type === 'refresh' || e.refresh !== undefined), false)
    assert.deepEqual(effects[0], { patch: { relayOnly: 'on' } })
    assert.ok(effects.some((e) => e.toast))
  } finally {
    globalThis.fetch = oldFetch
  }
})
