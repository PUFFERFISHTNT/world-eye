import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  modelPatchArgs, modelSummary, noteModelFailure, readModelCursor, readModelProbe,
  resetCursorOnSuccess, selectionForRun, setModelPointer, writeModelCursor,
} from '../../lib/model-config.mjs'

const cfg = { model: Object.fromEntries(['door', 'wake', 'qq'].flatMap((kind) => [
  [kind, 'main/model'], [`${kind}Fallbacks`, ['backup/model', 'last/model']],
])) }

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'eye-model-pointer-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, 'config.json'), JSON.stringify(cfg))
  t.mock.method(Date, 'now', () => 1_800_000_000_000)
  return home
}

test('first failure probes on the next new session, not while generating an explicit retry patch', (t) => {
  const home = fixture(t)
  for (const kind of ['door', 'wake', 'qq']) {
    noteModelFailure(home, kind, 'quota')
    writeModelCursor(home, kind, 1)
    resetCursorOnSuccess(home, kind, 1)
    assert.equal(modelSummary(home, cfg, kind).pointerIndex, 1)
    const [, retry] = modelPatchArgs(home, kind, cfg, { index: 1 })
    assert.match(readFileSync(retry, 'utf8'), /provider: 'backup'/)
    assert.equal(readModelCursor(home, kind), 1)
    const [, fresh] = modelPatchArgs(home, kind, cfg)
    assert.match(readFileSync(fresh, 'utf8'), /provider: 'main'/)
    resetCursorOnSuccess(home, kind, 0)
    assert.equal(readModelProbe(home, kind).step, 0)
  }
})

test('repeat quota failures cool down for at most five minutes; selecting primary bypasses cooldown', (t) => {
  const home = fixture(t)
  const kind = 'door'
  for (const minutes of [0, 1, 5, 5]) {
    noteModelFailure(home, kind, 'quota')
    assert.equal(readModelProbe(home, kind).at - Date.now(), minutes * 60_000)
  }
  writeModelCursor(home, kind, 2)
  assert.equal(selectionForRun(home, kind, cfg).index, 2)
  assert.equal(setModelPointer(home, kind, 0).index, 0)
  assert.equal(readModelProbe(home, kind).at, 0)
  assert.equal(selectionForRun(home, kind, cfg).index, 0)
})

test('a legacy cooldown is reprioritized once and a manual backup remains the first choice', (t) => {
  const home = fixture(t)
  const dir = join(home, 'state')
  mkdirSync(dir)
  writeFileSync(join(dir, 'model-cursor.json'), JSON.stringify({ door: 2, doorProbeAt: Date.now() + 86_400_000, doorProbeStep: 6 }))
  assert.equal(selectionForRun(home, 'door', cfg).index, 0)
  assert.equal(setModelPointer(home, 'door', 2).index, 2)
  assert.equal(selectionForRun(home, 'door', cfg).index, 2)
  assert.equal(readModelProbe(home, 'door').step, 0)
  assert.equal(readModelProbe(home, 'door').at - Date.now(), 60_000)
})
