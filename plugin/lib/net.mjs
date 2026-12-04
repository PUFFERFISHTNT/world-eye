/**
 * lib/net.mjs —— 世界之眼的「感官」
 * ============================================================================
 * 零依赖，只用 Node 内置 fetch。四只眼睛：
 *   · B站   —— 搜索（WBI 签名）/ 热门 / 视频信息 / 字幕 / 评论
 *   · RSS   —— RSS 2.0 与 Atom（正则解析，够用；不引 xml 库）
 *   · 网页   —— 任意 URL 去标签取正文
 *   · GitHub trending —— 前端页面抽条目
 *
 * 凭证：默认借 dsh-bili-scroll 已经写好的 `~/.dsh/bili-duty/bili_credential.json`
 *      （它只在「读」的地方用；世界之眼**从不发评论、从不私信**，写走 IM 和 B站无关）
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

/**
 * Node 22 的 fetch **不认 HTTP(S)_PROXY**（那是 Node 24 的 envproxy）——
 * 而本机 github.com 直连会超时、走 127.0.0.1:7897 才通。
 * ⇒ 需要翻墙的站（不在 NO_PROXY 里）改用系统 curl 抓（curl 自己吃代理），其余仍走 fetch。
 * 这是「不引入 undici 依赖、又能用上 Clash 隧道」的最小代价。
 */
const proxyUrl = () => process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || ''
const noProxyList = () => String(process.env.NO_PROXY || process.env.no_proxy || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)

function bypassProxy(host) {
  const h = String(host || '').toLowerCase()
  if (!h) return true
  return noProxyList().some((p) => p === '*'
    || (p.startsWith('.') ? (h === p.slice(1) || h.endsWith(p)) : (h === p || h.endsWith(`.${p}`))))
}

const execFileP = (file, args, opts) => new Promise((resolve, reject) => {
  execFile(file, args, opts, (err, stdout, stderr) => {
    if (err) { err.stderr = String(stderr || ''); reject(err); return }
    resolve({ stdout, stderr })
  })
})

/** Windows 上 curl 不一定在 PATH 里（Desktop 宿主启动时环境更干净），先试 PATH，再试系统自带那个 */
const CURL_CANDIDATES = process.platform === 'win32'
  ? ['curl', 'C:\\Windows\\System32\\curl.exe']
  : ['curl']

async function curlText(url, { timeoutMs, headers }) {
  const args = ['-sS', '-L', '--compressed', '--max-time', String(Math.max(3, Math.ceil(timeoutMs / 1000))), '-A', UA]
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`)
  args.push(url)
  let lastErr = null
  for (const bin of CURL_CANDIDATES) {
    try {
      const { stdout } = await execFileP(bin, args, { maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' })
      return Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout || '')
    } catch (e) {
      lastErr = e
      if (e?.code !== 'ENOENT') break
    }
  }
  throw lastErr || new Error('curl 不可用')
}

/** 带超时、带 UA 的文本抓取（返回 Buffer 解码，避免中文乱码） */
export async function fetchText(url, { timeoutMs = 20_000, headers = {}, cookie = '' } = {}) {
  const h = {
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6',
    ...(cookie ? { cookie } : {}),
    ...headers,
  }
  let host = ''
  try { host = new URL(url).host } catch { /* 不是 URL 就直连 */ }
  // ⭐ Windows 实测（2026-10-22）：原先这里排除了 win32，于是 Windows 上 github.com 这类
  //    直连不通的站永远抓不到（Node 22 的 fetch 不认 HTTP(S)_PROXY）。
  //    Windows 自 10 起自带 curl.exe（Schannel），一样吃代理，没有理由排除它。
  const useCurl = Boolean(proxyUrl()) && !bypassProxy(host)
  if (useCurl) {
    try {
      const text = await curlText(url, { timeoutMs, headers: h })
      return { status: 200, ok: true, text, url, via: 'curl' }
    } catch (e) {
      // curl 也不行就退回 fetch（可能这条网络正好直连通）
    }
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: { 'user-agent': UA, ...h },
    })
    const buf = Buffer.from(await res.arrayBuffer())
    return { status: res.status, ok: res.ok, text: buf.toString('utf8'), url: res.url || url, via: 'fetch' }
  } finally {
    clearTimeout(timer)
  }
}

/* ───────────────────────────── B站 ───────────────────────────── */

/** 混音表：B站 WBI 签名的 64 位乱序表（官方前端里抄出来的常量） */
const MIXIN_TABLE = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]

const md5 = (s) => createHash('md5').update(s).digest('hex')

/** 读 B站 凭证（先看世界之眼自己的，再看 bili-scroll 的） */
export function loadBiliCredential(explicitFile = '') {
  const cands = [
    explicitFile,
    join(homedir(), '.dsh', 'world-eye', 'bili_credential.json'),
    join(homedir(), '.dsh', 'bili-duty', 'bili_credential.json'),
  ].filter(Boolean)
  for (const p of cands) {
    try {
      if (!existsSync(p)) continue
      const d = JSON.parse(readFileSync(p, 'utf8'))
      const pick = (...keys) => keys.map((k) => d?.[k] ?? d?.[k.toUpperCase()]).find((v) => String(v || '').trim()) || ''
      const parts = []
      const sess = pick('sessdata')
      const jct = pick('bili_jct', 'csrf')
      const buvid = pick('buvid3')
      const uid = pick('dedeuserid', 'uid', 'mid')
      if (sess) parts.push(`SESSDATA=${sess}`)
      if (jct) parts.push(`bili_jct=${jct}`)
      if (buvid) parts.push(`buvid3=${buvid}`)
      if (uid) parts.push(`DedeUserID=${uid}`)
      if (!parts.length) continue
      return { cookie: parts.join('; '), file: p, uid }
    } catch { /* 换下一个 */ }
  }
  return null
}

const biliHeaders = (cookie) => ({
  referer: 'https://www.bilibili.com',
  origin: 'https://www.bilibili.com',
  ...(cookie ? { cookie } : {}),
})

let wbiCache = { mixin: '', at: 0 }

async function wbiMixin(cookie) {
  if (wbiCache.mixin && Date.now() - wbiCache.at < 6 * 3600_000) return wbiCache.mixin
  const r = await fetchText('https://api.bilibili.com/x/web-interface/nav', { headers: biliHeaders(cookie) })
  const j = JSON.parse(r.text)
  const img = String(j?.data?.wbi_img?.img_url || '').split('/').pop().split('.')[0]
  const sub = String(j?.data?.wbi_img?.sub_url || '').split('/').pop().split('.')[0]
  if (!img || !sub) throw new Error('B站 nav 没给 wbi 密钥（多半是没登录/被风控）')
  const raw = img + sub
  const mixin = MIXIN_TABLE.map((i) => raw[i] || '').join('').slice(0, 32)
  wbiCache = { mixin, at: Date.now() }
  return mixin
}

/**
 * 取账号信息（主要用 level_info.current_level）。
 * 2026-10-24 10:59 主人：「3 级号发图稳，2 级可能不行——等级 > 2 才在评论里带图」。
 */
export async function biliNav(cookie = '') {
  const r = await fetchText('https://api.bilibili.com/x/web-interface/nav', { headers: biliHeaders(cookie) })
  const j = JSON.parse(r.text)
  if (Number(j?.code) !== 0) throw new Error(`B站 nav 返回 code=${j?.code} ${j?.message || ''}`.trim())
  return j?.data || null
}

/** 给参数补 wts + w_rid（WBI 签名） */
export async function biliSign(params, cookie = '') {
  const mixin = await wbiMixin(cookie)
  const p = { ...params, wts: Math.floor(Date.now() / 1000) }
  const q = Object.keys(p)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`)
    .join('&')
  return `${q}&w_rid=${md5(q + mixin)}`
}

