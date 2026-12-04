import { createHash, timingSafeEqual } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocketServer } from 'ws'

const routePath = /^\/we\/v1\/paired-relay\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/(host|peer)$/
const hex = /^[a-f0-9]{64}$/
const maxWaiters = 8
const maxActive = 24
const maxFrame = 128 * 1024

function routesFor(rows) {
  if (!rows || Array.isArray(rows) || typeof rows !== 'object') throw Error('INVALID_RELAY_POLICY')
  const entries = Object.entries(rows)
  if (!entries.length || entries.length > 32) throw Error('INVALID_RELAY_POLICY')
  return new Map(entries.map(([id, row]) => {
    if (!routePath.test(`/we/v1/paired-relay/${id}/host`) || !hex.test(row?.hostDigest) || !hex.test(row?.peerDigest) ||
        row.hostDigest === row.peerDigest) throw Error('INVALID_RELAY_POLICY')
    return [id, {
      host: Buffer.from(row.hostDigest, 'hex'), peer: Buffer.from(row.peerDigest, 'hex'), idle: new Set(), active: 0,
    }]
  }))
}

/** The VPS sees only framed TLS bytes. It does not accept a target URL, resolve
 * an address, handle a DSH credential, or initiate a connection to a device. */
export function createPairedRelay({ routes }) {
  const policy = routesFor(routes)
  const websockets = new WebSocketServer({ noServer: true, maxPayload: maxFrame, perMessageDeflate: false })
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (_req, res) => {
    res.writeHead(404, { 'content-length': 0 }).end()
  })
  const reject = (socket, status) => socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  function pair(route, host, peer) {
    route.idle.delete(host)
    route.active++
    host.removeAllListeners('message')
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      route.active--
      host.terminate()
      peer.terminate()
    }
    for (const [from, to] of [[host, peer], [peer, host]]) {
      from.once('close', close)
      from.on('message', (bytes, binary) => {
        if (!binary || to.bufferedAmount > maxFrame * 2) return close()
        from.pause()
        to.send(bytes, { binary: true }, error => error ? close() : !closed && from.resume())
      })
    }
    host.send('ready')
    peer.send('ready')
  }
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    const match = routePath.exec(req.url ?? '')
    if (req.method !== 'GET' || !match || req.headers.origin !== undefined) return reject(socket, 404)
    const [, id, side] = match
    const route = policy.get(id)
    const raw = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1]
    if (!raw || !route || !timingSafeEqual(route[side], createHash('sha256').update(raw).digest())) return reject(socket, 401)
    if (side === 'host' && route.idle.size >= maxWaiters) return reject(socket, 429)
    if (side === 'peer' && (route.active >= maxActive || !route.idle.size)) return reject(socket, 503)
    websockets.handleUpgrade(req, socket, head, connection => {
      connection.alive = true
      connection.on('pong', () => { connection.alive = true })
      connection.on('error', () => connection.terminate())
      if (side === 'peer') return pair(route, route.idle.values().next().value, connection)
      route.idle.add(connection)
      connection.once('close', () => route.idle.delete(connection))
      // Idle hosts never transmit data before a paired transport arrives.
      connection.on('message', () => connection.terminate())
    })
  })
  const timer = setInterval(() => {
    for (const connection of websockets.clients) {
      if (!connection.alive) connection.terminate()
      else { connection.alive = false; connection.ping() }
    }
  }, 20_000)
  timer.unref()
  return {
    server,
    close() {
      clearInterval(timer)
      for (const connection of websockets.clients) connection.terminate()
      websockets.close()
      return new Promise(done => server.close(done))
    },
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const config = process.argv[2]
    const stat = lstatSync(config)
    if (!stat.isFile() || stat.size > 32 * 1024 || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw Error()
    const { routes, port = 8094 } = JSON.parse(readFileSync(config, 'utf8'))
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error()
    const relay = createPairedRelay({ routes })
    relay.server.listen(port, '127.0.0.1')
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void relay.close())
  } catch {
    console.error('Invalid private World Eye relay configuration')
    process.exitCode = 1
  }
}
