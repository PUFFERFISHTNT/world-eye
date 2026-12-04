/**
 * lib/feishu-bot.mjs —— 用飞书机器人当聊天窗口（发消息 + 读回复）
 * ============================================================================
 * 主人 2026-10-22：「世界之眼和我的聊天对话窗口就放飞书这个机器人接口吧……
 * 你想和我对话，就从那里给我发消息，然后你也能看到我的回复。」
 *
 * 所以这里有两条腿：
 *   ① 发：POST /im/v1/messages（receive_id = 主人的 open_id，p2p 消息）
 *   ② 收：GET  /im/v1/messages?container_id=<chat_id> 轮询（飞书没给应用免订阅的推送，
 *      要么在开发者后台配事件回调/长连接，要么就轮询 —— 这里选轮询，60 秒一次，够用且不花模型钱）
 *
 * 凭证与文档共用同一份 ~/.config/feishu-docx/.env，不另存一份密码。
 * ============================================================================
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { registerSent } from './outbox.mjs'

const ENV_FILE = join(homedir(), '.config', 'feishu-docx', '.env')

export const readEnv = () => {
  if (!existsSync(ENV_FILE)) return {}
  const out = {}
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const s = line.trim()
    if (!s || s.startsWith('#')) continue
    const i = s.indexOf('=')
    if (i > 0) out[s.slice(0, i).trim()] = s.slice(i + 1).trim()
  }
  // 世界之眼**专用**飞书应用（可选）。
  // 现状（2026-10-23）世界之眼和 dsh-im 的桌面机器人共用同一把飞书应用钥匙，
  // 主人在那个窗口里回话会先被 dsh-im 的「飞书会话」接走（另一份记忆）—— 见 self/door.md。
  // 主人在飞书开放平台另建一个应用、开 im:message / im:message:send_as_bot / im:chat:readonly 之后，
  // 把 FEISHU_WE_APP_ID / FEISHU_WE_APP_SECRET 写进同一个 .env，这里就自动切过去：
  // 那个窗口从此只有我，回复也只属于我，主飞书通道完全不受影响。
  if (out.FEISHU_WE_APP_ID && out.FEISHU_WE_APP_SECRET) {
    out.FEISHU_APP_ID = out.FEISHU_WE_APP_ID
    out.FEISHU_APP_SECRET = out.FEISHU_WE_APP_SECRET
  }
  return out
}

const baseUrl = () => (/larksuite/.test(readEnv().FEISHU_DOMAIN || '') ? 'https://open.larksuite.com/open-apis' : 'https://open.feishu.cn/open-apis')

/* 2026-11-19：缓存带上 appId —— 换应用（控制台「飞书应用」切档）后旧 token 不能再用。 */
let cache = { token: '', at: 0, ttlMs: 0, appId: '' }

/* 🧭 2026-11-24 19:1x 事故：门房的思考卡片冻在 18:21 之后不动，连进程退了都没收尾。
 *  飞书 API 的 fetch 没有超时 —— 一个挂住的连接会把卡片循环整个堵在 await 上。
 *  消息/卡片这类接口都很小，20 秒足够；超时就当失败，下一轮重试，别拖死整张卡。 */
const HTTP_TIMEOUT_MS = 20_000

/**
 * ⚠️ 2026-10-23 12:3x 门房不回复的根因：
 * 原来缓存是按**写死的 90 分钟**算的，但飞书这个应用的 tenant_access_token
 * 实际只给 4437 秒（74 分钟）。于是过期后有 16 分钟一直拿旧 token 去请求，
 * 报 `99991663 Invalid access token`，而且因为没到 90 分钟就**永远不会刷新**，
 * 门房就一直读不到窗口、一直不回话。
 *
 * 现在：按飞书返回的 expire 算（留 60 秒余量）；遇到 token 失效就清缓存重试一次。
 */
async function tenantToken(force = false) {
  const env = readEnv()
  if (!force && cache.token && cache.appId === env.FEISHU_APP_ID && Date.now() - cache.at < cache.ttlMs) return cache.token
  if (!env.FEISHU_APP_ID || !env.FEISHU_APP_SECRET) return ''
  const r = await (await fetch(`${baseUrl()}/auth/v3/tenant_access_token/internal`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })).json()
  if (r.code === 0 && r.tenant_access_token) {
    const secs = Number(r.expire) || 7200
    cache = { token: r.tenant_access_token, at: Date.now(), ttlMs: Math.max(60_000, (secs - 60) * 1000), appId: env.FEISHU_APP_ID }
    return r.tenant_access_token
  }
  return ''
}

