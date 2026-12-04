import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LEGACY_HOT_PATH } from '../../kernel/hub/legacy-memory.mjs'
import { readLegacySource } from '../../kernel/hub/migrate-memory.mjs'
import { captureLegacyCheckout, reconcileLegacyMemory } from '../../kernel/hub/reconcile-memory.mjs'

const git = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim()
const row = (id, override = {}) => ({ id, ts: '2026-08-01T16:00:00Z', gist: 'synthetic note: ' + id,
  kind: 'preference', detail: 'PRIVATE-ORIGINAL-' + id, visibility: 'private', ...override })
const jsonl = (records, eol = '\n') => records.map(item => JSON.stringify(item)).join(eol) + eol
const shadowCli = fileURLToPath(new URL('../../scripts/shadow-memory-migration.mjs', import.meta.url))

async function fixture(t, rows) {
  const root = await mkdtemp(join(tmpdir(), 'we-memory-reconcile-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const write = async (path, text) => {
    const file = join(root, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  git(root, 'init', '-q')
  git(root, 'config', 'core.autocrlf', 'false')
  await write(LEGACY_HOT_PATH, jsonl(rows))
  git(root, 'add', '--', LEGACY_HOT_PATH)
  git(root, 'commit', '-qm', 'synthetic baseline')
  const head = git(root, 'rev-parse', 'HEAD')
  const baseline = await readLegacySource(root, head)
  const capture = async (label, rows, eol = '\n') => {
    await write(LEGACY_HOT_PATH, jsonl(rows, eol))
    return captureLegacyCheckout(root, label)
  }
  return { root, write, baseline, head, capture }
}

test('freeze preserves working bytes including private uncommitted CRLF, merge sees additions beyond each lagging checkout', async t => {
  const base = row('one', { supersedes: 'old-omitted' }), added = row('addition', { detail: '换端时不漏原句 🐋' })
  const f = await fixture(t, [base])
  const windows = await f.capture('windows', [base], '\r\n')
  const mac = await f.capture('mac', [base, added])
  const vps = await f.capture('vps', [base])
  assert.equal(mac.head, f.head)
  assert.deepEqual(mac.source.origin, { kind: 'working-tree', device: 'mac' })
  assert.equal(windows.source.files[0].text, jsonl([base], '\r\n'))
  assert.equal(mac.source.files[0].text, jsonl([base, added]))
  assert.notEqual(windows.digest, vps.digest)
  assert.notEqual(mac.source.files[0].oid, f.baseline.files[0].oid)
  const report = reconcileLegacyMemory(f.baseline, [mac, windows, vps], ['mac', 'windows', 'vps'])
  assert.equal(report.summary.evidenceComplete, true)
  assert.equal(report.summary.productionFenced, false)
  assert.equal(report.summary.additions, 1)
  assert.equal(report.summary.changedRows, 0, 'formatting is preserved, but not counted as fact change')
  assert.equal(report.summary.historicalDanglingCorrections, 1)
  assert.equal(report.summary.newDanglingCorrections, 0)
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-ORIGINAL|换端时/)
  assert.throws(() => reconcileLegacyMemory(f.baseline, [{ ...mac, digest: vps.digest }], ['mac']), { code: 'CAPTURE_DIGEST_MISMATCH' })
  assert.throws(() => reconcileLegacyMemory(f.baseline, [{ ...mac, device: 'vps' }], ['vps']), { code: 'BAD_CAPTURE_SOURCE' })
})

test('shadow CLI uses only the explicitly selected working checkout, including original uncommitted text', async t => {
  const f = await fixture(t, [row('one')])
  const live = [row('one'), row('live-only', { detail: '私人工作文件的原话' })]
  await f.write(LEGACY_HOT_PATH, jsonl(live, '\r\n'))
  const invoke = (...args) => execFileSync(process.execPath, [shadowCli, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WORLD_EYE_FTS: '0' },
  })
  const pinned = JSON.parse(invoke('--repo', f.root, '--commit', f.head))
  assert.equal(pinned.hot, 1)
  const rawReport = invoke('--checkout', f.root, '--device', 'mac', '--shadow')
  const shadow = JSON.parse(rawReport)
  assert.equal(shadow.hot, 2)
  assert.equal(shadow.sourceKind, 'working-tree')
  assert.equal(shadow.device, 'mac')
  assert.equal(shadow.observedHead, f.head)
  assert.equal(shadow.productionFenced, false)
  assert.equal(shadow.byteParity && shadow.rowParity && shadow.privateProjection && shadow.replayHeadUnchanged, true)
  assert.equal(shadow.backupRestored, true)
  assert.doesNotMatch(rawReport, /私人工作文件的原话|live-only|PRIVATE-ORIGINAL/)
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.head)
  assert.equal((await captureLegacyCheckout(f.root, 'mac')).source.files[0].text, jsonl(live, '\r\n'))
  assert.throws(() => invoke('--checkout', f.root, '--device', 'mac', '--repo', f.root, '--commit', f.head), { status: 1 })
})

test('reconciliation retains evidence and refuses to choose between archived state, changed visibility, missing baseline and concurrent edits', async t => {
  const a = row('a', { factKey: 'synthetic-fact' }), b = row('b'), c = row('c'), deleted = row('omitted')
  const f = await fixture(t, [a, b, c, deleted])
  const left = row('a-v2-left', { factKey: a.factKey, supersedes: 'a' })
  const right = row('a-v2-right', { factKey: a.factKey, supersedes: 'a' })
  const unresolved = row('orphan-correction', { supersedes: 'missing-predecessor' })
  const mac = await f.capture('mac', [a, b, { ...c, visibility: 'public' }, left, unresolved])
  await f.write('memory/archive/records-2026-08.jsonl', jsonl([b]))
  const windows = await f.capture('windows', [a, c, right])
  const report = reconcileLegacyMemory(f.baseline, [mac, windows], ['mac', 'windows', 'vps'])
  assert.deepEqual(report.detail.missingSources, ['vps'])
  assert.deepEqual(report.detail.baselineOnly, ['omitted'])
  assert.equal(report.detail.changedRows[0].id, 'c')
  assert.equal(report.detail.conflictingLocations[0].id, 'b')
  assert.deepEqual(report.detail.factForks, [{ key: a.factKey, tips: ['a-v2-left', 'a-v2-right'] }])
  assert.deepEqual(report.detail.newDanglingCorrections, [{ id: unresolved.id, target: unresolved.supersedes }])
  assert.equal(report.summary.evidenceComplete, false)
  assert.doesNotMatch(JSON.stringify(report.summary), /example-fact|synthetic-fact|omitted|orphan-correction/)
  assert.throws(() => reconcileLegacyMemory(f.baseline, [windows, windows], ['mac', 'windows']), { code: 'BAD_CAPTURE_SOURCE' })
})

test('refuses symlinked sources and malformed capture without changing the checkout', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, [row('one')])
  const source = join(f.root, LEGACY_HOT_PATH)
  await f.write('other-file', '{broken json}\n')
  await rm(source)
  await symlink(join(f.root, 'other-file'), source)
  await assert.rejects(captureLegacyCheckout(f.root, 'mac'), { code: 'BAD_CAPTURE_PATH' })
  await rm(source)
  await f.write(LEGACY_HOT_PATH, '{broken json}\n')
  await assert.rejects(captureLegacyCheckout(f.root, 'mac'), { code: 'BAD_LEGACY_ROW' })
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.head)
})
