/**
 * lib/account-stats.mjs —— 账号状态快照（B站 + 抖音），控制台「B站」「抖音」两页用
 * ============================================================================
 * 2026-11-01 19:2x 主人：「控制台要加B站和抖音栏目，动态看账号链接登录状态，
 * 粉丝数点赞数，充电榜单，视频数，详细的视频卡片链接。等，实时监控账号状态。」
 * 2026-11-01 19:5x 主人：「充电榜单不完整25人只显示5人，要实时抓取的，发布的视频也不完整。
 * 抖音更是没连接上。你一件件做。」→ 三处都改了：
 *   ① 充电：官方 `ugcpay-rank` 只回前几名（data.list 就 4 个），所以再拉
 *      `pay.bilibili.com/bk/brokerage/listForCustomerRechargeRecord`（有分页、带电池数/时间/渠道），
 *      两路合起来按人聚合，明细全量列出；点「刷新」= force，不走缓存。
 *   ② 视频：以前只读 state/my-videos.json（手工登记 3 条），现在直接拉
 *      `/x/space/wbi/arc/search`（WBI 签名，分页到 total），再逐条补 view 的点赞/投币。
 *   ③ 抖音：读 `douyin/my-posts.json` 快照（scripts/dy-posts.mjs 刷），昵称从快照/state 补；
 *      没有快照时明确写「没连上」，并给一键刷新入口。
 *
 * 缓存：默认 60 秒（控制台 30 秒刷一次），force=1 立刻重拉。别把 B站 接口打成 DDOS。
 * 只读，不改任何东西；拉不到就如实说拉不到，不编数字。
 * ============================================================================
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { credential } from './bili.mjs'
import { loadBiliCredential, biliSign } from './net.mjs'

const HOME = () => process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const UA = {
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36',
  referer: 'https://www.bilibili.com/',
  origin: 'https://www.bilibili.com',
}
const readJson = (p, d = null) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
const dayOf = (s) => String(s || '').slice(0, 10)

const cache = new Map()
function cached(key, ttlMs, fn) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve({ ...hit.val, cached: true, at: new Date(hit.at).toISOString() })
  return Promise.resolve().then(fn).then((val) => {
    cache.set(key, { at: Date.now(), val })
    return { ...val, cached: false, at: new Date().toISOString() }
  }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
}

const cookieOf = () => loadBiliCredential()?.cookie || ''

async function biliJson(path, params = {}, { cookie = cookieOf(), timeoutMs = 15_000 } = {}) {
  if (!cookie) return { code: -401, message: '没有凭证文件' }
  const u = new URL(`https://api.bilibili.com${path}`)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v))
  const r = await fetch(u, { headers: { ...UA, cookie }, signal: AbortSignal.timeout(timeoutMs) })
  if (!r.ok) return { code: -r.status, message: `HTTP ${r.status}` }
  return r.json().catch(() => ({ code: -1, message: 'not json' }))
}

/** 我发布的视频全量：WBI 签名的空间投稿列表（分页到 total），失败再退回本地登记 */
async function biliMyVideos(uid, cookie) {
  const all = []
  let page = 1
  let total = null
  const seen = new Set()
  for (; page <= 6; page++) {
    let j = null
    try {
      const q = await biliSign({ mid: uid, pn: page, ps: 50, order: 'pubdate', platform: 'web', web_location: 1550101 }, cookie)
      const r = await fetch(`https://api.bilibili.com/x/space/wbi/arc/search?${q}`, {
        headers: { ...UA, cookie, referer: `https://space.bilibili.com/${uid}/video` }, signal: AbortSignal.timeout(15_000),
      })
      j = await r.json().catch(() => null)
    } catch { j = null }
    if (!j || j.code !== 0) break
    const list = j.data?.list?.vlist || []
    total = Number(j.data?.page?.count ?? total ?? 0) || 0
    for (const v of list) {
      if (!v?.bvid || seen.has(v.bvid)) continue
      seen.add(v.bvid)
      all.push({
        bvid: v.bvid,
        title: v.title || '',
        cover: v.pic || '',
        url: `https://www.bilibili.com/video/${v.bvid}`,
        published: v.created ? new Date(Number(v.created) * 1000).toISOString() : '',
        stat: { view: num(v.play), reply: num(v.comment), danmaku: num(v.video_review) },
        tid: v.typeid,
      })
    }
    if (list.length < 50 || (total && all.length >= total)) break
  }
  /* 逐条补点赞/投币/收藏：列表接口不给这三样 */
  const enriched = await Promise.all(all.map(async (v) => {
    const j = await biliJson('/x/web-interface/view', { bvid: v.bvid }, { cookie })
    if (j.code !== 0) return { ...v, ok: Boolean(v.title) }
    const s = j.data?.stat || {}
    return {
      ...v, ok: true, aid: j.data.aid,
      title: j.data.title || v.title,
      cover: j.data.pic || v.cover,
      published: j.data.pubdate ? new Date(j.data.pubdate * 1000).toISOString() : v.published,
      duration: j.data.duration ?? v.duration,
      stat: { view: num(s.view), like: num(s.like), coin: num(s.coin), favorite: num(s.favorite), reply: num(s.reply), danmaku: num(s.danmaku), share: num(s.share) },
    }
  }))
  return { list: enriched, total: total ?? enriched.length }
}