/** token 失效类错误码：清缓存重来一次 */
const TOKEN_ERR = new Set([99991663, 99991664, 99991668, 99991677])

async function api(path, { method = 'GET', body = null, retried = false } = {}) {
  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }
  const res = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: { authorization: `Bearer ${tk}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  const j = await res.json().catch(() => null)
  if (!j) return { ok: false, error: `HTTP ${res.status} 非 JSON` }
  if (j.code !== 0) {
    // token 过期就强刷一次再重试（只重试一次，避免打转）
    if (TOKEN_ERR.has(Number(j.code)) && !retried) {
      await tenantToken(true)
      return api(path, { method, body, retried: true })
    }
    return { ok: false, error: `${j.code} ${j.msg || ''}`, code: j.code }
  }
  return { ok: true, data: j.data || {} }
}

/**
 * 收件人后缀规则：飞书三种 id 前缀不同，receive_id_type 必须跟着变。
 *   oc_… = chat_id（世界之眼专用窗口现在走这个 —— 2026-10-23 换了独立 app）
 *   on_… = union_id
 *   ou_… = open_id（旧路径，保留兼容）
 */
const rid = (v) => {
  const s = String(v || '')
  const type = s.startsWith('oc_') ? 'chat_id' : s.startsWith('on_') ? 'union_id' : 'open_id'
  return { type, id: s }
}

/** 给主人发一条纯文本（URL 会自动变成链接） */
export async function sendText(openId, text) {
  const body = String(text || '').trim()
  if (!body) return { ok: false, error: '正文是空的' }
  if (!openId) return { ok: false, error: '没配收件人（feishu.bot.openId / chatId）' }
  const to = rid(openId)
  const r = await api(`/im/v1/messages?receive_id_type=${to.type}`, {
    method: 'POST',
    body: { receive_id: to.id, msg_type: 'text', content: JSON.stringify({ text: body.slice(0, 9000) }) },
  })
  if (!r.ok) return r
  // 留底：主人在飞书里【引用回复】时，parent_id 要能对回「这到底是我哪条」
  try { registerSent({ messageId: r.data.message_id || '', text: body, at: Date.now(), chatId: r.data.chat_id || '' }) } catch { /* 记不上不影响发送 */ }
  return { ok: true, messageId: r.data.message_id || '', chatId: r.data.chat_id || '' }
}

/** 把 markdown 按行切成若干块（卡片 markdown 元素单条有长度限制） */
function chunkMd(text, limit = 3200) {
  const out = []
  let cur = ''
  for (const line of String(text).split('\n')) {
    const add = cur ? '\n' + line : line
    if (cur && cur.length + add.length > limit) { out.push(cur); cur = line }
    else cur += add
  }
  if (cur) out.push(cur)
  return out
}

/**
 * 用卡片发一段 markdown 正文（主人 2026-11-02：「你发给我的信息能不能走卡片，
 * 纯文本那些加粗就变成符号了」）。走已有 sendCard(interactive)，按 3200 字分块。
 * 返回体带 parts（发了几张）和 isCard=true，调用方据此决定要不要回落纯文本。
 */
export async function sendMarkdownCard(openId, markdown, opts = {}) {
  const body = String(markdown || '').trim()
  if (!body) return { ok: false, error: '正文是空的' }
  const parts = chunkMd(body, opts.chunk || 3200)
  let last = null
  for (const part of parts) {
    const card = {
      config: { wide_screen_mode: true, update_multi: false },
      ...(opts.title ? { header: { template: opts.template || 'blue', title: { tag: 'plain_text', content: String(opts.title).slice(0, 60) } } } : {}),
      elements: [
        { tag: 'markdown', content: part },
        // 2026-11-02 主人：「在岸回复类和醒来回复类也做一个样式区分卡片」
        // 颜色分在岸/出海，脚注再写一遍，截图/转发出去也能一眼认出是哪一班。
        ...(opts.note ? [{ tag: 'note', elements: [{ tag: 'plain_text', content: String(opts.note).slice(0, 60) }] }] : []),
      ],
    }
    const r = await sendCard(openId, card)
    if (!r.ok) return r
    last = r
    try { registerSent({ messageId: r.messageId || '', text: part, at: Date.now(), chatId: r.chatId || '' }) } catch { /* 记不上不影响发送 */ }
  }
  return { ok: true, isCard: true, parts: parts.length, messageId: last?.messageId || '', chatId: last?.chatId || '' }
}

/**
 * 在岸的系统提示卡（2026-11-02 13:19 主人）：
 *   「这种信息也可以走卡片，不过是和正常消息卡片样式不一样能够分辨出是在岸的提示卡片。」
 * 灰色标题 + 小字注脚，和对话正文的蓝卡明显分开。
 * 用于收到回执 / 换班通知 / 额度提醒这类系统话，不是我的对话回复。
 */
export async function sendNoticeCard(openId, text, { title = '潮信 · 在岸', template = 'grey', note = '在岸提示 · 不是对话回复' } = {}) {
  // 卡片标题已经写了「潮信 · 在岸」，正文里再带一遍前缀就重了；老前缀也一起剥掉。
  const body = String(text || '').trim().replace(/^〔(?:潮信|世界之眼)[^〕]{0,18}〕\s*/, '')
  if (!body) return { ok: false, error: '正文是空的' }
  const card = {
    config: { wide_screen_mode: true, update_multi: false },
    header: { template, title: { tag: 'plain_text', content: String(title).slice(0, 60) } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: body.slice(0, 3000) } },
      ...(note ? [{ tag: 'note', elements: [{ tag: 'plain_text', content: String(note).slice(0, 60) }] }] : []),
    ],
  }
  const r = await sendCard(openId, card)
  if (r.ok) {
    try { registerSent({ messageId: r.messageId || '', text: body, at: Date.now(), chatId: r.chatId || '' }) } catch { /* 记不上不影响发送 */ }
  }
  return r
}

/**
 * 「评论 / 动态 · 已发出」通知卡（2026-11-03 03:2x 主人）：
 *   「一些夸奖问候类的简单评论可以不通过审核台直接发了……就是发完给我发条信息卡片通知我就行。
 *    这个通知卡片可以和其他卡片区分一下不一样。可以和那个自动发送的审核台有带审核评论的
 *    那个消息放在一个新的卡片。」
 * 所以这是一张**独立样式**的卡：绿色标题 + 每条一行（编号/回复谁/正文/链接），
 * 和对话蓝卡、系统灰卡都分得开；直接发出的和审核台发出的共用它。
 */
export async function sendPublishCard(openId, items = [], { state = 'sent', title = '', template = 'orange', note = '' } = {}) {
  /* 2026-11-03 03:3x 主人补：「已发出的卡片和那个审核台有待审核的信息用一个类型的卡片。
   * 是和现在已有的其他卡片区分一下」——所以待审和已发共用这一张「评论台」卡，
   * 只差标题两三个字；颜色固定橙色，和对话蓝卡/系统灰卡/思考紫卡一眼分得开。 */
  const isPending = state === 'pending'
  title = title || (isPending ? `评论台 · ${items.length} 条待审` : `评论台 · ${items.length} 条已发出`)
  note = note || (isPending ? '评论审核台 · 等你点头' : '评论审核台 · 已发出记录')
  if (!openId) return { ok: false, error: '没配 open_id' }
  const list = (Array.isArray(items) ? items : [items]).filter(Boolean)
  if (!list.length) return { ok: false, error: '没有要通知的条目' }
  const esc = (x = '') => String(x).replace(/[<>&]/g, (m) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[m]))
  const oneLine = (x = '', n = 120) => { const t = String(x).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t }
  const elements = []
  for (const it of list.slice(0, 12)) {
    const id = it.id ? `**${esc(it.id)}** ` : ''
    const plat = it.platform === 'douyin' ? '抖音' : 'B站'
    const who = it.targetAuthor ? `（回 @${esc(it.targetAuthor)}）` : (it.kind === 'dynamic' ? '（动态）' : '')
    const rp = it.rpid ? ` · rpid ${esc(it.rpid)}` : ''
    const link = it.url ? `\n[看这条](${esc(it.url)})` : ''
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: `${id}${plat}${who}${rp}\n${esc(oneLine(it.text, isPending ? 300 : 400))}${link}` },
    })
    elements.push({ tag: 'hr' })
  }
  if (list.length > 12) elements.push({ tag: 'div', text: { tag: 'lark_md', content: `……还有 ${list.length - 12} 条` } })
  const card = {
    config: { wide_screen_mode: true, update_multi: false },
    header: { template, title: { tag: 'plain_text', content: String(title).slice(0, 60) } },
    elements: [...elements, { tag: 'note', elements: [{ tag: 'plain_text', content: note }] }],
  }
  const r = await sendCard(openId, card)
  if (r.ok) {
    try { registerSent({ messageId: r.messageId || '', text: list.map((x) => `${x.id || ''} ${x.text || ''}`).join('\n'), at: Date.now(), chatId: r.chatId || '' }) } catch { /* 记不上不影响发送 */ }
  }
  return r
}

/** 给主人发富文本（标题 + 几段文字，飞书 post 消息，链接可点） */
export async function sendPost(openId, title, lines = []) {
  if (!openId) return { ok: false, error: '没配 open_id' }
  const content = {
    zh_cn: {
      title: String(title || '世界之眼'),
      content: (Array.isArray(lines) ? lines : [lines]).map((l) => [{ tag: 'text', text: String(l) }]),
    },
  }
  const to = rid(openId)
  const r = await api(`/im/v1/messages?receive_id_type=${to.type}`, {
    method: 'POST',
    body: { receive_id: to.id, msg_type: 'post', content: JSON.stringify(content) },
  })
  if (!r.ok) return r
  try { registerSent({ messageId: r.data.message_id || '', text: `${title || ''} ${(Array.isArray(lines) ? lines : [lines]).join(' ')}`, at: Date.now(), chatId: r.data.chat_id || '' }) } catch { /* ignore */ }
  return { ok: true, messageId: r.data.message_id || '', chatId: r.data.chat_id || '' }
}

/**
 * 给主人发一张图。
 * 飞书发图是两步：先 POST /im/v1/images 拿 image_key，再用 msg_type=image 发出去。
 * (2026-10-22 主人说"我看不到你给我的图片"—— 因为 dsh-im-push 的 --file 是当**文本**读，
 *  根本发不了图；而本模块原来也只有 sendText / sendPost。这里补上。)
 */
export async function sendImage(openId, filePath, { maxBytes = 9 * 1024 * 1024 } = {}) {
  if (!openId) return { ok: false, error: '没配 open_id' }
  if (!existsSync(filePath)) return { ok: false, error: `图不存在: ${filePath}` }
  const buf = readFileSync(filePath)
  if (!buf.length) return { ok: false, error: '图是空的' }
  if (buf.length > maxBytes) return { ok: false, error: `图太大（${(buf.length / 1048576).toFixed(1)}MB，上限 9MB）` }
  const ext = (filePath.split('.').pop() || 'jpg').toLowerCase()
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg'

  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }

  const form = new FormData()
  form.append('image_type', 'message')
  form.append('image', new Blob([buf], { type: mime }), `image.${ext}`)
  let up
  try {
    const res = await fetch(`${baseUrl()}/im/v1/images`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tk}` },   // 别手写 content-type，boundary 要 fetch 自己生成
      body: form,
    })
    up = await res.json()
  } catch (e) {
    return { ok: false, error: `上传失败: ${e?.message || e}` }
  }
  if (!up || up.code !== 0 || !up.data?.image_key) {
    return { ok: false, error: `上传被拒: ${up?.code} ${up?.msg || ''}` }
  }
  const to = rid(openId)
  const r = await api(`/im/v1/messages?receive_id_type=${to.type}`, {
    method: 'POST',
    body: { receive_id: to.id, msg_type: 'image', content: JSON.stringify({ image_key: up.data.image_key }) },
  })
  if (!r.ok) return r
  return { ok: true, imageKey: up.data.image_key, messageId: r.data.message_id || '', chatId: r.data.chat_id || '' }
}

