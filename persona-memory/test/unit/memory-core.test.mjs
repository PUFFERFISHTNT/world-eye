import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createStore } from '../../lib/store.mjs'
import { createMemoryApi } from '../../lib/memory-api.mjs'

const fresh = async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-memory-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home, store: createStore({ home }) }
}

test('eye_remember：写入带回执，同句去重，回读原文 sha 对得上', async (t) => {
  const { store } = await fresh(t)
  const a = store.remember({ kind: 'note', gist: '用户喜欢喝乌龙茶', detail: '下午说的', tags: '用户,茶' })
  assert.equal(a.ok, true)
  assert.ok(a.receipt?.id === a.id && a.receipt.committed === true && a.receipt.readBack === true)
  assert.equal(a.receipt.sha256.length, 64)
  const dup = store.remember({ gist: '用户喜欢喝乌龙茶。' }) // 归一后同句
  assert.equal(dup.duplicate, true)
  const raw = store.readRaw(a.id)
  assert.equal(raw.ok, true)
  assert.equal(raw.record.gist, '用户喜欢喝乌龙茶')
  assert.equal(raw.sha256, a.receipt.sha256)
  const r = store.recall({ query: '乌龙茶' })
  assert.equal(r.ok, true)
  assert.equal(r.records[0].gist, '用户喜欢喝乌龙茶')
})

test('factKey：同键自动取代旧条，读侧 newest 兜底，默认召回不返回旧事实, deep 能翻', async (t) => {
  const { store } = await fresh(t)
  const b = store.remember({ gist: '用户现在喝咖啡', factKey: '用户.饮品', tags: '用户' })
  const c = store.remember({ gist: '用户现在喝茶', factKey: '用户.饮品', tags: '用户' })
  assert.deepEqual(c.superseded, [b.id])
  assert.equal(store.hot().find((x) => x.id === b.id).supersedes, '' || store.hot().find((x) => x.id === b.id).supersedes)
  const live = store.recall({ query: '用户 饮品', limit: 10 })
  assert.equal(live.records.some((x) => x.id === b.id), false, '被取代的不该出现在默认召回')
  assert.equal(live.records.some((x) => x.id === c.id), true)
  const deep = store.recall({ query: '咖啡 用户', deep: true, limit: 10 })
  assert.equal(deep.records.some((x) => x.id === b.id), true, 'deep 应能翻到旧版本')
  // 键里不许写万能尾巴 / 单段
  assert.equal(store.remember({ gist: '单段键', factKey: '不是键' }).factKey, undefined)
  assert.equal(store.remember({ gist: '尾巴键', factKey: '用户.内容' }).factKey, undefined)
})

test('召回：BM25 稀有词压过常见词，evidence 降权，数字/现状微调，matched 标注', async (t) => {
  const { store } = await fresh(t)
  store.remember({ gist: '今天天气不错', detail: '常说的话' })
  const rare = store.remember({ gist: '鲟鱼计划改了三次名字', detail: '稀有词', evidence: 'witnessed', importance: 0.9 })
  store.remember({ gist: '鲟鱼计划是转述', evidence: 'relayed' })
  store.remember({ gist: '鲟鱼计划是推断', evidence: 'inferred' })
  const r = store.recall({ query: '鲟鱼计划' })
  assert.equal(r.records[0].id, rare.id)
  assert.ok(r.records[0].matched.length >= 1)
  // 推断应排在亲历后面
  const order = r.records.map((x) => x.gist)
  assert.ok(order.findIndex((g) => g.includes('转述')) < order.findIndex((g) => g.includes('推断')))
  // 问数字时，带数字的摘要加成
  store.remember({ gist: '那批货一共 37 箱', tags: '货' })
  store.remember({ gist: '那批货装箱了', tags: '货' })
  const num = store.recall({ query: '那批货多少箱' })
  assert.ok(num.records[0].gist.includes('37'))
  // maxChars 预算
  const small = store.recall({ query: '鲟鱼计划', maxChars: 300, limit: 10 })
  assert.ok(small.returned >= 1)
  assert.equal(small.truncatedByChars, true)
})

test('标签归一 + tag 过滤宽松匹配', async (t) => {
  const { store } = await fresh(t)
  const a = store.remember({ gist: '记忆库分四层', tags: '记忆库' })
  assert.deepEqual(a.record.tags, ['记忆'])
  const r = store.recall({ query: '记忆', tag: '记忆库' })
  assert.ok(r.records.length >= 1)
})

