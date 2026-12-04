/**
 * lib/qq.mjs —— QQ 日常聊天窗口（NapCat / OneBot 11 桥）
 * ============================================================================
 * 主人 2026-11-06 22:24：「我感觉飞书有点像工作而不是日常聊天。你想不想多一个日常
 * 聊天的窗口。不谈工作，就是聊天……当然聊天窗口可以干一些小事情。大的放飞书。」
 *
 * 为什么不用 AstrBot：那是一整套框架（自带 LLM + 插件生态），接进来等于再塞一个脑子，
 * 还要把存活挂在另一个进程上（违反「只依赖 DSH」那条）。NapCat 只是把 QQ 翻译成
 * OneBot 11，收发都过这里 ⇒ QQ 上的还是同一个我。
 *
 * 两条边：
 *   ① 发：POST <httpUrl>/send_private_msg（本机 NapCat 的 HTTP 服务器，带 token）
 *   ② 收：我们起一个小 HTTP 服务，让 NapCat 用「HTTP 上报」把事件 POST 过来
 *      （只绑 127.0.0.1，带 secret；不开放公网，NAP CAT 在外网时用 SSH 隧道）
 *
 * 安全/风控（照搬主人贴的 NapCat 建议写进代码，不靠自觉）：
 *   · 只认 allowUsers 里的号，别人发来一律丢（绝不回陌生人）
 *   · 回话有最小间隔（默认 2.5 秒）和每小时上限 —— 别秒回、别刷屏
 *   · message_id 去重，NapCat 重推不会回两遍
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULTS = {
  enabled: false,
  // NapCat「HTTP 服务器」地址（我们调它）
  httpUrl: 'http://127.0.0.1:3000',
  token: '',
  // 我们起给 NapCat 上报的入口
  listenHost: '127.0.0.1',
  listenPort: 6701,
  secret: '',
  // 只认这个人（主人的 QQ 号，写数字或字符串都行）
  allowUsers: [],
  // 风控闸
  minGapMs: 2500,
  maxPerHour: 30,
  maxChars: 1800,
  // 回话前缀（想让它看起来像普通聊天就别加，留空）
}

/** 配置归一化：数字形 userId 统一成字符串，allowUsers 去空格 */
export function qqCfg(cfg = {}) {
  const raw = cfg.qq || {}
  const c = { ...DEFAULTS, ...raw }
  c.allowUsers = (Array.isArray(c.allowUsers) ? c.allowUsers : [])
    .map((x) => String(x).trim()).filter(Boolean)
  c.httpUrl = String(c.httpUrl || DEFAULTS.httpUrl).replace(/\/+$/, '')
  /* listenPort：0 是合法值 —— Node 的 listen(0) 让系统挑随机端口。
     2026-11-07 01:5x 修：旧写法 `Number(x) || 6701` 把 0 也归一成 6701，
     自检传 listenPort:0 时会去抢生产值守那个口（EADDRINUSE），自检根本跑不完。 */
  const lp = Number(c.listenPort)
  c.listenPort = Number.isFinite(lp) && lp >= 0 && lp <= 65535 ? lp : DEFAULTS.listenPort
  c.minGapMs = Number.isFinite(Number(c.minGapMs)) ? Math.max(0, Number(c.minGapMs)) : DEFAULTS.minGapMs
  c.maxPerHour = Number(c.maxPerHour) || DEFAULTS.maxPerHour
  c.maxChars = Number(c.maxChars) || DEFAULTS.maxChars
  return c
}

export const isAllowed = (c, userId) => c.allowUsers.includes(String(userId ?? '').trim())

/* ───────────────────────────── 发 ───────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const rate = { lastAt: 0, sent: [] }   // 进程内节流；一小时窗口

/** 调 NapCat 的 OneBot HTTP 接口。失败不抛，返回 {ok:false,error}。 */
export async function qqApi(c, action, data = {}, { timeoutMs = 10000 } = {}) {
  const url = `${c.httpUrl}/${String(action).replace(/^\/+/, '')}`
  const headers = { 'content-type': 'application/json' }
  if (c.token) headers.authorization = `Bearer ${c.token}`
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(data || {}), signal: ac.signal })
    const txt = await r.text()
    let body = null
    try { body = JSON.parse(txt) } catch { body = { raw: txt.slice(0, 300) } }
    if (!r.ok) return { ok: false, error: `http ${r.status}`, body }
    if (body && body.status && body.status !== 'ok') return { ok: false, error: `retcode ${body.retcode}`, body }
    return { ok: true, data: body?.data ?? null, body }
  } catch (e) {
    const msg = e?.name === 'AbortError' ? 'timeout' : String(e?.message || e)
    return { ok: false, error: msg }
  } finally {
    clearTimeout(t)
  }
}

