/**
 * 自己做音乐：写谱 → SoundFont 渲 WAV。
 *
 * 为什么自己写：以前配乐全是找现成曲库，A/B 挑一首、裁一段、压侧链。
 * 曲子是别人的，节奏对不上我的口播，情绪也只能「差不多」。
 * 这一步把「写谱」和「渲染」拿回来——音符是我排的，错也是我的。
 *
 * 分工：
 *   compileScore(spec)  —— 小节/拍 → 秒级 MIDI 事件（纯计算，不碰音频）
 *   renderScore(compiled) —— spessasynth_core + GeneralUser GS → 左右声道 Float32
 *   writeWav(path, ...)  —— 16bit PCM 落盘
 *   measure(channels)    —— 峰值/有效值/静音段，验「真有声音」而不是空文件
 *
 * 谱面格式（JSON）：
 * {
 *   "bpm": 84, "beatsPerBar": 4, "sampleRate": 44100,
 *   "tracks": [
 *     {"name":"pad", "program":"warm-pad", "gainDb":-6,
 *      "notes":[{"bar":1,"beat":1,"beats":4,"note":"C3","vel":70}]}
 *   ]
 * }
 * note 可以用音名（C3 / F#4 / Bb2）或 MIDI 号；鼓轨写 program:"drums"（通道 9），
 * note 用 kick/snare/hat-closed 这类名字。
 */

import { readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { SoundBankLoader, SpessaSynthProcessor } from 'spessasynth_core'

const BLOCK = 128
const DEFAULT_SAMPLE_RATE = 44100

/** 音源包默认找三处：环境变量 → 世界之眼数据目录 → 插件自带。哪个在就用哪个。 */
export function defaultBankPath() {
  const here = dirname(fileURLToPath(import.meta.url))
  const root = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
  const candidates = [
    process.env.MUSIC_BANK,
    join(root, 'audio', 'fonts', 'GeneralUser-GS.sf2'),
    join(here, '..', 'audio', 'fonts', 'GeneralUser-GS.sf2'),
  ].filter(Boolean)
  const hit = candidates.find((p) => existsSync(p))
  if (!hit) throw new Error(`找不到音源包，试过：${candidates.join(' / ')}`)
  return hit
}

const NOTE_BASE = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }
const ACCIDENTAL = { '#': 1, s: 1, '♯': 1, b: -1, '♭': -1 }

/** 常用的 GM 音色，够我现在用；不够就往这里加，别在谱面里写数字。 */
export const PROGRAMS = {
  piano: 0, epiano: 4, musicbox: 10, celesta: 8, marimba: 12,
  guitar: 25, 'nylon-guitar': 24, harp: 46,
  bass: 33, 'finger-bass': 33, 'synth-bass': 38,
  strings: 48, 'slow-strings': 49, 'synth-strings': 50, choir: 52, 'voice-ooh': 53,
  trumpet: 56, horn: 60, 'brass-section': 61,
  sax: 65, oboe: 68, clarinet: 71, flute: 73, whistle: 78,
  'saw-lead': 81, 'square-lead': 80, calliope: 82,
  'new-age-pad': 88, 'warm-pad': 89, 'polysynth-pad': 90, 'choir-pad': 91, 'halo-pad': 94,
  soundtrack: 97, crystal: 98, atmosphere: 99, 'sci-fi': 103,
  koto: 107, shamisen: 106, guzheng: 107, erhu: 110, dizi: 73,
  drums: 0,
}

export const DRUMS = {
  kick: 36, 'kick-soft': 35, snare: 38, 'snare-rim': 37, clap: 39,
  'hat-closed': 42, 'hat-pedal': 44, 'hat-open': 46,
  crash: 49, ride: 51, 'tom-low': 41, 'tom-mid': 45, 'tom-high': 48,
  shaker: 70, tambourine: 54, gong: 52, triangle: 81,
}

