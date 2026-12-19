import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { test } from 'node:test'
import {
  DEFAULT_PRESSURE, detectLane, pressureNote, pressureSettings, readContextTokens,
  resolveLimitTokens, sessionDirName, sessionFileFor, usageTokensFromLine,
} from '../../lib/context-pressure.mjs'
import { attachContextPressure, pressureNoteFor, rememberPressure } from '../../lib/host/context-pressure.mjs'

const tmp = (t, prefix = 'we-cp-') => {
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

test('上下文压力：上限取 config 的 door/qq 值；出海不设线；阈值配置夹在安全区', () => {
  assert.equal(resolveLimitTokens({}, { lane: 'door' }), DEFAULT_PRESSURE.defaultLimitTokens)
  const cfg = {
    door: { handover: { softTokens: 300000 } },
    qq: { contextLimitTokens: 250000 },
    contextPressure: { warnAt: 5, criticalAt: 0.1, defaultLimitTokens: 180000 },
  }
  assert.equal(resolveLimitTokens(cfg, { lane: 'door' }), 300000)
  assert.equal(resolveLimitTokens(cfg, { lane: 'qq' }), 250000)
  assert.equal(resolveLimitTokens(cfg, { lane: 'wake' }), 0)
  assert.equal(resolveLimitTokens(cfg, { lane: '' }), 180000)
  const p = pressureSettings(cfg)
  assert.equal(p.enabled, true)
  assert.equal(p.warnAt, 0.95)
  assert.equal(p.criticalAt, 0.5)
  assert.equal(p.defaultLimitTokens, 180000)
  assert.equal(pressureSettings({ contextPressure: { enabled: false } }).enabled, false)
})

test('上下文压力：按会话 id 找会话文件（先 root 目录再兜底扫 sessions 根）', (t) => {
  const sessionsRoot = tmp(t, 'we-sessions-')
  const root = '/tmp/some-door-dir'
  const dir = join(sessionsRoot, sessionDirName(root), 'session-abc123')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, 'x')
  assert.equal(sessionFileFor('abc123', { root, sessionsRoot }), file)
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
  const plain2 = [line(200), line(777)].join('\n') + '\n'
  writeFileSync(file, zlib.zstdCompressSync(Buffer.from(plain2)))
  assert.equal(await readContextTokens(file), 777)
  assert.equal(await readContextTokens(join(dir, 'no-such-file')), 0)
})

test('上下文压力：lane 识别（门房 / QQ / 出海 / 桌面）', () => {
  assert.equal(detectLane({ env: { WORLD_EYE_DOOR_CHANNEL: 'qq' }, cwd: '/x' }), 'qq')
  assert.equal(detectLane({ env: { WORLD_EYE_DOOR_CHANNEL: 'feishu' }, cwd: '/x' }), 'door')
  assert.equal(detectLane({ env: { DSH_WORLD_EYE_WAKE: 'chat' }, cwd: '/x' }), 'wake')
  assert.equal(detectLane({ env: {}, cwd: '/Users/a/.dsh/world-eye-door' }), 'door')
  assert.equal(detectLane({ env: {}, cwd: '/Users/a/.dsh/world-eye' }), '')
})

test('上下文压力：rememberPressure / pressureNoteFor 按会话取', () => {
  rememberPressure('s1', 'NOTE-1')
  assert.equal(pressureNoteFor({ session: { id: 's1' } }), 'NOTE-1')
  assert.equal(pressureNoteFor({ id: 's1' }), 'NOTE-1')
  assert.equal(pressureNoteFor({ session: { id: 's2' } }), '')
  assert.equal(pressureNoteFor(undefined), '')
  rememberPressure('s1', '')
  assert.equal(pressureNoteFor({ session: { id: 's1' } }), '')
})

test('上下文压力：pre-step 读会话文件，过阈值后 pressureNoteFor 给得出提示', { skip: typeof zlib.zstdCompressSync !== 'function' }, async (t) => {
  const sessionsRoot = tmp(t, 'we-cp-sessions-')
  const prevDir = process.env.DSH_SESSIONS_DIR
  const prevCh = process.env.WORLD_EYE_DOOR_CHANNEL
  t.after(() => {
    if (prevDir === undefined) delete process.env.DSH_SESSIONS_DIR; else process.env.DSH_SESSIONS_DIR = prevDir
    if (prevCh === undefined) delete process.env.WORLD_EYE_DOOR_CHANNEL; else process.env.WORLD_EYE_DOOR_CHANNEL = prevCh
  })
  process.env.DSH_SESSIONS_DIR = sessionsRoot
  process.env.WORLD_EYE_DOOR_CHANNEL = 'feishu'
  const id = 'sess-cp-1'
  const dir = join(sessionsRoot, sessionDirName(process.cwd()), `session-${id}`)
  mkdirSync(dir, { recursive: true })
  const line = JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 8000, cacheReadTokens: 0, cacheWriteTokens: 0 } } })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(line + '\n')))

  let handler = null
  const ctx = {
    inject(_deps, fn) {
      fn({
        effect(fn2) { fn2() },
        on(name, h) { assert.equal(name, 'agent/pre-step'); handler = h; return () => {} },
      })
    },
  }
  assert.equal(attachContextPressure(ctx, { cfg: () => ({ door: { handover: { softTokens: 10000 } } }) }), true)
  assert.equal(typeof handler, 'function')
  await handler({ agent: { session: { id } } }, () => {})
  await new Promise((resolve) => setTimeout(resolve, 50))
  const note = pressureNoteFor({ session: { id } })
  assert.ok(note.includes('上下文压力') && note.includes('80%'), note)
})
