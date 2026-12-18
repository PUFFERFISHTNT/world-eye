import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createStore } from '../../lib/store.mjs'
import { buildFtsIndex, searchFts, ftsStats, ensureFts, tokensOf, bodyOf } from '../../lib/fts.mjs'
import { registerPersonaMemoryTools } from '../../tools.mjs'

const fresh = async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-memory-fts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home }
}

test('fts：分词和 body 权重（gist 重复 3 次、tags/why 2 次），空/短词不进索引', () => {
  assert.deepEqual(tokensOf('额度 算错'), ['额度', '算错'])
  assert.ok(tokensOf('记忆怎么才稳').includes('记忆'))
  assert.deepEqual(tokensOf('。'), [])
  const body = bodyOf({ gist: '乌龙茶', tags: ['饮品'], why: '喜欢', detail: '下午喝的' })
  assert.equal((body.match(/乌龙/g) || []).length >= 3, true, 'gist 的词应重复进 body')
  assert.ok(body.includes('饮品'))
})

test('fts：建索引 → 搜得到（按 bm25 排）、统计对、增量/删记录跟着变', async (t) => {
  const { home } = await fresh(t)
  const store = createStore({ home })
  const a = store.remember({ gist: '今天喝了乌龙茶', detail: '下午去店里买的', tags: '饮品' })
  const b = store.remember({ gist: '修好了 DSH 崩溃的 bug', detail: 'dns-rescue 同步回调', tags: 'bug' })
  // 没建索引时 searchFts 返回 null（调用方静默退回 BM25）
  assert.equal(searchFts(home, '乌龙茶'), null)
  const r1 = buildFtsIndex({ home, records: store.all({ deep: true }) })
  assert.equal(r1.ok, true)
  assert.equal(r1.total, 2)
  assert.equal(r1.added, 2)
  assert.ok(existsSync(join(home, 'memory', 'index.sqlite')))

  const hits = searchFts(home, '乌龙茶', { limit: 5 })
  assert.equal(hits[0].id, a.id)
  assert.ok(hits.every((h) => typeof h.score === 'number'))
  const onlyKind = searchFts(home, '乌龙茶 bug', { kind: 'insight' })
  assert.ok(onlyKind.every((h) => h.id !== b.id), 'kind 过滤生效')

  // 增量：没改 → 全复用
  const r2 = buildFtsIndex({ home, records: store.all({ deep: true }) })
  assert.equal(r2.added + r2.updated, 0)
  // 新写一条 → 只加它
  store.remember({ gist: '鲟鱼计划改名三次' })
  const r3 = buildFtsIndex({ home, records: store.all({ deep: true }) })
  assert.equal(r3.added, 1)
  assert.equal(searchFts(home, '鲟鱼').length >= 1, true)
  assert.equal(ensureFts(home, store.all({ deep: true })), true, '索引是新的 → ensureFts 直接 true')
  const s = ftsStats(home)
  assert.equal(s.exists, true)
  assert.equal(s.docs, 3)
})

test('fts：整库重建（--rebuild）→ 记录删了索引里也不留', async (t) => {
  const { home } = await fresh(t)
  const records = [
    { id: 'a', gist: '甲苹果', ts: '2026-12-01T00:00:00Z' },
    { id: 'b', gist: '乙香蕉', ts: '2026-12-02T00:00:00Z' },
  ]
  assert.equal(buildFtsIndex({ home, records }).ok, true)
  assert.equal(searchFts(home, '苹果')[0].id, 'a')
  const r = buildFtsIndex({ home, records: [records[0]], rebuild: true })
  assert.equal(r.total, 1)
  assert.equal(searchFts(home, '香蕉').length, 0, '重建后删掉的记录不该还在索引里')
})

test('fts → recall：传 ftsIds 时只加轻加成（不改写主排序），recallMeta.fts 记命中数', async (t) => {
  const { home } = await fresh(t)
  const store = createStore({ home })
  const a = store.remember({ gist: '乌龙茶记' })
  const b = store.remember({ gist: '乌龙茶和别的' })
  const c = store.remember({ gist: '无关的一条' })
  buildFtsIndex({ home, records: store.all({ deep: true }) })
  const plain = store.recall({ query: '乌龙茶' })
  assert.equal(plain.mode, 'bm25-local')
  assert.equal(plain.recallMeta?.fts, undefined)
  const hits = searchFts(home, '乌龙茶', { limit: 60 })
  assert.ok(hits.length >= 2)
  const r = store.recall({ query: '乌龙茶', ftsIds: hits.map((h) => h.id) })
  assert.equal(r.mode, 'bm25-local')
  assert.ok(r.records.some((x) => x.id === a.id || x.id === b.id))
  assert.equal(r.records.some((x) => x.id === c.id), false)
  assert.equal(r.recallMeta.fts.hits, hits.length)
  // 加成是乘性的轻推：前两名还是同一批字面命中的记录，别把无关的 c 拉进来
  assert.equal(r.records[0].id, plain.records[0].id)
})

test('工具层接线：能力舱 fts-index 开着 → eye_recall 并入 FTS 候选 + 轻加成（不改 mode）；关着走 bm25', async (t) => {
  const pluginDir = fileURLToPath(new URL('../../', import.meta.url))
  const { home } = await fresh(t)
  const store = createStore({ home, pluginDir })
  const a = store.remember({ gist: '今天喝了好茶' })
  store.remember({ gist: '无关的一条' })
  buildFtsIndex({ home, records: store.all({ deep: true }) })
  const defs = new Map()
  registerPersonaMemoryTools({ tools: { register: (d) => { defs.set(d.name, d); return d } } }, { home, store, pluginDir, say: () => {} })
  const off = await defs.get('eye_recall').execute({ query: '好茶' })
  assert.equal(off.mode, 'bm25-local')
  writeFileSync(join(home, 'config.json'), JSON.stringify({ capabilities: { 'fts-index': { enabled: true } } }), 'utf8')
  const on = await defs.get('eye_recall').execute({ query: '好茶' })
  assert.equal(on.mode, 'bm25-local')
  assert.equal(on.records.some((x) => x.id === a.id), true)
  assert.ok(on.recallMeta.fts.hits >= 1)
})
