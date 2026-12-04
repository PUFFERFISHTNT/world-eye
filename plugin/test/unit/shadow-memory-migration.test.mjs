import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { appendMemoryBatch } from '../../kernel/hub/append-memory.mjs'
import { decide } from '../../kernel/hub/decide.mjs'
import { createJournal } from '../../kernel/hub/journal.mjs'
import { LEGACY_HOT_PATH, legacyBlobOid, readLegacyBaseline } from '../../kernel/hub/legacy-memory.mjs'
import { legacyReadAdapter } from '../../kernel/hub/memory-history.mjs'
import { readMemoryView } from '../../kernel/hub/memory-view.mjs'
import { importLegacyBaseline } from '../../kernel/hub/migrate-memory.mjs'
import { eventId } from '../../kernel/hub/types.mjs'

const original = (id, extra = {}) => ({ id, ts: '2026-01-01T09:15:00Z', kind: 'note', gist: `gist ${id}`,
  visibility: 'public', detail: 'full original evidence', ...extra })
const sourceOf = (hot, cold = []) => {
  const file = (path, rows) => {
    // Exercise bytes that would be lost in a parse/stringify migration.
    const text = rows.map(row => '  ' + JSON.stringify(row) + '\r\n\r\n').join('')
    return { path, oid: legacyBlobOid(text, 'sha1'), text }
  }
  return { commit: 'a'.repeat(40), files: [file(LEGACY_HOT_PATH, hot), file('memory/archive/records-2026-01.jsonl', cold)] }
}

test('pinned migration preserves originals, maintains legacy corrections and makes replay read-only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'we-memory-migration-'))
  const journal = createJournal({ repoDir: join(dir, 'shadow.git') })
  t.after(async () => { await journal.release(); await rm(dir, { recursive: true, force: true }) })
  await journal.init()
  const source = sourceOf([
    original('更正→一', { factKey: 'fixture.route', kind: 'correction', ts: '2026-02-01T10:00:00Z',
      supersedes: 'old-a, old-b, missing', metadata: { keep: ['字节', 2] }, restoredAt: '2026-02-11T16:34:00Z' }),
    original('old-a'),
    original('first-tie', { factKey: 'fixture.tie' }),
    original('later-tie', { factKey: 'fixture.tie' }),
    original('summary', { factKey: 'fixture.route', consolidation: 'dream', supersedes: '更正→一', ts: '2026-03-01T15:00:00Z' }),
    original('private', { visibility: 'private', gist: 'owner-only marker' }),
    original('unknown', { visibility: undefined }),
  ], [original('old-b'), original('cold-current')])
  const badRow = sourceOf([original('duplicate')], [original('duplicate')])
  await assert.rejects(importLegacyBaseline(journal, badRow), { code: 'DUPLICATE_LEGACY_ID' })
  const badHash = structuredClone(source)
  badHash.files[0].text += ' '
  await assert.rejects(importLegacyBaseline(journal, badHash), { code: 'BAD_LEGACY_BLOB' })
  assert.equal((await journal.readHead()).lastSeq, 0)
  const imported = await importLegacyBaseline(journal, source)
  assert.equal(imported.report.multiParentCorrections, 1)
  assert.equal(imported.report.danglingReplacementTargets, 1)
  assert.equal(imported.report.implicitReplacements, 1)
  assert.equal(imported.report.unknownVisibility, 1)
  assert.deepEqual((await journal.readEvents()).events[0].data.source, source)
  const snapshot = await journal.readSnapshot()
  assert.equal(snapshot.memoryHeads['fixture.tie'], 'first-tie')
  assert.equal(snapshot.memoryHeads['fixture.route'], '更正→一')
  assert.deepEqual(snapshot.memoryHistory.records.get('更正→一').targets, ['old-a', 'old-b', 'missing'])
  const originals = legacyReadAdapter(snapshot.memoryHistory)
  assert.equal(originals.find(row => row.id === 'old-b').__archived, true)
  assert.equal(originals.find(row => row.id === '更正→一').restoredAt, '2026-02-11T16:34:00Z')
  const view = await readMemoryView(journal, { generation: 'fixture', limit: 50 })
  assert.deepEqual(view.records.map(r => r.id), ['更正→一', 'first-tie'])
  assert.doesNotMatch(JSON.stringify(view), /full original evidence|owner-only marker|summary/)
  assert.notEqual(readLegacyBaseline(source).rows.get('更正→一').row, snapshot.memoryHistory.records.get('更正→一').row)

  const post = await appendMemoryBatch(journal, { actor: 'device', records: [{
    eventId: 'event-correct-again', kind: 'correction', factKey: 'fixture.route', parentFactId: '更正→一',
    fields: { gist: 'next fact', visibility: 'public' },
  }] })
  assert.equal(post.records[0].state, 'committed')
  const patch = await readMemoryView(journal, { generation: 'fixture', limit: 50, cursor: view.cursor })
  assert.deepEqual(patch.removedIds, ['更正→一'])
  assert.deepEqual(patch.upserts.map(r => r.gist), ['next fact'])
  await assert.rejects(importLegacyBaseline(journal, { ...source, commit: 'b'.repeat(40) }), { code: 'LEGACY_TARGET_NOT_EMPTY' })
  const replay = await importLegacyBaseline(journal, source)
  assert.ok(replay.replayed)
  assert.equal(replay.head, post.head)
})

