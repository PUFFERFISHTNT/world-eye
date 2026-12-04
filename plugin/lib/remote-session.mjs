import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'

export const remoteRoot = '/world-eye/desktop/v1'
const grantMs = 90_000
const sessionMs = 5 * 60_000
const frameSilenceMs = 9_000
const MAX_JPEG = 3 * 1024 * 1024
const keys = /^(?:[a-z0-9]|enter|tab|escape|space|backspace|up|down|left|right|home|end)$/
const token = () => randomBytes(32).toString('base64url')
const digest = (value) => createHash('sha256').update(value).digest('hex')

export function privateDesktopAddress(value) {
  const ip = String(value ?? '').replace(/^::ffff:/i, '')
  if (ip === '::1') return true
  if (isIP(ip) !== 4) return false
  const [a, b] = ip.split('.').map(Number)
  return a === 127 || a === 10 || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)
}

export function desktopInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const point = (x, y) => [x, y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
  const exact = (...allowed) => Object.keys(value).every((k) => k === 'action' || allowed.includes(k))
  const { action, x, y, x2, y2, dx, dy, key, text } = value
  if (['click', 'move'].includes(action) && exact('x', 'y') && point(x, y)) return { action, x, y }
  if (action === 'drag' && exact('x', 'y', 'x2', 'y2') && point(x, y) && point(x2, y2)) {
    return { action, x, y, x2, y2 }
  }
  if (action === 'scroll' && exact('x', 'y', 'dx', 'dy') && point(x, y) &&
      [dx, dy].every((n) => Number.isInteger(n) && Math.abs(n) <= 8)) return { action, x, y, dx, dy }
  if (action === 'key' && exact('key') && typeof key === 'string' && keys.test(key)) return { action, key }
  if (action === 'type' && exact('text') && typeof text === 'string' &&
      text.length > 0 && text.length <= 256 && !/[\x00-\x1f\x7f]/.test(text)) return { action, text }
  return null
}

async function readInput(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return null
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 4096) return null
    chunks.push(chunk)
  }
  try { return desktopInput(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { return null }
}

function reply(res, status, value) {
  const image = Buffer.isBuffer(value)
  res.writeHead(status, {
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-type': image ? 'image/jpeg' : 'application/json; charset=utf-8',
  })
  res.end(image ? value : JSON.stringify(value))
}

// The listener holds no mesh/admin credential. One locally issued invitation, one controller,
// no activity after a detected lock. Every adapter call is serialized, with no queued inputs.
export function createDesktopSession({ adapter, now = () => performance.now(), audit = () => {} }) {
  let invite
  let session
  let operating = false
  let attempts = { since: -Infinity, count: 0 }
  const event = (action) => { try { audit(action) } catch {} }
  const revoke = (reason = 'local_stop') => {
    if (invite || session) event(reason)
    invite = session = undefined
  }
  const expire = () => {
    if (session && session.until <= now()) revoke('expired')
    else if (session && session.frameDue <= now()) revoke('viewer_inactive')
    if (invite && invite.until <= now()) invite = undefined
  }

  const handle = async (req, res) => {
    const fail = (status, code) => reply(res, status, { ok: false, code })
    if (!req.socket.encrypted || !privateDesktopAddress(req.socket.remoteAddress)) return fail(403, 'private_tls_only')
    const url = new URL(req.url, 'https://desktop.invalid')
    if (url.search || req.headers.origin) return fail(400, 'bad_request')
    const path = url.pathname
    const address = req.socket.remoteAddress
    const secret = req.headers['x-we-desktop']
    expire()
    if (path === remoteRoot + '/redeem' && req.method === 'POST') {
      if (now() - attempts.since >= 60_000) attempts = { since: now(), count: 0 }
      if (attempts.count >= 12) return fail(429, 'rate_limited')
      if (!invite || typeof secret !== 'string' || !/^[\w-]{43}$/.test(secret) || digest(secret) !== invite.hash) {
        attempts.count++
        return fail(401, 'invalid_invitation')
      }
      const pass = token()
      session = {
        hash: digest(pass), until: now() + sessionMs, address, scope: invite.scope,
        frameDue: now() + frameSilenceMs, frameAt: -Infinity, inputAt: -Infinity, frame: null,
      }
      invite = undefined
      event('redeemed')
      return reply(res, 200, { ok: true, ticket: pass, scope: session.scope, expiresIn: sessionMs / 1000 })
    }
    if (!session || typeof secret !== 'string' || !/^[\w-]{43}$/.test(secret) ||
        digest(secret) !== session.hash || address !== session.address) return fail(401, 'session_ended')
    const current = session
    if (path === remoteRoot + '/stop' && req.method === 'POST') {
      revoke('client_stop')
      return reply(res, 200, { ok: true })
    }
    const frame = path === remoteRoot + '/frame' && req.method === 'GET'
    const input = path === remoteRoot + '/input' && req.method === 'POST'
    if (!frame && !input) return fail(404, 'not_found')
    if (input && current.scope !== 'control') return fail(403, 'view_only')
    if (operating) return fail(429, 'busy')
    const field = frame ? 'frameAt' : 'inputAt'
    if (now() - current[field] < (frame ? 350 : 120)) return fail(429, 'rate_limited')
    current[field] = now()
    operating = true
    try {
      const action = input ? await readInput(req) : null
      expire()
      if (current !== session) return fail(401, 'session_ended')
      if (input && !action) return fail(400, 'invalid_input')
      const state = await adapter.state()
      expire()
      if (current !== session) return fail(401, 'session_ended')
      if (!state?.view || (input && !state.control)) {
        revoke('desktop_unavailable')
        return fail(423, 'desktop_unavailable')
      }
      if (frame) {
        const bytes = await adapter.capture(state)
        const after = await adapter.state()
        expire()
        if (current !== session) return fail(401, 'session_ended')
        if (!after?.view || after.geometry !== state.geometry) {
          revoke('desktop_changed')
          return fail(423, 'desktop_changed')
        }
        if (!Buffer.isBuffer(bytes) || bytes.length < 4 || bytes.length > MAX_JPEG ||
            bytes[0] !== 0xff || bytes[1] !== 0xd8) return fail(503, 'frame_unavailable')
        current.frame = { geometry: state.geometry, at: now() }
        // Mobile OS suspension and Wi-Fi loss can interrupt the stop request.
        // Only successful image polling renews the short viewer deadline.
        current.frameDue = current.frameAt + frameSilenceMs
        return reply(res, 200, bytes)
      }
      if (!current.frame || current.frame.geometry !== state.geometry || now() - current.frame.at > 5000) {
        return fail(409, 'fresh_frame_required')
      }
      // Native helpers check the active local desktop again immediately before injecting.
      const applied = await adapter.input(action, state)
      expire()
      if (current !== session) return fail(401, 'session_ended')
      if (!applied) return fail(503, 'input_failed')
      event(action.action)
      return reply(res, 200, { ok: true })
    } catch {
      if (!res.headersSent && !res.destroyed) return fail(503, 'desktop_unavailable')
    } finally {
      operating = false
    }
  }

  return {
    handle, revoke, expire,
    issue(scope) {
      if (!['view', 'control'].includes(scope)) throw new TypeError('Invalid scope')
      revoke('replaced')
      const code = token()
      invite = { hash: digest(code), until: now() + grantMs, scope }
      attempts = { since: now(), count: 0 }
      event(scope === 'view' ? 'offered_view' : 'offered_control')
      return code
    },
  }
}
