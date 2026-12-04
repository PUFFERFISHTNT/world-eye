/**
 * 汐 · 插话 socket（2026-11-02 02:1x，门房/醒来合并 P2）
 *
 * 从 index.js 里的 startDoorSteer 抽出来，让「在岸 / 出海」两种轮次共用同一条通道：
 *   · 在岸：socket 在门房会话区（老路径，值守已经认它）；
 *   · 出海：socket 在 ~/.dsh/world-eye/state/（醒来会话的 cwd 不在门房区）。
 *
 * 协议不变：一行一个 JSON `{text, quotes?, at?}`，回一行 `{ok, ...}`，连一次用一次。
 * 每个连接的 2.5 秒超时由调用方（index.js）控制，这里只负责收/答。
 */
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { connect, createServer } from 'node:net'

/** 这个 socket 上有人在听吗？半秒内连不上就当它是上次留下的死文件。 */
function socketAlive(p) {
  return new Promise((resolve) => {
    let c
    try { c = connect(p) } catch { return resolve(false) }
    const t = setTimeout(() => { try { c.destroy() } catch { /* ignore */ } resolve(false) }, 500)
    c.on('connect', () => { clearTimeout(t); try { c.destroy() } catch { /* ignore */ } resolve(true) })
    c.on('error', () => { clearTimeout(t); resolve(false) })
  })
}

/**
 * @param {object} opts
 * @param {string} opts.socketPath  unix socket 路径
 * @param {(text:string, req:object)=>Promise<object>} opts.onText  真把话送进会话的函数
 * @param {(msg:unknown)=>void} [opts.log]  收/送日志（不写盘也行）
 * @param {string} [opts.logFile]  追加一行存取记录（和老的 steer.log 同格式）
 * @returns {{ socketPath:string, close:()=>void }}
 */
