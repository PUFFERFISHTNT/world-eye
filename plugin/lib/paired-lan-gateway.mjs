import { request } from 'node:http'
import { createServer } from 'node:https'
import { MEMORY_HTTP } from '../kernel/hub/memory-http.mjs'
import { pairingCookie, pairingRoute, privateLanIPv4 } from './paired-lan-store.mjs'
import { providerTransferPath } from './provider-transfer.mjs'

const maxBody = 2048
const httpMethods = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE'])
const requestHeaders = ['accept', 'content-type', 'content-length', 'content-encoding', 'range', 'if-none-match']
const responseHeaders = ['content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges', 'etag',
  'content-disposition', 'x-content-type-options']
const wsHeaders = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol']
const pick = (headers, names) => Object.fromEntries(names.filter(name => headers[name] !== undefined).map(name => [name, headers[name]]))

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function closeUpgrade(socket, status = 403) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

function target(req) {
  const path = req.url?.split('?', 1)[0]
  if (!path || !/^\/(?:api\/[A-Za-z0-9_.\/-]+)?$/.test(path) || path.includes('//') ||
      path.split('/').some(part => part === '.' || part === '..')) return null
  const url = new URL(req.url, 'http://127.0.0.1')
  if ([...url.searchParams.keys()].some(key => key.toLowerCase() === 'token')) return null
  return url.pathname + url.search
}

function upstreamOrigin(info) {
  if (typeof info?.baseUrl !== 'string' || typeof info?.token !== 'string' || !info.token) return null
  try {
    const url = new URL(info.baseUrl)
    return info.baseUrl === url.origin && url.protocol === 'http:' && url.hostname === '127.0.0.1' ? url : null
  } catch { return null }
}

function readLoginCookie(url, token) {
  return new Promise((resolve, reject) => {
    const req = request(url, { path: '/?' + new URLSearchParams({ token }), agent: false, signal: AbortSignal.timeout(5000) }, res => {
      res.resume()
      const cookie = res.headers['set-cookie']?.map(raw => raw.split(';', 1)[0])
        .find(value => /^dsh-auth-[A-Za-z0-9_-]+=[A-Za-z0-9_.-]+$/.test(value))
      if (![302, 303].includes(res.statusCode) || !cookie) reject(new Error('HOST_LOGIN_FAILED'))
      else resolve(cookie)
    })
    req.on('error', reject)
    req.end()
  })
}

export async function verifyPairedDshLogin(info) {
  const url = upstreamOrigin(info)
  if (!url) return false
  try { await readLoginCookie(url, info.token); return true } catch { return false }
}

export async function openPairedDshLocalSession(info) {
  const url = upstreamOrigin(info)
  if (!url) throw new Error('HOST_UNAVAILABLE')
  return { url, cookie: await readLoginCookie(url, info.token) }
}

async function claimJson(req) {
  if (req.headers['content-type'] !== 'application/json' || req.headers['content-encoding'] !== undefined) return null
  let n = 0
  const chunks = []
  for await (const chunk of req) {
    n += chunk.length
    if (n > maxBody) return null
    chunks.push(chunk)
  }
  try {
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null
  } catch { return null }
}

/**
 * A single, local DSH host. The handset sees only its own revocable credential;
 * this listener's upstream login and cookie never cross its network boundary.
 */
