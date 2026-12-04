#!/usr/bin/env node
import { lstatSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { issueFromLocalConsole } from '../src/control/pairing.mjs'

const [portText, tokenPath] = process.argv.slice(2)
const port = Number(portText)
if (!Number.isInteger(port) || port < 1024 || port > 65535 || process.argv.length !== 4 ||
    Number(process.env.LISTEN_PID) !== process.pid || process.env.LISTEN_FDS !== '1') {
  throw Error('Start the World Eye invitation issuer with its private systemd socket and local console settings.')
}
const file = lstatSync(tokenPath)
if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) || file.size > 128) {
  throw Error('The invitation issuer requires a private console token owned by its service account.')
}
const token = readFileSync(tokenPath, 'utf8').trim()
if (!/^[a-f0-9]{64}$/.test(token)) throw Error('Invalid local console credential.')

let busy = false
const server = createServer({ headersTimeout: 2000, requestTimeout: 3000 }, async (req, res) => {
  const send = (status, data) => res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json' }).end(JSON.stringify(data))
  if (req.url !== '/invite' || req.method !== 'POST' || req.headers['content-length'] !== '0' ||
      req.headers['transfer-encoding'] || req.headers.origin !== undefined) return send(404, { error: 'NOT_FOUND' })
  if (busy) return send(503, { error: 'PAIRING_UNAVAILABLE' })
  busy = true
  try { send(200, await issueFromLocalConsole(port, token)) }
  catch { send(503, { error: 'PAIRING_UNAVAILABLE' }) }
  finally { busy = false }
})
server.listen({ fd: 3 })
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close())
