import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectMemoryStarMap, sanitizeMemoryStarMap } from '../../kernel/hub/memory-star-map.mjs'
import { readRemoteMemoryStarMap } from '../../lib/host/memory-remote.mjs'

const generation = 'fixture'
const digest = 'e'.repeat(64)
const item = (id, seq, { targets = [], row = {}, ...lifecycle } = {}) => ({
  row: { id, kind: 'note', gist: 'summary ' + id, visibility: 'public', ts: '2026-11-30T08:00:00Z', detail: 'hidden detail',
    factKey: 'private-key', why: 'hidden why', tags: ['unshared tag'], ...row },
  targets, seq, ...lifecycle,
})
const make = (rows, superseded) => projectMemoryStarMap({
  generation, lastSeq: 200, checkpoint: { digest },
  memoryHistory: { records: new Map(rows.map(row => [row.row.id, row])), superseded: new Set(superseded) },
})

test('star map joins only visible explicit revisions and keeps hidden content out', () => {
  const map = make([
    item('visible-head', 12, { targets: ['old-public', 'private-id', 'archived-id', 'deleted-id', 'derived-id', 'incomplete'] }),
    item('old-public', 11),
    item('private-id', 10, { targets: ['unlinked-public'], row: { visibility: 'private' } }),
    item('unlinked-public', 9),
    item('archived-id', 8, { archived: true }),
    item('deleted-id', 7, { tombstoned: true }),
    item('derived-id', 6, { row: { consolidation: true } }),
    item('implicit-id', 5),
    item('unknown-id', 4, { row: { visibility: undefined } }),
  ], ['old-public', 'private-id', 'archived-id', 'deleted-id', 'derived-id', 'implicit-id', 'unlinked-public'])
  assert.deepEqual(map.nodes.map(({ id, status }) => [id, status]), [['visible-head', 'current'], ['old-public', 'superseded']])
  assert.deepEqual(map.revisions, [{ from: 'old-public', to: 'visible-head' }])
  assert.equal(map.currentTotal, 1)
  assert.deepEqual(map.cursor, { generation, digest, seq: 200, scope: 'public' })
  assert.doesNotMatch(JSON.stringify(map), /private-id|archived-id|deleted-id|derived-id|implicit-id|unknown-id|unlinked-public|hidden detail|hidden why|private-key|unshared tag/)
})

test('star map limits active records and reachable history; host filters the authority reply', async () => {
  const rows = Array.from({ length: 55 }, (_, i) => item('new-' + i, 100 + i, {
    targets: ['previous-' + i], row: { gist: '🪼'.repeat(600) },
  }))
  rows.push(...Array.from({ length: 55 }, (_, i) => item('previous-' + i, i + 1)))
  const wire = make(rows, rows.slice(55).map(row => row.row.id))
  assert.equal(wire.currentTotal, 55)
  assert.equal(wire.nodes[0].id, 'new-54')
  assert.equal([...wire.nodes[0].gist].length, 360)
  assert.equal(wire.nodes.filter(row => row.status === 'current').length, 48)
  assert.equal(wire.nodes.filter(row => row.status === 'superseded').length, 16)
  assert.equal(wire.revisions.length, 16)
  assert.ok(Buffer.byteLength(JSON.stringify(wire)) < 192 * 1024)
  assert.deepEqual(sanitizeMemoryStarMap(wire, generation), wire)
  const relay = raw => readRemoteMemoryStarMap('fixture', {
    connect: () => ({ starMap: async () => raw }), load: () => ({ generation }),
  })
  const injected = wire.nodes.map(row => ({ ...row, detail: 'not authorized' }))
  assert.deepEqual(await relay({ ...wire, nodes: injected, private: true }), wire)
  await assert.rejects(relay({ ...wire, cursor: { ...wire.cursor, scope: 'owner' } }), { code: 'BAD_MEMORY_AUTHORITY_REPLY' })
  await assert.rejects(relay({ ...wire, revisions: [{ from: 'new-54', to: 'private-id' }] }), { code: 'BAD_MEMORY_AUTHORITY_REPLY' })
  await assert.rejects(relay({ ...wire, cursor: { ...wire.cursor, generation: 'wrong' } }), { code: 'BAD_MEMORY_AUTHORITY_REPLY' })
})