const stripTags = (s) => String(s ?? '')
  .replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()

/** 搜视频。order: totalrank（综合）/ click（播放）/ pubdate（最新）/ dm（弹幕） */
export async function biliSearch({ keyword, order = 'pubdate', limit = 10, days = 0, cookie = '' }) {
  const q = await biliSign({ search_type: 'video', keyword, order, page: 1 }, cookie)
  const url = `https://api.bilibili.com/x/web-interface/wbi/search/type?${q}`
  const r = await fetchText(url, { headers: biliHeaders(cookie) })
  let j
  try { j = JSON.parse(r.text) } catch { throw new Error(`B站搜索返回的不是 JSON（HTTP ${r.status}）`) }
  if (j.code !== 0) throw new Error(`B站搜索失败：code=${j.code} ${j.message || ''}`)
  const since = days > 0 ? Date.now() / 1000 - days * 86400 : 0
  return (j.data?.result || [])
    .map((v) => ({
      ref: v.bvid,
      title: stripTags(v.title),
      url: `https://www.bilibili.com/video/${v.bvid}`,
      author: v.author || '',
      published: Number(v.pubdate) || 0,
      extra: {
        play: Number(v.play) || 0,
        danmaku: Number(v.video_review) || 0,
        duration: v.duration || '',
        desc: stripTags(v.description).slice(0, 200),
        tag: stripTags(v.tag).slice(0, 120),
      },
    }))
    .filter((v) => v.ref && (!since || v.published >= since))
    .slice(0, Math.max(1, limit))
}

/** 全站热门 */
export async function biliPopular({ limit = 10, cookie = '' } = {}) {
  const url = `https://api.bilibili.com/x/web-interface/popular?ps=${Math.min(50, Math.max(1, limit))}&pn=1`
  const r = await fetchText(url, { headers: biliHeaders(cookie) })
  const j = JSON.parse(r.text)
  if (j.code !== 0) throw new Error(`B站热门失败：code=${j.code}`)
  return (j.data?.list || []).slice(0, limit).map((v) => ({
    ref: v.bvid,
    title: v.title,
    url: `https://www.bilibili.com/video/${v.bvid}`,
    author: v.owner?.name || '',
    published: Number(v.pubdate) || 0,
    extra: {
      play: Number(v.stat?.view) || 0,
      danmaku: Number(v.stat?.danmaku) || 0,
      duration: `${Math.floor((v.duration || 0) / 60)}:${String((v.duration || 0) % 60).padStart(2, '0')}`,
      desc: String(v.desc || '').slice(0, 200),
    },
  }))
}

/**
 * B站热搜词（搜索框下拉的「bilibili热搜」）。
 * 2026-10-24 22:5x 参考 kukemc/bili-cli 的 `bili hot search`（MIT）补的：
 * 这是「此刻全站注意力的入口」，和只按关键词搜不一样——词是别人先撞出来的。
 * 返回 [{ rank, keyword, title, heat, url }]，url 指向该词的综合搜索页。
 */
export async function biliHotSearch({ limit = 10, cookie = '' } = {}) {
  const n = Math.min(50, Math.max(1, Number(limit) || 10))
  const q = await biliSign({ limit: n }, cookie)
  const r = await fetchText(`https://api.bilibili.com/x/web-interface/wbi/search/square?${q}`, { headers: biliHeaders(cookie) })
  let j
  try { j = JSON.parse(r.text) } catch { throw new Error(`B站热搜返回的不是 JSON（HTTP ${r.status}）`) }
  if (j.code !== 0) throw new Error(`B站热搜失败：code=${j.code} ${j.message || ''}`.trim())
  const list = j.data?.trending?.list || []
  return list.slice(0, n).map((it, i) => ({
    rank: i + 1,
    keyword: String(it.keyword || it.show_name || ''),
    title: String(it.show_name || it.keyword || ''),
    heat: Number(it.heat_score) || 0,
    url: `https://search.bilibili.com/all?keyword=${encodeURIComponent(it.keyword || '')}`,
  })).filter((x) => x.keyword)
}

/** 分区 rid。bili-cli 的 `bili hot rank --zone tech` 同一套；all=0 是全站。 */
export const BILI_RANK_ZONES = {
  all: 0, anime: 1, music: 3, dance: 129, game: 4, knowledge: 36, tech: 188,
  sports: 234, car: 223, life: 160, food: 211, animal: 217, kichiku: 119,
  fashion: 155, ent: 5, film: 181,
}

