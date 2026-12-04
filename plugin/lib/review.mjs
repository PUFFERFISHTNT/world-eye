/**
 * lib/review.mjs —— 评论审核台（2026-10-25 17:43 主人定的新规矩）
 * ============================================================================
 * 原话：「你从现在开始会评论要先写到文档里我审核一遍，审核通过你再发。
 *        现在进行一轮看看，包括醒来也是。到时候我和你说让你自己去自动回复不用给我看。」
 *
 * 所以这里做三件事：
 *   ① 把每条要发但还没审的评论写进本地队列 review/queue.json（只增不改历史，状态在条目上推进）
 *   ② 把整个队列渲染成一篇给人看的 markdown，整篇重写到飞书「评论审核台」文档
 *   ③ 给 scripts/review-comments.mjs 提供 list / sync / approve / reject / edit
 *
 * 设计原则：
 *   · 闸在 lib/core.mjs 的发布函数里，不靠我自觉 —— 醒来那轮也一样走这里；
 *   · 队列先落盘（快），再同步飞书（慢），同步失败也绝不把「没发」误报成「已发」；
 *   · 编号 A1/A2… 全局递增，主人在窗口里说「A3 过」就够，不用报 rpid。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as feishu from './feishu.mjs'

const QUEUE_VERSION = 1

export const queueFile = (root) => join(root, 'review', 'queue.json')

export function loadQueue(root) {
  const p = queueFile(root)
  if (!existsSync(p)) return { version: QUEUE_VERSION, seq: 0, lastNotifyAt: '', lastSyncAt: '', items: [] }
  try {
    const q = JSON.parse(readFileSync(p, 'utf8'))
    /* 2026-11-06 01:3x：`lastNotifiedPendingIds` 是「这张橙卡已经报过哪些待审稿」的账。
       原来这里只挑固定几个字段返回，把它吃掉了 —— 结果每次读都以为一条都没通知过，
       60 秒兜底会反复发同一张卡。以后队列上的顶层小字段一并保留，别再静默丢。 */
    return {
      version: QUEUE_VERSION,
      seq: Number(q.seq) || 0,
      lastNotifyAt: q.lastNotifyAt || '',
      lastNotifiedPendingIds: Array.isArray(q.lastNotifiedPendingIds) ? q.lastNotifiedPendingIds.map(String) : [],
      lastSyncAt: q.lastSyncAt || '',
      items: Array.isArray(q.items) ? q.items : [],
    }
  } catch {
    // 坏了不覆盖（可能是手写了一半），换个名字留着再重建
    try { writeFileSync(`${p}.broken-${Date.now()}`, readFileSync(p, 'utf8')) } catch { /* 留不住也不阻塞发布 */ }
    return { version: QUEUE_VERSION, seq: 0, lastNotifyAt: '', lastSyncAt: '', items: [] }
  }
}

