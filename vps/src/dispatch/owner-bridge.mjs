import { createServer, request } from 'node:http'
import { chmod, chown, lstat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { readTaskJson, replyJson } from './collab-task-http.mjs'
import { validDeviceAlias } from './collab-tasks.mjs'
import { settingsPatch, settingsRev } from './collab-settings-schema.mjs'

export const OWNER_TASK_SOCKET = '/run/world-eye-task-authority/console.sock'
const keyPattern = /^[a-z0-9][a-z0-9.-]{0,63}$/
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const authorityPattern = new RegExp('^' + uuid + '$')
const taskPattern = new RegExp('^dispatch-' + uuid + '$')
export const taskActions = new Set(['task.dispatch', 'task.cancel'])
export const deviceActions = new Set(['device.alias', 'device.revoke'])
export const settingsAction = 'settings.apply'
export const phonePairingAction = 'phone-pairing.issue'
export const validAgentId = id => typeof id === 'string' && keyPattern.test(id)
export const taskFailure = (status, code) => { throw Object.assign(new Error(code), { status, code }) }

export function ownerSettingsCommand(body) {
  const { action, authorityId, target, platform, generation, rev, opId } = body ?? {}
  const patch = settingsPatch(body?.patch)
  const command = { action, authorityId, target, platform, generation, rev, opId, patch }
  if (action !== settingsAction || !authorityPattern.test(authorityId ?? '') || !validAgentId(target) ||
      !['darwin', 'win32', 'linux', 'android'].includes(platform) || !/^[a-f0-9]{32}$/.test(generation ?? '') ||
      !settingsRev(rev) || typeof opId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(opId) || !patch ||
      Object.keys(body).some(k => !Object.hasOwn(command, k))) taskFailure(400, 'BAD_SETTINGS_REQUEST')
  return command
}

export function ownerDeviceCommand(body) {
  const { action, authorityId, platform, target, idempotencyKey, generation, revision, alias } = body ?? {}
  const command = { action, authorityId, platform, target, idempotencyKey, generation, revision }
  if (!deviceActions.has(action) || typeof authorityId !== 'string' || !authorityPattern.test(authorityId) ||
      !validAgentId(target) || !['darwin', 'win32', 'android', 'linux'].includes(platform) ||
      typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(idempotencyKey) ||
      typeof generation !== 'string' || !/^[a-f0-9]{32}$/.test(generation) ||
      !Number.isSafeInteger(revision) || revision < 0) taskFailure(400, 'BAD_DEVICE_REQUEST')
  if (action === 'device.alias' && (alias === null || validDeviceAlias(alias))) command.alias = alias
  if ((action === 'device.alias' && !Object.hasOwn(command, 'alias')) ||
      Object.keys(body).some(key => !Object.hasOwn(command, key))) taskFailure(400, 'BAD_DEVICE_REQUEST')
  return command
}

// Shape the only two write commands accepted on the socket. Reject extra
// fields instead of allowing a browser or future client to extend the scope.
export function ownerTaskCommand(body) {
  const { action, authorityId, platform, target, idempotencyKey } = body ?? {}
  const base = { action, authorityId, platform, target, idempotencyKey }
  if (!taskActions.has(action) || typeof authorityId !== 'string' || !authorityPattern.test(authorityId) ||
      !validAgentId(target) || !['darwin', 'win32', 'android', 'linux'].includes(platform) ||
      typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(idempotencyKey)) taskFailure(400, 'BAD_TASK_REQUEST')
  const exact = fields => Object.keys(body).every(key => Object.hasOwn(base, key) || fields.includes(key))
  if (action === 'task.cancel') {
    if (!exact(['taskId']) || typeof body.taskId !== 'string' || !taskPattern.test(body.taskId)) taskFailure(400, 'BAD_TASK_REQUEST')
    return { ...base, taskId: body.taskId }
  }
  const { kind, title, generation } = body
  if (typeof generation !== 'string' || !/^[a-f0-9]{32}$/.test(generation) ||
      typeof title !== 'string' || !title.trim() || title.length > 200 || title.includes('\0')) taskFailure(400, 'BAD_TASK_REQUEST')
  if (kind === 'echo' && exact(['kind', 'title', 'message', 'generation']) &&
      typeof body.message === 'string' && body.message.trim() && body.message.length <= 4000 && !body.message.includes('\0')) {
    return { ...base, generation, kind, title: title.trim(), message: body.message }
  }
  if (kind === 'recipe' && exact(['kind', 'title', 'recipe', 'generation']) && validAgentId(body.recipe)) {
    return { ...base, generation, kind, title: title.trim(), recipe: body.recipe }
  }
  taskFailure(400, 'BAD_TASK_REQUEST')
}

export function ownerTaskAuthority(store, { memory } = {}) {
  return createServer({ requestTimeout: 5000, headersTimeout: 4000, keepAliveTimeout: 1000 }, async (req, res) => {
    try {
      // This path exists only on the private console socket. There is no
      // equivalent owner view on the device-facing HTTP listener.
      if (req.url === '/memory/snapshot') {
        if (req.method !== 'GET') return replyJson(res, 405, { error: 'METHOD_NOT_ALLOWED' })
        if (!memory) return replyJson(res, 503, { error: 'MEMORY_AUTHORITY_UNAVAILABLE' })
        try { return replyJson(res, 200, await memory()) }
        catch { return replyJson(res, 503, { error: 'MEMORY_AUTHORITY_UNAVAILABLE' }) }
      }
      if (!['/work', '/devices', '/settings/write', '/settings/read', '/phone-pairing/issue', '/phone-pairing/redeem'].includes(req.url)) return replyJson(res, 404, { error: 'NOT_FOUND' })
      if (req.url === '/work' && req.method === 'GET') return replyJson(res, 200, {
        authorityId: store.authorityId, devices: store.observedDevices().map(d => ({
          ...d, settings: store.settings.inspect({ target: d.id, platform: d.platform }),
        })), tasks: store.observe(),
      })
      if (req.method !== 'POST') return replyJson(res, 405, { error: 'METHOD_NOT_ALLOWED' })
      const body = await readTaskJson(req)
      if (req.url === '/phone-pairing/issue' || req.url === '/phone-pairing/redeem') {
        const field = req.url.endsWith('/issue') ? 'label' : 'code'
        if (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, field)) taskFailure(400, 'BAD_PHONE_PAIRING_REQUEST')
        return replyJson(res, 200, field === 'label' ? store.issuePhonePairing(body.label) : store.redeemPhonePairing(body.code))
      }
      if (req.url === '/settings/read') {
        const { target, platform } = body ?? {}
        if (!validAgentId(target) || !['darwin', 'win32', 'android', 'linux'].includes(platform)) taskFailure(400, 'BAD_SETTINGS_REQUEST')
        return replyJson(res, 200, { authorityId: store.authorityId, settings: store.settings.inspect({ target, platform }) })
      }
      if (req.url === '/settings/write') {
        const command = ownerSettingsCommand(body)
        if (command.authorityId !== store.authorityId) taskFailure(409, 'WRONG_AUTHORITY')
        return replyJson(res, 200, store.settings.submit(command))
      }
      const command = req.url === '/work' ? ownerTaskCommand(body) : ownerDeviceCommand(body)
      if (command.authorityId !== store.authorityId) taskFailure(409, 'WRONG_AUTHORITY')
      if (req.url === '/devices') return replyJson(res, 200, store.changeDevice(command))
      const { target, taskId, idempotencyKey, kind, title, message, recipe, platform, generation } = command
      if (command.action === 'task.cancel') {
        const task = store.cancel(taskId, { target, requestKey: idempotencyKey })
        return replyJson(res, 200, { task })
      }
      const { task, created } = store.submit({
        idempotencyKey, kind, target, title, input: kind === 'echo' ? { message } : { recipe },
      }, { readyPlatform: platform, readyGeneration: generation })
      return replyJson(res, created ? 201 : 200, { task, created })
    } catch (error) {
      return replyJson(res, error.status || 503, { error: error.status ? error.code : 'TASK_AUTHORITY_UNAVAILABLE',
        ...(Number.isSafeInteger(error.currentRev) || settingsRev(error.currentRev) ? { currentRev: error.currentRev } : {}) })
    }
  })
}

