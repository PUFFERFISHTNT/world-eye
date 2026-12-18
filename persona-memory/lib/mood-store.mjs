// lib/mood-store.mjs —— 心情的持久层：把 lib/mood.mjs 的六通道物理接到 state/mood.json
//
// lib/mood.mjs 只管算（通道 / 衰减 / 主值 / 唤醒度），这里管存和读：
//   - 读的时候按上次写入的时间把六条通道衰减到现在，不靠「什么时候读就什么时候算」；
//   - 旧版单轴 mood.json（只有 value）能接上：用 carryFromValue 反推 carry；
//   - 每次 eye_feel 落一条 history（最多 30 条），不手填分数。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  NEUTRAL, appraise, arousalOf, carryFromValue, channelsView, decayCarry, decayChannels,
  dominantChannel, normalizeChannels, valueOf,
} from './mood.mjs'

export const MOOD_FILE = join('state', 'mood.json')
const MAX_HISTORY = 30

const POSITIVE = /(开心|高兴|踏实|满足|兴奋|喜欢|得意|好奇|来劲|轻松|安心|暖|舒服|痛快|美滋滋|好|棒|赞|稳)/
const NEGATIVE = /(累|困|闷|难过|烦|恼|焦虑|沮丧|生气|害怕|委屈|失落|不安|空落|疼|崩|糟|凉|慌|紧张)/
const INTENSE = /(特别|非常|超级|超|极|太|死了|极了)/

/** 一个词给 appraise 的目标基准值（0–100）：只认词族和程度，不认手填数字。 */
export function targetOf(word) {
  const w = String(word || '').trim()
  if (!w) return null
  const boost = INTENSE.test(w) ? 8 : 0
  if (NEGATIVE.test(w)) return 38 - boost
  if (POSITIVE.test(w)) return 70 + boost
  return NEUTRAL
}

export function moodPath(home) { return join(home, MOOD_FILE) }

const emptyMood = () => ({
  word: '', note: '', strength: 0,
  channels: normalizeChannels({}), carry: 0,
  value: NEUTRAL, arousal: arousalOf({}),
  at: null, firstAt: null, history: [], last: null,
})

function readRaw(home) {
  try {
    const p = moodPath(home)
    if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'))
  } catch { /* 坏文件当没记过，不拖垮读 */ }
  return null
}

/** 旧记录迁移：只有 value 没有 channels 的版本接到六通道上。 */
function upgrade(raw) {
  if (!raw) return emptyMood()
  const hasChannels = raw.channels && typeof raw.channels === 'object'
  const channels = hasChannels ? normalizeChannels(raw.channels) : normalizeChannels({})
  const carry = Number.isFinite(Number(raw.carry))
    ? Number(raw.carry)
    : (hasChannels ? 0 : carryFromValue(raw.value, NEUTRAL))
  return {
    ...emptyMood(),
    ...raw,
    channels,
    carry,
    strength: Number(raw.strength) || 0,
    history: Array.isArray(raw.history) ? raw.history.slice(-MAX_HISTORY) : [],
  }
}

/** 读当前心情：按上次写入时间衰减；返回带视图字段的副本。 */
export function readMood(home, { now = Date.now() } = {}) {
  const raw = upgrade(readRaw(home))
  const from = Date.parse(raw.at || '') || now
  const channels = decayChannels(raw.channels, from, now)
  const carry = decayCarry(raw.carry, from, now)
  const value = valueOf({ carry, channels })
  const arousal = arousalOf(channels)
  return {
    ok: true,
    word: raw.word || '',
    note: raw.note || '',
    strength: Number(raw.strength) || 0,
    value,
    arousal,
    dominant: dominantChannel(channels),
    channels,
    channelsView: channelsView(channels),
    at: raw.at || null,
    firstAt: raw.firstAt || raw.at || null,
    history: raw.history || [],
  }
}

function writeMood(home, rec) {
  mkdirSync(join(home, 'state'), { recursive: true })
  const f = moodPath(home)
  const tmp = `${f}.tmp-${process.pid}`
  // 同目录 rename 是原子的：读的一方不会看到半截 JSON
  writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`, 'utf8')
  renameSync(tmp, f)
}

/** 记一次感受：没给词只记这句话、不动分数；给词走 appraise 六通道。 */
export function feelMood(home, { mood = '', note = '', strength = 2 } = {}, { now = Date.now() } = {}) {
  const raw = upgrade(readRaw(home))
  const from = Date.parse(raw.at || '') || now
  const prevChannels = decayChannels(raw.channels, from, now)
  const prevCarry = decayCarry(raw.carry, from, now)
  const prevValue = valueOf({ carry: prevCarry, channels: prevChannels })
  const word = String(mood || '').trim()
  const noteText = String(note || '').slice(0, 200)
  const s = Math.max(1, Math.min(3, Number(strength) || 2))
  const at = new Date(now).toISOString()
  const last = raw.last || (raw.word ? { word: raw.word, note: raw.note || '', at: Date.parse(raw.at || '') || 0 } : null)

  let result
  if (!word) {
    result = {
      channels: prevChannels, carry: prevCarry, value: prevValue, arousal: arousalOf(prevChannels),
      channel: '', impulse: 0, delta: 0, duplicate: false, target: null,
    }
  } else {
    const base = targetOf(word)
    result = appraise({
      word, note: noteText, base, strength: s, channels: prevChannels, carry: prevCarry,
      value: prevValue, now, last,
    })
  }

  const entry = {
    at, mood: word, note: noteText, strength: word ? s : 0,
    value: result.value, channel: result.channel || '', delta: result.delta || 0,
    impulse: result.impulse || 0, ...(result.duplicate ? { duplicate: true } : {}),
  }
  const rec = {
    word, note: noteText, strength: word ? s : 0,
    channels: result.channels, carry: result.carry,
    value: result.value, arousal: result.arousal,
    at, firstAt: raw.firstAt || raw.at || at,
    history: [...(raw.history || []), entry].slice(-MAX_HISTORY),
    last: word ? { word, note: noteText, at: now } : raw.last || null,
  }
  writeMood(home, rec)
  return {
    ok: true,
    word, note: noteText, strength: rec.strength,
    value: result.value, arousal: result.arousal,
    channel: result.channel || '', delta: result.delta || 0,
    duplicate: !!result.duplicate,
    channels: result.channels,
    channelsView: channelsView(result.channels),
    at,
  }
}