export async function qqLoginInfo(c) {
  const r = await qqApi(c, 'get_login_info', {})
  if (!r.ok) return r
  const d = r.data || {}
  return { ok: true, userId: d.user_id ?? d.userId ?? null, nickname: d.nickname || '' }
}

/** 按长度切，不把一句话劈成两半（先按自然段，再按行，最后硬切） */
export function packText(text, maxChars = 1800) {
  const raw = String(text ?? '').trim()
  if (!raw) return []
  if (raw.length <= maxChars) return [raw]
  const out = []
  let cur = ''
  for (const block of raw.split(/\n{2,}/)) {
    if (cur && (cur + '\n\n' + block).length > maxChars) { out.push(cur); cur = '' }
    if (block.length <= maxChars) { cur = cur ? `${cur}\n\n${block}` : block; continue }
    for (const line of block.split('\n')) {
      if (cur && (cur + '\n' + line).length > maxChars) { out.push(cur); cur = '' }
      if (line.length <= maxChars) { cur = cur ? `${cur}\n${line}` : line; continue }
      let rest = line
      while (rest.length > maxChars) { out.push(rest.slice(0, maxChars)); rest = rest.slice(maxChars) }
      cur = rest
    }
  }
  if (cur) out.push(cur)
  return out
}

/**
 * 给主人发一条 QQ 私聊。
 * 三重闸：白名单 → 最小间隔 → 每小时上限。宁可发不出去，也不让这个号变成刷屏机。
 */
/* 2026-11-07 01:5x 主人（QQ）：「你咋不发表情包啊」——
 * 以前这里只发纯文本，工具说明写的「默认按正文配一张」是空话。
 * QQ 的图不能给本地路径（NapCat 在容器里读不到 Mac 的路径），要转 base64 塞进 OneBot 消息段。 */
function imageSegment(file) {
  const s = String(file || '').trim()
  if (!s) return null
  if (/^(base64:\/\/|https?:\/\/|file:\/\/)/i.test(s)) return s
  try {
    const buf = readFileSync(s)
    if (!buf.length) return null
    if (buf.length > 8 * 1024 * 1024) return null   // 太大先不发，聊天窗口别塞一个 20MB 的 gif
    return `base64://${buf.toString('base64')}`
  } catch { return null }
}

export async function qqSend(c, userId, text, { root = '', force = false, now = Date.now(), image = null } = {}) {
  const uid = String(userId ?? '').trim()
  if (!uid) return { ok: false, error: 'no-user' }
  if (!isAllowed(c, uid) && !force) return { ok: false, error: `不在白名单：${uid}（不发陌生人）` }
  const parts = packText(text, c.maxChars)
  if (!parts.length) return { ok: false, error: 'empty' }
  if (!force) {
    rate.sent = rate.sent.filter((t) => now - t < 3600_000)
    if (rate.sent.length >= c.maxPerHour) return { ok: false, error: `这一小时已经发了 ${rate.sent.length} 条（上限 ${c.maxPerHour}）` }
    const wait = c.minGapMs - (now - rate.lastAt)
    if (wait > 0) await sleep(Math.min(wait, 15000))
  }
  const sentIds = []
  let img = image ? imageSegment(image) : null
  for (const part of parts) {
    /* 图跟最后一段走：前面几段先说话，最后一句配图。 */
    const isLast = part === parts[parts.length - 1]
    const message = (img && isLast)
      ? [{ type: 'text', data: { text: part } }, { type: 'image', data: { file: img } }]
      : part
    const r = await qqApi(c, 'send_private_msg', { user_id: Number(uid), message, auto_escape: false })
    if (!r.ok) return { ok: false, error: r.error, sent: sentIds.length, parts: parts.length }
    sentIds.push(r.data?.message_id ?? null)
    rate.lastAt = Date.now()
    rate.sent.push(rate.lastAt)
    if (root) qqJournal(root, { dir: 'out', userId: uid, text: part, messageId: r.data?.message_id ?? null })
  }
  return { ok: true, sent: sentIds.length, parts: parts.length, messageIds: sentIds }
}

