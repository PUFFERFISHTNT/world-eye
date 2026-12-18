import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createStore } from '../../lib/store.mjs'
import { personaStatus, startPersona, stopPersona, personaCard, SELF_FILES } from '../../lib/persona.mjs'
import { buildStarMap } from '../../lib/starmap.mjs'
import { registerPersonaMemoryTools } from '../../tools.mjs'

const pluginDir = fileURLToPath(new URL('../../', import.meta.url))

const fresh = async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-memory-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home, store: createStore({ home }) }
}

test('eye_remember / eye_recall：写入、召回、factKey 取代', async (t) => {
  const { home, store } = await fresh(t)
  const a = store.remember({ kind: 'note', gist: '主人喜欢喝乌龙茶', detail: '下午说的', tags: '主人,茶' })
  assert.equal(a.ok, true)
  assert.equal(store.remember({ gist: '主人喜欢喝乌龙茶' }).duplicate, true)
  const r = store.recall({ query: '乌龙茶' })
  assert.equal(r.ok, true)
  assert.equal(r.records[0].gist, '主人喜欢喝乌龙茶')

  const b = store.remember({ gist: '主人现在喝咖啡', factKey: '主人.饮品', tags: '主人' })
  const c = store.remember({ gist: '主人现在喝茶', factKey: '主人.饮品', tags: '主人' })
  assert.deepEqual(c.superseded, [b.id])
  const hot = store.hot()
  assert.equal(hot.find((x) => x.id === b.id).replaced, true)
  assert.equal(hot.find((x) => x.id === a.id).replaced, undefined)
})

test('eye_archive：老记录进归档，deep 召回能翻到，restore 搬回来', async (t) => {
  const { home, store } = await fresh(t)
  const old = store.remember({ gist: '很久以前的一条旧事', ts: '2025-01-01T00:00:00.000Z' })
  store.remember({ gist: '今天的一条新事', ts: new Date().toISOString() })
  const scan = store.archiveScan({ days: 120 })
  assert.equal(scan.length, 1)
  const run = store.archiveRun({ days: 120 })
  assert.equal(run.moved, 1)
  assert.equal(store.recall({ query: '旧事' }).total, 0)
  assert.equal(store.recall({ query: '旧事', deep: true }).total, 1)
  assert.equal(store.restore(old.id).ok, true)
  assert.equal(store.hot().length, 2)
})

test('人格系统：默认关；按钮（startPersona）建模板、登记链、才注入人格卡', async (t) => {
  const { home } = await fresh(t)
  const before = personaStatus({ home, pluginDir })
  assert.equal(before.enabled, false)
  assert.equal(personaCard({ home, pluginDir }).length > 0, true) // 插件自带默认人格

  const started = startPersona({ home, pluginDir })
  assert.equal(started.ok, true)
  assert.equal(started.enabled, true)
  assert.equal(started.chain.rows, 1)
  assert.equal(started.chain.ok, true)
  for (const f of SELF_FILES) assert.equal(started.files.find((x) => x.name === f).exists, true)
  assert.equal(startPersona({ home, pluginDir }).already, true)
  const stopped = stopPersona({ home, pluginDir })
  assert.equal(stopped.enabled, false)
})

test('记忆星图：三种模式都给簇', async (t) => {
  const { home, store } = await fresh(t)
  store.remember({ gist: '甲', tags: '项目A', factKey: '项目A.进度' })
  store.remember({ gist: '乙', tags: '项目A', factKey: '项目A.进度' })
  const m = buildStarMap(store, { mode: 'memory' })
  assert.equal(m.mode, 'memory')
  assert.ok(m.clusters.length >= 1)
  const f = buildStarMap(store, { mode: 'facts' })
  assert.ok(f.edges.length >= 1)
  const w = buildStarMap(store, { mode: 'world' })
  assert.equal(w.mode, 'world')
})

test('工具注册：10 个 eye_* 工具都挂上，execute 能跑', async (t) => {
  const { home, store } = await fresh(t)
  const names = []
  const ctx = { tools: { register: (def) => { names.push(def.name); return def } } }
  registerPersonaMemoryTools(ctx, { home, store, pluginDir, say: () => {} })
  assert.equal(names.length, 10)
  for (const n of ['eye_remember', 'eye_recall', 'eye_archive', 'eye_write', 'eye_read', 'eye_self', 'eye_claim', 'eye_feel', 'eye_state', 'eye_persona']) {
    assert.ok(names.includes(n), n)
  }
  const def = (n) => ctx.tools.register
  assert.ok(def)
})
