/**
 * lib/decompose.mjs —— 把 Rea-Video 包成我们自己的「拆片」能力（P1）
 * ============================================================================
 * 为什么是包一层、不是抄进来（2026-11-24 01:2x 主人定的架构分界）：
 *   「简单的功能直接内化到我们的插件里面。如果是复杂功能的插件就做成依赖在我们插件里面。」
 * 所以：
 *   · 重的那半（切镜头、量证据、VLM 判类、声音分离）→ 依赖：`tools/rea-video` + `tools/rea-venv`；
 *   · 轻的那半（读产物、分层给上下文、叠我们自己的字幕/音频、落记忆）→ 内化在这里。
 *
 * 依赖不在时要能瘸着走：`reaStatus()` 返回值里写明缺什么，工具照常注册、返回可读的错误，
 * 不能让装我们插件的人先学会配 Python 环境。
 *
 * 产物契约（上游 breakdown.json，实测 2026-11-24）：
 *   { source, summary:{verdict,...}, shots:[{id,index,start,end,features,layers,...}],
 *     audio, stems, speech, speakers, packaging, moments, production_plan, ... }
 *   另给 `VIDEO.md`（给模型读的分层包）和 `report.html`（给人看）。
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { spawn } from 'node:child_process'

const REA_BIN = ['tools', 'rea-venv', 'bin', 'rea-video']
const REA_DIST = ['tools', 'rea-venv', 'bin', 'python']

/** 依赖装在哪里、能不能用 */
export function reaStatus(home) {
  const bin = join(home, ...REA_BIN)
  const py = join(home, ...REA_DIST)
  const repo = join(home, 'tools', 'rea-video')
  const out = {
    ok: existsSync(bin),
    bin,
    python: existsSync(py) ? py : null,
    repo: existsSync(repo) ? repo : null,
    models: join(process.env.HOME || '', '.cache', 'rea-video', 'models'),
    why: '',
  }
  if (!out.ok) out.why = `没装：缺 ${bin}（装法见 self/plan-rea-video.md P1-a；要 python3.12，3.13+ 没有 onnxruntime 轮子）`
  /* 源码目录不在只影响「翻它源码看」，拆片走的是装好的二进制 —— 别把警告写进 why，
   * 那会让 ok:true 的返回看起来像坏了（2026-11-24 09:1x 端到端跑的时候就被自己唬住了）。 */
  else if (!out.repo) out.warn = `源码目录 ${repo} 不在了（只影响查源码，拆片不受影响）`
  return out
}

/** 跑一次子命令，返回 {code,stdout,stderr}；超时杀进程 */
function run(bin, argv, { timeoutMs = 1_800_000, cwd = '' } = {}) {
  return new Promise((resolve) => {
    const p = spawn(bin, argv, { cwd: cwd || undefined, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { p.kill('SIGKILL') } catch { /* 已经死了 */ } }, Math.max(30_000, timeoutMs))
    p.stdout.on('data', (d) => { stdout += d })
    p.stderr.on('data', (d) => { stderr += d })
    p.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }) })
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + String(e?.message || e) }) })
  })
}

/**
 * 拆一条本地视频（**不跑它自己的声音模型**：2026-11-24 01:3x 主人「一些声音模型我们不是有的吗我记得」）。
 * 默认带 --no-stems / --no-asr，声音那半交给 `mergeEars()` 用我们自己的耳朵。
 */
/**
 * 拆一条本地视频。
 * @param {object} o
 * @param {string} o.home       世界之眼根目录（`~/.dsh/world-eye`）
 * @param {string} o.video      本地视频绝对路径
 * @param {string} [o.out]      产物目录（默认 home/watch/<basename>）
 * @param {boolean} [o.vlm]     开不开 VLM（默认 false：先看确定性判断，和「只靠工具」那一档对齐）
 * @param {string} [o.lang]     zh/en
 * @param {number} [o.workers]
 * @param {number} [o.timeoutMs]
 */
export async function runDecompose({ home, video, out, vlm = false, lang = 'zh', workers = 0, timeoutMs = 1_800_000, ownEars = false } = {}) {
  const st = reaStatus(home)
  if (!st.ok) throw new Error(`拆片依赖不可用：${st.why}`)
  if (!video || !existsSync(video)) throw new Error(`找不到视频文件：${video}`)
  const outDir = out || join(home, 'watch', String(video).split('/').pop().replace(/\.[^.]+$/, ''))
  const argv = ['decompose', video, '-o', outDir, '--lang', lang]
  argv.push(vlm ? '--vlm' : '--no-vlm')
  /* ownEars=false（默认）= 不听它那半：分离/ASR 用我们自己的，模型也不用再下一套。 */
  if (!ownEars) argv.push('--no-stems', '--no-asr')
  if (Number(workers) > 0) argv.push('--workers', String(Number(workers)))
  const r = await run(st.bin, argv, { timeoutMs })
  const data = readDecompose(outDir)
  if (r.code !== 0) {
    return { ok: false, code: r.code, out: outDir, stderr: lastLines(r.stderr, 400), data }
  }
  return { ok: true, code: 0, out: outDir, data, stderr: '' }
}

