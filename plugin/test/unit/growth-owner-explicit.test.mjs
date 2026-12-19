import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  autoTick, growthView, loadGrowth, maybeAutoTick, pendingSignals, queueSignals, saveGrowth, settleTurn,
} from '../../lib/growth.mjs'
import { ownerExplicitSignals, userTextFromMessages } from '../../lib/owner-explicit.mjs'
import { attachOwnerExplicit, ownerWordsFromTaskText } from '../../lib/host/owner-explicit.mjs'

const tmpRoot = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-growth-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('ownerExplicitSignals：只认在说我说话方式的小句（短 / 细）', () => {
  const sig = ownerExplicitSignals
  assert.deepEqual(sig('以后短点'), ['owner_explicit:short'])
  assert.deepEqual(sig('你写得太长了。'), ['owner_explicit:short'])
  assert.deepEqual(sig('可以再细一点'), ['owner_explicit:detail'])
  assert.deepEqual(sig('下次说详细点'), ['owner_explicit:detail'])
  assert.deepEqual(sig('主人怎么挑的也别写的详细'), ['owner_explicit:short'])
  for (const no of ['这个视频太长了', '这篇文章很详细', '你好棒', '会不会太长了', '不要写细节',
    '我说的有点多，记得都记录下来一个个做', '再详细看看乡愁', '视频时长可以压缩一点，别太长', '但是里面没有具体讲义啊']) {
    assert.deepEqual(sig(no), [], no)
  }
})

test('userTextFromMessages 只拿最新一条 direct user 消息（旧话不重认）', () => {
  const msg = (text, kind = 'user') => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] })
  assert.equal(userTextFromMessages([msg('以后短点'), { role: 'assistant', content: [{ type: 'text', text: '好' }] }, msg('今天天气怎么样')]), '今天天气怎么样')
  assert.equal(userTextFromMessages([msg('以后短点'), msg('可以再细一点', 'tool')]), '以后短点')
  assert.equal(userTextFromMessages([]), '')
})

test('ownerWordsFromTaskText：门房/QQ 任务模板只抠原话那一段，醒来模板跳过', () => {
  const door = '# 潮信 · 在岸（门房）· 这一条\n\n<!-- world-eye:door-task:v1 -->\n\n现在：2026-12-19 10:10\n\n他说的原话：\n---\n以后短点\n---\n\n他引用的是：\n无\n\n## 记忆投影\n- 记过「可以再细一点」\n'
  assert.equal(ownerWordsFromTaskText(door), '以后短点')
  const qq = '现在：2026-12-19 10:10\n\n## 记忆投影\n- 「以后短点」\n\n## 他这句话\n---\n再说详细点\n---\n\n回话：用 eye_qq\n'
  assert.equal(ownerWordsFromTaskText(qq), '再说详细点')
  const wake = '# 潮信 · 出海（醒来）· 这一轮\n\n<!-- world-eye:wake-task:v1 -->\n\n## 记忆投影\n- 主人说过「以后短点」\n'
  assert.equal(ownerWordsFromTaskText(wake), '')
  assert.equal(ownerWordsFromTaskText('以后短点'), '以后短点')
})

test('queueSignals / pendingSignals：白名单过滤；autoTick 记轮时带走并清空队列', (t) => {
  const root = tmpRoot(t)
  const q = queueSignals(root, ['self_judged:verbosity_down', 'praise:good', 'owner_explicit:short'], { src: 'test' })
  assert.deepEqual(q.queued, ['self_judged:verbosity_down', 'owner_explicit:short'])
  assert.deepEqual(q.ignored, ['praise:good'])
  assert.equal(pendingSignals(root).length, 2)

  /* 本机时区：「今天」的 comms 文件按本机日期找（UTC 日期在东八区 0–8 点会少一天） */
  const at = new Date(2026, 11, 19, 0, 30, 0).getTime()
  mkdirSync(join(root, 'comms'), { recursive: true })
  writeFileSync(join(root, 'comms', '2026-12-19.md'), '- 00:20:00 [feishu] 测试产出\n', 'utf8')
  saveGrowth(root, { turns: 0, cleanTurns: 0, batch: [], dials: undefined, stage: 'stranger', lastSettle: null, lastTickAt: at - 20 * 60 * 1000, updatedAt: new Date(at).toISOString() })
  const r = autoTick(root, { actor: 'test', at })
  assert.equal(r.sketched, true)
  assert.equal(r.wrote, true)
  assert.equal(r.clean, true)
  assert.deepEqual(r.tookSignals, ['self_judged:verbosity_down', 'owner_explicit:short'])
  const g = loadGrowth(root)
  assert.equal(g.turns, 1)
  assert.deepEqual(g.batch[0].signals, ['self_judged:verbosity_down', 'owner_explicit:short'])
  assert.equal(pendingSignals(root).length, 0, '记成轮才清空队列')
  assert.equal(growthView(root).pendingSignals, 0)
})