export function createPairedLanGateway({ tls, authority, store, readHost, providerTransfers, memory, allowLoopback = false }) {
  const live = new Set()
  const sockets = new Set()
  const accepted = req => {
    const peer = req.socket.remoteAddress?.replace(/^::ffff:/, '')
    return (privateLanIPv4(peer) || (allowLoopback && peer === '127.0.0.1')) &&
      req.headers.host === authority && req.headers.origin === undefined &&
      req.headers['sec-fetch-site'] === undefined && !Object.keys(req.headers).some(
        name => name === 'forwarded' || name.startsWith('x-forwarded-'))
  }
  const authenticate = (req, opts) => {
    const entries = (req.headers.cookie ?? '').split(';').map(item => item.trim()).filter(item => item.startsWith(pairingCookie + '='))
    const credential = entries.length === 1 ? entries[0].slice(pairingCookie.length + 1) : ''
    return store.authenticate(credential, opts) ? credential : null
  }
  let cached
  const getBackend = async () => {
    const info = readHost()
    const url = upstreamOrigin(info)
    if (!url) throw new Error('HOST_UNAVAILABLE')
    if (!cached || cached.token !== info.token || cached.url.origin !== url.origin) {
      const entry = { token: info.token, url, cookie: readLoginCookie(url, info.token) }
      cached = entry
      entry.cookie.catch(() => { if (cached === entry) cached = null })
    }
    const entry = cached
    return { url, cookie: await entry.cookie, entry }
  }
  const slowRequest = (credential, cancel, emitter, event, opts) => {
    const item = { credential, cancel, opts }
    live.add(item)
    emitter.once(event, () => live.delete(item))
  }
  const server = createServer({ ...tls, handshakeTimeout: 5_000, headersTimeout: 5_000, requestTimeout: 20_000 }, async (req, res) => {
    if (!accepted(req)) return json(res, 403, { error: 'DIRECT_LAN_REQUIRED' })
    if (req.url === '/world-eye/pair/v1/identity') {
      if (req.method !== 'GET') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' })
      return json(res, 200, { hostId: store.hostId })
    }
    if (req.url === pairingRoute) {
      if (req.method !== 'POST') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' })
      try {
        const payload = await claimJson(req)
        if (!payload) return json(res, 400, { error: 'INVALID_PAIRING' })
        if (!upstreamOrigin(readHost())) return json(res, 503, { error: 'HOST_UNAVAILABLE' })
        return json(res, 200, store.claim(payload))
      } catch (err) {
        return json(res, err.status ?? 503, { error: err.status ? err.code : 'PAIRING_UNAVAILABLE' })
      }
    }
    if (req.url === providerTransferPath) {
      if (!providerTransfers) return json(res, 404, { error: 'NOT_FOUND' })
      const credential = authenticate(req)
      if (!credential) return json(res, 401, { error: 'PAIRING_REQUIRED' })
      if (req.method === 'GET') return json(res, 200, { version: 1 })
      if (req.method !== 'POST') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' })
      if (req.headers['content-type'] !== 'application/json') return json(res, 415, { error: 'INVALID_TRANSFER' })
      const value = await claimJson(req).catch(() => null)
      // Recheck after reading the body: the owner may revoke it in the meantime.
      const peer = store.authenticate(credential)
      if (!peer) return json(res, 401, { error: 'PAIRING_REQUIRED' })
      const payload = providerTransfers.claim(peer, value?.code)
      return payload ? json(res, 200, payload) : json(res, 410, { error: 'TRANSFER_UNAVAILABLE' })
    }
    // 记忆口 + 人格包（同一条配对凭据，`/world-eye/v1/persona/…`）都交给 memory 处理函数。
    if (req.url?.startsWith(`${MEMORY_HTTP}/`) || req.url?.startsWith('/world-eye/v1/persona/')) {
      if (!memory) return json(res, 404, { error: 'NOT_FOUND' })
      const cancel = new AbortController()
      res.once('close', () => cancel.abort())
      try {
        const opts = { forMemory: true }
        const credential = authenticate(req, opts)
        const current = () => credential ? store.authenticate(credential, opts) : null
        const peer = current()
        if (peer && (req.headers['x-we-paired-host'] !== store.hostId || req.headers['x-we-paired-peer'] !== peer)) {
          return json(res, 403, { error: 'MEMORY_PAIR_ID_MISMATCH' })
        }
        if (peer) slowRequest(credential, () => res.destroy(), res, 'close', opts)
        const { status, body } = await memory({ req, peer, current, signal: cancel.signal })
        if (!res.destroyed) return json(res, status, body)
      } catch {
        if (!res.destroyed) return json(res, 503, { error: 'MEMORY_AUTHORITY_UNAVAILABLE' })
      }
      return
    }
    const path = target(req)
    if (!path) return json(res, 404, { error: 'NOT_FOUND' })
    if (!httpMethods.has(req.method)) return json(res, 405, { error: 'METHOD_NOT_ALLOWED' })
    try {
      const credential = authenticate(req)
      if (!credential) return json(res, 401, { error: 'PAIRING_REQUIRED' })
      const { url, cookie, entry } = await getBackend()
      if (res.destroyed) return
      if (!store.authenticate(credential)) return json(res, 401, { error: 'PAIRING_REQUIRED' })
      const upstream = request(url, { path, method: req.method, agent: false, headers: {
        ...pick(req.headers, requestHeaders), cookie,
      } }, response => {
        if (response.statusCode === 401 && cached === entry) cached = null
        if (res.destroyed) return response.destroy()
        res.writeHead(response.statusCode, { ...pick(response.headers, responseHeaders), 'cache-control': 'no-store' })
        response.on('error', () => res.destroy())
        response.pipe(res)
      })
      upstream.setTimeout(120_000, () => upstream.destroy())
      upstream.on('error', () => res.headersSent ? res.destroy() : json(res, 502, { error: 'HOST_UNAVAILABLE' }))
      slowRequest(credential, () => res.destroy(), res, 'close')
      res.once('close', () => upstream.destroy())
      req.pipe(upstream)
    } catch {
      return json(res, 503, { error: 'HOST_UNAVAILABLE' })
    }
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    if (!accepted(req) || req.url !== '/api/remote.mux' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      return closeUpgrade(socket)
    }
    socket.once('end', () => socket.destroy())
    try {
      const credential = authenticate(req)
      if (!credential) return closeUpgrade(socket, 401)
      const { url, cookie, entry } = await getBackend()
      if (socket.destroyed || socket.writableEnded) return
      if (!store.authenticate(credential)) return closeUpgrade(socket, 401)
      const upstream = request(url, { path: req.url, agent: false, headers: {
        ...pick(req.headers, wsHeaders), connection: 'Upgrade', upgrade: 'websocket', cookie,
      } })
      const timeout = setTimeout(() => upstream.destroy(), 5000)
      upstream.on('error', () => { clearTimeout(timeout); closeUpgrade(socket, 502) })
      upstream.on('response', response => {
        clearTimeout(timeout)
        response.resume()
        if (response.statusCode === 401 && cached === entry) cached = null
        closeUpgrade(socket, 502)
      })
      upstream.on('upgrade', (response, backend, data) => {
        clearTimeout(timeout)
        backend.on('error', () => socket.destroy())
        let paired = false
        try { paired = Boolean(store.authenticate(credential)) } catch { /* fail closed */ }
        if (socket.destroyed || !paired || response.statusCode !== 101) {
          backend.destroy()
          return closeUpgrade(socket, 401)
        }
        const { 'sec-websocket-accept': accept, 'sec-websocket-protocol': protocol } = response.headers
        if (typeof accept !== 'string') { backend.destroy(); return closeUpgrade(socket, 502) }
        socket.on('close', () => backend.destroy())
        backend.on('close', () => socket.destroy())
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
          'Sec-WebSocket-Accept: ' + accept + '\r\n' +
          (protocol ? 'Sec-WebSocket-Protocol: ' + protocol + '\r\n' : '') + '\r\n')
        if (data.length) socket.write(data)
        if (head.length) backend.write(head)
        socket.pipe(backend).pipe(socket)
      })
      slowRequest(credential, () => socket.destroy(), socket, 'close')
      socket.once('close', () => { clearTimeout(timeout); upstream.destroy() })
      upstream.end()
    } catch { closeUpgrade(socket, 503) }
  })
  let timer
  server.once('listening', () => {
    timer = setInterval(() => {
      for (const { credential, cancel, opts } of live) {
        try { if (!store.authenticate(credential, opts)) cancel() } catch { cancel() }
      }
    }, 500)
    timer.unref()
  })
  server.on('close', () => clearInterval(timer))
  let closing
  return {
    server,
    close() {
      if (!closing) {
        closing = new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
        for (const { cancel } of live) cancel()
        // A socket can exist before it sends any TLS or HTTP bytes. Closing
        // pairing must disconnect that socket as well as authenticated traffic.
        for (const socket of sockets) socket.destroy()
      }
      return closing
    },
  }
}
