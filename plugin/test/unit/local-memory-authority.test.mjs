import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readRemoteExplicitRecall, readRemoteMemoryStarMap, readRemoteMemoryView, readRemoteRecallContext } from '../../lib/host/memory-remote.mjs'
import { createHostMemorySubmit } from '../../lib/host/memory-submit.mjs'
import { prepareMemoryCutover } from '../../scripts/prepare-memory-cutover.mjs'
import { restoreMemoryCutover } from '../../scripts/restore-memory-cutover.mjs'
import { serveLocalMemory } from '../../scripts/serve-local-memory.mjs'
import { checkpointLocalMemory } from '../../scripts/checkpoint-local-memory.mjs'
import { legacyMemoryReadable, createMemoryWriter } from '../../kernel/memory-write-lock.mjs'
import { sha256 } from '../../kernel/hub/types.mjs'

test('one Mac journal: frozen old store, separate host grants, restart, offline receipt and read-only phone view', {
  skip: process.platform === 'win32',
}, async t => {
  // On macOS the user TMPDIR can be too long for an AF_UNIX address.
  const path = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'we-local-test-'))
  let daemon
  t.after(async () => { await daemon?.close(); await rm(path, { recursive: true, force: true }) })
  const old = join(path, 'mac')
  const paired = join(path, 'paired')
  const transfer = join(path, 'transfer')
  const data = join(path, 'data')
  await mkdir(join(old, 'memory'), { recursive: true })
  await mkdir(paired, { mode: 0o700 })
  const lines = [
    { id: 'mac-private', gist: 'orchid chronometer original', detail: 'owner-only dial A-317', visibility: 'private' },
    { id: 'mac-public', gist: 'orchid chronometer catalog', detail: 'do not copy into summaries', visibility: 'public' },
  ].map(r => JSON.stringify({ kind: 'note', ts: '2026-01-25T00:00:00.000Z', ...r })).join('\r\n') + '\r\n'
  await writeFile(join(old, 'memory', 'records.jsonl'), lines)
  const git = (...args) => execFileSync('git', ['-C', old, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('add', 'memory')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Synthetic baseline')
  await prepareMemoryCutover({ checkout: old, staging: transfer, freezeLegacy: true })
  const restored = await restoreMemoryCutover({ staging: transfer, target: data })
  assert.equal(restored.records, 2)
  assert.equal(restored.seq, 1)
  assert.equal(legacyMemoryReadable(old), false)
  assert.equal(createMemoryWriter(old)(() => assert.fail('legacy writer allowed')).code, 'LEGACY_MEMORY_FROZEN')
  const socket = join(path, 'memory.sock')
  const generation = 'mac-fixture-v1'
  const grantsFile = join(path, 'grants.json')
  const configFile = join(path, 'authority.json')
  const save = (file, config) => writeFile(file, JSON.stringify(config), { mode: 0o600 })
  const bind = async (root, id) => {
    const folder = join(root, 'state', 'memory-authority')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const file = join(folder, 'binding.json')
    const credential = randomBytes(32).toString('base64url')
    await save(file, { socket, id, credential, generation })
    return { file, credentialHash: sha256(credential) }
  }
  const desktop = await bind(old, 'mac-desktop')
  const phone = await bind(paired, 'mac-paired-view')
  const grants = {
    'mac-desktop': { credentialHash: desktop.credentialHash, read: true, write: true, explicitRecall: true },
    'mac-paired-view': { credentialHash: phone.credentialHash, read: true, passiveRecall: true },
  }
  await save(grantsFile, grants)
  await save(configFile, { socket, journalPath: join(data, 'authority.git'), generation, grantsFile })
  const sender = createHostMemorySubmit({ root: old, file: desktop.file })
  const args = { kind: 'note', gist: 'new shared orchid chronometer result', detail: 'owner-only dial C-910', visibility: 'public' }
  const desktopQuery = { query: 'orchid chronometer original', full: true }

  daemon = await serveLocalMemory(configFile)
  assert.equal((await stat(socket)).mode & 0o777, 0o600)
  await assert.rejects(serveLocalMemory(configFile), { code: 'LOCKED' })
  const view = await readRemoteMemoryView(phone.file)
  assert.equal(view.cursor.seq, 1)
  assert.deepEqual(view.records.map(x => x.id), ['mac-public'])
  const original = await readRemoteExplicitRecall(desktop.file, desktopQuery)
  assert.match(JSON.stringify(original), /owner-only dial A-317/)
  await assert.rejects(readRemoteExplicitRecall(phone.file, desktopQuery), { code: 'MEMORY_RECALL_FORBIDDEN' })
  const summary = await readRemoteExplicitRecall(phone.file, { query: 'orchid chronometer', full: true }, { summariesOnly: true })
  assert.equal(summary.scope, 'public-summaries')
  assert.deepEqual(summary.records.map(row => row.id), ['mac-public'])
  assert.doesNotMatch(JSON.stringify(summary), /owner-only|do not copy/)
  await assert.rejects(readRemoteExplicitRecall(phone.file, { ...desktopQuery, deep: true, retainedHistory: true }, { summariesOnly: true }),
    { code: 'MEMORY_RECALL_FORBIDDEN' })
  const unauthorized = await createHostMemorySubmit({ root: paired, file: phone.file }).remember(args, { eventId: 'fixture-no-grant' })
  assert.equal(unauthorized.ok, false)
  assert.equal(unauthorized.code, 'MEMORY_WRITE_FORBIDDEN')
  await daemon.close()
  daemon = null
  assert.equal((await sender.remember(args, { eventId: 'fixture-paid-offline' })).state, 'pending')

  daemon = await serveLocalMemory(configFile)
  await sender.retry()
  const delta = await readRemoteMemoryView(phone.file, view.cursor)
  assert.equal(delta.cursor.seq, 2)
  assert.equal(delta.upserts.length, 1)
  assert.equal(delta.upserts[0].gist, args.gist)
  const result = await sender.remember(args, { eventId: 'fixture-paid-offline' })
  assert.equal(result.ok, true)
  assert.equal((await readRemoteMemoryView(phone.file)).cursor.seq, 2)
  const evidence = await readRemoteRecallContext(phone.file, 'Do you remember the shared orchid chronometer result?')
  const map = await readRemoteMemoryStarMap(phone.file)
  assert.equal(map.cursor.digest, delta.cursor.digest)
  assert.match(JSON.stringify(evidence), /new shared orchid chronometer result/)
  assert.doesNotMatch(JSON.stringify({ evidence, map }), /owner-only|do not copy/)

  await save(grantsFile + '.next', { 'mac-desktop': grants['mac-desktop'] })
  await rename(grantsFile + '.next', grantsFile)
  await assert.rejects(readRemoteMemoryView(phone.file), { code: 'DEVICE_AUTH_REQUIRED' })
  await chmod(path, 0o755)
  await assert.rejects(readRemoteMemoryView(desktop.file), { code: 'BAD_MEMORY_SOCKET' })
  await chmod(path, 0o700)
  assert.equal((await readRemoteMemoryView(desktop.file)).cursor.seq, 2)

  const backup = join(path, 'backup'), recovery = join(path, 'recovery')
  const active = { source: join(data, 'authority.git'), target: backup }
  await assert.rejects(checkpointLocalMemory(active), { code: 'LOCKED' })
  await daemon.close()
  daemon = null
  await assert.rejects(checkpointLocalMemory({ ...active, expected: restored.checkpoint }), { code: 'MEMORY_CHECKPOINT_MISMATCH' })
  const stored = await checkpointLocalMemory(active)
  assert.equal(stored.seq, 2)
  await assert.rejects(checkpointLocalMemory(active), { code: 'MEMORY_TARGET_EXISTS' })
  await rename(data, join(path, 'old-authority'))
  assert.deepEqual(await checkpointLocalMemory({ source: join(backup, 'authority.git'), target: recovery,
    expected: stored.checkpoint }), stored)
  await save(configFile, { socket, journalPath: join(recovery, 'authority.git'), generation, grantsFile })
  daemon = await serveLocalMemory(configFile)
  assert.equal((await readRemoteMemoryView(desktop.file)).cursor.digest, delta.cursor.digest)
  assert.match(JSON.stringify(await readRemoteExplicitRecall(desktop.file, { query: args.gist, full: true })), /owner-only dial C-910/)
  await sender.remember(args, { eventId: 'fixture-paid-offline' })
  assert.equal((await readRemoteMemoryView(desktop.file)).cursor.seq, 2)
})
