/**
 * lib/bili.mjs —— 用自己的账号做「看视频之后该做的事」：点赞 / 投币 / 收藏 / 建收藏夹
 * ============================================================================
 * 主人 2026-10-22 04:0x：「B站账号你可以自己选择要不要点赞收藏投币，然后你也可以自己建收藏文件夹，
 * 自己收藏自己喜欢的视频，或者对我有用的视频……一起取决于你自己的想法。」
 *
 * 凭证：~/.dsh/bili-duty/bili_credential.json（sessdata / bili_jct / buvid3 / dedeuserid）
 * 用的是 web 端接口，跟浏览器里点按钮是同一套：
 *   点赞  POST /x/web-interface/archive/like        {aid, like:1|2, csrf}
 *   投币  POST /x/web-interface/coin/add           {aid, multiply:1|2, select_like, csrf}
 *   收藏  POST /x/v3/fav/resource/deal             {rid:aid, type:2, add_media_ids, csrf}
 *   收藏夹 /x/v3/fav/folder/created/list-all?up_mid=
 *          POST /x/v3/fav/folder/add               {name, privacy, csrf}
 * 所有写操作都要 csrf=bili_jct，缺了就是 -111。
 * ============================================================================
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const CRED_PATHS = [
  join(homedir(), '.dsh', 'bili-duty', 'bili_credential.json'),
  join(homedir(), '.dsh', 'plugins', 'dsh-bili-scroll-local', 'bili_credential.json'),
]

export function credential() {
  for (const p of CRED_PATHS) {
    if (!existsSync(p)) continue
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'))
      const sess = j.sessdata || j.SESSDATA || j.SessData || ''
      const csrf = j.bili_jct || j.BILI_JCT || ''
      const uid = j.dedeuserid || j.DedeUserID || ''
      const buvid3 = j.buvid3 || j.buvid3 || ''
      if (sess && csrf) return { sessdata: sess, csrf, uid, buvid3, path: p }
    } catch { /* 换下一个 */ }
  }
  return null
}

const BASE = 'https://api.bilibili.com'

function headers(c) {
  const cookie = [`SESSDATA=${c.sessdata}`, `bili_jct=${c.csrf}`]
  if (c.buvid3) cookie.push(`buvid3=${c.buvid3}`)
  if (c.uid) cookie.push(`DedeUserID=${c.uid}`)
  return {
    cookie: cookie.join('; '),
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36',
    referer: 'https://www.bilibili.com/',
    origin: 'https://www.bilibili.com',
  }
}

async function get(path, c, params = {}) {
  const u = new URL(BASE + path)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v))
  const r = await fetch(u, { headers: headers(c) })
  return r.json().catch(() => ({ code: -1, message: 'not json' }))
}

async function post(path, c, body = {}) {
  const form = new URLSearchParams({ ...Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)])), csrf: c.csrf })
  const r = await fetch(BASE + path, { method: 'POST', headers: { ...headers(c), 'content-type': 'application/x-www-form-urlencoded' }, body: form })
  return r.json().catch(() => ({ code: -1, message: 'not json' }))
}

const ok = (j) => j?.code === 0

/** 视频基本信息（不需要登录） */
export async function view(bvid) {
  const c = credential()
  if (!c) return { ok: false, error: '没有凭证（~/.dsh/bili-duty/bili_credential.json）' }
  const j = await get('/x/web-interface/view', c, { bvid })
  if (!ok(j)) return { ok: false, error: `${j.code} ${j.message || ''}` }
  const d = j.data || {}
  const s = d.stat || {}
  return {
    ok: true, bvid, aid: d.aid, title: d.title, owner: d.owner?.name, duration: d.duration,
    like: s.like, coin: s.coin, favorite: s.favorite, view: s.view,
    desc: String(d.desc || '').slice(0, 400),
    pic: d.pic,
  }
}

export async function like(bvid, on = true) {
  const c = credential()
  if (!c) return { ok: false, error: '没有凭证' }
  const v = await view(bvid)
  if (!v.ok) return v
  const j = await post('/x/web-interface/archive/like', c, { aid: v.aid, like: on ? 1 : 2 })
  return { ok: ok(j), action: on ? 'like' : 'unlike', bvid, title: v.title, code: j.code, message: j.message }
}

export async function coin(bvid, n = 1) {
  const c = credential()
  if (!c) return { ok: false, error: '没有凭证' }
  const v = await view(bvid)
  if (!v.ok) return v
  const multiply = Math.min(2, Math.max(1, Number(n) || 1))
  const j = await post('/x/web-interface/coin/add', c, { aid: v.aid, multiply, select_like: 1 })
  return { ok: ok(j), action: 'coin', bvid, title: v.title, coins: multiply, code: j.code, message: j.message }
}

export async function listFolders() {
  const c = credential()
  if (!c) return { ok: false, error: '没有凭证' }
  const j = await get('/x/v3/fav/folder/created/list-all', c, { up_mid: c.uid })
  if (!ok(j)) return { ok: false, error: `${j.code} ${j.message || ''}` }
  const list = (j.data?.list || []).map((f) => ({ id: f.id, name: f.title, count: f.media_count }))
  return { ok: true, folders: list }
}

