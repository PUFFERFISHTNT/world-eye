import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { appendMemoryBatch } from '../../kernel/hub/append-memory.mjs'
import { decide } from '../../kernel/hub/decide.mjs'
import { createJournal } from '../../kernel/hub/journal.mjs'
import { readLegacyBootstrap } from '../../kernel/hub/legacy-memory.mjs'
import { createMemoryHttp, createMemoryHttpClient } from '../../kernel/hub/memory-http.mjs'
import { importLegacyBaseline } from '../../kernel/hub/migrate-memory.mjs'
import { captureLegacyCheckout } from '../../kernel/hub/reconcile-memory.mjs'
import { eventId } from '../../kernel/hub/types.mjs'
import { createWorld } from '../../lib/core.mjs'
import { prepareMemoryCutover } from '../../scripts/prepare-memory-cutover.mjs'
import { restoreMemoryCutover } from '../../scripts/restore-memory-cutover.mjs'

async function committedCheckout(root) {
  const checkout = join(root, 'legacy')
  await mkdir(join(checkout, 'memory'), { recursive: true })
  await writeFile(join(checkout, 'memory', 'records.jsonl'),
    JSON.stringify({ id: 'legacy-hot', kind: 'note', ts: '2025-06-01T00:00:00Z', gist: 'synthetic baseline' }) + '\n')
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { stdio: 'pipe', windowsHide: true })
  git('init', '-q')
  git('add', 'memory')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Synthetic baseline')
  return checkout
}

test('cutover fences an already open writer, preserves dirty Mac bytes, and restores a bootstrapped journal', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'we-cutover-fixture-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const checkout = join(tmp, 'legacy'), staging = join(tmp, 'private-stage')
  const main = join(checkout, 'memory', 'records.jsonl'), archived = join(checkout, 'memory/archive/records-2025-06.jsonl')
  await mkdir(join(checkout, 'memory', 'archive'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { stdio: 'pipe', windowsHide: true })
  git('init', '-q')
  const row = (id, gist) => ({ id, kind: 'note', ts: '2025-06-01T00:00:00Z', gist, visibility: 'private' })
  await writeFile(main, JSON.stringify(row('legacy-hot', 'original committed text')) + '\n')
  const coldBytes = JSON.stringify(row('legacy-cold', 'archived text')) + '\r\n'
  await writeFile(archived, coldBytes)
  git('add', 'memory')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Synthetic baseline')
  const hotBytes = JSON.stringify(row('legacy-hot', 'uncommitted Chinese 早上十点')) + '\r\n'
  await writeFile(main, hotBytes)
  const world = createWorld({ home: checkout })
  const result = await prepareMemoryCutover({ checkout, staging })
  assert.equal(result.legacyWritersFenced, true)
  assert.equal(result.backupRestored, true)
  const manifest = JSON.parse(await readFile(join(staging, 'cutover.json'), 'utf8'))
  const { source } = (await createJournal({ repoDir: join(staging, 'authority.git') }).readEvents()).events[0].data
  assert.equal(manifest.sourceDevice, 'mac')
  assert.deepEqual(source.files.map(file => file.text), [hotBytes, coldBytes])
  for (const write of [
    () => world.remember({ gist: 'late local annotation' }),
    () => world.archiveMemory({ days: 7 }),
    () => world.restoreMemory('legacy-cold'),
    () => createWorld({ home: checkout }).remember({ gist: 'new process after cutover' }),
  ]) assert.equal(write().code, 'LEGACY_MEMORY_FROZEN')
  assert.equal(await readFile(main, 'utf8'), hotBytes)
  assert.equal(await readFile(archived, 'utf8'), coldBytes)
  assert.equal((await prepareMemoryCutover({ checkout, staging })).backupRestored, true)
  assert.deepEqual(JSON.parse(await readFile(join(staging, 'cutover.json'), 'utf8')), manifest)
  await assert.rejects(() => prepareMemoryCutover({ checkout, staging: join(tmp, 'different-stage') }),
    { code: 'MEMORY_FENCE_CONFLICT' })

  const journal = createJournal({ repoDir: join(staging, 'authority.git') })
  await journal.init()
  try {
    const result = await appendMemoryBatch(journal, { actor: 'fixture', records: [
      { eventId: 'shared-first-write', kind: 'note', fields: { gist: 'first shared event', visibility: 'private' } },
    ] })
    assert.equal(result.records[0].state, 'committed')
  } finally { await journal.release() }
  await assert.rejects(() => prepareMemoryCutover({ checkout, staging }), { code: 'MEMORY_AUTHORITY_ALREADY_WRITABLE' })
  assert.equal((await journal.readEvents()).events.length, 2)
})

