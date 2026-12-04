import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { startSteer } from '../../lib/host/steer.mjs'

test('only the QQ socket can request a silent handoff and only a waiting session accepts it', {
  skip: process.platform === 'win32', timeout: 8000,
}, async t => {
  const dir = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'we-qq-'))
  const qq = join(dir, 'qq-steer.sock'), tide = join(dir, 'tide.sock')
  const standby = {}
  const cleanups = []
  const ctx = { effect(register) { cleanups.push(register()) }, inject() { assert.fail('A handoff cannot steer ordinary messages') } }
  startSteer(ctx, { say: () => {}, sockets: [qq], standby })
  startSteer(ctx, { say: () => {}, sockets: [tide], standby, tideOnly: true })
  t.after(async () => {
    for (const stop of cleanups) stop()
    await rm(dir, { recursive: true, force: true })
  })

  async function request(path, body) {
    const client = createConnection(path)
    client.setEncoding('utf8')
    let payload = ''
    client.on('data', chunk => { payload += chunk })
    const ended = once(client, 'end')
    ended.catch(() => {})
    try {
      await once(client, 'connect')
      client.write(JSON.stringify(body) + '\n')
      await ended
      return JSON.parse(payload)
    } finally { client.destroy() }
  }
  for (const path of [qq, tide]) {
    for (let attempt = 0; ; attempt++) {
      try { assert.equal((await request(path, {})).error, 'empty'); break }
      catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code) || attempt >= 20) throw error; await sleep(20) }
    }
  }
  assert.deepEqual(await request(qq, { text: '', rotate: true }), { ok: false, error: 'not-waiting' })
  let handoff
  standby.waiter = { resolve(result) { handoff = result } }
  assert.deepEqual(await request(tide, { text: '', rotate: true }), { ok: false, error: 'invalid-standby-control' })
  assert.deepEqual(await request(qq, { text: '', standdown: true, rotate: true }), { ok: false, error: 'invalid-standby-control' })
  assert.deepEqual(await request(qq, { text: '', rotate: 'yes' }), { ok: false, error: 'invalid-standby-control' })
  assert.equal(handoff, undefined)
  assert.deepEqual(await request(qq, { text: '', rotate: true }), { ok: true, mode: 'standby' })
  assert.deepEqual(handoff, { ok: true, reason: 'rotate' })
  assert.equal(standby.waiter, null)
  assert.deepEqual(await request(qq, { text: '', rotate: true }), { ok: false, error: 'not-waiting' })
})
