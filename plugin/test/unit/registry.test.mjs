/**
 * test/unit/registry.test.mjs —— R1 注册器的行为合同
 * 跑：node --test test/unit/registry.test.mjs
 *
 * 这里只测「挂上去的形状和闸」：名字、参数 Schema、output、执行包装、QQ 白名单、能力闸。
 * 45 个工具的真实注册结果对照 R0 基线（test/baseline/out/matrix.json），不在这里重复。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeToolRegistrar, resolveQqAllowed } from '../../kernel/registry.mjs'
import { on as capabilityOn } from '../../lib/capabilities.mjs'

const textOutput = { schema: { type: 'object' }, render: () => [] }
const safe = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))

function harness(over = {}) {
  const got = []
  const warns = []
  const reg = makeToolRegistrar({
    register: (def) => { got.push(def); return { ok: true } },
    textOutput,
    safe,
    warn: (m) => warns.push(m),
    ...over,
  })
  return { reg, got, warns }
}

const spec = (name = 'eye_demo', extra = {}) => ({
  name,
  description: '示例工具',
  parameters: {
    query: { type: 'string', description: '词' },
    opts: { type: 'object', properties: { deep: { type: 'boolean' } } },
  },
  async execute(args) { return { args } },
  ...extra,
})

test('注册形状：name / 描述 / JSON Schema / output 照旧', () => {
  const { reg, got } = harness()
  reg.tool(spec())
  assert.equal(got.length, 1)
  const def = got[0]
  assert.equal(def.name, 'eye_demo')
  assert.equal(def.description, '示例工具')
  assert.deepEqual(def.parameters, {
    type: 'object',
    properties: {
      query: { type: 'string', description: '词' },
      opts: { type: 'object', properties: { deep: { type: 'boolean' } }, additionalProperties: true },
    },
    additionalProperties: false,
  })
  assert.equal(def.output, textOutput)
  assert.equal(typeof def.execute, 'function')
})

test('执行包装：空参给 {}，返回值过 safe()', async () => {
  const { reg, got } = harness()
  reg.tool(spec())
  const out = await got[0].execute()
  assert.deepEqual(out, { args: {} })
})

test('QQ 白名单：不在清单的不挂，null = 全放', () => {
  const filtered = harness({ qqAllowed: new Set(['eye_ok']) })
  filtered.reg.tool(spec('eye_ok'))
  filtered.reg.tool(spec('eye_no'))
  assert.deepEqual(filtered.got.map((d) => d.name), ['eye_ok'])
  assert.equal(filtered.reg.tool(spec('eye_no')), null)

  const all = harness({ qqAllowed: null })
  all.reg.tool(spec('eye_a'))
  all.reg.tool(spec('eye_b'))
  assert.deepEqual(all.got.map((d) => d.name), ['eye_a', 'eye_b'])
})

test('宿主没有 register：只告警不抛', () => {
  const { reg, got, warns } = harness({ register: null })
  assert.doesNotThrow(() => reg.tool(spec()))
  assert.equal(got.length, 0)
  assert.equal(warns.length, 1)
  assert.match(warns[0], /ctx\.tools\.register 不在.*eye_demo/)
})

test('能力闸：关着不挂，开着才挂', () => {
  const off = harness({ capEnabled: () => false })
  off.reg.toolIfCap('streamvision-diff', spec('eye_diff'))
  assert.equal(off.got.length, 0)

  const on = harness({ capEnabled: (id) => id === 'streamvision-diff' })
  on.reg.toolIfCap('streamvision-diff', spec('eye_diff'))
  assert.deepEqual(on.got.map((d) => d.name), ['eye_diff'])
})

test('a registered optional tool rejects new calls immediately when the settings turn off its capability', async t => {
  const home = mkdtempSync(join(tmpdir(), 'we-live-cap-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, 'config.json')
  const configure = value => writeFileSync(file, JSON.stringify({ capabilities: { precheck: { enabled: value } } }))
  const { reg, got } = harness({ capEnabled: id => capabilityOn(id, home, { failClosed: true }) })
  let executions = 0
  configure(true)
  reg.toolIfCap('precheck', spec('eye_precheck', { execute: async () => ({ executions: ++executions }) }))
  assert.deepEqual(await got[0].execute({}), { executions: 1 })
  configure(false)
  const denied = { ok: false, error: 'capability_disabled', capability: 'precheck' }
  assert.deepEqual(await got[0].execute({}), denied)
  writeFileSync(file, '{')
  assert.deepEqual(await got[0].execute({}), denied)
  assert.equal(executions, 1)
  configure(true)
  assert.deepEqual(await got[0].execute({}), { executions: 2 })
})

test('resolveQqAllowed：非 QQ 班不过滤', () => {
  assert.equal(resolveQqAllowed({ isQqLane: false, home: '/nope', fallback: ['a'] }), null)
})

test('resolveQqAllowed：空清单回默认，非空用配置，坏文件也回默认', () => {
  const dir = mkdtempSync(join(tmpdir(), 'we-reg-'))
  try {
    const fallback = ['eye_qq', 'eye_recall']
    // 空数组 = 没配
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ qq: { tools: [] } }))
    assert.deepEqual([...resolveQqAllowed({ isQqLane: true, home: dir, fallback })], fallback)
    // 非空 = 按配置
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ qq: { tools: ['eye_x'] } }))
    assert.deepEqual([...resolveQqAllowed({ isQqLane: true, home: dir, fallback })], ['eye_x'])
    // 坏 JSON
    writeFileSync(join(dir, 'config.json'), '{oops')
    assert.deepEqual([...resolveQqAllowed({ isQqLane: true, home: dir, fallback })], fallback)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  // 文件不存在
  assert.deepEqual([...resolveQqAllowed({ isQqLane: true, home: '/nope', fallback: ['b'] })], ['b'])
})