export function saveQueue(root, q) {
  const p = queueFile(root)
  mkdirSync(join(root, 'review'), { recursive: true })
  const tmp = `${p}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(q, null, 2), 'utf8')
  // 原子替换：同步进程和门房可能同时读
  renameSync(tmp, p)
}

const oneLine = (s = '', n = 160) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

const replyUrl = (bvid, replyTo) => (bvid ? `https://www.bilibili.com/video/${bvid}${replyTo ? `#reply${replyTo}` : ''}` : '')

/** 加一条待审稿。同一视频、同一个父楼、同一段文字在 6 小时内不重复排队。 */
export function addDraft(root, d = {}) {
  const q = loadQueue(root)
  const text = String(d.text || '').trim()
  if (!text) throw new Error('待审稿正文是空的')
  // ⭐ 2026-10-29 抖音接进来：审核台还是同一个（契约 §5「抖音走同一个审核台」），
  //    这里只多认三个**可选**字段 platform / url / ref。不传 platform 时，
  //    去重键、条目字段、渲染结果与改动前**逐字节一致**（selftest 里有一条专门盯这个）。
  const platform = String(d.platform || '').trim()
  const pk = (x) => `${String(x.platform || '').trim() ? String(x.platform).trim() + ':' : ''}${String(x.bvid || '').toUpperCase()}|${Number(x.replyTo) || 0}|${x.text}`
  const key = `${platform ? platform + ':' : ''}${String(d.bvid || '').toUpperCase()}|${Number(d.replyTo) || 0}|${text}`
  const dup = q.items.find((x) => x.status === 'pending' && pk(x) === key)
  if (dup) return { ...dup, duplicate: true }
  q.seq = Number(q.seq || 0) + 1
  // ⭐ 2026-10-25 19:2x（主人在门房窗口：「下次不要再犯，找出问题，加强检查能力」）：
  //    18:38 那批有四条「回复」被记成「一级评论」发了出去 —— 稿子明明带着回复对象
  //    （rootId/replyTo/targetAuthor），kind 却传了 comment，approve 时照一级发。
  //    现在：只要带了回复对象，一律强制成 reply，并把 rootId/replyTo 补齐；
  //    一级评论只留给没有任何回复对象的新楼。
  const hasTarget = Boolean(Number(d.replyTo) || Number(d.rootId) || String(d.targetAuthor || '').trim() || String(d.targetText || '').trim())
  /* 2026-11-03 03:5x：B站动态也走同一个审核台（主人要「和主人信息/项目具体信息有关的进审核台」）。
     动态没有 bvid / 楼层，单独一个 kind，别被下面的「有回复对象就强制成 reply」吞掉。 */
  const isDynamic = d.kind === 'dynamic'
  const wantedKind = isDynamic ? 'dynamic' : (d.kind === 'comment' ? 'comment' : 'reply')
  const kindCoerced = !isDynamic && wantedKind === 'comment' && hasTarget
  const kind = kindCoerced ? 'reply' : wantedKind
  // ⭐ 2026-10-25 23:29 主人补的口径：「同一条评论回一次就够，如果这个人又发了一条，可以继续回复的。」
  //    所以卡的是**哪条评论**被回过了，不是「哪个人」：同一个 replyTo 默认只回一次（隔多久都算）；
  //    他要是又发了一条新评论（新 rpid），照常可以回。force 不进审核闸，不受影响。
  // ⭐ 2026-10-26 20:47 主人纠正（《乡愁》A126→A127）：「同一条在乡愁那种情况下可以回，因为你上条评论许下承诺
  //    去做一些事情…有了结果回复他，当然要进审核台，不过可以在他原评论再发一次。不是不能发两次的。」
  //    ⇒ 例外：上一条回复里答应了「读完/做完再回来跟你说」，现在有结果 → 带 followUp:true，
  //      允许在**原评论**下补第二条，仍落审核台由主人审。最多两条；第三条要主人点名（force 不走这里）。
  const target = Number(d.replyTo) || 0
  let followUpOf = ''
  if (kind === 'reply' && target) {
    const before = q.items.filter((x) =>
      x.kind === 'reply' &&
      String(x.bvid || '').toUpperCase() === String(d.bvid || '').toUpperCase() &&
      Number(x.replyTo) === target &&
      ['pending', 'sent', 'approved'].includes(x.status))
    if (before.length) {
      const prev = before[before.length - 1]
      if (!d.followUp) return { blocked: 'already-replied', of: prev }
      if (before.length >= 2) return { blocked: 'already-followed-up', of: prev, count: before.length }
      followUpOf = prev.id
    }
  }
  const item = {
    id: `A${q.seq}`,
    at: new Date().toISOString(),
    kind,
    kindCoerced: kindCoerced || undefined,
    bvid: String(d.bvid || ''),
    // 抖音稿子的三个可选字段（不传就是 undefined，JSON 里不会出现，老稿子形状不变）
    ...(platform ? { platform } : {}),
    ...(String(d.url || '').trim() ? { url: String(d.url).trim() } : {}),
    ...(String(d.ref || '').trim() ? { ref: String(d.ref).trim() } : {}),
    /* ⭐ 2026-10-29 18:4x：抖音的评论 id（cid）是 19 位，**超出 Number 能精确表示的范围**
       （7701908988875473701 存成数字就成了 …474000，回过去找不到那条评论）。
       所以原样留一份字符串 targetId；B站 的 rpid 用不上它，不传就不出现。 */
    ...(String(d.targetId || '').trim() ? { targetId: String(d.targetId).trim() } : {}),
    rootId: Number(d.rootId) || Number(d.replyTo) || 0,
    replyTo: Number(d.replyTo) || Number(d.rootId) || 0,
    text,
    sticker: String(d.sticker ?? 'auto'),
    notify: Boolean(d.notify),
    targetAuthor: String(d.targetAuthor || ''),
    targetText: String(d.targetText || ''),
    // ⭐ 2026-10-28 12:48 主人：「审核台那些我没看到评论原文啊。怎么回事」
    //    A215–A226 那批是一次性脚本直接调 addDraft，漏传了 targetText ——
    //    文档里「他那句：」整行不出现，他只看得到我的回复、看不到在回谁。
    //    现在：回帖稿缺原话就标记，渲染时**大声**写「原话没取到」，
    //    不再静默省略；scripts/backfill-target-text.mjs 专门补这一项。
    targetTextMissing: (kind === 'reply' && !String(d.targetText || '').trim()) || undefined,
    source: String(d.source || ''),
    // 2026-10-25 18:55 主人：「充电评论你要优先回复…不过放在最上面。」
    priority: Number(d.priority) || 0,
    // 2026-10-26 20:47：承诺兑现的补回，标出来让主人一眼看见「这是第 2 条」
    followUp: Boolean(d.followUp) || undefined,
    followUpOf: followUpOf || undefined,
    // 2026-10-31 19:0x 主人：「自动回复的评论如果谈到主人让我干……就先拦下来，
    // 等主人看过哦同意再发」——这类稿子只排队，不自动发；渲染时单独标红。
    ownerBrief: Boolean(d.ownerBrief) || undefined,
    // 动态要带的图（本地路径；审核台只列文件名，真发时再上传）
    ...(isDynamic && Array.isArray(d.images) && d.images.length ? { images: d.images.map((x) => String(x)) } : {}),
    ...(isDynamic && Number(d.topicId) ? { topicId: Number(d.topicId) } : {}),
    status: 'pending',
    sentRpid: '',
    sentAt: '',
    error: '',
  }
  q.items = [...q.items, item]
  saveQueue(root, q)
  return item
}

export function updateDraft(root, id, patch = {}) {
  const q = loadQueue(root)
  const i = q.items.findIndex((x) => String(x.id).toUpperCase() === String(id).toUpperCase())
  if (i < 0) return null
  const cur = q.items[i]
  /* 2026-11-09 19:1x：改了正文却没盖 editedAt，syncReviewDoc 的 adoptOwnerEdits 会认成
     「主人云端改的旧文」倒灌回来（A512 删「电先记着」第一次同步就被冲回去，第二次补了
     editedAt 才钉住）。正文一改就自己盖时间戳，别指望调用方记得。 */
  const touched = typeof patch.text === 'string' && patch.text !== cur.text && !patch.editedAt
  q.items[i] = { ...cur, ...patch, ...(touched ? { editedAt: new Date().toISOString() } : {}) }
  saveQueue(root, q)
  return q.items[i]
}

export function pendingItems(root) {
  return loadQueue(root).items.filter((x) => x.status === 'pending')
}

/**
 * 免审直发的记账（2026-10-31 18:4x 主人：「当然要保留你发评论的记录汇报给我。」）
 * 别人视频下的一级留言不再进审核台等审，但**必须留一条完整记录**：
 * 写进同一个队列，状态直接记 sent，标 auto，渲染时写「免审直发」。
 */
export function recordAutoSent(root, d = {}) {
  const item = addDraft(root, d)
  if (!item || item.blocked) return item
  return updateDraft(root, item.id, {
    status: 'sent',
    auto: true,
    sentAt: new Date().toISOString(),
    sentRpid: String(d.sentRpid || ''),
  })
}

/** 渲染成给人看的一篇 markdown。整篇重写，所以云端永远跟队列一致。 */
export function renderReviewMarkdown(root, publishCfg = {}) {
  const q = loadQueue(root)
  const pending = q.items.filter((x) => x.status === 'pending')
  // 显式按 Asia/Shanghai（+8）显示：headless 进程的 TZ 可能是 UTC，
  // 之前「写于」显示成 09:48、主人看到会以为我半夜写的。
  const local = (v) => {
    const t = new Date(v)
    if (Number.isNaN(t.getTime())) return ''
    return new Date(t.getTime() + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')
  }
  const today = local(new Date().toISOString()).slice(0, 10)
  // 2026-10-25 23:30：主人翻不到 A35 —— 旧版只留最后 15 条，今天发出去的会被挤掉。
  // 现在：今天发过的全留，再补最近 15 条旧的，翻得到每一条已发的。
  const doneAll = q.items.filter((x) => x.status !== 'pending')
  const doneToday = doneAll.filter((x) => local(x.sentAt || x.at).slice(0, 10) === today)
  const doneOlder = doneAll.filter((x) => !doneToday.includes(x)).slice(-15)
  const done = [...doneToday, ...doneOlder].reverse()
  const stamp = local(new Date().toISOString())
  const sentToday = q.items.filter((x) => x.status === 'sent' && local(x.sentAt).slice(0, 10) === today).length

  const lines = []
  lines.push('# 评论审核台')
  lines.push('')
  lines.push('> 规矩（2026-10-25 17:43 主人定）：评论先写到这里，他审过我才发；醒来那轮也一样。')
  lines.push('> 通过就说「A3 过」；要改就说「A3 改成……」（也可以直接在这篇里改，改完跟我说一声）；不要就说「A3 不发」。')
  lines.push('> 配图不在这里审：发的时候我自己挑（楼中楼本来就不能带图），你只看文字。')
  lines.push('')
  lines.push(`**更新**：${stamp}　·　**待审** ${pending.length} 条　·　**审核台发出** ${sentToday} 条`)
  // ⭐ 2026-10-28 12:48：他说的「没看到评论原文」= 稿子缺 targetText。
  //    缺了就在最上面报数量，别让他一份份翻才发现。
  // 只有 reply 才需要「他那句」；comment / dynamic 本来就没有被回的人
  const noOriginal = pending.filter((x) => x.kind === 'reply' && !String(x.targetText || '').trim())
  if (noOriginal.length) {
    lines.push('')
    lines.push(`> ⚠️ **有 ${noOriginal.length} 条没带原话**（${noOriginal.map((x) => x.id).join('、')}）：这些先别审，等我补上「他那句」再发。`)
  }
  lines.push('')

  if (!pending.length) {
    lines.push('## 待审（0）')
    lines.push('')
    lines.push('（现在没有待审的。新的评论稿会自动加到这里。）')
    lines.push('')
  } else {
    lines.push(`## 待审（${pending.length}）`)
    lines.push('')
    // 2026-10-25 18:55 主人：充电的人先回、放最上面。
    const ordered = [...pending].sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0))
    for (const it of ordered) {
      const who = it.targetAuthor ? `回复 · ${it.targetAuthor}` : (it.kind === 'comment' ? '一级评论' : it.kind === 'dynamic' ? 'B站动态' : '回复')
      lines.push(`### ${it.id}｜${who}`)
      lines.push('')
      if (Number(it.priority)) lines.push('- 💛 **充电的人**（主人 18:55：优先回、放最上面；19:20：**正文必须谢一句充电**）')
      // 2026-10-31 19:0x：谈到主人让我做的事 —— 自动回复先拦下，等主人点头
      if (it.ownerBrief) lines.push('- 🛑 **谈到「主人让我做的事」**（2026-10-31 19:0x 主人：这种先拦下来，等我看过同意再发）')
      // 2026-10-26 20:47 主人：承诺兑现的补回可以在同一条原评论下再发一次 —— 标出来，别让审稿的人以为是重复刷楼
      if (it.followUp) lines.push(`- 🔁 **第 2 条（兑现承诺补回）**：上一条 ${it.followUpOf || ''} 里答应了事，做完回来回话（主人 20:47 允许，仍要审）`)
      // 动态没有视频/楼层——单独一行说清它会发到动态首页，不是评论区
      if (it.kind === 'dynamic') {
        lines.push('- 位置：**B站动态（发到动态首页，不是评论区）**')
      } else if (String(it.platform || '') === 'douyin') {
        const ref = String(it.ref || '')
        const link = String(it.url || '') || (ref ? `https://www.douyin.com/video/${ref}` : '')
        lines.push(`- 抖音：${ref || '-'}  ${link}`)
      } else {
        lines.push(`- 视频：${it.bvid}  ${replyUrl(it.bvid, it.replyTo)}`)
      }
      // 抖音的 cid 是 19 位，存成数字会掉尾巴（…46105 显示成 …46000）—— 审稿时给人看原样的字符串
      if (it.kind === 'reply' && String(it.platform || '') === 'douyin') {
        lines.push(`- 楼：回评论 ${it.targetId || it.replyTo || '-'}`)
      } else if (it.kind === 'reply') lines.push(`- 楼：root ${it.rootId || '-'} / 父 ${it.replyTo || '-'}`)
      // ⚠️ 2026-10-25 19:2x：一级评论要能在审稿时一眼看出来 —— 它会出现在视频评论区
      //    最下面，不在任何人的楼里。四条回错楼的稿子就是被当成普通稿子批量「过」掉的。
      if (it.kind === 'comment') lines.push('- ⚠️ **一级评论（新楼）**：会挂在视频评论区、不在任何人的楼里。如果是回某个人，停下——该走楼中楼。')
      if (it.targetText) lines.push(`- 他那句：「${oneLine(it.targetText, 120)}」`)
      // 2026-10-28 12:48：缺原话不许静默 —— 审稿的人看不到在回谁，等于没法审。
      else if (it.kind === 'reply') lines.push('- 他那句：⚠️ **原话没取到**（这条先别审，等我补）')
      const picNote = it.kind === 'dynamic'
        ? (Array.isArray(it.images) && it.images.length ? `自带 ${it.images.length} 张：${it.images.map((x) => String(x).split('/').pop()).join('、')}` : '不带图')
        : it.kind === 'reply' ? '不带图（楼中楼不能带图）' : it.sticker === 'none' ? '不带图' : it.sticker === 'auto' ? '自动挑一张' : it.sticker
      lines.push(`- 配图：${picNote}${it.notify ? '　·　带 @ 主人' : ''}`)
      lines.push(`- 写于：${local(it.at)}`)
      lines.push('- 正文：')
      lines.push('')
      for (const para of String(it.text).split('\n')) lines.push(para)
      lines.push('')
      lines.push(`- 状态：**待审**（回我「${it.id} 过」就发）`)
      lines.push('')
    }
  }

  lines.push(`## 最近处理（${done.length}｜今天发出的都在这里）`)
  lines.push('')
  if (!done.length) lines.push('（还没有。）')
  for (const it of done) {
    const tag = it.status === 'sent' ? `${it.auto ? '免审直发' : '已发'} ${it.sentRpid || ''}` : it.status === 'rejected' ? '主人说不发' : it.status === 'failed' ? `发送失败：${oneLine(it.error, 60)}` : it.status
    /* 2026-11-06 01:3x 主人 11-05 03:2x 报「审核台已发历史显示不出原文」：
       旧版这里一律切 90 字、连省略号都没有，长评论看起来像被截断的残句。
       现在：今天发出去的给全文，旧的给 90 字预览并明确加「…」。 */
    const bodyAll = String(it.text || '').replace(/\s+/g, ' ').trim()
    const isToday = local(it.sentAt || it.at).slice(0, 10) === today
    const body = isToday ? bodyAll : (bodyAll.length > 90 ? `${bodyAll.slice(0, 90)}…` : bodyAll)
    lines.push(`- **${it.id}**｜${tag}｜${body}`)
  }
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('本地队列：`~/.dsh/world-eye/review/queue.json`　·　发送脚本：`scripts/review-send.mjs A1`（控制台点「发送」也是它）')
  return lines.join('\n')
}