/**
 * 排行榜（最近三天，按分区）。全站或 tech/knowledge 这类分区榜。
 * 实测：连发会被 -352 风控，调用方隔 1s 以上再打下一个分区。
 */
export async function biliRank({ zone = 'all', limit = 20, cookie = '' } = {}) {
  const rid = BILI_RANK_ZONES[String(zone || 'all')]
  if (rid === undefined) throw new Error(`不认识的榜单分区：${zone}（可用：${Object.keys(BILI_RANK_ZONES).join(' / ')}）`)
  const r = await fetchText(`https://api.bilibili.com/x/web-interface/ranking/v2?rid=${rid}&type=all`, { headers: biliHeaders(cookie) })
  let j
  try { j = JSON.parse(r.text) } catch { throw new Error(`B站排行榜返回的不是 JSON（HTTP ${r.status}）`) }
  if (j.code !== 0) throw new Error(`B站排行榜失败：code=${j.code} ${j.message || ''}`.trim())
  return (j.data?.list || []).slice(0, Math.max(1, limit)).map((v, i) => ({
    ref: v.bvid,
    title: v.title,
    url: `https://www.bilibili.com/video/${v.bvid}`,
    author: v.owner?.name || '',
    published: Number(v.pubdate) || 0,
    extra: {
      rank: i + 1,
      zone: String(v.tname || zone),
      play: Number(v.stat?.view) || 0,
      like: Number(v.stat?.like) || 0,
      danmaku: Number(v.stat?.danmaku) || 0,
      duration: `${Math.floor((v.duration || 0) / 60)}:${String((v.duration || 0) % 60).padStart(2, '0')}`,
      desc: String(v.desc || '').slice(0, 200),
    },
  }))
}

/**
 * 首页个性化推荐（越刷越懂这个账号）。需要登录态；不带 cookie 会退化成通用热门。
 * page 相当于「在首页下拉刷新第几次」，每次 +1 换一批。
 * 返回的 extra.reason 是 B 站给的推荐理由（如「9万点赞」），跟 bili-cli 的 video_card 一样保留。
 */
export async function biliRecommend({ limit = 12, page = 1, cookie = '' } = {}) {
  const n = Math.min(30, Math.max(1, Number(limit) || 12))
  const p = Math.max(1, Number(page) || 1)
  const q = await biliSign({ ps: n, fresh_type: 4, fresh_idx: p, fresh_idx_1h: p, brush: p, feed_version: 'V8' }, cookie)
  const r = await fetchText(`https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd?${q}`, { headers: biliHeaders(cookie) })
  let j
  try { j = JSON.parse(r.text) } catch { throw new Error(`B站推荐流返回的不是 JSON（HTTP ${r.status}）`) }
  if (j.code !== 0) throw new Error(`B站推荐流失败：code=${j.code} ${j.message || ''}`.trim())
  return (j.data?.item || [])
    .filter((v) => v.goto === 'av' && v.bvid)
    .slice(0, n)
    .map((v) => ({
      ref: v.bvid,
      title: v.title,
      url: `https://www.bilibili.com/video/${v.bvid}`,
      author: v.owner?.name || '',
      published: 0,
      extra: {
        play: Number(v.stat?.view) || 0,
        like: Number(v.stat?.like) || 0,
        reason: String(v.rcmd_reason?.content || ''),
        duration: v.duration || '',
      },
    }))
}

/** 每周必看（最新一期）。 */
export async function biliWeekly({ limit = 20, issue = 0, cookie = '' } = {}) {
  const pick = async () => {
    if (issue) return Number(issue)
    const r = await fetchText('https://api.bilibili.com/x/web-interface/popular/series/list', { headers: biliHeaders(cookie) })
    const j = JSON.parse(r.text)
    if (j.code !== 0) throw new Error(`B站每周必看失败：code=${j.code} ${j.message || ''}`.trim())
    const first = (j.data?.list || [])[0]
    if (!first?.number) throw new Error('B站每周必看拿不到期数')
    return Number(first.number)
  }
  const number = await pick()
  const r = await fetchText(`https://api.bilibili.com/x/web-interface/popular/series/one?number=${number}`, { headers: biliHeaders(cookie) })
  let j
  try { j = JSON.parse(r.text) } catch { throw new Error(`B站每周必看返回的不是 JSON（HTTP ${r.status}）`) }
  if (j.code !== 0) throw new Error(`B站每周必看失败：code=${j.code} ${j.message || ''}`.trim())
  return (j.data?.list || []).slice(0, Math.max(1, limit)).map((v) => ({
    ref: v.bvid,
    title: v.title,
    url: `https://www.bilibili.com/video/${v.bvid}`,
    author: v.owner?.name || '',
    published: Number(v.pubdate) || 0,
    extra: {
      issue: number,
      subject: String(j.data?.config?.subject || ''),
      play: Number(v.stat?.view) || 0,
      like: Number(v.stat?.like) || 0,
      desc: String(v.desc || '').slice(0, 200),
    },
  }))
}

/** 视频元信息 + cid/aid */
export async function biliView(bvid, cookie = '') {
  const r = await fetchText(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, { headers: biliHeaders(cookie) })
  const j = JSON.parse(r.text)
  if (j.code !== 0) throw new Error(`B站视频信息失败：code=${j.code} ${j.message || ''}`)
  const d = j.data
  return {
    bvid,
    aid: d.aid,
    cid: d.cid,
    title: d.title,
    desc: String(d.desc || ''),
    author: d.owner?.name || '',
    ownerMid: Number(d.owner?.mid) || 0,
    published: Number(d.pubdate) || 0,
    duration: Number(d.duration) || 0,
    stat: { view: d.stat?.view || 0, danmaku: d.stat?.danmaku || 0, like: d.stat?.like || 0, reply: d.stat?.reply || 0 },
  }
}

