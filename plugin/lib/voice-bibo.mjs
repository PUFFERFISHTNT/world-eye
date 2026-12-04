/**
 * lib/voice-bibo.mjs —— 我自己的说话声（「哔哔啵啵」）
 * ============================================================================
 * 来历：2026-11-17 主人塞来的 BV1UMsK6bE1a（哈基科技 Bibibobo，MIT）。
 *      原文说得很清楚：一句话 = 一条锯齿波 + 两个带通滤波器捏五个口型，一个字一声。
 *      我们**不装它的插件、不引运行时**，只把 98 行算法 vendor 进来（lib/vendor/bibibobo.mjs），
 *      外面包这一层：缓存 + 落盘 + 一句数字。
 *
 * 为什么值得内化：小屋里的我、视频里的小人，说话一直是借别人的 TTS。
 *      这个不是 TTS —— 它不会说人话，只会「哔哔啵啵」，但**同一句话永远是同一声**（按字哈希），
 *      所以它像我的嗓子：短、Q、每个字有自己的音高和口型，零模型、零网络、零费用。
 *
 * 契约（别改字段名，控制台和脚本都按它读）：
 *   speak(text, opts) -> {
 *     ok, path, ms, cached, bytes, seconds, voice, chars,
 *     synthMs, totalMs            // 合成耗时 / 本次总耗时（缓存命中时 synthMs=0）
 *   }
 *   speakBuffer(text, opts) -> { samples: Float32Array, sampleRate, seconds, voice }
 *
 * 缓存：state/voice/<sha1(text|voice|sampleRate|step)>.wav —— 同句同声线直接命中；force=true 重算。
 * 开关：config.capabilities['voice-bibo'].enabled（默认 true，见 lib/capabilities.mjs）。
 *      关掉时 speak() 返回 { ok:false, reason:'capability-off' }，不 import 也不合成。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 家目录（跟 lib/core.mjs 同一口径：WORLD_EYE_HOME 优先） */
const HOME = () => process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
export const VOICE_DIR = () => join(HOME(), 'state', 'voice')

/** 支持的声线（vendor 里就这两条，别自己加音阶） */
export const VOICES = ['fish', 'lumo']

/** 太长的一句话不合成（一口气念 2000 字没人听，而且纯 CPU 会卡手） */
export const MAX_CHARS = 2000

const sha1 = (s) => createHash('sha1').update(s).digest('hex')

/** 能力开着没（读同一份 config；读不到按默认 true —— 这是「拿不准先别挡路」） */
export function capabilityOn() {
  try {
    const c = JSON.parse(readFileSync(join(HOME(), 'config.json'), 'utf8'))
    const cap = c?.capabilities?.['voice-bibo']
    if (cap && typeof cap.enabled === 'boolean') return cap.enabled
    return true // 默认开：小屋/视频都要用
  } catch { return true }
}

/** 缓存文件名（同句同声线同一个键；sampleRate/step 也算进去，参数变了就不算命中） */
export function cacheKey(text, { voice = 'fish', sampleRate = 44100, step } = {}) {
  return sha1(`${voice}|${sampleRate}|${step ?? ''}|${String(text)}`)
}

/**
 * 合成一句话成采样，不落盘。给「要临时塞进视频/游戏」的调用方。
 * @param {string} text
 * @param {{voice?: 'fish'|'lumo', sampleRate?: number, step?: number, gap?: number, force?: boolean}} [opts]
 */
export async function speakBuffer(text, opts = {}) {
  const s = String(text ?? '').trim()
  if (!s) return { ok: false, reason: 'empty' }
  if ([...s].length > MAX_CHARS) return { ok: false, reason: 'too-long', chars: [...s].length, max: MAX_CHARS }
  if (!capabilityOn() && opts.force !== true) return { ok: false, reason: 'capability-off' }
  const mod = await import('./vendor/bibibobo.mjs')
  const voice = VOICES.includes(opts.voice) ? opts.voice : 'fish'
  const sampleRate = Number(opts.sampleRate) || 44100
  const samples = mod.synth(s, {
    voice,
    sampleRate,
    ...(opts.step ? { step: Number(opts.step) } : {}),
    ...(opts.gap ? { gap: Number(opts.gap) } : {}),
  })
  return {
    ok: true, samples, sampleRate, voice,
    seconds: Number((samples.length / sampleRate).toFixed(3)),
    chars: [...s].length,
  }
}

/**
 * 说一句：有缓存就命中，没有才合成。
 * @param {string} text
 * @param {{voice?: 'fish'|'lumo', sampleRate?: number, step?: number, gap?: number, force?: boolean, outDir?: string}} [opts]
 */
export async function speak(text, opts = {}) {
  const t0 = performance.now()
  const s = String(text ?? '').trim()
  if (!s) return { ok: false, reason: 'empty' }
  if ([...s].length > MAX_CHARS) return { ok: false, reason: 'too-long', chars: [...s].length, max: MAX_CHARS }
  if (!capabilityOn() && opts.force !== true) return { ok: false, reason: 'capability-off' }
  const voice = VOICES.includes(opts.voice) ? opts.voice : 'fish'
  const sampleRate = Number(opts.sampleRate) || 44100
  const dir = opts.outDir ? String(opts.outDir) : VOICE_DIR()
  const file = join(dir, `${cacheKey(s, { voice, sampleRate, step: opts.step })}.wav`)

  if (!opts.force && existsSync(file)) {
    const st = statSync(file)
    return {
      ok: true, path: file, cached: true,
      // 缓存命中没有计算耗时；音频长度按 WAV 头（data 段）反算
      ms: Number((((st.size - 44) / 2 / sampleRate) * 1000).toFixed(1)),
      seconds: Number(((st.size - 44) / 2 / sampleRate).toFixed(3)),
      bytes: st.size, voice, chars: [...s].length,
      synthMs: 0, totalMs: Number((performance.now() - t0).toFixed(2)),
    }
  }

  const buf = await speakBuffer(s, { voice, sampleRate, step: opts.step, gap: opts.gap, force: opts.force })
  if (!buf.ok) return buf
  const mod = await import('./vendor/bibibobo.mjs')
  const wav = mod.toWav(buf.samples, sampleRate)
  mkdirSync(dir, { recursive: true })
  // 先写临时文件再 rename：两个班同时合成同一句也不会读到半个文件
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, wav)
  renameSync(tmp, file)
  const synthMs = Number((performance.now() - t0).toFixed(2))
  return {
    ok: true, path: file, cached: false,
    ms: Number((buf.seconds * 1000).toFixed(1)),
    seconds: buf.seconds, bytes: wav.byteLength, voice, chars: buf.chars,
    synthMs, totalMs: synthMs,
  }
}

/** 缓存里现有的 wav（控制台/自检用）：条数 + 总字节 + 目录 */
export function cacheStats() {
  const dir = VOICE_DIR()
  try {
    const files = readdirSync(dir).filter((f) => f.endsWith('.wav'))
    let bytes = 0
    for (const f of files) { try { bytes += statSync(join(dir, f)).size } catch { /* 并发删除就算了 */ } }
    return { dir, files: files.length, bytes }
  } catch { return { dir, files: 0, bytes: 0 } }
}

export default { speak, speakBuffer, cacheKey, capabilityOn, VOICES, VOICE_DIR, MAX_CHARS }
