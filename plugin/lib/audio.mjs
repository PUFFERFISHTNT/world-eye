/**
 * 听声音 —— 本机音频理解（2026-11-02 从 dsh-soundcheck + DSH-SoundTry 合并进来的跨平台部分）。
 *
 *   analyze     音乐结构/音色：BPM、调性、和弦、段落、响度、YAMNet 声源（soundcheck 的 analyze.py）
 *   section     只分析一段（start/end）
 *   bands       分频段诊断（判断「音乐还是录音」）
 *   separate    MDX-Net 分人声/伴奏（soundtry 的 onnx 路径，64MB 模型）
 *   transcribe  faster-whisper 本机转写（可选先分离再转写）
 *
 * 默认本机处理。已经启用的可选 Windows 音频后端会将输入送往该设备；不调用云端模型。
 * 模型在 ~/.dsh/world-eye/models/audio/（插件可换，模型不跟着漂）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { homedir } from 'node:os'
import { createWindowsAudio } from './audio-windows.mjs'

const MAX_CAPTURE = 4_000_000

function expandHome(p) {
  const s = String(p ?? '').trim()
  if (!s) return ''
  return s.startsWith('~/') ? join(homedir(), s.slice(2)) : s
}

/** 接受秒数或 "1:30" / "1:02:03"（和 analyze.py 的 --start/--end 一致）。 */
function parseTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  const s = String(value ?? '').trim()
  if (!s) return NaN
  const parts = s.split(':')
  if (parts.length > 3) return NaN
  let total = 0
  for (const p of parts) {
    const n = Number(p)
    if (!Number.isFinite(n)) return NaN
    total = total * 60 + n
  }
  return total
}

const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)

