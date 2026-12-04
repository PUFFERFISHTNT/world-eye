/**
 * lib/feishu-ws.mjs —— 飞书「长连接」事件订阅（收消息）
 * ============================================================================
 * 主人 2026-11-18 10:18：「飞书 API 一天约 4 万次调用，全是我们自己在轮询……根治要改长连接事件订阅」。
 *
 * 分工：
 *   · 本文件只干一件事：用官方 SDK 从本机往外连一根 WebSocket，订阅
 *     `im.message.receive_v1`，收到消息就追加到 `state/feishu-inbox.jsonl`。
 *   · 读收件箱、去重、起会话仍归门房（scripts/door-attendant.mjs 的 once()）——
 *     它优先读这个 inbox，旧轮询降成 5 分钟保底（长连接没连上时照旧每拍查，不让他等）。
 *
 * 后台要开的东西（不是代码能替的）：
 *   飞书开发者后台 → 事件与回调 → 订阅方式 → 选「使用长连接接收事件/回调」，
 *   并在「事件订阅」里加上「接收消息 v2.0 / im.message.receive_v1」。缺这一步，
 *   长连接会连不上（报错写进 state/feishu-ws.json 的 lastError），轮询继续兜底。
 *
 * 凭证复用 lib/feishu-bot.mjs 的 readEnv()：~/.config/feishu-docx/.env，
 * 有 FEISHU_WE_APP_ID / FEISHU_WE_APP_SECRET 时用它（世界之眼专用应用）。
 *
 * 单独探活（不启动值守，只试连长连接；默认 20 秒）：
 *   node lib/feishu-ws.mjs 20
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import * as Lark from '@larksuiteoapi/node-sdk'
import { extractText, readEnv } from './feishu-bot.mjs'

export const FEISHU_INBOX = 'state/feishu-inbox.jsonl'
export const FEISHU_WS_STATUS = 'state/feishu-ws.json'
/** 长连接在的时候，旧轮询降成 5 分钟一次做保底（兜住断线期间漏的事件）。 */
export const WS_POLL_FALLBACK_MS = 5 * 60 * 1000
/** 收件箱超过这个大小就轮转一份（.1），避免一年后越来越大。 */
const INBOX_ROTATE_BYTES = 4 * 1024 * 1024
/** 连不上时多久重试一次（后台没配好时，他配好之后不用重启值守也能自己接上）。 */
const RETRY_MS = 2 * 60 * 1000

const DEFAULT_ROOT = join(homedir(), '.dsh', 'world-eye')

/** 现在这份长连接的现场（给门房 once() 判断要不要走保底轮询，也给自检看）。 */
let live = null

const readJson = (p, fb) => {
  try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fb } catch { return fb }
}
const writeJson = (p, v) => {
  try { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2), 'utf8') } catch { /* 状态写不进去不影响收信 */ }
}

/** 世界之眼专用应用的凭证；domain 只认 open.feishu.cn / open.larksuite.com，租户域名不往这里塞。 */
export function feishuWsCreds() {
  const env = readEnv()
  const lark = /larksuite/i.test(env.FEISHU_DOMAIN || '')
  return {
    appId: env.FEISHU_APP_ID || '',
    appSecret: env.FEISHU_APP_SECRET || '',
    domain: lark ? Lark.Domain.Lark : Lark.Domain.Feishu,
  }
}

/**
 * 这份凭证的指纹（appId + secret 摘要 + 域名）。
 * 2026-12-01 11:1x 主人：「切换配置长连接也要换」——只比 appId 不够：
 * 同一个应用换 secret（后台重置密钥）、或者换了另一个应用但 id 前缀撞上，都会漏掉，
 * 结果长连接还连着旧凭证、100% 收不到推送，而两端都以为「已连上」。
 */
export function credsKeyOf(c = feishuWsCreds()) {
  const secret = createHash('sha1').update(String(c?.appSecret || '')).digest('hex').slice(0, 8)
  const domain = /larksuite/i.test(String(c?.domain || '')) ? 'lark' : 'feishu'
  return `${c?.appId || ''}:${secret}:${domain}`
}

/** 收件箱现在多大（第一次启用时用它建基线，别把旧事件倒灌进来）。 */
export function feishuInboxSize(root = DEFAULT_ROOT) {
  try { return statSync(join(root, FEISHU_INBOX)).size } catch { return 0 }
}