/**
 * 2026-10-26 12:40 —— 主人：「有些我直接在云文档里面改了，你发的时候先看看云文档的内容，
 * 用我改过的发」。而 syncReviewDoc 一直是**整篇重写**：12:32 就因为改三条稿子，
 * 把他 12:26–12:32 之间在云端的修改整篇冲掉了（他没证据留下，我也认了锅）。
 *
 * 现在的规矩：写之前先读云端，逐条对「正文」。
 *   · 云端正文 ≠ 队列正文，且这条稿子在**上次同步之后**没被我改过（editedAt <= lastSyncAt）
 *     ⇒ 那就是主人改的，采纳进队列，再用它重写（写回去的也是他改的版本）；
 *   · 我这边有更新的修改（editedAt > lastSyncAt，例如同步失败后重试）⇒ 队列优先，别被旧文覆盖。
 * 读不到/解析不出就按老样子用队列，绝不因此不写。
 */
export function parseDocBodies(text) {
  const out = new Map()
  let cur = ''
  let body = null
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\s+$/, '')
    const head = /^(A\d+)｜/.exec(line.trim())
    if (head) { cur = head[1]; body = null; continue }
    if (!cur) continue
    if (body === null && /^正文：\s*$/.test(line.trim())) { body = []; continue }
    if (body !== null) {
      if (/^状态：/.test(line.trim())) { out.set(cur, body.join('\n').trim()); body = null; continue }
      body.push(line)
    }
  }
  return out
}