test('cutover refuses a locked target, a receiving authority, and a copied baseline before fencing the source', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'we-cutover-preflight-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const checkout = await committedCheckout(tmp)
  const sourceRoot = await realpath(checkout)
  async function stage(name) {
    const staging = join(tmp, name)
    await mkdir(staging, { mode: 0o700 })
    await writeFile(join(staging, 'plan.json'),
      JSON.stringify({ version: 1, source: sourceRoot, fenceId: randomUUID() }), { mode: 0o600 })
    return { staging, journal: createJournal({ repoDir: join(staging, 'authority.git') }) }
  }

  const receiving = await stage('receiving')
  await receiving.journal.init()
  try {
    await assert.rejects(() => prepareMemoryCutover({ checkout, staging: receiving.staging }), { code: 'LOCKED' })
    await appendMemoryBatch(receiving.journal, { actor: 'fixture', records: [
      { eventId: 'shared-existing-write', kind: 'note', fields: { gist: 'already received' } },
    ] })
  } finally { await receiving.journal.release() }
  await assert.rejects(() => prepareMemoryCutover({ checkout, staging: receiving.staging }),
    { code: 'MEMORY_AUTHORITY_ALREADY_WRITABLE' })
  assert.equal((await receiving.journal.readEvents()).events.length, 1)

  const copied = await stage('copied')
  await copied.journal.init()
  try {
    await importLegacyBaseline(copied.journal, (await captureLegacyCheckout(checkout, 'mac')).source)
  } finally { await copied.journal.release() }
  await assert.rejects(() => prepareMemoryCutover({ checkout, staging: copied.staging }), { code: 'MEMORY_FENCE_MISSING' })
  await assert.rejects(() => lstat(join(checkout, 'state', 'memory-write.sqlite')), { code: 'ENOENT' })
  createWorld({ home: checkout }).remember({ gist: 'local write still available' })
  assert.match(await readFile(join(checkout, 'memory', 'records.jsonl'), 'utf8'), /local write still available/)
})

test('a prepared manifest cannot silently recreate an authority that was moved away', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'we-cutover-missing-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const checkout = await committedCheckout(tmp), staging = join(tmp, 'stage')
  await prepareMemoryCutover({ checkout, staging })
  const original = join(staging, 'authority.git'), activated = join(tmp, 'activated.git')
  await rename(original, activated)
  await assert.rejects(() => prepareMemoryCutover({ checkout, staging }), { code: 'MEMORY_STAGED_JOURNAL_MISSING' })
  await assert.rejects(() => lstat(original), { code: 'ENOENT' })
  await mkdir(original)
  await assert.rejects(() => prepareMemoryCutover({ checkout, staging }), { code: 'MEMORY_STAGED_JOURNAL_MISSING' })
  assert.equal((await createJournal({ repoDir: activated }).readEvents()).events.length, 1)
})

