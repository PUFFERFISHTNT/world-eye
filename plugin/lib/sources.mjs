/**
 * lib/sources.mjs —— 采集源注册表
 * ============================================================================
 * 一个源 = 一条配置。类型现在有十三种：
 *   bilibili-search      按关键词搜视频（可 order/days/limit）
 *   bilibili-popular     全站热门
 *   bilibili-recommend   首页个性化推荐（要登录态；page 换一批）
 *   bilibili-hot-search  热搜词（抓的是词，不是视频）
 *   bilibili-rank        分区排行榜（zones: tech/knowledge/game/…）
 *   bilibili-weekly      每周必看（最新一期）
 *   douyin-feed          抖音推荐流（要登录态；不搜索）
 *   douyin-hot           抖音热榜（不用登录；给的是词 + 可能带的视频）
 *   douyin-hot-videos    某个热点下面有什么片子（word / sentenceId）
 *   douyin-search        抖音关键词搜索（可 order）
 *   rss                  任意 RSS / Atom
 *   web                  任意网页（抓正文）
 *   github-trending      今日趋势仓库
 *
 * 2026-10-24 22:5x：后四种是照 kukemc/bili-cli（MIT）的 `bili hot` / `bili feed recommend`
 * 补的——它那句「首页推荐 / 热搜 / 排行榜，自动跳过看过的」正好是世界之眼缺的那只角。
 * 「自动跳过看过的」这里不用抄：core.mjs 的 seenRefs 已经按 ref/url 去重了。
 *
 * 这里**不做任何判断**：只负责把世界上的东西抓成统一形状，判断留给醒来那个我。
 * ============================================================================
 */
import * as net from './net.mjs'

export const SOURCE_TYPES = [
  'bilibili-search', 'bilibili-popular', 'bilibili-recommend', 'bilibili-hot-search',
  'bilibili-rank', 'bilibili-weekly', 'rss', 'web', 'github-trending',
  // ⭐ 2026-10-29 主人：「让 AI 拥有自己在抖音运营账号的能力……像刷B站一样」。
  //    这四种是抖音那一侧的眼睛：推荐流 / 热榜 / 某个热点下的视频 / 关键词搜索。
  //    它们和 B站 的源在同一个清单里排队 ⇒「今天看哪个平台」变成一个配置问题，不是我写死的事。
  //    ⚠️ 抖音这几条要 python 半边（Playwright）；没装/没登录时**抛一个带 hint 的错**，
  //    harvest 会把它收进 errors —— 别的源照常抓（这就是「无损」的意思）。
  'douyin-feed', 'douyin-hot', 'douyin-hot-videos', 'douyin-search',
]

/** 抖音源要的「桥」不在就明确报错（别让整轮 scan 挂掉） */
function needDouyin(ctx, type) {
  const dy = ctx?.douyin
  if (!dy) throw new Error(`${type}：抖音桥没起来（连不上 lib/douyin.mjs；重启一次 DSH 试试）`)
  return dy
}

/** 抖音一条视频 → 统一形状（ref 一律用 aweme id：短链 / 整条链接都归到这一个数） */
function douyinItem(it, src, extra = {}) {
  const id = String(it?.awemeId || it?.aweme_id || '').trim()
  return normalize({
    ref: id || it?.url || it?.title,
    title: it?.title || it?.desc || '',
    url: it?.url || (id ? `https://www.douyin.com/video/${id}` : ''),
    author: it?.author || '',
    published: Number(it?.published) || 0,
    extra: {
      awemeId: id,
      digg: Number(it?.digg) || 0,
      comment: Number(it?.comment ?? it?.commentCount) || 0,
      duration: Number(it?.duration) || 0,
      cover: it?.cover || '',
      ...extra,
    },
  }, src)
}

/** 抖音桥返回统一是 {ok, items, error, hint}：ok=false 就把 hint 一起抛出去（看日志就知道缺什么） */
function douyinRows(r, what) {
  if (!r || r.ok === false) {
    const why = [r?.error, r?.hint].filter(Boolean).join('；') || '没给原因'
    const e = new Error(`${what}失败：${why}`)
    if (r?.needLogin) e.needLogin = true
    throw e
  }
  return Array.isArray(r.items) ? r.items : []
}

