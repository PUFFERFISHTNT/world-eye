import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openTaskStore } from '../src/dispatch/collab-tasks.mjs'

const moduleFile = process.env.WORLD_EYE_TEST_PRESENCE && resolve(process.env.WORLD_EYE_TEST_PRESENCE)
const requirePackage = process.env.WORLD_EYE_REQUIRE_PRESENCE_TEST === '1'
const packageEntry = 'dsh-world-eye/presence-authority'
let installed = false
try {
  createRequire(import.meta.url).resolve(packageEntry)
  installed = true
} catch (error) { if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error }

test('VPS presence: one live Xi, same offshore history after expiry and restart; stop records a request for one shift', {
  skip: !moduleFile && !installed && !requirePackage && 'Install the candidate World Eye package or set WORLD_EYE_TEST_PRESENCE',
  timeout: 40_000,
}, async t => {
  if (requirePackage) assert.ok(!moduleFile, 'The distribution test must use the installed package')
  const { createPresenceClient } = await import(moduleFile ? pathToFileURL(moduleFile).href : packageEntry)
  const root = await mkdtemp(join(tmpdir(), 'world-eye-presence-http-'))
  const id = () => randomBytes(16).toString('hex')
  const workspace = id(), runId = id(), checkpoint = id(), messageId = id(), replyId = id()
  const persona = 'xi-test-profile', memoryGeneration = 'mac-test-history'
  const key = randomBytes(32).toString('base64url')
  const policy = join(root, 'presence.json'), grantsFile = join(root, 'grants.json'), keyFile = join(root, 'owner.key')
  const dbFile = join(root, 'state', 'dispatch.sqlite')
  let child, finished, origin
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill()
    if (finished) await finished
    await rm(root, { recursive: true, force: true })
  })
  const save = (file, value) => writeFile(file, JSON.stringify(value), { mode: 0o600 })
  const db = openTaskStore(dbFile)
  const devices = ['mac', 'windows', 'linux', 'android'].map(platform => {
    const device = db.enroll({ id: 'xi-' + platform, label: platform })
    db.claim({ ...device, platform: ({ mac: 'darwin', windows: 'win32' })[platform] ?? platform })
    return { ...device, platform, instance: id() }
  })
  const [m, w, l, p] = devices
  const grants = Object.fromEntries(db.observedDevices().map(d => [d.id, {
    deviceGeneration: d.generation,
    view: true,
    ...(d.platform === 'android' ? { owner: true } : { hostPlatform: ({ darwin: 'mac', win32: 'windows' })[d.platform] ?? d.platform }),
  }]))
  db.close()
  await save(policy, { file: join(root, 'xi.sqlite'), workspace, persona, memoryGeneration, grantsFile, moduleFile })
  await save(grantsFile, grants)
  await writeFile(keyFile, key, { mode: 0o600 })

  const request = (route, options) => fetch(origin + '/world-eye/v1/presence/' + route, options)
  const headers = d => ({ ...(d ? { 'x-we-device': d.id, authorization: 'Bearer ' + d.token } : {}),
    'x-we-workspace': workspace })
  await start(false)
  assert.equal((await request('status', { headers: headers(m) })).status, 404)
  await stopServer()
  await start()
  const client = d => createPresenceClient({ baseUrl: origin, workspace, device: d.id, credential: d.token, loopback: true })
  let [mac, win, linux, phone] = devices.map(client)
  const at = async (d, c) => ({ instance: d.instance, persona, memoryGeneration, cursor: (await c('status')).cursor })
  const proof = (d, epoch, target = runId) => ({ instance: d.instance, epoch, runId: target })
  for (const [status, options] of [
    [401, { headers: headers() }],
    [401, { headers: { ...headers(m), authorization: 'Bearer ' + key } }],
    [409, { headers: { ...headers(m), 'x-we-workspace': id() } }],
    [403, { headers: { ...headers(m), origin: 'https://example.invalid' } }],
    [405, { headers: headers(m), method: 'DELETE' }],
  ]) assert.equal((await request('status', options)).status, status)
  assert.equal((await request('history?after=1&after=0', { headers: headers(m) })).status, 400)
  await assert.rejects(linux('message', { id: messageId, text: 'Fixture', runId }), { code: 'PRESENCE_FORBIDDEN' })
  await assert.rejects(phone('ready', await at(p, phone)), { code: 'PRESENCE_FORBIDDEN' })

  const macReady = await at(m, mac), winReady = await at(w, win)
  await Promise.all([mac('ready', macReady), win('ready', winReady)])
  const [first, competitor] = await Promise.allSettled([mac('acquire', macReady), win('acquire', winReady)])
  assert.equal(first.status, 'fulfilled')
  assert.equal(first.value.lease.epoch, 1)
  assert.equal(competitor.status, 'rejected')
  assert.match(competitor.reason.code, /^PRESENCE_(ALREADY_HELD|PREFERRED_HOST_READY)$/)
  const old = proof(m, 1)
  await mac('open', { ...old, kind: 'away' })
  await mac('checkpoint', { ...old, previous: null, reference: checkpoint })
  const note = { id: messageId, runId, text: 'Continue the same fixture shift 🐋' }
  const original = await phone('message', note)
  assert.equal((await phone('message', note)).entry.seq, original.entry.seq)
  const claimed = await mac('claim', { ...old, messageId })
  const until = first.value.lease.expiresAt

  await stopServer()
  await start()
  ;[mac, win, linux, phone] = devices.map(client)
  const saved = await phone('history')
  assert.equal(saved.run.id, runId)
  assert.equal(saved.run.checkpoint, checkpoint)
  assert.deepEqual(saved.entries.map(x => x.type), ['shift-opened', 'shift-checkpointed', 'owner-message', 'owner-message-claimed'])
  await assert.rejects(win('ready', { ...await at(w, win), cursor: 0 }), { code: 'PRESENCE_NOT_CAUGHT_UP' })
  await assert.rejects(win('ready', { ...await at(w, win), memoryGeneration: 'separate-memory' }), { code: 'PRESENCE_IDENTITY_MISMATCH' })
  await delay(Math.max(0, until - Date.now()) + 30)
  const takeoverReady = await at(w, win)
  await Promise.all([win('ready', takeoverReady), linux('ready', await at(l, linux))])
  const takeover = await win('acquire', takeoverReady)
  assert.equal(takeover.lease.epoch, 2)
  assert.equal(takeover.run.id, runId)
  const current = proof(w, 2)
  await assert.rejects(mac('renew', { instance: m.instance, epoch: 1 }), { code: 'PRESENCE_STALE_LEASE' })
  await assert.rejects(mac('claim', { ...old, messageId }), { code: 'PRESENCE_STALE_LEASE' })
  await assert.rejects(mac('reply', { ...old, id: replyId, messageId, text: 'Old host' }), { code: 'PRESENCE_STALE_LEASE' })
  assert.equal((await win('claim', { ...current, messageId })).claimSeq, claimed.claimSeq)
  const reply = { ...current, id: replyId, messageId, text: 'Same Xi, a new host' }
  const delivered = await win('reply', reply)
  assert.equal((await win('reply', reply)).entry.seq, delivered.entry.seq)

  await assert.rejects(linux('stop', { runId }), { code: 'PRESENCE_FORBIDDEN' })
  await assert.rejects(phone('stop', { runId: id() }), { code: 'PRESENCE_WRONG_SHIFT' })
  const stopped = await phone('stop', { runId })
  assert.ok(stopped.run.stopRequestedAt)
  assert.equal(stopped.run.endedAt, null)
  assert.deepEqual(await phone('stop', { runId }), stopped)
  await assert.rejects(phone('message', { ...note, id: id() }), { code: 'PRESENCE_SHIFT_STOPPING' })
  await assert.rejects(win('reply', { ...reply, id: id() }), { code: 'PRESENCE_SHIFT_STOPPING' })
  assert.equal((await phone('message', note)).entry.seq, original.entry.seq)
  await assert.rejects(mac('end', old), { code: 'PRESENCE_STALE_LEASE' })
  assert.ok((await win('end', current)).run.endedAt)
  const following = id()
  await win('open', { ...proof(w, 2, following), kind: 'present' })
  assert.equal((await phone('stop', { runId })).run.id, runId)
  assert.equal((await phone('status')).run.stopRequestedAt, null)
  assert.equal((await phone('status')).run.id, following)

  const patch = grantsFile + '.new'
  await save(patch, { ...grants, [p.id]: { ...grants[p.id], owner: false } })
  await rename(patch, grantsFile)
  await assert.rejects(phone('stop', { runId: following }), { code: 'PRESENCE_FORBIDDEN' })
  const since = await phone('history', { after: saved.next })
  assert.deepEqual(since.entries.map(e => e.type), ['persona-message', 'shift-stop-requested', 'shift-ended', 'shift-opened'])
  assert.equal(since.entries[0].replyTo, messageId)
  const authority = openTaskStore(dbFile)
  try { authority.revoke(p.id) } finally { authority.close() }
  await assert.rejects(phone('history'), { code: 'DEVICE_AUTH_REQUIRED' })
  await stopServer()

  async function stopServer() {
    child.kill()
    assert.deepEqual(await finished, [0, null])
  }
  async function start(on = true) {
    const env = { ...process.env }
    for (const key of ['WORLD_EYE_TOKEN', 'WORLD_EYE_MEMORY_AUTHORITY_CONFIG', 'WORLD_EYE_PRESENCE_AUTHORITY_CONFIG',
      'WORLD_EYE_OWNER_TASK_GROUP', 'WORLD_EYE_PAIRED_RELAY_CONFIG']) delete env[key]
    if (on) env.WORLD_EYE_PRESENCE_AUTHORITY_CONFIG = policy
    child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url)),
      '--host', '127.0.0.1', '--port', '0', '--data', root, '--token-file', keyFile],
    { env, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stderr.resume()
    finished = once(child, 'exit')
    origin = await new Promise((resolve, reject) => {
      let output = ''
      const timeout = setTimeout(() => reject(new Error('Presence server did not start')), 5000)
      child.once('exit', code => { clearTimeout(timeout); reject(new Error('Presence server exited: ' + code)) })
      child.stdout.setEncoding('utf8').on('data', text => {
        output += text
        const address = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
        if (address) { clearTimeout(timeout); resolve(address) }
      })
    })
  }
})
