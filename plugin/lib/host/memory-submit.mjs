import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { hubError, sha256 } from '../../kernel/hub/types.mjs'
import { createMemoryOutbox } from '../../kernel/memory-outbox.mjs'
import { connectMemoryBinding, memoryBindingDestination, readMemoryRemoteBinding, readRemoteMemoryView } from './memory-remote.mjs'

const paused = (code, eventId) => ({
  ok: false, state: 'pending', code, ...(eventId ? { eventId } : {}),
  note: eventId ? '已在此设备保存，待共享记忆确认。未进入记忆视图。' : '无法保存待发记忆。请保留原话，稍后再试。',
})

function proposalFor(args, eventId) {
  const kind = args.kind || 'note'
  const factKey = typeof args.factKey === 'string' ? args.factKey.trim() : ''
  const parent = args.parentFactId ?? args.supersedes
  if (typeof args.gist !== 'string' || !args.gist.trim()) return { error: 'BAD_MEMORY_FIELDS' }
  if ((factKey && parent === undefined) || (kind === 'correction' && !parent)) return { error: 'MEMORY_PARENT_REQUIRED' }
  if (typeof parent === 'string' && parent.includes(',')) return { error: 'MEMORY_SINGLE_PARENT_REQUIRED' }
  if (args.parentFactId && args.supersedes && args.parentFactId !== args.supersedes) return { error: 'MEMORY_PARENT_MISMATCH' }
  const fields = { gist: args.gist, visibility: args.visibility === 'public' ? 'public' : 'private' }
  for (const name of ['detail', 'why', 'source', 'ref', 'url', 'title', 'evidence', 'confidence', 'importance', 'emotion', 'longTerm']) {
    if (args[name] !== undefined) fields[name] = args[name]
  }
  if (typeof args.tags === 'string') fields.tags = args.tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean)
  return { eventId, kind, fields, ...(factKey ? { factKey } : {}), ...(parent !== undefined ? { parentFactId: parent || null } : {}) }
}

/** Separate spools prevent an edited binding from redirecting offline originals. */
export function createHostMemorySubmit({ root, file, connect = connectMemoryBinding, load = readMemoryRemoteBinding }) {
  let running
  function current() {
    const config = load(file)
    const client = connect(config)
    const binding = sha256(JSON.stringify([memoryBindingDestination(config), config.id, config.generation]))
    return { config, client, binding, box: createMemoryOutbox(join(root, 'state', 'memory-outbox', binding)) }
  }
  function flushBound(active) {
    if (running?.binding === active.binding) return running.job
    const work = { binding: active.binding }
    work.job = active.box.flush(async proposals => {
      const validate = () => {
        if (current().binding !== active.binding) throw hubError('MEMORY_BINDING_CHANGED', 'Host memory binding changed')
      }
      const options = { connect: () => active.client, load: () => active.config }
      const before = await readRemoteMemoryView(file, null, options)
      validate()
      const result = await active.client.append(proposals)
      if (result.generation !== active.config.generation || !Array.isArray(result.records)) {
        throw hubError('BAD_MEMORY_RECEIPT', 'Memory receipt is from another generation')
      }
      const target = Math.max(0, ...result.records.map(record => Number.isSafeInteger(record?.cursor) ? record.cursor : 0))
      let after
      try { after = await readRemoteMemoryView(file, before.cursor, options) }
      catch (error) {
        if (error.code !== 'MEMORY_RESNAPSHOT') throw error
        after = await readRemoteMemoryView(file, null, options)
      }
      if (after.cursor.seq < target && after.hasMore) after = await readRemoteMemoryView(file, null, options)
      if (after.cursor.seq < target) throw hubError('BAD_MEMORY_RECEIPT', 'Memory cursor has not reached the receipt')
      validate()
      return result
    }).finally(() => { if (running === work) running = null })
    running = work
    return work.job
  }
  async function remember(args, { eventId = 'host-' + randomUUID() } = {}) {
    const proposal = proposalFor(args, eventId)
    if (proposal.error) return { ok: false, state: 'rejected', code: proposal.error }
    let active
    try { active = current(); active.box.stage(proposal) }
    catch (error) { return { ...paused(error.code || 'MEMORY_OUTBOX_UNAVAILABLE'), state: 'unavailable' } }
    try {
      await flushBound(active)
      const receipt = active.box.receiptFor(eventId)
      if (receipt) return { ok: receipt.state === 'committed', ...receipt }
      return paused('MEMORY_PENDING', eventId)
    } catch (error) { return paused(error.code || 'MEMORY_OFFLINE', eventId) }
  }
  async function retry() {
    const active = current()
    return flushBound(active)
  }
  return { remember, retry }
}
