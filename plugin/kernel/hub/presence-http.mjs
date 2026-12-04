import { presenceAuthorityPath } from './presence-authority.mjs'

const actions = new Set(['status', 'history', 'ready', 'acquire', 'renew', 'release', 'open',
  'checkpoint', 'end', 'stop', 'message', 'claim', 'reply'])
const readActions = new Set(['status', 'history'])
const deviceId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/
const secret = /^[A-Za-z0-9_-]{32,128}$/
const send = (res, status, body) => {
  const output = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'content-length': Buffer.byteLength(output) })
  res.end(output)
}
const reject = (res, status, error) => send(res, status, { ok: false, error })

export function createPresenceHttp({ authority, authenticateDevice }) {
  if (!authority?.execute || typeof authenticateDevice !== 'function') throw new Error('Invalid presence HTTP configuration')
  return async (req, res) => {
    let url
    try { url = new URL(req.url, 'http://localhost') } catch { return reject(res, 400, 'BAD_PATH') }
    const action = url.pathname.startsWith(presenceAuthorityPath + '/') ? url.pathname.slice(presenceAuthorityPath.length + 1) : ''
    if (!actions.has(action)) return reject(res, 404, 'NOT_FOUND')
    if (req.headers.origin || req.headers.cookie) return reject(res, 403, 'BROWSER_PRESENCE_FORBIDDEN')
    if (req.method !== (readActions.has(action) ? 'GET' : 'POST')) return reject(res, 405, 'METHOD_NOT_ALLOWED')
    const id = req.headers['x-we-device']
    const key = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.authorization ?? '')?.[1]
    if (typeof id !== 'string' || !deviceId.test(id) || !key) return reject(res, 401, 'DEVICE_AUTH_REQUIRED')
    try {
      const verify = () => authenticateDevice({ id, credential: key })
      if (!verify()) return reject(res, 401, 'DEVICE_AUTH_REQUIRED')
      if (req.headers['x-we-workspace'] !== authority.workspace) return reject(res, 409, 'PRESENCE_WORKSPACE_MISMATCH')
      let body
      if (action === 'history') {
        const params = [...url.searchParams]
        if (params.length > 1 || params.length === 1 && (params[0][0] !== 'after' || !/^\d{1,16}$/.test(params[0][1]))) {
          return reject(res, 400, 'BAD_PRESENCE_CURSOR')
        }
        body = params.length ? { after: Number(params[0][1]) } : {}
      } else if (url.searchParams.size) return reject(res, 400, 'BAD_PRESENCE_REQUEST')
      else if (readActions.has(action)) body = {}
      else {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return reject(res, 415, 'JSON_REQUIRED')
        let size = 0
        const chunks = []
        for await (const part of req.iterator({ destroyOnReturn: false })) {
          size += part.length
          if (size > 52_000) { req.resume(); return reject(res, 413, 'BODY_TOO_LARGE') }
          chunks.push(part)
        }
        try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
        catch { return reject(res, 400, 'BAD_JSON') }
      }
      // Credentials or grants may have been revoked while the body was streaming.
      const identity = verify()
      if (!identity) return reject(res, 401, 'DEVICE_AUTH_REQUIRED')
      return send(res, 200, { ok: true, ...authority.execute(identity, action, body) })
    } catch (error) {
      if (Number.isInteger(error.status) && typeof error.code === 'string') return reject(res, error.status, error.code)
      return reject(res, 503, 'PRESENCE_AUTHORITY_UNAVAILABLE')
    }
  }
}

export function createPresenceClient({ baseUrl, workspace, device, credential, loopback = false, fetcher = fetch }) {
  const base = new URL(baseUrl)
  if (!(base.protocol === 'https:' || loopback && base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname)) ||
      base.pathname !== '/' || base.username || base.password || base.search || base.hash ||
      !deviceId.test(device) || !secret.test(credential) || !/^[a-f0-9]{32}$/.test(workspace)) {
    throw new Error('Invalid presence authority endpoint or device configuration')
  }
  return async (action, body = {}) => {
    if (!actions.has(action)) throw new Error('Unknown presence action')
    const url = new URL(presenceAuthorityPath + '/' + action, base)
    const read = readActions.has(action)
    if (action === 'history' && body.after != null) url.searchParams.set('after', String(body.after))
    const res = await fetcher(url, {
      method: read ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'x-we-device': device, 'x-we-workspace': workspace,
        authorization: 'Bearer ' + credential, ...(!read ? { 'content-type': 'application/json' } : {}) },
      ...(!read ? { body: JSON.stringify(body) } : {}),
    })
    const data = await res.json()
    if (!res.ok || data?.ok !== true) throw Object.assign(new Error('Presence authority rejected the request'),
      { status: res.status, code: typeof data?.error === 'string' ? data.error : 'PRESENCE_AUTHORITY_UNAVAILABLE' })
    return data
  }
}