const nowSec = () => Math.floor(Date.now() / 1000)

function normalize(item, src) {
  const title = String(item.title || '').replace(/\s+/g, ' ').trim() || '(无标题)'
  return {
    id: `${src.id}:${item.ref || title}`.slice(0, 200),
    source: src.id,
    sourceType: src.type,
    ref: String(item.ref || item.url || title),
    title,
    url: String(item.url || ''),
    author: String(item.author || ''),
    published: Number(item.published) || 0,
    fetchedAt: nowSec(),
    extra: item.extra && typeof item.extra === 'object' ? item.extra : {},
  }
}

async function runOne(src, ctx) {
  const limit = Math.max(1, Math.min(Number(src.limit) || 8, 50))
  switch (src.type) {
    case 'bilibili-search': {
      const kws = (Array.isArray(src.keywords) ? src.keywords : String(src.keywords || '').split(/[,，\s]+/)).filter(Boolean)
      if (!kws.length) return []
      const out = []
      for (const kw of kws.slice(0, 6)) {
        const rows = await net.biliSearch({
          keyword: kw,
          order: src.order || 'pubdate',
          limit,
          days: Number(src.days) || ctx.defaultDays || 7,
          cookie: ctx.cookie,
        })
        for (const r of rows) out.push({ ...normalize(r, src), extra: { ...r.extra, keyword: kw } })
      }
      return out
    }
    case 'bilibili-popular': {
      const rows = await net.biliPopular({ limit, cookie: ctx.cookie })
      return rows.map((r) => normalize(r, src))
    }
    case 'bilibili-recommend': {
      const rows = await net.biliRecommend({ limit, page: Number(src.page) || 1, cookie: ctx.cookie })
      return rows.map((r) => normalize(r, src))
    }
    case 'bilibili-hot-search': {
      const rows = await net.biliHotSearch({ limit, cookie: ctx.cookie })
      // 热搜是「词」，一天里同一个词只报一次；隔天还热就第二天再报（不然热词被 seenRefs 压 10 天）
      const day = new Date().toISOString().slice(0, 10)
      return rows.map((r) => normalize({
        ref: `hot:${day}:${r.keyword}`,
        title: r.title,
        url: r.url,
        published: nowSec(),
        extra: { kind: 'hot-keyword', keyword: r.keyword, rank: r.rank, heat: r.heat },
      }, src))
    }
    case 'bilibili-rank': {
      const zones = (Array.isArray(src.zones) ? src.zones : String(src.zones || src.zone || 'all').split(/[,，\s]+/))
        .map((z) => z.trim()).filter(Boolean).slice(0, 6)
      const perZone = Math.max(1, Math.ceil(limit / Math.max(1, zones.length)))
      const out = []
      for (let i = 0; i < zones.length; i += 1) {
        if (i) await new Promise((r) => setTimeout(r, 1200)) // 连发会被 -352 风控
        const rows = await net.biliRank({ zone: zones[i], limit: perZone, cookie: ctx.cookie })
        out.push(...rows.map((r) => normalize(r, src)))
      }
      return out.slice(0, 50)
    }
    case 'bilibili-weekly': {
      const rows = await net.biliWeekly({ limit, issue: Number(src.issue) || 0, cookie: ctx.cookie })
      return rows.map((r) => normalize(r, src))
    }
    case 'rss': {
      const rows = await net.fetchFeed(src.url, { limit })
      return rows.map((r) => normalize(r, src))
    }
    case 'web': {
      const page = await net.fetchWebPage(src.url, { maxChars: Number(src.maxChars) || 4000 })
      return [normalize({
        ref: src.url,
        title: page.title || src.title || src.url,
        url: src.url,
        author: src.title || '',
        published: 0,
        extra: { desc: page.text.slice(0, 1200) },
      }, src)]
    }
    case 'github-trending': {
      const rows = await net.githubTrending({ limit })
      return rows.map((r) => normalize(r, src))
    }
    /* ── 抖音（2026-10-29 接入）─────────────────────────────────────────────
     * 四种源背后同一个桥（lib/douyin.mjs → Python MCP → Playwright）。
     * 它们的「热词」和 B站 热搜一个道理：都是一个词，一天只报一次。 */
    case 'douyin-feed': {
      const dy = needDouyin(ctx, src.type)
      const r = await dy.feed({ num: limit, scrolls: Number(src.scrolls) || 6, skipLive: src.skipLive !== false })
      return douyinRows(r, '抖音推荐流').map((it) => douyinItem(it, src, { feed: 'recommend' }))
    }
    case 'douyin-hot': {
      const dy = needDouyin(ctx, src.type)
      const r = await dy.hot({ limit })
      return douyinRows(r, '抖音热榜').map((it) => {
        if (it.kind === 'hot-keyword' || (it.word && !it.awemeId)) {
          const day = new Date().toISOString().slice(0, 10)
          return normalize({
            ref: `dyhot:${day}:${it.word || it.title}`,
            title: it.title || it.word || '',
            url: it.url || 'https://www.douyin.com/hot',
            published: nowSec(),
            extra: { kind: 'hot-keyword', word: it.word || it.title, rank: it.rank, heat: it.heat },
          }, src)
        }
        return douyinItem(it, src, { feed: 'hot' })
      })
    }
    case 'douyin-hot-videos': {
      // 某个热点下有什么片子（word 或 sentenceId 二选一；都没有就报错别瞎猜）
      const dy = needDouyin(ctx, src.type)
      const word = String(src.word || src.keyword || '').trim()
      const sentenceId = String(src.sentenceId || src.sentence_id || '').trim()
      if (!word && !sentenceId) throw new Error('douyin-hot-videos：要么给 word，要么给 sentenceId')
      const r = await dy.hotVideos({ word, sentenceId, num: limit })
      return douyinRows(r, '抖音热点视频').map((it) => douyinItem(it, src, { feed: 'hot-videos', word }))
    }
    case 'douyin-search': {
      // 和 B站 搜索一样：一个源可以带多个关键词，逐个搜、合并
      const dy = needDouyin(ctx, src.type)
      const kws = (Array.isArray(src.keywords) ? src.keywords : String(src.keywords || '').split(/[,，\s]+/)).filter(Boolean)
      if (!kws.length) return []
      const out = []
      for (const kw of kws.slice(0, 6)) {
        const r = await dy.search({ keyword: kw, num: limit, order: src.order || 'general' })
        const rows = douyinRows(r, `抖音搜索「${kw}」`)
        for (const it of rows) out.push(douyinItem(it, src, { keyword: kw }))
        // 连发会被抖音风控（和 B站 的 -352 一个道理），串行之间留一口气
        if (kws.length > 1) await new Promise((r2) => setTimeout(r2, 1200))
      }
      return out
    }
    default:
      throw new Error(`不认识的源类型：${src.type}`)
  }
}

