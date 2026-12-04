/**
 * lib/bili-read.mjs —— 刷 B站 要用的那套「看得见」的功能，全部搬进世界之眼
 * ============================================================================
 * 主人 2026-10-29 18:13：「把B站的工具接口功能全部迁移到世界之眼插件里面……全量替代原来的
 * 刷B站插件。做完就可以把刷B站插件关掉了。」
 * 2026-11-01 19:43 又提了一次。
 *
 * 以前这些挂在 dsh-bili-scroll-local 的 bili_* 工具上（bili_search / bili_subtitle /
 * bili_comments / bili_frames / bili_deep / bili_send_message / bili_run）。关掉那个插件，
 * 醒来那一轮就没有工具能搜片、读字幕、翻评论、看封面了。这个文件把它们接到世界之眼：
 *
 *   search      关键词搜视频（排序/条数）
 *   video       单条详情（含封面、完整统计、分P）
 *   comments    热门评论
 *   transcript  带时间戳的字幕段落（长视频分页，就是原来的 bili_deep）
 *   cover       下载封面到本地，返回路径（给 read_image 看）
 *   feed        刷一轮的候选池：推荐流 + 热门 + 排行榜 + 每周必看（+ 可选关键词搜索）
 *   dm          B站 私信（≤500 字，不能发给自己）
 *   status      登录态 / 今天看了多少 / 额度
 *
 * 铁律：只读函数不写任何东西；dm 是唯一写动作，且必须显式调用。
 * ============================================================================
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as net from './net.mjs'
import { credential } from './bili.mjs'
import * as watch from './bili-watch.mjs'

const HOME = () => process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const cookieOf = () => net.loadBiliCredential()?.cookie || ''
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36'

const mmss = (sec) => {
  const n = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

/** 关键词搜视频。order: totalrank / click / pubdate / dm */
export async function search({ keyword = '', num = 10, order = 'totalrank' } = {}) {
  const kw = String(keyword || '').trim()
  if (!kw) return { ok: false, error: '要给一个关键词' }
  try {
    const items = await net.biliSearch({
      keyword: kw,
      order: String(order || 'totalrank'),
      limit: Math.max(1, Math.min(Number(num) || 10, 50)),
      cookie: cookieOf(),
    })
    return {
      ok: true, keyword: kw, order, count: items.length,
      items: items.map((x) => ({
        bvid: x.ref, title: x.title, author: x.author, url: x.url,
        play: x.extra?.play ?? null, danmaku: x.extra?.danmaku ?? null,
        duration: x.extra?.duration || '', desc: x.extra?.desc || '',
        published: x.published ? new Date(x.published * 1000).toISOString() : '',
      })),
    }
  } catch (e) { return { ok: false, error: String(e?.message || e) } }
}

/** 单条视频详情（封面/统计/分P/简介） */
export async function video({ bvid = '' } = {}) {
  const bv = String(bvid || '').trim().replace(/^bv/i, 'BV')
  if (!/^BV[0-9A-Za-z]{10}$/.test(bv)) return { ok: false, error: '要一个合法的 BV 号' }
  try {
    const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bv}`, {
      headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: cookieOf() },
      signal: AbortSignal.timeout(15_000),
    })
    const j = await r.json().catch(() => null)
    if (!j || j.code !== 0) return { ok: false, error: `${j?.code ?? r.status} ${j?.message || ''}`.trim() }
    const d = j.data || {}
    const s = d.stat || {}
    return {
      ok: true, bvid: bv, aid: d.aid, cid: d.cid, title: d.title, desc: String(d.desc || ''),
      author: d.owner?.name || '', ownerMid: d.owner?.mid || 0,
      cover: d.pic || '', url: `https://www.bilibili.com/video/${bv}`,
      published: d.pubdate ? new Date(d.pubdate * 1000).toISOString() : '',
      duration: d.duration || 0, durationText: mmss(d.duration),
      stat: { view: s.view, danmaku: s.danmaku, reply: s.reply, like: s.like, coin: s.coin, favorite: s.favorite, share: s.share },
      pages: (d.pages || []).map((p) => ({ cid: p.cid, page: p.page, part: p.part, duration: p.duration })),
      tags: (d.tname ? [d.tname] : []).concat(Array.isArray(d.tags) ? d.tags : []).slice(0, 12),
    }
  } catch (e) { return { ok: false, error: String(e?.message || e) } }
}