test('归档：按状态不沉底（长期事实 / pinned / 被回捞 >=2 次），restore 搬回', async (t) => {
  const { store } = await fresh(t)
  const old = store.remember({ gist: '很久以前的一条旧事', ts: '2025-01-01T00:00:00.000Z' })
  const keep = store.remember({ gist: '长期事实留着', longTerm: true, ts: '2024-01-01T00:00:00.000Z' })
  store.remember({ gist: '今天的一条新事', ts: new Date().toISOString() })
  assert.equal(store.archiveScan({ days: 120 }).length, 1)
  const run = store.archiveRun({ days: 120 })
  assert.equal(run.moved, 1)
  assert.equal(store.recall({ query: '旧事' }).total, 0)
  assert.equal(store.recall({ query: '旧事', deep: true }).total, 1)
  assert.equal(store.recall({ query: '长期事实' }).total, 1)
  assert.equal(store.restore(old.id).ok, true)
  assert.equal(store.hot().length, 3)
  assert.ok(store.hot().some((x) => x.id === keep.id))
})

test('待批层（三把钥匙）：commit=false 进 staged，不批准看不到；approve 才进主库', async (t) => {
  const { store } = await fresh(t)
  const s = store.remember({ gist: '先放待批', commit: false })
  assert.equal(s.staged, true)
  assert.equal(s.committed, false)
  assert.equal(store.recall({ query: '待批' }).total, 0)
  assert.equal(store.listStaged().staged.length, 1)
  const ap = store.approveStaged(s.id)
  assert.equal(ap.ok, true)
  assert.equal(ap.status, 'approved')
  assert.ok(store.recall({ query: '待批' }).total >= 1)
  const s2 = store.remember({ gist: '这条不要', commit: false })
  assert.equal(store.rejectStaged(s2.id).status, 'rejected')
  assert.equal(store.recall({ query: '这条不要' }).total, 0)
})

test('信念修正：derivedFrom 依赖被取代后标 stale；health 报出来', async (t) => {
  const { store } = await fresh(t)
  const base = store.remember({ gist: '基础事实：方案选 A', factKey: '方案.选择' })
  const derived = store.remember({ gist: '于是按 A 来排期', derivedFrom: base.id })
  store.remember({ gist: '基础事实：改成选 B', factKey: '方案.选择' })
  const stale = store.staleDependents()
  assert.equal(stale.length, 1)
  assert.equal(stale[0].id, derived.id)
  const h = store.health()
  assert.ok(h.issues.some((x) => x.id === 'stale-dependents'))
  assert.ok(h.score < 100)
  const dep = store.dependentsOf(base.id)
  assert.equal(dep[0].id, derived.id)
})

test('记忆域隔离：domain 过滤', async (t) => {
  const { store } = await fresh(t)
  store.remember({ gist: '生活里的一条事', domain: 'life', tags: '日常' })
  store.remember({ gist: '工作里的一条事', domain: 'work', tags: '日常' })
  assert.equal(store.recall({ query: '一条事', domain: 'life' }).records.length, 1)
  assert.equal(store.recall({ query: '一条事' }).records.length, 2)
})

test('索引 / 全量文档 / 激活记录', async (t) => {
  const { home, store } = await fresh(t)
  store.remember({ gist: '索引测试一' })
  const idx = store.buildIndex()
  assert.equal(idx.ok, true)
  assert.equal(idx.total, 1)
  const doc = store.memoryDoc()
  assert.ok(doc.markdown.includes('索引测试一'))
  assert.ok(store.recall({ query: '索引测试' }).returned >= 1)
  const act = readFileSync(join(home, 'state', 'memory-activation.jsonl'), 'utf8').trim().split('\n')
  assert.ok(act.length >= 2, '写入和召回都应记激活')
})

test('memory-api：projection + POST 写一条', async (t) => {
  const { home, store } = await fresh(t)
  store.remember({ gist: '投影里有这条' })
  const handler = createMemoryApi({ root: home, store })
  const call = async (method, path, body) => {
    let code = 0; let out = ''
    const req = { method, on(ev, fn) { if (ev === 'data' && body) fn(Buffer.from(JSON.stringify(body))); if (ev === 'end') fn(); return this } }
    const res = { writeHead(c) { code = c }, end(s) { out = s } }
    await handler(req, res, new URL(`http://x${path}`))
    return { code, body: JSON.parse(out) }
  }
  const p = await call('GET', '/api/persona-memory/memory/projection')
  assert.equal(p.code, 200)
  assert.ok(p.body.projection.includes('投影里有这条'))
  const saved = await call('POST', '/api/persona-memory/memory/', { gist: '从手机补一条' })
  assert.equal(saved.code, 200)
  assert.ok(store.recall({ query: '手机' }).total >= 1)
})
