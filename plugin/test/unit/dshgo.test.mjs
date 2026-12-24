import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  attachDshGo, devicesData, memoryData, memorySourceData, memorySourceLines, memoryView, meshTaskRows,
  plainProjection, stripData, stripHtmlComments, tasksData,
} from '../../lib/host/dshgo.mjs'

const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'we-dshgo-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

test('dshGo 清单：两个胶囊 + 状态条 + 三个面板 + 三个设置入口，id 全插件唯一', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  const m = pkg.dshGo
  assert.equal(m.v, 1)
  const all = [...m.contributes['composer.actions'], ...m.contributes['composer.strip'], ...m.contributes['settings.items'], ...m.contributes.panels]
  assert.equal(new Set(all.map((x) => x.id)).size, all.length)
  assert.deepEqual(m.contributes['composer.actions'].map((x) => x.id), ['xi', 'open-memory'])
  assert.deepEqual(m.contributes.panels.map((p) => p.id), ['memory', 'devices', 'tasks'])
  assert.equal(m.contributes.panels.every((p) => p.placement.includes('session.tab')), true)
  const settings = m.contributes['settings.items']
  const panelIds = new Set(m.contributes.panels.map((p) => p.id))
  assert.equal(settings.length, 3)
  assert.equal(settings.every((s) => s.group === 'plugins' && s.kind === 'panel' && panelIds.has(s.panel)), true)
  assert.deepEqual(settings.map((s) => s.panel), ['memory', 'devices', 'tasks'])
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
  assert.deepEqual([...regs.panels.keys()], ['memory', 'devices', 'tasks'])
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
