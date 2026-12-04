/**
 * storyboard 看片引擎（2026-11-02 接入）
 * ============================================================================
 * 主人 02:17 的原话：「看看这个视频和插件源码，这个能优化你看视频的效果和token消耗。
 * 你测试一下。然后如果好以后看视频就用这个看。」
 *
 * 它把一条片子的画面压成 1–N 张带时间戳的格子图（场景切点 + 音频包络），
 * 比旧路径（每 N 秒抽一帧再拼大图）快一个量级、token 少一半以上。
 *
 * 这一层只做「翻译」：把 vendor 里 storyboard CLI 的产物翻成 eye_watch 原来的返回形状，
 * 让上层（eye_watch / 我）不用改读法。失败一律抛错，由 eye_watch 决定回不回旧路径——
 * 这里不吞异常，也不假装成功。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const VENDOR_REL = 'vendor/dsh-video-storyboard'

/** 子进程：argv 数组、不走 shell（链接里带 && 也不会被执行）。 */
function run(bin, args, { timeoutMs = 600_000, env = process.env, cwd } = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let done = false
    let child
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v) } }
    const timer = setTimeout(() => {
      try { child?.kill('SIGKILL') } catch { }
      finish({ code: -1, stdout, stderr: `${stderr}\n[超时 ${timeoutMs}ms]` })
    }, Math.max(5_000, timeoutMs))
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env, cwd })
    } catch (e) {
      return finish({ code: -2, stdout, stderr: String(e?.message || e) })
    }
    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('error', (e) => finish({ code: -2, stdout, stderr: `${stderr}\n${e?.message || e}` }))
    child.on('close', (c) => finish({ code: c, stdout, stderr }))
  })
}

/**
 * 找 yt-dlp：只用于「链接」。本机已有 /tmp 的临时 venv 也要认，
 * 但不把 /tmp 当长期依赖——配置 watch.ytdlpPath 可以钉死。
 */
export function resolveYtdlpPath(cfg = {}) {
  const cands = [
    process.env.DSH_YTDLP_PATH,
    cfg.ytdlpPath,
    '/tmp/ytdlp-venv/bin/yt-dlp',
    join(process.env.HOME || '', '.local', 'bin', 'yt-dlp'),
    '/opt/homebrew/bin/yt-dlp',
    '/usr/local/bin/yt-dlp',
  ].filter(Boolean)
  for (const p of cands) {
    try { if (existsSync(p) && statSync(p).isFile()) return p } catch { }
  }
  return ''
}

/** 和 scripts/watch-video.py 的 speech_profile 同一套判据，口径别漂。 */
export function speechFromAudio(audio, duration) {
  const total = Math.max(Number(duration) || 0, 0.001)
  const gaps = Array.isArray(audio?.silences) ? audio.silences : []
  let silence = 0
  for (const g of gaps) {
    const from = Number(g?.from ?? g?.start ?? 0)
    const to = Number(g?.to ?? g?.end ?? 0)
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) silence += to - from
  }
  const speech = Math.max(0, total - silence)
  const ratio = Math.min(1, speech / total)
  const mean = Number(audio?.mean)
  const peak = Number(audio?.peak)
  let verdict
  let likely
  if ((Number.isFinite(mean) && mean < -45) || (Number.isFinite(peak) && peak < -45)) {
    verdict = '基本无声（可能是纯音乐或静音）'
    likely = false
  } else if (!gaps.length && !Number.isFinite(mean)) {
    verdict = '没有量到音轨（可能无音轨）'
    likely = false
  } else if (ratio < 0.10) {
    verdict = '人声极少（更像纯音乐/环境音）'
    likely = false
  } else if (ratio < 0.35) {
    verdict = '有零散人声'
    likely = true
  } else {
    verdict = '人声为主'
    likely = true
  }
  return {
    speech_ratio: Number(ratio.toFixed(3)),
    silence_seconds: Number(silence.toFixed(1)),
    mean_db: Number.isFinite(mean) ? Number(mean.toFixed(1)) : null,
    likely_speech: likely,
    verdict,
    advice: likely ? '可以转写（audio_for_asr 已导出）' : '别急着转写：没有可靠人声时 ASR 会硬编句子出来',
  }
}

