/**
 * test/unit/dsh-web.test.mjs —— 局域网 dsh web 的那张纸（2026-11-28，R3）
 *
 * 手机要能选这台机器当主机，靠的就是这张纸：dsh web 的地址与启动令牌。
 * 钉住四件事：
 *   ① 只认 dsh 自己印的那行地址（日志里别的东西不能当地址）；
 *   ② 进程没了就是没开——不能拿一张旧纸继续骗 App；
 *   ③ 太旧的纸（进程号被系统复用）也不认；
 *   ④ 纸上只该有「有令牌」这一种状态：缺字段、坏 JSON 一律当没开。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

import {
  DSH_WEB_TTL_MS,
  acquireDshWebSupervisor,
  clearDshWeb,
  dshWebStatePath,
  parseLaunchLine,
  readDshWeb,
  readDshWebSupervisor,
  writeDshWeb,
} from '../../lib/dsh-web.mjs'
import { keepDshWebLoginAlive } from '../../lib/dsh-web-keepalive.mjs'

const NOW = Date.UTC(2026, 10, 28, 3, 0)

function dir(t) {
  const d = mkdtempSync(join(tmpdir(), 'we-dsh-web-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

const alive = () => true
const dead = () => false

test('DSH login keepalive retries transient failures, avoids overlap and stops cleanly', { timeout: 5000 }, async (t) => {
  let calls = 0
  let active = 0
  let maxActive = 0
  const retried = Promise.withResolvers()
  const probe = async () => {
    calls++
    active++
    maxActive = Math.max(maxActive, active)
    try {
      await new Promise(resolve => setTimeout(resolve, 25))
      if (calls === 1) throw new Error('transient local failure')
      return true
    } finally {
      active--
      if (calls >= 2) retried.resolve()
    }
  }
  const stop = keepDshWebLoginAlive(probe, { baseUrl: 'http://127.0.0.1:47825', token: 'synthetic' }, null, { intervalMs: 5 })
  t.after(stop)
  const deadline = setTimeout(() => retried.reject(new Error('Keepalive did not retry')), 3000)
  try { await retried.promise } finally { clearTimeout(deadline) }
  stop()
  const stoppedAt = calls
  await new Promise(resolve => setTimeout(resolve, 40))

  assert.ok(stoppedAt >= 2)
  assert.equal(calls, stoppedAt)
  assert.equal(active, 0)
  assert.equal(maxActive, 1)
  stop()
})

test('managed DSH starts in a separate workspace, keeps its authentication alive and removes state on stop', { timeout: 25000 }, async (t) => {
  const root = dir(t)
  const eyeHome = join(root, 'eye')
  const dshHome = join(root, 'dsh')
  const requests = join(root, 'requests.txt')
  const cwd = join(root, 'cwd.txt')
  mkdirSync(eyeHome)
  mkdirSync(dshHome)
  const reservation = createServer()
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve))
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))

  const supervisorScript = fileURLToPath(new URL('../../scripts/dsh-web-lan.mjs', import.meta.url))
  const mockDsh = fileURLToPath(new URL('../fixtures/dsh-web-mock.mjs', import.meta.url))
  const child = spawn(process.execPath, [supervisorScript, 'attached',
    '--host', '127.0.0.1', '--port', String(port), '--profile', 'test',
    '--dsh-home', dshHome, '--node-entry', mockDsh], {
    env: { ...process.env, WORLD_EYE_HOME: eyeHome, WE_TEST_DSH_REQUESTS: requests, WE_TEST_DSH_CWD: cwd },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    if (child.exitCode === null && child.signalCode === null) await Promise.race([exited, delay(7000)])
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })

  const state = join(eyeHome, 'state', 'dsh-web.json')
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const count = existsSync(requests) ? readFileSync(requests, 'utf8').trim().split('\n').filter(Boolean).length : 0
    if (count >= 2 || child.exitCode !== null || child.signalCode !== null) break
    await delay(100)
  }
  const lines = existsSync(requests) ? readFileSync(requests, 'utf8').trim().split('\n').filter(Boolean) : []
  const count = lines.length
  assert.ok(count >= 2, `expected startup and recurring probes; saw ${count}; supervisor output: ${output}`)
  assert.equal(lines[0], 'probe')
  assert.ok(lines.slice(1).every(line => line === 'probe:cookie'),
    `expected recurring probes to renew the issued login cookie; saw ${lines.join(', ')}`)
  assert.equal(readFileSync(cwd, 'utf8'), realpathSync(join(dshHome, 'workspace')))
  assert.ok(readDshWeb({ path: state }))
  assert.equal(output.includes('keepalive-fixture-token'), false)

  child.kill('SIGTERM')
  const result = await exited
  assert.equal(result.code, 0)
  assert.equal(result.signal, null)
  assert.equal(readDshWeb({ path: state }), null)
})

test('parseLaunchLine 只认带 token 的那段地址', () => {
  const line = '[1128/025155] dsh web: http://192.168.50.144:47825/?token=example-test-launch-token'
  const got = parseLaunchLine(line)
  assert.equal(got.baseUrl, 'http://192.168.50.144:47825')
  assert.equal(got.token, 'example-test-launch-token')
  assert.equal(got.port, 47825)
  assert.equal(got.host, '192.168.50.144')

  assert.equal(parseLaunchLine('dsh web: listening on 192.168.50.144 over plain HTTP'), null)
  assert.equal(parseLaunchLine(''), null)
})

test('写进去读得出来，文件是 0600，默认路径跟着 WORLD_EYE_HOME 走', (t) => {
  const home = dir(t)
  const prev = process.env.WORLD_EYE_HOME
  process.env.WORLD_EYE_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.WORLD_EYE_HOME
    else process.env.WORLD_EYE_HOME = prev
  })

  const p = dshWebStatePath()
  assert.equal(p, join(home, 'state', 'dsh-web.json'))

  writeDshWeb({ baseUrl: 'http://192.168.50.144:47825', token: 'tok', pid: 4242, at: NOW, profile: 'web' })
  assert.equal(statSync(p).mode & 0o777, 0o600)

  const got = readDshWeb({ now: NOW, alive })
  assert.equal(got.baseUrl, 'http://192.168.50.144:47825')
  assert.equal(got.token, 'tok')
  assert.equal(got.pid, 4242)
  assert.equal(got.profile, 'web')
})

test('进程不在了就是没开：一张旧纸不能继续骗 App', (t) => {
  const d = dir(t)
  const p = join(d, 'dsh-web.json')
  writeDshWeb({ baseUrl: 'http://10.0.0.2:47825', token: 'tok', pid: 999999, at: NOW }, { path: p })

  assert.equal(readDshWeb({ path: p, now: NOW, alive: dead }), null)
  assert.ok(readDshWeb({ path: p, now: NOW, alive }))
})

test('太旧的纸也不认（进程号会被系统复用）', (t) => {
  const d = dir(t)
  const p = join(d, 'dsh-web.json')
  writeDshWeb({ baseUrl: 'http://10.0.0.2:47825', token: 'tok', pid: 1, at: NOW }, { path: p })

  assert.ok(readDshWeb({ path: p, now: NOW + DSH_WEB_TTL_MS - 1000, alive }))
  assert.equal(readDshWeb({ path: p, now: NOW + DSH_WEB_TTL_MS + 1000, alive }), null)
})

test('坏 JSON、缺字段、没有令牌：一律当没开', (t) => {
  const d = dir(t)
  const p = join(d, 'dsh-web.json')

  writeFileSync(p, '{not json')
  assert.equal(readDshWeb({ path: p, now: NOW, alive }), null)

  writeFileSync(p, JSON.stringify({ baseUrl: 'http://10.0.0.2:47825', pid: 1, at: NOW }))
  assert.equal(readDshWeb({ path: p, now: NOW, alive }), null)

  writeFileSync(p, JSON.stringify({ baseUrl: 'http://10.0.0.2:47825', token: '', pid: 1, at: NOW }))
  assert.equal(readDshWeb({ path: p, now: NOW, alive }), null)

  writeFileSync(p, JSON.stringify({ baseUrl: 'not a url', token: 'tok', pid: 1, at: NOW }))
  assert.equal(readDshWeb({ path: p, now: NOW, alive }), null)

  assert.equal(readDshWeb({ path: join(d, 'nope.json'), now: NOW, alive }), null)
})

test('clearDshWeb 之后读不到，重复清也不炸', (t) => {
  const d = dir(t)
  const p = join(d, 'dsh-web.json')
  writeDshWeb({ baseUrl: 'http://10.0.0.2:47825', token: 'tok', pid: 1, at: NOW }, { path: p })
  assert.ok(readDshWeb({ path: p, now: NOW, alive }))

  clearDshWeb({ path: p })
  assert.equal(readDshWeb({ path: p, now: NOW, alive }), null)
  clearDshWeb({ path: p })
})

test('supervisor recovers a crashed registration, preserving any live worker', { timeout: 10000 }, async (t) => {
  const home = dir(t)
  const state = join(home, 'dsh-web.json')
  const lock = join(home, 'dsh-web-supervisor.json')
  const library = new URL('../../lib/dsh-web.mjs', import.meta.url).href
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireDshWebSupervisor } from ${JSON.stringify(library)}
    acquireDshWebSupervisor({ state: process.argv[1], id: process.argv[2] })
    process.send('ready')
    setInterval(() => {}, 10000)
  `, state, randomUUID()], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
  })
  const [ready] = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(5000) }),
    exited,
  ])
  assert.equal(ready, 'ready')
  const previous = readDshWebSupervisor(state)
  assert.equal(previous.pid, child.pid)
  const start = (id = randomUUID()) => acquireDshWebSupervisor({ state, id })
  const busy = { code: 'DSH_WEB_HOST_BUSY' }
  assert.throws(() => start(), busy)

  // A matching legacy record can have expired while the actual worker lives.
  const worker = { baseUrl: 'http://127.0.0.1:47825', token: 'synthetic', at: NOW }
  writeDshWeb({ ...worker, pid: process.pid }, { path: state })
  child.kill('SIGKILL')
  await exited
  assert.throws(() => start(), busy)
  assert.deepEqual(readDshWebSupervisor(state), previous)
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).pid, process.pid)

  writeDshWeb({ ...worker, pid: child.pid }, { path: state })
  const id = randomUUID()
  const release = start(id)
  try {
    assert.deepEqual(readDshWebSupervisor(state), { id, pid: process.pid })
    assert.equal(existsSync(state), false)
    assert.throws(() => start(), busy)
  } finally { release() }
  assert.equal(existsSync(lock), false)
})

test('supervisor preserves a malformed or unowned legacy registration', (t) => {
  const home = dir(t)
  const state = join(home, 'dsh-web.json')
  const lock = join(home, 'dsh-web-supervisor.json')
  const start = () => acquireDshWebSupervisor({ state, id: randomUUID() })
  writeFileSync(lock, 'not a registration')
  assert.throws(start, { code: 'DSH_WEB_HOST_BUSY' })
  assert.equal(readFileSync(lock, 'utf8'), 'not a registration')
  writeFileSync(lock, JSON.stringify({ id: randomUUID(), pid: process.pid }))
  assert.throws(start, { code: 'DSH_WEB_HOST_BUSY' })
  assert.equal(readDshWebSupervisor(state).pid, process.pid)
})
