/**
 * test/unit/decompose-merge.test.mjs —— 拆片融合层的合同（P1-c）
 * 跑：node --test test/unit/decompose-merge.test.mjs
 *
 * 只测「融合这一步怎么落」（lib/decompose.mjs 的内化半边）：
 *   · 台词按时间落进对应镜头（data._raw.shots[].lines），并另存 breakdown.merged.json；
 *   · 上游产物一个字不动（原 breakdown.json 保持原样）；
 *   · 没有耳朵时降级但不抛错，说明缺什么。
 * 真正的 ASR / 分轨不在单测里跑（要模型），这里用替身把调用面钉住。
 *
 * 背景（2026-11-24 01:3x 主人）：「不要堆砌，要融合优化」——拆解和听声是同一份产物，
 * 不是先跑它再跑我们。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mergeEars, readDecompose, decomposeCard, reaStatus } from '../../lib/decompose.mjs'

/** 造一份「上游拆解产物」：3 个镜头，边界 10s/20s，测跨界台词落到哪一镜 */
const FIXTURE = {
  schema: 'rea-video/breakdown@1',
  lang: 'zh',
  summary: { verdict: '代码/模板渲染为主', shots: 3 },
  shots: [
    { id: 's1', index: 0, start: 0, end: 10, duration: 10, base: { label: 'code_render', label_zh: '代码/模板渲染', confidence: 0.91, evidence: ['相邻帧完全重复 86%'] } },
    { id: 's2', index: 1, start: 10, end: 20, duration: 10, base: { label: 'code_render', label_zh: '代码/模板渲染', confidence: 0.83, evidence: [] } },
    { id: 's3', index: 2, start: 20, end: 30, duration: 10, base: { label: 'live_action', label_zh: '实拍', confidence: 0.61, evidence: [] } },
  ],
}

function makeOutDir() {
  const dir = mkdtempSync(join(tmpdir(), 'rea-merge-'))
  writeFileSync(join(dir, 'breakdown.json'), JSON.stringify(FIXTURE, null, 1))
  return dir
}

test('readDecompose：只挑有用的层，原始 JSON 收在 _raw', () => {
  const d = readDecompose(makeOutDir())
  assert.ok(d, '读不到 breakdown')
  assert.equal(d.count, 3)
  assert.equal(d.verdict, '代码/模板渲染为主')
  assert.equal(d.shots[0].kind, '代码/模板渲染')
  assert.equal(d.shots[2].label, 'live_action')
  assert.equal(d._raw.shots.length, 3)
})

test('readDecompose：目录不在时返回 null，不抛', () => {
  assert.equal(readDecompose('/no/such/dir'), null)
  assert.equal(readDecompose(''), null)
})

test('mergeEars：台词按时间落到镜头上，另存 merged，原产物不动', async () => {
  const dir = makeOutDir()
  const before = readFileSync(join(dir, 'breakdown.json'), 'utf8')
  const data = readDecompose(dir)

  /* 替身耳朵：分别落在第一镜、第二镜，第三镜没有台词 */
  const audio = {
    async transcribe() {
      return {
        ok: true,
        engine: 'stub',
        language: 'zh',
        segments: [
          { start: 1, end: 6, text: '这是第一句' },
          { start: 12, end: 14, text: '这是第二句' },
        ],
      }
    },
  }

  const merged = await mergeEars({ video: '/tmp/fake.mp4', outDir: dir, data, audio, lang: 'zh' })
  assert.equal(merged.ok, true)
  assert.equal(merged.transcript.segments.length, 2)

  const out = join(dir, 'breakdown.merged.json')
  assert.ok(existsSync(out), '没写 breakdown.merged.json')
  const raw = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(raw.shots[0].lines.length, 1, '第一镜应当只有第一句')
  assert.equal(raw.shots[0].lines[0].text, '这是第一句')
  assert.equal(raw.shots[1].lines.length, 1, '第二镜应当只有第二句')
  assert.equal(raw.shots[2].lines, undefined, '第三镜没有台词就不该凭空写字段')

  assert.equal(readFileSync(join(dir, 'breakdown.json'), 'utf8'), before, '上游产物被改动了')
})