/**
 * 抓一轮。返回 { items, errors, stats }
 * items 已按 (source, ref) 去重；**不去重跨轮的历史**（那件事由调用方拿 seen 集合做）
 */
export async function harvest(cfg, { only = null, cookie = null, douyin = null } = {}) {
  const sources = (cfg.sources || []).filter((s) => s && s.enabled !== false && (!only || only.includes(s.id)))
  const items = []
  const errors = []
  const stats = []
  for (const src of sources) {
    const t0 = Date.now()
    try {
      const rows = await runOne(src, { cookie, douyin, defaultDays: cfg.harvest?.days || 7 })
      const seen = new Set(items.map((x) => x.id))
      let added = 0
      for (const r of rows) {
        if (seen.has(r.id)) continue
        seen.add(r.id)
        items.push(r)
        added++
      }
      stats.push({ source: src.id, type: src.type, got: rows.length, added, ms: Date.now() - t0 })
    } catch (e) {
      // needLogin 单独标出来：设置页和醒来那一轮看到它就知道「不是坏了，是没扫码」
      errors.push({ source: src.id, type: src.type, error: String(e?.message || e), needLogin: Boolean(e?.needLogin) })
      stats.push({ source: src.id, type: src.type, got: 0, added: 0, ms: Date.now() - t0, error: String(e?.message || e), needLogin: Boolean(e?.needLogin) })
    }
  }
  // 新 -> 旧；没有时间的就是刚抓到的，排前面一点
  items.sort((a, b) => (b.published || b.fetchedAt) - (a.published || a.fetchedAt))
  return { items, errors, stats }
}