test('archival transitions and tombstones cannot revive past facts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'we-memory-lifecycle-'))
  let journal = createJournal({ repoDir: join(dir, 'shadow.git') })
  t.after(async () => { await journal.release(); await rm(dir, { recursive: true, force: true }) })
  await journal.init()
  await importLegacyBaseline(journal, sourceOf([
    original('new-fact', { supersedes: 'archived-fact' }),
  ], [original('archived-fact'), original('cold-note')]))
  const act = async (operation, factId) => {
    const state = await journal.readSnapshot()
    const result = decide(state, { operation: `memory.${operation}`, idempotencyKey: `${operation}:${factId}`, payload: { factId } },
      { actor: 'owner', now: '2026-03-01T00:00:00Z', newId: eventId })
    if (result.events.length) await journal.appendBatch({ expectedHead: state.head, events: result.events })
    return result
  }
  assert.equal((await act('restore', 'archived-fact')).code, 'MEMORY_SUPERSEDED')
  assert.equal((await act('restore', 'cold-note')).status, 200)
  const view = await readMemoryView(journal, { generation: 'fixture' })
  assert.deepEqual(view.records.map(r => r.id), ['cold-note', 'new-fact'])
  assert.equal((await act('archive', 'cold-note')).status, 200)
  assert.equal((await act('tombstone', 'cold-note')).status, 200)
  assert.equal((await act('tombstone', 'new-fact')).status, 200)
  await journal.release()
  journal = createJournal({ repoDir: join(dir, 'shadow.git') })
  await journal.init()
  assert.equal((await act('restore', 'archived-fact')).code, 'MEMORY_SUPERSEDED')
  // A new request for the previous restore is denied; replaying its old receipt cannot mutate state.
  const state = await journal.readSnapshot()
  const ctx = { actor: 'owner', now: '2026-04-01T00:00:00Z', newId: eventId }
  assert.equal(decide(state, { operation: 'memory.restore', idempotencyKey: 'new-restore', payload: { factId: 'cold-note' } }, ctx).code, 'MEMORY_TOMBSTONED')
  assert.equal((await act('restore', 'cold-note')).code, 'IDEMPOTENT_REPLAY')
  assert.equal(state.memoryHistory.records.get('cold-note').row.detail, 'full original evidence')
  assert.equal(legacyReadAdapter(state.memoryHistory, { activeOnly: true }).length, 0)
  assert.deepEqual(legacyReadAdapter(state.memoryHistory).map(r => r.id), ['archived-fact'])
  const patch = await readMemoryView(journal, { generation: 'fixture', cursor: view.cursor })
  assert.deepEqual(patch.removedIds, ['cold-note', 'new-fact'])
  assert.deepEqual(patch.upserts, [])
})