test('mergeEars：没有耳朵时降级，说清缺什么、不写文件', async () => {
  const dir = makeOutDir()
  const merged = await mergeEars({ video: '/tmp/fake.mp4', outDir: dir, data: readDecompose(dir), audio: null })
  assert.equal(merged.ok, false)
  assert.ok(merged.warnings.some((w) => w.includes('耳朵')), '没说明为什么没听')
  assert.equal(existsSync(join(dir, 'breakdown.merged.json')), false)
})

test('mergeEars：耳朵抛错时留警告，不把整次拆解放倒', async () => {
  const dir = makeOutDir()
  const audio = {
    async transcribe() { throw new Error('whisper 崩了') },
    async separate() { return { ok: false, error: '没有 MDX' } },
    async analyze() { return { ok: true, bpm: 96 } },
  }
  const merged = await mergeEars({ video: '/tmp/fake.mp4', outDir: dir, data: readDecompose(dir), audio })
  assert.equal(merged.ok, true, '转写失败不该让整次融合变成 ok:false')
  assert.equal(merged.bpm, 96)
  assert.ok(merged.warnings.some((w) => w.includes('whisper 崩了')))
  assert.ok(merged.warnings.some((w) => w.includes('分轨没成')))
})

test('decomposeCard：几百 token 的卡，种类分布和时长都算对', () => {
  const card = decomposeCard(readDecompose(makeOutDir()))
  assert.equal(card.shots, 3)
  assert.deepEqual(card.kinds, { '代码/模板渲染': 2, 实拍: 1 })
  assert.equal(card.timeline[0], '00:00.0-00:10.0 代码/模板渲染(91%)')
  assert.equal(card.timeline.length, 3)
})

test('reaStatus：依赖目录按 home 拼，缺了就给出可读原因', () => {
  const empty = mkdtempSync(join(tmpdir(), 'rea-home-'))
  const st = reaStatus(empty)
  assert.equal(st.ok, false)
  assert.ok(st.why.includes('没装'), '缺依赖时 why 要说清是没装')
})

test('mergeEars：分轨按我们耳朵的真实键名收（vocals + instrumental），不是吞掉一半', async () => {
  const dir = makeOutDir()
  const audio = {
    async transcribe() { return { ok: true, segments: [] } },
    async separate() { return { ok: true, vocals: '/tmp/v.wav', instrumental: '/tmp/acc.wav' } },
    async analyze() { return { ok: true, tempo: 92.4 } },
  }
  const merged = await mergeEars({ video: '/tmp/fake.mp4', outDir: dir, data: readDecompose(dir), audio })
  assert.deepEqual(merged.stems, ['/tmp/v.wav', '/tmp/acc.wav'], '以前用 accompaniment 取，伴奏那条永远是空')
  assert.equal(merged.bpm, 92.4, 'analyze 的字段名是 tempo')
})

test('mergeEars：analyze 只回 JSON 文本时也能取到 bpm；取不到就是 null，不编', async () => {
  const dir = makeOutDir()
  const only = {
    async analyze() { return { ok: true, text: '{"tempo": 128, "key": "C"}' } },
  }
  const a = await mergeEars({ video: '/tmp/fake.mp4', outDir: dir, data: readDecompose(dir), audio: only })
  assert.equal(a.bpm, 128)
  const none = { async analyze() { return { ok: true, text: '速度测不出来' } } }
  const b = await mergeEars({ video: '/tmp/fake.mp4', outDir: dir, data: readDecompose(dir), audio: none })
  assert.equal(b.bpm, null, '没测出来就写 null，不许拿 0 充数')
})

test('reaStatus：二进制能用时 why 留空（源码目录不在只当警告）', () => {
  const home = mkdtempSync(join(tmpdir(), 'rea-home2-'))
  mkdirSync(join(home, 'tools', 'rea-venv', 'bin'), { recursive: true })
  writeFileSync(join(home, 'tools', 'rea-venv', 'bin', 'rea-video'), '#!/bin/sh\n')
  const st = reaStatus(home)
  assert.equal(st.ok, true)
  assert.equal(st.why, '', 'why 只在真不能用时说话')
})