/** 热门评论 */
export async function comments({ bvid = '', num = 20 } = {}) {
  const bv = String(bvid || '').trim().replace(/^bv/i, 'BV')
  if (!/^BV[0-9A-Za-z]{10}$/.test(bv)) return { ok: false, error: '要一个合法的 BV 号' }
  try {
    const meta = await net.biliView(bv, cookieOf())
    const list = await net.biliComments(meta.aid, { num: Math.max(1, Math.min(Number(num) || 20, 100)), cookie: cookieOf() })
    return { ok: true, bvid: bv, aid: meta.aid, title: meta.title, count: list.length, comments: list }
  } catch (e) { return { ok: false, error: String(e?.message || e) } }
}

/**
 * 带时间戳的字幕段落（长视频分页）。返回 { chunks:[{start,end,ts,link,text}], total, offset, limit }
 * 和原来的 bili_deep 一样：每段一个可跳转链接。
 */
export async function transcript({ bvid = '', chunkSeconds = 300, offset = 0, limit = 20 } = {}) {
  const bv = String(bvid || '').trim().replace(/^bv/i, 'BV')
  if (!/^BV[0-9A-Za-z]{10}$/.test(bv)) return { ok: false, error: '要一个合法的 BV 号' }
  try {
    const sub = await net.biliSubtitle(bv, cookieOf())
    const body = Array.isArray(sub.body) ? sub.body : []
    if (!body.length) {
      return {
        ok: true, bvid: bv, title: sub.title, duration: sub.duration, durationText: mmss(sub.duration),
        lang: sub.lang, total: 0, chunks: [], note: sub.note || '没有字幕（没开 AI 字幕 / 需要登录）', hasSubtitle: false,
      }
    }
    const sec = Math.max(30, Math.min(Number(chunkSeconds) || 300, 1800))
    const off = Math.max(0, Number(offset) || 0)
    const take = Math.max(1, Math.min(Number(limit) || 20, 60))
    const chunks = []
    for (let i = 0; i < body.length;) {
      const start = Number(body[i].from) || 0
      const parts = []
      let j = i
      while (j < body.length && (Number(body[j].from) || 0) - start < sec) {
        parts.push(String(body[j].content || '').trim())
        j++
      }
      const end = Number(body[j - 1]?.to ?? body[j - 1]?.from ?? start) || start
      chunks.push({
        start, end, ts: mmss(start),
        link: `https://www.bilibili.com/video/${bv}?t=${Math.floor(start)}`,
        text: parts.filter(Boolean).join(' '),
      })
      i = j
    }
    const page = chunks.slice(off, off + take)
    return {
      ok: true, bvid: bv, title: sub.title, author: sub.author, duration: sub.duration, durationText: mmss(sub.duration),
      lang: sub.lang, hasSubtitle: true, total: chunks.length, offset: off, limit: take,
      chunks: page, nextOffset: off + page.length < chunks.length ? off + page.length : null,
    }
  } catch (e) { return { ok: false, error: String(e?.message || e) } }
}