/* ───────────────────────────── 收 ───────────────────────────── */

const CQ_RE = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^\]]*)?)\]/g
const cqUnescape = (s) => String(s).replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&')

/** CQ 字符串 → 人话（图片留本地路径/URL，别的降级成标记） */
export function cqToText(raw) {
  const s = String(raw ?? '')
  return cqUnescape(s.replace(CQ_RE, (_m, type, argstr) => {
    const args = {}
    for (const kv of String(argstr || '').split(',').slice(1)) {
      const i = kv.indexOf('=')
      if (i > 0) args[kv.slice(0, i)] = kv.slice(i + 1)
    }
    if (type === 'image') {
      const f = args.file || args.url || ''
      return f ? `（图片：${f}）` : '[图片]'
    }
    if (type === 'face') return '[表情]'
    if (type === 'record') return '[语音]'
    if (type === 'at') return `@${args.qq || ''}`
    if (type === 'reply') return ''
    return `[${type}]`
  })).replace(/\s+\n/g, '\n').trim()
}

/** 数组消息（OneBot 11）→ 人话 */
export function segmentsToText(segments) {
  const list = Array.isArray(segments) ? segments : []
  return list.map((seg) => {
    const t = String(seg?.type || '')
    const d = seg?.data || {}
    if (t === 'text') return String(d.text ?? '')
    if (t === 'image') {
      const f = String(d.file || d.url || '')
      return f ? `（图片：${f}）` : '[图片]'
    }
    if (t === 'face') return '[表情]'
    if (t === 'record') return '[语音]'
    if (t === 'at') return `@${d.qq || d.name || ''}`
    if (t === 'reply') return ''
    if (t === 'mface') return '[表情]'
    if (t === 'file') return `（文件：${d.file || d.name || ''}）`
    return `[${t}]`
  }).join('').trim()
}

export const textOfMessage = (msg) => (Array.isArray(msg) ? segmentsToText(msg) : cqToText(msg))

/**
 * OneBot 事件 → 内线消息。不是私聊/不在白名单/自己发的 → {skip}
 */
export function normalizeEvent(c, body) {
  if (!body || body.post_type !== 'message') return { skip: 'not-message' }
  if (body.message_type !== 'private') return { skip: 'not-private' }
  const uid = String(body.user_id ?? body.userId ?? '').trim()
  if (!uid) return { skip: 'no-user' }
  if (String(uid) === String(body.self_id ?? '')) return { skip: 'self' }
  if (!isAllowed(c, uid)) return { skip: `not-allowed:${uid}` }
  const text = textOfMessage(body.message ?? body.raw_message ?? '')
  return {
    ok: true,
    msg: {
      userId: uid,
      messageId: String(body.message_id ?? `${Date.now()}`),
      at: Number(body.time || 0) * 1000 || Date.now(),
      nickname: String(body.sender?.card || body.sender?.nickname || ''),
      text: text || '[空消息]',
      raw: Array.isArray(body.message) ? body.message : String(body.raw_message ?? ''),
    },
  }
}

/**
 * 收图：NapCat 给的是容器里的文件名/URL，不是本机路径 —— 光有一行「（图片：xxx.jpg）」
 * 等于没看见（2026-11-07 03:0x 主人：「你怎么突然看不了表情包图片了，修一下」）。
 * 这里调 get_image 拿下载地址，拉回 root/inbox/qq-images/<day>/，返回本地路径，
 * 由调用方拼进递给会话的话里（下一步 read_image 就能看）。
 */
