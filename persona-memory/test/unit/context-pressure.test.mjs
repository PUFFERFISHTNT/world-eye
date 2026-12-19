import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import * as zlib from 'node:zlib'
import { test } from 'node:test'
import {
  DEFAULT_PRESSURE, detectLane, pressureNote, pressureSettings, readContextTokens,
  resolveLimitTokens, sessionDirName, sessionFileFor, usageTokensFromLine,
} from '../../lib/context-pressure.mjs'

const tmp = (t, prefix = 'pm-cp-') => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

test('上下文压力：usage 行取 input+cacheRead+cacheWrite，坏行/非 usage 行返回 0', () => {
  const line = JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 1200, cacheReadTokens: 80000, cacheWriteTokens: 5000 } } })
  assert.equal(usageTokensFromLine(line), 86200)
  assert.equal(usageTokensFromLine('{"type":"other"}'), 0)
  assert.equal(usageTokensFromLine('{not json but has "usage" inside and is long enough}'), 0)
  assert.equal(usageTokensFromLine(''), 0)
})

test('上下文压力：阈值——低于 warnAt 不出声，过了 warnAt 提醒，过了 criticalAt 说快到线', () => {
  assert.equal(pressureNote({ tokens: 1000, limitTokens: 10000 }), '')
  assert.equal(pressureNote({ tokens: 6999, limitTokens: 10000 }), '')
  const warn = pressureNote({ tokens: 7500, limitTokens: 10000 })
  assert.ok(warn.includes('上下文压力') && warn.includes('75%'), warn)
  assert.ok(warn.includes('eye_remember'), warn)
  assert.equal(warn.includes('快到线'), false)
  const crit = pressureNote({ tokens: 9000, limitTokens: 10000 })
  assert.ok(crit.includes('90%') && crit.includes('快到线'), crit)
  assert.equal(pressureNote({ tokens: 0, limitTokens: 10000 }), '')
  assert.equal(pressureNote({ tokens: 9000, limitTokens: 0 }), '')
})

test('上下文压力：上限取 config 的 door/qq 值，没有就用默认；阈值配置会夹在安全区', (t) => {
  const home = tmp(t)
  assert.equal(resolveLimitTokens(home, { lane: 'door' }), DEFAULT_PRESSURE.defaultLimitTokens)
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    door: { handover: { softTokens: 300000 } },
    qq: { contextLimitTokens: 250000 },
    contextPressure: { warnAt: 5, criticalAt: 0.1, defaultLimitTokens: 180000 },
  }))
  assert.equal(resolveLimitTokens(home, { lane: 'door' }), 300000)
  assert.equal(resolveLimitTokens(home, { lane: 'qq' }), 250000)
  assert.equal(resolveLimitTokens(home, { lane: '' }), 180000)
  const p = pressureSettings(home)
  assert.equal(p.enabled, true)
  assert.equal(p.warnAt, 0.95)
  assert.equal(p.criticalAt, 0.5)
  assert.equal(p.defaultLimitTokens, 180000)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ contextPressure: { enabled: false } }))
  assert.equal(pressureSettings(home).enabled, false)
})

test('上下文压力：按会话 id 找会话文件（先 root 目录再兜底扫 sessions 根）', (t) => {
  const sessionsRoot = tmp(t, 'pm-sessions-')
  const root = '/tmp/some-door-dir'
  const dir = join(sessionsRoot, sessionDirName(root), 'session-abc123')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, 'x')
  assert.equal(sessionFileFor('abc123', { root, sessionsRoot }), file)
  // root 对不上也能兜底扫到
  assert.equal(sessionFileFor('abc123', { root: '/no/such', sessionsRoot }), file)
  assert.equal(sessionFileFor('', { root, sessionsRoot }), '')
  assert.equal(sessionFileFor('../etc', { root, sessionsRoot }), '')
  assert.equal(sessionFileFor('missing', { root, sessionsRoot }), '')
})

test('上下文压力：读会话文件最后一条 usage（zstd 流式），mtime/size 没变走缓存', { skip: typeof zlib.zstdCompressSync !== 'function' }, async (t) => {
  const dir = tmp(t)
  const file = join(dir, 'session.v4.jsonl.zstd')
  const line = (n) => JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: n, cacheReadTokens: 0, cacheWriteTokens: 0 } } })
  const plain = [JSON.stringify({ type: 'session/created', createdAt: 1 }), line(1000), line(4321), '{"type":"tail"}'].join('\n') + '\n'
  writeFileSync(file, zlib.zstdCompressSync(Buffer.from(plain)))
  assert.equal(await readContextTokens(file), 4321)
  // 重写为更小的 usage，确认不是永远粘在旧缓存上
  const plain2 = [line(200), line(777)].join('\n') + '\n'
  writeFileSync(file, zlib.zstdCompressSync(Buffer.from(plain2)))
  assert.equal(await readContextTokens(file), 777)
  assert.equal(await readContextTokens(join(dir, 'no-such-file')), 0)
})

test('上下文压力：多帧 zstd（每次追加写一帧）也能读到最后一条 usage', { skip: typeof zlib.zstdCompressSync !== 'function' || spawnSync('zstd', ['--version']).status !== 0 }, async (t) => {
  const dir = tmp(t)
  const file = join(dir, 'session.v4.jsonl.zstd')
  const line = (n) => JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: n, cacheReadTokens: 0, cacheWriteTokens: 0 } } })
  const frame1 = zlib.zstdCompressSync(Buffer.from([JSON.stringify({ type: 'session/created', createdAt: 1 }), line(1111)].join('\n') + '\n'))
  const frame2 = zlib.zstdCompressSync(Buffer.from([line(2222), line(5555)].join('\n') + '\n'))
  writeFileSync(file, Buffer.concat([frame1, frame2]))
  assert.equal(await readContextTokens(file), 5555)
})

test('上下文压力：lane 识别（门房/QQ/桌面）', () => {
  assert.equal(detectLane({ env: { WORLD_EYE_DOOR_CHANNEL: 'qq' }, cwd: '/x' }), 'qq')
  assert.equal(detectLane({ env: { WORLD_EYE_DOOR_CHANNEL: 'feishu' }, cwd: '/x' }), 'door')
  assert.equal(detectLane({ env: {}, cwd: '/Users/a/.dsh/world-eye-door' }), 'door')
  assert.equal(detectLane({ env: {}, cwd: '/Users/a/.dsh/world-eye' }), '')
})

test('上下文压力：人格开着时，pressureNote 附在注入末尾；人格关着一个字不加', async (t) => {
  const { buildContextSection } = await import('../../lib/context.mjs')
  const { startPersona, stopPersona } = await import('../../lib/persona.mjs')
  const { fileURLToPath } = await import('node:url')
  const pluginDir = fileURLToPath(new URL('../../', import.meta.url))
  const home = tmp(t)
  assert.equal(buildContextSection({ home, pluginDir, pressureNote: 'PRESSURE' }).text, '')
  startPersona({ home, pluginDir })
  const note = pressureNote({ tokens: 80000, limitTokens: 100000 })
  const withNote = buildContextSection({ home, pluginDir, pressureNote: note })
  assert.ok(withNote.text.includes('## 上下文压力'), withNote.text.slice(-300))
  assert.ok(withNote.pressureChars > 0)
  const without = buildContextSection({ home, pluginDir })
  assert.equal(without.pressureChars, 0)
  assert.equal(without.text.includes('## 上下文压力'), false)
  stopPersona({ home, pluginDir })
})
