/**
 * 音效 —— 给视频找真实声音（2026-11-02 接入 vibe-motion/sound 的思路）
 *
 * 从「声学 研究一年，做了这个音效 skill」（浙大猫学长 BV172xF6wEcT）学到的三条：
 *   1. 合成器不是万能的：pop/UI 音可以合成，真实世界的声音（风、纸、水、脚步、开关）合成不出来。
 *   2. 我「听不到」下载下来的音效，所以只能靠人类留下的证据：下载量、评分人数、上传者写的录制说明。
 *   3. 热度不等于合适：一只爆款 thud 可能是 3 秒电影隆隆声，剪进 0.3 秒的卡片动效里就毁了。**先看时长**。
 *
 * 库：
 *   freesound  真录音主力（CC0/BY，带下载量、评分、描述）
 *   mixkit     专业音效包（免费商用，无人类反馈，靠类别/时长筛）
 *   kenney     本地 UI 音库（文件名就是语义：click_001.ogg；UI 音优先它）
 *
 * 工具只负责「找、量、下」；选哪条、放第几帧、推多响，是人的判断，不写死在这个文件里。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { homedir } from 'node:os'

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36'
const VEEE_PROXY = process.env.DSH_SFX_PROXY || 'http://127.0.0.1:15236'
const MAX_BODY = 6_000_000

function expandHome(p) {
  const s = String(p ?? '').trim()
  if (!s) return ''
  return s.startsWith('~/') ? join(homedir(), s.slice(2)) : s
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** fetch 直连；被墙/超时就退回 veee（主人 2026-11-02：veee 稳定）。 */
async function fetchText(url, { retries = 2, timeout = 45_000 } = {}) {
  let lastErr
  for (let i = 0; i < retries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(timeout) })
      if (r.ok) return await r.text()
      lastErr = new Error(`HTTP ${r.status}`)
    } catch (e) { lastErr = e }
    await sleep(600 * (i + 1))
  }
  // 直连不行就走 veee 的 HTTP 代理
  try {
    return await curlText(url, VEEE_PROXY)
  } catch (e) {
    throw new Error(`${url} 取不到：${lastErr?.message || lastErr}；veee 回退也失败：${e.message}`)
  }
}

function run(cmd, argv, { timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    const child = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, timeout)
    child.stdout.on('data', (d) => { if (out.length < MAX_BODY) out += d })
    child.stderr.on('data', (d) => { if (err.length < 200_000) err += d })
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -2, out, err: String(e.message || e) }) })
    child.on('close', (c) => { clearTimeout(timer); resolve({ code: c, out, err }) })
  })
}

async function curlText(url, proxy) {
  const r = await run('curl', ['-sSL', '--max-time', '45', '-x', proxy, '-A', UA, url], { timeout: 60_000 })
  if (r.code !== 0 || !r.out) throw new Error(`curl ${r.code} ${r.err.slice(-200)}`)
  return r.out.toString()
}