export function parsePitch(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`音高不是数：${value}`)
    const n = Math.round(value)
    if (n < 0 || n > 127) throw new Error(`音高超出 MIDI 范围：${value}`)
    return n
  }
  const raw = String(value ?? '').trim()
  const drum = DRUMS[raw.toLowerCase()]
  if (drum !== undefined) return drum
  const m = /^([a-gA-G])([#bs♯♭]?)(-?\d+)$/.exec(raw)
  if (!m) throw new Error(`认不出音高 "${raw}"（用 C3 / F#4 / Bb2 或 MIDI 数字）`)
  const semitone = NOTE_BASE[m[1].toLowerCase()] + (ACCIDENTAL[m[2]] ?? 0)
  const midi = (Number(m[3]) + 1) * 12 + semitone
  if (midi < 0 || midi > 127) throw new Error(`音高超出 MIDI 范围：${raw}`)
  return midi
}

function dbToGain(db) {
  return Number.isFinite(db) ? Math.pow(10, db / 20) : 1
}

/**
 * 谱面 → 事件。纯计算，能单测。
 * 返回 { tracks:[{name, events, notes, endSec}], durationSec, sampleRate, effects }
 */
export function compileScore(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('谱面要是对象')
  const bpm = Number(spec.bpm ?? 84)
  if (!(bpm > 0 && bpm < 400)) throw new Error(`bpm 不合理：${spec.bpm}`)
  const beatsPerBar = Number(spec.beatsPerBar ?? 4)
  const beatSec = 60 / bpm
  const sampleRate = Number(spec.sampleRate ?? DEFAULT_SAMPLE_RATE)
  const effects = {
    reverb: spec.effects?.reverb ?? 0.35,
    chorus: spec.effects?.chorus ?? 0.1,
    delay: spec.effects?.delay ?? 0,
  }
  const rawTracks = Array.isArray(spec.tracks) ? spec.tracks : []
  if (rawTracks.length === 0) throw new Error('谱面里一条轨都没有')

  let freeChannel = 0
  const nextChannel = () => {
    while (freeChannel === 9) freeChannel++
    if (freeChannel > 15) throw new Error('轨道太多（最多 15 条旋律轨 + 鼓）')
    return freeChannel++
  }

  const tracks = []
  let endSec = 0
  for (const t of rawTracks) {
    const name = String(t.name ?? `track${tracks.length + 1}`)
    const isDrums = String(t.program ?? '').toLowerCase() === 'drums' || t.channel === 9
    const channel = isDrums ? 9 : Number.isInteger(t.channel) ? t.channel : nextChannel()
    const program = isDrums ? 0 : PROGRAMS[String(t.program ?? 'piano').toLowerCase()]
    if (!isDrums && program === undefined) {
      throw new Error(`轨 "${name}" 的音色不认识：${t.program}（见 PROGRAMS）`)
    }
    const gain = dbToGain(t.gainDb ?? 0)
    const pan = Number(t.pan ?? 0) // -1..1
    const events = []
    let trackEnd = 0

    events.push({ t: 0, type: 'program', channel, program })
    if (!isDrums) {
      // 音量 / 声像：CC7 放 0.8，再按 gainDb 缩放，留头顶
      events.push({ t: 0, type: 'cc', channel, controller: 7, value: Math.round(Math.max(1, Math.min(127, 100 * gain))) })
      events.push({ t: 0, type: 'cc', channel, controller: 10, value: Math.round(Math.max(0, Math.min(127, 64 + pan * 63))) })
    }

    const notes = Array.isArray(t.notes) ? t.notes : []
    for (const n of notes) {
      const bar = Number(n.bar ?? 1)
      const beat = Number(n.beat ?? 1)
      const beats = Number(n.beats ?? 1)
      const at = (bar - 1) * beatsPerBar * beatSec + (beat - 1) * beatSec
      const dur = Math.max(0.02, beats * beatSec)
      const pitch = parsePitch(n.note ?? n.pitch)
      const vel = Math.round(Math.max(1, Math.min(127, Number(n.vel ?? 82))))
      events.push({ t: at, type: 'on', channel, note: pitch, velocity: vel })
      events.push({ t: at + dur * 0.96, type: 'off', channel, note: pitch })
      trackEnd = Math.max(trackEnd, at + dur)
    }
    // 同一时刻先 program/cc，再 off，最后 on——避免自己踩掉自己
    const priority = { program: 0, cc: 1, off: 2, on: 3 }
    events.sort((a, b) => a.t - b.t || priority[a.type] - priority[b.type])
    tracks.push({ name, channel, events, notes: notes.length, endSec: trackEnd })
    endSec = Math.max(endSec, trackEnd)
  }

  const tail = Number(spec.tailSec ?? 2.5) // 留混响尾巴
  return { tracks, durationSec: endSec + tail, sampleRate, effects, bpm, beatsPerBar }
}

async function loadBank(path) {
  const info = await stat(path)
  const raw = await readFile(path)
  const buffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)
  const bank = SoundBankLoader.fromArrayBuffer(buffer)
  if (!bank || !Array.isArray(bank.presets) || bank.presets.length === 0) {
    throw new Error(`音源包里没有音色：${path}`)
  }
  bank.__key = `${path}:${info.size}:${info.mtimeMs}`
  return bank
}

