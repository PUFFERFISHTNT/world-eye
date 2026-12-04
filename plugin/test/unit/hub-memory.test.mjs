import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJournal } from '../../kernel/hub/journal.mjs'
import { appendMemoryBatch } from '../../kernel/hub/append-memory.mjs'
import { readMemoryView } from '../../kernel/hub/memory-view.mjs'
import { createMemoryOutbox } from '../../kernel/memory-outbox.mjs'

test('shared memory: same-fact concurrent writes, replay after restart and independent append', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'we-journal-memory-'))
  let journal = createJournal({ repoDir: join(dir, 'brain.git') })
  t.after(async () => { await journal.release(); await rm(dir, { recursive: true, force: true }) })
  await journal.init()
  const send = (actor, records) => appendMemoryBatch(journal, { actor, records })
  const fact = (eventId, gist, parentFactId) => ({ eventId, kind: 'preference', factKey: 'example.preference', parentFactId, fields: { gist } })
  const first = await send('mac', [fact('event-original', 'original', null)])
  const old = first.records[0].id
  assert.equal(first.records[0].state, 'committed')
  const contenders = [
    { actor: 'mac', entry: fact('event-candidate-a', 'proposal A', old) },
    { actor: 'windows', entry: fact('event-candidate-b', 'proposal B', old) },
  ]
  const realAppend = journal.appendBatch
  // Hold both initial writes after they have read the same revision. Serialize
  // the two actual batch writes to model the one local writer.
  let entered = 0, resolveBoth
  const both = new Promise(resolve => { resolveBoth = resolve })
  let writes = Promise.resolve()
  journal.appendBatch = async (args) => {
    if (++entered <= 2) {
      if (entered === 2) resolveBoth()
      await both
    }
    const next = writes.then(() => realAppend(args))
    writes = next.catch(() => {})
    return next
  }
  const results = await Promise.all(contenders.map(({ actor, entry }) => send(actor, [entry])))
  const winnerIndex = results.findIndex(r => r.records[0].state === 'committed')
  assert.notEqual(winnerIndex, -1)
  const winner = results[winnerIndex].records[0]
  const conflict = results[1 - winnerIndex].records[0]
  assert.equal(conflict.state, 'conflict')
  assert.equal(conflict.factHead, winner.id)
  assert.equal((await journal.readSnapshot()).facts['memory:' + conflict.eventId].visibility, 'private')

  const note = { eventId: 'event-phone-note', kind: 'note', fields: { gist: 'independent note' } }
  assert.equal((await send('phone', [note])).records[0].state, 'committed')
  await journal.release()
  journal = createJournal({ repoDir: join(dir, 'brain.git') })
  const snapshot = await journal.init()
  assert.deepEqual((await send(contenders[winnerIndex].actor, [contenders[winnerIndex].entry])).records[0], winner)
  assert.deepEqual((await send(contenders[1 - winnerIndex].actor, [contenders[1 - winnerIndex].entry])).records[0], conflict)
  assert.equal((await send('vps', [note])).records[0].code, 'EVENT_ID_REUSED')
  assert.equal((await journal.readSnapshot()).head, snapshot.head)
  assert.equal((await journal.readSnapshot()).memoryHeads['example.preference'], winner.id)
})

test('offline proposals survive process reopens and acknowledgement loss without becoming shared twice', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'we-memory-outbox-'))
  let journal = createJournal({ repoDir: join(dir, 'brain.git') })
  t.after(async () => { await journal.release(); await rm(dir, { recursive: true, force: true }) })
  await journal.init()
  const folder = join(dir, 'device-outbox')
  let box = createMemoryOutbox(folder)
  const note = { eventId: 'offline-note-01', kind: 'note', fields: { gist: 'offline fixture' } }
  const conflicting = {
    eventId: 'offline-conflict-02', kind: 'note', factKey: 'fixture.key', parentFactId: 'expired-parent',
    fields: { gist: 'private conflict evidence' },
  }
  assert.equal(box.stage(note).state, 'pending')
  assert.equal(box.stage(conflicting).state, 'pending')
  const send = records => appendMemoryBatch(journal, { actor: 'phone', records })
  await assert.rejects(box.flush(async () => { throw new Error('network disconnected') }), /network disconnected/)
  assert.equal((await journal.readSnapshot()).lastSeq, 0)

  box = createMemoryOutbox(folder)
  assert.deepEqual(new Set(box.pendingIds()), new Set([note.eventId, conflicting.eventId]))
  await assert.rejects(box.flush(async () => ({ records: [{ eventId: note.eventId, state: 'committed' }] })), { code: 'BAD_MEMORY_RECEIPT' })
  await assert.rejects(box.flush(async records => { await send(records); throw new Error('ack lost') }), /ack lost/)
  const committed = await journal.readSnapshot()
  assert.equal(committed.lastSeq, 2)

  await journal.release()
  journal = createJournal({ repoDir: join(dir, 'brain.git') })
  await journal.init()
  box = createMemoryOutbox(folder)
  const receipts = await box.flush(send)
  assert.equal(receipts.find(item => item.eventId === note.eventId).state, 'committed')
  assert.equal(receipts.find(item => item.eventId === conflicting.eventId).state, 'conflict')
  assert.equal((await journal.readSnapshot()).head, committed.head)
  assert.deepEqual(box.pendingIds(), [])
  assert.deepEqual(box.stage(note), receipts.find(item => item.eventId === note.eventId))
  assert.throws(() => box.stage({ ...note, fields: { gist: 'different' } }), { code: 'EVENT_ID_REUSED' })
})

