import assert from 'node:assert/strict'
import { test } from 'node:test'
import { acquireForWake, release, watchWakeLease } from '../../lib/lease.mjs'

const cfg = { enabled: true, target: 'lease@example.invalid', keyPath: '/example/key', ttlSec: 60, timeoutMs: 3000 }
const result = (body, status = 0) => ({ status, stdout: JSON.stringify(body) })

test('manual, scheduled and fallback wake paths all need a valid grant', () => {
  for (const reason of ['manual', 'self', 'speak', 'window']) {
    for (const run of [
      () => ({ stdout: '', status: 255 }),
      () => ({ stdout: 'not-json', status: 0 }),
      () => result({ ok: true }, 1),
      () => result({ ok: false, holder: 'other', reason: 'held-by-other' }, 1),
    ]) {
      const wake = acquireForWake(reason, { cfg, run })
      assert.equal(wake.ok, false)
      assert.equal(wake.blocked, true)
    }
  }
  const off = acquireForWake('manual', { cfg: { ...cfg, enabled: false }, run: () => assert.fail('disabled authority must not connect') })
  assert.equal(off.reason, 'lease-not-configured')
})

test('same host schedulers use different holders and losing renewal stops the old child', (t) => {
  const calls = []
  const run = (_file, args) => {
    assert.ok(args.includes('StrictHostKeyChecking=yes'))
    calls.push(args.at(-1))
    return calls.at(-1).startsWith('renew') ? result({ ok: false, reason: 'held-by-other' }) : result({ ok: true })
  }
  const a = acquireForWake('self', { cfg, run })
  const b = acquireForWake('manual', { cfg, run })
  assert.ok(a.ok && b.ok)
  assert.notEqual(a.owner, b.owner)
  let stopped = null
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stop = watchWakeLease(a, (error) => { stopped = error })
  t.mock.timers.tick(15000)
  assert.equal(stopped, 'held-by-other')
  stop()
  release(a.args)
  assert.deepEqual(calls, [`acquire ${a.owner} 60`, `acquire ${b.owner} 60`, `renew ${a.owner} 60`, `release ${a.owner}`])
})
