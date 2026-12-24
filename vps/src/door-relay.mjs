/**
 * 门房对话中继（Door Relay）—— 手机 DSH GO「门房」面板 ↔ Mac 门房值守 的消息中转。
 * ============================================================================
 * 2026-12-25 主人第二问：「飞书这种对话的形式能不能做进 DSH GO 的插件里面」
 * 「消息走我们的服务器，就完全不通过飞书了」。
 *
 * 这是一个只有三个接口的小服务（不是聊天室，不存账号）：
 *
 *   GET  /v1/health                          活着没有（不需要令牌）
 *   POST /v1/messages   {from,text,id?}      发一条（owner = 主人 / door = 门房）
 *   GET  /v1/messages?since=<seq>&limit=…    拉 seq 之后的消息（可长轮询 wait=秒）
 *                    &from=owner|door
 *                    &tail=<n>               只要最后 n 条（面板首次打开用）
 *   GET  /v1/settings                        手机面板的开关（现在只有 relayOnly）
 *   POST /v1/settings   {relayOnly:true|false}  改一个开关（持久化到 <data>/settings.json）
 *
 * 口径：
 *   · 一个 append-only 的 JSONL 账本（<data>/messages.jsonl），seq 单调递增，从 1 起；
 *   · 鉴权只认 `Authorization: Bearer <token>`（或 ?token=），健康检查除外；
 *     令牌文件没有就拒起 —— 不静默放开（和 world-eye-server 同一条规矩）；
 *   · `id` 幂等：同一个 id 再来一次，回原来那条的 seq，不重复入账；
 *   · `since` 是游标：客户端拿它当「我读到哪了」；`lastSeq` 永远给账本里的最大 seq；
 *   · 长轮询最多 25 秒，有新消息立刻返回 —— 不用客户端每秒空转；
 *   · 文本上限 4000 字（按 Unicode 码点），整包 body 上限 32 KiB。
 *
 * 用法（见 door-relay-server.mjs）：
 *   createDoorRelay({ dataDir, token }) → { handler, store, close }
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { timingSafeEqual } from 'node:crypto'

export const DOOR_RELAY_PREFIX = '/v1'
export const DOOR_RELAY_MAX_TEXT = 4000
export const DOOR_RELAY_MAX_WAIT = 25
const BODY_LIMIT = 32 * 1024
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const MAX_ID = 80

const json = (res, code, value) => {
  const body = JSON.stringify(value, null, 2)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBody(req, limit = BODY_LIMIT) {
  return new Promise((ok, bad) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { bad(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return ok({})
      try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { bad(Object.assign(new Error('bad json'), { status: 400 })) }
    })
    req.on('error', bad)
  })
}

const codepointLength = (s) => [...s].length

/**
 * @param {{ dataDir: string, token: string, now?: () => number }} opts
 */
