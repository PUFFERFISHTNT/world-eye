import { createHash, X509Certificate } from 'node:crypto'
import { Agent, request } from 'node:http'
import { connect as tcpConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import WebSocket, { createWebSocketStream } from 'ws'
import { hubError } from '../kernel/hub/types.mjs'
import { pairingCookie, pairedLanEndpoint, privateLanIPv4 } from './paired-lan-store.mjs'
import { relayAuthority, relayOrigin } from './paired-relay.mjs'
import { findPairedLanAddresses } from './paired-lan-discovery.mjs'

const token = /^[a-f0-9]{64}$/
export const pairedId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)
const maxPayload = 128 * 1024
const unavailable = () => hubError('MEMORY_AUTHORITY_UNAVAILABLE', 'The paired World Eye host is unavailable')

export function checkPairedHost(value) {
  if (!value || typeof value !== 'object' || !matches(pairedId, value.hostId) || !matches(pairedId, value.peerId) ||
      !pairedLanEndpoint(value.base, value.keyPin) || !matches(token, value.credential)) return null
  const { base, keyPin, hostId, peerId, credential, relay } = value
  if (relay !== undefined && (!relayOrigin(relay?.origin) || !matches(token, relay?.key))) return null
  return { base, keyPin, hostId, peerId, credential, ...(relay ? { relay: { origin: relay.origin, key: relay.key } } : {}) }
}

function secure(raw, keyPin, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { raw.destroy(); reject(unavailable()); return }
    // The listener uses a self-signed certificate. Validate its enrolled
    // public key and dates before passing the socket to the HTTP client.
    const tls = tlsConnect({ socket: raw, minVersion: 'TLSv1.2', rejectUnauthorized: false })
    const abort = () => tls.destroy(unavailable())
    signal.addEventListener('abort', abort, { once: true })
    tls.once('close', () => { signal.removeEventListener('abort', abort); reject(unavailable()) })
    tls.on('error', () => reject(unavailable()))
    tls.once('secureConnect', () => {
      try {
        const cert = new X509Certificate(tls.getPeerCertificate().raw)
        const digest = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
        const now = Date.now()
        if (digest !== keyPin || !(Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo))) {
          tls.destroy(unavailable())
        } else {
          signal.removeEventListener('abort', abort)
          resolve(tls)
        }
      } catch { tls.destroy(unavailable()) }
    })
  })
}

function relaySocket(paired, signal, relayOptions) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(unavailable()); return }
    const addr = new URL(`/we/v1/paired-relay/${paired.hostId}/peer`, paired.relay.origin)
    addr.protocol = 'wss:'
    const ws = new WebSocket(addr, { ...relayOptions, headers: { authorization: `Bearer ${paired.relay.key}` },
      followRedirects: false, perMessageDeflate: false, handshakeTimeout: 4000, maxPayload })
    const abort = () => ws.terminate()
    signal.addEventListener('abort', abort, { once: true })
    ws.once('close', () => { signal.removeEventListener('abort', abort); reject(unavailable()) })
    ws.on('error', () => reject(unavailable()))
    ws.once('message', (data, binary) => {
      if (binary || String(data) !== 'ready') { ws.terminate(); return }
      signal.removeEventListener('abort', abort)
      resolve(createWebSocketStream(ws, { highWaterMark: 64 * 1024 }))
    })
  })
}

const discovered = new Map()
async function connection(paired, { signal, dial, relayOptions, discover }) {
  const base = new URL(paired.base)
  const port = Number(base.port || 443)
  const cacheKey = `${paired.hostId}:${paired.keyPin}:${port}`
  const state = discovered.get(cacheKey) ?? {}
  const tryLan = async (host, limit) => ({
    socket: await secure(dial({ host, port }), paired.keyPin, AbortSignal.any([signal, AbortSignal.timeout(limit)])),
    authority: new URL(`https://${host}:${port}`).host,
  })
  // Address hints are never authenticated until TLS has checked the key.
  // Retry direct on every request even after a successful relay connection.
  for (const ip of new Set([state.address, base.hostname].filter(Boolean))) {
    if (signal.aborted) throw unavailable()
    try { return await tryLan(ip, state.address && ip !== state.address ? 350 : 650) }
    catch { if (state.address === ip) delete state.address }
  }
  if (!signal.aborted && (!state.searched || Date.now() - state.searched > 5000)) {
    state.searched = Date.now()
    if (discovered.size >= 32 && !discovered.has(cacheKey)) discovered.delete(discovered.keys().next().value)
    discovered.set(cacheKey, state)
    const addresses = await discover(paired.hostId, port, signal).catch(() => [])
    const candidates = addresses.filter(ip => ip !== base.hostname && privateLanIPv4(ip)).slice(0, 4)
    if (candidates.length && !signal.aborted) {
      const pick = new AbortController()
      // A bad multicast reply cannot delay the other candidate handshakes.
      const stop = AbortSignal.any([signal, pick.signal, AbortSignal.timeout(320)])
      try {
        const result = await Promise.any(candidates.map(async host => {
          const socket = await secure(dial({ host, port }), paired.keyPin, stop)
          return { socket, authority: new URL(`https://${host}:${port}`).host, host }
        }).map(pending => pending.then(value => {
          if (pick.signal.aborted) { value.socket.destroy(); throw unavailable() }
          pick.abort()
          return value
        })))
        state.address = result.host
        return result
      } catch { /* Wi-Fi route unavailable; try the configured relay */ }
    }
  }
  if (!paired.relay || signal.aborted) throw unavailable()
  const carrier = await relaySocket(paired, signal, relayOptions)
  return { socket: await secure(carrier, paired.keyPin, signal), authority: relayAuthority(paired.hostId) }
}

/** Fixed dispatch over pinned end-to-end TLS. Only a failed handshake can
 * choose the relay. Once HTTP starts, a missing write reply belongs to the
 * authority outbox and must never be silently sent a second time here. */
export function pairedHostFetcher(paired, { dial = tcpConnect, relayOptions, discover = findPairedLanAddresses } = {}) {
  return async (endpoint, options) => {
    const signal = options.signal ?? AbortSignal.timeout(8000)
    const { socket, authority } = await connection(paired, { signal, dial, relayOptions, discover })
    const agent = new Agent({ keepAlive: false })
    agent.createConnection = () => socket
    const body = options.body
    return new Promise((resolve, reject) => {
      const req = request({ host: authority, path: endpoint.pathname + endpoint.search, agent, signal,
        method: options.method ?? 'GET', headers: { host: authority, connection: 'close',
          cookie: `${pairingCookie}=${paired.credential}`,
          'x-we-paired-host': paired.hostId,
          'x-we-paired-peer': paired.peerId,
          ...(options.headers['x-we-generation'] ? { 'x-we-generation': options.headers['x-we-generation'] } : {}),
          ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
        } }, res => {
        let size = 0
        const chunks = []
        res.on('error', () => reject(unavailable()))
        res.on('data', data => {
          size += data.length
          if (size > 1024 * 1024) req.destroy(unavailable())
          else chunks.push(data)
        })
        res.on('end', () => {
          const status = res.statusCode
          resolve({ status, ok: status >= 200 && status < 300, json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        })
      })
      req.once('error', () => reject(unavailable()))
      req.once('close', () => agent.destroy())
      req.end(body)
    })
  }
}