async function fetchBuf(url, { timeout = 120_000 } = {}) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(timeout) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return Buffer.from(await r.arrayBuffer())
  } catch (e) {
    const tmp = join(homedir(), '.dsh', 'world-eye', '.cache', `sfx-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(dirname(tmp), { recursive: true })
    const r = await run('curl', ['-sSL', '--max-time', '120', '-x', VEEE_PROXY, '-A', UA, '-o', tmp, url], { timeout: 130_000 })
    if (r.code !== 0 || !existsSync(tmp)) throw new Error(`下载失败：${e.message}；curl 回退 ${r.code}`)
    const buf = readFileSync(tmp)
    try { require('node:fs').rmSync(tmp) } catch { /* 留着也行 */ }
    return buf
  }
}

// ---------------------------------------------------------------- freesound

const FS_LICENSE = { cc0: '"Creative Commons 0"', by: '("Attribution" OR "Creative Commons 0")', any: null }
const FS_SORT = { relevance: 'Automatic by relevance', downloads: 'Downloads (most first)', rating: 'Rating (highest first)', short: 'Duration (shortest first)' }

function freesoundRows(html) {
  const rows = []
  for (const blk of html.split('class="bw-search__result"').slice(1)) {
    const attr = (k) => (new RegExp(`data-${k}="([^"]*)"`).exec(blk) || [])[1] || ''
    const sid = attr('sound-id')
    if (!sid) continue
    const lic = /title="License: ([^"]+)"/.exec(blk)
    const rt = /aria-label="Average rating of ([\d.]+)"/.exec(blk)
    const rn = /bw-rating__count[^>]*>\((\d+)\)/.exec(blk)
    const desc = /<div class="max-h-60px[^"]*"\s*>\s*([\s\S]*?)\s*<\/div>/.exec(blk)
    const aria = /aria-label="Sound (.*?) by ([^"]*)"/.exec(blk)
    const mp3 = attr('mp3')
    const title = attr('title') || (aria ? aria[1] : '')
    const user = attr('username') || (aria ? aria[2] : '')
    const downloads = Number(attr('num-downloads') || 0)
    const dur = Number(attr('duration') || 0)
    rows.push({
      key: `fs:${sid}`,
      library: 'freesound',
      soundId: sid,
      title: decodeEnt(title),
      author: decodeEnt(user),
      duration: Math.round(dur * 100) / 100,
      license: lic ? ({ 'Creative Commons 0': 'CC0', Attribution: 'BY', 'Attribution NonCommercial': 'BY-NC', 'Sampling+': 'Sampling+' }[lic[1]] || lic[1]) : '?',
      downloads,
      rating: rt ? Number(rt[1]) : null,
      ratingCount: rn ? Number(rn[1]) : 0,
      // 上传者自己的话（录音设备、来源、处理）是「最接近听」的证据
      description: desc ? decodeEnt(desc[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 160) : '',
      preview: mp3 ? mp3.replace('-lq.mp3', '-hq.mp3') : '',
    })
  }
  return rows
}

function decodeEnt(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'").replace(/&nbsp;/g, ' ')
}

// ------------------------------------------------------------------ mixkit

const MIXKIT_ALIAS = {
  whoosh: 'whoosh', swoosh: 'whoosh', transition: 'whoosh',
  click: 'click', pop: 'click', ui: 'click', button: 'click',
  impact: 'impact', hit: 'impact', punch: 'impact', thud: 'impact',
  paper: 'paper', page: 'paper', flip: 'paper',
  typing: 'keyboard', keyboard: 'keyboard', type: 'keyboard',
  water: 'water', rain: 'rain', wind: 'wind', fire: 'fire',
  alarm: 'alarm', bell: 'bell', notification: 'notification',
  coin: 'coin', cash: 'coin', money: 'coin',
  door: 'door', knock: 'door',
  scan: 'technology', computer: 'technology', robot: 'technology', sci: 'technology',
  heartbeat: 'heart', heart: 'heart', breath: 'breath',
  error: 'error', glitch: 'glitch', riser: 'riser', sub: 'sub',
  footstep: 'footsteps', steps: 'footsteps', run: 'footsteps',
  car: 'car', engine: 'engine', horn: 'horn',
  crowd: 'crowd', applause: 'applause', clap: 'clap',
  camera: 'camera', shutter: 'camera',
  writing: 'writing', pen: 'writing',
  game: 'game', win: 'win', lose: 'lose',
}

function mixkitRows(html, slug) {
  const rows = []
  const clean = (s) => decodeEnt(String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
  for (const blk of html.split('item-grid__item').slice(1)) {
    const id = (/data-audio-player-item-id-value="(\d+)"/.exec(blk) || [])[1]
    const prev = (/data-audio-player-preview-url-value="([^"]+)"/.exec(blk) || [])[1]
    if (!id || !prev) continue
    const titleM = /class="item-grid-card__title[^"]*"[^>]*>([\s\S]*?)<\//.exec(blk)
    const durM = /(\d+):(\d{2})/.exec(blk)
    const dur = durM ? Number(durM[1]) * 60 + Number(durM[2]) : 0
    rows.push({
      key: `mk:${id}`,
      library: 'mixkit',
      soundId: id,
      title: clean(titleM ? titleM[1] : `mixkit ${slug} ${id}`),
      author: 'Mixkit',
      duration: dur,
      license: 'Mixkit-Free',
      downloads: null,
      rating: null,
      ratingCount: 0,
      description: `Mixkit 免费音效（${slug}）；无下载量/评分，只能按时长和类别判断`,
      preview: prev,
    })
  }
  return rows
}

