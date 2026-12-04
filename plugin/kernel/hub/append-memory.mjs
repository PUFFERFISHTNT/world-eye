import { apply, decide } from './decide.mjs'
import { eventId, hubError } from './types.mjs'

/** The caller supplies an authenticated actor and the initialized writer.
 * Accepted notes and private conflict receipts are committed together.
 */
export async function appendMemoryBatch(journal, { actor, records }, { clock = Date.now, makeId = eventId } = {}) {
  if (typeof actor !== 'string' || !actor || !Array.isArray(records) || records.length < 1 || records.length > 100 ||
      Buffer.byteLength(JSON.stringify(records), 'utf8') > 1024 * 1024) throw hubError('BAD_MEMORY_BATCH', 'invalid memory batch')
  for (let i = 0; i < 8; i++) {
    const original = await journal.readSnapshot()
    let snapshot = original
    const batch = [], output = []
    const at = new Date(clock()).toISOString()
    for (const candidate of records) {
      const key = typeof candidate?.eventId === 'string' ? candidate.eventId : ''
      // Use the stable proposal ID, independent of an HTTP or retry ID.
      const result = decide(snapshot, { operation: 'memory.append', idempotencyKey: key, payload: candidate },
        { actor, now: at, newId: makeId })
      if (result.events.length) {
        batch.push(...result.events)
        snapshot = apply(snapshot, result.events)
      }
      output.push(result.response?.state ? result.response : { eventId: key, state: 'rejected', code: result.code })
    }
    if (batch.length === 0) return { head: original.head, records: output }
    try {
      const { head } = await journal.appendBatch({ expectedHead: original.head, events: batch })
      return { head, records: output }
    } catch (error) {
      if (!['CAS_CONFLICT', 'EXPECTED_SEQ', 'BATCH_EXISTS'].includes(error.code)) throw error
    }
  }
  throw hubError('MEMORY_PENDING', 'could not commit yet; keep proposals in the outbox')
}