test('maybeAutoTick 30 分钟闸：没到点不动队列，到点才记轮带走', (t) => {
  const root = tmpRoot(t)
  queueSignals(root, ['owner_explicit:detail'], { src: 'test' })
  const now = Date.now()
  saveGrowth(root, { turns: 5, cleanTurns: 5, batch: [], dials: undefined, stage: 'stranger', lastSettle: null, lastTickAt: now - 60_000, updatedAt: new Date(now).toISOString() })
  const r = maybeAutoTick(root, { at: now })
  assert.equal(r.sketched, false)
  assert.equal(r.reason, 'too-soon')
  assert.equal(pendingSignals(root).length, 1, '闸没过不吞队列')
  const r2 = maybeAutoTick(root, { at: now + 31 * 60 * 1000 })
  assert.equal(r2.sketched, true)
  assert.equal(loadGrowth(root).turns, 6)
  assert.equal(pendingSignals(root).length, 0)
  // 结算只在凑满 10 轮时发生
  assert.equal(loadGrowth(root).batch.length, 1)
})

test('attachOwnerExplicit：pre-step 认到主人原话 → 入队；同一段话不重复；门房模板不扫投影', async (t) => {
  const root = tmpRoot(t)
  let prepare = null
  const ctx = {
    inject: (_names, cb) => cb({
      effect: (fn) => fn(),
      on: (evt, fn) => { assert.equal(evt, 'agent/pre-step'); prepare = fn; return () => {} },
    }),
  }
  assert.equal(attachOwnerExplicit(ctx, { root }), true)
  assert.equal(typeof prepare, 'function')
  const msg = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  await prepare({ messages: [msg('以后短点')], turn: 1 }, () => {})
  assert.deepEqual(pendingSignals(root).map((x) => x.sig), ['owner_explicit:short'])
  await prepare({ messages: [msg('以后短点')], turn: 2 }, () => {})
  assert.equal(pendingSignals(root).length, 1, '同一段话不重复入队')
  const door = '# 潮信 · 在岸（门房）· 这一条\n\n<!-- world-eye:door-task:v1 -->\n\n他说的原话：\n---\n今天先这样\n---\n\n## 记忆投影\n- 可以再细一点\n'
  await prepare({ messages: [msg(door)], turn: 3 }, () => {})
  assert.equal(pendingSignals(root).length, 1, '任务模板里的投影旧话不算')
  await prepare({ messages: [{ role: 'user', source: { kind: 'tool' }, content: [{ type: 'text', text: '可以再细一点' }] }], turn: 4 }, () => {})
  assert.equal(pendingSignals(root).length, 1, '非主人亲口的来源不认')
})

test('settleTurn 的结算：主人明确说短 / 细会推动 verbosity', () => {
  const root = (() => { const d = mkdtempSync(join(tmpdir(), 'world-eye-growth-')); return d })()
  try {
    const s = { turns: 0, cleanTurns: 0, batch: [], dials: { verbosity: 0.45, humor: 0.22, emotionRate: 0.15, initiative: 0.4 }, stage: 'stranger', lastSettle: null, lastTickAt: 0, updatedAt: null }
    saveGrowth(root, s)
    for (let i = 0; i < 10; i++) settleTurn(root, { clean: true, signals: i === 0 ? ['owner_explicit:short'] : [] })
    const g = loadGrowth(root)
    assert.ok(g.dials.verbosity < 0.45, '主人说短 → 话量往下走')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
