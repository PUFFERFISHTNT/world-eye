import { validMemoryFactId } from './legacy-memory.mjs'

const kinds = new Set(['insight', 'note', 'question', 'correction', 'preference', 'world'])
const eventPattern = /^[a-z0-9][a-z0-9_.:-]{7,99}$/
const trim = (value, maximum) => {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value, 'utf8') > maximum) throw Error('bad field')
  return value.trim()
}
const verbatim = (value, maximum) => { trim(value, maximum); return value }
const evidenceTypes = new Set(['witnessed', 'relayed', 'inferred', 'unknown'])
const strings = { source: 320, ref: 1600, url: 2400, title: 1800 }
const numbers = { confidence: 0, importance: 0, emotion: -1 }

export const memoryReceipts = {
  'memory.appended': e => ({ eventId: e.data.eventId, state: 'committed', id: e.id, cursor: e.seq }),
  'memory.conflict_saved': e => ({
    eventId: e.data.eventId, state: 'conflict', code: 'FACT_CONFLICT', id: e.id,
    factHead: e.data.currentFactId, cursor: e.seq,
  }),
}

export function foldMemory(next, event) {
  if (!Object.hasOwn(memoryReceipts, event.type)) return
  next.memoryEvents[event.data.eventId] = {
    actor: event.actor, digest: event.data.digest, receipt: memoryReceipts[event.type](event),
  }
  if (event.type === 'memory.appended' && event.data.factKey) next.memoryHeads[event.data.factKey] = event.id
}

export function decideMemory({ snapshot, payload, ctx, digest }) {
  const reject = (code, message, status = 400) => ({ status, code, events: [], response: { error: { code, message } } })
  if (!payload || typeof payload !== 'object' || !eventPattern.test(typeof payload.eventId === 'string' ? payload.eventId : '') ||
      !kinds.has(payload.kind) || !payload.fields || typeof payload.fields !== 'object' || Array.isArray(payload.fields)) {
    return reject('BAD_MEMORY_PROPOSAL', '记忆提议缺事件 ID、类型或内容')
  }

  const { eventId, kind, fields } = payload
  const prior = snapshot.memoryEvents?.[eventId]
  if (prior) {
    if (prior.actor !== ctx.actor || prior.digest !== digest) return reject('EVENT_ID_REUSED', '记忆事件 ID 已使用', 409)
    // A caller may recover a lost reply using a new transport request ID.
    return { status: 200, code: 'MEMORY_REPLAY', response: prior.receipt, events: [] }
  }

  let proposed
  try {
    const factKey = trim(payload.factKey ?? '', 180)
    const parentFactId = payload.parentFactId ?? null
    const validParent = parentFactId === null || validMemoryFactId(parentFactId)
    if (!validParent || (factKey && !Object.hasOwn(payload, 'parentFactId')) ||
        (!factKey && kind !== 'correction' && parentFactId !== null)) throw Error('bad parent')
    if (fields.tags !== undefined && (!Array.isArray(fields.tags) || fields.tags.length > 16)) throw Error('bad tags')
    if (kind === 'correction' && !parentFactId) throw Error('missing correction target')
    const gist = verbatim(fields.gist, 600)
    if (!gist.trim()) throw Error('empty')
    const metadata = {}
    for (const [key, max] of Object.entries(strings)) {
      if (fields[key] !== undefined) metadata[key] = verbatim(fields[key], max)
    }
    for (const [key, min] of Object.entries(numbers)) {
      if (fields[key] === undefined) continue
      if (!Number.isFinite(fields[key]) || fields[key] < min || fields[key] > 1) throw Error('bad score')
      metadata[key] = fields[key]
    }
    if (fields.evidence !== undefined) {
      if (!evidenceTypes.has(fields.evidence)) throw Error('bad evidence')
      metadata.evidence = fields.evidence
    }
    if (fields.longTerm === true) metadata.longTerm = true
    proposed = {
      eventId, kind, factKey, parentFactId, gist,
      detail: verbatim(fields.detail ?? '', 16000), why: verbatim(fields.why ?? '', 8000),
      tags: [...new Set((fields.tags || []).map(tag => trim(tag, 90)).filter(Boolean))],
      visibility: fields.visibility === 'public' ? 'public' : 'private',
      ...metadata,
    }
  } catch {
    return reject('BAD_MEMORY_FIELDS', '记忆内容或父事实版本无效')
  }
  const target = proposed.parentFactId && snapshot.memoryHistory?.records.get(proposed.parentFactId)
  const validTarget = target && !target.tombstoned && !snapshot.memoryHistory.superseded.has(proposed.parentFactId)
  let currentFactId = proposed.factKey ? snapshot.memoryHeads?.[proposed.factKey] ?? null : null
  if (currentFactId && snapshot.memoryHistory?.records.get(currentFactId)?.tombstoned) currentFactId = null
  if (!proposed.factKey && validTarget && !target.row.factKey) currentFactId = proposed.parentFactId
  const conflict = proposed.parentFactId !== currentFactId
  return { status: 200, events: [{
    type: conflict ? 'memory.conflict_saved' : 'memory.appended',
    entityId: 'memory:' + eventId,
    data: conflict ? { ...proposed, currentFactId, visibility: 'private' } : proposed,
  }] }
}