/** 下载封面到本地（给 read_image 看）。也顺手返回原图地址。 */
export async function cover({ bvid = '' } = {}) {
  const v = await video({ bvid })
  if (!v.ok) return v
  const url = String(v.cover || '').replace(/^http:/, 'https:')
  if (!url) return { ok: false, error: '这条视频没有封面地址' }
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(20_000) })
    if (!r.ok) return { ok: false, error: `封面下载失败 HTTP ${r.status}`, url }
    const buf = Buffer.from(await r.arrayBuffer())
    const dir = join(HOME(), 'media', 'covers')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${v.bvid}.jpg`)
    writeFileSync(file, buf)
    return { ok: true, bvid: v.bvid, title: v.title, file, bytes: buf.length, url, hint: '用 read_image 看这张图' }
  } catch (e) { return { ok: false, error: String(e?.message || e), url } }
}

/**
 * 刷一轮的候选池（等于以前的「刷 B站」）：推荐流 + 热门 + 排行榜 + 每周必看，
 * 可选再按关键词各搜一批。返回去重后的 items，带来源/播放/时长/推荐理由。
 */
export async function feed({ keywords = [], limit = 30, rankZone = 'all', withWeekly = true } = {}) {
  const cookie = cookieOf()
  const kws = (Array.isArray(keywords) ? keywords : String(keywords || '').split(','))
    .map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4)
  const jobs = [
    ['推荐流', () => net.biliRecommend({ limit: 12, page: 1, cookie })],
    ['热门', () => net.biliPopular({ limit: 12, cookie })],
    ['排行', () => net.biliRank({ zone: rankZone || 'all', limit: 10, cookie })],
  ]
  if (withWeekly) jobs.push(['每周必看', () => net.biliWeekly({ limit: 10, cookie })])
  for (const kw of kws) jobs.push([`搜「${kw}」`, () => net.biliSearch({ keyword: kw, order: 'pubdate', limit: 6, days: 7, cookie })])
  const settled = await Promise.allSettled(jobs.map(([, fn]) => fn()))
  const errors = []
  const by = new Map()
  settled.forEach((r, i) => {
    const [label] = jobs[i]
    if (r.status !== 'fulfilled') { errors.push({ source: label, error: String(r.reason?.message || r.reason || '') }); return }
    for (const it of (r.value || [])) {
      if (!it?.ref) continue
      const cur = by.get(it.ref)
      if (cur) {
        if (!cur.sources.includes(label)) cur.sources.push(label)
        continue
      }
      by.set(it.ref, {
        bvid: it.ref, title: it.title, author: it.author, url: it.url,
        play: it.extra?.play ?? null, like: it.extra?.like ?? null,
        duration: it.extra?.duration || '', reason: it.extra?.reason || '',
        desc: it.extra?.desc || '', sources: [label],
        published: it.published ? new Date(it.published * 1000).toISOString() : '',
      })
    }
  })
  const items = [...by.values()]
    .sort((a, b) => (b.sources.length - a.sources.length) || ((b.play || 0) - (a.play || 0)))
    .slice(0, Math.max(1, Math.min(Number(limit) || 30, 60)))
  return {
    ok: true, count: items.length, keywords: kws, at: new Date().toISOString(),
    note: '这只是候选：标题/热度不是结论，值不值得看要 eye_open/eye_watch 真看。',
    items, errors,
  }
}

/** B站私信（≤500 字；不能发给自己） */
export async function dm({ receiverUid = 0, text = '' } = {}) {
  const uid = Number(receiverUid) || 0
  const body = String(text || '').trim()
  if (!uid) return { ok: false, error: '要给 receiverUid（对方空间地址里的数字）' }
  if (!body) return { ok: false, error: '私信内容是空的' }
  if (body.length > 500) return { ok: false, error: `正文 ${body.length} 字符，超了 500 的硬上限（会报 21007）` }
  const c = credential()
  if (!c) return { ok: false, error: '没有 B站 凭证' }
  if (String(c.uid) === String(uid)) return { ok: false, selfTarget: true, error: 'B站 不允许给自己发私信（21026）；要送到手机改用 eye_push / eye_feishu' }
  try {
    const r = await net.biliSendDm({ receiverUid: uid, text: body, cookie: cookieOf(), csrf: c.csrf })
    return { ...r, receiverUid: uid, chars: body.length }
  } catch (e) { return { ok: false, error: String(e?.message || e) } }
}

/** 状态：登录、今天看了什么、最近记录、发评论额度 */
export async function status() {
  const c = credential()
  let nav = null
  try { nav = await net.biliNav(cookieOf()) } catch { nav = null }
  const recent = watch.recent({ days: 7, limit: 100 })
  const today = new Date()
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const todayItems = (recent.items || []).filter((x) => String(x.day || '').startsWith(todayKey))
  return {
    ok: true,
    loggedIn: Boolean(c && nav),
    uid: c?.uid || '',
    name: nav?.uname || '',
    credentialFile: c?.path || '',
    today: { watched: todayItems.length, items: todayItems.slice(0, 10).map((x) => ({ bvid: x.ref, title: x.title, at: x.at })) },
    recent7d: recent.total,
    ledger: watch.stats(),
  }
}
