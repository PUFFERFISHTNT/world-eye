import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createDesktopSession, desktopInput, remoteRoot } from '../../lib/remote-session.mjs'

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
const setup = () => {
  let time = 0
  let state = { view: true, control: true, geometry: 'initial' }
  let capture = async () => jpeg
  const events = []
  const applied = []
  const session = createDesktopSession({
    adapter: {
      state: async () => state,
      capture: () => capture(),
      input: async (action) => { applied.push(action); return true },
    },
    now: () => time,
    audit: (action) => events.push(action),
  })
  const call = async (path, secret, options = {}) => {
    const headers = { 'x-we-desktop': secret, ...options.headers }
    if (options.body) headers['content-type'] = 'application/json'
    const req = Object.assign(Readable.from(options.body ? [Buffer.from(JSON.stringify(options.body))] : []), {
      url: remoteRoot + path, method: options.method ?? (path === '/frame' ? 'GET' : 'POST'),
      headers, socket: { encrypted: options.encrypted ?? true, remoteAddress: options.address ?? '192.168.10.42' },
    })
    const result = {}
    await session.handle(req, {
      writeHead(code, headers) { result.code = code; result.headers = headers },
      end(body) { result.body = Buffer.isBuffer(body) ? body : JSON.parse(body) },
    })
    return result
  }
  const connect = async (scope) => (await call('/redeem', session.issue(scope))).body.ticket
  return {
    call, connect, session, events, applied,
    advance: (ms) => { time += ms },
    state: (patch) => { state = { ...state, ...patch } },
    capture: (f) => { capture = f },
  }
}

test('private TLS, header only, one-time invitation, bound to the controller address', async () => {
  const h = setup()
  const code = h.session.issue('view')
  assert.equal((await h.call('/redeem', code, { encrypted: false })).code, 403)
  assert.equal((await h.call('/redeem', code, { address: '198.51.100.10' })).code, 403)
  assert.equal((await h.call('/redeem?ticket=x', code)).code, 400)
  assert.equal((await h.call('/redeem', code, { headers: { origin: 'https://foreign.invalid' } })).code, 400)
  const grant = await h.call('/redeem', code)
  assert.equal(grant.body.scope, 'view')
  assert.equal((await h.call('/redeem', code)).code, 401)
  assert.equal((await h.call('/frame', grant.body.ticket, { address: '192.168.10.40' })).code, 401)
  const frame = await h.call('/frame', grant.body.ticket)
  assert.equal(frame.headers['cache-control'], 'no-store')
  assert.deepEqual(frame.body, jpeg)
  assert.equal((await h.call('/input', grant.body.ticket, { body: { action: 'key', key: 'enter' } })).code, 403)
  assert.deepEqual(h.applied, [])
})

test('only scoped input against a recent frame; audit excludes text, tickets, and coordinates', async () => {
  const h = setup()
  const ticket = await h.connect('control')
  const body = { action: 'type', text: '张三🔭' }
  assert.equal((await h.call('/input', ticket, { body })).code, 409)
  await h.call('/frame', ticket)
  h.advance(120)
  assert.equal((await h.call('/input', ticket, { body })).code, 200)
  assert.equal((await h.call('/input', ticket, { body })).code, 429)
  h.advance(120)
  assert.equal((await h.call('/input', ticket, { body: { action: 'exec', cmd: 'ignored' } })).code, 400)
  assert.equal((await h.call('/exec', ticket, { body })).code, 404)
  assert.deepEqual(h.applied, [body])
  assert.deepEqual(h.events, ['offered_control', 'redeemed', 'type'])
  h.state({ geometry: 'display-changed' })
  h.advance(120)
  assert.equal((await h.call('/input', ticket, { body })).code, 409)
  assert.equal((await h.call('/stop', ticket)).code, 200)
  assert.equal((await h.call('/frame', ticket)).code, 401)
})

test('local stop discards in-flight frames; lock or desktop change revokes before publishing', async () => {
  const h = setup()
  const ticket = await h.connect('control')
  h.capture(async () => { h.session.revoke(); return jpeg })
  assert.equal((await h.call('/frame', ticket)).code, 401)
  assert.equal((await h.call('/input', ticket)).code, 401)
  const next = await h.connect('view')
  h.capture(async () => { h.state({ view: false, control: false }); return jpeg })
  assert.equal((await h.call('/frame', next)).code, 423)
  assert.equal((await h.call('/frame', next)).code, 401)
  assert.ok(h.events.includes('local_stop'))
})

test('invitation and session expire; repeated invalid redemption is throttled', async () => {
  const h = setup()
  h.session.issue('view')
  for (let i = 0; i < 12; i++) assert.equal((await h.call('/redeem', 'wrong')).code, 401)
  assert.equal((await h.call('/redeem', 'wrong')).code, 429)
  const old = h.session.issue('view')
  h.advance(90000)
  assert.equal((await h.call('/redeem', old)).code, 401)
  const ticket = await h.connect('view')
  h.advance(300000)
  assert.equal((await h.call('/frame', ticket)).code, 401)
  assert.ok(h.events.includes('expired'))
})

test('a controller disappearing without a stop request loses access after its last frame', async () => {
  const h = setup()
  const ticket = await h.connect('control')
  await h.call('/frame', ticket)
  h.advance(8000)
  assert.equal((await h.call('/frame', ticket)).code, 200)
  h.advance(9000)
  h.session.expire()
  assert.equal((await h.call('/frame', ticket)).code, 401)
  assert.equal(h.events.at(-1), 'viewer_inactive')
})

test('pointer ranges, exact fields and limited text and keys', () => {
  assert.equal(desktopInput({ action: 'move', x: -0.1, y: 0 }), null)
  assert.equal(desktopInput({ action: 'drag', x: 0, y: 0, x2: 0, y2: 1.1 }), null)
  assert.equal(desktopInput({ action: 'click', x: 0, y: 1, unknown: true }), null)
  assert.equal(desktopInput({ action: 'key', key: 'Esc', mods: ['ctrl'] }), null)
  assert.equal(desktopInput({ action: 'scroll', x: 0, y: 1, dx: 0, dy: 9 }), null)
  assert.equal(desktopInput({ action: 'type', text: 'a\nb' }), null)
  assert.equal(desktopInput({ action: 'type', text: 'a'.repeat(257) }), null)
  assert.deepEqual(desktopInput({ action: 'click', x: 0, y: 1 }), { action: 'click', x: 0, y: 1 })
})
