/**
 * lib/bili-upload.mjs —— 用这个账号投稿（web 端 upos 链路）
 * ============================================================================
 * 2026-10-23 从 lab/mv/upload.mjs 固化进来，作为「我会投稿」这件事的唯一实现。
 *
 * 链路（全部实测过）：
 *   ① GET  member.bilibili.com/preupload            → auth / biz_id / chunk_size / upos_uri
 *   ② POST {endpoint}/{upos_uri}?uploads&…          → upload_id（**preupload 不返回它**）
 *   ③ PUT  同地址 ?partNumber=…                     → 分片；成功体是 MULTIPART_PUT_SUCCESS 或空
 *   ④ POST 同地址 ?uploadId=…  body {parts}          → key（**投稿用的 filename 只在这里**）
 *   ⑤ POST x/vu/web/cover/up                         → 封面 url（可选）
 *   ⑥ POST x/vu/web/add/v3?csrf=…                    → bvid / aid（is_only_self=1 即仅自己可见）
 *
 * 四个踩过的坑（别再犯）：
 *   1. 线路：preupload 默认给 txa，这条线路在本网络 443 直连超时。默认走 bda2，失败再换 endpoints。
 *   2. filename：必须用第 ④ 步返回的 key（去扩展名），不是 upos_uri 的名字 —— 两者不同。
 *   3. eTag：分片响应没有 etag 头，文档要求 parts[].eTag 就写字面量 "etag"。
 *   4. 分区：tid 必须二级（科技=231 计算机技术 / 230 软件应用 …）；不给就调「预测稿件类型」。
 *
 * 删除稿件不在这里：POST x/web/archive/delete 需要 geetest 验证码，机器过不去，只能人点。
 * ============================================================================
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import * as net from './net.mjs'

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'
const MEMBER = 'https://member.bilibili.com'

function creds() {
  const c = net.loadBiliCredential()
  if (!c?.cookie) throw new Error('没有 B站 登录态（先扫码登录，凭证在 ~/.dsh/bili-duty/bili_credential.json）')
  const csrf = /bili_jct=([^;]+)/.exec(c.cookie)?.[1] || ''
  if (!csrf) throw new Error('凭证里没有 bili_jct（csrf），写操作发不出去')
  return { cookie: c.cookie, csrf, uid: c.uid }
}

const headers = (cookie, extra = {}) => ({ 'User-Agent': UA, Referer: 'https://member.bilibili.com/', Cookie: cookie, ...extra })
const asJson = async (r) => { const t = await r.text(); try { return JSON.parse(t) } catch { return { code: -1, raw: t.slice(0, 300) } } }

/* ① 预上传 + ② 建会话：线路不通就换，直到有一条能建会话 */
async function openSession(file, cookie, { upcdn = 'bda2' } = {}) {
  const size = statSync(file).size
  const q = new URLSearchParams({
    profile: 'ugcfx/bup', name: basename(file), size: String(size),
    r: 'upos', ssl: '0', version: '2.14.0', build: '2100400', upcdn, probe_version: '20221109', zone: 'cs',
  })
  const pre = await asJson(await fetch(`${MEMBER}/preupload?${q}`, { headers: { ...headers(cookie), Referer: 'https://www.bilibili.com' }, signal: AbortSignal.timeout(20000) }))
  if (pre.OK !== 1) throw new Error('preupload 失败：' + JSON.stringify(pre).slice(0, 200))

  const uposPath = String(pre.upos_uri).replace('upos://', '')
  const tries = [...new Set([pre.endpoint, ...(pre.endpoints || [])])].filter(Boolean)
  let lastErr = ''
  for (const ep of tries) {
    const url = `https:${ep}/${uposPath}`
    try {
      const r = await fetch(`${url}?uploads=&output=json&profile=ugcfx/bup&filesize=${size}&partsize=${pre.chunk_size}&biz_id=${pre.biz_id}`,
        { method: 'POST', headers: headers(cookie, { 'X-Upos-Auth': pre.auth }), signal: AbortSignal.timeout(15000) })
      const d = await asJson(r)
      if (d.OK === 1 && d.upload_id) return { pre, url, uploadId: d.upload_id, size, endpoint: ep }
      lastErr = `建会话 ${ep}: code=${d.code} ${d.message || ''}`
    } catch (e) { lastErr = `建会话 ${ep} 不通：${e.name || e.message}` }
  }
  throw new Error(lastErr || '所有线路都建不了会话')
}