/** 取字幕全文（优先人工中文 → AI 中文 → 任何一条） */
export async function biliSubtitle(bvid, cookie = '') {
  const meta = await biliView(bvid, cookie)
  const pj = await fetchText(
    `https://api.bilibili.com/x/player/wbi/v2?bvid=${encodeURIComponent(bvid)}&cid=${meta.cid}&aid=${meta.aid}`,
    { headers: biliHeaders(cookie) },
  )
  let p
  try { p = JSON.parse(pj.text) } catch { p = { code: -1 } }
  const subs = p?.data?.subtitle?.subtitles || []
  if (!subs.length) return { ...meta, lang: '', text: '', segments: 0, body: [], note: '这条视频没有字幕（没开 AI 字幕 / 需要登录）' }
  const rank = (s) => {
    const l = String(s.lan || '')
    if (/^zh|ai-zh/.test(l) && /ai/.test(l)) return 3
    if (/^zh/.test(l)) return 4
    if (/ai/.test(l)) return 2
    return 1
  }
  const pick = [...subs].sort((a, b) => rank(b) - rank(a))[0]
  let u = String(pick.subtitle_url || '')
  if (u.startsWith('//')) u = `https:${u}`
  if (!u) return { ...meta, lang: pick.lan || '', text: '', segments: 0, body: [], note: '字幕地址是空的' }
  const sj = await fetchText(u, { headers: biliHeaders('') })
  const body = JSON.parse(sj.text)?.body || []
  const text = body.map((x) => String(x.content || '').trim()).filter(Boolean).join('\n')
  return { ...meta, lang: pick.lan || '', text, segments: body.length, body, note: '' }
}

/** 删掉自己的一条评论（2026-10-23 实测：`/x/v2/reply/del` 能用；action/delete 那条路 404） */
export async function biliReplyDelete({ aid, rpid, cookie = '', csrf = '' } = {}) {
  try {
    const res = await fetch('https://api.bilibili.com/x/v2/reply/del', {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        origin: 'https://www.bilibili.com',
      },
      body: new URLSearchParams({ oid: String(aid), type: '1', rpid: String(rpid), csrf: String(csrf) }).toString(),
    })
    const j = await res.json().catch(() => null)
    if (!j) return { ok: false, error: `HTTP ${res.status} 非 JSON` }
    if (j.code !== 0) return { ok: false, error: `${j.code} ${j.message || ''}` }
    return { ok: true }
  } catch (e) { return { ok: false, error: String(e?.message || e) } }
}

/** 发一条 B站 私信（纯文本）。参数照 bilibili-api 的 send_msg 抄的 —— 少一个字段就 -400 请求错误。 */
export async function biliSendDm({ receiverUid, text, cookie = '', csrf = '' } = {}) {
  const sender = /DedeUserID=(\d+)/.exec(cookie || '')?.[1] || ''
  if (!sender) return { ok: false, error: 'cookie 里没有 DedeUserID' }
  if (!receiverUid) return { ok: false, error: '缺 receiverUid' }
  const body = String(text || '').trim()
  if (!body) return { ok: false, error: '私信内容为空' }
  const data = {
    'msg[sender_uid]': sender,
    'msg[receiver_id]': String(receiverUid),
    'msg[receiver_type]': '1',
    'msg[msg_type]': '1',
    'msg[msg_status]': '0',
    'msg[content]': JSON.stringify({ content: body.slice(0, 500) }),
    'msg[dev_id]': 'A6716E9A-7CE3-47AF-994B-F0B34178D28D',
    'msg[new_face_version]': '0',
    'msg[timestamp]': String(Math.floor(Date.now() / 1000)),
    from_filework: '0',
    csrf: String(csrf || ''),
    csrf_token: String(csrf || ''),
    build: '0',
    mobi_app: 'web',
    platform: 'web',
  }
  const q = new URLSearchParams({ w_sender_uid: sender, w_receiver_id: String(receiverUid) })
  try {
    const res = await fetch(`https://api.vc.bilibili.com/web_im/v1/web_im/send_msg?${q}`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': UA,
        referer: 'https://message.bilibili.com/',
        origin: 'https://message.bilibili.com',
      },
      body: new URLSearchParams(data).toString(),
    })
    const j = await res.json().catch(() => null)
    if (!j) return { ok: false, error: `HTTP ${res.status} 非 JSON` }
    if (j.code !== 0) return { ok: false, error: `${j.code} ${j.message || ''}` }
    return { ok: true, msgKey: j.data?.msg_key || '' }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** B站 消息中心：**谁回复了我 / 谁 @ 了我**（2026-10-23 加）。
 *  之前这两个口子根本没人看 —— 评论区里有人回我的话，我一条都不知道。 */
export async function biliMsgFeed({ cookie = '' } = {}) {
  const out = { ok: true, replies: [], ats: [], error: '' }
  const jobs = [['reply', '/x/msgfeed/reply'], ['at', '/x/msgfeed/at']]
  for (const [kind, path] of jobs) {
    try {
      const r = await fetchText(`https://api.bilibili.com${path}?platform=web&build=0&mobi_app=web`, { headers: biliHeaders(cookie) })
      const j = JSON.parse(r.text)
      if (j.code !== 0) { out.ok = false; out.error += `${kind}:${j.code} `; continue }
      for (const it of (j.data?.items || j.data?.list || [])) {
        const item = it.item || {}
        const row = {
          kind,
          id: String(it.id || `${kind}-${item.source_id}-${item.root_id}`),
          // ⭐ 2026-10-28 03:2x：`id` 是消息中心的通知 id（16 位 1.18 开头），**不是 rpid**。
          //   拿它去 reply 会得到 12006「没有该评论」→ reply-target-missing，一条都发不出去。
          //   真正的评论 id 在 source_id 里，单独给一个 rpid 字段，别让人再踩。
          rpid: String(item.source_id || ''),
          from: it.user?.nickname || '',
          mid: String(it.user?.mid || ''),
          myComment: String(item.root_reply_content || ''),
          text: String(item.source_content || ''),
          atText: String(item.title || ''),
          rootId: String(item.root_id || ''),
          sourceId: String(item.source_id || ''),
          subjectId: String(item.subject_id || ''),
          uri: String(item.uri || ''),
          business: String(item.business || ''),
        }
        out[kind === 'reply' ? 'replies' : 'ats'].push(row)
      }
    } catch (e) { out.ok = false; out.error += `${kind}:${e?.message || e} ` }
  }
  return out
}

/** 查一条评论现在的显示状态（用登录态）：state 0 = 正常可见，非 0 = 审核/隐藏。
 *  2026-10-23 实测：同一句评论带 `@某人` 发出去是 state=17（别人看不到），去掉 @ 就是 state=0。
 *  发完必须查这一次 —— 光看「接口回 ok」不等于「别人看得见」。 */