export function createAudio({ pluginDir, home, cfg = () => ({}), log = () => {} }) {
  const analyzeScript = join(pluginDir, 'scripts', 'audio', 'analyze.py')
  const melodyScript = join(pluginDir, 'scripts', 'audio', 'melody.py')
  const sepScript = join(pluginDir, 'scripts', 'audio', 'sep.py')
  const transcribeScript = join(pluginDir, 'scripts', 'transcribe.py')
  const modelDir = join(home, 'models', 'audio')
  const dataDir = join(home, 'audio-data')

  /** 找一个装好 librosa/onnxruntime 的 python。config.audio.pythonPath 优先。 */
  const resolvePython = () => {
    const candidates = [
      expandHome(cfg()?.audio?.pythonPath),
      join(homedir(), '.dsh', 'bili-duty', '.venv-asr', 'bin', 'python'),
      join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
      '/opt/homebrew/bin/python3',
      '/usr/bin/python3',
    ].filter(Boolean)
    for (const p of candidates) if (existsSync(p)) return p
    return 'python3'
  }

  const run = (argv, { timeout = 180_000 } = {}) => new Promise((resolve) => {
    let out = ''
    let err = ''
    let done = false
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v) } }
    let child
    try {
      child = spawn(resolvePython(), argv, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
          DSH_EYE_AUDIO_MODELS: modelDir,
          DSH_AUDIO_DATA_DIR: dataDir,
        },
      })
    } catch (e) {
      resolve({ code: -2, stdout: '', stderr: `SPAWN_FAILED: ${e?.message || e}` })
      return
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已经没了 */ }
      finish({ code: -1, stdout: out, stderr: `${err}\n[超时 ${Math.round(timeout / 1000)}s]` })
    }, Math.max(5000, timeout))
    child.stdout.on('data', (d) => { if (out.length < MAX_CAPTURE) out += d.toString('utf8') })
    child.stderr.on('data', (d) => { if (err.length < MAX_CAPTURE) err += d.toString('utf8') })
    child.on('error', (e) => finish({ code: -2, stdout: out, stderr: String(e?.message || e) }))
    child.on('close', (c) => finish({ code: c, stdout: out, stderr: err }))
  })

  const need = (input, what = 'input') => {
    const p = expandHome(input)
    if (!p) throw new Error(`eye_audio 需要 ${what}（本地音频/视频文件路径）`)
    if (!existsSync(p)) throw new Error(`文件不存在：${p}`)
    return p
  }

  const fail = (action, r) => ({
    ok: false,
    action,
    error: `python 退出 ${r.code}`,
    detail: String(r.stderr || r.stdout || '').trim().slice(-1200),
  })

  const { viaWindows, winReady } = createWindowsAudio({ options: () => cfg()?.audio?.windows, log })

  const wantWindows = (backend) => {
    const b = String(backend || 'auto').toLowerCase()
    return b === 'auto' || b === 'windows' || b === 'win'
  }
  const mustWindows = (backend) => ['windows', 'win'].includes(String(backend || '').toLowerCase())


  async function analyze({ input, start, end, blocks, json, brief, detail, preview } = {}) {
    const file = need(input)
    const argv = [analyzeScript, file]
    const s = start === undefined || start === null ? NaN : parseTime(start)
    const e = end === undefined || end === null ? NaN : parseTime(end)
    if (Number.isFinite(s)) argv.push('--start', String(s))
    if (Number.isFinite(e)) argv.push('--end', String(e))
    if (Number.isFinite(s) && Number.isFinite(e) && e <= s) throw new Error(`end(${e}) 必须大于 start(${s})`)
    if (Number(blocks) > 0) argv.push('--blocks', String(Number(blocks)))
    if (json) argv.push('--json')
    if (brief) argv.push('--brief')
    if (detail) argv.push('--detail')
    if (preview) argv.push('--preview')
    log(`[audio] analyze ${basename(file)}${Number.isFinite(s) ? ` ${s}-${Number.isFinite(e) ? e : 'end'}s` : ''}`)
    const r = await run(argv, { timeout: 180_000 })
    if (r.code !== 0) return fail('analyze', r)
    return { ok: true, action: 'analyze', text: String(r.stdout || '').trim(), file }
  }

  async function section({ input, start, end, blocks, json, brief, detail } = {}) {
    const s = parseTime(start)
    const e = parseTime(end)
    if (!Number.isFinite(s) || !Number.isFinite(e)) throw new Error('section 需要 start/end（秒或 "1:30"）')
    if (e <= s) throw new Error(`end(${e}) 必须大于 start(${s})`)
    return analyze({ input, start: s, end: e, blocks: blocks || 8, json, brief, detail })
  }

  async function bands({ input, start, end } = {}) {
    const file = need(input)
    const argv = [analyzeScript, file, '--bands']
    const s = start === undefined ? NaN : parseTime(start)
    const e = end === undefined ? NaN : parseTime(end)
    if (Number.isFinite(s)) argv.push('--start', String(s))
    if (Number.isFinite(e)) argv.push('--end', String(e))
    const r = await run(argv, { timeout: 120_000 })
    if (r.code !== 0) return fail('bands', r)
    return { ok: true, action: 'bands', text: String(r.stdout || '').trim(), file }
  }

  async function separate({ input, outDir, maxSeconds } = {}) {
    const file = need(input)
    const dir = outDir
      ? expandHome(outDir)
      : join(home, 'audio', 'stems', `${basename(file, extname(file)).slice(0, 40)}-${stamp()}`)
    mkdirSync(dir, { recursive: true })
    const model = join(modelDir, 'Kim_Vocal_2.onnx')
    const argv = [sepScript, file, dir, '--max-seconds', String(Number(maxSeconds) > 0 ? Number(maxSeconds) : 300)]
    if (existsSync(model)) argv.push('--model', model)
    log(`[audio] separate ${basename(file)} → ${dir}`)
    const r = await run(argv, { timeout: 900_000 })
    if (r.code !== 0) return fail('separate', r)
    // 最后一行是 JSON，前面可能混着 ffmpeg/onnx 的日志
    const lines = String(r.stdout || '').trim().split('\n').filter(Boolean)
    let data = null
    for (let i = lines.length - 1; i >= 0; i--) {
      try { data = JSON.parse(lines[i]); break } catch { /* 继续往前找 */ }
    }
    if (!data?.ok) return { ok: false, action: 'separate', error: data?.error || '分离脚本没给 JSON', detail: r.stderr.slice(-800) }
    const size = (p) => { try { return statSync(p).size } catch { return 0 } }
    return {
      ok: true,
      action: 'separate',
      vocals: data.vocals,
      instrumental: data.instrumental,
      vocals16k: data.vocals16k,
      duration: data.duration,
      elapsed: data.elapsed,
      rmsRatio: data.rmsRatio,
      bytes: { vocals: size(data.vocals), instrumental: size(data.instrumental) },
      note: '人声按混音 RMS 校准；伴奏=混音−人声，可能有残留。分离只治 BGM 盖人声，不治同音字。',
    }
  }

  /** 旋律：音域 / 最常出现的音 / 调性 / 窗口走向。
   *  2026-11-07 从 dsh-soundtry 1.0.3 的 cmd_melody 搬来（pyin + 八度纠正）。
   *  默认先分人声——直接在混音上跑 pyin 会锁到贝斯，音域会假低一个八度。 */
  async function melody({ input, start, end, windows, separate: doSep = true, maxSeconds, backend = 'auto', timeoutSeconds } = {}) {
    if (wantWindows(backend)) {
      const w = await viaWindows('melody', { input, windows, timeoutSeconds })
      if (w.ok) return w
      if (mustWindows(backend)) return w
      log(`[audio] Windows 旋律没成（${w.error}），回本机`)
    }
    const file = need(input)
    let vocals = ''
    let sepInfo = null
    if (doSep) {
      const s = await separate({ input: file, maxSeconds: maxSeconds || 300 })
      if (s.ok) { vocals = s.vocals; sepInfo = { vocals: s.vocals, elapsed: s.elapsed } }
    }
    const argv = [melodyScript, file]
    if (vocals) argv.push('--vocals', vocals)
    const s = start === undefined || start === null ? NaN : parseTime(start)
    const e = end === undefined || end === null ? NaN : parseTime(end)
    if (Number.isFinite(s)) argv.push('--start', String(s))
    if (Number.isFinite(e)) argv.push('--end', String(e))
    const ws = Array.isArray(windows) ? windows : (windows ? String(windows).split(',').map((x) => x.trim()).filter(Boolean) : [])
    for (const w of ws) {
      const t = String(w || '').trim()
      if (!t) continue
      const parts = t.split(':')
      if (parts.length < 3) continue
      // label:a:b（label 里允许中文，不含冒号）
      const label = parts.slice(0, parts.length - 2).join(':')
      argv.push('--window', `${label}:${parts[parts.length - 2]}:${parts[parts.length - 1]}`)
    }
    argv.push('--json')
    log(`[audio] melody ${basename(file)}${vocals ? ' (vocals)' : ''}`)
    const r = await run(argv, { timeout: 600_000 })
    let data = null
    for (const line of String(r.stdout || '').split('\n')) {
      const i = line.indexOf('@@JSON@@')
      if (i >= 0) { try { data = JSON.parse(line.slice(i + 8)) } catch { /* 下一行 */ } }
    }
    if (!data?.ok) return r.code !== 0 ? fail('melody', r) : { ok: false, action: 'melody', error: data?.error || '旋律脚本没给 JSON', detail: String(r.stderr || '').slice(-800) }
    const text = String(r.stdout || '').split('@@JSON@@')[0].trim()
    return { ok: true, action: 'melody', ...data, text, file, separated: sepInfo }
  }

  async function transcribe({ input, model, lang = 'zh', prompt = '', vad = true, separate: doSep = false, backend = 'auto', timeoutSeconds } = {}) {
    if (wantWindows(backend)) {
      const w = await viaWindows('transcribe', { input, model: model || 'medium', lang, prompt, vad, timeoutSeconds })
      if (w.ok) return w
      if (mustWindows(backend)) return w
      log(`[audio] Windows 转写没成（${w.error}），回本机`)
    }
    let file = need(input)
    const macModel = model || 'small'
    let sepInfo = null
    if (doSep) {
      const s = await separate({ input: file, maxSeconds: 600 })
      if (!s.ok) return { ...s, action: 'transcribe' }
      file = s.vocals16k
      sepInfo = { vocals: s.vocals, instrumental: s.instrumental, elapsed: s.elapsed }
    }
    const out = join(dirname(file), `asr-${macModel}-${stamp()}.json`)
    const argv = [transcribeScript, file, '--model', String(macModel), '--lang', String(lang || 'zh'), '--out', out]
    if (prompt) argv.push('--prompt', String(prompt))
    if (!vad) argv.push('--no-vad')
    log(`[audio] transcribe ${basename(file)} model=${macModel}`)
    const r = await run(argv, { timeout: 1_800_000 })
    if (r.code !== 0) return fail('transcribe', r)
    if (!existsSync(out)) return { ok: false, action: 'transcribe', error: '转写没出结果文件', detail: r.stderr.slice(-800) }
    const j = JSON.parse(readFileSync(out, 'utf8'))
    if (!j.ok) return { ok: false, action: 'transcribe', error: j.error || 'ASR 失败' }
    const segments = Array.isArray(j.segments) ? j.segments : []
    return {
      ok: true,
      action: 'transcribe',
      backend: 'mac',
      engine: j.engine,
      language: j.language,
      duration: j.duration,
      segments,
      text: segments.map((s) => String(s.text || '')).join('\n'),
      separated: sepInfo,
      note: '本机 CPU 转写，不联网不花钱；同音字会错，数字/专名回原片或字幕核一遍。',
    }
  }

  /* ─────────── SoundTry 独有的几个（本机没有对应物） ───────────
   * 2026-11-07 接的。它们只在 Windows 那台上有，Windows 不在就直说，不假装测过。
   */

  const onlyWindows = (action) => async (args = {}) => {
    if (!wantWindows(args.backend)) return { ok: false, action, error: '本机后端不支持此操作。' }
    const w = await viaWindows(action, args)
    if (w.ok) return w
    if (w.skipped && String(w.error || '').includes('没这个动作')) return w
    return {
      ok: false,
      action,
      backend: 'windows',
      error: w.error || `${action} 只有 Windows 那颗耳朵有`,
      hint: '未启用 Windows 音频后端、设备离线或依赖未就绪时，这几个动作没有本机回退。',
    }
  }

  const chords = onlyWindows('chords')
  const rhythm = onlyWindows('rhythm')
  const structure = onlyWindows('structure')
  /** 六件套一起（转写/节奏/旋律/和弦 + 摘要），一条命令约等于一次完整听诊。 */
  const deep = onlyWindows('all')

  return { analyze, section, bands, separate, transcribe, melody, chords, rhythm, structure, deep, resolvePython, viaWindows, winReady }
}
