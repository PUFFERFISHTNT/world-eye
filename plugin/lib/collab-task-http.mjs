export const TASK_PREFIX = '/.dsh-mesh/v1/tasks'
export const AGENT_PREFIX = '/.dsh-mesh/v1/agent'

export const taskRoute = (path) => path === TASK_PREFIX || path.startsWith(`${TASK_PREFIX}/`)
export const agentRoute = (path) => path.startsWith(`${AGENT_PREFIX}/`)
const taskIdPattern = /^dispatch-[a-f\d-]{36}$/
const isRecord = (body) => body !== null && typeof body === 'object' && !Array.isArray(body)

export function replyJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

export async function readTaskJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size <= 64 * 1024) chunks.push(chunk)
  }
  if (size > 64 * 1024) throw Object.assign(new Error('BODY_TOO_LARGE'), { status: 413, code: 'BODY_TOO_LARGE' })
  try { return JSON.parse(Buffer.concat(chunks).toString()) }
  catch { return null }
}

export function makeTaskHttp({ store, readBody = readTaskJson, send = replyJson, legacyList = () => [] }) {
  return async function (req, res, path) {
    const method = req.method || 'GET'
    const body = async () => {
      const parsed = await readBody(req)
      if (isRecord(parsed)) return parsed
      throw Object.assign(new Error('BAD_JSON'), { status: 400, code: 'BAD_JSON' })
    }
    try {
      if (agentRoute(path)) {
        if (method !== 'POST') return send(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
        const id = req.headers['x-we-device']
        const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.authorization || '')?.[1]
        if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(id) || !token) {
          return send(res, 401, { ok: false, error: 'DEVICE_AUTH_REQUIRED' })
        }
        const authority = store()
        if (!authority) return send(res, 503, { ok: false, error: 'DISPATCH_DISABLED' })
        const args = { ...await body(), id, token }
        if (args.authorityId !== authority.authorityId) return send(res, 409, { ok: false, error: 'WRONG_AUTHORITY' })
        const action = path.slice(AGENT_PREFIX.length + 1)
        if (action === 'claim') return send(res, 200, { ok: true, job: authority.claim(args) })
        if (action === 'renew') return send(res, 200, { ok: true, ...authority.renew(args) })
        if (action === 'finish') return send(res, 200, { ok: true, task: authority.finish(args) })
        if (action === 'disconnect-phone') {
          authority.disconnectPhone(args)
          return send(res, 200, { ok: true })
        }
        if (action === 'settings/poll') return send(res, 200, { ok: true, operation: authority.settings.poll(args) })
        if (action === 'settings/start') {
          authority.settings.start(args)
          return send(res, 200, { ok: true })
        }
        if (action === 'settings/finish') return send(res, 200, { ok: true, operation: authority.settings.finish(args) })
      } else if (taskRoute(path)) {
        const rest = path.slice(TASK_PREFIX.length)
        const authority = store()
        if (!authority) {
          if (method === 'GET' && rest === '') return send(res, 200, { ok: true, tasks: legacyList() })
          return send(res, 503, { ok: false, error: 'DISPATCH_DISABLED' })
        }
        if (method === 'GET' && rest === '') return send(res, 200, { ok: true, authorityId: authority.authorityId, tasks: [...authority.list(), ...legacyList()] })
        if (method === 'GET' && rest === '/targets') return send(res, 200, { ok: true, authorityId: authority.authorityId, targets: authority.devices().filter((d) => !d.revoked) })
        if (method === 'POST' && rest === '/dispatch') {
          const args = await body()
          if (args.authorityId !== authority.authorityId) return send(res, 409, { ok: false, error: 'WRONG_AUTHORITY' })
          const { created, task } = authority.submit({ ...args, idempotencyKey: req.headers?.['idempotency-key'] ?? args.idempotencyKey })
          return send(res, created ? 201 : 200, { ok: true, task })
        }
        const [id, action, extra] = rest.slice(1).split('/')
        if (taskIdPattern.test(id) && extra === undefined) {
          const asked = method === 'POST' && action === 'cancel'
            ? (await body()).authorityId
            : new URL(req.url || '/', 'http://localhost').searchParams.get('authority')
          if (asked !== authority.authorityId) return send(res, 409, { ok: false, error: 'WRONG_AUTHORITY' })
          if (method === 'POST' && action === 'cancel') return send(res, 200, { ok: true, task: authority.cancel(id) })
          if (method === 'GET' && action === 'artifact') {
            const { name, bytes, sha256 } = authority.artifact(id)
            res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length,
              'content-disposition': `attachment; filename="${name}"`, 'x-content-type-options': 'nosniff',
              'cache-control': 'no-store', 'x-world-eye-sha256': sha256 })
            return res.end(bytes)
          }
          if (method === 'GET' && !action) {
            const task = authority.read(id)
            return task ? send(res, 200, { ok: true, task }) : send(res, 404, { ok: false, error: 'TASK_NOT_FOUND' })
          }
        }
      }
      return send(res, 404, { ok: false, error: 'NOT_FOUND' })
    } catch (error) {
      if (error.status) return send(res, error.status, { ok: false, error: error.code })
      return send(res, 503, { ok: false, error: 'AUTHORITY_UNAVAILABLE' })
    }
  }
}