test('a restored handoff must be private, match the Mac checkpoint and never overwrite', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'we-cutover-restore-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const checkout = await committedCheckout(tmp), staging = join(tmp, 'stage'), target = join(tmp, 'target')
  await prepareMemoryCutover({ checkout, staging })
  const bundle = join(staging, 'mac-baseline.bundle'), descriptor = join(staging, 'cutover.json')
  const args = { staging, target }
  if (process.platform !== 'win32') {
    assert.equal((await lstat(bundle)).mode & 0o777, 0o600)
    await chmod(bundle, 0o644)
    await assert.rejects(() => restoreMemoryCutover(args), { code: 'UNSAFE_MEMORY_HANDOFF' })
    await chmod(bundle, 0o600)
  }
  const original = JSON.parse(await readFile(descriptor, 'utf8'))
  await writeFile(descriptor, JSON.stringify({ ...original, digest: '0'.repeat(64) }))
  await assert.rejects(() => restoreMemoryCutover(args), { code: 'MEMORY_HANDOFF_PARITY_FAILED' })
  await assert.rejects(() => lstat(target), { code: 'ENOENT' })
  await writeFile(descriptor, JSON.stringify(original))
  const restored = await restoreMemoryCutover(args)
  assert.equal(restored.checkpoint, original.checkpoint)
  assert.equal(restored.records, 1)
  assert.equal(execFileSync('git', ['--git-dir=' + join(target, 'authority.git'), 'remote'], { encoding: 'utf8' }).trim(), '')
  await assert.rejects(() => restoreMemoryCutover(args), { code: 'MEMORY_TARGET_EXISTS' })
})

