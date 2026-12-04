#!/usr/bin/env node
// Reports counts only. The optional write is confined to a fresh private temp directory.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { promisify } from 'node:util'
import { createJournal } from '../kernel/hub/journal.mjs'
import { LEGACY_HOT_PATH, legacyBootstrapData, readLegacyBootstrap } from '../kernel/hub/legacy-memory.mjs'
import { legacyReadAdapter } from '../kernel/hub/memory-history.mjs'
import { readMemoryView } from '../kernel/hub/memory-view.mjs'
import { importLegacyBaseline, readLegacySource, readMacRetainedSource } from '../kernel/hub/migrate-memory.mjs'
import { captureLegacyCheckout } from '../kernel/hub/reconcile-memory.mjs'
import { hubError } from '../kernel/hub/types.mjs'

const run = promisify(execFile)

async function restoreBackup(directory, head, data) {
  const git = (...args) => run('git', args, { cwd: directory, windowsHide: true, timeout: 30000, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0',
  } })
  await git('--git-dir=shadow.git', 'bundle', 'create', 'backup.bundle', 'refs/heads/authority-v2')
  await git('clone', '--quiet', '--bare', 'backup.bundle', 'restored.git')
  await git('--git-dir=restored.git', 'fsck', '--no-reflogs', '--strict')
  const restored = createJournal({ repoDir: join(directory, 'restored.git') })
  try {
    await restored.init()
    const history = await restored.readEvents()
    assert.equal(history.head, head)
    assert.equal(history.events.length, 1)
    assert.deepEqual(history.events[0].data, data)
    const snapshot = await restored.readSnapshot()
    assert.equal(snapshot.memoryHistory.retained.size, readLegacyBootstrap(data).retainedRows.size)
  } finally { await restored.release() }
}

