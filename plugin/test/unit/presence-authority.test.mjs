import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPresenceAuthority } from '../../kernel/hub/presence-service.mjs'

const id = n => n.repeat(32)
const workspace = id('1'), runId = id('2'), checkpoint = id('3'), messageId = id('4')
const persona = 'xi-commit-fixture', memoryGeneration = 'mac-baseline-fixture'
const makeDevice = (platform, extra = {}) => {
  const value = { id: platform, platform, view: true, generation: 'enrolled-v1', ...extra }
  return Object.freeze(value)
}
test('Mac preference, catch up and restart: a new holder resumes the same offshore shift, stale holders cannot commit', t => {
  const dir = mkdtempSync(join(tmpdir(), 'we-presence-seat-'))
  let time = 100_000
  const open = () => openPresenceAuthority({ file: join(dir, 'presence.sqlite'), workspace, persona, memoryGeneration,
    clock: () => time, leaseMs: 2000, readyMs: 3000, startupGraceMs: 1000 })
  let db = open()
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const a = makeDevice('mac'), b = makeDevice('windows'), c = makeDevice('linux'), d = makeDevice('android', { owner: true })
  const mac = id('a'), win = id('b'), winOther = id('c'), vps = id('d'), phone = id('e')
  const call = (who, action, body) => db.execute(who, action, body)
  const at = (who, instance, extra = {}) => ({ instance, persona, memoryGeneration, cursor: call(who, 'status').cursor, ...extra })
  assert.throws(() => call(c, 'acquire', at(c, vps)), { code: 'PRESENCE_NOT_READY' })
  call(b, 'ready', at(b, win))
  assert.throws(() => call(b, 'acquire', at(b, win)), { code: 'PRESENCE_PREFERRED_HOST_READY' })
  call(a, 'ready', at(a, mac))
  const first = call(a, 'acquire', at(a, mac))
  assert.equal(first.lease.epoch, 1)
  assert.equal(call(a, 'acquire', at(a, mac)).lease.expiresAt, first.lease.expiresAt)
  assert.throws(() => call(a, 'acquire', at(a, winOther)), { code: 'PRESENCE_ALREADY_HELD' })
  const old = { instance: mac, epoch: first.lease.epoch, runId }
  assert.equal(call(a, 'open', { ...old, kind: 'away' }).run.id, runId)
  assert.equal(call(a, 'checkpoint', { ...old, previous: null, reference: checkpoint }).run.checkpoint, checkpoint)
  assert.throws(() => call(a, 'checkpoint', { ...old, previous: null, reference: id('f') }), { code: 'PRESENCE_CHECKPOINT_MOVED' })
  assert.throws(() => call(c, 'message', { id: messageId, runId, text: 'not the owner' }), { code: 'PRESENCE_FORBIDDEN' })
  const note = { id: messageId, runId, text: '老板的原句 🐋' }
  const accepted = call(d, 'message', note)
  assert.deepEqual(call(d, 'message', note), { ...accepted, replay: true })
  assert.throws(() => call(a, 'reply', { ...old, id: id('5'), messageId, text: 'too early' }), { code: 'PRESENCE_MESSAGE_NOT_CLAIMED' })
  const claimed = call(a, 'claim', { ...old, messageId })
  assert.equal(claimed.replay, false)
  assert.deepEqual(call(a, 'claim', { ...old, messageId }), { ...claimed, replay: true })

  time += 2001
  assert.throws(() => call(a, 'renew', { instance: mac, epoch: first.lease.epoch }), { code: 'PRESENCE_STALE_LEASE' })
  time -= 25 // Once observed expired, a wall clock correction cannot restore the Mac grant.
  assert.equal(call(a, 'status').lease, null)
  time += 1100
  assert.throws(() => call(b, 'ready', at(b, win, { cursor: 0 })), { code: 'PRESENCE_NOT_CAUGHT_UP' })
  assert.throws(() => call(b, 'ready', at(b, win, { memoryGeneration: 'other' })), { code: 'PRESENCE_IDENTITY_MISMATCH' })
  const recovered = call(b, 'history')
  assert.equal(recovered.run.checkpoint, checkpoint)
  assert.deepEqual(recovered.entries.map(row => row.type), ['shift-opened', 'shift-checkpointed', 'owner-message', 'owner-message-claimed'])
  call(c, 'ready', at(c, vps))
  call(d, 'ready', at(d, phone))
  call(b, 'ready', at(b, win))
  assert.throws(() => call(c, 'acquire', at(c, vps)), { code: 'PRESENCE_PREFERRED_HOST_READY' })
  assert.throws(() => call(b, 'acquire', at(b, winOther)), { code: 'PRESENCE_NOT_READY' })
  const takeover = call(b, 'acquire', at(b, win))
  assert.equal(takeover.lease.epoch, 2)
  assert.equal(takeover.run.id, runId)
  assert.equal(takeover.run.checkpoint, checkpoint)
  db.close()
  db = open()
  const proof = { runId, instance: win, epoch: takeover.lease.epoch }
  assert.throws(() => call(a, 'reply', { ...old, id: id('5'), messageId, text: 'stale reply' }), { code: 'PRESENCE_STALE_LEASE' })
  assert.throws(() => call(a, 'checkpoint', { ...old, previous: checkpoint, reference: id('6') }), { code: 'PRESENCE_STALE_LEASE' })
  assert.throws(() => call({ ...b, generation: 're-enrolled' }, 'end', proof), { code: 'PRESENCE_STALE_LEASE' })
  assert.throws(() => call(b, 'open', { ...proof, runId: id('9'), kind: 'present' }), { code: 'PRESENCE_SHIFT_EXISTS' })
  assert.equal(call(b, 'claim', { ...proof, messageId }).claimSeq, claimed.claimSeq)
  const reply = { ...proof, id: id('5'), messageId, text: 'same Xi after handoff' }
  const delivered = call(b, 'reply', reply)
  assert.deepEqual(call(b, 'reply', reply), { ...delivered, replay: true })
  const ended = call(b, 'end', proof)
  assert.deepEqual(call(b, 'end', proof), ended)
  assert.throws(() => call(d, 'message', { ...note, id: id('8') }), { code: 'PRESENCE_WRONG_SHIFT' })
  assert.equal(call(d, 'message', note).entry.seq, accepted.entry.seq)
  assert.equal(call(d, 'history').entries.filter(row => row.type === 'persona-message').length, 1)
  assert.doesNotMatch(JSON.stringify(call(d, 'status')), new RegExp(win))
})
