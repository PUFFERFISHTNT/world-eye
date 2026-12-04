import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { sharedMemoryTarget } from '../../kernel/memory-target.mjs'
import { freezeLegacyMemory, withLegacyMemoryMaintenance } from '../../kernel/memory-write-lock.mjs'
import { createWorld } from '../../lib/core.mjs'
import { readMemoryRemoteBinding } from '../../lib/host/memory-remote.mjs'
import { attachSessionLanes } from '../../lib/host/session-lanes.mjs'
import { buildWakeTask } from '../../lib/wake-prompt.mjs'

const fixture = t => {
  const root = mkdtempSync(join(tmpdir(), 'we-memory-opt-in-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('private host directory wins over inherited settings and a partial config stays opted in', t => {
  const root = fixture(t)
  const folder = join(root, 'state', 'memory-authority')
  const file = join(folder, 'binding.json')
  const inherited = { WORLD_EYE_MEMORY_REMOTE_CONFIG: join(root, 'parent.json') }
  const tide = { ...inherited, WORLD_EYE_TIDE_ATTEMPT: 'fixture-attempt' }
  assert.equal(sharedMemoryTarget(root, {}), null)
  assert.equal(sharedMemoryTarget(root, { WORLD_EYE_MEMORY_VIEW_JOURNAL: root }).mode, 'unavailable')
  assert.equal(sharedMemoryTarget(root, tide).mode, 'unavailable')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  assert.deepEqual(sharedMemoryTarget(root, inherited), { mode: 'remote', file })
  assert.throws(() => readMemoryRemoteBinding(file), { code: 'BAD_MEMORY_BINDING' })
  writeFileSync(file, '{ malformed-fixture-secret', { mode: 0o600 })
  assert.throws(() => readMemoryRemoteBinding(file), error => error.code === 'BAD_MEMORY_BINDING' &&
    !error.message.includes('malformed-fixture-secret'))
  const binding = { url: 'https://fixture.example.invalid', id: 'fixture-device', credential: 'x'.repeat(40), generation: 'test-v2' }
  writeFileSync(file, JSON.stringify(binding), { mode: 0o600 })
  assert.deepEqual(readMemoryRemoteBinding(file), binding)
  const tideFile = sharedMemoryTarget(root, tide).file
  assert.equal(tideFile, join(folder, 'tide-binding.json'))
  assert.throws(() => readMemoryRemoteBinding(tideFile), { code: 'BAD_MEMORY_BINDING' })
  if (process.platform !== 'win32') {
    chmodSync(file, 0o644)
    assert.throws(() => readMemoryRemoteBinding(file), { code: 'BAD_MEMORY_BINDING' })
    chmodSync(file, 0o600)
    const other = join(root, 'other.json')
    writeFileSync(other, JSON.stringify(binding), { mode: 0o600 })
    rmSync(file)
    symlinkSync(other, file)
    assert.throws(() => readMemoryRemoteBinding(file), { code: 'BAD_MEMORY_BINDING' })
    chmodSync(folder, 0o755)
    assert.equal(sharedMemoryTarget(root, inherited).mode, 'unavailable')
  }
})

test('a running host stops reading and writing its old memory on opt-in or cutover', async t => {
  const root = fixture(t)
  const world = createWorld({ home: root })
  const note = 'synthetic-cobalt-lantern'
  assert.ok(world.remember({ gist: note }).ok)
  const records = readFileSync(world.paths.memoryFile)
  const projection = join(root, 'memory', 'projection.md')
  writeFileSync(projection, note)
  const pluginDir = root
  mkdirSync(join(root, 'prompts'))
  writeFileSync(join(root, 'prompts', 'wake-task.md'), '本轮任务\n<记忆投影>\n')
  const { buildAppPrompt } = attachSessionLanes({
    ctx: {}, world, cfg: () => ({}), pluginDir,
    say() {}, loadPrompt: () => 'test persona',
    readToolbookIndex: () => '', readCapabilityIndex: () => '', readLessonIndex: () => '',
  })
  const wake = () => buildWakeTask({ pluginDir, home: root, configFile: join(root, 'config.json') })
  const recall = () => world.recall(note, { semantic: false, learn: false, explore: false })
  assert.match(buildAppPrompt(), new RegExp(note))
  assert.match(wake(), new RegExp(note))
  assert.equal(recall().records[0]?.gist, note)
  const blocked = async () => {
    assert.doesNotMatch(buildAppPrompt(), new RegExp(note))
    assert.doesNotMatch(wake(), new RegExp(note))
    assert.equal(recall().code, 'SHARED_RECALL_UNAVAILABLE')
    assert.equal(world.remember({ gist: 'blocked fixture' }).code, 'LEGACY_MEMORY_FROZEN')
    assert.match(world.writeMemoryCard(), /旧记忆卡片已停用/)
    assert.equal(readFileSync(projection, 'utf8'), note)
    assert.equal((await withLegacyMemoryMaintenance(root, () => assert.fail('unexpected mutation'))).code, 'LEGACY_MEMORY_FROZEN')
    assert.deepEqual(readFileSync(world.paths.memoryFile), records)
  }
  const folder = join(root, 'state', 'memory-authority')
  mkdirSync(folder, { mode: 0o700 })
  await blocked() // The file has not been provisioned.
  freezeLegacyMemory(root, randomUUID())
  rmdirSync(folder)
  await blocked() // The old checkout stays fenced even after binding loss.
})