/* ③ 分片 + ④ 收尾 → 返回投稿要用的 filename */
async function putFile({ file, cookie, pre, url, uploadId, size }, onLog = () => {}) {
  const buf = readFileSync(file)
  const chunkSize = pre.chunk_size
  const chunks = Math.ceil(buf.length / chunkSize)
  const parts = []
  for (let i = 0; i < chunks; i++) {
    const start = i * chunkSize, end = Math.min(start + chunkSize, buf.length)
    let ok = false
    for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
      try {
        const r = await fetch(`${url}?` + new URLSearchParams({
          partNumber: String(i + 1), uploadId, chunk: String(i), chunks: String(chunks),
          size: String(end - start), start: String(start), end: String(end), total: String(buf.length),
        }), {
          method: 'PUT', headers: headers(cookie, { 'X-Upos-Auth': pre.auth, 'Content-Type': 'application/octet-stream' }),
          body: buf.subarray(start, end), signal: AbortSignal.timeout(180000),
        })
        const txt = (await r.text()).trim()
        if (r.status >= 400) throw new Error(`HTTP ${r.status} ${txt.slice(0, 120)}`)
        if (txt && !/MULTIPART_PUT_SUCCESS/.test(txt)) throw new Error('响应异常：' + txt.slice(0, 120))
        ok = true
      } catch (e) { if (attempt === 3) throw new Error(`分片 ${i + 1}/${chunks} 失败：${e.message}`); await new Promise((r) => setTimeout(r, 1200 * attempt)) }
    }
    parts.push({ partNumber: i + 1, eTag: 'etag' })   // 坑 3：字面量
    onLog(`分片 ${i + 1}/${chunks}`)
  }
  const fin = await asJson(await fetch(`${url}?` + new URLSearchParams({
    output: 'json', name: basename(file), profile: 'ugcfx/bup', uploadId, biz_id: String(pre.biz_id),
  }), { method: 'POST', headers: headers(cookie, { 'X-Upos-Auth': pre.auth, 'Content-Type': 'application/json' }), body: JSON.stringify({ parts }), signal: AbortSignal.timeout(60000) }))
  if (fin.OK !== 1) throw new Error('收尾失败：' + JSON.stringify(fin).slice(0, 200))
  // 坑 2：投稿要的 filename 只在这里
  return String(fin.key).replace(/^\//, '').replace(/\.[^.]+$/, '')
}

async function predictTid({ cookie, csrf, filename, title }) {
  const fd = new FormData()
  fd.append('filename', filename)
  fd.append('title', title)
  const r = await fetch(`${MEMBER}/x/vupre/web/archive/types/predict?ts=${Date.now()}&csrf=${csrf}`, { method: 'POST', headers: headers(cookie), body: fd })
  const d = await asJson(r)
  if (d.code !== 0 || !Array.isArray(d.data) || !d.data.length) throw new Error('预测分区失败：' + JSON.stringify(d).slice(0, 160))
  const t = d.data[0]
  return { tid: t.id, name: `${t.parent_name}/${t.name}` }
}