/**
 * 给主人发一个文件（视频也走这里 —— 飞书没有独立的 video 消息类型）。
 * 两步：先 POST /im/v1/files 拿 file_key，再 msg_type=file 发出去。
 * 主人 2026-10-23 10:53：「让这个会话窗口像正常飞书会话一样可以随意发文件视频」。
 *
 * file_type：opus / mp4 / pdf / doc / xls / ppt / stream（按扩展名猜，认不出就 stream）
 * 上限：飞书机器人上传文件 30MB 一档，这里保守按 28MB 卡，超了直接说清楚。
 */
export async function sendFile(openId, filePath, { fileName = '', maxBytes = 28 * 1024 * 1024 } = {}) {
  if (!openId) return { ok: false, error: '没配收件人（feishu.bot.openId / chatId）' }
  if (!existsSync(filePath)) return { ok: false, error: `文件不存在: ${filePath}` }
  const buf = readFileSync(filePath)
  if (!buf.length) return { ok: false, error: '文件是空的' }
  if (buf.length > maxBytes) {
    return { ok: false, error: `文件太大（${(buf.length / 1048576).toFixed(1)}MB，飞书机器人上限约 30MB）` }
  }
  const base = filePath.split('/').pop() || 'file'
  const name = fileName || base
  const ext = (base.split('.').pop() || '').toLowerCase()
  const typeMap = {
    mp4: 'mp4', mov: 'mp4', m4v: 'mp4',
    pdf: 'pdf', doc: 'doc', docx: 'doc', xls: 'xls', xlsx: 'xls', ppt: 'ppt', pptx: 'ppt',
    opus: 'opus', ogg: 'opus',
  }
  const fileType = typeMap[ext] || 'stream'
  const mimeMap = {
    mp4: 'video/mp4', mov: 'video/quicktime', pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }
  const mime = mimeMap[ext] || 'application/octet-stream'

  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }

  const form = new FormData()
  form.append('file_type', fileType)
  form.append('file_name', name)
  form.append('file', new Blob([buf], { type: mime }), name)
  let up
  try {
    const res = await fetch(`${baseUrl()}/im/v1/files`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tk}` },   // boundary 交给 fetch 生成
      body: form,
    })
    up = await res.json()
  } catch (e) {
    return { ok: false, error: `上传失败: ${e?.message || e}` }
  }
  if (!up || up.code !== 0 || !up.data?.file_key) {
    return { ok: false, error: `上传被拒: ${up?.code} ${up?.msg || ''}` }
  }
  const to = rid(openId)
  // ⚠️ 230055 实测：file_type=mp4 只能用 msg_type=media 发（视频播放器），
  //    用 msg_type=file 会被飞书拒「上传类型和消息类型不匹配」。其它文件才走 file。
  const isVideo = fileType === 'mp4'
  const r = await api(`/im/v1/messages?receive_id_type=${to.type}`, {
    method: 'POST',
    body: isVideo
      ? { receive_id: to.id, msg_type: 'media', content: JSON.stringify({ file_key: up.data.file_key }) }
      : { receive_id: to.id, msg_type: 'file', content: JSON.stringify({ file_key: up.data.file_key }) },
  })
  if (!r.ok) return r
  try {
    registerSent({ messageId: r.data.message_id || '', text: `[文件] ${name}`, at: Date.now(), chatId: r.data.chat_id || '' })
  } catch { /* 留底失败不影响发送 */ }
  return { ok: true, fileKey: up.data.file_key, fileName: name, fileType, messageId: r.data.message_id || '', chatId: r.data.chat_id || '' }
}

/** 把一条飞书消息解成人能读的文字（text / post / image / file / 其它） */
export function extractText(item) {
  const type = String(item?.msg_type || '')
  let content = {}
  try { content = JSON.parse(item?.body?.content || '{}') } catch { content = {} }
  if (type === 'text') return String(content.text || '')
  if (type === 'post') {
    // 两种形状都要认：
    //   ① 老版（我发出去的 / 部分客户端）：{ zh_cn: { title, content } }
    //   ② 新版富文本（2026-10-23 22:22 主人发的图文混合）：{ title, content, content_v2 } —— 不套语种键。
    // 只认 ① 的话 Object.values()[0] 拿到的是空 title 字符串，正文整个丢掉：那一班门房收到的是空话。
    const zh = content.zh_cn || content.en_us
      || (Array.isArray(content.content) ? content : null)
      || Object.values(content).find((v) => v && typeof v === 'object' && Array.isArray(v.content))
      || {}
    const title = zh.title ? `${zh.title}\n` : ''
    const body = (zh.content || []).map((line) => (line || []).map((el) => el.text || el.href || '').join('')).join('\n')
    return `${title}${body}`.trim()
  }
  if (type === 'image') return '[图片]'
  if (type === 'file') return `[文件] ${content.file_name || ''}${content.file_size ? ` · ${content.file_size} 字节` : ''}`
  if (type === 'audio') return `[语音] ${content.file_name || ''}${content.duration ? ` · ${Math.round(Number(content.duration) / 1000)} 秒` : ''}`
  if (type === 'media') return `[视频] ${content.file_name || ''}${content.duration ? ` · ${Math.round(Number(content.duration) / 1000)} 秒` : ''}`
  if (type === 'sticker') return '[表情]'
  return `[${type || '消息'}]`
}

/** 读某个群的最近消息（p2p 也走 chat） */
export async function fetchMessages(chatId, { pageSize = 20 } = {}) {
  const r = await api(`/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(chatId)}&sort_type=ByCreateTimeDesc&page_size=${pageSize}`)
  if (!r.ok) return r
  return { ok: true, items: r.data.items || [] }
}

/** 机器人所在的群/会话（p2p 有时不列，但建过会话后能拿到 chat_id） */
export async function listChats() {
  const r = await api('/im/v1/chats?page_size=50')
  if (!r.ok) return r
  return { ok: true, chats: (r.data.items || []).map((c) => ({ chatId: c.chat_id, name: c.name || '', type: c.chat_mode || '' })) }
}

/* ── 交互卡片：门房的思维链直播（2026-10-30 主人要的「和 IM 那个接口一样」）─────
 * 主人原话：「门房能用飞书卡片展示思维链，和IM那个接口一样。然后我插话也能继续看到思维链。」
 *
 * 飞书这边只有两条路：① 原生「思考过程」卡片（要新版客户端 + dsh-im 的私有实现），
 * ② 应用自己发一张 interactive 卡片，然后 PATCH /im/v1/messages/:id 反复改这张卡。
 * ② 不挑客户端版本、插话也不断（同一张卡一直更新），这里就用 ②。
 *
 * 注意：更新卡片要 app 有 im:message:update 权限；没有的话返回 99991672 之类的错误，
 * 调用方会退化成「只发首帧、不再更新」，不会把门房弄挂。
 */
/* 2026-11-26 12:0x 事故：思考卡片整段 PATCH 被飞书拒（99992402 field validation failed），
 * 卡在屏幕上不动，主人问「你的思考卡片呢」。实测二分定位到：思维链里抄了半截 `<at id=…`
 * 这类飞书 mention 标签，lark_md 解析器见到 `<at` 就当标签解析，id 又不是真的 open_id，
 * 于是整张卡字段校验失败 —— 不是长度、不是频率，是这几个尖括号。
 * 卡片是附属品，内容怎么脏都不能让它挂：把标签形状的尖括号换成全角 ‹ ›，代码照样看得懂。 */
const TAGSAFE = /<(\/?)(at|font|text_tag|a|img|br|hr|b|i|u|s|em|strong)\b/gi
export function mdSafe(text) {
  return String(text ?? '').replace(TAGSAFE, '‹$1$2')
}

export function thinkingCard({ title = '潮信 · 在岸 · 思考中', body = '', footer = '', template = 'purple' } = {}) {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template, title: { tag: 'plain_text', content: String(title).slice(0, 60) } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: mdSafe(String(body || '（还没开始想）').slice(0, 3800)) } },
      ...(footer ? [{ tag: 'note', elements: [{ tag: 'plain_text', content: String(footer).slice(0, 200) }] }] : []),
      // 2026-11-02 13:2x 主人：「思考卡片也做一个特别的样式区分 潮信 · 在岸」
      // 紫色标题 + 固定脚注，和回复卡（蓝）/ 系统提示卡（灰）分开。
      { tag: 'note', elements: [{ tag: 'plain_text', content: '思维链 · 实时更新 · 不是回复' }] },
    ],
  }
}

/** 发一张交互卡片，返回 messageId（拿不到就是失败） */
export async function sendCard(openId, card) {
  if (!openId) return { ok: false, error: '没配收件人' }
  const to = rid(openId)
  const r = await api(`/im/v1/messages?receive_id_type=${to.type}`, {
    method: 'POST',
    body: { receive_id: to.id, msg_type: 'interactive', content: JSON.stringify(card) },
  })
  if (!r.ok) return r
  return { ok: true, messageId: r.data.message_id || '', chatId: r.data.chat_id || '' }
}

/** 改一张已经发出去的卡片（同一 message_id 原位更新） */
export async function updateCard(messageId, card) {
  if (!messageId) return { ok: false, error: '没有 messageId' }
  const body = { content: JSON.stringify(card) }
  let r = await api(`/im/v1/messages/${encodeURIComponent(messageId)}`, { method: 'PATCH', body })
  if (!r.ok) r = await api(`/im/v1/messages/${encodeURIComponent(messageId)}`, { method: 'PUT', body })
  return r
}

/* ── 图片：主人发来的图要能落到本地，模型才能 read_image ───────────────────
 * 2026-10-30 18:21 主人：「你飞书也修一下，要能看到我发的图片，比如我刚刚发了一张图片，你看到了吗」
 * 以前 extractText 对 image/post 只回「[图片]」—— 门房看到的是一个占位符，等于没看见。
 * 这里按 message_id + image_key 把原图拉下来（im:resource 权限），落到 state/feishu-images/。
 */
export async function downloadImage(messageId, imageKey, { dir = '' } = {}) {
  if (!messageId || !imageKey) return { ok: false, error: '缺 messageId / image_key' }
  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }
  const url = `${baseUrl()}/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`
  const res = await fetch(url, { headers: { authorization: `Bearer ${tk}` } })
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
  const buf = Buffer.from(await res.arrayBuffer())
  const outDir = dir || join(homedir(), '.dsh', 'world-eye', 'state', 'feishu-images')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  mkdirSync(outDir, { recursive: true })
  // 按 magic bytes 定扩展名 —— 飞书有时把 gif 的 content-type 也报成 image/jpeg，
  // 2026-10-30 18:2x 主人发的表情包就是这样，存成 .jpg 后 read_image 直接拒读。
  const head = buf.subarray(0, 12)
  const ext = head[0] === 0x89 && head[1] === 0x50 ? 'png'
    : head[0] === 0x47 && head[1] === 0x49 ? 'gif'
    : head[0] === 0x52 && head[1] === 0x49 ? 'webp' : 'jpg'
  const f = join(outDir, `${Date.now()}-${String(imageKey).slice(-8)}.${ext}`)
  writeFileSync(f, buf)
  return { ok: true, path: f, bytes: buf.length }
}

/** 一条消息里所有的 image_key（image 消息 / post 富文本里的 img） */
export function imageKeysOf(item) {
  const type = String(item?.msg_type || '')
  let content = {}
  try { content = JSON.parse(item?.body?.content || '{}') } catch { content = {} }
  const keys = []
  if (type === 'image' && content.image_key) keys.push(content.image_key)
  if (type === 'post') {
    const zh = content.zh_cn || content.en_us || (Array.isArray(content.content) ? content : null)
      || Object.values(content).find((v) => v && typeof v === 'object' && Array.isArray(v.content)) || {}
    for (const line of zh.content || []) for (const el of line || []) if (el?.tag === 'img' && el.image_key) keys.push(el.image_key)
  }
  return keys
}

/** 把一批消息里的图片全拉下来 → [{messageId, imageKey, path}]（失败的带 error） */
export async function fetchMessageImages(items, { dir = '' } = {}) {
  const out = []
  for (const it of items || []) {
    for (const key of imageKeysOf(it)) {
      const r = await downloadImage(it.message_id, key, { dir })
      out.push({ messageId: it.message_id, imageKey: key, ...r })
    }
  }
  return out
}

/* ── 文件：主人发来的 .md / .pdf / 压缩包 / 视频 / 语音 ─────────────────────
 * 2026-11-01 18:2x 主人：「让你能收到我飞书发的所有类型文件（并且知道我发了），引用的文件信息」
 * 以前只拉图片，file / media / audio 一律跳过 —— 他发了文件，我这边是空白，连「他发了东西」都不知道。
 * 现在按 message_id + file_key 把原文件拉下来，落到 world-eye/inbox/files/<日期>/，
 * 并在 index.jsonl 里留一行，下一轮也翻得到。
 */
const FILE_KINDS = new Set(['file', 'media', 'audio'])

/** 一条消息里的文件信息（不是文件消息就是 null）：{fileKey, name, bytes, duration, kind} */
export function fileInfoOf(item) {
  const type = String(item?.msg_type || '')
  if (!FILE_KINDS.has(type)) return null
  let c = {}
  try { c = JSON.parse(item?.body?.content || '{}') } catch { c = {} }
  if (!c.file_key) return null
  return {
    fileKey: c.file_key,
    name: String(c.file_name || `feishu-${item.message_id || Date.now()}`),
    bytes: Number(c.file_size) || 0,
    duration: Number(c.duration) || 0,
    kind: type,
  }
}

const safeFileName = (n) => String(n || 'file').replace(/[\\/:*?"<>|\n\r]/g, '_').slice(0, 160)

export async function downloadFile(messageId, fileKey, { name = '', kind = 'file', dir = '' } = {}) {
  if (!messageId || !fileKey) return { ok: false, error: '缺 messageId / file_key' }
  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }
  // 这个接口的 type 只有 image / file；视频、语音实测用 media/audio 也能取，取不到再退回 file。
  const tries = kind === 'media' ? ['media', 'file'] : kind === 'audio' ? ['audio', 'file'] : ['file']
  let buf = null
  let lastErr = ''
  for (const t of tries) {
    const url = `${baseUrl()}/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${t}`
    const res = await fetch(url, { headers: { authorization: `Bearer ${tk}` } })
    if (res.ok) { buf = Buffer.from(await res.arrayBuffer()); break }
    lastErr = `HTTP ${res.status}`
  }
  if (!buf) return { ok: false, error: lastErr || '下载失败' }
  const { mkdirSync, writeFileSync, appendFileSync } = await import('node:fs')
  const day = new Date().toISOString().slice(0, 10)
  const outDir = dir || join(homedir(), '.dsh', 'world-eye', 'inbox', 'files', day)
  mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
  const clean = safeFileName(name)
  const f = join(outDir, `${stamp}-${clean}`)
  writeFileSync(f, buf)
  try {
    appendFileSync(join(homedir(), '.dsh', 'world-eye', 'inbox', 'files', 'index.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), messageId, name: clean, bytes: buf.length, kind, path: f }) + '\n', 'utf8')
  } catch { /* 索引写不进去不影响文件本身 */ }
  return { ok: true, path: f, name: clean, bytes: buf.length, kind }
}

/** 拿单条消息（引用里带文件时用它把被引那条捞回来） */
export async function getMessage(messageId) {
  if (!messageId) return { ok: false, error: '缺 messageId' }
  const r = await api(`/im/v1/messages/${encodeURIComponent(messageId)}`)
  if (!r.ok) return r
  return { ok: true, item: r.data?.items?.[0] || r.data || null }
}

/** 把一批消息里的文件全拉下来 → [{messageId, path, name, bytes, kind}]（失败的带 error） */
export async function fetchMessageFiles(items, { dir = '' } = {}) {
  const out = []
  for (const it of items || []) {
    const info = fileInfoOf(it)
    if (!info) continue
    const r = await downloadFile(it.message_id, info.fileKey, { name: info.name, kind: info.kind, dir })
    out.push({ messageId: it.message_id, ...info, ...r })
  }
  return out
}

/* ── 云盘文件链接：主人常直接甩一个 feishu.cn/file/<token> 过来 ─────────────
 * 2026-11-01 18:15 主人给的《交给DSH-记忆系统实施单.md》就是这种链接。
 * 消息体里只有一行 URL，不处理的话门房只能干看着。这里用 drive 接口按 token 下载：
 *   ① 先 batch_query 拿标题（当文件名）
 *   ② 再 /drive/v1/files/<token>/download 取正文
 * 没有权限时飞书会返回 403/404，照实报，不装拿到。
 */
export function feishuFileTokens(text) {
  const out = []
  const re = /https?:\/\/[a-z0-9-]+\.(?:feishu\.cn|larksuite\.com)\/(?:file|docs|drive)\/([A-Za-z0-9]{10,40})/gi
  let m
  while ((m = re.exec(String(text || '')))) out.push(m[1])
  return [...new Set(out)]
}

export async function downloadDriveFile(token, { dir = '' } = {}) {
  if (!token) return { ok: false, error: '缺 file token' }
  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }
  let title = ''
  try {
    const meta = await (await fetch(`${baseUrl()}/drive/v1/metas/batch_query`, {
      method: 'POST', headers: { authorization: `Bearer ${tk}`, 'content-type': 'application/json' },
      body: JSON.stringify({ request_docs: [{ doc_token: token, doc_type: 'file' }], with_url: true }),
    })).json()
    title = meta?.data?.metas?.[0]?.title || ''
  } catch { /* 拿不到标题就用 token 当名字 */ }
  const res = await fetch(`${baseUrl()}/drive/v1/files/${encodeURIComponent(token)}/download`, { headers: { authorization: `Bearer ${tk}` } })
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, token, name: title }
  const buf = Buffer.from(await res.arrayBuffer())
  const { mkdirSync, writeFileSync, appendFileSync } = await import('node:fs')
  const day = new Date().toISOString().slice(0, 10)
  const outDir = dir || join(homedir(), '.dsh', 'world-eye', 'inbox', 'files', day)
  mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
  const clean = safeFileName(title || `feishu-drive-${token}`)
  const f = join(outDir, `${stamp}-${clean}`)
  writeFileSync(f, buf)
  try {
    appendFileSync(join(homedir(), '.dsh', 'world-eye', 'inbox', 'files', 'index.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), token, name: clean, bytes: buf.length, kind: 'drive', path: f }) + '\n', 'utf8')
  } catch { /* 索引写不进去不影响文件 */ }
  return { ok: true, path: f, name: clean, bytes: buf.length, token }
}
