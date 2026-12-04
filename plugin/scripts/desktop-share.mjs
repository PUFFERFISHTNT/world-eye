#!/usr/bin/env node
import { X509Certificate } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { isIP } from 'node:net'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { desktopAdapter } from '../lib/desktop-adapter.mjs'
import { createDesktopSession, privateDesktopAddress } from '../lib/remote-session.mjs'

const { values } = parseArgs({
  options: {
    bind: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '47825' },
    cert: { type: 'string' }, key: { type: 'string' }, helper: { type: 'string' },
  },
})
const { bind, cert, key, helper } = values
const port = Number(values.port)
if (!isIP(bind) || !privateDesktopAddress(bind) || !Number.isInteger(port) || port < 1 || port > 65535 ||
    !cert || !key || !helper) {
  throw new Error('Use --cert <PEM> --key <PEM> --helper <path> [--bind <private IP>] [--port <port>]')
}
await access(helper)
const certBytes = await readFile(cert)
const pin = new X509Certificate(certBytes).fingerprint256.replaceAll(':', '').toLowerCase()
const adapter = desktopAdapter(helper)
const address = 'https://' + (isIP(bind) === 6 ? '[' + bind + ']' : bind) + ':' + port
const session = createDesktopSession({
  adapter,
  audit: (event) => console.error(new Date().toISOString(), 'desktop', event),
})
const server = createServer({
  cert: certBytes, key: await readFile(key), minVersion: 'TLSv1.2',
  maxHeaderSize: 8192, requestTimeout: 6000, headersTimeout: 5000,
}, (req, res) => {
  session.handle(req, res).catch(() => { if (!res.destroyed) res.destroy() })
})
server.setTimeout(6000, (socket) => socket.destroy())
server.maxConnections = 16
server.keepAliveTimeout = 5000

await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(port, bind, resolve)
})
const input = createInterface({ input: process.stdin, terminal: false })
let revision = 0
const sweep = setInterval(() => session.expire(), 1000)
const quit = () => {
  revision++
  session.revoke()
  clearInterval(sweep)
  input.close()
  server.closeAllConnections()
  server.close()
}
process.once('SIGINT', quit)
process.once('SIGTERM', quit)
input.once('close', () => { if (server.listening) quit() })
console.log('World Eye · ' + address)
console.log('Commands: share view | share control | stop | quit')
input.on('line', async (raw) => {
  const cmd = raw.trim()
  if (cmd === 'quit') return quit()
  if (cmd === 'stop') {
    revision++
    session.revoke()
    console.log('Sharing stopped.')
    return
  }
  if (cmd !== 'share view' && cmd !== 'share control') return
  const id = ++revision
  const scope = cmd.slice(6)
  const ready = await adapter.state().catch(() => null)
  if (revision !== id || !server.listening) return
  if (!ready?.view || (scope === 'control' && !ready.control)) {
    console.log('Desktop unavailable. Unlock this device and check its screen/input permissions.')
    return
  }
  const code = session.issue(scope)
  console.log('Invitation (valid for 90 seconds; send only to the intended controller):')
  console.log('we-desktop.1.' + Buffer.from(JSON.stringify({ url: address, sha256: pin, code }), 'utf8').toString('base64url'))
})