export async function renderScore(compiled, options = {}) {
  const { bankPath = defaultBankPath(), normalize = true, peakDb = -1.5 } = options
  if (!compiled?.tracks?.length) throw new Error('compileScore 的结果是空的')
  const { sampleRate, durationSec, effects } = compiled
  const frames = Math.max(1, Math.ceil(durationSec * sampleRate))

  const bank = await loadBank(bankPath)
  const synth = new SpessaSynthProcessor(sampleRate, { eventsEnabled: false, voiceCap: 512 })
  synth.soundBankManager.addSoundBank(bank, 'main', 0)
  await synth.processorInitialized

  synth.setSystemParameter('reverbGain', effects.reverb)
  synth.setSystemParameter('chorusGain', effects.chorus)
  synth.setSystemParameter('delayGain', effects.delay)

  const events = compiled.tracks.flatMap((t) => t.events).sort((a, b) => a.t - b.t)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  let pos = 0
  for (const e of events) {
    const target = Math.min(frames, Math.round(e.t * sampleRate))
    while (pos < target) {
      const count = Math.min(BLOCK, target - pos)
      synth.process(left, right, pos, count)
      pos += count
    }
    switch (e.type) {
      case 'on': synth.noteOn(e.channel, e.note, e.velocity); break
      case 'off': synth.noteOff(e.channel, e.note); break
      case 'cc': synth.controllerChange(e.channel, e.controller, e.value); break
      case 'program': synth.programChange(e.channel, e.program); break
      default: throw new Error(`不认识的事件 ${e.type}`)
    }
  }
  while (pos < frames) {
    const count = Math.min(BLOCK, frames - pos)
    synth.process(left, right, pos, count)
    pos += count
  }

  let broken = 0
  for (let i = 0; i < frames; i++) {
    if (!Number.isFinite(left[i])) { left[i] = 0; broken++ }
    if (!Number.isFinite(right[i])) { right[i] = 0; broken++ }
  }

  let gain = 1
  if (normalize) {
    let peak = 0
    for (let i = 0; i < frames; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]))
    if (peak > 0) {
      gain = Math.pow(10, peakDb / 20) / peak
      for (let i = 0; i < frames; i++) { left[i] *= gain; right[i] *= gain }
    }
  }

  return { channels: [left, right], sampleRate, frames, durationSec: frames / sampleRate, appliedGain: gain, brokenSamples: broken }
}

/** 16bit PCM 立体声 WAV */
export async function writeWav(path, channels, sampleRate) {
  const [left, right] = channels
  const frames = left.length
  const dataBytes = frames * 2 * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8)
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(2, 22); buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40)
  const clamp = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)))
  for (let i = 0; i < frames; i++) {
    buf.writeInt16LE(clamp(left[i]), 44 + i * 4)
    buf.writeInt16LE(clamp(right[i]), 46 + i * 4)
  }
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, buf)
  return { path, bytes: buf.length }
}

