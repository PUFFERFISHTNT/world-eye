import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import WebSocket from 'ws'
import { openPairedLan } from './paired-lan-store.mjs'

const token = /^[a-f0-9]{64}$/
export function relayOrigin(value) {
  if (typeof value !== 'string' || value.length > 180) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin === value && /^[a-z0-9.-]+$/.test(url.hostname) ? url : null
  } catch { return null }
}

export function readPairedRelayConfig(file) {
  if (!file) return null
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || stat.size > 4096 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw Error('INVALID_RELAY_CONFIGURATION')
  }
  const { origin, hostKey, peerKey } = JSON.parse(readFileSync(file, 'utf8'))
  if (!relayOrigin(origin) || typeof hostKey !== 'string' || typeof peerKey !== 'string' ||
      !token.test(hostKey) || !token.test(peerKey) || hostKey === peerKey) throw Error('INVALID_RELAY_CONFIGURATION')
  return { origin, hostKey, peerKey }
}

export const pairedRelayConfigPath = root => join(root, 'state', 'paired-relay-host.json')

/** Keep the host keys at the plugin. The server receives only their digests. */
export function preparePairedRelay(root, origin) {
  if (!relayOrigin(origin)) throw Error('INVALID_RELAY_CONFIGURATION')
  const store = openPairedLan(root)
  try {
    const file = pairedRelayConfigPath(root)
    const makeKey = () => randomBytes(32).toString('hex')
    let config = readPairedRelayConfig(file)
    if (!config) {
      try {
        writeFileSync(file, JSON.stringify({ origin, hostKey: makeKey(), peerKey: makeKey() }) + '\n',
          { mode: 0o600, flag: 'wx' })
      } catch (error) { if (error.code !== 'EEXIST') throw error }
      config = readPairedRelayConfig(file)
    }
    if (origin !== config?.origin) throw Error('RELAY_ORIGIN_ALREADY_CONFIGURED')
    const digest = key => createHash('sha256').update(key).digest('hex')
    return { routes: { [store.hostId]: { hostDigest: digest(config.hostKey), peerDigest: digest(config.peerKey) } } }
  } finally { store.close() }
}

export const relayAuthority = hostId => `${hostId}.world-eye.invalid`

/** Outbound only. The upstream address is fixed to the private TLS gateway
 * owned by this process; the VPS cannot instruct the adapter to dial a URL. */
export function startPairedRelay({ config, hostId, port, connectOptions = {} }) {
  const url = new URL(`/we/v1/paired-relay/${hostId}/host`, config.origin)
  url.protocol = 'wss:'
  const standby = new Set()
  const connected = new Set()
  const active = new Set()
  let closed = false
  function fill() {
    if (closed) return
    while (standby.size < 6) {
      const ws = new WebSocket(url, {
        ...connectOptions, followRedirects: false, handshakeTimeout: 5000, maxPayload: 128 * 1024,
        perMessageDeflate: false, headers: { authorization: 'Bearer ' + config.hostKey },
      })
      let socket
      standby.add(ws)
      ws.on('error', () => ws.terminate())
      ws.once('close', () => {
        standby.delete(ws)
        connected.delete(ws)
        active.delete(ws)
        socket?.destroy()
      })
      ws.once('open', () => connected.add(ws))
      ws.on('message', (bytes, binary) => {
        if (!socket) {
          if (binary || String(bytes) !== 'ready' || active.size >= 24) return ws.terminate()
          standby.delete(ws)
          connected.delete(ws)
          active.add(ws)
          socket = connect({ host: '127.0.0.1', port })
          socket.on('error', () => ws.terminate())
          socket.once('close', () => ws.terminate())
          socket.on('data', packet => {
            socket.pause()
            ws.send(packet, { binary: true }, err => err ? ws.terminate() : socket.resume())
          })
          fill()
        } else {
          if (!binary || socket.writableLength > 256 * 1024) return ws.terminate()
          if (!socket.write(bytes)) {
            ws.pause()
            socket.once('drain', () => ws.resume())
          }
        }
      })
    }
  }
  fill()
  const timer = setInterval(fill, 2000)
  timer.unref()
  return {
    online: () => connected.size > 0,
    close() {
      closed = true
      clearInterval(timer)
      for (const ws of [...standby, ...active]) ws.terminate()
    },
  }
}