test('memory bootstrap and incremental pages converge on confirmed recent rows without sharing conflict evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'we-memory-view-'))
  const journal = createJournal({ repoDir: join(dir, 'brain.git') })
  t.after(async () => { await journal.release(); await rm(dir, { recursive: true, force: true }) })
  await journal.init()
  const phoneView = { generation: 'candidate-1', limit: 2 }
  const record = (eventId, gist, common = {}, visibility = 'public') => ({
    eventId, kind: 'note', ...common, fields: { gist, visibility, detail: 'never sent to mobile' },
  })
  const write = (actor, records) => appendMemoryBatch(journal, { actor, records })
  const seed = await write('mac', [
    record('event-notes-backfill', 'earlier visible note'),
    record('event-notes-unrelated', 'unrelated visible note'),
    record('event-fact-before', 'initial fact', { factKey: 'fixture.key', parentFactId: null }),
  ])
  const first = await readMemoryView(journal, phoneView)
  assert.deepEqual(first.records.map(row => row.gist), ['initial fact', 'unrelated visible note'])
  assert.equal(first.cursor.digest, (await journal.readSnapshot()).checkpoint.digest)

  const result = await write('phone', [
    record('event-fact-after', 'now private', { factKey: 'fixture.key', parentFactId: seed.records[2].id }, 'private'),
    record('event-fact-conflict', 'conflict body', { factKey: 'fixture.key', parentFactId: seed.records[2].id }),
  ])
  assert.equal(result.records[1].state, 'conflict')
  const patch = await readMemoryView(journal, { ...phoneView, cursor: first.cursor })
  assert.deepEqual(patch.removedIds, [seed.records[2].id])
  assert.deepEqual(patch.upserts.map(row => row.gist), ['earlier visible note'])
  assert.equal(patch.hasMore, false)
  assert.deepEqual(await readMemoryView(journal, { ...phoneView, cursor: first.cursor }), patch)
  const owner = await readMemoryView(journal, { ...phoneView, scope: 'owner' })
  assert.deepEqual(owner.records.map(row => row.gist), ['now private', 'unrelated visible note'])
  for (const output of [first, patch, owner]) assert.doesNotMatch(JSON.stringify(output), /conflict body|never sent to mobile/)
  assert.doesNotMatch(JSON.stringify(patch), /now private/)

  for (const params of [
    { ...phoneView, generation: 'restored-2', cursor: first.cursor },
    { ...phoneView, scope: 'owner', cursor: first.cursor },
    { ...phoneView, cursor: { ...first.cursor, digest: '0'.repeat(64) } },
    { ...phoneView, cursor: { ...first.cursor, seq: 3000 } },
  ]) await assert.rejects(readMemoryView(journal, params), { code: 'MEMORY_RESNAPSHOT' })

  // More than a page of writes: apply patches to the phone's little cache.
  for (let page = 0; page < 3; page++) {
    await write('windows', Array.from({ length: 90 }, (_, i) => record(`event-many-${page}-${i}`, `fixture ${page}-${i}`)))
  }
  let latest = patch.cursor
  const cache = new Map(first.records.filter(row => !patch.removedIds.includes(row.id)).concat(patch.upserts).map(row => [row.id, row]))
  let pages = 0
  for (let hasMore = true; hasMore;) {
    const delta = await readMemoryView(journal, { ...phoneView, cursor: latest })
    assert.ok(delta.cursor.seq > latest.seq && delta.upserts.length <= phoneView.limit)
    for (const id of delta.removedIds) cache.delete(id)
    for (const row of delta.upserts) cache.set(row.id, row)
    latest = delta.cursor
    hasMore = delta.hasMore
    pages++
  }
  assert.equal(pages, 2)
  const rebuilt = await readMemoryView(journal, phoneView)
  assert.deepEqual(latest, rebuilt.cursor)
  assert.deepEqual([...cache.values()].sort((a, b) => b.seq - a.seq), rebuilt.records)
})
