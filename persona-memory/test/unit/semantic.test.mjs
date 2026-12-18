import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createStore } from '../../lib/store.mjs'
import { registerPersonaMemoryTools } from '../../tools.mjs'
import {
  cosine, normalizeCosine, semanticText, textHash, saveVectors, loadVectors,
  updateVectors, semanticScores, embedConfig, SEM_LO, SEM_HI,
} from '../../lib/semantic.mjs'

const fresh = async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-memory-sem-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home }
}

test('cosine / normalizeCosine：余弦归一夹在 0..1，SEM_LO 以下归 0、SEM_HI 以上归 1', () => {
  assert.ok(Math.abs(cosine([1, 0, 0], [1, 0, 0]) - 1) < 1e-9)
  assert.ok(Math.abs(cosine([1, 0, 0], [0, 1, 0])) < 1e-9)
  assert.equal(cosine([1, 0], [1, 0, 0]), 0, '维度不一致算 0')
  assert.equal(normalizeCosine(SEM_LO - 0.1), 0)
  assert.equal(normalizeCosine(SEM_HI + 0.1), 1)
  assert.ok(normalizeCosine((SEM_LO + SEM_HI) / 2) === 0.5 || Math.abs(normalizeCosine((SEM_LO + SEM_HI) / 2) - 0.5) < 0.01)
  assert.ok(semanticText({ gist: '摘要句', tags: ['a'], why: '为何', detail: '细节' }).includes('摘要：摘要句'))
})

test('向量缓存：save/load 往返（Float32 对齐）、文本 hash 失配才重算、删掉的记录不留', async (t) => {
  const { home } = await fresh(t)
  const records = [
    { id: 'a', gist: '猫', detail: '' },
    { id: 'b', gist: '狗', detail: '' },
  ]
  // 假 embed：按文本里的字给不同向量（每维 3 个数）
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    const inputs = Array.isArray(body.input) ? body.input : [body.input]
    const embeddings = inputs.map((s) => (/猫/.test(s) ? [1, 0, 0] : /狗/.test(s) ? [0, 1, 0] : [0, 0, 1]))
    return { ok: true, json: async () => ({ embeddings }) }
  }
  const r1 = await updateVectors({ home, records, cfg: {}, fetchImpl: fakeFetch })
  assert.equal(r1.ok, true)
  assert.equal(r1.embedded, 2)
  assert.equal(r1.dim, 3)
  assert.ok(existsSync(join(home, 'memory', 'vectors.json')))
  const c1 = loadVectors(home, { fresh: true })
  assert.equal(c1.items.size, 2)
  assert.ok(Math.abs(c1.items.get('a').v[0] - 1) < 1e-6)
  assert.equal(c1.items.get('a').h, textHash(semanticText(records[0])))

  // 没改的两条复用、不调 fetch
  let calls = 0
  const countingFetch = async (url, init) => { calls += 1; return fakeFetch(url, init) }
  const r2 = await updateVectors({ home, records, cfg: {}, fetchImpl: countingFetch })
  assert.equal(r2.reused, 2)
  assert.equal(r2.embedded, 0)
  assert.equal(calls, 0)

  // b 的文本改了 → 只重算 b；c 新增 → 算 c；a 丢掉
  const records2 = [{ id: 'b', gist: '狗子', detail: '' }, { id: 'c', gist: '兔子', detail: '' }]
  const r3 = await updateVectors({ home, records: records2, cfg: {}, fetchImpl: countingFetch })
  assert.equal(r3.embedded, 2)
  assert.equal(r3.reused, 0)
  const c3 = loadVectors(home, { fresh: true })
  assert.equal(c3.items.has('a'), false, '不在 records 里的 id 不该留在索引')
  assert.equal(c3.items.size, 2)
})

test('向量缓存：Ollama 给不出向量 → 明确失败，不写坏旧索引', async (t) => {
  const { home } = await fresh(t)
  const downFetch = async () => { throw new Error('ECONNREFUSED') }
  const res = await updateVectors({ home, records: [{ id: 'a', gist: 'x' }], fetchImpl: downFetch })
  assert.equal(res.ok, false)
  assert.ok(res.error)
  assert.equal(loadVectors(home, { fresh: true }), null)
})