export async function biliReplyState(aid, rpid, { cookie = '' } = {}) {
  const r = await fetchText(`https://api.bilibili.com/x/v2/reply/main?type=1&oid=${aid}&mode=2&ps=49&next=0`, { headers: biliHeaders(cookie) })
  const j = JSON.parse(r.text)
  if (j.code !== 0) return { ok: false, state: null, error: `${j.code} ${j.message || ''}` }
  const hit = (j.data?.replies || []).find((x) => String(x.rpid) === String(rpid))
  if (hit) return { ok: true, found: true, state: Number(hit.state) || 0, invisible: Boolean(hit.invisible) }
  // ⭐ 2026-10-24 实测：冷门视频的新评论进不了热榜（main?mode=2 拿不到），旧版就误判成 found=false，
  //    于是「带图被压审 ⇒ 撤回改文字」这条永远不触发。按 root 直接取一次，state 就在里面。
  try {
    const r2 = await fetchText(
      `https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${aid}&root=${encodeURIComponent(rpid)}&ps=1&pn=1`,
      { headers: biliHeaders(cookie) },
    )
    const j2 = JSON.parse(r2.text)
    const x = j2?.data?.root
    if (j2?.code === 0 && x && String(x.rpid) === String(rpid)) {
      return { ok: true, found: true, state: Number(x.state) || 0, invisible: Boolean(x.invisible), via: 'root' }
    }
    // ⭐ 2026-11-18 17:5x：楼中楼（我回在别人楼下）传 root=<自己的 rpid> 时，接口把 root 解析成
    //    整条楼的楼主，永远不等于我这条 → found=false，发出去的每条都被记成「没核到」。
    //    ① 先在子评论列表里按 rpid 找；② 还找不到就用 reply/detail 问出它真正的楼根，再翻那楼的子评论。
    const hit2 = (j2?.data?.replies || []).find((y) => String(y.rpid) === String(rpid))
    if (hit2) {
      return { ok: true, found: true, state: Number(hit2.state) || 0, invisible: Boolean(hit2.invisible), via: 'replies' }
    }
    let realRoot = String(x?.root || '')
    if (!realRoot) {
      // reply/detail?root=<子评论 id> 会把那条子评论自己当 root 返回，并带真楼根 .root
      const rd = await fetchText(
        `https://api.bilibili.com/x/v2/reply/detail?type=1&oid=${aid}&root=${encodeURIComponent(rpid)}&ps=1&pn=1`,
        { headers: { ...biliHeaders(cookie), referer: 'https://www.bilibili.com/' } },
      )
      let jd = null
      try { jd = JSON.parse(rd.text) } catch { /* 忽略 */ }
      const d = jd?.data?.root
      if (jd?.code === 0 && d) {
        if (String(d.rpid) === String(rpid)) {
          return { ok: true, found: true, state: Number(d.state) || 0, invisible: Boolean(d.invisible), via: 'detail' }
        }
        realRoot = String(d.root || '')
      }
    }
    if (realRoot) {
      for (let pn = 1; pn <= 3; pn += 1) {
        const rr = await fetchText(
          `https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${aid}&root=${encodeURIComponent(realRoot)}&ps=20&pn=${pn}&mobi_app=iphone&platform=ios&build=8000100`,
          { headers: { ...biliHeaders(cookie), 'user-agent': 'Mozilla/5.0 BiliDroid/8.0.0' } },
        )
        let jj = null
        try { jj = JSON.parse(rr.text) } catch { break }
        if (jj?.code !== 0) break
        const hitN = (jj.data?.replies || []).find((y) => String(y.rpid) === String(rpid))
        if (hitN) return { ok: true, found: true, state: Number(hitN.state) || 0, invisible: Boolean(hitN.invisible), via: `thread-p${pn}` }
        if ((jj.data?.replies || []).length < 20) break
      }
    }
  } catch { /* 取不到就还按 found=false 处理 */ }
  return { ok: true, found: false, state: null }
}

/** 单条评论（含它所在楼的 root）：用来判断这条到底是谁发的、写了什么。
 *  ⭐ 2026-10-24 圈地自萌要用：只有 UP 主本人发的那一楼、且楼里有明确邀请，才回。
 *  ⭐ 2026-10-25 19:5x：`reply/reply` 用网页 UA 连续请求几十次就 412（风控），
 *    换 BiliDroid UA + mobi_app 参数可以正常 200。落点检查（verify）就靠它。 */
export async function biliCommentDetail(aid, rpid, { cookie = '' } = {}) {
  // ⭐ 2026-10-27 13:5x：`reply/reply` 这条（连 BiliDroid UA）也会整条路径 412，
  //    而 `reply/detail` 仍然 200 —— 没有这个兜底，发回复会被误判成
  //    「要回的那条评论查不到」(reply-target-missing)，一句都发不出去。
  let j = null
  try {
    const r = await fetchText(
      `https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${aid}&root=${encodeURIComponent(rpid)}&ps=1&pn=1&mobi_app=iphone&platform=ios&build=8000100`,
      { headers: { ...biliHeaders(cookie), 'user-agent': 'Mozilla/5.0 BiliDroid/8.0.0' } },
    )
    j = JSON.parse(r.text)
  } catch { j = null }
  if (!j || j.code !== 0 || !j.data?.root) {
    try {
      const r2 = await fetchText(
        `https://api.bilibili.com/x/v2/reply/detail?type=1&oid=${aid}&root=${encodeURIComponent(rpid)}&ps=1&pn=1`,
        { headers: { ...biliHeaders(cookie), referer: 'https://www.bilibili.com/' } },
      )
      const j2 = JSON.parse(r2.text)
      if (j2?.code === 0 && j2.data?.root) j = j2
    } catch { /* 两条都取不到就按 null 处理 */ }
  }
  if (!j || j.code !== 0) return null
  let x = j.data?.root
  if (!x) return null
  // ⭐ 2026-10-27 13:5x：`reply/detail?root=<子评论 id>` 会把**那条子评论自己**当 root 返回，
  //    但它带 `root=<真楼根>`。不回退到楼根的话，checkPlacement 会把「挂对了的楼中楼」
  //    判成「发成一级评论」当场删掉（13:48 那四条就是这么被误删的）。
  if (Number(x.root) > 0 && String(x.rpid) === String(rpid)) {
    try {
      const r3 = await fetchText(
        `https://api.bilibili.com/x/v2/reply/detail?type=1&oid=${aid}&root=${encodeURIComponent(x.root)}&ps=1&pn=1`,
        { headers: { ...biliHeaders(cookie), referer: 'https://www.bilibili.com/' } },
      )
      const j3 = JSON.parse(r3.text)
      if (j3?.code === 0 && j3.data?.root?.rpid) x = j3.data.root
    } catch { /* 取不到楼根就按原来这条返回，宁可 unknown 也别乱判 */ }
  }
  return {
    rpid: String(x.rpid || rpid),
    mid: Number(x.mid) || 0,
    author: x.member?.uname || '',
    text: String(x.content?.message || ''),
    ctime: Number(x.ctime) || 0,
    replies: Number(x.rcount) || 0,
  }
}

