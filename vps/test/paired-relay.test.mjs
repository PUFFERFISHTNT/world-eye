import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import WebSocket from 'ws'
import { createPairedRelay } from '../src/paired-relay.mjs'

const hash = token => createHash('sha256').update(token).digest('hex')
const key = () => randomBytes(32).toString('hex')

test('only the two provisioned sides can open isolated byte streams to each target', { timeout: 10000 }, async t => {
  const devices = Array.from({ length: 3 }, () => ({ id: randomUUID(), host: key(), peer: key() }))
  const relay = createPairedRelay({ routes: Object.fromEntries(devices.map(device => [device.id, {
    hostDigest: hash(device.host), peerDigest: hash(device.peer),
  }])) })
  await new Promise(done => relay.server.listen(0, '127.0.0.1', done))
  t.after(() => relay.close())
  const base = `ws://127.0.0.1:${relay.server.address().port}`
  function open(device, side, token = device[side]) {
    const ws = new WebSocket(`${base}/we/v1/paired-relay/${device.id}/${side}`, { headers: { authorization: `Bearer ${token}` } })
    ws.on('error', () => {})
    return ws
  }
  const refused = async (socket, expected) => {
    socket.on('unexpected-response', (_req, res) => { res.resume(); assert.equal(res.statusCode, expected) })
    const [, response] = await once(socket, 'unexpected-response')
    assert.equal(response.statusCode, expected)
    socket.terminate()
  }
  await refused(open(devices[0], 'host', devices[0].peer), 401)
  await refused(open(devices[0], 'peer', devices[1].peer), 401)
  await refused(open(devices[0], 'peer'), 503)

  const links = await Promise.all(devices.map(async device => {
    const host = open(device, 'host')
    const readyHost = once(host, 'message')
    await once(host, 'open')
    const peer = open(device, 'peer')
    const readyPeer = once(peer, 'message')
    assert.deepEqual((await readyPeer).map((x, i) => i ? x : String(x)), ['ready', false])
    assert.deepEqual((await readyHost).map((x, i) => i ? x : String(x)), ['ready', false])
    return { host, peer }
  }))
  const exchange = async (from, to, bytes) => {
    const received = once(to, 'message')
    from.send(bytes)
    assert.deepEqual(await received, [bytes, true])
  }
  await Promise.all(links.map(({ host, peer }, i) => exchange(peer, host, Buffer.alloc(40000, i))))
  const firstClosed = once(links[0].host, 'close')
  links[0].peer.close()
  await firstClosed
  await Promise.all(links.slice(1).map(({ host, peer }, i) => exchange(host, peer, Buffer.alloc(1100, i + 2))))
  const invalid = once(links[1].host, 'close')
  links[1].peer.send('not TLS bytes')
  await invalid
})