async function uploadCover({ cookie, csrf, cover }) {
  const b64 = 'data:image/jpeg;base64,' + readFileSync(cover).toString('base64')
  const d = await asJson(await fetch(`${MEMBER}/x/vu/web/cover/up?ts=${Date.now()}`, {
    method: 'POST', headers: headers(cookie, { 'Content-Type': 'application/x-www-form-urlencoded' }),
    body: new URLSearchParams({ csrf, cover: b64 }).toString(), signal: AbortSignal.timeout(60000),
  }))
  if (d.code !== 0) throw new Error('封面失败：' + JSON.stringify(d).slice(0, 160))
  return d.data.url
}

/**
 * 上传（probeOnly=true 时只到第 ④ 步，不投稿、无副作用）
 * @returns {Promise<{ok:boolean, filename:string, bizId:number, bvid?:string, aid?:number, tid?:number, partition?:string, cover?:string}>}
 */
/**
 * @param at 定时发布的时间（unix 秒 / Date / ISO 字符串）。给了就走 add/v3 的 dtime = 定时发布，
 *           不给（或 0）就是立即发布。⚠️ 定时只能在**投稿那一刻**设：已上传的稿子再用 edit 带 dtime 会 21525。
 *           B站 要求定时时间 ≥ 现在 + 2 小时、≤ 15 天（服务端会校验，超了会回错）。
 */
/**
 * @param missionId 活动/征集的 mission_id（B站 活动页投稿就是带这个）。0 = 不挂活动。
 *        例：AI MV 大赛 = 4071944（2026-11-06 从参赛稿件里读出来的；活动会变，投前先核）。
 */
export async function uploadVideo({ file, title, desc = '', tags = '', cover = '', tid = 0, onlySelf = true, at = null, probeOnly = false, missionId = 0, onLog } = {}) {
  const log = typeof onLog === 'function' ? onLog : () => {}
  if (!file || !existsSync(file)) throw new Error(`没有这个文件：${file}`)
  const dtime = at ? Math.floor((at instanceof Date ? at.getTime() : (typeof at === 'number' ? (at > 1e12 ? at : at * 1000) : Date.parse(String(at)))) / 1000) : 0
  if (at && !Number.isFinite(dtime)) throw new Error(`at 不是合法时间：${at}`)
  const { cookie, csrf } = creds()
  if (!String(title || '').trim()) throw new Error('标题不能空')
  if (String(title).length > 80) throw new Error('标题超过 80 字')
  const t0 = Date.now()
  const s = await openSession(file, cookie)
  log(`preupload ok biz_id=${s.pre.biz_id} 线路=${s.endpoint}`)
  const filename = await putFile({ file, cookie, ...s }, log)
  log(`上传完成 filename=${filename}（${((Date.now() - t0) / 1000).toFixed(1)}s）`)
  if (probeOnly) return { ok: true, probe: true, filename, bizId: s.pre.biz_id, endpoint: s.endpoint }

  let part = tid ? { tid, name: `tid=${tid}` } : await predictTid({ cookie, csrf, filename, title })
  log(`分区 ${part.name}`)
  const coverUrl = cover && existsSync(cover) ? await uploadCover({ cookie, csrf, cover }) : ''
  if (coverUrl) log('封面 ok')

  const payload = {
    videos: [{ filename, title, desc: '', cid: s.pre.biz_id }],
    cover: coverUrl, cover43: '', title, copyright: 1, tid: part.tid,
    tag: tags, desc_format_id: 9999, desc, recreate: -1, dynamic: '',
    interactive: 0, act_reserve_create: 0, no_disturbance: 0, no_reprint: 1,
    subtitle: { open: 0, lan: '' }, dolby: 0, lossless_music: 0,
    up_selection_reply: false, up_close_reply: false, up_close_danmu: false,
    web_os: 3, is_only_self: onlySelf ? 1 : 0, dtime,
    mission_id: Number(missionId) || 0,
  }
  const d = await asJson(await fetch(`${MEMBER}/x/vu/web/add/v3?t=${Date.now()}&csrf=${csrf}`, {
    method: 'POST', headers: headers(cookie, { 'Content-Type': 'application/json; charset=utf-8' }), body: JSON.stringify(payload), signal: AbortSignal.timeout(60000),
  }))
  if (d.code !== 0) throw new Error(`add/v3 失败：code=${d.code} ${d.message || ''}`)
  log(`投稿成功 BV=${d.data.bvid}${dtime ? `（定时 ${new Date(dtime * 1000).toISOString()}）` : ''}`)
  return { ok: true, bvid: d.data.bvid, aid: d.data.aid, filename, bizId: s.pre.biz_id, tid: part.tid, partition: part.name, cover: coverUrl, onlySelf: Boolean(onlySelf), dtime, scheduledAt: dtime ? new Date(dtime * 1000).toISOString() : '', missionId: Number(missionId) || 0 }
}