test('retained Mac originals survive cutover and restore but take a separate authorized search', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'we-cutover-retained-'))
  const checkout = await committedCheckout(tmp), staging = join(tmp, 'stage'), target = join(tmp, 'target')
  const main = join(checkout, 'memory', 'records.jsonl')
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { stdio: 'pipe', windowsHide: true }).toString().trim()
  const commit = () => {
    git('add', 'memory')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Synthetic snapshot')
    return git('rev-parse', 'HEAD')
  }
  const record = (id, gist, extras = {}) => ({ id, kind: 'note', ts: '2025-11-01T00:00:00Z', gist, visibility: 'public', ...extras })
  const previous = record('old', 'vermilion compass', { factKey: 'fixture.compass' })
  const correction = record('new', 'indigo dial', { factKey: 'fixture.compass', supersedes: 'old', ts: '2025-11-02T00:00:00Z' })
  const unresolved = record('uncertain', 'luminous turntable', { visibility: 'private', detail: 'verbatim private original' })
  const priorBytes = [previous, correction, unresolved].map(x => JSON.stringify(x)).join('\r\n') + '\r\n'
  await writeFile(main, priorBytes)
  const retainedCommit = commit()
  const currentBytes = JSON.stringify(correction) + '\n'
  await writeFile(main, currentBytes)
  const currentCommit = commit()
  let journal, server
  t.after(async () => {
    if (server?.listening) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    await journal?.release()
    await rm(tmp, { recursive: true, force: true })
  })
  await assert.rejects(() => prepareMemoryCutover({ checkout, staging, retainedCommit: currentCommit }), { code: 'BAD_MAC_RETAINED_SOURCE' })
  // No apparent current fact can lose its correction merely because the
  // correcting row disappeared when the legacy ledger was rewritten.
  await writeFile(main, JSON.stringify(previous) + '\n')
  await assert.rejects(() => prepareMemoryCutover({ checkout, staging, retainedCommit }), { code: 'LEGACY_RETAINED_CURRENT_CONFLICT' })
  await assert.rejects(() => lstat(join(checkout, 'state', 'memory-write.sqlite')), { code: 'ENOENT' })
  await writeFile(main, currentBytes)
  const prepared = await prepareMemoryCutover({ checkout, staging, retainedCommit })
  assert.deepEqual(prepared.retained, { rows: 3, missing: 2, superseded: 1, unresolved: 1, changedSurvivingIds: 0 })
  await assert.rejects(() => prepareMemoryCutover({ checkout, staging }), { code: 'MEMORY_STAGE_MISMATCH' })
  assert.equal((await prepareMemoryCutover({ checkout, staging, retainedCommit })).backupRestored, true)
  const descriptor = join(staging, 'cutover.json'), originalManifest = await readFile(descriptor, 'utf8')
  const manifest = JSON.parse(originalManifest)
  const { retainedDigest, ...incompleteManifest } = manifest
  await writeFile(descriptor, JSON.stringify(incompleteManifest))
  await assert.rejects(() => restoreMemoryCutover({ staging, target }), { code: 'MEMORY_HANDOFF_PARITY_FAILED' })
  await writeFile(descriptor, originalManifest)
  assert.equal((await restoreMemoryCutover({ staging, target })).retained, 2)
  journal = createJournal({ repoDir: join(target, 'authority.git') })
  await journal.init()
  const snapshot = await journal.readSnapshot()
  assert.equal(snapshot.memoryHeads['fixture.compass'], 'new')
  const data = (await journal.readEvents()).events[0].data
  const bootstrap = readLegacyBootstrap(data)
  assert.equal(data.retained.digest, retainedDigest)
  assert.equal(bootstrap.source.files[0].text, currentBytes)
  assert.equal(bootstrap.prior.files[0].text, priorBytes)
  assert.throws(() => readLegacyBootstrap({ ...data, retained: { ...data.retained, digest: '0'.repeat(64) } }),
    { code: 'LEGACY_RETAINED_DIGEST_MISMATCH' })

  const owner = 'o'.repeat(45), phone = 'p'.repeat(45), generation = 'retained-fixture'
  let allowOwnerRecall = true
  server = createServer(createMemoryHttp({ journal, generation, allowExplicitRecall: true, authenticateDevice: ({ id, credential }) => {
    if (id === 'device-mac' && credential === owner) return { actor: 'stable-mac', read: true, passiveRecall: true, explicitRecall: allowOwnerRecall }
    if (id === 'device-phone' && credential === phone) return { actor: 'stable-phone', read: true }
    return null
  } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const client = (id, credential) => createMemoryHttpClient({ url, id, credential, generation, allowLoopbackHttp: true })
  const authorized = client('device-mac', owner), mobile = client('device-phone', phone)
  const lookup = (query, opts) => ({ query, full: true, deep: true, retainedHistory: true, ...opts })
  await assert.rejects(mobile.recall(lookup(previous.gist)), { code: 'MEMORY_RECALL_FORBIDDEN' })
  await assert.rejects(authorized.recall(lookup('', {})), { code: 'BAD_MEMORY_RECALL' })
  await assert.rejects(authorized.recall(lookup(previous.gist, { deep: false })), { code: 'BAD_MEMORY_RECALL' })
  assert.deepEqual((await mobile.view()).records.map(r => r.id), ['new'])
  assert.deepEqual((await mobile.starMap()).nodes.map(r => r.id), ['new'])
  assert.deepEqual((await authorized.recallContext('Do you remember the vermilion compass?')).results, [])
  assert.ok((await authorized.recall({ query: previous.gist, deep: true })).records.every(r => r.id === 'new'))
  const [old] = (await authorized.recall(lookup(previous.gist))).records
  assert.equal(old.id, 'old')
  assert.equal(old.archived, true)
  assert.equal(old.superseded, true)
  assert.equal(old.historyStatus, 'superseded')
  const [privateRow] = (await authorized.recall(lookup(unresolved.gist))).records
  assert.equal(privateRow.id, 'uncertain')
  assert.equal(privateRow.historyStatus, 'unresolved')
  assert.equal(privateRow.superseded, false)
  assert.equal(privateRow.detail, unresolved.detail)
  allowOwnerRecall = false
  await assert.rejects(authorized.recall(lookup(unresolved.gist)), { code: 'MEMORY_RECALL_FORBIDDEN' })
  allowOwnerRecall = true

  const action = operation => decide(snapshot, { operation, idempotencyKey: operation, payload: { factId: unresolved.id } },
    { actor: 'owner', now: '2026-03-01T00:00:00Z', newId: eventId })
  assert.equal(action('memory.restore').code, 'MEMORY_RETAINED_HISTORY')
  const tombstone = action('memory.tombstone')
  assert.equal(tombstone.status, 200)
  await journal.appendBatch({ expectedHead: snapshot.head, events: tombstone.events })
  assert.equal((await journal.readSnapshot()).memoryHistory.retained.get(unresolved.id).tombstoned, true)
  assert.ok((await authorized.recall(lookup(unresolved.gist))).records.every(r => r.id !== unresolved.id))
})