export async function createFolder(name, { private: priv = false } = {}) {
  const c = credential()
  if (!c) return { ok: false, error: '没有凭证' }
  // ⚠️ 2026-10-22 实测：v3 建收藏夹的字段是 **title**，不是 name（name → -400 请求错误）。
  const j = await post('/x/v3/fav/folder/add', c, { title: name, privacy: priv ? 1 : 0 })
  if (!ok(j)) return { ok: false, error: `${j.code} ${j.message || ''}`, raw: j }
  return { ok: true, folder: { id: j.data?.id, name } }
}

/** 收藏到指定收藏夹（没有就建一个） */
export async function fav(bvid, folderName = '世界之眼') {
  const c = credential()
  if (!c) return { ok: false, error: '没有凭证' }
  const v = await view(bvid)
  if (!v.ok) return v
  let folders = await listFolders()
  if (!folders.ok) return folders
  let f = folders.folders.find((x) => x.name === folderName)
  let fallback = ''
  if (!f) {
    const made = await createFolder(folderName)
    if (made.ok) f = { id: made.folder.id, name: folderName }
    else {
      // 建不了就退回默认收藏夹，别让「收藏」这件事整个失败
      f = folders.folders[0]
      fallback = `建「${folderName}」失败（${made.error}），先收进「${f?.name || '默认'}」`
    }
  }
  if (!f) return { ok: false, error: '连默认收藏夹都没有' }
  const j = await post('/x/v3/fav/resource/deal', c, {
    rid: v.aid, type: 2, add_media_ids: f.id, del_media_ids: '',
  })
  return { ok: ok(j), action: 'fav', bvid, title: v.title, folder: f.name, folderId: f.id, code: j.code, message: j.message, ...(fallback ? { fallback } : {}) }
}

/**
 * 给「评论」点赞 / 取消 —— 跟视频点赞不是同一个接口。
 * 主人 2026-10-25 15:53：「你看到喜欢的评论可以给评论点赞」。
 * 实测 POST /x/v2/reply/action {oid:aid, type:1, rpid, action:1|0} → code 0；
 * 回查一级评论列表里那条 action=1、like 计数 +1，确认生效。
 */
export async function commentLike(bvid, rpid, on = true) {
  const c = credential()
  if (!c) return { ok: false, error: '没有凭证' }
  const v = await view(bvid)
  if (!v.ok) return v
  if (!rpid) return { ok: false, error: '要评论的 rpid' }
  const j = await post('/x/v2/reply/action', c, { oid: v.aid, type: 1, rpid, action: on ? 1 : 0 })
  return {
    ok: ok(j), action: on ? 'like-comment' : 'unlike-comment',
    bvid, aid: v.aid, rpid: String(rpid), code: j.code, message: j.message,
  }
}

/**
 * 关注 / 取关一个 UP 主 —— 主人 2026-10-25 15:53：「你刷视频看到喜欢的up主也可以关注」。
 * POST /x/relation/modify {fid:mid, act:1 关注 / 2 取关, re_src:11 视频页}
 * 关系状态看 /x/relation?fid= 的 attribute：**2 = 已关注，6 = 互关**（0 未关注）。
 * 2026-10-25 15:5x 实测：关注后 attribute 从 0 → 2，关注列表 /x/relation/followings 里能看到。
 */
export async function follow(mid, on = true) {
  const c = credential()
  if (!c) return { ok: false, error: '没有凭证' }
  const id = Number(mid)
  if (!id) return { ok: false, error: '要 UP 主的 mid' }
  const before = await relation(c, id)
  const j = await post('/x/relation/modify', c, { fid: id, act: on ? 1 : 2, re_src: 11 })
  const after = ok(j) ? await relation(c, id) : null
  return {
    ok: ok(j), action: on ? 'follow' : 'unfollow', mid: id,
    followedBefore: isFollowed(before?.attribute),
    followedAfter: isFollowed(after?.attribute) ? true : (after ? false : null),
    attributeAfter: after?.attribute ?? null,
    code: j.code, message: j.message,
  }
}

/** 关注关系：attribute 2 = 已关注，6 = 互关（1 在个别老文档里是悄悄关注，也一起算） */
export function isFollowed(attribute) {
  return attribute === 1 || attribute === 2 || attribute === 6 || attribute === 7
}

/** 关系状态：看 isFollowed，别看原本的 attribute */
export async function relation(c, mid) {
  const cc = c || credential()
  if (!cc) return null
  const j = await get('/x/relation', cc, { fid: mid })
  return j?.code === 0 ? j.data : null
}

/** 三连：点赞 + 投币 + 收藏（投币要花钱，默认只投 1 枚） */
export async function triple(bvid, { folder = '世界之眼', coins = 1 } = {}) {
  const r1 = await like(bvid, true)
  const r2 = await coin(bvid, coins)
  const r3 = await fav(bvid, folder)
  return {
    ok: Boolean(r1.ok || r2.ok || r3.ok),
    bvid, title: r1.title || r2.title || r3.title,
    parts: { like: r1, coin: r2, fav: r3 },
  }
}