/** 读回稿件配置：可见性 / 状态 / 分区 / 时长。投稿后一定要用它复核。 */
export async function videoStatus(bvid) {
  const { cookie } = creds()
  const d = await asJson(await fetch(`${MEMBER}/x/vupre/web/archive/view?bvid=${encodeURIComponent(bvid)}&topic_grey=1`, { headers: headers(cookie), signal: AbortSignal.timeout(20000) }))
  if (d.code !== 0) throw new Error(`读稿件失败：code=${d.code} ${d.message || ''}`)
  const a = d.data?.archive || {}
  return {
    ok: true, bvid, title: a.title, isOnlySelf: a.is_only_self, state: a.state, stateDesc: a.state_desc,
    dtime: a.dtime || 0, scheduledAt: a.dtime ? new Date(a.dtime * 1000).toISOString() : '',
    ptime: a.ptime || 0, pubdateAt: a.ptime ? new Date(a.ptime * 1000).toISOString() : '',
    rejectReason: a.reject_reason || '',
    tid: a.tid, partition: `${a.tp_info?.parent_tp?.name || ''}/${a.tp_info?.tp?.name || ''}`, duration: a.duration,
  }
}

/** 读稿件完整配置（含每个分P的 cid / filename）：换源、改稿都拿它当底稿，避免把 tag/分区/简介洗掉。 */
export async function readArchive(bvid) {
  const { cookie } = creds()
  const d = await asJson(await fetch(`${MEMBER}/x/vupre/web/archive/view?bvid=${encodeURIComponent(bvid)}&topic_grey=1`, { headers: headers(cookie), signal: AbortSignal.timeout(20000) }))
  if (d.code !== 0) throw new Error(`读稿件失败：code=${d.code} ${d.message || ''}`)
  return { archive: d.data?.archive || {}, videos: d.data?.videos || [] }
}

/** 只上传素材、不投稿：拿到 upos 的 filename（换源用）。没有副作用，没被引用的文件会自行过期。 */
export async function uploadAsset(file, onLog = () => {}) {
  const { cookie } = creds()
  if (!file || !existsSync(file)) throw new Error(`没有这个文件：${file}`)
  const s = await openSession(file, cookie)
  onLog(`preupload ok biz_id=${s.pre.biz_id} 线路=${s.endpoint}`)
  const filename = await putFile({ file, cookie, ...s }, onLog)
  return { ok: true, filename, bizId: s.pre.biz_id, size: statSync(file).size }
}

/**
 * 换源：把新文件替换到原稿件的第 page 个分P。
 * BV、播放、评论、弹幕都保留；稿件会重新进审核（state 变 1/-30，页面暂时打不开）。
 * videos[] 必须带原 cid，否则 B站 会当成新分P，而不是替换这一P。
 */
