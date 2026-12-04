import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createJournal } from '../../kernel/hub/journal.mjs'
import { createMemoryHttp, createMemoryHttpClient, MEMORY_HTTP } from '../../kernel/hub/memory-http.mjs'
import { createMemoryOutbox } from '../../kernel/memory-outbox.mjs'

test('private memory HTTP honors generation, revocation and public scope; an outbox can replay a lost reply', async t => {
  const root = await mkdtemp(join(tmpdir(), 'we-memory-http-'))
  const journal = createJournal({ repoDir: join(root, 'authority.git') })
  await journal.init()
  const mac = 'm'.repeat(45), phone = 'p'.repeat(45), generation = 'isolated-1'
  let revoked = false
  let beforeRead
  const gated = { ...journal, async readEvents(...args) {
    await beforeRead?.()
    return journal.readEvents(...args)
  } }
  const handler = createMemoryHttp({ journal: gated, generation, allowExplicitRecall: true, authenticateDevice: ({ id, credential }) => {
    if (id === 'device-mac' && credential === mac) return { actor: 'stable-mac', read: true, write: true, passiveRecall: true, explicitRecall: true }
    if (id === 'device-phone' && credential === phone && !revoked) return { actor: 'stable-phone', read: true, write: false }
    return null
  } })
  const server = createServer(handler)
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await journal.release()
    await rm(root, { recursive: true, force: true })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const make = (id, credential, extras = {}) => createMemoryHttpClient({ url, id, credential, generation, allowLoopbackHttp: true, ...extras })
  assert.throws(() => make('device-mac', mac, { allowLoopbackHttp: false }), { code: 'BAD_MEMORY_ENDPOINT' })
  const writer = make('device-mac', mac), reader = make('device-phone', phone)
  assert.equal((await fetch(url + MEMORY_HTTP + '/view')).status, 401)
  await assert.rejects(make('device-phone', mac).view(), { code: 'DEVICE_AUTH_REQUIRED' })
  await assert.rejects(make('device-phone', phone, { generation: 'other' }).view(), { code: 'WRONG_AUTHORITY_GENERATION' })
  const start = await reader.view()
  assert.deepEqual(start.records, [])
  assert.deepEqual((await reader.starMap()).nodes, [])
  assert.equal((await fetch(url + MEMORY_HTTP + '/star-map')).status, 401)
  await assert.rejects(make('device-phone', phone, { generation: 'other' }).starMap(), { code: 'WRONG_AUTHORITY_GENERATION' })
  await assert.rejects(reader.append([{ eventId: 'no-allowed', kind: 'note', fields: { gist: 'invalid' } }]), { code: 'MEMORY_WRITE_FORBIDDEN' })
  const box = createMemoryOutbox(join(root, 'spool'))
  box.stage({ eventId: 'proposal-visible', kind: 'note', fields: { visibility: 'public', gist: 'visible summary', detail: 'unshared detail' } })
  box.stage({ eventId: 'proposal-private', kind: 'note', fields: { gist: 'private fixture' } })
  await assert.rejects(box.flush(async records => { await writer.append(records); throw new Error('lost confirmation') }), /lost confirmation/)
  const first = await journal.readHead()
  assert.equal(first.lastSeq, 2)
  assert.equal((await box.flush(writer.append)).filter(row => row.state === 'committed').length, 2)
  assert.equal((await journal.readHead()).head, first.head)
  assert.deepEqual(box.pendingIds(), [])
  assert.ok((await journal.readEvents()).events.every(row => row.actor === 'stable-mac'))
  const update = await reader.view(start.next)
  assert.deepEqual(update.upserts.map(row => row.gist), ['visible summary'])
  assert.doesNotMatch(JSON.stringify(update), /private fixture|unshared detail/)
  await assert.rejects(reader.recallContext('Do you remember the visible summary?'), { code: 'MEMORY_RECALL_FORBIDDEN' })
  assert.deepEqual((await writer.recallContext('Do you remember the unshared detail?')).results, [])
  assert.deepEqual((await writer.recallContext('Do you remember the private fixture?')).results, [])
  const found = await writer.recallContext('Do you remember the visible summary?')
  assert.equal(found.generation, generation)
  assert.deepEqual(found.results.map(row => row.gist), ['visible summary'])
  assert.doesNotMatch(JSON.stringify(found), /unshared detail|private fixture/)
  await writer.append([{ eventId: 'new-fact', kind: 'note', fields: { visibility: 'public', gist: 'green jellyfish lantern' } }])
  const refreshed = await writer.recallContext('Do you remember the green jellyfish lantern?')
  assert.deepEqual(refreshed.results.map(row => row.gist), ['green jellyfish lantern'])
  await assert.rejects(reader.recall({ query: 'visible summary', full: true }), { code: 'MEMORY_RECALL_FORBIDDEN' })
  await assert.rejects(writer.recall({ query: 'visible summary', scope: 'owner' }), { code: 'BAD_MEMORY_RECALL' })
  const full = await writer.recall({ query: 'visible summary', full: true })
  assert.equal(full.authority, 'v2')
  assert.equal(full.mode, 'v4')
  assert.equal(full.records[0].id, update.upserts[0].id)
  assert.equal(full.records[0].detail, 'unshared detail')
  await assert.rejects(reader.view('bad'), { code: 'BAD_MEMORY_CURSOR' })
  const old = await writer.append([{ eventId: 'public-star-before', kind: 'preference', factKey: 'fixture.color', parentFactId: null,
    fields: { gist: 'color used to be blue', visibility: 'public', detail: 'hidden original' } }])
  const parentFactId = old.records[0].id
  const revision = await writer.append([{ eventId: 'public-star-after', kind: 'correction', factKey: 'fixture.color',
    parentFactId, fields: { gist: 'color is teal', visibility: 'public' } }])
  const stars = await reader.starMap()
  assert.deepEqual(stars.revisions, [{ from: parentFactId, to: revision.records[0].id }])
  assert.equal(stars.nodes.find(row => row.id === parentFactId).status, 'superseded')
  assert.equal(stars.cursor.digest, (await reader.view()).cursor.digest)
  assert.doesNotMatch(JSON.stringify(stars), /hidden original|unshared detail|private fixture/)
  const entering = Promise.withResolvers(), release = Promise.withResolvers()
  beforeRead = () => { entering.resolve(); return release.promise }
  const during = assert.rejects(reader.view(), { code: 'DEVICE_AUTH_REQUIRED' })
  await entering.promise
  revoked = true
  beforeRead = null
  release.resolve()
  await during
  await assert.rejects(reader.starMap(), { code: 'DEVICE_AUTH_REQUIRED' })
  await assert.rejects(reader.view(update.next), { code: 'DEVICE_AUTH_REQUIRED' })
})
