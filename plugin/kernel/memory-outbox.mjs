import { randomUUID } from 'node:crypto'
import {
  closeSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { canonicalJson, hubError, sha256 } from './hub/types.mjs'
import { validMemoryFactId } from './hub/legacy-memory.mjs'
import { createMemoryWriter } from './memory-write-lock.mjs'

const keyPattern = /^[a-z0-9][a-z0-9_.:-]{7,99}$/
const maxProposal = 64 * 1024
const maxBatch = 1024 * 1024

function syncDirectory(path) {
  // Windows does not expose directory fsync through Node; files are flushed
  // before publication on every platform.
  if (process.platform === 'win32') return
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

function remove(path) {
  try { unlinkSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

// Called with the outbox lock held. Publish a flushed file without replacing
// an existing proposal/receipt for the same event.
function publish(path, item) {
  const existing = read(path)
  if (existing) return existing
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, JSON.stringify(item) + '\n'); fsyncSync(fd) }
    finally { closeSync(fd) }
    renameSync(temp, path)
    syncDirectory(dirname(path))
    return item
  } finally { remove(temp) }
}

function safeReceipt(item) {
  if (!item || typeof item.eventId !== 'string' || !keyPattern.test(item.eventId)) return null
  const { eventId, state, code, id, cursor, factHead } = item
  const token = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,99}$/
  if (state === 'rejected' && typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(code)) return { eventId, state, code }
  if (!Number.isSafeInteger(cursor) || cursor < 1 || typeof id !== 'string' || !token.test(id)) return null
  if (state === 'committed') return { eventId, state, id, cursor }
  if (state === 'conflict' && code === 'FACT_CONFLICT' && (factHead === null || validMemoryFactId(factHead))) {
    return { eventId, state, code, id, cursor, factHead }
  }
  return null
}

/** Local private spool; it never treats a staged proposal as shared memory. */
export function createMemoryOutbox(directory, { clock = Date.now } = {}) {
  // This protects a private queue of proposals, not the legacy record store.
  // A configured authority must disable legacy writes and still allow staging.
  const lock = createMemoryWriter(directory, { file: join(directory, 'outbox.sqlite'), respectAuthority: false })
  const locked = (operation) => {
    const result = lock(operation)
    if (result?.code === 'MEMORY_WRITE_UNAVAILABLE') throw hubError('MEMORY_OUTBOX_BUSY', 'memory outbox is unavailable; retry')
    return result
  }
  const path = (eventId, suffix) => {
    if (typeof eventId !== 'string' || !keyPattern.test(eventId)) throw hubError('BAD_EVENT_ID', 'invalid memory event ID')
    // A digest is portable to Windows and never uses untrusted input as a path.
    return join(directory, sha256(eventId) + suffix)
  }
  const check = (other, digest) => {
    if (!other || other.digest !== digest) throw hubError('EVENT_ID_REUSED', 'this event ID has a different proposal')
    return other
  }
  const receiptFor = (eventId) => locked(() => read(path(eventId, '.receipt'))?.receipt ?? null)
  function stage(proposal) {
    const eventId = proposal?.eventId
    const queued = path(eventId, '.pending')
    const finished = path(eventId, '.receipt')
    const data = canonicalJson(proposal)
    if (Buffer.byteLength(data, 'utf8') > maxProposal) throw hubError('MEMORY_TOO_LARGE', 'memory proposal exceeds 64 KiB')
    const digest = sha256(data)
    return locked(() => {
      syncDirectory(dirname(directory))
      const receipt = read(finished)
      if (receipt) return check(receipt, digest).receipt
      const existing = read(queued)
      if (existing) check(existing, digest)
      else check(publish(queued, { at: clock(), digest, proposal: JSON.parse(data) }), digest)
      return { eventId, state: 'pending' }
    })
  }

  function pending() {
    let names
    try { names = readdirSync(directory) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    return names.filter(name => /^[a-f0-9]{64}\.pending$/.test(name)).flatMap(name => {
      const row = read(join(directory, name))
      if (!row) return []
      const eventId = row.proposal?.eventId
      if (path(eventId, '.pending') !== join(directory, name) || sha256(canonicalJson(row.proposal)) !== row.digest) {
        throw hubError('MEMORY_OUTBOX_INVALID', 'invalid staged memory data; original file kept')
      }
      const existing = read(path(eventId, '.receipt'))
      if (existing) {
        check(existing, row.digest)
        remove(join(directory, name))
        return []
      }
      return [row]
    }).sort((a, b) => a.at - b.at || a.proposal.eventId.localeCompare(b.proposal.eventId))
  }

  async function flush(send) {
    const selected = []
    let bytes = 2
    for (const row of locked(pending)) {
      bytes += Buffer.byteLength(JSON.stringify(row.proposal), 'utf8') + 1
      if (selected.length >= 100 || bytes > maxBatch) break
      selected.push(row)
    }
    if (!selected.length) return []
    // The caller binds this send function to the authorized actor. A lost or
    // malformed response leaves the whole batch replayable by event ID.
    const result = await send(selected.map(row => row.proposal))
    const actual = Array.isArray(result?.records) ? result.records.map(safeReceipt) : []
    if (actual.length !== selected.length || actual.some((x, i) => x?.eventId !== selected[i].proposal.eventId)) {
      throw hubError('BAD_MEMORY_RECEIPT', 'no valid receipt; memory remains pending')
    }
    return locked(() => {
      for (const [i, receipt] of actual.entries()) {
        const { eventId } = receipt
        const { digest } = selected[i]
        const stored = check(publish(path(eventId, '.receipt'), { digest, receipt }), digest)
        if (canonicalJson(stored.receipt) !== canonicalJson(receipt)) {
          throw hubError('BAD_MEMORY_RECEIPT', 'authority returned a different receipt for a previously settled event')
        }
        remove(path(eventId, '.pending'))
      }
      syncDirectory(directory)
      return actual
    })
  }

  return { stage, flush, receiptFor, pendingIds: () => locked(pending).map(row => row.proposal.eventId) }
}