export function createDoorRelay({ dataDir, token, now = () => Date.now() } = {}) {
  if (typeof token !== 'string' || token.trim().length < 16) {
    throw new Error('door-relay: 令牌缺失或太短（至少 16 位）')
  }
  const TOKEN = token.trim()
  const dir = resolve(dataDir || '.')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'messages.jsonl')
  /* 2026-12-25 04:0x：手机「门房」面板的「只走中继」开关。开关状态放中继这边 ——
     手机面板写它、Mac 门房值守每次收消息前对一次（变了就写回 config.json 的 door.relayOnly）。 */
  const settingsFile = join(dir, 'settings.json')
  const settings = { relayOnly: false }
  try {
    const s = JSON.parse(readFileSync(settingsFile, 'utf8'))
    if (typeof s?.relayOnly === 'boolean') settings.relayOnly = s.relayOnly
  } catch { /* 没写过就用默认（false） */ }
  const saveSettings = () => writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')

  let seq = 0
  const messages = []
  const byId = new Map()
  const waiters = new Set()

  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const m = JSON.parse(t)
        if (!Number.isInteger(m?.seq) || m.seq <= 0) continue
        if (!['owner', 'door'].includes(m.from)) continue
        if (typeof m.text !== 'string') continue
        messages.push(m)
        if (m.id) byId.set(String(m.id), m)
        if (m.seq > seq) seq = m.seq
      } catch { /* 坏行跳过，不拖垮整个账本 */ }
    }
  }

  function tokenOk(given) {
    if (!given) return false
    const a = Buffer.from(String(given))
    const b = Buffer.from(TOKEN)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  function authorized(req, url) {
    const auth = String(req.headers.authorization || '')
    if (auth.startsWith('Bearer ')) return tokenOk(auth.slice(7).trim())
    const t = url.searchParams.get('token')
    return t ? tokenOk(t) : false
  }

  function addMessage(body) {
    const from = String(body?.from || '').trim()
    if (from !== 'owner' && from !== 'door') {
      return { status: 400, error: 'from 只能是 owner 或 door' }
    }
    const raw = typeof body?.text === 'string' ? body.text : ''
    const text = raw.trim()
    if (!text) return { status: 400, error: 'text 不能是空的' }
    if (codepointLength(raw) > DOOR_RELAY_MAX_TEXT) return { status: 400, error: `text 太长（>${DOOR_RELAY_MAX_TEXT} 字）` }
    const id = body?.id == null ? '' : String(body.id).trim().slice(0, MAX_ID)
    if (id && byId.has(id)) return { status: 200, message: byId.get(id), duplicate: true }
    const m = { seq: ++seq, id: id || `s${seq}`, from, text, at: now() }
    messages.push(m)
    if (m.id) byId.set(m.id, m)
    appendFileSync(file, `${JSON.stringify(m)}\n`, 'utf8')
    for (const w of [...waiters]) w.kick()
    return { status: 200, message: m }
  }

  function pick({ since, limit, from, tail }) {
    let list = messages
    if (from) list = list.filter((m) => m.from === from)
    if (tail > 0) return list.slice(-tail)
    if (since > 0) list = list.filter((m) => m.seq > since)
    return list.slice(0, limit)
  }

  function handler(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const path = url.pathname.replace(/\/+$/, '') || '/'
    const rest = path.startsWith(DOOR_RELAY_PREFIX) ? path.slice(DOOR_RELAY_PREFIX.length) || '/' : null

    if (rest === '/health' && req.method === 'GET') {
      return json(res, 200, { ok: true, at: now(), lastSeq: seq })
    }
    if (rest === null) return json(res, 404, { ok: false, error: '没有这个接口' })
    if (!authorized(req, url)) return json(res, 401, { ok: false, error: '需要令牌' })

    if (rest === '/messages' && req.method === 'POST') {
      return readBody(req).then((body) => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { ok: false, error: '要一个 JSON 对象' })
        const r = addMessage(body)
        if (r.error) return json(res, r.status, { ok: false, error: r.error })
        return json(res, 200, { ok: true, seq: r.message.seq, id: r.message.id, at: r.message.at, ...(r.duplicate ? { duplicate: true } : {}) })
      }).catch((e) => json(res, e.status || 400, { ok: false, error: e.message || 'bad request' }))
    }

    if (rest === '/messages' && req.method === 'GET') {
      const since = Math.max(0, Number(url.searchParams.get('since') || 0) || 0)
      const limitRaw = Number(url.searchParams.get('limit') || DEFAULT_LIMIT) || DEFAULT_LIMIT
      const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(limitRaw)))
      const tailRaw = Number(url.searchParams.get('tail') || 0) || 0
      const tail = tailRaw > 0 ? Math.min(MAX_LIMIT, Math.floor(tailRaw)) : 0
      const from = String(url.searchParams.get('from') || '').trim()
      const filterFrom = from === 'owner' || from === 'door' ? from : ''
      const wait = Math.max(0, Math.min(DOOR_RELAY_MAX_WAIT, Number(url.searchParams.get('wait') || 0) || 0))

      const respond = () => {
        const list = pick({ since, limit, from: filterFrom, tail })
        const more = !tail && messages.filter((m) => (!filterFrom || m.from === filterFrom) && m.seq > since).length > list.length
        json(res, 200, { ok: true, messages: list, lastSeq: seq, now: now(), ...(more ? { more: true } : {}) })
      }

      if (wait <= 0) return respond()
      const first = pick({ since, limit, from: filterFrom, tail })
      if (first.length) return respond()

      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        waiters.delete(waiter)
        try { respond() } catch { /* 连接已经断了 */ }
      }
      const waiter = { kick: () => { if (pick({ since, limit, from: filterFrom, tail }).length) finish() } }
      const timer = setTimeout(finish, wait * 1000)
      timer.unref?.()
      waiters.add(waiter)
      req.on('close', () => { if (!done) { done = true; clearTimeout(timer); waiters.delete(waiter) } })
      return
    }

    if (rest === '/settings' && req.method === 'GET') {
      return json(res, 200, { ok: true, settings: { ...settings }, at: now() })
    }
    if (rest === '/settings' && req.method === 'POST') {
      return readBody(req).then((body) => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { ok: false, error: '要一个 JSON 对象' })
        const bad = Object.keys(body).filter((k) => k !== 'relayOnly')
        if (bad.length) return json(res, 400, { ok: false, error: `不认识的设置项：${bad.join(', ')}` })
        if (Object.hasOwn(body, 'relayOnly')) {
          if (typeof body.relayOnly !== 'boolean') return json(res, 400, { ok: false, error: 'relayOnly 要是 true / false' })
          settings.relayOnly = body.relayOnly
        }
        saveSettings()
        return json(res, 200, { ok: true, settings: { ...settings }, at: now() })
      }).catch((e) => json(res, e.status || 400, { ok: false, error: e.message || 'bad request' }))
    }

    return json(res, 404, { ok: false, error: '没有这个接口' })
  }

  function close() {
    for (const w of [...waiters]) w.kick()
    waiters.clear()
  }

  return {
    handler,
    store: { get lastSeq() { return seq }, get messages() { return messages }, get settings() { return settings } },
    close,
  }
}

export default createDoorRelay
