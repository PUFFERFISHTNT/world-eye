/**
 * test/unit/memory-definitions.test.mjs —— R2 记忆工具合同的单元测试
 * 跑：node --test test/unit/memory-definitions.test.mjs
 * 只测「参数怎么映射到 world / 字符预算怎么砍」；真实读写仍在 lib/core.mjs，
 * 45 工具注册形状对照 R0 基线。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeMemoryTools } from '../../tools/memory/definitions.mjs'

function setup({ records = [], degradeResult } = {}) {
  const specs = []
  const calls = { remember: [], recall: [], markUsed: [], degrade: [] }
  const world = {
    root: '/tmp/fake-world-eye',
    remember: (rec) => { calls.remember.push(rec); return { ok: true, id: 'm1' } },
    recall: (q, o) => { calls.recall.push([q, o]); return { records: [] } },
  }
  const caps = {
    on: (id) => true,
    markUsed: (id, note, root) => calls.markUsed.push([id, note, root]),
  }
  const degradeRecall = async (o) => {
    calls.degrade.push(o)
    return { result: degradeResult || { records: records.map((r) => ({ ...r })), returned: records.length } }
  }
  makeMemoryTools({ tool: (s) => specs.push(s), world, degradeRecall, caps })
  const byName = Object.fromEntries(specs.map((s) => [s.name, s]))
  return { specs, byName, calls }
}

test('注册顺序：先 eye_remember 再 eye_recall', () => {
  const { specs } = setup()
  assert.deepEqual(specs.map((s) => s.name), ['eye_remember', 'eye_recall'])
})

test('eye_remember：字段映射、数字转换、longTerm 只认 true', async () => {
  const { byName, calls } = setup()
  const out = await byName.eye_remember.execute({
    kind: 'note', gist: 'g', detail: 'd', why: 'w',
    confidence: '0.8', longTerm: 'yes', factKey: '约定.测试', evidence: 'witnessed',
  })
  assert.deepEqual(out, { ok: true, id: 'm1' })
  const rec = calls.remember[0]
  assert.equal(rec.kind, 'note')
  assert.equal(rec.confidence, 0.8)
  assert.equal(rec.longTerm, false) // 只有布尔 true 才算长期
  assert.equal(rec.factKey, '约定.测试')
})

test('eye_recall：full/deep 映射与降级闸接线', async () => {
  const { byName, calls } = setup()
  const out = await byName.eye_recall.execute({ query: 'q', full: true, deep: true, limit: 5, before: 0 })
  assert.deepEqual(out, { records: [], returned: 0 })
  const o = calls.degrade[0]
  assert.equal(o.query, 'q')
  assert.equal(o.opts.card, false)
  assert.equal(o.opts.deep, true)
  assert.equal(o.opts.limit, 5)
  assert.equal(o.opts.before, '0')
  assert.equal(o.enabled, true)
  assert.equal(typeof o.recall, 'function')
  // 0 命中会走 onUsed 记一次能力舱用量
  o.onUsed(3)
  assert.deepEqual(calls.markUsed[0], ['degrade-search', 'recall 3 hits', '/tmp/fake-world-eye'])
})

test('eye_recall：maxChars 按排名砍尾部，至少留 1 条', async () => {
  const records = Array.from({ length: 6 }, (_, i) => ({ id: 'm' + i, gist: 'x'.repeat(80) }))
  const { byName } = setup({ records })
  const out = await byName.eye_recall.execute({ query: 'q', maxChars: 260 })
  assert.ok(out.records.length >= 1 && out.records.length < 6)
  assert.equal(out.truncatedByChars, 6 - out.records.length)
  assert.equal(out.returned, out.records.length)
  assert.match(out.hint, /字符预算 260/)

  // 预算很小也至少留 1 条
  const tiny = await byName.eye_recall.execute({ query: 'q', maxChars: 10 })
  assert.equal(tiny.records.length, 1)

  // 单条时不触发截断逻辑
  const one = setup({ records: records.slice(0, 1) })
  const out1 = await one.byName.eye_recall.execute({ query: 'q', maxChars: 10 })
  assert.equal(out1.truncatedByChars, undefined)
})