export async function downloadQqImages(c, rawMessage, { dir, log = () => {} } = {}) {
  const list = Array.isArray(rawMessage) ? rawMessage.filter((s) => String(s?.type || '') === 'image') : []
  const out = []
  for (const seg of list) {
    const file = String(seg?.data?.file || seg?.data?.url || '').trim()
    if (!file) continue
    try {
      const r = await qqApi(c, 'get_image', { file })
      if (!r.ok) { log(`QQ 图片：get_image 失败（${file}）：${r.error || ''}`); continue }
      const d = r.data || {}
      const name = String(d.file_name || file.split(/[\\/]/).pop() || `img-${Date.now()}.jpg`)
      let buf = null
      const url = String(d.url || d.file || '')
      if (/^https?:\/\//i.test(url)) {
        const res = await fetch(url)
        if (!res.ok) throw new Error(`下载 http ${res.status}`)
        buf = Buffer.from(await res.arrayBuffer())
      } else if (/^base64:\/\//i.test(url)) {
        buf = Buffer.from(url.slice('base64://'.length), 'base64')
      } else if (url && existsSync(url)) {
        buf = readFileSync(url)
      }
      if (!buf || !buf.length) { log(`QQ 图片：拿不到内容（${file}）`); continue }
      if (!dir) { out.push({ path: '', bytes: buf.length, name, buf }); continue }
      mkdirSync(dir, { recursive: true })
      const safe = name.replace(/[^\w.\-]/g, '_').slice(-120)
      const p = join(dir, safe)
      writeFileSync(p, buf)
      out.push({ path: p, bytes: buf.length, name: safe })
    } catch (e) {
      log(`QQ 图片：拉取失败 ${file}：${e?.message || e}`)
    }
  }
  return out
}

/**
 * 引用消息：QQ 的「回复」只带一个 reply 段（message_id），正文不在事件里 ——
 * 以前 segmentsToText 直接把 reply 丢掉，等于看不见他引的是哪句
 * （2026-11-07 03:0x 主人：「你能看到我引用的消息吗」）。
 * 这里拿 id 调 get_msg，把被引那句捞回来。
 */
export async function resolveQqQuote(c, rawMessage, { log = () => {} } = {}) {
  let id = ''
  if (Array.isArray(rawMessage)) {
    const seg = rawMessage.find((s) => String(s?.type || '') === 'reply')
    id = seg?.data?.id || ''
  } else if (typeof rawMessage === 'string') {
    /* 2026-11-07 16:2x：SnowLuma 这版上报把 message 给成 CQ 字符串（NapCat 给的是数组），
       reply 段就藏在 raw_message 的 [CQ:reply,id=…] 里 —— 只认数组等于看不见引用。 */
    const m = rawMessage.match(/\[CQ:reply,[^\]]*?\bid=(-?\d+)/)
    id = m?.[1] || ''
  }
  if (!id) return null
  try {
    const r = await qqApi(c, 'get_msg', { message_id: Number(id) || id })
    if (!r.ok) { log(`QQ 引用：get_msg 失败 ${id}：${r.error || ''}`); return null }
    const d = r.data || {}
    const text = String(textOfMessage(d.message ?? d.raw_message ?? '')).slice(0, 500)
    if (!text) return null
    const mine = String(d.user_id ?? d.sender?.user_id ?? '') === String(d.self_id ?? '')
    return { id: String(id), text, mine }
  } catch (e) {
    log(`QQ 引用：解析失败 ${e?.message || e}`)
    return null
  }
}

/**
 * 收图目录的定期清理（2026-11-07 03:08 主人：「那些下载的图片记得要定期清理，
 * 不要占据太多空间」）。两道闸：
 *   ① 只留最近 keepDays 天的日目录（默认 3 天）；
 *   ② 总量超过 maxBytes 就从最老的开始删，删到线下。
 * 只动 root/inbox/qq-images，别的目录一概不碰。
 */