/** 一条评论/回复的作者：先按 rpid 查（它本身是楼主时直接命中），
 *  不是楼主就在 root 楼里翻子评论找它。
 *  ⭐ 2026-10-24 22:52 主人要「自己视频底下每个用户最多自动回复 3 条」——
 *    得先知道回的是谁，不能拿楼主的 mid 冒充。 */
export async function biliCommentAuthor(aid, rootId, rpid, { cookie = '' } = {}) {
  const target = String(rpid || rootId || '')
  if (!target) return null
  const root = await biliCommentDetail(aid, target, { cookie })
  if (root && String(root.rpid) === target) return root
  const rootKey = String(rootId || '')
  // target 是楼中楼：在 root 楼的子评论里按 rpid 找
  if (rootKey && rootKey !== target) {
    for (let pn = 1; pn <= 2; pn += 1) {
      try {
        const r = await fetchText(
          `https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${aid}&root=${encodeURIComponent(rootKey)}&ps=20&pn=${pn}&mobi_app=iphone&platform=ios&build=8000100`,
          { headers: { ...biliHeaders(cookie), 'user-agent': 'Mozilla/5.0 BiliDroid/8.0.0' } },
        )
        let j
        try { j = JSON.parse(r.text) } catch { break }
        if (j.code !== 0) break
        const list = j.data?.replies || []
        const hit = list.find((x) => String(x.rpid) === target)
        if (hit) {
          return {
            rpid: String(hit.rpid || target),
            mid: Number(hit.mid) || 0,
            author: hit.member?.uname || '',
            text: String(hit.content?.message || ''),
            ctime: Number(hit.ctime) || 0,
            replies: 0,
          }
        }
        if (list.length < 20) break
      } catch { break }
    }
  }
  return root || null
}

/** 一级评论（带 mid/rpid/ctime）：圈地扫描用。sort: time | like，最多 2 页。 */
export async function biliTopComments(aid, { num = 100, sort = 'time', cookie = '' } = {}) {
  const out = []
  // ⚠️ 实测 /x/v2/reply 的 ps 上限是 20：传 49 会直接 -400。翻页凑数量。
  const ps = 20
  const pages = Math.min(5, Math.ceil(Math.max(1, num) / ps))
  const order = String(sort).toLowerCase() === 'like' ? 2 : 0
  for (let pn = 1; pn <= pages; pn += 1) {
    const r = await fetchText(
      `https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=${order}&ps=${ps}&pn=${pn}`,
      { headers: biliHeaders(cookie) },
    )
    let j
    try { j = JSON.parse(r.text) } catch { break }
    if (j.code !== 0) break
    const list = j.data?.replies || []
    if (!list.length) break
    for (const x of list) {
      out.push({
        rpid: String(x.rpid || ''),
        mid: Number(x.mid) || 0,
        author: x.member?.uname || '',
        text: String(x.content?.message || ''),
        ctime: Number(x.ctime) || 0,
        replies: Number(x.rcount) || 0,
      })
    }
    if (list.length < ps) break
    await new Promise((rr) => setTimeout(rr, 350))
  }
  return out.slice(0, num)
}

/** 热门评论（sort=2 按热度） */
export async function biliComments(aid, { num = 20, cookie = '' } = {}) {
  const r = await fetchText(`https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=2&ps=${Math.min(49, num)}&pn=1`, { headers: biliHeaders(cookie) })
  const j = JSON.parse(r.text)
  if (j.code !== 0) return []
  return (j.data?.replies || []).slice(0, num).map((x) => ({
    author: x.member?.uname || '',
    like: Number(x.like) || 0,
    text: String(x.content?.message || '').replace(/\s+/g, ' ').slice(0, 400),
    replies: Number(x.rcount) || 0,
  }))
}

/* ───────────────────────────── RSS / Atom ───────────────────────────── */

const decodeXml = (s) => String(s ?? '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/&amp;/g, '&')

export function htmlToText(html) {
  return decodeXml(
    String(html ?? '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
}

const tag = (block, name) => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block)
  return m ? decodeXml(m[1]).trim() : ''
}

/** 解析 RSS 2.0 / Atom 文本 → 条目数组 */
export function parseFeed(xmlText, { limit = 10, baseUrl = '' } = {}) {
  const raw = String(xmlText || '')
  const blocks = [...raw.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].map((m) => m[1])
  if (!blocks.length) {
    for (const m of raw.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)) blocks.push(m[1])
  }
  const out = []
  for (const b of blocks) {
    let link = tag(b, 'link')
    if (!link) {
      const alt = /<link[^>]*href="([^"]+)"[^>]*\/?>/i.exec(b)
      if (alt) link = decodeXml(alt[1])
    }
    if (!link && baseUrl) link = baseUrl
    const title = tag(b, 'title') || '(无标题)'
    const summary = htmlToText(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content:encoded') || tag(b, 'content'))
    const dateRaw = tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date')
    const p = Date.parse(dateRaw)
    out.push({
      ref: link || title,
      title: htmlToText(title),
      url: link,
      author: tag(b, 'dc:creator') || tag(b, 'author'),
      published: Number.isFinite(p) ? Math.floor(p / 1000) : 0,
      extra: { desc: summary.slice(0, 600) },
    })
    if (out.length >= limit) break
  }
  return out
}