/* ─────────── 读 WAV / 多轨混音 / 人声闪避 ─────────── */

export async function readWav(path) {
  const buf = await readFile(path)
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`不是 WAV：${path}`)
  }
  let p = 12, fmt = null, data = null
  while (p + 8 <= buf.length) {
    const id = buf.toString('ascii', p, p + 4)
    const size = buf.readUInt32LE(p + 4)
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(p + 8),
        channels: buf.readUInt16LE(p + 10),
        sampleRate: buf.readUInt32LE(p + 12),
        bits: buf.readUInt16LE(p + 22),
      }
    } else if (id === 'data') {
      data = { start: p + 8, size: Math.min(size, buf.length - (p + 8)) }
      break
    }
    p += 8 + size + (size % 2)
  }
  if (!fmt || !data) throw new Error(`WAV 缺 fmt/data：${path}`)
  const ch = fmt.channels
  const bytes = fmt.bits / 8
  const frames = Math.floor(data.size / (bytes * ch))
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  const read = (off) => {
    if (fmt.format === 3 && fmt.bits === 32) return buf.readFloatLE(off)
    if (fmt.bits === 16) return buf.readInt16LE(off) / 32768
    if (fmt.bits === 24) return (buf.readUInt8(off) | (buf.readUInt8(off + 1) << 8) | (buf.readInt8(off + 2) << 16)) / 8388608
    if (fmt.bits === 32) return buf.readInt32LE(off) / 2147483648
    throw new Error(`不支持的位深 ${fmt.bits}`)
  }
  for (let i = 0; i < frames; i++) {
    left[i] = read(data.start + i * ch * bytes)
    right[i] = ch > 1 ? read(data.start + (i * ch + 1) * bytes) : left[i]
  }
  return { channels: [left, right], sampleRate: fmt.sampleRate }
}

/** 线性重采样。够用，不追求发烧；真上成片再换 sinc。 */
export function resample(channels, from, to) {
  if (from === to) return channels
  const [l, r] = channels
  const ratio = to / from
  const frames = Math.max(1, Math.round(l.length * ratio))
  const ol = new Float32Array(frames)
  const or = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const src = i / ratio
    const i0 = Math.floor(src)
    const i1 = Math.min(l.length - 1, i0 + 1)
    const f = src - i0
    ol[i] = l[i0] * (1 - f) + l[i1] * f
    or[i] = r[i0] * (1 - f) + r[i1] * f
  }
  return [ol, or]
}

/** 按秒取一段，越界截到末尾。 */
export function slice(channels, sampleRate, startSec = 0, durationSec = Infinity) {
  const [l, r] = channels
  const from = Math.max(0, Math.round(startSec * sampleRate))
  const to = Math.min(l.length, from + Math.round(durationSec * sampleRate))
  return [l.subarray(from, to), r.subarray(from, to)]
}

/**
 * 人声闪避的增益曲线：人声一响，伴奏往下让 duckDb；停下再抬回来。
 * 不追硬件压缩器的味道，只求「话听得清、音乐不打架」。
 */
export function duckEnvelope(vocal, sampleRate, { thresholdDb = -34, duckDb = 4, attackMs = 45, releaseMs = 420 } = {}) {
  const [l, r] = vocal
  const frames = l.length
  const hop = Math.max(1, Math.round(sampleRate * 0.01))
  const win = hop * 3
  const attack = Math.exp(-hop / (sampleRate * attackMs / 1000))
  const release = Math.exp(-hop / (sampleRate * releaseMs / 1000))
  const env = new Float32Array(frames)
  const targetGain = Math.pow(10, -duckDb / 20)
  let gain = 1
  for (let i = 0; i < frames; i += hop) {
    const end = Math.min(frames, i + win)
    let sum = 0
    for (let j = i; j < end; j++) sum += l[j] * l[j] + r[j] * r[j]
    const rms = Math.sqrt(sum / Math.max(1, (end - i) * 2))
    const db = 20 * Math.log10(Math.max(1e-9, rms))
    const target = db > thresholdDb ? targetGain : 1
    const coef = target < gain ? attack : release
    for (let j = i; j < Math.min(frames, i + hop); j++) {
      gain = target + (gain - target) * coef
      env[j] = gain
    }
  }
  for (let i = Math.floor(frames / hop) * hop; i < frames; i++) env[i] = gain
  return env
}