export function startSteerSocket({ socketPath, onText, log = () => {}, logFile = '', allowStandbyControl = false }) {
  if (!socketPath || typeof onText !== 'function') throw new Error('startSteerSocket: 要 socketPath + onText')
  mkdirSync(dirname(socketPath), { recursive: true })
  const state = { closed: false, owned: false, retry: null }

  const handle = async (line) => {
    let req
    try { req = JSON.parse(line) } catch { return { ok: false, error: 'bad-json' } }
    const text = String(req?.text || '').trim()
    const hasControl = req && (Object.hasOwn(req, 'rotate') || Object.hasOwn(req, 'standdown'))
    const rotate = req?.rotate === true && !Object.hasOwn(req, 'standdown')
    const standdown = req?.standdown === true && !Object.hasOwn(req, 'rotate')
    if (hasControl && (!allowStandbyControl || req.tide || (!rotate && !standdown))) {
      return { ok: false, error: 'invalid-standby-control' }
    }
    if (!text && !req?.tide && !hasControl) return { ok: false, error: 'empty' }
    let out
    try {
      out = await onText(text, req)
    } catch (e) {
      out = { ok: false, error: String(e?.message || e) }
    }
    if (!out || typeof out !== 'object') out = { ok: false, error: 'no-result' }
    if (logFile) {
      try {
        const { appendFileSync } = await import('node:fs')
        appendFileSync(logFile, `${new Date().toISOString()} ${out.ok ? 'ok' : `fail ${out.error || ''}`} ${text.slice(0, 80).replace(/\n/g, ' ')}\n`)
      } catch { /* ignore */ }
    }
    log({ ok: out.ok, text })
    return out
  }

  const server = createServer((conn) => {
    let buf = ''
    let done = false
    let started = false
    conn.setEncoding('utf8')
    const reply = (obj) => {
      if (done) return
      done = true
      try { conn.end(JSON.stringify(obj)) } catch { /* ignore */ }
    }
    conn.on('error', () => { /* ignore */ })
    conn.on('data', (d) => {
      if (started) return
      buf += d
      if (buf.length > 64 * 1024) { reply({ ok: false, error: 'too-large' }); return }
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line.trim()) continue
        started = true
        handle(line).then(reply, (e) => reply({ ok: false, error: String(e?.message || e) }))
        return
      }
    })
  })
  server.on('error', (e) => log({ ok: false, error: String(e?.message || e), socketPath, event: 'server-error' }))
  // 不无脑抢路径：上一班要是还活着（交接重叠、两机同时），让它继续听，别把话截走。
  const listen = () => {
    if (state.closed) return
    server.listen(socketPath, () => {
      state.owned = true
      try { chmodSync(socketPath, 0o600) } catch { /* ignore */ }
      log({ ok: true, event: 'listen', socketPath })
    })
  }
  ;(async () => {
    if (state.closed) return
    if (existsSync(socketPath)) {
      if (await socketAlive(socketPath)) {
        log({ ok: true, event: 'already-listening', socketPath })
        /* ⭐ 2026-11-13 16:22 真栽过：这一班起手时上一班的 socket 还在听，于是它让位、不抢；
           上一班 16:17 被杀后 socket 文件留在原地、没人听 —— 这一班从此没有插话口，
           主人 16:22 / 16:25 两句话全撞 ECONNREFUSED、只能排队。现在让位之后每 5 秒回看一眼：
           那个 listener 没了就把死文件清掉、自己接管。 */
        const t = setInterval(async () => {
          if (state.closed || state.owned) return
          const alive = existsSync(socketPath) && await socketAlive(socketPath)
          if (alive) return
          clearInterval(t)
          state.retry = null
          if (state.closed) return
          try { rmSync(socketPath, { force: true }) } catch { /* ignore */ }
          listen()
        }, 5000)
        t.unref?.()
        state.retry = t
        return
      }
      try { rmSync(socketPath, { force: true }) } catch { /* ignore */ }
    }
    if (state.closed) return
    listen()
  })()

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    state.closed = true
    if (state.retry) { try { clearInterval(state.retry) } catch { /* ignore */ } state.retry = null }
    try { server.close() } catch { /* ignore */ }
    if (state.owned) { try { rmSync(socketPath, { force: true }) } catch { /* ignore */ } }
  }

  return { socketPath, close, server }
}

/** 给值守用：连一次、发一句、等回执。失败不抛异常，返回 {ok:false,error}。 */
export async function sendSteer(socketPath, text, quotes = [], { timeoutMs = 2500, tide = null } = {}) {
  const { connect } = await import('node:net')
  if (!socketPath) return { ok: false, error: 'no-socket' }
  const body = `${JSON.stringify(tide ? { tide } : { text: String(text), quotes: (quotes || []).map((q) => (typeof q === 'string' ? q : q?.line || '')), at: Date.now() })}\n`
  return await new Promise((resolve) => {
    let done = false
    let timer = null
    let c = null
    let connected = false
    const finish = (r) => {
      if (done) return
      done = true
      if (timer) { try { clearTimeout(timer) } catch { /* ignore */ } }
      try { c?.destroy() } catch { /* ignore */ }
      resolve(r)
    }
    try { c = connect(socketPath) } catch (e) { return finish({ ok: false, error: String(e?.message || e) }) }
    timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs)
    c.setEncoding('utf8')
    let buf = ''
    c.on('connect', () => { connected = true; try { c.write(body) } catch { /* ignore */ } })
    c.on('data', (d) => { buf += d })
    c.on('end', () => {
      let r = { ok: false, error: 'no-reply' }
      try { r = JSON.parse(buf) } catch { /* ignore */ }
      finish(r)
    })
    c.on('error', (e) => finish({ ok: false, error: tide && !connected ? 'tide_not_connected' : String(e?.message || e) }))
  })
}

export function legacyDoorSocket(doorDir) {
  return join(doorDir, 'steer.sock')
}