/**
 * 跑 storyboard 引擎。
 * @param {object} o
 * @param {string} o.pluginDir 插件根
 * @param {string} o.ref        BV 号 / 链接 / 本地文件
 * @param {number} o.frames     目标帧数（12–16 比较合适；0=让 CLI 自己定）
 * @param {string} o.home       ~/.dsh/world-eye
 * @param {object} o.cfg        config.watch
 */
export async function runStoryboardWatch({ pluginDir, ref, frames = 16, home, cfg = {} }) {
  const vendor = join(pluginDir, VENDOR_REL)
  const bin = join(vendor, 'bin', 'storyboard.mjs')
  if (!existsSync(bin)) throw new Error(`storyboard 没 vendor 进来（缺 ${bin}）`)

  const env = { ...process.env }
  const ytdlp = resolveYtdlpPath(cfg)
  if (ytdlp) env.DSH_YTDLP_PATH = ytdlp

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const work = join(home, 'media', 'watch', `${stamp}-${String(ref).replace(/[^a-zA-Z0-9]/g, '').slice(-10) || 'clip'}`)
  mkdirSync(work, { recursive: true })
  const manifestPath = join(work, 'manifest.json')
  const sheetBase = join(work, 'sheet.png')

  // 1) 链接先落成本地文件——顺手拿到路径，后面导音轨不用下第二遍。
  // ⚠️ 2026-11-02 06:3x 实测：裸 BV 号不是 URL，原样丢给 CLI 会被当成本地文件去 ffprobe（exit 1）。
  // eye_watch 的入参允许「BV 号」，所以这里先补成链接再走 resolveInput。
  const refStr = String(ref).trim()
  const inputUrl = /^https?:\/\//i.test(refStr)
    ? refStr
    : (/^BV[0-9A-Za-z]{8,}$/i.test(refStr) ? `https://www.bilibili.com/video/${refStr}` : '')
  let localPath = refStr
  let source = null
  let title = ''
  if (inputUrl) {
    let resolveInput
    try {
      ({ resolveInput } = await import(pathToFileURL(join(vendor, 'src', 'storyboard', 'fetch.js')).href))
    } catch (e) {
      throw new Error(`加载 storyboard fetch 失败：${e?.message || e}`)
    }
    const r = await resolveInput(inputUrl, {
      // ⚠️ 别把这一档降到 480：实测同一条片 720p 出 1 张 800×497（254 tok / 16 格），
      // 480p 反而被 plan 拆成 4 张 4 格（1100 tok）——包得更碎、更贵。720 是实测的甜点。
      scanHeight: Number(cfg.scanHeight) || 720,
      zoomHeight: 1080,
      env,
      ffmpegPath: process.env.DSH_FFMPEG_PATH || '/opt/homebrew/bin/ffmpeg',
    })
    localPath = r.path
    source = r.source || null
    title = String(source?.title || '')
  }

  // 2) 出格子图 + manifest（--transcript off：台词走我们自己的 ASR，不让它卡在没 key 上）
  const args = [
    bin, localPath,
    '--frames', String(Math.max(0, Math.min(48, Number(frames) || 0)) || 16),
    '--strategy', 'auto',
    '--transcript', 'off',
    '--manifest', manifestPath,
    '--out', sheetBase,
  ]
  const r = await run(process.execPath, args, { timeoutMs: 900_000, env, cwd: vendor })
  if (!existsSync(manifestPath)) {
    throw new Error(`storyboard 没出 manifest（exit ${r.code}）：${(r.stderr || r.stdout || '').slice(-600)}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

  // 3) token 估算：和宿主 14px patch 公式一致（vendor 自己的 imageTokens）
  let imageTokens = () => 0
  try {
    ({ imageTokens } = await import(pathToFileURL(join(vendor, 'src', 'storyboard', 'tiers.js')).href))
  } catch { /* 估不出就报 null，不编数字 */ }
  const rawSheets = manifest.sheets || []
  const sheetPath = (s, i) => rawSheets.length === 1
    ? sheetBase
    : sheetBase.replace(/\.png$/i, `-${s.sheet ?? i + 1}.png`)
  const sheets = rawSheets.map((s, i) => ({
    path: sheetPath(s, i),
    width: s.width,
    height: s.height,
    cells: Array.isArray(s.cells) ? s.cells.length : 0,
  }))
  const tokens = sheets.reduce((n, s) => n + (imageTokens(s.width, s.height) || 0), 0) || null

  // 4) 音轨（给 ASR 用）——只在确实有声时导
  let audioForAsr = null
  const audio = manifest.audio || null
  const dur = Number(manifest.window?.to) - Number(manifest.window?.from)
  const hasAudio = Boolean(audio && (Number.isFinite(Number(audio.mean)) || Number.isFinite(Number(audio.peak))
    || (Array.isArray(audio.silences) && audio.silences.length)))
  if (hasAudio) {
    const mp3 = join(work, 'audio-for-asr.mp3')
    const ar = await run('/opt/homebrew/bin/ffmpeg', ['-hide_banner', '-nostats', '-y', '-i', localPath,
      '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', mp3], { timeoutMs: 300_000, env, cwd: work })
    if (ar.code === 0 && existsSync(mp3)) audioForAsr = mp3
  }

  const speech = hasAudio ? speechFromAudio(audio, dur)
    : { likely_speech: false, verdict: '这条片子没有音轨', advice: '不用转写', speech_ratio: 0 }

  /* 一格盖多久：切点少的静态录屏/讲座会出很小的格数（实测 9.5 分钟只 4 格）。
   * 不把它当失败——画面确实没变；但要说清楚，别让人以为 4 格就是把片子看完了。 */
  const totalCells = sheets.reduce((n, s) => n + s.cells, 0)
  const secondsPerCell = totalCells ? Number((dur / totalCells).toFixed(1)) : null
  const sparse = Boolean(totalCells && dur > 120 && dur / totalCells > 90)
  /* 2026-11-06：说过「看过」就要带边界。这行是给未来的我直接抄的——
   * 16 格盖 187 秒，跟「看完了整片」是两句话，别再把采样说成全片。 */
  const coverage = totalCells
    ? `看了 ${totalCells} 格 / 覆盖 ${Math.round(dur)} 秒（一格约 ${secondsPerCell} 秒）${sparse ? '；画面很静，图只看到版面，内容靠转写' : ''}`
    : '没抽到帧'

  return {
    ok: true,
    engine: 'storyboard',
    coverage,
    ref: String(ref),
    video: {
      title: title || '',
      duration: Number((Number(source?.duration) || dur).toFixed(1)),
      width: null,
      height: null,
      source: localPath,
      cached: Boolean(source?.cached),
      stream: source ? { bytes: source.bytes, scanActual: source.scanActual, maxAvailable: source.maxAvailable } : null,
    },
    sampling: {
      // 旧形状里 frames = 「看了几眼」（抽出来的帧数），不是源片总帧数。
      // manifest.summary.frames 是源片扫描帧数（6638），拿来填这里会让人以为看了六千眼。
      frames: totalCells,
      sheets: sheets.length,
      cells: totalCells,
      strategy: manifest.plan?.strategy || 'auto',
      tokenEstimate: tokens,
      secondsPerCell,
      sparse,
    },
    sheets: sheets.map((s) => s.path),
    sheetInfo: sheets,
    cellsPreview: rawSheets.flatMap((s, si) => (s.cells || []).map((c) => ({
      sheet: si + 1,
      start: c.t_start ?? null,
      end: c.t_end ?? null,
      frame: c.t_frame ?? null,
    }))),
    speech,
    audio_for_asr: audioForAsr,
    manifest: manifestPath,
    next: '先用 read_image 看 sheets 里的图（每格左上角有时间戳，引用时照它写）；'
      + (sparse
        ? '画面很静（一格盖 ' + secondsPerCell + ' 秒），图只能看版面：内容要靠 eye_audio({action:"transcribe", input: audio_for_asr}) 或 eye_bili transcript。'
        : 'speech.likely_speech 为真再转写（eye_audio action=transcribe，本机不花钱）。')
      + '看不清的小字用 vendor 的 video_zoom 回原片取 1080P。',
  }
}
