/**
 * 草图 —— 把一张位图描成矢量（SVG），再栅格成 PNG 给下一步用。
 *
 * 2026-11-02：主人丢来 dsh-drawai（fourzkw），说「看看能不能帮你做视频和生成图片，
 * 比如用这个做草图再生成会不会更加精细」。读完源码，真正值得搬的是它的
 * traceImage 管线：像素级解码 → k-means 调色板 → 逐色取闭合轮廓 → 每条轮廓一条
 * nonzero path。它不烧模型，同一张图同样的参数跑两次结果一致。
 *
 * 这条管线在我们这儿的用法是「生成前的控制图」：
 *   视频一帧 / 人物图 → eye_trace → 干净的分色矢量 → PNG
 *   → ComfyUI 的 ControlNet / img2img 当骨架，比拿原图直接重绘更可控。
 *
 * 依赖：lib/raster.mjs（解码）+ lib/trace-image.mjs（矢量化），都移植自 dsh-drawai（MIT）。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { basename, extname, join } from 'node:path'
import { promisify } from 'node:util'
import { decodeRaster } from './raster.mjs'
import { TRACE_DEFAULTS, TRACE_PRESET_NAMES, traceRasterToSvg } from './trace-image.mjs'

const run = promisify(execFile)

const PRESETS = new Set(TRACE_PRESET_NAMES)

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 非 PNG 的图先转成 PNG 再解 —— 大多数照片是 JPEG，不该因为少一个 sharp 就用不了。 */
function looksPng(bytes) {
  return bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
}

async function decodeRasterWithFallback(bytes, input) {
  if (looksPng(bytes)) return decodeRaster(bytes)
  const tmp = join(os.tmpdir(), `eye-trace-${process.pid}-${Date.now()}.png`)
  try {
    // macOS 自带 sips；没有就 ffmpeg（两台机器都装了）
    try {
      await run('sips', ['-s', 'format', 'png', input, '--out', tmp], { timeout: 120_000 })
    } catch {
      await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', input, '-frames:v', '1', tmp], { timeout: 120_000 })
    }
    if (!existsSync(tmp)) throw new Error('转换没产出文件')
    return await decodeRaster(readFileSync(tmp))
  } catch (e) {
    throw new Error(`这张图的格式解不开（${extname(input) || '未知'}）：${e?.message || e}。`
      + '装 sharp 或先转成 PNG 再试。')
  } finally {
    try { if (existsSync(tmp)) rmSync(tmp) } catch { /* 临时文件删不掉不算错 */ }
  }
}

/** 把 SVG 栅格成 PNG。本机优先 qlmanage（macOS 自带，零安装）；装过 rsvg-convert 也会用。 */
async function rasterizeSvg(svgPath, outDir, longSide = 1600) {
  const side = Math.max(64, Math.min(4096, Math.round(Number(longSide) || 1600)))
  try {
    const { stdout } = await run('which', ['rsvg-convert'])
    if (String(stdout).trim()) {
      const png = join(outDir, basename(svgPath).replace(/\.svg$/i, '') + '.png')
      await run('rsvg-convert', ['-w', String(side), '-o', png, svgPath], { timeout: 60_000 })
      if (existsSync(png)) return { path: png, via: 'rsvg-convert' }
    }
  } catch { /* 没装，走 qlmanage */ }
  try {
    await run('qlmanage', ['-t', '-s', String(side), '-o', outDir, svgPath], { timeout: 60_000 })
    const png = join(outDir, basename(svgPath) + '.png')
    if (existsSync(png)) {
      const final = join(outDir, basename(svgPath).replace(/\.svg$/i, '') + '.png')
      if (final !== png) writeFileSync(final, readFileSync(png))
      return { path: final, via: 'qlmanage' }
    }
  } catch { /* 没有栅格器，SVG 照样能用 */ }
  return null
}

