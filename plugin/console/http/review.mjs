import { appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import * as defaultReview from '../../lib/review.mjs'
import { nudgeDoor } from '../../lib/door-nudge.mjs'
import { readBody as defaultReadBody, sendJson as defaultSendJson } from './router.mjs'

const REVIEW_STATUS = ['pending', 'approved', 'sending', 'sent', 'rejected', 'deleted', 'failed', 'moved']

export function createReviewRoutes({
  root,
  pluginRoot,
  readJson,
  logEdit,
  readBody = defaultReadBody,
  sendJson = defaultSendJson,
  reviewStore = defaultReview,
  append = appendFileSync,
  nudge = nudgeDoor,
  spawnImpl = spawn,
  execPath = process.execPath,
  env = process.env,
}) {
  function noteReviewEvent(kind, item, extra = {}) {
    try {
      append(join(root, 'review', 'events.jsonl'), JSON.stringify({
        at: new Date().toISOString(), kind, id: String(item?.id || ''), by: 'console',
        text: String(item?.text || '').slice(0, 160), ref: String(item?.ref || item?.bvid || ''), ...extra,
      }) + '\n')
    } catch { /* Event recording must not block moderation. */ }
    if (kind === 'approved' || kind === 'rejected') {
      const id = String(item?.id || '')
      nudge(kind === 'approved'
        ? `主人刚在控制台通过了 ${id}（还没发）。去 review/queue.json 核实状态，别当待审。`
        : `主人刚在控制台驳回了 ${id}。核实驳回原因，别当待审。`, { kind, id })
    }
  }

  function reviewItemView(x) {
    const tags = []
    if (Number(x.priority)) tags.push({ k: 'charge', t: '💛 充电的人' })
    if (x.ownerBrief) tags.push({ k: 'owner', t: '🛑 主人交代' })
    if (x.followUp) tags.push({ k: 'followup', t: `🔁 第 2 条 · 补回${x.followUpOf ? ' ' + x.followUpOf : ''}` })
    if (x.kind === 'comment') tags.push({ k: 'top', t: '⚠️ 一级评论' })
    if (x.kind === 'reply' && !String(x.targetText || '').trim()) tags.push({ k: 'noquote', t: '⚠️ 缺原话' })
    if (x.auto) tags.push({ k: 'auto', t: '🤖 免审直发' })
    if (x.editedBy) tags.push({ k: 'edited', t: x.editedBy === 'owner-doc' ? '✏️ 主人在文档里改过' : '✏️ 控制台改过' })
    if (String(x.platform || '') === 'douyin') tags.push({ k: 'dy', t: '📱 抖音' })
    if (x.kindCoerced) tags.push({ k: 'coerced', t: '校正为楼中楼' })
    const staleSending = x.status === 'sending' && Date.now() - Date.parse(x.sendingAt || 0) > 5 * 60e3
    if (staleSending) tags.push({ k: 'stale', t: '⚠️ 发送可能中断' })
    return {
      id: x.id,
      at: x.at,
      kind: x.kind || 'reply',
      bvid: x.bvid || '',
      platform: x.platform || '',
      url: x.url || '',
      ref: x.ref || '',
      rootId: x.rootId || 0,
      replyTo: x.replyTo || 0,
      targetId: x.targetId || '',
      text: x.text || '',
      status: x.status || 'pending',
      targetAuthor: x.targetAuthor || '',
      targetText: x.targetText || '',
      sentRpid: x.sentRpid || '',
      sentAt: x.sentAt || '',
      error: x.error || '',
      notify: Boolean(x.notify),
      sticker: x.sticker || '',
      priority: Number(x.priority) || 0,
      followUp: Boolean(x.followUp),
      ownerBrief: Boolean(x.ownerBrief),
      auto: Boolean(x.auto),
      editedAt: x.editedAt || '',
      editedBy: x.editedBy || '',
      approvedAt: x.approvedAt || '',
      rejectedAt: x.rejectedAt || '',
      source: x.source || '',
      tags,
    }
  }

  function reviewView({ filter = 'pending', offset = 0, limit = 40, q = '' } = {}) {
    const queue = readJson(join(root, 'review', 'queue.json'), { items: [] }) || {}
    const all = Array.isArray(queue.items) ? queue.items : []
    const counts = {}
    for (const status of REVIEW_STATUS) counts[status] = 0
    for (const item of all) counts[String(item.status || 'pending')] = (counts[String(item.status || 'pending')] || 0) + 1
    const needle = String(q || '').trim().toLowerCase()
    let rows = all
    if (filter && filter !== 'all') {
      rows = filter === 'pending'
        ? all.filter((item) => item.status === 'pending' || item.status === 'sending')
        : all.filter((item) => item.status === filter)
    }
    if (needle) {
      rows = rows.filter((item) => [item.id, item.text, item.targetAuthor, item.targetText, item.bvid, item.error]
        .some((value) => String(value || '').toLowerCase().includes(needle)))
    }
    const sortKey = (item) => Date.parse(item.sentAt || item.sentAt || item.at || 0) || 0
    rows = rows.slice().sort((a, b) => {
      if (filter === 'pending') {
        const priority = (Number(b.priority) || 0) - (Number(a.priority) || 0)
        if (priority) return priority
        return (Date.parse(a.at || 0) || 0) - (Date.parse(b.at || 0) || 0)
      }
      return sortKey(b) - sortKey(a)
    })
    const total = rows.length
    const start = Math.max(0, Number(offset) || 0)
    const size = Math.max(1, Math.min(200, Number(limit) || 40))
    const page = rows.slice(start, start + size).map(reviewItemView)
    return { seq: queue.seq || 0, counts, total, offset: start, limit: size, hasMore: start + page.length < total, items: page }
  }

  const reviewItem = (id) => (readJson(join(root, 'review', 'queue.json'), { items: [] })?.items || [])
    .find((item) => String(item.id).toUpperCase() === String(id).toUpperCase()) || null

  function patchReviewItem(id, patch) {
    const item = reviewStore.updateDraft(root, id, patch)
    return item ? reviewItemView(item) : null
  }

  const reviewJobs = new Map()
  let lastReviewJob = null
  let activeReviewJob = ''

  function newReviewJob(ids) {
    const id = `J${Date.now().toString(36)}`
    const job = { id, at: new Date().toISOString(), ids: [...ids], total: ids.length, done: 0, sent: 0, failed: 0, running: true, items: [], log: [], error: '' }
    reviewJobs.set(id, job)
    lastReviewJob = job
    for (const key of reviewJobs.keys()) if (reviewJobs.size > 20 && key !== id) reviewJobs.delete(key)
    return job
  }

  function startReviewSend(ids) {
    const job = newReviewJob(ids)
    activeReviewJob = job.id
    const script = join(pluginRoot, 'scripts', 'review-send.mjs')
    const child = spawnImpl(execPath, [script, ...ids], { cwd: pluginRoot, env: { ...env, WORLD_EYE_HOME: root } })
    let buffer = ''
    const onLine = (line) => {
      const text = String(line || '').trim()
      if (!text) return
      job.log.push(text.slice(0, 400))
      if (job.log.length > 200) job.log.shift()
      let message = null
      try { message = JSON.parse(text) } catch { return }
      if (message.type === 'item') {
        job.done = Math.min(job.total, job.done + 1)
        if (message.ok) job.sent++; else job.failed++
        job.items.push({ id: message.id, ok: Boolean(message.ok), rpid: message.rpid || '', error: message.error || '', warning: message.warning || '', skipped: message.skipped || '' })
      } else if (message.type === 'fatal') job.error = String(message.error || '')
      else if (message.type === 'done') { job.done = Math.max(job.done, Number(message.sent || 0) + Number(message.failed || 0)); job.error = job.error || '' }
    }
    child.stdout.on('data', (data) => { buffer += data; const lines = buffer.split('\n'); buffer = lines.pop(); for (const line of lines) onLine(line) })
    child.stderr.on('data', (data) => { const text = String(data).trim(); if (text) { job.log.push(`stderr: ${text.slice(0, 300)}`); if (job.log.length > 200) job.log.shift() } })
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } job.error = job.error || '十分钟没发完，已掐断（看日志）' }, 10 * 60_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      if (buffer.trim()) onLine(buffer)
      job.running = false
      job.done = Math.min(job.total, Math.max(job.done, job.sent + job.failed))
      job.ok = job.failed === 0 && !job.error
      job.code = code
      if (activeReviewJob === job.id) activeReviewJob = ''
      lastReviewJob = job
    })
    child.on('error', (error) => { job.running = false; job.error = String(error?.message || error); if (activeReviewJob === job.id) activeReviewJob = '' })
    return job
  }

  return [
    { method: '*', path: '/api/review', handler: (req, res) => {
      const query = new URL(req.url, 'http://127.0.0.1').searchParams
      return sendJson(res, 200, reviewView({
        filter: query.get('filter') || 'pending',
        offset: Number(query.get('offset') || 0),
        limit: Number(query.get('limit') || 40),
        q: query.get('q') || '',
      }))
    } },
    { method: '*', path: '/api/review/job', handler: (req, res) => {
      const query = new URL(req.url, 'http://127.0.0.1').searchParams
      const id = query.get('id') || activeReviewJob || ''
      const job = (id && reviewJobs.get(id)) || lastReviewJob
      return sendJson(res, 200, { job: job || null, active: Boolean(activeReviewJob) })
    } },
    { method: 'POST', path: '/api/review/edit', handler: async (req, res) => {
      const body = await readBody(req)
      const id = String(body.id || '').toUpperCase()
      const text = String(body.text ?? '').trim()
      const current = reviewItem(id)
      if (!current) return sendJson(res, 404, { ok: false, error: '没有这条' })
      if (current.status === 'sent') return sendJson(res, 409, { ok: false, error: '已经发出去了，正文是历史记录，不能再改（要改就去 B站 删了重发）' })
      if (current.status === 'sending') return sendJson(res, 409, { ok: false, error: '这条正在发，等它回话' })
      if (!text) return sendJson(res, 400, { ok: false, error: '正文不能是空的' })
      if (text.length > 900) return sendJson(res, 400, { ok: false, error: `太长了（${text.length} 字，B站 要压到 900 内）` })
      const before = String(current.text || '')
      const item = patchReviewItem(id, { text, editedAt: new Date().toISOString(), editedBy: 'console' })
      logEdit({ kind: 'review-edit', id, before: before.slice(0, 400), after: text.slice(0, 400) })
      return sendJson(res, 200, { ok: true, item })
    } },
    { method: 'POST', path: '/api/review/delete', handler: async (req, res) => {
      const body = await readBody(req)
      const id = String(body.id || '').toUpperCase()
      const current = reviewItem(id)
      if (!current) return sendJson(res, 404, { ok: false, error: '没有这条' })
      if (current.status === 'sent') return sendJson(res, 409, { ok: false, error: '已经发出去的是历史记录，不能删；不想要就去 B站 把那条评论删掉' })
      const item = patchReviewItem(id, { status: 'deleted', deletedAt: new Date().toISOString(), deletedBy: 'console' })
      logEdit({ kind: 'review-delete', id, text: String(current.text || '').slice(0, 200) })
      return sendJson(res, 200, { ok: true, item })
    } },
    { method: 'POST', path: '/api/review/restore', handler: async (req, res) => {
      const body = await readBody(req)
      const id = String(body.id || '').toUpperCase()
      const current = reviewItem(id)
      if (!current) return sendJson(res, 404, { ok: false, error: '没有这条' })
      if (current.status !== 'deleted' && current.status !== 'rejected') return sendJson(res, 200, { ok: false, error: '只有删除 / 驳回的能恢复' })
      const item = patchReviewItem(id, { status: 'pending', restoredAt: new Date().toISOString(), deletedAt: '', deletedBy: '', rejectedAt: '' })
      logEdit({ kind: 'review-restore', id, from: current.status })
      return sendJson(res, 200, { ok: true, item })
    } },
    { method: 'POST', path: '/api/review/approve', handler: async (req, res) => {
      const body = await readBody(req)
      const id = String(body.id || '').toUpperCase()
      const current = reviewItem(id)
      if (!current) return sendJson(res, 404, { ok: false, error: '没有这条' })
      if (!['pending', 'failed', 'approved'].includes(current.status)) return sendJson(res, 409, { ok: false, error: '只有待审 / 失败 / 已通过的能标记通过' })
      const item = patchReviewItem(id, { status: 'approved', approvedAt: new Date().toISOString(), approvedBy: 'console', rejectedAt: '' })
      noteReviewEvent('approved', item)
      logEdit({ kind: 'review-approve', id })
      return sendJson(res, 200, { ok: true, item })
    } },
    { method: 'POST', path: '/api/review/reject', handler: async (req, res) => {
      const body = await readBody(req)
      const id = String(body.id || '').toUpperCase()
      const current = reviewItem(id)
      if (!current) return sendJson(res, 404, { ok: false, error: '没有这条' })
      if (!['pending', 'failed', 'approved', 'rejected'].includes(current.status)) return sendJson(res, 409, { ok: false, error: '已经发出去 / 删掉的是历史记录，不能驳回' })
      const item = patchReviewItem(id, { status: 'rejected', rejectedAt: new Date().toISOString(), rejectedBy: 'console', approvedAt: '' })
      noteReviewEvent('rejected', item)
      logEdit({ kind: 'review-reject', id, text: String(current.text || '').slice(0, 200) })
      return sendJson(res, 200, { ok: true, item })
    } },
    { method: 'POST', path: '/api/review/round', handler: async (req, res) => {
      const body = await readBody(req)
      const limit = Math.max(1, Math.min(20, Number(body.limit) || 5))
      try {
        const cli = join(pluginRoot, 'cli.mjs')
        const child = spawnImpl(execPath, [cli, 'replyround', '--limit', String(limit)], {
          cwd: pluginRoot, env: { ...env, WORLD_EYE_HOME: root }, detached: true, stdio: 'ignore',
        })
        child.unref()
        logEdit({ kind: 'review-round', limit, pid: child.pid })
        return sendJson(res, 200, { ok: true, pid: child.pid, limit, note: `已起一轮：抓 ${limit} 条评论回复，写成待审稿（不直接发）` })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: `起不来：${String(error?.message || error)}` })
      }
    } },
    { method: 'POST', path: '/api/review/send', handler: async (req, res) => {
      if (activeReviewJob) {
        const job = reviewJobs.get(activeReviewJob)
        return sendJson(res, 409, { ok: false, error: '上一批还在发，等它跑完再点', job: job || null })
      }
      const body = await readBody(req)
      const queue = readJson(join(root, 'review', 'queue.json'), { items: [] }) || {}
      const byId = new Map((Array.isArray(queue.items) ? queue.items : []).map((item) => [String(item.id).toUpperCase(), item]))
      const sendable = (item) => item && (
        item.status === 'pending' ||
        item.status === 'approved' ||
        item.status === 'failed' ||
        (item.status === 'sending' && Date.now() - Date.parse(item.sendingAt || 0) > 5 * 60e3)
      )
      const allSendable = (item) => item && (item.status === 'pending' || (item.status === 'sending' && Date.now() - Date.parse(item.sendingAt || 0) > 5 * 60e3))
      const ids = body.all
        ? (Array.isArray(queue.items) ? queue.items : []).filter(allSendable).map((item) => item.id)
        : (Array.isArray(body.ids) ? body.ids : []).map((value) => String(value).toUpperCase()).filter((id) => sendable(byId.get(id)))
      if (!ids.length) return sendJson(res, 200, { ok: false, error: '没有可以发的（只有待审 / 失败 / 卡住的能发）' })
      const job = startReviewSend(ids)
      return sendJson(res, 200, { ok: true, job })
    } },
  ]
}