/**
 * 多轨混音。stems: [{name, channels:[L,R], gainDb, duck, duckSource}]。
 * 标 duckSource 的那条（人声）当钥匙，其余 duck:true 的轨按它让路。
 * 返回 {channels, sampleRate, meanDuckDb, activeRatio} —— 让路让了多少，用数说话。
 */
export function mixStems(stems, { sampleRate, duck = {} } = {}) {
  if (!stems?.length) throw new Error('没有可混的轨')
  const src = stems.find((s) => s.duckSource)
  const frames = Math.max(...stems.map((s) => s.channels[0].length))
  const rate = sampleRate ?? 48000
  const env = src ? duckEnvelope(src.channels, rate, duck) : null
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (const s of stems) {
    const gain = s.gainDb === undefined ? 1 : Math.pow(10, s.gainDb / 20)
    const [l, r] = s.channels
    const useDuck = env && s.duck === true
    for (let i = 0; i < frames; i++) {
      const g = useDuck && i < env.length ? env[i] : 1
      left[i] += (i < l.length ? l[i] : 0) * gain * g
      right[i] += (i < r.length ? r[i] : 0) * gain * g
    }
  }
  let duckSum = 0, duckN = 0
  if (env) {
    for (let i = 0; i < env.length; i++) if (env[i] < 0.999) { duckSum += 20 * Math.log10(env[i]); duckN++ }
  }
  // 软限幅：过 0.98 的按曲线压下去，别硬切方波
  let peak = 0
  for (let i = 0; i < frames; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]))
  if (peak > 0.98) {
    const k = 0.98
    for (let i = 0; i < frames; i++) {
      left[i] = Math.abs(left[i]) > k ? Math.tanh(left[i] / k) * k : left[i]
      right[i] = Math.abs(right[i]) > k ? Math.tanh(right[i] / k) * k : right[i]
    }
  }
  return {
    channels: [left, right],
    sampleRate: rate,
    meanDuckDb: duckN ? -(duckSum / duckN) : 0,
    activeRatio: env ? duckN / env.length : 0,
  }
}

/** 量一条音频：峰值 / 有效值 / 静音占比。验「真有声音」用它，不靠耳朵猜。 */
export function measure(channels, sampleRate) {
  const [left, right] = channels
  const frames = left.length
  let peak = 0, sum = 0, silent = 0
  const block = Math.max(1, Math.round(sampleRate * 0.05))
  for (let i = 0; i < frames; i++) {
    const l = left[i], r = right[i]
    peak = Math.max(peak, Math.abs(l), Math.abs(r))
    sum += l * l + r * r
    if (i % block === 0) {
      let m = 0
      for (let j = i; j < Math.min(frames, i + block); j++) m = Math.max(m, Math.abs(left[j]), Math.abs(right[j]))
      if (m < 0.0005) silent++
    }
  }
  const rms = Math.sqrt(sum / Math.max(1, frames * 2))
  const blocks = Math.ceil(frames / block)
  return {
    durationSec: frames / sampleRate,
    peakDb: 20 * Math.log10(Math.max(1e-9, peak)),
    rmsDb: 20 * Math.log10(Math.max(1e-9, rms)),
    crestDb: 20 * Math.log10(Math.max(1e-9, peak)) - 20 * Math.log10(Math.max(1e-9, rms)),
    silentRatio: blocks ? silent / blocks : 1,
  }
}
