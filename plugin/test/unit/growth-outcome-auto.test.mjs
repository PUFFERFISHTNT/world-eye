import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadGrowth, pendingSignals, saveGrowth, settleTurn } from '../../lib/growth.mjs'
import { outcomeFeedbackSignals } from '../../lib/outcome-auto.mjs'
import { attachOwnerExplicit } from '../../lib/host/owner-explicit.mjs'

const tmpRoot = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-outcome-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('outcomeFeedbackSignals：只认当场退回 / 确认，叮嘱 / 自指 / 卡顿 / 新任务不算', () => {
  const sig = outcomeFeedbackSignals
  for (const s of [
    '不对啊，你去看看动漫角色的嘴，不是这样的啊这样重叠了啊',
    '还是没修好', '没修好啊', '还是不对，你看蝴蝶结是原来的衣服上的，现在每个衣服都有',
    '你又搞错了啊', '你搞错了，我们的声音不是自己训练的模型吗', '你完全没改啊', '全部都没改对',
    '不行不行，不能加噪音', '不行啊高音会电音', '怎么又自己瞎改了', '没生效', '改错文件了啊',
  ]) assert.deepEqual(sig(s), ['outcome:fail'], s)
  for (const s of ['可以了', '好了', '好了！', '搞定', '成了', 'OK了']) assert.deepEqual(sig(s), ['outcome:clean'], s)
  for (const s of [
    '又卡住了', '怎么又卡住了', '别搞错了', '不要搞错了！', '顺序别搞错', '我看错了', '我搞错了',
    '刚那个视频我看错了，你做的很好', '是不是没修好？', '好的', '好', '以后短点',
    '重做设置页面，要干净的整理这些信息', '你把这段重写一下', '',
  ]) assert.deepEqual(sig(s), [], s)
})

test('attachOwnerExplicit：pre-step 也认 outcome（退回 → fail；好了 → clean；叮嘱不算）', async (t) => {
  const root = tmpRoot(t)
  let prepare = null
  const ctx = {
    inject: (_names, cb) => cb({
      effect: (fn) => fn(),
      on: (evt, fn) => { assert.equal(evt, 'agent/pre-step'); prepare = fn; return () => {} },
    }),
  }
  assert.equal(attachOwnerExplicit(ctx, { root }), true)
  const msg = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const door = (words) => `# 潮信 · 在岸（门房）· 这一条\n\n<!-- world-eye:door-task:v1 -->\n\n他说的原话：\n---\n${words}\n---\n\n## 记忆投影\n- 可以再细一点\n`
  await prepare({ messages: [msg(door('还是没修好啊'))], turn: 1 }, () => {})
  assert.deepEqual(pendingSignals(root).map((x) => x.sig), ['outcome:fail'])
  await prepare({ messages: [msg(door('还是没修好啊'))], turn: 2 }, () => {})
  assert.equal(pendingSignals(root).length, 1, '同一段话不重复入队')
  await prepare({ messages: [msg(door('好了'))], turn: 3 }, () => {})
  assert.deepEqual(pendingSignals(root).map((x) => x.sig), ['outcome:fail', 'outcome:clean'])
  await prepare({ messages: [msg(door('别搞错了'))], turn: 4 }, () => {})
  assert.equal(pendingSignals(root).length, 2, '提前叮嘱不算退回')
})

test('outcome 信号进结算：fail 让主动 / 话量往下，clean 计入干净轮', (t) => {
  const dials = { verbosity: 0.45, humor: 0.22, emotionRate: 0.15, initiative: 0.4 }
  const root = tmpRoot(t)
  saveGrowth(root, { turns: 0, cleanTurns: 0, batch: [], dials, stage: 'stranger', lastSettle: null, lastTickAt: 0, updatedAt: null })
  for (let i = 0; i < 10; i++) settleTurn(root, { clean: i < 6, signals: i < 2 ? ['outcome:fail'] : [] })
  const g = loadGrowth(root)
  assert.ok(g.dials.initiative < 0.4, '返工 → 主动往下')
  assert.ok(g.dials.verbosity < 0.45, '返工 → 话量往下')

  const root2 = tmpRoot(t)
  saveGrowth(root2, { turns: 0, cleanTurns: 0, batch: [], dials, stage: 'stranger', lastSettle: null, lastTickAt: 0, updatedAt: null })
  for (let i = 0; i < 10; i++) settleTurn(root2, { clean: i < 6, signals: i === 0 ? ['outcome:clean'] : [] })
  const g2 = loadGrowth(root2)
  assert.ok(g2.dials.initiative > 0.4, '6/10 clean + 一条 outcome:clean 过 70% 线 → 主动往上')
})
