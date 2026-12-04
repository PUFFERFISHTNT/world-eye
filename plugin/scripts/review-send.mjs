#!/usr/bin/env node
/**
 * scripts/review-send.mjs —— 审核台「发送」的执行者
 * ============================================================================
 * 2026-11-01 20:0x 主人：「审核台变成一条一条的卡片，我可以选择删除或者编辑或者发送
 * （发送就走发送流程并检查是否正常发送）……也可以一键全部发送」
 *
 * 所以控制台点「发送」不是前端假装一下：它 spawn 这个脚本，真走 lib/core.mjs 的
 * publishComment（楼中楼/一级评论、脱敏、圈地、额度、可见性回查都在里面），
 * 发完把 rpid / state / 失败原因写回队列，控制台再拉一遍显示在卡片上。
 *
 * 用法：
 *   node scripts/review-send.mjs A363 A364
 *   node scripts/review-send.mjs --all
 * 输出：每行一个 JSON（给控制台解析），最后一行 done。
 *   {"type":"item","id":"A363","ok":true,"rpid":"...","visibility":{"state":0},...}
 *   {"type":"done","sent":1,"failed":0,"total":1}
 * 不加 --json 时人也能看（同样的 JSON，只是没缩进）。
 * ============================================================================
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createWorld } from '../lib/core.mjs'
import * as review from '../lib/review.mjs'
import { nudgeDoor } from '../lib/door-nudge.mjs'

const ROOT = process.env.WORLD_EYE_HOME || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'world-eye')
const argv = process.argv.slice(2)
const wantAll = argv.includes('--all')
const noSync = argv.includes('--no-sync')
let ids = argv.filter((a) => /^A\d+$/i.test(a)).map((s) => s.toUpperCase())
const sentItems = [] // 这一批发出去的，最后合成一张「评论台 · 已发出」卡（2026-11-03 03:3x 主人）

/* 2026-11-03 02:4x 主人：「我如果审核台把评论发了，你能收到消息。及时更新记忆。」
 * 每发出/失败一条就落 review/events.jsonl；记忆投影会把它带进下一班门房/醒来的开头，
 * 这样我不会再拿「待审」当现在。 */
function noteReviewEvent(kind, item, extra = {}) {
  try {
    appendFileSync(join(ROOT, 'review', 'events.jsonl'), JSON.stringify({
      at: new Date().toISOString(), kind, id: String(item?.id || ''), by: 'console',
      text: String(item?.text || '').slice(0, 160), ref: String(item?.ref || item?.bvid || ''), ...extra,
    }) + '\n')
  } catch { /* 事件写不进不影响发送 */ }
  /* 2026-11-03 03:0x 主人：「过审塞队列可以开」——发出/失败要当场递进跑着的门房班。 */
  if (kind === 'sent' || kind === 'failed') {
    const id = String(item?.id || '')
    nudgeDoor(kind === 'sent'
      ? `${id} 已经发出去了${extra?.rpid ? `（rpid ${extra.rpid}）` : ''}。核实有没有回复，把记忆里的「待审」改掉。`
      : `${id} 发送失败了：${String(extra?.error || '未知原因')}。核实要不要重排。`, { kind, id })
  }
}

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const err = (m) => process.stderr.write(String(m) + '\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (!existsSync(join(ROOT, 'review', 'queue.json'))) {
  out({ type: 'fatal', error: `找不到审核队列：${join(ROOT, 'review', 'queue.json')}` })
  process.exit(2)
}

const q0 = review.loadQueue(ROOT)
if (wantAll) {
  ids = q0.items.filter((x) => x.status === 'pending').map((x) => x.id)
}
if (!ids.length) {
  out({ type: 'done', sent: 0, failed: 0, total: 0, note: '没有要发的（只发待审；失败的单条重试）' })
  process.exit(0)
}

const DRY = process.env.REVIEW_SEND_DRY === '1' // 只给本地自测用：不碰 B站，假装发成功
const world = createWorld({ home: ROOT, log: (m) => err(m) })

/** 抖音稿子走抖音那条链路（B站 的 publishComment 不认抖音 cid） */
async function sendDouyin(item) {
  const awemeId = String(item.ref || '').trim()
  if (!awemeId) return { ok: false, error: '抖音稿子缺 ref（aweme id），发不了' }
  const isReply = item.kind === 'reply'
  const r = await world.douyinCall(isReply ? 'reply' : 'comment', {
    awemeId,
    ...(isReply ? { cid: String(item.targetId || item.replyTo || '') } : {}),
    text: String(item.text || ''),
    force: true, // 主人在审核台亲手点的发送 = 当场点名
    sticker: 'none',
  })
  if (!r || r.ok === false) return { ok: false, error: String(r?.error || '抖音发送失败') }
  return { ok: true, rpid: String(r.cid || r.commentId || r.rpid || ''), visibility: r.verify || null }
}

/** 动态稿子：没有 bvid/楼层，走 publishDynamic（带图时先上传，夜里那闸被 force 越过） */
async function sendBiliDynamic(item) {
  const r = await world.publishDynamic({
    text: String(item.text || ''),
    images: Array.isArray(item.images) ? item.images : [],
    topicId: Number(item.topicId) || 0,
    reviewApproved: true,
    force: true, // 主人在审核台亲手点的发送 = 当场点名
  })
  if (!r || r.ok === false) return { ok: false, error: String(r?.error || '动态没发出去'), reason: r?.reason || '' }
  return { ok: true, rpid: String(r.dynamicId || ''), visibility: null, publishedText: String(r.publishedText || '') }
}