async function main() {
  const { values: { checkout, device, repo, commit, shadow, 'retained-commit': retainedCommit } } = parseArgs({ options: {
    repo: { type: 'string' }, commit: { type: 'string' }, checkout: { type: 'string' }, device: { type: 'string' },
    shadow: { type: 'boolean' }, 'retained-commit': { type: 'string' },
  } })
  if ((checkout ? !device || repo !== undefined || commit !== undefined : device !== undefined || !repo || !commit) ||
      (retainedCommit !== undefined && (!checkout || device !== 'mac'))) {
    throw hubError('USAGE', 'Use a pinned Git commit or exactly one explicitly selected working checkout')
  }
  const capture = checkout ? await captureLegacyCheckout(checkout, device) : null
  const source = capture ? capture.source : await readLegacySource(repo, commit)
  const retained = retainedCommit === undefined ? undefined : await readMacRetainedSource(checkout, source, retainedCommit)
  const data = legacyBootstrapData(source, retained)
  const { report, retainedRows } = readLegacyBootstrap(data)
  const plan = { mode: 'plan', productionFenced: false,
    ...(capture ? { sourceKind: 'working-tree', device, observedHead: capture.head, capturedAt: capture.capturedAt } :
      { sourceKind: 'git-commit', commit: source.commit }),
    files: source.files.map(({ path, oid, text }) => ({ path, oid, bytes: Buffer.byteLength(text) })), ...report,
    ...(retained && { retainedCommit, retainedDigest: data.retained.digest,
      retainedBytes: retained.files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0) }) }
  if (!shadow) return plan
  const directory = await mkdtemp(join(tmpdir(), 'world-eye-memory-shadow-'))
  let journal = createJournal({ repoDir: join(directory, 'shadow.git') })
  try {
    await journal.init()
    const first = await importLegacyBaseline(journal, source, { retained })
    await journal.release()
    journal = createJournal({ repoDir: join(directory, 'shadow.git') })
    await journal.init()
    const replay = await importLegacyBaseline(journal, source, { retained })
    assert.ok(replay.replayed && first.head === replay.head)
    const history = await journal.readEvents()
    assert.equal(history.events.length, 1)
    assert.deepEqual(history.events[0].data, data) // Verifies exact UTF-8, formatting and line endings.
    const snapshot = await journal.readSnapshot()
    const current = legacyReadAdapter(snapshot.memoryHistory, { activeOnly: true })
    const all = legacyReadAdapter(snapshot.memoryHistory)
    const hot = legacyReadAdapter(snapshot.memoryHistory, { includeArchived: false })
    const expected = source.files.flatMap(({ path, text }) => text.split('\n').filter(line => line.trim()).map(line => {
      const row = JSON.parse(line)
      return path === LEGACY_HOT_PATH ? row : { ...row, __archived: true }
    }))
    assert.deepEqual(all, expected)
    assert.deepEqual(hot, expected.filter(row => !row.__archived))
    assert.deepEqual(snapshot.memoryHistory.retained,
      new Map([...retainedRows].map(([id, item]) => [id, { ...item, seq: 1, tombstoned: false }])))
    assert.ok([...retainedRows].every(([id]) => !snapshot.memoryHistory.records.has(id)))

    const originalRoot = join(directory, 'original')
    const rebuiltRoot = join(directory, 'rebuilt')
    const save = async (root, path, text) => {
      const file = join(root, path)
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(file, text, { mode: 0o600 })
    }
    for (const { path, text } of source.files) await save(originalRoot, path, text)
    const bySourcePath = new Map(source.files.map(({ path }) => [path, []]))
    for (const { __archived, ...row } of all) bySourcePath.get(snapshot.memoryHistory.records.get(row.id).sourcePath).push(JSON.stringify(row))
    for (const [path, lines] of bySourcePath) await save(rebuiltRoot, path, lines.join('\n') + (lines.length ? '\n' : ''))
    const { createWorld } = await import('../lib/core.mjs')
    const original = createWorld({ home: originalRoot }), rebuilt = createWorld({ home: rebuiltRoot })
    assert.equal(original.memoryArchiveStatus().hot - original.memoryArchiveStatus().superseded,
      current.length - all.filter(row => row.__archived && snapshot.memoryHistory.superseded.has(row.id)).length)
    assert.deepEqual(original.memoryArchiveStatus(), rebuilt.memoryArchiveStatus())
    const probes = all.length ? [...new Set([0, Math.floor(all.length / 2), all.length - 1, all.findIndex(row => row.__archived)])]
      .filter(i => i >= 0).map(i => all[i].gist.slice(0, 32)) : []
    for (const q of probes) {
      for (const deep of [false, true]) {
        const params = { deep, mode: 'v4', semantic: false, learn: false, explore: false, tune: { strength: false } }
        const resultsOf = (world) => world.recall(q, params).records.map(({ id, gist, detail, ts, archived, superseded }) =>
          ({ id, gist, detail, ts, archived, superseded }))
        assert.deepEqual(resultsOf(rebuilt), resultsOf(original))
      }
    }

    const start = performance.now()
    const view = await readMemoryView(journal, { generation: 'shadow', limit: 50 })
    const initialMs = Math.round(performance.now() - start)
    const privateIds = new Set(all.filter(row => row.visibility !== 'public' || row.consolidation).map(row => row.id))
    assert.ok(view.records.every(row => !privateIds.has(row.id) && !retainedRows.has(row.id) && !Object.hasOwn(row, 'detail')))
    const updated = await readMemoryView(journal, { generation: 'shadow', limit: 50, cursor: view.cursor })
    assert.deepEqual(updated.upserts, [])
    assert.deepEqual(updated.removedIds, [])
    await restoreBackup(directory, replay.head, data)
    return { ...plan, mode: 'shadow', byteParity: true, rowParity: true, hotColdParity: true, privateProjection: true,
      replayHeadUnchanged: true, backupRestored: true, active: current.length, recallComparisons: probes.length * 2,
      projected: view.records.length, initialMs, ...(retained && { retainedParity: true, retainedSeparated: true }) }
  } finally {
    await journal.release()
    await rm(directory, { recursive: true, force: true })
  }
}

try { console.log(JSON.stringify(await main(), null, 2)) }
catch (error) {
  // An assertion or Git failure can include private text. Never print its message or contents.
  console.error(`Shadow migration failed: ${error.code || error.name}`)
  if (error.code === 'USAGE') console.error('Usage: shadow-memory-migration.mjs (--repo REPO --commit FULL_OID | --checkout REPO --device LABEL [--retained-commit FULL_MAC_OID]) [--shadow]')
  process.exitCode = 1
}