test('eye_recall 混分：带 queryVector 时纯语义相近的记录能进来并排前；不带就回到纯 BM25', async (t) => {
  const { home } = await fresh(t)
  const store = createStore({ home })
  const a = store.remember({ gist: '今天喝了好茶', detail: '字面命中' })
  const b = store.remember({ gist: '乌龙饮品记录', detail: '和茶字面不沾边' })
  // 手工塞向量缓存：a 跟查询向量正交，b 跟查询向量同向
  saveVectors(home, {
    model: 'stub', dim: 3,
    entries: [
      { id: a.id, h: textHash(semanticText(store.all({ deep: true }).find((r) => r.id === a.id))), v: Float32Array.from([0, 1, 0]) },
      { id: b.id, h: textHash(semanticText(store.all({ deep: true }).find((r) => r.id === b.id))), v: Float32Array.from([1, 0, 0]) },
    ],
  })
  const qv = Float32Array.from([1, 0, 0.01])
  const plain = store.recall({ query: '好茶' })
  assert.equal(plain.mode, 'bm25-local')
  assert.ok(plain.records.some((x) => x.id === a.id), '纯 BM25 靠字面「好茶」命中 a')
  assert.equal(plain.records.some((x) => x.id === b.id), false, '纯 BM25 不该捞到字面不沾边的 b')

  const hybrid = store.recall({ query: '好茶', queryVector: qv })
  assert.equal(hybrid.mode, 'hybrid-local')
  assert.ok(hybrid.records.some((x) => x.id === b.id), '语义同向的 b 要能进来（纯 BM25 进不来）')
  assert.ok(hybrid.records.some((x) => x.id === a.id), '字面命中的 a 仍要在')
  assert.equal(hybrid.records[0].id, a.id, '混分后字面命中的 a 仍排第一（BM25 0.6 / 语义 0.4）')
  assert.equal(hybrid.recallMeta.semantic.model, 'stub')
  assert.equal(hybrid.recallMeta.semantic.weight, 0.4)

  // 维度对不上 / 没缓存 → 静默退回纯 BM25
  const wrong = store.recall({ query: '好茶', queryVector: Float32Array.from([1, 0]) })
  assert.equal(wrong.mode, 'bm25-local')
})

test('semanticScores：查询向量 × 缓存 → 池内余弦 Map；没缓存返回 null', async (t) => {
  const { home } = await fresh(t)
  assert.equal(semanticScores(home, [1, 0], [{ id: 'a' }]), null)
  saveVectors(home, { model: 'stub', dim: 2, entries: [{ id: 'a', h: 'h', v: Float32Array.from([1, 0]) }, { id: 'b', h: 'h', v: Float32Array.from([0, 1]) }] })
  const r = semanticScores(home, Float32Array.from([1, 0]), [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
  assert.ok(Math.abs(r.scores.get('a') - 1) < 1e-6)
  assert.ok(Math.abs(r.scores.get('b')) < 1e-6)
  assert.equal(r.scores.has('c'), false)
})

test('embedConfig：config.json 的 embedding 段覆盖默认值，坏值夹回范围', () => {
  const d = embedConfig({})
  assert.equal(d.url, 'http://127.0.0.1:11434')
  assert.equal(d.model, 'qwen3-embedding:0.6b')
  const c = embedConfig({ embedding: { url: 'http://127.0.0.1:9999/', model: 'm2', timeoutMs: 10 } })
  assert.equal(c.url, 'http://127.0.0.1:9999')
  assert.equal(c.model, 'm2')
  assert.equal(c.timeoutMs, 500)
})

test('工具层接线：能力舱 semantic-recall 开着 + 向量缓存 → eye_recall 走 hybrid；关着走 bm25', async (t) => {
  const pluginDir = fileURLToPath(new URL('../../', import.meta.url))
  const { home } = await fresh(t)
  const store = createStore({ home, pluginDir })
  const a = store.remember({ gist: '今天喝了好茶' })
  const b = store.remember({ gist: '乌龙饮品记录' })
  saveVectors(home, {
    model: 'stub', dim: 3,
    entries: [
      { id: a.id, h: 'h', v: Float32Array.from([0, 1, 0]) },
      { id: b.id, h: 'h', v: Float32Array.from([1, 0, 0]) },
    ],
  })
  const defs = new Map()
  registerPersonaMemoryTools({ tools: { register: (d) => { defs.set(d.name, d); return d } } }, { home, store, pluginDir, say: () => {} })
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ embeddings: [[1, 0, 0]] }) })
  t.after(() => { globalThis.fetch = origFetch })

  // 能力舱默认关着 → 不调 embedding，纯 BM25
  const off = await defs.get('eye_recall').execute({ query: '好茶' })
  assert.equal(off.mode, 'bm25-local')
  assert.equal(off.records.some((x) => x.id === b.id), false)

  // 在 config.json 打开能力舱 → 查询向量带进召回，语义相近的 b 进来
  writeFileSync(join(home, 'config.json'), JSON.stringify({ capabilities: { 'semantic-recall': { enabled: true } } }), 'utf8')
  const on = await defs.get('eye_recall').execute({ query: '好茶' })
  assert.equal(on.mode, 'hybrid-local')
  assert.ok(on.records.some((x) => x.id === b.id), '语义相近的记录应被捞进来')
  assert.ok(on.records.some((x) => x.id === a.id))
})