/**
 * 从 offset 开始读收件箱里新追加的行。
 *   · offset 传 null/undefined = 第一次用：建基线（只回当前位置，不倒灌历史）；
 *   · 文件轮转过（size < offset）= reset:true，调用方要按 create_time 再过一遍，别把旧事件当新话；
 *   · 最后一行没写完（没有换行）= 留到下一拍再读，不吞也不重复。
 * @returns {{items: object[], offset: number, reset: boolean, baselined?: boolean}}
 */
export function readFeishuInbox({ root = DEFAULT_ROOT, offset = null } = {}) {
  const file = join(root, FEISHU_INBOX)
  const first = offset === null || offset === undefined || !Number.isFinite(Number(offset))
  let size = 0
  try { size = statSync(file).size } catch {
    // 收件箱还没建：第一次用就当场建基线，以后从 0 读
    return first ? { items: [], offset: 0, reset: false, baselined: true } : { items: [], offset: 0, reset: false }
  }

  if (first) return { items: [], offset: size, reset: false, baselined: true }
  let at = Math.max(0, Number(offset))
  const reset = at > size
  if (reset) at = 0
  if (at >= size) return { items: [], offset: size, reset }

  let chunk = ''
  try { chunk = readFileSync(file).subarray(at).toString('utf8') } catch { return { items: [], offset: at, reset } }

  const items = []
  let cursor = 0
  let pos = at
  for (;;) {
    const nl = chunk.indexOf('\n', cursor)
    if (nl < 0) break // 最后一行还没写完，留到下一拍
    const line = chunk.slice(cursor, nl)
    cursor = nl + 1
    pos += Buffer.byteLength(line, 'utf8') + 1
    if (!line.trim()) continue
    try {
      const it = JSON.parse(line)
      if (it && it.message_id) items.push(it)
    } catch { /* 单行坏了跳过，不影响后面的 */ }
  }
  return { items, offset: pos, reset }
}

/** 当前长连接状态：刚启动时用内存里的，别的进程用 state/feishu-ws.json。 */
export function feishuWsStatus(root = DEFAULT_ROOT) {
  if (live) return { ...live.status, live: true }
  return readJson(join(root, FEISHU_WS_STATUS), { state: 'off', updatedAt: 0 })
}

function rotateInbox(file) {
  try {
    if (!existsSync(file) || statSync(file).size < INBOX_ROTATE_BYTES) return false
    renameSync(file, `${file}.1`)
    return true
  } catch { return false }
}

/**
 * 起长连接。返回一个 handle：{ ok, status, stop() }。
 * 连不上不会抛（只写状态、按 2 分钟重试），门房轮询照旧兜底——收消息这件事不能因为长连接挂了就断。
 */