/** 充电记录（有分页）：pay.bilibili.com 的“我收到的充电”明细，带电池数/时间/渠道 */
async function elecRecords(cookie) {
  const rows = []
  let totalPage = 1
  let totalCount = null
  for (let p = 1; p <= 8 && p <= totalPage; p++) {
    const u = new URL('https://pay.bilibili.com/bk/brokerage/listForCustomerRechargeRecord')
    u.searchParams.set('currentPage', String(p))
    u.searchParams.set('pageSize', '50')
    u.searchParams.set('customerId', '10026')
    let j = null
    try {
      const r = await fetch(u, { headers: { ...UA, cookie, referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(15_000) })
      j = await r.json().catch(() => null)
    } catch { j = null }
    if (!j || j.code !== 0) return { ok: false, rows, error: j ? `${j.code} ${j.msg || j.message || ''}` : '取不到（超时/不是 JSON）' }
    const page = j.data?.page || {}
    totalPage = Number(page.totalPage ?? 1) || 1
    totalCount = Number(page.totalCount ?? totalCount ?? 0) || 0
    for (const x of (j.data?.result || [])) {
      rows.push({
        mid: String(x.mid || ''),
        name: x.name || '',
        avatar: x.avatar || '',
        coins: num(x.originalThirdCoin),
        brokerage: num(x.brokerage),
        channel: x.remark || '',
        at: x.ctime || '',
      })
    }
  }
  return { ok: true, rows, totalCount }
}

/** 包月充电：官方「UP主包月充电详情」——固定金额的月度订阅，和自定义充电是两套体系。
 *  这里只给名单 + 总人数（接口不给逐笔金额/时间）。 */
async function elecMonthly(uid, cookie) {
  const j = await biliJson('/x/upower/item/detail', { up_mid: uid }, { cookie })
  if (j.code !== 0) return { ok: false, total: null, list: [], error: `${j.code} ${j.message || ''}` }
  const r = j.data?.upower_rank || {}
  return {
    ok: true,
    total: num(r.total),
    desc: r.total_desc || '',
    list: (r.list || []).map((x) => ({ mid: String(x.mid || ''), name: x.nickname || '', avatar: x.avatar || '', rank: num(x.rank) })),
  }
}

/** 充电留言：充电时附的那句话。留言者不一定是榜上的人（包月 / 评论充电都可能留）。 */
async function elecRemarks(cookie) {
  const u = new URL('https://member.bilibili.com/x/web/elec/remark/list')
  u.searchParams.set('pn', '1')
  u.searchParams.set('ps', '50')
  let j = null
  try {
    const r = await fetch(u, { headers: { ...UA, cookie, referer: 'https://member.bilibili.com/' }, signal: AbortSignal.timeout(15_000) })
    j = await r.json().catch(() => null)
  } catch { j = null }
  if (!j || j.code !== 0) return { ok: false, total: null, list: [], error: j ? `${j.code} ${j.message || ''}` : '取不到（超时/不是 JSON）' }
  return {
    ok: true,
    total: num(j.data?.pager?.total),
    list: (j.data?.list || []).map((x) => ({ id: String(x.id || ''), message: x.msg || '', at: x.ctime ? new Date(Number(x.ctime)).toISOString() : '' })),
  }
}

/** 本月充电榜：官方 rank 只给前几名，pay 明细补全；两路合并成按人聚合的列表 */
async function biliChargers(uid, cookie) {
  const [rank, rec, monthly, remarks] = await Promise.all([
    biliJson('/x/ugcpay-rank/elec/month/up', { up_mid: uid }, { cookie }),
    elecRecords(cookie),
    elecMonthly(uid, cookie),
    elecRemarks(cookie),
  ])
  const rankList = (rank.code === 0 ? rank.data?.list || [] : []).map((x, i) => ({
    rank: x.rank || i + 1, name: x.uname || '', mid: String(x.pay_mid || ''), avatar: x.avatar || '', message: x.message || '',
  }))
  const byMid = new Map()
  for (const r of rec.rows) {
    const k = r.mid || r.name
    if (!k) continue
    const cur = byMid.get(k) || { mid: r.mid, name: r.name, avatar: r.avatar, coins: 0, times: 0, channels: new Set(), lastAt: '', firstAt: '' }
    cur.coins += r.coins || 0
    cur.times += 1
    if (r.channel) cur.channels.add(r.channel)
    if (r.at && (!cur.lastAt || r.at > cur.lastAt)) cur.lastAt = r.at
    if (r.at && (!cur.firstAt || r.at < cur.firstAt)) cur.firstAt = r.at
    if (!cur.name && r.name) cur.name = r.name
    byMid.set(k, cur)
  }
  for (const x of rankList) {
    if (!x.mid) continue
    const cur = byMid.get(x.mid)
    if (!cur) byMid.set(x.mid, { mid: x.mid, name: x.name, avatar: x.avatar, coins: null, times: null, channels: new Set(), lastAt: '', firstAt: '', message: x.message, rank: x.rank })
    else if (x.message) cur.message = x.message
  }
  const people = [...byMid.values()].map((p) => ({
    mid: p.mid, name: p.name, avatar: p.avatar, coins: p.coins, times: p.times,
    channels: [...p.channels], lastAt: p.lastAt, firstAt: p.firstAt, message: p.message || '', rank: p.rank || null,
  })).sort((a, b) => ((b.coins ?? -1) - (a.coins ?? -1)) || ((b.times ?? -1) - (a.times ?? -1)) || ((a.rank || 99) - (b.rank || 99)))
  const days = rec.rows.map((r) => dayOf(r.at)).filter(Boolean).sort()
  // 2026-11-01 20:0x 主人：充电分「自定义」和「包月」两种，榜只是自定义那一套；
  // 充电留言的人也不一定在榜上。三路并成「全部恩人」，但不混口径（sources 标清楚）。
  const allMap = new Map()
  for (const p of people) allMap.set(String(p.mid || p.name), { ...p, sources: ['custom'] })
  for (const p of monthly.list) {
    const k = String(p.mid || p.name)
    const cur = allMap.get(k)
    if (cur) { cur.sources = [...new Set([...(cur.sources || []), 'monthly'])]; cur.monthlyRank = p.rank }
    else allMap.set(k, { mid: p.mid, name: p.name, avatar: p.avatar, coins: null, times: null, channels: [], lastAt: '', firstAt: '', message: '', rank: null, monthlyRank: p.rank, sources: ['monthly'] })
  }
  const allList = [...allMap.values()].sort((a, b) => ((b.coins ?? -1) - (a.coins ?? -1)) || ((a.name || '').localeCompare(b.name || '')))
  return {
    month: new Date().toISOString().slice(0, 7),
    // 官方口径：本月充电人数 / 总充电次数；rank.list 只是展示用的前几名
    people: rank.code === 0 ? num(rank.data?.count) : null,
    totalCharges: rank.code === 0 ? num(rank.data?.total_count) : null,
    list: people.length ? people : rankList.map((x) => ({ ...x, coins: null, times: null, channels: [], lastAt: '', firstAt: '' })),
    rankOnly: people.filter((x) => x.coins == null).length,
    rankList,
    detailCount: rec.rows.length,
    detailWindow: days.length ? { from: days[0], to: days[days.length - 1] } : null,
    // ⚠️ 2026-11-01 19:58 主人：这个榜是「自定义充电」榜 —— 包月充电不计入、
    //    充电留言也不一定算；所以 people/list 不等于「所有充电者」。
    scope: 'custom',
    scopeNote: '自定义充电榜：包月充电不计入，充电留言也不一定算；榜上人数不等于全部充电者。',
    monthly,
    remarks,
    allPeople: allList.length,
    allList,
    error: rank.code === 0 ? (rec.ok ? '' : `明细：${rec.error}`) : `${rank.code} ${rank.message || ''}`,
    at: new Date().toISOString(),
  }
}

/** B站：登录态 / 粉丝 / 关注 / 总播放 / 总获赞 / 视频卡片 / 本月充电榜 */
export function biliAccount({ force = false } = {}) {
  return cached('bili', force ? 0 : 60_000, async () => {
    const nav = await biliJson('/x/web-interface/nav')
    if (nav.code !== 0) {
      return { ok: false, platform: 'bilibili', login: false, error: `nav ${nav.code} ${nav.message || ''}`, hint: '凭证可能过期了，去 B站 重新登录一次' }
    }
    const d = nav.data || {}
    const uid = String(d.mid || credential()?.uid || '')
    const cookie = cookieOf()
    const [rel, up, elec, mine] = await Promise.all([
      biliJson('/x/relation/stat', { vmid: uid }),
      biliJson('/x/space/upstat', { mid: uid }),
      biliChargers(uid, cookie),
      biliMyVideos(uid, cookie),
    ])

    let videos = mine.list
    let videoSource = 'space'
    if (!videos.length) {
      // 空间接口被风控/没登录时的兜底：本地登记的那几条
      let ids = readJson(join(HOME(), 'state', 'my-videos.json'), []) || []
      if (!Array.isArray(ids)) ids = Object.keys(ids || {})
      videos = []
      for (const bvid of ids.slice(0, 40)) {
        const v = await biliJson('/x/web-interface/view', { bvid }, { cookie })
        if (v.code !== 0) { videos.push({ bvid, ok: false, error: `${v.code} ${v.message || ''}`, url: `https://www.bilibili.com/video/${bvid}` }); continue }
        const s = v.data.stat || {}
        videos.push({
          ok: true, bvid, title: v.data.title, cover: v.data.pic, url: `https://www.bilibili.com/video/${bvid}`,
          published: v.data.pubdate ? new Date(v.data.pubdate * 1000).toISOString() : '',
          duration: v.data.duration,
          stat: { view: s.view, like: s.like, coin: s.coin, favorite: s.favorite, reply: s.reply, danmaku: s.danmaku, share: s.share },
        })
      }
      videoSource = 'local'
    }

    const wcfg = readJson(join(HOME(), 'config.json'), {}) || {}
    return {
      ok: true,
      platform: 'bilibili',
      login: Boolean(d.isLogin),
      profile: {
        name: d.uname || '', mid: uid, face: d.face || '', level: d.level,
        vip: d.vipStatus === 1 ? (d.vip_label?.text || '大会员') : '',
        coins: d.money, url: `https://space.bilibili.com/${uid}`,
      },
      stats: {
        follower: rel.code === 0 ? rel.data.follower : null,
        following: rel.code === 0 ? rel.data.following : null,
        view: up.code === 0 ? up.data?.archive?.view : null,
        likes: up.code === 0 ? up.data?.likes : null,
        videos: mine.total || videos.length,
      },
      chargers: elec,
      videos,
      videoSource,
      meta: {
        cookiePath: credential()?.path || '',
        credentialOk: Boolean(cookie),
        publishReview: wcfg?.publish?.review?.enabled ?? null,
        repliesPerDay: wcfg?.publish?.repliesPerDay ?? null,
      },
    }
  })
}

/** 抖音：登录态 + 作品快照（快照是 scripts/dy-posts.mjs 刷出来的，控制台不现场开浏览器） */
export function douyinAccount({ force = false } = {}) {
  return cached('douyin', force ? 0 : 30_000, async () => {
    const st = readJson(join(HOME(), 'douyin', 'state.json'), {}) || {}
    const snap = readJson(join(HOME(), 'douyin', 'my-posts.json'), null)
    const cfg = readJson(join(HOME(), 'config.json'), {}) || {}
    const now = Date.now()
    const ageMin = st.lastLoginAt ? Math.round((now - Date.parse(st.lastLoginAt)) / 60000) : null
    const items = Array.isArray(snap?.items) ? snap.items : []
    const snapAt = snap?.at || ''
    const snapAgeMin = snapAt ? Math.round((now - Date.parse(snapAt)) / 60000) : null
    return {
      ok: true,
      platform: 'douyin',
      login: Boolean(st.loggedIn || snap?.loggedIn),
      profile: {
        name: st.nickname || snap?.nickname || items[0]?.author || '（昵称没取到）',
        uid: st.uid || snap?.uid || '',
        url: st.uid ? 'https://www.douyin.com/user/self' : 'https://www.douyin.com/',
      },
      stats: {
        videos: snap?.count ?? null,
        // 抖音网页端没给粉丝/获赞的公开接口（2026-11-01 实测 my_posts 只回作品），这里如实空着
        follower: snap?.follower ?? null,
        likes: snap?.likes ?? null,
      },
      last: { loginAt: st.lastLoginAt || '', loginAgeMin: ageMin, feedAt: st.lastFeedAt || '', snapshotAt: snapAt, snapshotAgeMin: snapAgeMin },
      videos: items.map((v) => ({
        ok: true, awemeId: v.awemeId, title: v.title || '', cover: v.cover || '',
        url: v.url || (v.awemeId ? `https://www.douyin.com/video/${v.awemeId}` : ''),
        published: v.at || (v.published ? new Date(Number(v.published) * 1000).toISOString() : ''),
        stat: { digg: v.digg ?? null, comment: v.comment ?? null, duration: v.duration ?? null },
      })),
      snapshotAt: snapAt,
      snapshotComplete: Boolean(snap?.complete),
      /* 2026-11-01 20:2x：只把**最近 3 天**的失败摆到页面，旧的单独报个数 ——
       * 否则 10-30 那批 reply 错会一直挂在抖音页最下面，看着像现在还在坏。 */
      failures: (st.failures || []).filter((f) => { const t = Date.parse(f?.at || 0); return t && Date.now() - t < 3 * 86400_000 }).slice(-3),
      failuresTotal: (st.failures || []).length,
      connected: Boolean(st.loggedIn || snap?.loggedIn),
      hint: snap ? '' : '还没刷过作品快照：点「刷新作品」跑一次（约 20~60 秒）',
      meta: { review: cfg?.publish?.review?.enabled ?? null, home: HOME() },
    }
  })
}

export function accountsSnapshot({ force = false } = {}) {
  return Promise.all([biliAccount({ force }), douyinAccount({ force })]).then(([bili, douyin]) => ({
    ok: true, at: new Date().toISOString(), bili, douyin,
  }))
}