export async function listenOwnerTaskAuthority(server, path, gid) {
  const parent = await lstat(dirname(path))
  // The console has search access; nginx has no access. No untrusted account
  // can replace the socket or connect before its permissions are tightened.
  if (!Number.isSafeInteger(gid) || gid <= 0 || !parent.isDirectory() || (parent.mode & 0o010) === 0 ||
      parent.uid !== process.getuid() || parent.gid !== gid || (parent.mode & 0o027) !== 0) {
    throw new Error('task socket directory must be owned by the authority and restricted to its dedicated console group')
  }
  await new Promise((resolve, reject) => {
    const onError = err => reject(err)
    server.once('error', onError)
    server.listen(path, () => { server.removeListener('error', onError); resolve() })
  })
  try {
    await chmod(path, 0o600)
    await chown(path, -1, gid)
    await chmod(path, 0o660)
  } catch (error) {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    throw error
  }
}

export function connectOwnerTaskAuthority(socketPath) {
  async function call(path, body) {
    return await new Promise((resolve, reject) => {
      const bytes = body === undefined ? null : JSON.stringify(body)
      const unavailable = () => reject(Object.assign(new Error('task authority unavailable'), { status: 503, code: 'TASK_AUTHORITY_UNAVAILABLE' }))
      const req = request({ socketPath, path, method: bytes === null ? 'GET' : 'POST', agent: false,
        timeout: 4000, signal: AbortSignal.timeout(5000), headers: bytes === null ? {} :
          { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bytes) } }, res => {
        const chunks = []
        let total = 0
        res.on('error', unavailable)
        res.on('aborted', unavailable)
        res.on('data', chunk => {
          total += chunk.length
          if (total > 4_000_000) req.destroy(new Error('authority response too large'))
          else chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString())
            if (!value || typeof value !== 'object') return unavailable()
            if (res.statusCode === 200 || res.statusCode === 201) return resolve({ status: res.statusCode, value })
            if (res.statusCode >= 400 && res.statusCode <= 599 && /^[A-Z_]+$/.test(value.error)) {
              return reject(Object.assign(new Error(value.error), { status: res.statusCode, code: value.error,
                ...(Number.isSafeInteger(value.currentRev) || settingsRev(value.currentRev) ? { currentRev: value.currentRev } : {}) }))
            }
          } catch {}
          unavailable()
        })
      })
      req.once('timeout', () => req.destroy(new Error('authority timeout')))
      req.once('error', unavailable)
      req.end(bytes ?? undefined)
    })
  }
  return { inventory: async () => (await call('/work')).value, memory: async () => (await call('/memory/snapshot')).value,
    issuePhonePairing: async label => (await call('/phone-pairing/issue', { label })).value,
    redeemPhonePairing: async code => (await call('/phone-pairing/redeem', { code })).value,
    apply: command => call('/work', command),
    changeDevice: command => call('/devices', command),
    applySettings: command => call('/settings/write', command), readSettings: fields => call('/settings/read', fields) }
}
