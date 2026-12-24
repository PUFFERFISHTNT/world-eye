#!/usr/bin/env node
/**
 * 门房对话中继的启动入口（独立小服务，默认只听 127.0.0.1:8095）。
 *
 *   node src/door-relay-server.mjs --port 8095 --data /var/lib/world-eye-door-relay \
 *        --token-file /etc/world-eye-door-relay/token
 *
 * 环境变量等价：DOOR_RELAY_PORT / DOOR_RELAY_DATA / DOOR_RELAY_TOKEN_FILE / DOOR_RELAY_TOKEN。
 * 没有令牌就拒起（不静默放开）；TLS 交给 nginx。
 */
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { createDoorRelay } from './door-relay.mjs'

const argv = process.argv.slice(2)
const arg = (name, def = '') => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def
}

const PORT = Number(arg('port', process.env.DOOR_RELAY_PORT || 8095))
const HOST = arg('host', process.env.DOOR_RELAY_HOST || '127.0.0.1')
const DATA = arg('data', process.env.DOOR_RELAY_DATA || '/var/lib/world-eye-door-relay')
const TOKEN_FILE = arg('token-file', process.env.DOOR_RELAY_TOKEN_FILE || '/etc/world-eye-door-relay/token')

function loadToken() {
  const inline = process.env.DOOR_RELAY_TOKEN
  if (inline) return inline.trim()
  try { return readFileSync(TOKEN_FILE, 'utf8').trim() } catch { return '' }
}

const TOKEN = loadToken()
if (!TOKEN) {
  console.error(`[door-relay] 没有令牌：${TOKEN_FILE} 不存在或为空。先写一个至少 16 位的令牌文件。`)
  process.exit(1)
}

const relay = createDoorRelay({ dataDir: DATA, token: TOKEN })
const server = createServer((req, res) => {
  try { relay.handler(req, res) } catch (e) {
    try { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: String(e?.message || e) })) } catch { /* ignore */ }
  }
})
const startedAt = Date.now()
server.listen(PORT, HOST, () => {
  console.log(`[door-relay] 监听 http://${HOST}:${PORT} · 数据 ${DATA} · 已有 ${relay.store.lastSeq} 条`)
})
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { relay.close(); server.close(() => process.exit(0)) })
}
process.on('uncaughtException', (e) => { console.error(`[door-relay] ${e?.stack || e}`) })
