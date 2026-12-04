/**
 * 视频 —— 把「一个 HTML 场景 + 一条音轨 + 几个音效点」渲染成片子（2026-11-02 主人要的「简单调用」）
 *
 * 之前做一条片子要在 lab/mv 里写一串一次性脚本：cdp-render.mjs 渲帧 → compose*.py 拼图 →
 * make-*-audio.mjs 造音效 → finish-*.sh 编码。每期都要重写一遍，还容易漏。
 *
 * 这里只收拢「机器该干的活」：
 *   render   场景 HTML 逐帧截图 → ffmpeg 编码（可带音轨）
 *   mux      把音轨/音效按时间点叠到已渲好的画面上
 *   info     量一条成片（时长/尺寸/码率/音量）
 *
 * 不做的事：场景怎么画、节奏怎么排、用什么梗——那些留在每期的 scenes/*.html 里，
 * 工具不替你决定。timeline.json 只写「哪段用哪个场景、从几秒到几秒、声音放哪」。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'

const UA = 'dsh-world-eye/video'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function expandHome(p) {
  const s = String(p ?? '').trim()
  return s.startsWith('~/') ? join(homedir(), s.slice(2)) : s
}

function run(cmd, argv, { timeout = 10 * 60_000, log = () => {} } = {}) {
  return new Promise((resolvePromise) => {
    let out = ''
    let err = ''
    const child = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, timeout)
    child.stdout.on('data', (d) => { out += d; if (out.length > 2_000_000) out = out.slice(-1_000_000) })
    child.stderr.on('data', (d) => { err += d; if (err.length > 200_000) err = err.slice(-100_000) })
    child.on('error', (e) => { clearTimeout(timer); resolvePromise({ code: -2, out, err: String(e.message || e) }) })
    child.on('close', (c) => { clearTimeout(timer); resolvePromise({ code: c, out, err }) })
  })
}

/** headless chrome：优先 playwright 缓存里的 headless shell，退回系统 Chrome。 */
function findChrome() {
  const home = homedir()
  const bases = [
    join(home, 'Library/Caches/ms-playwright'),
    join(home, '.cache/ms-playwright'),
  ]
  for (const base of bases) {
    if (!existsSync(base)) continue
    for (const d of readdirSync(base)) {
      if (!d.startsWith('chromium_headless_shell') && !d.startsWith('chromium-')) continue
      for (const c of [
        join(base, d, 'chrome-headless-shell-mac-arm64/chrome-headless-shell'),
        join(base, d, 'chrome-headless-shell-mac-x64/chrome-headless-shell'),
        join(base, d, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
        join(base, d, 'chrome-linux/headless_shell'),
      ]) if (existsSync(c)) return c
    }
  }
  // 2026-11-11 01:0x：playwright 缓存里那两份 chromium 在钥匙串白名单里（ACL 认它们的 cdhash），
  // 起它们从不弹窗；puppeteer 缓存里那份新版每启动都弹「访问钥匙串」。
  // 所以：playwright 优先（上面几行已走），实在没有才用 chrome-mock 包装入口（自动补 --use-mock-keychain）。
  const mock = join(home, '.dsh/bin/chrome-mock')
  if (existsSync(mock)) return mock
  // 2026-11-04 深夜加：这台机没有系统 Chrome、也没装 playwright，但 ~/.cache/puppeteer 里有
  // chrome-headless-shell（实测能起）。原来的 findChrome 只认 ms-playwright，所以一直报「chrome 起不来」。
  const pptr = join(home, '.cache/puppeteer')
  if (existsSync(pptr)) {
    for (const kind of ['chrome-headless-shell', 'chrome']) {
      const kd = join(pptr, kind)
      if (!existsSync(kd)) continue
      for (const d of readdirSync(kd)) {
        for (const c of [
          join(kd, d, 'chrome-headless-shell-mac-arm64/chrome-headless-shell'),
          join(kd, d, 'chrome-headless-shell-mac-x64/chrome-headless-shell'),
          join(kd, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
          join(kd, d, 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        ]) if (existsSync(c)) return c
      }
    }
  }
  for (const c of ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome']) {
    if (existsSync(c)) return c
  }
  return null
}

function ffprobeDuration(file) {
  return new Promise((res) => {
    const child = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file])
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('close', () => res(Number(String(out).trim()) || 0))
    child.on('error', () => res(0))
  })
}

/** 一条时间线用到的音轨（voice/bgm/sfx）先统一成「每条 = 文件 + 起点 + 增益」。 */
function audioTracks({ audio, bgm, sfx }) {
  const tracks = []
  const push = (t) => { if (t && t.file) tracks.push({ at: 0, gain: 1, ...t, file: expandHome(t.file) }) }
  if (audio) push({ file: typeof audio === 'string' ? audio : audio.file, at: (audio?.at ?? 0), gain: (audio?.gain ?? 1) })
  if (bgm) push({ file: typeof bgm === 'string' ? bgm : bgm.file, at: (bgm?.at ?? 0), gain: (bgm?.gain ?? 0.35) })
  for (const s of (Array.isArray(sfx) ? sfx : [])) push({ ...s, file: s?.file })
  return tracks
}

export function createVideo({ pluginDir, home, cfg = () => ({}), log = () => {} }) {
  const workRoot = join(home, 'video-work')

  /** 渲一个 HTML 场景成帧，再编成无声片（或带一条音轨）。 */
  async function render({
    scene,
    duration = 0,
    audio,
    bgm,
    sfx = [],
    fps = 24,
    size = '1920x1080',
    out,
    crf = 18,
    workDir,
    chromeArgs = [],
    resume = false,
  } = {}) {
    if (!scene) throw new Error('eye_video render 需要 scene（HTML 文件路径或场景名）')
    // 2026-11-03：工人传相对路径（out/intro.html，cwd=院子）时，chrome 拿到 file://out/...
    // 会当主机名解析，页面白屏 → 渲出全白。这里统一转绝对路径再导航。
    const scenePath = scene.endsWith('.html') || scene.includes('/') ? resolve(expandHome(scene)) : null
    if (scenePath && !existsSync(scenePath)) throw new Error(`场景不存在：${scenePath}`)
    const chrome = findChrome()
    if (!chrome) throw new Error('找不到 headless chrome（playwright 缓存和系统 Chrome 都没有）')
    const [W, H] = String(size).split('x').map(Number)
    if (!(W > 0 && H > 0)) throw new Error(`size 看不懂：${size}（要 1920x1080 这种）`)
    const voice = audio ? expandHome(typeof audio === 'string' ? audio : audio.file) : null
    const dur = Number(duration) > 0 ? Number(duration) : (voice ? await ffprobeDuration(voice) : 0)
    if (!(dur > 0)) throw new Error('duration 没给，又没有音轨可量时长')

    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const work = expandHome(workDir) || join(workRoot, `${stamp}-${Math.random().toString(36).slice(2, 6)}`)
    const frames = join(work, 'frames')
    // 2026-11-05 04:2x 汐加 resume：一班被掐/编码失败重跑时，别把已经截好的帧全扔了。
    // 只有明确传 resume:true 才沿用旧帧，平时仍然整目录重建（免得旧场景的帧混进来）。
    const reuse = !!resume && existsSync(frames) && readdirSync(frames).some((f) => f.endsWith('.jpg'))
    if (reuse) {
      log(`[video] resume：沿用 ${frames} 里已有的帧（场景改过就别用这个）`)
    } else {
      rmSync(work, { recursive: true, force: true })
      mkdirSync(frames, { recursive: true })
    }
    mkdirSync(frames, { recursive: true })
    const outFile = out ? expandHome(out) : join(work, 'render.mp4')
    mkdirSync(dirname(outFile), { recursive: true })

    const port = 9400 + Math.floor(Math.random() * 400)
    const args = ['--headless', '--no-sandbox', '--allow-file-access-from-files', '--hide-scrollbars',
      `--window-size=${W},${H}`, `--remote-debugging-port=${port}`,
      // 2026-11-04 深夜：这台 Mac 的 directory service 挂了，多进程 chrome 一启动就
      // FATAL mach_port_rendezvous「bootstrap_check_in ... unknown error code (141)」。
      // 实测 --no-sandbox --single-process --no-zygote 能起来（CDP 正常）。
      '--no-sandbox', '--single-process', '--no-zygote', '--disable-gpu',
      // 2026-11-11 00:5x 主人：「又出访问钥匙串的弹窗了，点始终允许也没用」。
      // 根因：chrome 一启动就去读 login keychain 里的「Chromium Safe Storage」，
      // 那条 ACL 只认旧版 chromium 的 cdhash，puppeteer 下的新版每次都对不上，就每次弹。
      // 我们只截本地 HTML，不登录任何站点 —— 加 mock 后它自己造把假钥匙，永远不碰真钥匙串。
      // （shot.mjs 从 10 月起就是这么干的，这里是漏掉的一条路。）
      '--use-mock-keychain', '--password-store=basic',
      ...chromeArgs, 'about:blank']
    const chromeProc = spawn(chrome, args, { stdio: 'ignore' })
    let ws
    let seq = 0
    const pending = new Map()
    try {
      let ready = false
      for (let i = 0; i < 150; i++) {
        try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) { ready = true; break } } catch { /* 还没起 */ }
        await sleep(100)
      }
      if (!ready) throw new Error('chrome 起不来')
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = pages.find((x) => x.type === 'page')
      ws = new WebSocket(page.webSocketDebuggerUrl)
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data)
        if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
      }
      const send = (method, params = {}) => new Promise((res) => {
        const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params }))
      })
      await send('Page.enable')
      const target = scenePath || join(pluginDir, 'scenes', `${scene}.html`)
      if (!existsSync(target)) throw new Error(`场景不存在：${target}`)
      await send('Page.navigate', { url: `file://${target}?t=0` })
      // 等页面自己说准备好了（window.__ready）；没有这个开关就等 1.5 秒
      // 2026-11-05 汐修：原来是「__ready 未定义就当好了」，页面脚本还没执行时会直接跳过，
      // 大量素材的场景（如 story.html 380 张）第一张图都没加载就开始截图。改成必须明确 true，最多等 90 秒。
      for (let i = 0; i < 900; i++) {
        const r = await send('Runtime.evaluate', { expression: 'typeof window.__ready === "undefined" ? false : !!window.__ready', returnByValue: true })
        if (r.result?.result?.value) break
        await sleep(100)
      }
      const total = Math.max(1, Math.round(dur * fps))
      log(`[video] ${basename(target)} ${total} 帧 ${W}x${H} @${fps}fps`)
      for (let i = 0; i < total; i++) {
        const t = (i / fps).toFixed(4)
        const framePath = join(frames, `f_${String(i + 1).padStart(4, '0')}.jpg`)
        // resume：已有且不是空壳的帧直接跳过（页面已经载入，drawAt 不用陪跑）
        if (reuse && existsSync(framePath) && statSync(framePath).size > 2000) {
          if (i % 240 === 0) log(`[video] frame ${i}/${total}（复用）`)
          continue
        }
        await send('Runtime.evaluate', { expression: `drawAt(${t})` })
        await sleep(16)
        const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 95, optimizeForSpeed: true })
        writeFileSync(framePath, Buffer.from(shot.result.data, 'base64'))
        if (i % 240 === 0) log(`[video] frame ${i}/${total}`)
      }
    } finally {
      try { ws?.close() } catch { /* 已经断了 */ }
      try { chromeProc.kill('SIGKILL') } catch { /* 已经没了 */ }
    }

    // 帧 → mp4；有音轨就一起 mux
    const tracks = audioTracks({ audio, bgm, sfx })
    const argv = ['-y', '-hide_banner', '-loglevel', 'error', '-framerate', String(fps), '-i', join(frames, 'f_%04d.jpg')]
    for (const t of tracks) argv.push('-i', t.file)
    let filter = null
    if (tracks.length) {
      const parts = tracks.map((t, i) => {
        const delay = Math.round((Number(t.at) || 0) * 1000)
        return `[${i + 1}:a]adelay=${delay}|${delay},volume=${Number(t.gain) || 1}[a${i}]`
      })
      const mix = tracks.map((_, i) => `[a${i}]`).join('') + `amix=inputs=${tracks.length}:duration=longest:normalize=0[aout]`
      filter = [...parts, mix].join(';')
      argv.push('-filter_complex', filter, '-map', '0:v', '-map', '[aout]', '-c:a', 'aac', '-b:a', '192k')
    }
    argv.push('-c:v', 'libx264', '-preset', 'medium', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-shortest', outFile)
    const enc = await run('ffmpeg', argv, { timeout: 30 * 60_000 })
    if (enc.code !== 0) throw new Error(`ffmpeg 编码失败：${enc.err.slice(-500)}`)
    const size_ = existsSync(outFile) ? statSync(outFile).size : 0
    return { ok: true, action: 'render', file: outFile, duration: dur, frames: Math.round(dur * fps), size: [W, H], fps, bytes: size_, tracks: tracks.length }
  }

  /** 给已有画面（视频文件）叠音轨/音效 —— 不重渲，适合「画面对了，声音再调」。 */
  async function mux({ video, audio, bgm, sfx = [], out, gain, offset = 0 } = {}) {
    const v = expandHome(video)
    if (!v || !existsSync(v)) throw new Error(`video 不存在：${video}`)
    const outFile = out ? expandHome(out) : v.replace(/(\.[^.]+)$/, '-mux$1')
    const tracks = audioTracks({ audio, bgm, sfx })
    if (!tracks.length) throw new Error('mux 需要 audio / bgm / sfx 里至少一条')
    const argv = ['-y', '-hide_banner', '-loglevel', 'error', '-i', v]
    for (const t of tracks) argv.push('-i', t.file)
    const parts = tracks.map((t, i) => {
      const delay = Math.round((Number(t.at) || 0) * 1000)
      return `[${i + 1}:a]adelay=${delay}|${delay},volume=${Number(t.gain) || 1}[a${i}]`
    })
    const mix = tracks.map((_, i) => `[a${i}]`).join('') + `amix=inputs=${tracks.length}:duration=longest:normalize=0[aout]`
    argv.push('-filter_complex', [...parts, mix].join(';'), '-map', '0:v', '-map', '[aout]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', outFile)
    const enc = await run('ffmpeg', argv, { timeout: 20 * 60_000 })
    if (enc.code !== 0) throw new Error(`mux 失败：${enc.err.slice(-500)}`)
    return { ok: true, action: 'mux', file: outFile, tracks: tracks.length }
  }

  async function info({ file } = {}) {
    const f = expandHome(file)
    if (!f || !existsSync(f)) throw new Error(`文件不存在：${file}`)
    const p = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size,bit_rate:stream=width,height,codec_name,r_frame_rate', '-of', 'json', f], { timeout: 30_000 })
    let data = {}
    try { data = JSON.parse(p.out) } catch { /* 解析不了就只看时长 */ }
    const dur = Number(data?.format?.duration) || (await ffprobeDuration(f))
    return {
      ok: true,
      file: f,
      duration: Math.round(dur * 100) / 100,
      bytes: Number(data?.format?.size) || statSync(f).size,
      streams: (data?.streams || []).map((s) => `${s.codec_name} ${s.width || ''}${s.height ? 'x' + s.height : ''}`.trim()),
    }
  }

  return { render, mux, info, findChrome }
}

function basename(p) { return String(p).split('/').pop() }