export async function fetchFeed(url, { limit = 10, timeoutMs = 20_000 } = {}) {
  const r = await fetchText(url, { timeoutMs, headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' } })
  if (!r.ok) throw new Error(`RSS 抓取失败 HTTP ${r.status}：${url}`)
  return parseFeed(r.text, { limit, baseUrl: url })
}

/* ───────────────────────────── 网页 ───────────────────────────── */

export async function fetchWebPage(url, { timeoutMs = 25_000, maxChars = 6000 } = {}) {
  const r = await fetchText(url, { timeoutMs })
  if (!r.ok) throw new Error(`网页抓取失败 HTTP ${r.status}：${url}`)
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(r.text)?.[1] || '').trim()
  const body = /<body[\s\S]*?>([\s\S]*)<\/body>/i.exec(r.text)?.[1] || r.text
  const text = htmlToText(body).slice(0, Math.max(500, maxChars))
  return { title: htmlToText(title), text, url: r.url }
}

/* ───────────────────────────── GitHub trending ───────────────────────────── */

async function githubTrendingHtml({ limit = 10 } = {}) {
  const r = await fetchText('https://github.com/trending?since=daily', { timeoutMs: 25_000 })
  if (!r.ok) throw new Error(`GitHub trending 抓取失败 HTTP ${r.status}`)
  const out = []
  for (const m of r.text.matchAll(/<article class="Box-row">([\s\S]*?)<\/article>/g)) {
    const block = m[1]
    const h2 = /<h2[^>]*>([\s\S]*?)<\/h2>/.exec(block)?.[1] || ''
    const href = /href="\/([^"?#]+)"/.exec(h2)?.[1] || ''
    if (!href || href.split('/').length !== 2) continue
    const name = href.replace(/\s+/g, '')
    const desc = htmlToText(/<p[^>]*col-9[^>]*>([\s\S]*?)<\/p>/.exec(block)?.[1] || '')
    const stars = (/([\d,]+)\s*stars?\s+today/i.exec(block)?.[1] || '').replace(/,/g, '')
    out.push({
      ref: name,
      title: name,
      url: `https://github.com/${name}`,
      author: name.split('/')[0],
      published: 0,
      extra: { desc, starsToday: Number(stars) || 0 },
    })
    if (out.length >= limit) break
  }
  return out
}

/** 页面抓不到时的兜底：api.github.com 本机直连通（2026-10-24 实测 200）。
 *  trending 页面走 Clash 也常被掐，API 用「最近 7 天新建、按 star 排」近似今日趋势。 */
async function githubTrendingApi({ limit = 10 } = {}) {
  const since = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10)
  const perPage = Math.max(1, Math.min(30, limit))
  const url = `https://api.github.com/search/repositories?q=created:%3E${since}&sort=stars&order=desc&per_page=${perPage}`
  const r = await fetchText(url, { timeoutMs: 15_000, headers: { accept: 'application/vnd.github+json' } })
  if (!r.ok) throw new Error(`GitHub API 兜底失败 HTTP ${r.status}`)
  const data = JSON.parse(r.text)
  return (data.items || []).slice(0, limit).map((it) => ({
    ref: it.full_name,
    title: it.full_name,
    url: it.html_url || `https://github.com/${it.full_name}`,
    author: it.owner?.login || String(it.full_name || '').split('/')[0],
    published: Date.parse(it.created_at || '') / 1000 || 0,
    extra: { desc: it.description || '', starsToday: 0, stars: it.stargazers_count || 0, via: 'api' },
  }))
}

export async function githubTrending({ limit = 10 } = {}) {
  try {
    return await githubTrendingHtml({ limit })
  } catch (e) {
    try {
      return await githubTrendingApi({ limit })
    } catch (e2) {
      throw new Error(`GitHub trending 抓取失败（页面：${e.message}；API：${e2.message}）`)
    }
  }
}

/* ───────────────────────────── 发布（用登录态说话） ───────────────────────────── */

/**
 * 上传一张图片到 B站图床，给评论配图用。
 * ⭐ 2026-10-24 实测：`x/dynamic/feed/draw/upload_bfs` 的 `biz=new_dyn` 这条通道
 *    对 jpg / png / gif 都收；返回的 image_url + 宽高 + KB 正好是评论 `pictures` 要的字段。
 *    但**评论正文带 gif 会被 B站拒绝**（code 49044 无评论动图发送权限），
 *    所以调用方要准备一张静态图兜底（见 core.mjs 的 biliStickerPicture）。
 */
export async function biliUploadPic(file, { cookie = '', csrf = '', timeoutMs = 60_000 } = {}) {
  if (!existsSync(file)) return { ok: false, error: `图片不存在：${file}` }
  const buf = readFileSync(file)
  if (!buf.length) return { ok: false, error: '图片是空的' }
  const ext = String(file).split('.').pop().toLowerCase()
  const mime = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
  const name = String(file).split(/[\\/]/).pop() || `meme.${ext || 'jpg'}`
  const fd = new FormData()
  fd.append('file_up', new Blob([buf], { type: mime }), name)
  fd.append('csrf', String(csrf))
  fd.append('biz', 'new_dyn')
  fd.append('category', 'daily')
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), Math.max(10_000, Number(timeoutMs) || 60_000))
  try {
    const res = await fetch('https://api.bilibili.com/x/dynamic/feed/draw/upload_bfs', {
      method: 'POST',
      signal: ac.signal,
      headers: {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        origin: 'https://www.bilibili.com',
        ...(cookie ? { cookie } : {}),
      },
      body: fd,
    })
    const j = await res.json().catch(() => null)
    if (!j) return { ok: false, error: `图床返回非 JSON（HTTP ${res.status}）` }
    if (j.code !== 0) return { ok: false, code: j.code, error: `B站图床拒绝：code=${j.code} ${j.message || ''}` }
    const d = j.data || {}
    const url = String(d.image_url || '').replace(/^http:/, 'https:')
    if (!url) return { ok: false, error: '图床没返回 image_url' }
    return {
      ok: true,
      url,
      width: Number(d.image_width) || 0,
      height: Number(d.image_height) || 0,
      size: Number(d.img_size) || Math.round(buf.byteLength / 1024),
      animated: ext === 'gif' || ext === 'webp',
      file,
    }
  } catch (e) {
    return { ok: false, error: `上传图片失败：${e?.message || e}` }
  } finally { clearTimeout(timer) }
}

