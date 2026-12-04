import { createSocket } from 'node:dgram'
import { randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { privateLanIPv4 } from './paired-lan-store.mjs'

const group = '239.255.42.100'
const query = /^we-pair\/find\/1:([0-9a-f]{32}):([0-9a-f-]{36})$/
const ipv4 = s => s?.split('.').reduce((word, byte) => (word << 8) | Number(byte), 0)

// Discovery is only an address hint. The phone sends no credential here and
// uses the saved public key to verify HTTPS before sending one at that address.
export function answerPairedLanDiscovery({ address, netmask, port, hostId }) {
  const input = createSocket({ type: 'udp4', reuseAddr: true })
  const output = createSocket('udp4')
  const mask = ipv4(netmask)
  const network = ipv4(address) & mask
  let ready = false
  let closed = false
  const stop = () => {
    if (closed) return
    closed = true
    for (const socket of [input, output]) {
      try { socket.close() } catch { /* not yet bound */ }
    }
  }
  input.on('error', stop)
  output.on('error', stop)
  input.on('message', (bytes, peer) => {
    if (closed || !ready || !mask || !privateLanIPv4(peer.address) || (ipv4(peer.address) & mask) !== network || bytes.length !== 84) return
    const match = query.exec(bytes.toString('utf8'))
    if (!match || match[2] !== hostId) return
    const reply = Buffer.from(`we-pair/here/1:${match[1]}:${hostId}`)
    output.send(reply, peer.port, peer.address, () => {})
  })
  output.bind(0, address, () => { ready = true })
  input.bind(port, '0.0.0.0', () => {
    if (closed) return
    try { input.addMembership(group, address) } catch { /* subnet broadcast may still work */ }
  })
  return stop
}

export function findPairedLanAddresses(hostId, port, signal) {
  return new Promise(done => {
    if (signal.aborted) return done([])
    const socket = createSocket('udp4')
    const nonce = randomBytes(16).toString('hex')
    const sent = Buffer.from(`we-pair/find/1:${nonce}:${hostId}`)
    const expected = Buffer.from(`we-pair/here/1:${nonce}:${hostId}`)
    const replies = new Set()
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      signal.removeEventListener('abort', close)
      try { socket.close() } catch { /* earlier bind failure */ }
      done([...replies])
    }
    const timer = setTimeout(close, 220)
    signal.addEventListener('abort', close, { once: true })
    socket.on('error', close)
    socket.on('message', (payload, { address }) => {
      if (privateLanIPv4(address) && payload.equals(expected)) replies.add(address)
      if (replies.size >= 4) close()
    })
    socket.bind(0, '0.0.0.0', () => {
      if (signal.aborted) return close()
      try { socket.setBroadcast(true); socket.setMulticastTTL(1) } catch { return close() }
      const interfaces = Object.values(networkInterfaces()).flat().filter(info => info && !info.internal && privateLanIPv4(info.address))
      for (const { address } of interfaces.slice(0, 8)) {
        try { socket.setMulticastInterface(address); socket.send(sent, port, group, () => {}) } catch { /* try another interface */ }
      }
      try { socket.send(sent, port, '255.255.255.255', () => {}) } catch { /* broadcast unavailable */ }
    })
  })
}