/** 读产物：按层给，别整份塞回上下文 */
/**
 * 过渡微镜合并（2026-11-24 13:2x 拿我们自己 75 秒的 ER 片验收时发现的）：
 * 上游在换屏处会把 0.3–0.9 秒的过渡帧切成独立镜头，置信度 33–60%、常带 blur/dissolve。
 * 那条 21 镜里 11 个是这种，全被判成低置信的「3D」——按镜头数算只对一半，
 * 按时长算却是 94%。这不是分类错，是边界拆碎了。把短而虚的镜并回相邻主镜；
 * 只动我们自己的读法，breakdown.json 一个字不改（上游还能继续用）。
 *
 * 判据：时长短（< minDur）且（置信低 或 上游本来标成 blur/dissolve/fade）。
 * 真实快切只要置信够高就不动。
 */
export function coalesceShots(shots, { minDur = 1.0, maxConf = 0.65 } = {}) {
  const out = []
  let merged = 0
  const soft = (s) => {
    const d = Number(s.end) - Number(s.start)
    const conf = s.confidence == null ? null : Number(s.confidence)
    const trans = String(s.transitionIn || '')
    return d > 0 && d < minDur &&
      (conf == null || conf < maxConf || ['blur', 'dissolve', 'fade'].includes(trans))
  }
  for (const s of shots) {
    const last = out[out.length - 1]
    if (soft(s)) {
      if (last) {
        last.end = Number(s.end)
        last.duration = Number((last.end - last.start).toFixed(3))
        last.absorbed = (last.absorbed || 0) + 1
        merged++
      } else out.push({ ...s })
      continue
    }
    /* 开头就是一段过渡帧：并进第一条真镜头，别拿过渡帧的标签代表整段 */
    if (last && Number(last.end) - Number(last.start) < minDur) {
      s.start = last.start
      s.absorbed = (last.absorbed || 0) + 1
      out[out.length - 1] = s
      merged++
      continue
    }
    out.push({ ...s })
  }
  return { shots: out, merged }
}

export function readDecompose(outDir) {
  if (!outDir || !existsSync(outDir)) return null
  const bd = join(outDir, 'breakdown.json')
  if (!existsSync(bd)) return null
  let b
  try { b = JSON.parse(readFileSync(bd, 'utf8')) } catch { return null }
  const shots = Array.isArray(b.shots) ? b.shots : []
  const mapped = shots.map((s) => ({
    id: s.id,
    index: s.index,
    start: s.start,
    end: s.end,
    duration: s.duration,
    /* 上游真实字段：s.base = {label, label_zh, confidence, probs, evidence, decided_by}（2026-11-24 实测） */
    kind: s?.base?.label_zh || s?.base?.label || '',
    label: s?.base?.label || '',
    confidence: s?.base?.confidence ?? null,
    decidedBy: s?.base?.decided_by || '',
    evidence: s?.base?.evidence || [],
    transitionIn: s?.transition_in || '',
  }))
  const co = coalesceShots(mapped)
  return {
    dir: outDir,
    verdict: b?.summary?.verdict || '',
    summary: b?.summary || {},
    count: co.shots.length,
    rawCount: mapped.length,
    mergedTransitions: co.merged,
    shots: co.shots,
    layers: {
      card: join(outDir, 'VIDEO.md'),
      report: join(outDir, 'report.html'),
      markdown: join(outDir, 'report.md'),
      storyboard: join(outDir, 'storyboard.jpg'),
      speech: Array.isArray(b.speech) ? b.speech.length : 0,
      speakers: Array.isArray(b.speakers) ? b.speakers.length : 0,
      stems: existsSync(join(outDir, 'stems')) ? readdirSync(join(outDir, 'stems')).filter((f) => f.endsWith('.wav')) : [],
    },
    _raw: b,
  }
}

/**
 * 融合层：把我们的耳朵接进同一份产物（2026-11-24 01:3x 主人「不要堆砌，要融合优化」）。
 * 不在外面「再跑一遍 eye_audio」，而是在同一个拆解任务里把转写/分轨并进 breakdown：
 *   · 每句话按时间落到对应的镜头上（shot.lines）；
 *   · 音轨路径与 BPM 并进 merged.audio；
 *   · 结果另存 breakdown.merged.json，原文件一个字不动（上游还能继续用）。
 * audio 传 `createAudio(...)` 造出来的那只耳朵；没传就跳过并说明。
 */