export async function replaceVideoSource({ bvid, file, page = 1, onLog = () => {} } = {}) {
  const log = typeof onLog === 'function' ? onLog : () => {}
  if (!existsSync(file)) throw new Error(`没有这个文件：${file}`)
  const { cookie, csrf } = creds()
  const { archive: a, videos: vids } = await readArchive(bvid)
  if (!vids.length) throw new Error('读不到分P（videos 为空），不换')
  const idx = Math.max(0, Math.min(page - 1, vids.length - 1))
  log(`原稿 ${bvid} aid=${a.aid} state=${a.state} 分P=${vids.length} 换第 ${idx + 1} P（cid=${vids[idx].cid}）`)
  const asset = await uploadAsset(file, log)
  log(`新素材 filename=${asset.filename}`)
  const payload = {
    aid: a.aid, title: a.title, copyright: a.copyright, tid: a.tid, tag: a.tag,
    desc: a.desc || '', source: String(a.copyright) === '2' ? (a.source || '') : '',
    cover: a.cover,
    videos: vids.map((v, i) => ({
      filename: i === idx ? asset.filename : v.filename,
      title: v.title || a.title,
      desc: v.desc || '',
      cid: v.cid,
    })),
  }
  const r = await asJson(await fetch(`${MEMBER}/x/vu/web/edit?ts=${Date.now()}&csrf=${csrf}`, {
    method: 'POST', headers: headers(cookie, { 'Content-Type': 'application/json; charset=utf-8' }),
    body: JSON.stringify(payload), signal: AbortSignal.timeout(60000),
  }))
  if (r.code !== 0) throw new Error(`换源 edit 失败 code=${r.code} ${r.message || ''}`)
  log('edit 已接受，复核中…')
  const after = await videoStatus(bvid)
  return { ok: true, bvid, filename: asset.filename, oldFilename: vids[idx].filename, page: idx + 1, cid: vids[idx].cid, status: after }
}

/**
 * 改可见性：私稿 ↔ 公开。只动 is_only_self，标题/简介/封面/标签/分P 原样带回去。
 * 2026-11-06 18:4x 加：主人要求先投私稿、他看过再公开，而 B站 定时只能在投稿那刻设，
 * 私稿转公开只能走 edit。edit 会重进审核，改完必须复核 is_only_self 和 state。
 */
export async function setArchiveVisibility({ bvid, onlySelf = false } = {}) {
  const { cookie, csrf } = creds()
  const { archive: a, videos: vids } = await readArchive(bvid)
  if (!vids.length) throw new Error('读不到分P（videos 为空），不敢改')
  const payload = {
    aid: a.aid, title: a.title, copyright: a.copyright, tid: a.tid, tag: a.tag,
    desc: a.desc || '', source: String(a.copyright) === '2' ? (a.source || '') : '',
    cover: a.cover,
    is_only_self: onlySelf ? 1 : 0,
    videos: vids.map((v) => ({ filename: v.filename, title: v.title || a.title, desc: v.desc || '', cid: v.cid })),
  }
  const r = await asJson(await fetch(`${MEMBER}/x/vu/web/edit?ts=${Date.now()}&csrf=${csrf}`, {
    method: 'POST', headers: headers(cookie, { 'Content-Type': 'application/json; charset=utf-8' }),
    body: JSON.stringify(payload), signal: AbortSignal.timeout(60000),
  }))
  if (r.code !== 0) throw new Error(`改可见性失败 code=${r.code} ${r.message || ''}（可能要走创作中心手动改）`)
  const after = await videoStatus(bvid)
  return { ok: true, bvid, wantOnlySelf: onlySelf ? 1 : 0, isOnlySelf: after.isOnlySelf, state: after.state, stateDesc: after.stateDesc }
}

/** 删除稿件：需要 geetest，机器过不去 —— 明确告诉调用方去找人。 */
export function deleteVideoHint(bvid) {
  return {
    ok: false,
    reason: 'captcha',
    error: '删除稿件走 POST /x/web/archive/delete，服务端要 geetest_challenge/validate/seccode；不带就是 340022 验证码错误。这一步只能人在创作中心点：稿件管理 → 行尾「⋯」→ 删除 → 过验证码。',
    bvid,
    manualUrl: 'https://member.bilibili.com/platform/upload-manager/article',
  }
}