async function sendBili(item) {
  if (!String(item.bvid || '').trim()) return { ok: false, error: '这条没有 bvid' }
  const r = await world.publishComment({
    bvid: String(item.bvid),
    text: String(item.text || ''),
    replyTo: item.kind === 'reply' ? Number(item.replyTo) || 0 : 0,
    notify: Boolean(item.notify),
    sticker: String(item.sticker || 'none'),
    /* 2026-11-03 03:5x 主人：「控制台里面的评论如果我点击发送代表是强制发送，不用拦，
     * 因为我已经看过了」——只传 reviewApproved 还不够：私人信息闸 / 注入闸 / 圈地 / 额度
     * 这几道只看 force，会把他亲手点过的稿子又打回去。点「发送」= 当场点名，带 force。 */
    reviewApproved: true,
    force: true,
  })
  if (!r || r.ok === false) {
    return {
      ok: false,
      error: String(r?.error || 'B站 没有返回 ok'),
      reason: r?.reason || '',
      visibility: r?.visibility || null,
    }
  }
  return {
    ok: true,
    rpid: String(r.rpid || ''),
    visibility: r?.visibility || null,
    publishedText: String(r.publishedText || ''),
    dm: r?.dm || null,
  }
}

let sent = 0
let failed = 0
for (const id of ids) {
  const cur = review.loadQueue(ROOT).items.find((x) => String(x.id).toUpperCase() === id)
  if (!cur) { failed++; out({ type: 'item', id, ok: false, error: '队列里找不到这条' }); continue }
  if (cur.status === 'sent') { out({ type: 'item', id, ok: true, skipped: 'already-sent', rpid: cur.sentRpid || '' }); continue }
  if (cur.status === 'deleted' || cur.status === 'rejected') {
    failed++
    out({ type: 'item', id, ok: false, error: `这条已经是「${cur.status}」，不发了` })
    continue
  }

  // 先落「发送中」：发到一半进程死了也不会让下一个人以为还没发而重发
  review.updateDraft(ROOT, id, { status: 'sending', sendingAt: new Date().toISOString(), error: '' })
  out({ type: 'start', id, text: cur.text })
  let r
  try {
    if (DRY) {
      await sleep(600)
      r = { ok: true, rpid: `DRY${id}`, visibility: { ok: true, found: true, state: 0 } }
    } else {
      r = cur.kind === 'dynamic'
        ? await sendBiliDynamic(cur)
        : String(cur.platform || '') === 'douyin' ? await sendDouyin(cur) : await sendBili(cur)
    }
  } catch (e) {
    r = { ok: false, error: String(e?.message || e) }
  }

  if (r.ok) {
    sent++
    const vis = r.visibility || null
    const warning = vis && vis.ok && vis.found && Number(vis.state) !== 0 ? `发出去了，但当前是审核态 state=${vis.state}（别人可能还看不到）` : ''
    review.updateDraft(ROOT, id, {
      status: 'sent',
      sentAt: new Date().toISOString(),
      sentRpid: String(r.rpid || ''),
      sentBy: 'console',
      error: warning,
      visibility: vis || undefined,
    })
    noteReviewEvent('sent', { ...cur, id }, { rpid: String(r.rpid || ''), warning: warning || '' })
    sentItems.push({ id, platform: cur.platform || 'bili', kind: cur.kind, text: cur.text, bvid: cur.bvid, targetAuthor: cur.targetAuthor, rpid: String(r.rpid || ''), url: cur.bvid ? `https://www.bilibili.com/video/${cur.bvid}` : (cur.kind === 'dynamic' ? (r.rpid ? `https://t.bilibili.com/${r.rpid}` : '') : '') })
    out({ type: 'item', id, ok: true, rpid: String(r.rpid || ''), visibility: vis, warning })
  } else {
    failed++
    review.updateDraft(ROOT, id, {
      status: 'failed',
      failedAt: new Date().toISOString(),
      error: String(r.error || '发送失败'),
      failReason: r.reason || '',
      visibility: r.visibility || undefined,
    })
    noteReviewEvent('failed', { ...cur, id }, { error: String(r.error || '发送失败'), reason: String(r.reason || '') })
    out({ type: 'item', id, ok: false, error: String(r.error || '发送失败'), reason: r.reason || '' })
  }
  await sleep(1200) // 连续发之间喘口气，别把自己送进风控
}

// 队列变了，飞书那篇审核台也重写一次（失败不影响已发结果）
if (!noSync && (sent || failed)) {
  try {
    const sync = await review.syncReviewDoc(ROOT, world.cfg().publish || {})
    out({ type: 'sync', ok: Boolean(sync.ok), error: sync.error || '' })
  } catch (e) {
    out({ type: 'sync', ok: false, error: String(e?.message || e) })
  }
}

/* 主人 2026-11-03 03:3x：「已发出的卡片和那个审核台有待审核的信息用一个类型的卡片，
 * 是和现在已有的其他卡片区分一下」——这一批发出去的合成一张橙卡「评论台 · 已发出」。 */
if (sentItems.length) {
  try {
    const b = world.cfg().feishu?.bot || {}
    if (b.enabled && b.openId) {
      const botm = await import('../lib/feishu-bot.mjs')
      const r = await botm.sendPublishCard(b.openId, sentItems, { state: 'sent' })
      out({ type: 'card', ok: Boolean(r.ok), error: r.error || '' })
    }
  } catch (e) { out({ type: 'card', ok: false, error: String(e?.message || e) }) }
}

out({ type: 'done', sent, failed, total: ids.length })
process.exit(0)
