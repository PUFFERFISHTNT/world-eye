import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { makeSandbox } from '../baseline/bootstrap.mjs'
import { sendSteer } from '../../lib/steer-socket.mjs'

test('registered QQ tools write a handover and receive a new line on the same waiting session', {
  skip: process.platform === 'win32', timeout: 7000,
}, async t => {
  // The macOS default temp path is longer than a Unix socket path can hold.
  const box = makeSandbox({
    lane: 'qq', tempRoot: '/tmp',
    config: { mesh: { enabled: false }, qq: { sessionMaxHours: 1 } },
  })
  const oldDoor = process.env.WORLD_EYE_DOOR_HOME
  process.env.WORLD_EYE_DOOR_HOME = box.doorDir
  const setTimer = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    const timer = setTimer(callback, ms, ...args)
    if (ms === 60_000) timer.unref()
    return timer
  })
  const state = join(box.worldEye, 'state')
  const socket = join(state, 'qq-steer.sock')
  const cleanups = []
  const captureEffect = box.ctx.effect
  box.ctx.effect = (register, label) => {
    if (label === 'world-eye:steerSockets') cleanups.push(register())
    return captureEffect(register, label)
  }
  const readJson = name => JSON.parse(readFileSync(join(state, name), 'utf8'))
  try {
    const { tools, worldRoot } = await box.capture()
    assert.equal(worldRoot, box.worldEye)
    const handover = tools.find(tool => tool.name === 'eye_qq_handover')
    const standby = tools.find(tool => tool.name === 'eye_standby')
    const result = await handover.execute({ content: 'synthetic handover' })
    assert.equal(result.ok, true)
    assert.equal(result.file, join(state, 'qq-handover.md'))
    assert.match(readFileSync(result.file, 'utf8'), /\nsynthetic handover\n$/)

    writeFileSync(join(state, 'qq.lock'), JSON.stringify({ startedAt: Date.now() - 7_200_000 }))
    assert.equal((await standby.execute({ minutes: 1 })).reason, 'stale')
    // A recent owner message extends the old session's life.
    writeFileSync(join(state, 'qq-last-message.json'), JSON.stringify({ at: Date.now() - 5000 }))
    for (let attempt = 0; attempt < 40 && !box.captured.logs.some(s => s.includes(`在听：${socket}`)); attempt++) await delay(20)
    assert.ok(box.captured.logs.some(s => s.includes(`在听：${socket}`)), 'isolated QQ socket is listening')
    const waiting = standby.execute({ minutes: 1 })
    const nextLine = 'synthetic next line'
    const delivered = await sendSteer(socket, nextLine)
    assert.deepEqual(delivered, { ok: true, mode: 'standby' })
    const resumed = await waiting
    assert.equal(resumed.reason, 'message')
    assert.equal(resumed.text, nextLine)
    assert.equal(readJson('qq-standby.json').ended, true)
    assert.equal(readJson('qq-last-message.json').chars, nextLine.length)
  } finally {
    for (const close of cleanups) close()
    if (oldDoor === undefined) delete process.env.WORLD_EYE_DOOR_HOME
    else process.env.WORLD_EYE_DOOR_HOME = oldDoor
    box.dispose()
  }
})