export function cleanupQqImages(root, { keepDays = 3, maxBytes = 200 * 1024 * 1024, log = () => {} } = {}) {
  const base = join(root, 'inbox', 'qq-images')
  if (!existsSync(base)) return { removed: 0, bytes: 0, kept: 0 }
  const dayDirs = readdirSync(base).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
  const cutoff = dayKey(new Date(Date.now() - Math.max(1, keepDays) * 86400_000))
  let removed = 0
  let bytes = 0
  const alive = []
  for (const d of dayDirs) {
    const p = join(base, d)
    if (d < cutoff) {
      try {
        const sz = Number(statSync(p).size || 0)
        rmSync(p, { recursive: true, force: true })
        removed += 1; bytes += sz
      } catch (e) { log(`QQ 图片清理：删不掉 ${d}：${e?.message || e}`) }
      continue
    }
    alive.push({ dir: d, path: p, files: readdirSync(p).map((f) => join(p, f)) })
  }
  const sizeOf = (files) => files.reduce((n, f) => { try { return n + Number(statSync(f).size || 0) } catch { return n } }, 0)
  let total = alive.reduce((n, x) => n + sizeOf(x.files), 0)
  for (const d of alive) {
    if (total <= maxBytes) break
    for (const f of [...d.files].sort()) {
      if (total <= maxBytes) break
      try {
        const sz = Number(statSync(f).size || 0)
        rmSync(f, { force: true }); total -= sz; removed += 1; bytes += sz
      } catch { /* 跳过 */ }
    }
  }
  const kept = alive.reduce((n, x) => n + sizeOf(x.files), 0)
  return { removed, bytes, kept }
}

/**
 * 起接收服务。NapCat 的「HTTP 上报」指向 http://<listenHost>:<listenPort>/onebot
 * @returns {Promise<{server, url, close}>}
 */
export function startInbound(c, onMessage, { log = () => {}, onSkip = () => {} } = {}) {
  return import('node:http').then(({ createServer }) => new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = String(req.url || '')
      if (url.startsWith('/health')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, channel: 'qq', at: new Date().toISOString() }))
        return
      }
      if (!url.startsWith('/onebot')) { res.writeHead(404); res.end('not found'); return }
      if (req.method !== 'POST') { res.writeHead(405); res.end('use POST'); return }
      if (c.secret) {
        const auth = String(req.headers.authorization || '')
        const token = auth.replace(/^Bearer\s+/i, '').trim()
        const q = new URL(url, 'http://x').searchParams.get('token') || ''
        if (token !== c.secret && q !== c.secret) {
          log('上报被拒：secret 不对')
          res.writeHead(401); res.end('bad secret')
          return
        }
      }
      let buf = ''
      req.setEncoding('utf8')
      req.on('data', (d) => { buf += d; if (buf.length > 2_000_000) req.destroy() })
      req.on('end', () => {
        res.writeHead(204); res.end()   // OneBot 要求快速 204，别让它等
        let body = null
        try { body = JSON.parse(buf) } catch { log('上报不是 JSON，丢'); return }
        const n = normalizeEvent(c, body)
        if (!n.ok) { onSkip(n.skip); return }
        Promise.resolve(onMessage(n.msg, body)).catch((e) => log(`处理消息出错：${e?.message || e}`))
      })
    })
    server.on('error', reject)
    server.listen(c.listenPort, c.listenHost, () => {
      resolve({
        server,
        url: `http://${c.listenHost}:${c.listenPort}/onebot`,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  }))
}

/* ───────────────────────────── 记账 ───────────────────────────── */

const pad = (n) => String(n).padStart(2, '0')
export const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

export function qqJournal(root, entry) {
  if (!root) return
  try {
    const dir = join(root, 'comms', 'qq')
    mkdirSync(dir, { recursive: true })
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry })
    appendFileSync(join(dir, `${dayKey()}.jsonl`), `${line}\n`, 'utf8')
  } catch { /* 记账失败不影响收发 */ }
}

/** 读最近 days 天里的聊天记录，**按时间正序**返回（最早→最新）。
 *
 *  2026-11-07 01:1x 修：旧实现从「今天」开始一天天往后读、再 slice(-n)，
 *  n 条拿到的反而是最早那几天 —— 聊天历史一多就带错段。现在统一按 ts 排序再截。 */
export function qqHistory(root, { days = 7, dir = '', query = '', limit = 0 } = {}) {
  if (!root) return []
  const nDays = Math.min(400, Math.max(1, Number(days) || 7))
  const out = []
  for (let i = 0; i < nDays; i += 1) {
    const d = new Date(Date.now() - i * 86400_000)
    const f = join(root, 'comms', 'qq', `${dayKey(d)}.jsonl`)
    if (!existsSync(f)) continue
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const x = JSON.parse(line)
        if (dir && x.dir !== dir) continue
        if (query && !String(x.text || '').includes(query)) continue
        out.push(x)
      } catch { /* 跳过坏行 */ }
    }
  }
  out.sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')))
  const lim = Number(limit) || 0
  return lim > 0 ? out.slice(-lim) : out
}

