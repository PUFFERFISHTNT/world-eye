import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { admitAwayKernel, claimAwayShift, clearAwayShift, readAwayShift, writeAwayShift } from '../../lib/live-session.mjs'
import { recoveryRoutes, upstreamFailure } from '../../lib/resume-routes.mjs'

test('live recovery owns the away slot across handoff, and an old desktop launch cannot register a second card', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'eye-away-claim-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const row = { pid: process.pid, startedAt: 100, wakeId: 'original' }
  assert.equal(claimAwayShift(home, row), true)
  assert.equal(writeAwayShift(home, { ...row, recovering: true }), true)
  assert.equal(admitAwayKernel(home, { ...row, resume: true }), true)
  assert.equal(admitAwayKernel(home, { ...row, startedAt: 200, wakeId: 'duplicate' }), false)
  assert.equal(writeAwayShift(home, { ...row, startedAt: 200, wakeId: 'duplicate' }), false)
  clearAwayShift(home, 200)
  assert.equal(readAwayShift(home)?.wakeId, 'original')
  clearAwayShift(home, 100)
  assert.equal(admitAwayKernel(home, { ...row, startedAt: 200, wakeId: 'next' }), true)
})

test('desktop and alarm contenders cannot both claim even when recovering a stale slot', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'eye-away-race-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  assert.equal(claimAwayShift(home, { pid: 0, startedAt: 1, wakeId: 'stale' }), true)
  const code = `import { claimAwayShift } from ${JSON.stringify(new URL('../../lib/live-session.mjs', import.meta.url).href)};
    const [home, id] = process.argv.slice(1);
    process.stdin.once('data', () => {
      process.stdout.write(String(claimAwayShift(home, { pid: process.pid, startedAt: Date.now(), wakeId: id })));
      setTimeout(() => {}, 250);
    });`
  const runs = ['desktop', 'alarm'].map((id) => spawn(process.execPath, ['--input-type=module', '-e', code, home, id], { stdio: ['pipe', 'pipe', 'inherit'] }))
  const results = runs.map((p) => new Promise((resolve, reject) => {
    let out = ''
    p.stdout.on('data', (part) => { out += part })
    p.on('error', reject)
    p.on('close', (exit) => exit === 0 ? resolve(out) : reject(new Error(`exit ${exit}`)))
  }))
  runs.forEach((p) => p.stdin.end('go'))
  assert.deepEqual((await Promise.all(results)).sort(), ['false', 'true'])
})

test('DSML, 503 and exhausted credits prefer the recovered transient route over returning to DSML', () => {
  const model = 'model'
  const routes = recoveryRoutes(['broken', 'backup', 'official'].map((provider) => ({ provider, model })))
  routes.failed(0, { kind: 'lost-call' }, 1000)
  assert.deepEqual(routes.next(0, 1000), { index: 1 })
  routes.failed(1, { failure: upstreamFailure({ code: 'SERVER', message: 'HTTP 503' }) }, 3000)
  assert.deepEqual(routes.next(1, 3000), { index: 2 })
  routes.failed(2, { failure: upstreamFailure({ status: 402, code: 'QUOTA' }) }, 4000)
  assert.deepEqual(routes.next(2, 4000), { wait: 4000 })
  assert.deepEqual(routes.next(2, 8000), { index: 1 })
  assert.deepEqual(routes.next(1, 100000), { index: 1 })
})

test('a cooling primary is a last resort when the current backup fails', () => {
  const routes = recoveryRoutes(['primary', 'first', 'second'].map((provider) => ({ provider, model: 'model' })), { primaryProbeAt: 60_000 })
  routes.failed(2, { failure: 'server' }, 1000)
  assert.deepEqual(routes.next(2, 1000), { index: 1 })
  routes.failed(1, { failure: 'quota' }, 2000)
  assert.deepEqual(routes.next(1, 2000), { index: 0 })
})