export async function mergeEars({ video, outDir, data, audio, lang = 'zh' } = {}) {
  const merged = { ok: true, transcript: null, stems: [], bpm: null, warnings: [] }
  if (!audio) { merged.ok = false; merged.warnings.push('没给耳朵（audio），只保留它自己的拆解'); return merged }
  try {
    if (audio.transcribe) {
      const t = await audio.transcribe({ input: video, lang })
      if (t?.ok) {
        merged.transcript = { engine: t.engine || t.backend || '', language: t.language || lang, segments: t.segments || [] }
      } else merged.warnings.push(`转写没成：${t?.error || '未知原因'}`)
    }
  } catch (e) { merged.warnings.push(`转写抛错：${e?.message || e}`) }
  try {
    if (audio.separate) {
      const s = await audio.separate({ input: video })
      /* 键名对齐我们耳朵的真实返回：vocals / instrumental（以前写的 accompaniment 永远是空，
       * 端到端跑出来 stems 只剩人声一条才发现）。other 留给别的后端。 */
      if (s?.ok) merged.stems = [s.vocals, s.instrumental, s.other].filter(Boolean)
      else merged.warnings.push(`分轨没成：${s?.error || '未知原因'}`)
    }
  } catch (e) { merged.warnings.push(`分轨抛错：${e?.message || e}`) }
  try {
    if (audio.analyze) {
      /* bpm 以前永远 null：analyze() 不加 json 只回一段人话 text，里面没有 bpm 字段。
       * 现在要 JSON，再从 JSON 里挑（tempo 是它的字段名），挑不到就当没有。 */
      const a = await audio.analyze({ input: video, json: true })
      if (a?.ok) {
        const pick = (o) => (o ? (o.tempo ?? o.bpm ?? o.data?.tempo ?? o.data?.bpm) : null)
        let bpm = pick(a)
        if (bpm == null && typeof a.text === 'string' && a.text.trim().startsWith('{')) {
          try { bpm = pick(JSON.parse(a.text)) } catch { /* 不是 JSON 就算了 */ }
        }
        const n = Number(bpm)
        merged.bpm = Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : null
      }
    }
  } catch (e) { merged.warnings.push(`分析抛错：${e?.message || e}`) }

  // 把台词按时间落到镜头上——这才是「融合」：一条镜头记录里同时有画面证据和他说了什么
  if (merged.transcript?.segments?.length && data?.shots?.length && data._raw) {
    const raw = data._raw
    for (const shot of raw.shots || []) {
      const lines = merged.transcript.segments.filter((c) => Number(c.end) > Number(shot.start) && Number(c.start) < Number(shot.end))
      if (lines.length) shot.lines = lines.map((c) => ({ t: Number(c.start), text: String(c.text || '').trim() })).filter((x) => x.text)
    }
    try {
      writeFileSync(join(outDir, 'breakdown.merged.json'), JSON.stringify(raw, null, 1))
      merged.written = join(outDir, 'breakdown.merged.json')
    } catch (e) { merged.warnings.push(`写合并产物失败：${e?.message || e}`) }
  }
  return merged
}

/** 卡片那一层：几百 token，读完能判断要不要往下挖 */
export function decomposeCard(d, { maxShots = 20 } = {}) {
  if (!d) return null
  const dist = {}
  for (const s of d.shots) dist[s.kind || '?'] = (dist[s.kind || '?'] || 0) + 1
  return {
    ok: true,
    dir: d.dir,
    verdict: d.verdict,
    shots: d.count,
    kinds: dist,
    timeline: d.shots.slice(0, maxShots).map((s) => `${fmt(s.start)}-${fmt(s.end)} ${s.kind || '?'}${s.confidence != null ? `(${Math.round(Number(s.confidence) * (Number(s.confidence) <= 1 ? 100 : 1))}%)` : ''}`),
    files: { card: d.layers.card, report: d.layers.report, storyboard: d.layers.storyboard },
    hint: d.count > maxShots ? `只列了前 ${maxShots} 镜；要全量看 ${d.layers.card}` : '',
  }
}

const fmt = (t) => {
  const n = Number(t) || 0
  const m = Math.floor(n / 60)
  const s = n - m * 60
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`
}

const lastLines = (s, n = 400) => String(s || '').trim().split('\n').slice(-6).join('\n').slice(-n)

/** 视频路径归一：相对路径按 home 补 */
export function absVideo(p, home) {
  const v = String(p || '').trim()
  if (!v) return ''
  if (isAbsolute(v) || v.startsWith('~')) return v.replace(/^~/, process.env.HOME || '')
  return join(home, v)
}

/**
 * 一次调用 = 一份产物（给 eye_watch mode=decompose 用）。
 * 拆（它）+ 听（我们）+ 落到同一份 breakdown，返回卡片那一层。
 */
export async function decomposeOnce({ home, video, audio, vlm = false, lang = 'zh', workers = 0, timeoutMs, out } = {}) {
  const r = await runDecompose({ home, video, out, vlm, lang, workers, timeoutMs })
  if (!r.ok) return { ok: false, code: r.code, out: r.out, error: r.stderr || '拆解失败' }
  const merged = await mergeEars({ video, outDir: r.out, data: r.data, audio, lang })
  const card = decomposeCard(r.data)
  return { ok: true, out: r.out, card, merged, dir: r.out }
}