// ------------------------------------------------------------------- kenney

function kenneyRows(dir, query) {
  if (!dir || !existsSync(dir)) return []
  const words = String(query || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const files = []
  const walk = (d, depth = 0) => {
    if (depth > 3) return
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) walk(p, depth + 1)
      else if (/\.(ogg|wav|mp3|m4a|flac)$/i.test(ent.name)) files.push(p)
    }
  }
  walk(dir)
  return files
    .map((f) => {
      const name = basename(f, extname(f)).toLowerCase()
      const score = words.reduce((n, w) => (name.includes(w) ? n + 1 : n), 0)
      return { f, name, score }
    })
    .filter((x) => x.score > 0 || !words.length)
    .sort((a, b) => b.score - a.score)
    .map((x) => ({
      key: `kn:${x.f}`,
      library: 'kenney',
      soundId: x.name,
      title: x.name,
      author: 'Kenney',
      duration: null,
      license: 'CC0',
      downloads: null,
      rating: null,
      ratingCount: 0,
      description: '本地 Kenney UI 音库；文件名即语义，配 UI/开关/点击优先',
      preview: x.f,
      local: true,
    }))
}

// ------------------------------------------------------------------- create

export function createSfx({ pluginDir, home, cfg = () => ({}), log = () => {} }) {
  const root = join(home, 'sfx')
  const cacheDir = join(home, '.cache', 'sfx')
  const indexFile = join(cacheDir, 'index.json')
  const kenneyDir = () => expandHome(cfg()?.sfx?.kenneyDir) || join(root, 'kenney')

  const loadIndex = () => {
    try { return JSON.parse(readFileSync(indexFile, 'utf8')) } catch { return {} }
  }
  const saveIndex = (rows) => {
    mkdirSync(cacheDir, { recursive: true })
    const idx = loadIndex()
    for (const r of rows) idx[r.key] = r
    writeFileSync(indexFile, JSON.stringify(idx, null, 0))
  }

  async function searchFreesound({ query, license = 'any', sort = 'relevance', limit = 8, pages = 2, page = 1 }) {
    const params = new URLSearchParams({ q: query, s: FS_SORT[sort] || FS_SORT.relevance })
    if (FS_LICENSE[license]) params.set('f', 'license:' + FS_LICENSE[license])
    const urls = []
    for (let n = page; n < page + pages; n++) {
      const u = new URL('https://freesound.org/search/')
      u.search = params.toString()
      u.searchParams.set('page', String(n))
      urls.push(u.toString())
    }
    const htmls = await Promise.all(urls.map((u) => fetchText(u).catch(() => '')))
    const rows = htmls.flatMap((h) => freesoundRows(h))
    if (sort === 'relevance') rows.sort((a, b) => b.downloads - a.downloads)
    return rows.slice(0, limit)
  }

  async function searchMixkit({ query, limit = 8 }) {
    const words = String(query || '').toLowerCase().split(/[^a-z]+/).filter(Boolean)
    const slugs = [...new Set(words.map((w) => MIXKIT_ALIAS[w]).filter(Boolean))]
    if (!slugs.length) return []
    const rows = []
    for (const slug of slugs.slice(0, 2)) {
      try {
        const html = await fetchText(`https://mixkit.co/free-sound-effects/${slug}/`)
        rows.push(...mixkitRows(html, slug))
      } catch { /* 一个类别挂了不影响别的 */ }
    }
    return rows.slice(0, limit)
  }

  /** 空查询：只搜本地（看库里有什么）；给了查询：三库一起搜。 */
  async function search({ query = '', library = 'all', license = 'any', sort = 'relevance', limit = 10, maxDur, minDur } = {}) {
    const libs = library === 'all' ? ['freesound', 'mixkit', 'kenney'] : [library]
    const out = []
    if (libs.includes('kenney')) out.push(...kenneyRows(kenneyDir(), query))
    if (query) {
      const tasks = []
      if (libs.includes('freesound')) tasks.push(searchFreesound({ query, license, sort, limit: Math.ceil(limit / 2) }))
      if (libs.includes('mixkit')) tasks.push(searchMixkit({ query, limit: Math.ceil(limit / 2) }))
      for (const rows of await Promise.all(tasks.map((p) => p.catch(() => [])))) out.push(...rows)
    }
    saveIndex(out)
    const filtered = out.filter((r) => {
      if (Number.isFinite(maxDur) && r.duration !== null && r.duration > maxDur) return false
      if (Number.isFinite(minDur) && r.duration !== null && r.duration < minDur) return false
      return true
    })
    // 人类反馈优先（freesound 有下载量/评分），本地 UI 音按名字匹配排前
    filtered.sort((a, b) => {
      const score = (r) => (r.library === 'kenney' ? 0.5 : 0) + Math.log10(1 + (r.downloads || 0)) + (r.ratingCount ? Math.min(3, Math.log10(1 + r.ratingCount)) : 0)
      return score(b) - score(a)
    })
    return filtered.slice(0, limit)
  }

  async function get({ keys = [], outDir, limit = 12 } = {}) {
    const keysArr = (Array.isArray(keys) ? keys : String(keys || '').split(/[\s,]+/)).filter(Boolean).slice(0, limit)
    if (!keysArr.length) throw new Error('eye_sfx get 需要 keys（search 返回的 key）')
    const idx = loadIndex()
    const dir = outDir ? expandHome(outDir) : join(root, 'dl')
    mkdirSync(dir, { recursive: true })
    const results = []
    for (const key of keysArr) {
      const r = idx[key]
      if (!r) { results.push({ key, ok: false, error: '索引里没有，先 search' }); continue }
      try {
        const ext = r.library === 'mixkit' ? '.mp3' : '.mp3'
        const slug = String(r.title || r.soundId).replace(/[^\w\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
        const dst = join(dir, `${r.library}_${r.soundId}${slug ? '_' + slug : ''}${ext}`)
        if (!existsSync(dst) || statSync(dst).size < 1000) {
          const buf = await fetchBuf(r.preview)
          writeFileSync(dst, buf)
        }
        results.push({
          key, ok: true, file: dst, library: r.library, title: r.title, author: r.author,
          license: r.license, duration: r.duration,
          credit: r.license === 'CC0' || r.license === 'Mixkit-Free' ? null : `credit: ${r.author} (${r.license})`,
          url: r.library === 'freesound' ? `https://freesound.org/s/${r.soundId}/` : null,
        })
      } catch (e) {
        results.push({ key, ok: false, error: e.message })
      }
    }
    return results
  }

  /** 量一条：时长 + 起音/尾巴位置（热度不能代替试听，时长和能量能）。 */
  async function check({ file } = {}) {
    const p = expandHome(file)
    if (!p || !existsSync(p)) throw new Error(`文件不存在：${file}`)
    const dur = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p], { timeout: 30_000 })
    const silent = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', p, '-af', 'silencedetect=noise=-40dB:d=0.08', '-f', 'null', '-'], { timeout: 60_000 })
    const silences = [...String(silent.err).matchAll(/silence_(start|end): ([\d.]+)/g)].map((m) => `${m[1]} ${Number(m[2]).toFixed(2)}s`)
    return {
      ok: true,
      file: p,
      duration: Number(String(dur.out).trim()) || null,
      silences: silences.slice(0, 10),
      note: 'silences 里的 start 就是「没声音到这里是起音」；尾巴留白太长就剪，前戏太长就 trim。',
    }
  }

  function list() {
    const out = []
    if (!existsSync(root)) return out
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const d = join(root, ent.name)
      const files = readdirSync(d).filter((f) => /\.(mp3|wav|ogg|m4a|flac)$/i.test(f))
      out.push({ dir: d, name: ent.name, files: files.length, sample: files.slice(0, 8) })
    }
    return out
  }

  return { search, get, check, list, root }
}