/** 把主人在云端改过的正文采纳进队列。返回采纳了哪几条（给日志看）。 */
function adoptOwnerEdits(root, docText) {
  if (!docText) return []
  const bodies = parseDocBodies(docText)
  if (!bodies.size) return []
  const q = loadQueue(root)
  const lastSync = Date.parse(q.lastSyncAt || 0) || 0
  // 同一段正文挂在两个编号下 = 云端解析串行了（A106/A114 那次就是这样），两边都不认。
  const bodyCount = new Map()
  for (const v of bodies.values()) bodyCount.set(v.trim(), (bodyCount.get(v.trim()) || 0) + 1)
  const adopted = []
  for (const it of q.items) {
    if (it.status !== 'pending') continue
    const docBody = bodies.get(it.id)
    if (!docBody || !docBody.trim()) continue
    if (docBody.trim() === String(it.text || '').trim()) continue
    // 2026-10-26 18:2x 事故：云端正文解析吞了下一个块（「视频：/配图：/写于：/正文：」被并进上一条），
    // 结果 A104 多了链接尾巴、A106 发成 A114 的话、A115 发成一串文档元数据。
    // 只要正文里出现这些结构行或别的条目编号，就判定这版不可信，队列优先。
    if (/(^|\n)(视频|楼|配图|写于|正文|状态)：|(^|\n)A\d+｜/.test(docBody)) continue
    if ((bodyCount.get(docBody.trim()) || 0) > 1) continue
    // 这条是我在上次同步之后自己改的 ⇒ 云端那版是旧的，别倒灌回来
    if (it.editedAt && Date.parse(it.editedAt) > lastSync) continue
    it.text = docBody.trim()
    it.editedAt = new Date().toISOString()
    it.editedBy = 'owner-doc'
    adopted.push(it.id)
  }
  if (adopted.length) saveQueue(root, q)
  return adopted
}

/** 把队列整篇重写到飞书审核台。返回 {ok, wrote, url, error, adopted}。 */
export async function syncReviewDoc(root, publishCfg = {}) {
  const rv = publishCfg?.review || {}
  const url = String(rv.docUrl || '')
  const docId = String(rv.docToken || '')
  let out = { ok: false, url, error: '没配 publish.review.docToken' }
  let adopted = []
  if (docId) {
    const cli = feishu.findCli(String(rv.cli || ''))
    if (!cli) out = { ok: false, url, error: '找不到 feishu_docx CLI' }
    else {
      // 先读云端，把主人改过的正文收下；再整篇写回（这样写回去的也带他的改动）
      try { adopted = adoptOwnerEdits(root, await feishu.readText(cli, docId)) } catch { adopted = [] }
      const md = renderReviewMarkdown(root, publishCfg)
      const r = await feishu.rewriteMarkdown(cli, docId, md)
      out = { ok: r.ok, wrote: r.wrote, url, error: r.error || '', adopted }
    }
  }
  const q = loadQueue(root)
  q.lastSyncAt = new Date().toISOString()
  q.lastSyncOk = Boolean(out.ok)
  q.lastSyncError = out.error || ''
  saveQueue(root, q)
  return out
}
