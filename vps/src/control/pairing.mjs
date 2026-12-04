import { createHash } from 'node:crypto'
import { request } from 'node:http'

export const pairingAction = 'pairing.issue'
export const PAIRING_SOCKET = '/run/world-eye-vps-pairing.sock'
const maxBytes = 48 * 1024
const timeoutMs = 4000
const qrFormat = /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/
const fail = () => Object.assign(new Error('PAIRING_UNAVAILABLE'), { status: 503, code: 'PAIRING_UNAVAILABLE' })

export function pairingImage(row, now = Date.now()) {
  if (typeof row?.qr !== 'string' || row.qr.length > maxBytes || !qrFormat.test(row.qr) ||
      !Number.isSafeInteger(row.expires) || row.expires <= now || row.expires > now + 300_000) throw fail()
  return { qr: row.qr, expires: row.expires }
}

export function ownerPairing(device, issue) {
  const target = createHash('sha256').update('world-eye-session-invite:v1\0' + device).digest('hex')
  return { device, scope: { action: pairingAction, target }, issue }
}

export function connectPairingIssuer(socketPath) {
  return () => new Promise((resolve, reject) => {
    const bad = () => reject(fail())
    const req = request({ socketPath, path: '/invite', method: 'POST', agent: false,
      headers: { 'content-length': 0 }, signal: AbortSignal.timeout(timeoutMs + 1000) }, res => {
      if (res.statusCode !== 200 || res.headers['content-type'] !== 'application/json') {
        res.destroy()
        return bad()
      }
      let length = 0
      const chunks = []
      res.on('data', chunk => {
        length += chunk.length
        if (length > maxBytes + 128) { res.destroy(); bad() }
        else chunks.push(chunk)
      })
      res.on('error', bad)
      res.on('close', () => { if (!res.complete) bad() })
      res.on('end', () => {
        try { resolve(pairingImage(JSON.parse(Buffer.concat(chunks).toString('utf8')))) } catch { bad() }
      })
    })
    req.on('error', bad)
    req.end()
  })
}

export async function issueFromLocalConsole(port, token) {
  const origin = 'http://127.0.0.1:' + port
  const result = await fetch(origin + '/api/local-pairing', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { origin, authorization: 'Bearer ' + token, 'x-world-eye-local-pairing': '1', 'content-type': 'application/json' },
    body: '{"action":"invite-relayed"}',
  })
  if (!result.ok || result.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    await result.body?.cancel()
    throw fail()
  }
  const reader = result.body.getReader()
  let length = 0
  const chunks = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > maxBytes + 128) throw fail()
      chunks.push(value)
    }
    return pairingImage(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}