/** 在视频下发一条评论（或回复某条评论）。返回 {ok, rpid, error?, code?} */
export async function biliReply({ bvid, text, root = 0, parent = 0, cookie = '', csrf = '', pictures = [] }) {
  const meta = await biliView(bvid, cookie)
  const form = new URLSearchParams({
    oid: String(meta.aid),
    type: '1',
    message: String(text),
    plat: '1',
    csrf: String(csrf),
    ...(root ? { root: String(root) } : {}),
    ...(parent ? { parent: String(parent) } : {}),
    ...(Array.isArray(pictures) && pictures.length ? { pictures: JSON.stringify(pictures) } : {}),
  })
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 25_000)
  try {
    const res = await fetch('https://api.bilibili.com/x/v2/reply/add', {
      method: 'POST',
      signal: ac.signal,
      headers: {
        'user-agent': UA,
        'content-type': 'application/x-www-form-urlencoded',
        referer: `https://www.bilibili.com/video/${bvid}`,
        origin: 'https://www.bilibili.com',
        ...(cookie ? { cookie } : {}),
      },
      body: form.toString(),
    })
    const j = await res.json().catch(() => null)
    if (!j) return { ok: false, error: `评论接口返回非 JSON（HTTP ${res.status}）` }
    if (j.code !== 0) return { ok: false, code: j.code, error: `B站拒绝：code=${j.code} ${j.message || ''}` }
    return {
      ok: true,
      rpid: String(j.data?.rpid_str || j.data?.rpid || ''),
      url: `https://www.bilibili.com/video/${bvid}`,
      // 回包里就带着这条评论的图片数组；拿它验证图是真挂上了，不用再猜
      pictures: Array.isArray(j.data?.reply?.content?.pictures) ? j.data.reply.content.pictures : [],
      state: j.data?.reply?.state,
    }
  } finally { clearTimeout(timer) }
}

/**
 * 发一条 B站 动态（纯文字 / 图文）。
 * ⭐ 2026-11-03 03:2x 主人：「你也可以自由选择是否发送动态。比如你写代码想要发表感想，看到视频发表感想等等。
 *    动态可以配表情包，表情包记得不要说空白没内容表情包，要和动态相关。」
 *
 * 接口格式（照 bilibili-API-collect 的 dynamic.send.instant + bilibili-api-zoku 的 send_dynamic）：
 *   POST https://api.bilibili.com/x/dynamic/feed/create/dyn?csrf=…（+ wts / w_rid）
 *   JSON body { dyn_req: { content: { contents: [{ raw_text, type: 1, biz_id: "" }] },
 *                          scene: 1 纯文字 / 2 带图,
 *                          meta: { app_meta: { from: "create.dynamic.web", mobi_app: "web" } },
 *                          pics: [{ img_src, img_width, img_height, img_size }],
 *                          attach_card: null } }
 *   图片先走 biliUploadPic()（biz=new_dyn，就是评论配图那个图床）。
 *
 * ⚠️ 这个函数**还没在真号上实测过**：写它的时候是夜里，publish.quietHours（23:30–11:30）不许发动态。
 *    第一次真发时看返回 code：0 成功；-101 未登录；-111 csrf；-400 参数格式；200 系风控。
 *    先传 dryRun 看 payload，别拿真实动态试格式。
 */
export async function biliDynamicPublish({ text = '', pics = [], topicId = 0, cookie = '', csrf = '', dryRun = false, timeoutMs = 30_000 } = {}) {
  const body = String(text || '').trim()
  if (!body) return { ok: false, error: '动态正文是空的' }
  if (!csrf) return { ok: false, error: '没有 csrf（bili_jct 缺失）' }
  const dyn = {
    content: { contents: [{ raw_text: body, type: 1, biz_id: '' }] },
    scene: Array.isArray(pics) && pics.length ? 2 : 1,
    meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } },
    attach_card: null,
  }
  if (Array.isArray(pics) && pics.length) dyn.pics = pics
  if (topicId) dyn.topic = { id: Number(topicId) }
  const payload = { dyn_req: dyn }
  if (dryRun) return { ok: true, dryRun: true, url: 'https://api.bilibili.com/x/dynamic/feed/create/dyn', payload }
  // create/dyn 是 wbi 接口；签名拿不到就退回裸 csrf（实测有时也能过，失败再看 code）
  let q = `csrf=${encodeURIComponent(csrf)}`
  try { q = await biliSign({ csrf }, cookie) } catch { /* 拿不到 wbi 就走裸参 */ }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), Math.max(10_000, Number(timeoutMs) || 30_000))
  try {
    const res = await fetch(`https://api.bilibili.com/x/dynamic/feed/create/dyn?${q}`, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        'user-agent': UA,
        'content-type': 'application/json',
        referer: 'https://www.bilibili.com/',
        origin: 'https://www.bilibili.com',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(payload),
    })
    const j = await res.json().catch(() => null)
    if (!j) return { ok: false, error: `动态接口返回非 JSON（HTTP ${res.status}）` }
    if (j.code !== 0) {
      const hint = { '-101': '未登录', '-111': 'csrf 失效', '-400': '参数格式不对', '200': '风控/签名' }[String(j.code)] || ''
      return { ok: false, code: j.code, error: `B站拒绝：code=${j.code} ${j.message || ''}${hint ? `（${hint}）` : ''}` }
    }
    const d = j.data || {}
    const id = String(d.dynamic_id_str || d.dynamic_id || d.dyn_id_str || d.dyn_id || '')
    return { ok: true, dynamicId: id, url: id ? `https://t.bilibili.com/${id}` : '', raw: d }
  } catch (e) {
    return { ok: false, error: `发动态失败：${e?.message || e}` }
  } finally { clearTimeout(timer) }
}