/**
 * 描一张图。
 * @param {object} o
 * @param {string} o.input      本地图片（PNG 零依赖；JPEG/WebP 需要装了 sharp）
 * @param {string} o.outDir     输出目录（不传就按时间戳建一个）
 * @param {string} o.name       文件名前缀
 * @param {string} o.preset     default / lineart / photo / simple
 * @param {number} o.colors     前景色数 2–24
 * @param {boolean} o.removeBg  是否抠背景（白底贴纸/图标 true；照片/场景 false）
 * @param {number} o.maxBytes   SVG 字符预算
 * @param {number} o.grid       工作图宽度上限
 * @param {number} o.scale      先降采样几倍
 * @param {number} o.epsilon    RDP 化简容差（px）
 * @param {number} o.minArea    碎块合并阈值（像素²）
 * @param {number} o.pngLongSide PNG 长边（0 = 不栅格）
 */
export async function traceImage(o = {}) {
  const input = String(o.input || '').trim()
  if (!input) throw new Error('eye_trace 需要 input（本地图片路径）')
  if (!existsSync(input)) throw new Error(`找不到这张图：${input}`)
  const bytes = readFileSync(input)
  if (!bytes.length) throw new Error(`空文件：${input}`)
  if (statSync(input).size > 40 * 1024 * 1024) throw new Error('图太大了（>40MB），先压一下')

  const preset = String(o.preset || 'default')
  if (!PRESETS.has(preset)) throw new Error(`不认识的 preset：${preset}（可用 ${[...PRESETS].join(' / ')}）`)

  const raster = await decodeRasterWithFallback(bytes, input)
  const maxBytes = Number(o.maxBytes) > 0 ? Math.min(4_000_000, Number(o.maxBytes)) : TRACE_DEFAULTS.maxBytes
  const opts = { preset, removeBg: o.removeBg === true, maxBytes }
  for (const k of ['colors', 'grid', 'gridH', 'scale', 'epsilon', 'minArea', 'precision', 'protectLuma', 'majorityContrast']) {
    if (o[k] !== undefined && Number.isFinite(Number(o[k]))) opts[k] = Number(o[k])
  }

  const t0 = Date.now()
  const out = traceRasterToSvg(raster, opts)
  const ms = Date.now() - t0
  const m = out.metrics || {}

  const dir = o.outDir
    ? String(o.outDir)
    : join(process.env.HOME || '', '.dsh', 'world-eye', 'render', 'sketch', `${stamp()}-${basename(input, extname(input)).replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 24)}`)
  mkdirSync(dir, { recursive: true })
  const stem = String(o.name || basename(input, extname(input))).replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40) || 'sketch'
  const svgPath = join(dir, `${stem}.svg`)
  writeFileSync(svgPath, out.svg, 'utf8')

  const png = Number(o.pngLongSide) === 0 ? null : await rasterizeSvg(svgPath, dir, o.pngLongSide || 1600)

  return {
    ok: true,
    input,
    source: { width: raster.width, height: raster.height },
    preset,
    removeBg: o.removeBg === true,
    svg_path: svgPath,
    png_path: png?.path || null,
    png_via: png?.via || null,
    stats: {
      ms,
      svgChars: m.svgChars,
      budget: m.budget,
      budgetExceeded: m.budgetExceeded,
      colors: Array.isArray(m.palette) ? m.palette.length : undefined,
      palette: Array.isArray(m.palette) ? m.palette : undefined,
      paths: m.paths,
      loops: m.loops,
      fragments: m.fragments,
      appliedEpsilon: m.appliedEpsilon,
      scaleApplied: m.scaleApplied,
      exactPixelCoverage: m.exactPixelCoverage,
      bgRemoved: m.bgRemoved,
    },
    tuneHint: m.tuneHint || '',
    howToUse: 'SVG 可以继续改（文字/形状都能编辑）；要喂生成模型就用 png_path。'
      + '当 ControlNet 草图时，lineart preset + removeBg:true 最稳；当配色参考时 default + removeBg:false。',
  }
}
