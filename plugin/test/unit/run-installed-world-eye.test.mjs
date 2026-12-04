import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'

import { adoptableWorldEyeHost, keepSupervisorChannelOpen, observeExistingPairedHost } from '../../lib/paired-lan-manager.mjs'
import { writeDshWeb } from '../../lib/dsh-web.mjs'
import { DEFAULT_WORKERS } from '../../lib/workbench.mjs'
import { queueChat } from '../../lib/workbench-chat.mjs'
import { resolveWorldEyeHome } from '../../scripts/run-installed-world-eye.mjs'

test('managed install has no external memory root by default', () => {
  const home = join(tmpdir(), 'world-eye-install')
  assert.equal(resolveWorldEyeHome(home, { version: 1 }), null)
})

test('managed install can point at an existing shared memory root', () => {
  const parent = mkdtempSync(join(tmpdir(), 'world-eye-memory-root-'))
  const shared = join(parent, 'shared')
  mkdirSync(shared)
  try {
    assert.equal(resolveWorldEyeHome(join(parent, 'install'), { version: 1, worldEyeHome: shared }), realpathSync(shared))
    assert.equal(resolveWorldEyeHome(join(parent, 'install'), { version: 1, attachWorldEyeHome: shared }), realpathSync(shared))
    assert.throws(() => resolveWorldEyeHome(realpathSync(parent), { attachWorldEyeHome: shared }), /数据目录之外/)
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

test('managed install rejects relative or missing shared memory roots', () => {
  const parent = mkdtempSync(join(tmpdir(), 'world-eye-memory-root-'))
  try {
    assert.throws(() => resolveWorldEyeHome(parent, { version: 1, worldEyeHome: 'relative/path' }), /绝对路径/)
    assert.throws(() => resolveWorldEyeHome(parent, { version: 1, worldEyeHome: join(parent, 'missing') }))
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

test('a shared-memory install adopts only a live World Eye host on its configured DSH port', () => {
  const endpoint = 'http://127.0.0.1:47825'
  const host = { baseUrl: endpoint, token: 'launch-token', pid: process.pid, at: Date.now(), profile: 'world-eye' }
  assert.equal(adoptableWorldEyeHost(host, endpoint), host)
  assert.equal(adoptableWorldEyeHost({ ...host, baseUrl: 'http://127.0.0.1:9999' }, endpoint), null)
  assert.equal(adoptableWorldEyeHost({ ...host, profile: 'desktop' }, endpoint), null)
  assert.equal(adoptableWorldEyeHost({ ...host, pid: 0 }, endpoint), null)
  assert.equal(adoptableWorldEyeHost({ ...host, at: 0 }, endpoint), null)
  assert.equal(adoptableWorldEyeHost(null, endpoint), null)
})

test('external pairing verifies the existing loopback login and invalidates a replaced or untrusted record', async t => {
  const sourceRoot = mkdtempSync(join(tmpdir(), 'world-eye-existing-host-'))
  const records = join(sourceRoot, 'state', 'dsh-web.json')
  const calls = []
  const primary = createServer((req, res) => {
    const token = new URL(req.url, 'http://127.0.0.1').searchParams.get('token')
    calls.push(token)
    if (token !== 'live-one' && token !== 'live-two') { res.writeHead(401).end(); return }
    res.writeHead(302, { 'set-cookie': 'dsh-auth-test=fixture; HttpOnly', location: '/' }).end()
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => primary.close(resolve))
    rmSync(sourceRoot, { recursive: true, force: true })
  })
  await once(primary, 'listening')
  const dshPort = primary.address().port
  const external = observeExistingPairedHost({ sourceRoot, dshPort })
  const stamp = Date.now()
  const record = (token, at = stamp) => writeDshWeb({
    baseUrl: `http://127.0.0.1:${dshPort}`, pid: process.pid, at, profile: 'world-eye', token,
  }, { path: records })
  assert.equal(external.available(), false)
  await assert.rejects(external.ensure(), { code: 'PAIRING_EXTERNAL_HOST_OFF' })
  assert.deepEqual(readdirSync(sourceRoot), [])
  record('live-one')
  assert.equal(external.available(), true)
  assert.equal(external.current(), null)
  await external.ensure()
  assert.equal(external.current()?.token, 'live-one')
  record('refused')
  assert.equal(external.current(), null)
  await assert.rejects(external.ensure(), { code: 'PAIRING_EXTERNAL_HOST_OFF' })
  record('live-two', stamp + 1)
  await external.ensure()
  assert.equal(external.current()?.token, 'live-two')
  if (process.platform !== 'win32') {
    chmodSync(records, 0o644)
    assert.equal(external.current(), null)
    await assert.rejects(external.ensure(), { code: 'PAIRING_EXTERNAL_HOST_OFF' })
    chmodSync(records, 0o600)
    const target = join(sourceRoot, 'elsewhere.json')
    writeDshWeb({ baseUrl: `http://127.0.0.1:${dshPort}`, pid: process.pid, at: stamp, profile: 'world-eye', token: 'live-one' }, { path: target })
    unlinkSync(records)
    symlinkSync(target, records)
    assert.equal(external.available(), false)
    await assert.rejects(external.ensure(), { code: 'PAIRING_EXTERNAL_HOST_OFF' })
  }
  assert.deepEqual(calls, ['live-one', 'refused', 'live-two'])
  await external.close()
  assert.equal(external.current(), null)
})

test('the attached supervisor IPC remains open after its ready message', async (t) => {
  const worker = fork(new URL('../fixtures/paired-supervisor-ipc.mjs', import.meta.url), [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const releaseChannel = keepSupervisorChannelOpen(worker)
  t.after(() => {
    releaseChannel()
    if (worker.connected) worker.disconnect()
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL')
  })

  const [message] = await once(worker, 'message')
  assert.deepEqual(message, { ready: true })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(worker.connected, true)

  worker.disconnect()
  const [code, signal] = await once(worker, 'exit')
  assert.equal(code, 0)
  assert.equal(signal, null)
})

test('explicit pairing startup fails without leaving a console running', { timeout: 10_000 }, async t => {
  const install = mkdtempSync(join(tmpdir(), 'world-eye-pairing-unavailable-'))
  const portReservation = createServer().listen(0, '127.0.0.1')
  await once(portReservation, 'listening')
  const port = portReservation.address().port
  await new Promise(resolve => portReservation.close(resolve))
  writeFileSync(join(install, 'world-eye-install.json'), JSON.stringify({ version: 1 }))
  const child = spawn(process.execPath, [
    '--input-type=module', '-e',
    'const {runInstalledWorldEye}=await import(process.argv[1]); await runInstalledWorldEye(process.argv[2],process.argv.slice(3));',
    '--', new URL('../../scripts/run-installed-world-eye.mjs', import.meta.url).href, install,
    '--console-port', String(port), '--enable-pairing', '--pairing-address', '203.0.113.1',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(install, { recursive: true, force: true })
  })
  let logs = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk })
  const [code, signal] = await once(child, 'close', { signal: AbortSignal.timeout(8000) })
  assert.equal(code, 1, logs)
  assert.equal(signal, null)
  assert.match(logs, /PAIRING_NO_PRIVATE_NETWORK/)
  assert.doesNotMatch(logs, /世界之眼控制台/)
})

test('the installed console manages memory only with an explicit private authority path', {
  skip: process.platform === 'win32', timeout: 20_000,
}, async t => {
  const dir = mkdtempSync('/tmp/we-managed-authority-')
  const install = join(dir, 'install')
  const socket = join(dir, 'memory.sock')
  const authority = join(dir, 'authority.json')
  const grantsFile = join(dir, 'grants.json')
  const invalid = join(dir, 'public-authority.json')
  const owner = createServer()
  t.after(async () => {
    if (owner.listening) await new Promise(done => owner.close(done))
    rmSync(dir, { recursive: true, force: true })
  })
  mkdirSync(install)
  writeFileSync(join(install, 'world-eye-install.json'), JSON.stringify({ version: 1 }))
  const config = JSON.stringify({ socket, grantsFile, journalPath: join(dir, 'authority.git'), generation: 'test-mac' })
  writeFileSync(authority, config, { mode: 0o600 })
  writeFileSync(grantsFile, '{}', { mode: 0o600 })
  writeFileSync(invalid, config, { mode: 0o644 })
  chmodSync(invalid, 0o644)
  const reserved = createServer().listen(0, '127.0.0.1')
  await once(reserved, 'listening')
  const port = reserved.address().port
  await new Promise(done => reserved.close(done))
  const origin = `http://127.0.0.1:${port}`
  const pairing = () => fetch(origin + '/api/local-pairing', {
    headers: { 'x-world-eye-local-pairing': '1' }, signal: AbortSignal.timeout(1500),
  })
  async function launch(args, check) {
    const child = spawn(process.execPath, [
      '--input-type=module', '-e',
      'const {runInstalledWorldEye}=await import(process.argv[1]); await runInstalledWorldEye(process.argv[2],process.argv.slice(3));',
      '--', new URL('../../scripts/run-installed-world-eye.mjs', import.meta.url).href, install,
      '--console-port', String(port), ...args,
    ], { env: { ...process.env, WORLD_EYE_MEMORY_GATEWAY_AUTHORITY: authority }, stdio: ['ignore', 'pipe', 'pipe'] })
    let logs = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk })
    const closed = once(child, 'close')
    try {
      const waitForPairing = async () => {
        for (let i = 0; i < 50; i++) {
          const res = await pairing().catch(() => null)
          if (res) {
            assert.equal(res.status, 200, logs)
            const status = await res.json()
            assert.equal(Object.values(status).includes(authority), false)
            return status
          }
          if (child.exitCode !== null) break
          await delay(80)
        }
        assert.fail(logs || 'The installed console did not start')
      }
      await check({ closed, waitForPairing, logs: () => logs })
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await closed
    }
  }
  await launch(['--memory-gateway-authority', invalid], async ({ closed, logs }) => {
    assert.deepEqual(await closed, [1, null])
    assert.match(logs(), /私有 authority.json/)
    await assert.rejects(pairing())
  })
  await launch(['--memory-gateway-authority', authority], async ({ waitForPairing }) => {
    let status = await waitForPairing()
    assert.equal(status.memoryOwner, true)
    assert.equal(status.memoryAccess, undefined)
    await new Promise(done => owner.listen(socket, done))
    chmodSync(socket, 0o600)
    status = await waitForPairing()
    assert.deepEqual(status.memoryAccess, {})
    const forwarded = await fetch(origin + '/api/local-pairing', {
      headers: { 'x-world-eye-local-pairing': '1', 'x-forwarded-host': 'some-device.test' },
    })
    assert.equal(forwarded.status, 403)
    await forwarded.text()
  })
  await launch([], async ({ waitForPairing }) => {
    const status = await waitForPairing()
    assert.equal(status.memoryOwner, undefined)
    assert.equal(status.memoryAccess, undefined)
  })
})

test('a pairing companion uses its own data and port without loading the primary outbox', { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-pairing-console-'))
  const root = join(dir, 'memory')
  const install = join(dir, 'install')
  mkdirSync(root)
  mkdirSync(install)
  writeFileSync(join(install, 'world-eye-install.json'), JSON.stringify({ version: 1, worldEyeHome: root }))
  let child
  const primary = createServer((_req, res) => res.end('primary')).listen(0, '127.0.0.1')
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      await exited
    }
    await new Promise(resolve => primary.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
  await once(primary, 'listening')
  const primaryPort = primary.address().port
  const writePort = port => writeFileSync(join(root, 'config.json'), JSON.stringify({ console: { port } }))
  writePort(primaryPort)
  const reserved = createServer().listen(0, '127.0.0.1')
  await once(reserved, 'listening')
  const companionPort = reserved.address().port
  await new Promise(resolve => reserved.close(resolve))
  const worker = DEFAULT_WORKERS[0].id
  const queued = queueChat({ from: worker, to: 'owner', text: 'test pending chat' }, { root, worker })
  assert.equal(queued.ok, true)

  child = spawn(process.execPath, [
    '--input-type=module', '-e', 'const {runInstalledWorldEye}=await import(process.argv[1]); await runInstalledWorldEye(process.argv[2],process.argv.slice(3));',
    '--', new URL('../../scripts/run-installed-world-eye.mjs', import.meta.url).href, install, '--console-port', String(companionPort),
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let logs = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk })
  const pairing = () => fetch(`http://127.0.0.1:${companionPort}/api/local-pairing`, {
    headers: { 'x-world-eye-local-pairing': '1' }, signal: AbortSignal.timeout(2000),
  })
  let status
  for (let i = 0; i < 50; i++) {
    status = await pairing().catch(() => null)
    if (status || child.exitCode !== null) break
    await delay(100)
  }
  assert.equal(status?.status, 200, logs)
  const initial = await status.json()
  assert.equal(initial.managed, true)
  assert.equal(initial.externalHost, true)
  assert.equal(initial.hostAvailable, false)
  assert.equal(existsSync(join(root, 'state', 'paired-lan.sqlite')), false)
  assert.ok(existsSync(join(install, 'world-eye', 'state', 'paired-lan.sqlite')))
  const chat = () => fetch(`http://127.0.0.1:${companionPort}/api/workbench/chat`, { signal: AbortSignal.timeout(2000) })
  const firstChat = await chat()
  assert.equal(firstChat.status, 200)
  assert.equal((await firstChat.text()).includes('test pending chat'), false)
  assert.ok(existsSync(queued.file), 'loading the companion must not ingest queued chat')

  // A config edit and the first watchdog tick must also leave the companion in place.
  const another = createServer().listen(0, '127.0.0.1')
  await once(another, 'listening')
  const nextPrimaryPort = another.address().port
  await new Promise(resolve => another.close(resolve))
  writePort(nextPrimaryPort)
  await delay(8200)
  assert.ok(existsSync(queued.file), 'the companion must not start a second watchdog')
  const statusAfter = await pairing()
  assert.equal(statusAfter.status, 200)
  await statusAfter.text()
  const primaryResponse = await fetch(`http://127.0.0.1:${primaryPort}/`, { signal: AbortSignal.timeout(2000) })
  assert.equal(await primaryResponse.text(), 'primary')
})