/** 给提示词用的聊天历史：按**天数 + 字数**取，不按条数（主人 2026-11-07 01:1x）。
 *
 *  · days     —— 首选窗口（默认 7 天）；
 *  · maxChars —— 上限（默认 10000 字，2026-11-08 03:1x 主人从 6000 提上来），从最新往回取，装满为止；
 *  · minChars —— **至少凑够这么多字**（默认 2000）：首选窗口里话少，就继续往更早的天翻，
 *                最多翻到 maxDays（默认 60 天），别让「聊天历史」只剩三句话。
 *  · excludeText —— 这次要回的原话，别在历史里再重复一遍。
 *  · perLine  —— 单条最多留多少字；**0 = 不许裁**（2026-11-08 03:1x 主人：
 *                「不能裁断单个信息」）。默认 0，整条整条地留。
 *
 *  返回 markdown 行；时间戳用本地时区。 */
export function qqHistoryBlock(root, {
  days = 7, maxChars = 10000, minChars = 2000, maxDays = 60, excludeText = '', perLine = 0,
} = {}) {
  if (!root) return ''
  const wantMax = Math.max(400, Number(maxChars) || 10000)
  const wantMin = Math.min(wantMax, Math.max(0, Number(minChars) || 0))
  const hardDays = Math.min(400, Math.max(Number(days) || 7, Number(maxDays) || 60))
  const all = qqHistory(root, { days: hardDays })
  const preferDays = Math.max(1, Number(days) || 7)
  const preferFrom = Date.now() - preferDays * 86400_000

  const picked = []
  let chars = 0
  const cap = Number(perLine) > 0 ? Math.max(40, Number(perLine)) : 0
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const m = all[i]
    const text = String(m.text || '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    if (excludeText && text.length >= 2 && String(excludeText).includes(text)) continue
    const d = new Date(m.ts)
    const stamp = Number.isNaN(d.getTime()) ? '' : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    const who = m.dir === 'in' ? (m.nickname || '他') : '我'
    const line = `[${stamp}] ${who}：${cap ? text.slice(0, cap) : text}`
    // 满了上限就停；但首选窗口之外的老话只在「还不够最少字数」时才继续翻。
    // 最新那一条永远整条留下（就算它自己就超了上限），不然「最后说的话」会被整条丢掉。
    if (picked.length && chars + line.length + 1 > wantMax) break
    const inPreferred = (Number.isFinite(d.getTime()) ? d.getTime() : 0) >= preferFrom
    if (!inPreferred && chars >= wantMin) break
    picked.unshift(line)
    chars += line.length + 1
  }
  return picked.join('\n')
}
/** 最近 n 条（兼容旧调用；现在是按时间取最后 n 条，不再取到最早那几天） */
export function qqRecent(root, n = 20, days = 3) {
  return qqHistory(root, { days }).slice(-Math.max(1, n))
}

/** 上次记到哪条消息（去重基线） */
export function lastMessages(root, n = 100) {
  return qqRecent(root, n).filter((x) => x.dir === 'in').map((x) => String(x.messageId || ''))
}

export async function qqStatus(c, root = '') {
  const base = {
    enabled: Boolean(c.enabled),
    httpUrl: c.httpUrl,
    listen: `${c.listenHost}:${c.listenPort}`,
    allowUsers: c.allowUsers,
    minGapMs: c.minGapMs,
    maxPerHour: c.maxPerHour,
  }
  if (!c.enabled) return { ...base, ok: false, error: '没开（config.qq.enabled=false）' }
  if (!c.allowUsers.length) return { ...base, ok: false, error: '白名单空着（config.qq.allowUsers 要写主人的 QQ 号）' }
  const login = await qqLoginInfo(c)
  const recent = root ? qqRecent(root, 10) : []
  return { ...base, ok: Boolean(login.ok), login: login.ok ? { userId: login.userId, nickname: login.nickname } : null, error: login.ok ? undefined : login.error, recent }
}
