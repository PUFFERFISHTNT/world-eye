import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { MEMORY_HTTP } from '../../kernel/hub/memory-http.mjs'
import { memorySocketFetcher } from '../../kernel/hub/memory-local-client.mjs'
import { readPrivateMemoryJson } from '../../kernel/hub/private-memory-config.mjs'
import { readPersonaPack } from './persona-pack.mjs'

// A pairing only identifies the peer. A separate owner grant enables memory,
// with a different authority credential for every peer. The credential and
// local socket path never go into the pairing QR or over the network.
const methods = new Map([
  ['view', 'GET'], ['star-map', 'GET'], ['proposals', 'POST'],
  ['recall-context', 'POST'], ['recall-summary', 'POST'],
])
const gatewayBase = new URL('http://localhost')
const maxBytes = 1024 * 1024
const error = (status, code) => ({ status, body: { ok: false, error: code } })
/** 人格包走同一条配对凭据（read 授权）和同一个世代号；路径不归记忆口管。 */
export const PERSONA_PACK_PATH = '/world-eye/v1/persona/pack'

export function createPairedMemoryGateway(root, { pluginDir = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const file = join(root, 'state', 'memory-authority', 'pairing-gateway.json')
  const policy = () => readPrivateMemoryJson(file, { maxBytes: 16384 })

  async function personaPack(req, peer, current) {
    if (req.method !== 'GET') return error(405, 'METHOD_NOT_ALLOWED')
    if (!peer) return error(401, 'PAIRING_REQUIRED')
    let selected
    try { selected = policy() } catch { return error(403, 'MEMORY_PAIRING_FORBIDDEN') }
    const credential = selected.peers && Object.hasOwn(selected.peers, peer) ? selected.peers[peer] : undefined
    if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(credential)) {
      return error(403, 'MEMORY_PAIRING_FORBIDDEN')
    }
    const generation = selected.generation
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(generation ?? '') || req.headers['x-we-generation'] !== generation) {
      return error(409, 'WRONG_AUTHORITY_GENERATION')
    }
    if (current() !== peer) return error(401, 'PAIRING_REQUIRED')
    try {
      const latest = policy()
      if (latest.generation !== generation || latest.peers?.[peer] !== credential) return error(403, 'MEMORY_PAIRING_FORBIDDEN')
    } catch { return error(403, 'MEMORY_PAIRING_FORBIDDEN') }
    try {
      return { status: 200, body: { ok: true, generation, ...readPersonaPack({ root, pluginDir }) } }
    } catch (e) {
      return error(503, e?.code === 'PERSONA_PACK_TOO_LARGE' ? 'PERSONA_PACK_TOO_LARGE' : 'PERSONA_PACK_UNAVAILABLE')
    }
  }

  return async ({ req, peer, current, signal }) => {
    if (req.url === PERSONA_PACK_PATH) return personaPack(req, peer, current)
    const match = /^\/world-eye\/v1\/memory\/([a-z-]+)(?:\?([^#]*))?$/.exec(req.url ?? '')
    const method = methods.get(match?.[1])
    if (!method) return error(404, 'NOT_FOUND')
    if (!peer) return error(401, 'PAIRING_REQUIRED')
    if (req.method !== method) return error(405, 'METHOD_NOT_ALLOWED')
    if ((match[2] !== undefined && (match[1] !== 'view' || !/^cursor=[A-Za-z0-9_-]{1,512}$/.test(match[2]))) ||
        req.headers['transfer-encoding'] !== undefined || req.headers['content-encoding'] !== undefined) {
      return error(400, 'BAD_MEMORY_REQUEST')
    }
    let selected
    try { selected = policy() } catch { return error(403, 'MEMORY_PAIRING_FORBIDDEN') }
    const find = value => value.peers && Object.hasOwn(value.peers, peer) ? value.peers[peer] : undefined
    const credential = find(selected)
    if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(credential)) {
      return error(403, 'MEMORY_PAIRING_FORBIDDEN')
    }
    const generation = selected.generation
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(generation ?? '') || req.headers['x-we-generation'] !== generation) {
      return error(409, 'WRONG_AUTHORITY_GENERATION')
    }
    const allowed = () => {
      if (current() !== peer) return error(401, 'PAIRING_REQUIRED')
      try {
        const latest = policy()
        if (latest.generation === generation && latest.socket === selected.socket && find(latest) === credential) return null
      } catch { /* revoked or removed */ }
      return error(403, 'MEMORY_PAIRING_FORBIDDEN')
    }
    let body
    if (method === 'POST') {
      const { 'content-type': mime, 'content-length': length } = req.headers
      if (mime !== 'application/json') return error(415, 'EXPECTED_JSON')
      if (typeof length !== 'string' || !/^[1-9][0-9]{0,6}$/.test(length) || Number(length) > maxBytes) {
        return error(413, 'BODY_TOO_LARGE')
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      body = Buffer.concat(chunks)
      if (body.length !== Number(length)) return error(400, 'BAD_MEMORY_REQUEST')
    } else if (req.headers['content-length'] && req.headers['content-length'] !== '0') {
      return error(400, 'BAD_MEMORY_REQUEST')
    }
    const check = allowed()
    if (check) return check
    const endpoint = new URL(MEMORY_HTTP + '/' + match[1] + (match[2] ? '?' + match[2] : ''), gatewayBase)
    try {
      const response = await memorySocketFetcher(selected.socket)(endpoint, { method, body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), headers: {
          authorization: 'Bearer ' + credential, 'x-we-device': peer, 'x-we-generation': generation,
          ...(body ? { 'content-type': 'application/json' } : {}),
        } })
      const result = await response.json()
      return allowed() ?? { status: response.status, body: result }
    } catch { return error(503, 'MEMORY_AUTHORITY_UNAVAILABLE') }
  }
}
