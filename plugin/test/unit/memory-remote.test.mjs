import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readRemoteMemoryView } from '../../lib/host/memory-remote.mjs'

test('host relays only bounded public summaries and rejects a switched authority', async t => {
  const root = await mkdtemp(join(tmpdir(), 'world-eye-remote-memory-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'binding.json')
  const binding = { url: 'https://authority.example.invalid', id: 'test-device', credential: 'x'.repeat(40), generation: 'test-v2' }
  await writeFile(file, JSON.stringify(binding), { mode: 0o600 })
  const cursor = { generation: binding.generation, seq: 8, digest: '1'.repeat(64), scope: 'public', limit: 20 }
  const first = { id: 'original-example', kind: 'note', ts: '2026-10-01T11:02:00Z', gist: 'summary', seq: 8 }
  const connect = config => {
    assert.deepEqual(config, binding)
    return { view: async (next) => {
      if (next === null) return { cursor, records: [{ ...first, detail: 'unshared evidence' }], secret: 'discarded' }
      assert.deepEqual(JSON.parse(Buffer.from(next, 'base64url')), cursor)
      const after = { ...cursor, seq: 9, digest: '2'.repeat(64) }
      return { cursor: after, upserts: [], removedIds: [first.id], hasMore: false, detail: 'cannot cross the proxy' }
    } }
  }
  assert.deepEqual(await readRemoteMemoryView(file, null, { connect }), { cursor, records: [first] })
  assert.deepEqual(await readRemoteMemoryView(file, cursor, { connect }), {
    cursor: { ...cursor, seq: 9, digest: '2'.repeat(64) }, upserts: [], removedIds: [first.id], hasMore: false,
  })
  await assert.rejects(readRemoteMemoryView(file, { ...cursor, generation: 'old-v1' }, { connect }), { code: 'MEMORY_RESNAPSHOT' })
  const privileged = () => ({ view: async () => ({ cursor: { ...cursor, scope: 'owner' }, records: [first] }) })
  await assert.rejects(readRemoteMemoryView(file, null, { connect: privileged }), { code: 'BAD_MEMORY_AUTHORITY_REPLY' })
})
