import assert from 'node:assert/strict'
import test from 'node:test'
import { holdWakeChildren } from '../../lib/host/wake-children.mjs'

test('one lease monitor follows the actual child and denies recovery after losing authority', () => {
  const calls = []
  let lose
  let allowed = true
  const run = holdWakeChildren({ args: { owner: 'fixture' } }, reason => calls.push(reason), {
    watch: (_, cb) => { lose = cb; return () => calls.push('stopped-monitor') },
    refresh: () => ({ ok: allowed, reachable: true, reason: 'revoked' }),
    stop: child => calls.push(child.pid),
  })
  run.own({ pid: 5 })
  run.own(null)
  assert.equal(run.confirm(), true)
  run.own({ pid: 7 })
  allowed = false
  lose('revoked')
  assert.deepEqual(calls, [7, 'revoked'])
  assert.equal(run.confirm(), false)
  run.close()
  assert.deepEqual(calls, [7, 'revoked', 'stopped-monitor'])
})
