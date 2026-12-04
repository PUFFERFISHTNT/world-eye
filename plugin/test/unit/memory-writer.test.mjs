import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createMemoryWriter, freezeLegacyMemory, withLegacyMemoryMaintenance } from '../../kernel/memory-write-lock.mjs'
import { createWorld } from '../../lib/core.mjs'
import { sync } from '../../lib/sync.mjs'

test('a competing process cannot append while the local memory writer holds the lock', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'we-memory-writer-'))
  const module = new URL('../../kernel/memory-write-lock.mjs', import.meta.url).href
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createMemoryWriter } from ${JSON.stringify(module)};
    createMemoryWriter(process.argv[1])(() => {
      console.log('locked')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 24000)
    })
  `, home], { stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = once(child, 'exit')
  t.after(async () => {
    child.kill()
    await exited
    rmSync(home, { recursive: true, force: true })
  })
  const ready = await Promise.race([once(child.stdout, 'data'), exited])
  assert.equal(String(ready[0]).trim(), 'locked')
  const local = createMemoryWriter(home, { waitMs: 75 })
  let ran = false
  const denied = local(() => { ran = true })
  assert.equal(denied.status, 'pending')
  assert.equal(ran, false)
  assert.throws(() => freezeLegacyMemory(home, randomUUID(), { waitMs: 75 }), /locked/)
  child.kill('SIGKILL')
  await exited
  assert.equal(local(() => local(() => 'nested write')), 'nested write')

  const world = createWorld({ home })
  const result = world.remember({ gist: 'World Eye isolated write test' })
  assert.equal(result.ok, true)
  assert.equal(JSON.parse(readFileSync(world.paths.memoryFile, 'utf8')).id, result.id)
})

test('the first hot memory is still searchable and deduplicated after the file passes 4 MB', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'we-memory-large-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const world = createWorld({ home })
  const gist = 'wintergreen compass lookup test'
  const original = world.remember({ gist })
  const detail = 'fixture padding '.repeat(80)
  const more = Array.from({ length: 3300 }, (_, i) => JSON.stringify({
    id: `fixture-${i}`, ts: '2025-11-29T00:00:00Z', kind: 'note', gist: `synthetic row ${i}`, detail,
  }))
  appendFileSync(world.paths.memoryFile, more.join('\n') + '\n')
  const oldSize = statSync(world.paths.memoryFile).size
  assert.ok(oldSize > 4_000_000)
  const found = world.recall('wintergreen compass', { mode: 'v2', semantic: false, learn: false, explore: false })
  assert.equal(found.records[0]?.id, original.id)
  assert.equal(world.memoryArchiveStatus().hot, 3301)
  assert.equal(world.remember({ gist }).id, original.id)
  assert.equal(statSync(world.paths.memoryFile).size, oldSize)
})

test('the standalone archiver respects the live memory fence and never drops malformed or conflicting legacy rows', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'we-legacy-archive-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const memory = join(home, 'memory')
  const hot = join(memory, 'records.jsonl')
  const archived = join(memory, 'archive', 'records-2021-01.jsonl')
  mkdirSync(join(memory, 'archive'), { recursive: true })
  const note = { id: 'old-note', ts: '2021-01-02T00:00:00Z', gist: 'synthetic note' }
  const row = JSON.stringify(note) + '\n'
  const script = fileURLToPath(new URL('../../scripts/memory-index.mjs', import.meta.url))
  const run = (extra = {}) => spawnSync(process.execPath, [script, '--archive-days', '7'], {
    encoding: 'utf8', timeout: 10_000, env: { ...process.env, WORLD_EYE_HOME: home,
      WORLD_EYE_MEMORY_REMOTE_CONFIG: '', WORLD_EYE_MEMORY_VIEW_JOURNAL: '', WORLD_EYE_MEMORY_VIEW_GENERATION: '', ...extra },
  })
  writeFileSync(hot, row + '{malformed\n')
  let result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /LEGACY_MEMORY_INVALID_ROW/)
  assert.equal(readFileSync(hot, 'utf8'), row + '{malformed\n')
  assert.equal(existsSync(archived), false)

  const conflict = JSON.stringify({ ...note, gist: 'different archived body' }) + '\n'
  writeFileSync(hot, row)
  writeFileSync(archived, conflict)
  result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /LEGACY_MEMORY_ARCHIVE_CONFLICT/)
  assert.equal(readFileSync(hot, 'utf8'), row)
  assert.equal(readFileSync(archived, 'utf8'), conflict)

  writeFileSync(archived, '')
  result = run({ WORLD_EYE_MEMORY_REMOTE_CONFIG: '/not-read-by-the-archive' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /LEGACY_MEMORY_FROZEN/)
  assert.equal(readFileSync(hot, 'utf8'), row)
  assert.equal(readFileSync(archived, 'utf8'), '')

  result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).movedThisRun, 1)
  assert.equal(readFileSync(hot, 'utf8'), '')
  assert.equal(readFileSync(archived, 'utf8'), row)

  writeFileSync(hot, row)
  freezeLegacyMemory(home, randomUUID())
  result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /LEGACY_MEMORY_FROZEN/)
  assert.equal(readFileSync(hot, 'utf8'), row)
  assert.equal(readFileSync(archived, 'utf8'), row)
})

test('cutover cannot overlap a running checkout change and frozen Git sync does not touch the checkout', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'we-legacy-checkout-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, '.git'))
  let finish
  const underway = withLegacyMemoryMaintenance(home, () => new Promise(resolve => { finish = resolve }))
  assert.equal(typeof finish, 'function')
  const id = randomUUID()
  try {
    assert.throws(() => freezeLegacyMemory(home, id, { waitMs: 20 }), /locked/)
    assert.equal(createMemoryWriter(home, { waitMs: 20 })(() => assert.fail('unexpected write')).code, 'MEMORY_WRITE_UNAVAILABLE')
  } finally {
    finish('git finished')
  }
  assert.equal(await underway, 'git finished')
  freezeLegacyMemory(home, id)
  const denied = await sync(home, { device: 'test-vps' })
  assert.equal(denied.code, 'LEGACY_MEMORY_FROZEN')
  assert.deepEqual(denied.steps, [])
  assert.equal(existsSync(join(home, 'devices')), false)
  assert.equal(existsSync(join(home, 'state', 'sync-times.json')), false)
})