export function startFeishuWs({ root = DEFAULT_ROOT, chatId = '', log = () => {}, onEvent = () => {} } = {}) {
  const inboxFile = join(root, FEISHU_INBOX)
  const statusFile = join(root, FEISHU_WS_STATUS)
  mkdirSync(dirname(inboxFile), { recursive: true })

  const status = {
    state: 'off',
    pid: process.pid,
    connectedAt: null,
    lastEventAt: null,
    events: 0,
    lastError: '',
    updatedAt: Date.now(),
  }
  const state = { status, statusFile, log, ws: null, dispatcher: null, stopped: false, retryTimer: null, watch: null, seen: new Set(), rotated: 0 }
  const save = () => { status.updatedAt = Date.now(); writeJson(statusFile, status) }
  const tail = (s, n = 6) => (s ? s.slice(-n) : '')
  const push = (patch) => { Object.assign(status, patch); save() }

  const handle = {
    ok: false,
    status,
    stop() {
      state.stopped = true
      try { if (state.watch) clearInterval(state.watch) } catch { /* 定时器已经在退 */ }
      try { if (state.silenceWatch) clearInterval(state.silenceWatch) } catch { /* ignore */ }
      if (state.retryTimer) { try { clearTimeout(state.retryTimer) } catch { /* ignore */ } state.retryTimer = null }
      try { state.ws?.close({ force: true }) } catch { /* ignore */ }
      push({ state: 'closed' })
      log('飞书长连接：已关闭')
      live = null
    },
  }
  live = state

  /* 2026-11-19：应用可以换档（控制台「飞书应用」）。这里不能用 const 抓住一份，
     否则切换后要重启值守才换得过来——每一拍重读一次，发现 app_id 变了就按新凭证重连。 */
  let creds = feishuWsCreds()
  const { appId, appSecret } = creds
  if (!appId || !appSecret) {
    push({ state: 'no-creds', lastError: '没有应用凭证（~/.config/feishu-docx/.env）' })
    log('飞书长连接：没有应用凭证，没起（轮询照旧）')
    return handle
  }
  status.appIdTail = tail(appId)
  status.credsKey = credsKeyOf(creds)

  /** 一条事件落到收件箱。字段按门房轮询拿到的 item 形状摆，后面前情/图片/文件处理都能直接复用。 */
  const onMessage = async (data) => {
    try {
      const m = data?.message || {}
      const messageId = String(m.message_id || '')
      if (!messageId) return
      if (state.seen.has(messageId)) return
      const senderType = String(data?.sender?.sender_type || '')
      const chat = String(m.chat_id || '')
      // 只收主人那个专用窗口（polling 也只读这个会话）；别的群/别人发来的不往门房嘴里送。
      if (chatId && chatId.startsWith('oc_') && chat && chat !== chatId) return
      const msgType = String(m.message_type || '')
      const item = {
        message_id: messageId,
        create_time: String(m.create_time || ''),
        chat_id: chat,
        chat_type: m.chat_type || '',
        msg_type: msgType,
        body: { content: m.content || '{}' },
        sender: {
          sender_type: senderType,
          sender_id: data?.sender?.sender_id || {},
        },
        parent_id: m.parent_id || '',
        root_id: m.root_id || '',
        text: extractText({ msg_type: msgType, body: { content: m.content || '{}' } }),
        source: 'ws',
        receivedAt: Date.now(),
      }
      if (rotateInbox(inboxFile)) { state.rotated += 1; log('飞书长连接：收件箱轮转了一份（feishu-inbox.jsonl.1）') }
      appendFileSync(inboxFile, `${JSON.stringify(item)}\n`, 'utf8')
      state.seen.add(messageId)
      if (state.seen.size > 2000) state.seen.clear() // 只防重复投递；清掉后最坏重复一条，门房 seen 还会再挡
      push({ events: status.events + 1, lastEventAt: Date.now(), lastError: '' })
      log(`飞书长连接：收到一条 ${msgType}（${chat ? chat.slice(-8) : '?'}）`)
      // 门房主循环正睡着的话，立刻叫醒它 —— 消息到接话不用等这一觉睡完
      try { onEvent(item) } catch { /* 叫醒失败不影响下一拍读到 */ }
    } catch (e) {
      log(`飞书长连接：落收件箱失败 ${e?.message || e}`)
    }
  }

  const dispatcher = new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }).register({
    'im.message.receive_v1': onMessage,
  })
  state.dispatcher = dispatcher

  const logger = {
    error: (...m) => log(`飞书长连接 SDK：${m.map((x) => String(x)).join(' ').slice(0, 400)}`),
    warn: (...m) => log(`飞书长连接 SDK：${m.map((x) => String(x)).join(' ').slice(0, 400)}`),
    info: () => {}, debug: () => {}, trace: () => {},
  }

  const scheduleRetry = () => {
    if (state.stopped || state.retryTimer) return
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null
      if (state.stopped) return
      startWs(feishuWsCreds())
    }, RETRY_MS)
    state.retryTimer.unref?.()
  }

  function startWs(c = creds) {
    if (state.stopped) return
    try { state.ws?.close({ force: true }) } catch { /* 旧的没连上，关掉无妨 */ }
    /* 换凭证后这条连接还没送过任何事件 —— 计数归零，别拿旧凭证的成绩冒充新的。 */
    if (credsKeyOf(c) !== status.credsKey) {
      push({ credsKey: credsKeyOf(c), events: 0, lastEventAt: null, connectedAt: null, lastError: '' })
    }
    const ws = new Lark.WSClient({
      appId: c.appId,
      appSecret: c.appSecret,
      domain: c.domain,
      loggerLevel: Lark.LoggerLevel.warn,
      logger,
      autoReconnect: true,
      onReady: () => {
        push({ state: 'connected', connectedAt: Date.now(), lastError: '' })
        log('飞书长连接：已连上（消息由飞书推过来；轮询降为 5 分钟保底）')
      },
      onError: (e) => {
        const msg = String(e?.message || e || 'unknown')
        push({ state: 'failed', lastError: msg.slice(0, 400) })
        log(`飞书长连接：连不上（${msg.slice(0, 200)}）→ 轮询照旧兜底，2 分钟后重试`)
        scheduleRetry()
      },
      onReconnecting: () => {
        push({ state: 'reconnecting' })
        log('飞书长连接：断开，重连中…')
      },
      onReconnected: () => {
        push({ state: 'connected', connectedAt: Date.now(), lastError: '' })
        log('飞书长连接：重连成功')
      },
    })
    state.ws = ws
    push({ state: ws.getConnectionStatus?.().state || 'connecting' })
    Promise.resolve(ws.start({ eventDispatcher: dispatcher })).catch((e) => {
      const msg = String(e?.message || e || 'unknown')
      push({ state: 'failed', lastError: msg.slice(0, 400) })
      log(`飞书长连接：启动失败（${msg.slice(0, 200)}）→ 轮询照旧兜底`)
      scheduleRetry()
    })
  }

  /* 换档检查：应用凭证变了就重连一次（60 秒一拍，纯本地读文件，不花模型钱）。 */
  state.watch = setInterval(() => {
    if (state.stopped) return
    const now = feishuWsCreds()
    if (!now.appId) return
    if (credsKeyOf(now) === credsKeyOf(creds)) return
    const before = creds
    creds = now
    status.appIdTail = tail(now.appId)
    log(`飞书长连接：凭证换了（app ${tail(before.appId)} → ${tail(now.appId)}${before.appSecret !== now.appSecret ? '，密钥也换了' : ''}），按新凭证重连`)
    credSwitched = true
    reconnectTries = 0
    startWs(creds)
  }, 30_000)
  /* 2026-12-01 11:2x：换凭证重连之后「日志写着已连上、事件一条都不来」（旧连接没断干净，
     飞书还把事件往那条死连接推）——实测只有把整条连接重建才救得回来。所以这里加一道：
     **换过凭证**之后连上 90 秒还一条推送都没有，就自动重建一次（最多两次）。
     只在换档后启用：平时半夜没人说话也是「连上没事件」，那不算病，别瞎重建。 */
  let reconnectTries = 0
  let credSwitched = false
  const silenceWatch = setInterval(() => {
    if (state.stopped || status.state !== 'connected') return
    if (status.events > 0) { reconnectTries = 0; credSwitched = false; return } /* 收到过就清零：下次再断，还是给两次机会 */
    const connectedAt = Number(status.connectedAt || 0)
    if (!connectedAt) return
    const age = Date.now() - connectedAt
    if (credSwitched && age > 90_000 && reconnectTries < 2) {
      reconnectTries += 1
      log(`飞书长连接：换凭证后连上 ${Math.round(age / 1000)} 秒一条推送都没有 → 第 ${reconnectTries} 次重建连接`)
      startWs(creds)
      return
    }
    /* 连上了却一条推送都没有超过 10 分钟 —— 多半是后台「事件订阅 → 长连接」没配这个应用。
       只在状态里标出来，让门房别信它、照旧勤轮询（重连治不了这个病）。 */
    if (age < 10 * 60_000 || status.silent) return
    push({ silent: true })
    log('飞书长连接：连上 10 分钟一条推送都没有（后台事件订阅多半没开这个应用）→ 轮询保持勤查，别信长连接')
  }, 30_000)
  state.silenceWatch = silenceWatch
  silenceWatch.unref?.()
  state.watch.unref?.()

  startWs()
  save()
  handle.ok = true
  /* ⭐ 2026-11-25 04:0x：这里原来写的是 `String(domain)` —— 那个变量在这个作用域里根本不存在，
   *   于是 startFeishuWs() 在**已经连上之后**抛 ReferenceError：调用方看到的是「长连接起不来」，
   *   一直靠 5 分钟轮询兜底（pending 里记着「16 次了」）。domain 就在 creds 里。 */
  log(`飞书长连接：启动中（app ${tail(appId)}，${/larksuite/i.test(String(creds?.domain || '')) ? 'larksuite' : 'feishu'}）`)
  return handle
}

/* 单独探活：node lib/feishu-ws.mjs 20 —— 连 20 秒，打印状态和收到的行数，然后退出。 */
const invokedDirectly = process.argv[1] && /feishu-ws\.mjs$/.test(process.argv[1])
if (invokedDirectly) {
  const secs = Math.max(3, Number(process.argv[2]) || 20)
  const h = startFeishuWs({ log: (m) => console.log(`[${new Date().toISOString()}] ${m}`) })
  setTimeout(() => {
    const lines = (() => {
      try { return readFileSync(join(DEFAULT_ROOT, FEISHU_INBOX), 'utf8').trim().split('\n').filter(Boolean).length } catch { return 0 }
    })()
    console.log(JSON.stringify({ status: feishuWsStatus(DEFAULT_ROOT), inboxLines: lines }, null, 2))
    h.stop()
    process.exit(0)
  }, secs * 1000)
}
