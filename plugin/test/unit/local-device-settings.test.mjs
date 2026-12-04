import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createConfig } from '../../kernel/config.mjs'
import { openLocalSettings } from '../../lib/collab-settings-local.mjs'

test('device settings read back through the running config reader and never become shared defaults', t => {
  const root = mkdtempSync(join(tmpdir(), 'we-local-settings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'config.json'), local = join(root, 'device.local.json')
  const original = { watch: { frames: 12, seconds: 200, whisperModel: 'small' }, credential: 'test-only-not-projected' }
  const localOriginal = JSON.stringify({ name: 'Fixture', standby: true })
  const json = (path, fallback) => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback } }
  writeFileSync(base, JSON.stringify(original))
  writeFileSync(local, localOriginal)
  const one = openLocalSettings(root), two = openLocalSettings(root)
  t.after(() => { one.close(); two.close() })
  const config = createConfig(root, { readJson: json, writeJsonAtomic: (p, data) => writeFileSync(p, JSON.stringify(data)) })
  const initial = one.read()
  assert.deepEqual(initial.values, { 'watch.frames': 12, 'watch.seconds': 200 })
  assert.doesNotMatch(JSON.stringify(initial), /credential|test-only|whisperModel/)
  const applied = two.apply({ rev: initial.rev, patch: { 'watch.frames': 24, 'watch.seconds': 230 } })
  assert.equal(applied.outcome, 'applied')
  assert.notEqual(applied.view.rev, initial.rev)
  assert.equal(config.cfg().watch.frames, 24)
  assert.equal(config.cfg().watch.seconds, 230)
  assert.equal(config.cfg().wake.enabled, false)
  assert.deepEqual(json(base), original)
  assert.equal(readFileSync(join(root, 'state', 'device-settings.previous.json'), 'utf8'), localOriginal)
  assert.deepEqual(one.apply({ rev: initial.rev, patch: { 'watch.frames': 33 } }), { outcome: 'conflict', view: applied.view })
  const other = openLocalSettings(root)
  try { assert.deepEqual(other.read(), applied.view) } finally { other.close() }

  // Saving a shared edit derives from the shared values, not the effective
  // device overlay. An independent edit also invalidates the pending revision.
  config.saveCfg({ ...config.sharedCfg(), fixtureChange: true })
  assert.equal(json(base).watch.frames, 12)
  assert.equal(config.cfg().watch.frames, 24)
  assert.equal(one.apply({ rev: applied.view.rev, patch: { 'watch.frames': null } }).outcome, 'conflict')
  const restored = one.apply({ rev: one.read().rev, patch: { 'watch.frames': null } })
  assert.equal(restored.outcome, 'applied')
  assert.equal(config.cfg().watch.frames, 12)
  assert.equal(config.cfg().watch.seconds, 230)
  assert.equal(json(local).name, 'Fixture')
  assert.throws(() => two.apply({ rev: restored.view.rev, patch: { 'watch.seconds': 601 } }), /BAD_SETTINGS_REQUEST/)
  assert.throws(() => two.apply({ rev: restored.view.rev, patch: { 'wake.enabled': true } }), /BAD_SETTINGS_REQUEST/)
})
