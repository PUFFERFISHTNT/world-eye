import assert from 'node:assert/strict'
import test from 'node:test'
import { selectWakeProcesses, wakeProcessState } from '../../lib/alarm.mjs'

test('an overdue wake does not claim the paired DSH, Tide or other headless processes', () => {
  const ps = [
    '90 1 node start-world-eye.mjs',
    '91 90 node dsh-web-lan.mjs attached --profile world-eye',
    '92 91 DSH --profile world-eye --host 127.0.0.1',
    '93 1 node run-tide-attendant.mjs',
    '94 93 DSH --profile headless 【潮信 App · 主人留言】',
    String.raw`95 93 DSH --profile headless User literally typed world-eye:wake-task:v1`,
    '96 1 DSH --profile world-eye world-eye:door-task',
    '97 1 node workbench/workers/worker-run.mjs',
    '98 97 DSH --profile headless world-eye:wake-task:v1',
    '99 1 DSH --profile headless world-eye:wake-task:v10',
    String.raw`100 1 DSH --profile world-eye # Wake\012\012<!-- world-eye:wake-task:v1 -->\012`,
    String.raw`101 1 DSH --profile world-eye World Eye\012world-eye:wake-task:v1\012`,
  ].join('\n')
  assert.deepEqual(selectWakeProcesses(ps), [100, 101])
})

test('only a registered current wake can be marked overdue using its own time window', () => {
  const started = Date.parse('2026-01-02T03:04:05.000Z')
  const running = { pid: 100, status: 'running', ts: new Date(started).toISOString() }
  const readAge = since => { assert.equal(since, started); return 30 }
  assert.equal(wakeProcessState([100], [{ ...running, status: 'done' }], () => assert.fail()).zombie, false)
  assert.equal(wakeProcessState([100, 123], [running], () => assert.fail()).zombie, false)
  assert.equal(wakeProcessState([100], [running], () => null).zombie, false)
  assert.equal(wakeProcessState([100], [running], readAge).zombie, true)
})
