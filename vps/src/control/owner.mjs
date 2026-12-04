import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { devicePolicy, makeSnapshot } from './snapshot.mjs'
import { consoleOrigin, openPasskeys } from './passkeys.mjs'
import { ownerTasks } from './owner-tasks.mjs'
import { connectOwnerTaskAuthority, OWNER_TASK_SOCKET, phonePairingAction, settingsAction } from '../dispatch/owner-bridge.mjs'
import { validDeviceAlias } from '../dispatch/collab-tasks.mjs'
import { settingsRev, settingsSchema } from '../dispatch/collab-settings-schema.mjs'
import { connectPairingIssuer, ownerPairing, pairingImage, PAIRING_SOCKET } from './pairing.mjs'

const ui = join(dirname(fileURLToPath(import.meta.url)), 'ui')
const routes = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/view.js', ['view.js', 'text/javascript; charset=utf-8']],
  ['/auth.js', ['auth.js', 'text/javascript; charset=utf-8']],
])
const headers = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
}

const jsonType = 'application/json; charset=utf-8'
const authRoutes = new Set(['/auth/passkey/options', '/auth/passkey/finish', '/auth/change', '/auth/logout'])
const nativeAppRoutes = new Map([
  ['/we/v1/auth/app/start', 'start'], ['/we/v1/auth/app/exchange', 'exchange'],
  ['/we/v1/auth/app/refresh', 'refresh'], ['/we/v1/auth/app/logout', 'logout'],
])
const browserAppRoutes = new Set(['/auth/app/intent', '/auth/app/authorize'])
const appDirectory = '/we/v1/app/devices'
async function authBody(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw Object.assign(new Error(), { status: 415, code: 'JSON_REQUIRED' })
  let n = 0
  const parts = []
  // Drain a rejected request without retaining oversized chunks in memory.
  for await (const part of req) {
    n += part.length
    if (n <= 32768) parts.push(part)
  }
  if (n > 32768) throw Object.assign(new Error(), { status: 413, code: 'BODY_TOO_LARGE' })
  try {
    const body = JSON.parse(Buffer.concat(parts).toString())
    if (body && typeof body === 'object' && !Array.isArray(body)) return body
  } catch {}
  throw Object.assign(new Error(), { status: 400, code: 'BAD_JSON' })
}

const intentRoute = '/api/v1/tasks/intent'
const executeRoute = '/api/v1/tasks/execute'
const deviceIntentRoute = '/we/v1/device-intent'
const devicePath = /^\/we\/v1\/devices\/([A-Za-z0-9][A-Za-z0-9._-]{0,119})$/
const settingsPath = /^\/we\/v1\/devices\/([A-Za-z0-9][A-Za-z0-9._-]{0,119})\/settings$/
const settingsIntentRoute = '/we/v1/settings-intent'
const settingsSchemaRoute = '/we/v1/settings/schema'
const pairingPath = /^\/we\/v1\/devices\/([A-Za-z0-9][A-Za-z0-9._-]{0,119})\/pairing$/
const phonePairingRoute = '/we/v1/phone-pairing'

export async function ownerConsole({ owner, authority, load, passkeys, tasks, pairing, phonePairing }) {
  if (typeof owner !== 'string' || !owner || typeof authority !== 'string' || !authority || typeof load !== 'function') throw new Error('owner console must be explicitly configured')
  if (passkeys && passkeys.rp.host !== authority) throw new Error('passkey HTTPS origin must match the console authority')
  if (tasks && !passkeys) throw new Error('task console requires passkey sessions')
  if (pairing && !passkeys) throw new Error('session pairing requires passkey sessions')
  if (phonePairing && (!tasks || !passkeys)) throw new Error('phone pairing requires a task console with passkeys')
  const app = passkeys?.appAuth
  const staticRoutes = [...routes]
  if (app?.enabled) staticRoutes.push(
    ['/app/authorize', ['app-authorize.html', 'text/html; charset=utf-8']],
    ['/app-auth.js', ['app-auth.js', 'text/javascript; charset=utf-8']],
    ...[...app.paths].map(path => [path, ['app-return.html', 'text/html; charset=utf-8']]),
  )
  const staticFiles = new Map(await Promise.all(staticRoutes.map(async ([path, [file, type]]) => [path, [type, await readFile(join(ui, file))]])))
  return createServer({ requestTimeout: 10000, headersTimeout: 6000 }, async (req, res) => {
    const send = (code, value, type = 'text/plain; charset=utf-8', cookies = []) => {
      res.writeHead(code, { ...headers, 'content-type': type, ...(cookies.length ? { 'set-cookie': cookies } : {}) })
      res.end(req.method === 'HEAD' ? undefined : value)
    }
    const json = (code, value, cookies) => send(code, JSON.stringify(value), jsonType, cookies)
    // nginx must replace the owner header. With passkeys configured, it may
    // authorize first enrollment only, never a session or access to data.
    const proxyOwner = req.headers['x-world-eye-owner'] === owner
    if (req.headers.host !== authority || (!passkeys && !proxyOwner)) return send(401, '需要所有者登录')
    const read = req.method === 'GET' || req.method === 'HEAD'
    if (req.headers['sec-fetch-site'] === 'cross-site' && !(read && (req.url === '/' ||
        (app?.enabled && (req.url === '/app/authorize' || app.paths.has(req.url)))))) return send(403, '禁止跨站访问')
    try {
      if (req.url === '/.well-known/assetlinks.json' && app?.enabled) {
        return read ? json(200, app.assetLinks) : json(405, { error: 'METHOD_NOT_ALLOWED' })
      }
      if (nativeAppRoutes.has(req.url) || req.url === appDirectory) {
        if (!app?.enabled) return json(404, { error: 'NOT_FOUND' })
        if (req.headers.origin !== undefined || req.headers.cookie !== undefined || req.headers['sec-fetch-site'] !== undefined) {
          return json(403, { error: 'NATIVE_APP_REQUEST_REQUIRED' })
        }
        if (req.url !== appDirectory) {
          if (req.method !== 'POST') return json(405, { error: 'METHOD_NOT_ALLOWED' })
          return json(200, app[nativeAppRoutes.get(req.url)](await authBody(req)))
        }
        if (!read) return json(405, { error: 'METHOD_NOT_ALLOWED' })
        app.access(req)
        const data = await load({ includeMemory: false })
        const snapshot = tasks ? await tasks.snapshot(data) : data
        // Revocation while waiting on a source cannot release a fresh snapshot.
        app.access(req)
        return json(200, { now: snapshot.now, directory: snapshot.directory, devices: snapshot.devices.map(d => ({
          id: d.id, name: d.name, platform: d.platform, status: d.status, lastSeen: d.lastSeen ?? null,
        })) })
      }
      if (browserAppRoutes.has(req.url)) {
        if (!app?.enabled) return json(404, { error: 'NOT_FOUND' })
        if (req.method !== 'POST') return json(405, { error: 'METHOD_NOT_ALLOWED' })
        if (req.headers.origin !== passkeys.rp.origin) return json(403, { error: 'BAD_ORIGIN' })
        const body = await authBody(req)
        return json(200, req.url === '/auth/app/intent' ? app.intent(body) : app.authorize(req, body))
      }
      if (authRoutes.has(req.url) && passkeys) {
        if (req.method !== 'POST') return json(405, { error: 'METHOD_NOT_ALLOWED' })
        if (req.headers.origin !== passkeys.rp.origin) return json(403, { error: 'BAD_ORIGIN' })
        const body = await authBody(req)
        const result = req.url === '/auth/passkey/options' ? await passkeys.options(req, body, proxyOwner, Boolean(tasks), pairing?.scope, Boolean(phonePairing))
          : req.url === '/auth/passkey/finish' ? await passkeys.finish(req, body, proxyOwner)
            : req.url === '/auth/change' ? passkeys.change(req, body) : passkeys.logout(req)
        return json(200, result.data, result.cookies)
      }
      if (req.url === phonePairingRoute || req.url === phonePairingRoute + '/redeem') {
        if (!phonePairing) return json(404, { error: 'NOT_FOUND' })
        if (req.method !== 'POST') return json(405, { error: 'METHOD_NOT_ALLOWED' })
        if (req.url.endsWith('/redeem')) {
          if (req.headers.origin !== undefined || req.headers.cookie !== undefined || req.headers['sec-fetch-site'] !== undefined) {
            return json(403, { error: 'NATIVE_APP_REQUEST_REQUIRED' })
          }
          const body = await authBody(req)
          if (Object.keys(body).length !== 1 || typeof body.code !== 'string') return json(400, { error: 'BAD_PHONE_PAIRING_REQUEST' })
          return json(200, { ...await phonePairing.redeem(body.code), url: phonePairing.origin })
        }
        if (req.headers.origin !== passkeys.rp.origin) return json(403, { error: 'BAD_ORIGIN' })
        passkeys.requireCsrf(req)
        const body = await authBody(req)
        if (Object.keys(body).length !== 2 || !validDeviceAlias(body.label) || !['prepare', 'issue'].includes(body.step)) {
          return json(400, { error: 'BAD_PHONE_PAIRING_REQUEST' })
        }
        const scope = { action: phonePairingAction, target: createHash('sha256').update(body.label).digest('hex') }
        if (body.step === 'prepare') return json(200, { scope })
        const actor = passkeys.consumeOperation(req, scope, 'android', undefined, true)
        try {
          const invite = await phonePairing.issue(body.label)
          if (!passkeys.current(req)) {
            passkeys.recordPairingResult(actor, 'android', false)
            return json(401, { error: 'OWNER_LOGIN_REQUIRED' })
          }
          passkeys.recordPairingResult(actor, 'android', true)
          return json(201, invite)
        } catch (error) {
          passkeys.recordPairingResult(actor, 'android', false)
          throw error
        }
      }
      const pair = pairingPath.exec(req.url)
      if (pair) {
        if (!pairing || pair[1] !== pairing.device) return json(404, { error: 'NOT_FOUND' })
        if (req.method !== 'POST') return json(405, { error: 'METHOD_NOT_ALLOWED' })
        if (req.headers.origin !== passkeys.rp.origin) return json(403, { error: 'BAD_ORIGIN' })
        passkeys.requireCsrf(req)
        const body = await authBody(req)
        if (Object.keys(body).length !== 1 || !['prepare', 'issue'].includes(body.step)) return json(400, { error: 'BAD_PAIRING_REQUEST' })
        if (body.step === 'prepare') return json(200, { scope: pairing.scope })
        const actor = passkeys.consumeOperation(req, pairing.scope, pairing.device, pairing.scope)
        let result
        try { result = pairingImage(await pairing.issue()) }
        catch (error) { passkeys.recordPairingResult(actor, pairing.device, false); throw error }
        if (!passkeys.current(req)) {
          passkeys.recordPairingResult(actor, pairing.device, false)
          return json(401, { error: 'OWNER_LOGIN_REQUIRED' })
        }
        passkeys.recordPairingResult(actor, pairing.device, true)
        return json(201, result)
      }
      if (req.url === intentRoute || req.url === executeRoute) {
        if (!tasks) return json(404, { error: 'NOT_FOUND' })
        if (req.method !== 'POST') return json(405, { error: 'METHOD_NOT_ALLOWED' })
        if (req.headers.origin !== passkeys.rp.origin) return json(403, { error: 'BAD_ORIGIN' })
        passkeys.requireCsrf(req)
        const intent = await tasks.prepare(await authBody(req))
        if (req.url === intentRoute) return json(200, { scope: intent.scope })
        const actor = passkeys.consumeOperation(req, intent.scope, intent.device)
        let result
        try { result = await tasks.apply(intent) }
        catch (error) { passkeys.recordTaskResult(actor, null); throw error }
        passkeys.recordTaskResult(actor, result.data.task.id)
        return json(result.status, result.data)
      }
      const settingsMatch = settingsPath.exec(req.url)
      if (settingsMatch || req.url === settingsIntentRoute || req.url === settingsSchemaRoute) {
        if (!tasks) return json(404, { error: 'NOT_FOUND' })
        if (read && (settingsMatch || req.url === settingsSchemaRoute)) {
          if (!passkeys.current(req)) return json(401, { error: 'OWNER_LOGIN_REQUIRED' })
          return json(200, settingsMatch ? await tasks.readSettings(settingsMatch[1]) : { fields: settingsSchema })
        }
        if (settingsMatch ? req.method !== 'PATCH' : req.url !== settingsIntentRoute || req.method !== 'POST') {
          return json(405, { error: 'METHOD_NOT_ALLOWED' })
        }
        if (req.headers.origin !== passkeys.rp.origin) return json(403, { error: 'BAD_ORIGIN' })
        passkeys.requireCsrf(req)
        const body = await authBody(req)
        if (settingsMatch) {
          const rev = /^"([a-f0-9]{64})"$/.exec(req.headers['if-match'] ?? '')?.[1]
          if (!rev) return json(428, { error: 'SETTINGS_REVISION_REQUIRED' })
          if (['action', 'deviceId', 'rev'].some(k => Object.hasOwn(body, k))) return json(400, { error: 'BAD_SETTINGS_REQUEST' })
          Object.assign(body, { deviceId: settingsMatch[1], action: settingsAction, rev })
        }
        const intent = await tasks.prepareSettings(body)
        if (!settingsMatch) return json(200, { scope: intent.scope })
        const actor = passkeys.consumeOperation(req, intent.scope, intent.device)
        let result
        try { result = await tasks.applySettings(intent) }
        catch (error) { passkeys.recordSettingsResult(actor, intent.device, false); throw error }
        passkeys.recordSettingsResult(actor, intent.device, true)
        return json(result.replayed ? 200 : 202, result)
      }
      const deviceMatch = devicePath.exec(req.url)
      if (req.url === deviceIntentRoute || deviceMatch) {
        if (!tasks) return json(404, { error: 'NOT_FOUND' })
        const preparing = !deviceMatch
        if (preparing ? req.method !== 'POST' : !['PATCH', 'DELETE'].includes(req.method)) return json(405, { error: 'METHOD_NOT_ALLOWED' })
        if (req.headers.origin !== passkeys.rp.origin) return json(403, { error: 'BAD_ORIGIN' })
        passkeys.requireCsrf(req)
        const body = await authBody(req)
        if (!preparing) {
          const match = /^"(0|[1-9][0-9]*)"$/.exec(req.headers['if-match'] ?? '')
          if (!match) return json(428, { error: 'DEVICE_REVISION_REQUIRED' })
          if (['deviceId', 'action', 'revision'].some(key => Object.hasOwn(body, key))) return json(400, { error: 'BAD_DEVICE_REQUEST' })
          Object.assign(body, { deviceId: deviceMatch[1], revision: Number(match[1]),
            action: req.method === 'PATCH' ? 'device.alias' : 'device.revoke' })
        }
        const intent = await tasks.prepareDevice(body)
        if (preparing) return json(200, { scope: intent.scope })
        const actor = passkeys.consumeOperation(req, intent.scope, intent.device)
        let result
        try { result = await tasks.applyDevice(intent) }
        catch (error) { passkeys.recordDeviceResult(actor, intent.device, false); throw error }
        passkeys.recordDeviceResult(actor, intent.device, true)
        return json(result.status, result.data)
      }
      if (!read) return send(405, '页面只提供读取')
      const session = passkeys?.current(req)
      if (req.url === '/auth/session') return json(200, passkeys ? passkeys.summary(session, proxyOwner) : { mode: 'proxy', authenticated: true })
      if (req.url === '/api/v1/snapshot') {
        if (passkeys && !session) return json(401, { error: 'OWNER_LOGIN_REQUIRED' })
        const data = await load()
        const snapshot = tasks ? await tasks.snapshot(data) : data
        if (passkeys && !passkeys.current(req)) return json(401, { error: 'OWNER_LOGIN_REQUIRED' })
        return json(200, { ...snapshot, ...(phonePairing ? { phoneTaskPairing: true } : {}),
          ...(pairing ? { devices: snapshot.devices.map(device =>
            (device.id === pairing.device ? { ...device, sessionPairing: true } : device)) } : {}) })
      }
      // Anonymous passkey clients receive only this static login shell.
      const file = staticFiles.get(req.url)
      return file ? send(200, file[1], file[0]) : send(404, '页面不存在')
    } catch (error) {
      return json(error.status || 503, { error: error.code && error.status ? error.code : 'OWNER_CONSOLE_UNAVAILABLE',
        ...(Number.isSafeInteger(error.currentRev) || settingsRev(error.currentRev) ? { currentRev: error.currentRev } : {}) })
    }
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [config, socket] = process.argv.slice(2)
  if (!config?.startsWith('/')) throw new Error('provide an absolute owner console config path')
  const { owner, authority, heartbeatDir, stateDir, devices, taskSocket, memoryAuthority, sessionPairing, phoneTaskOrigin, passkeys: auth } = JSON.parse(await readFile(config, 'utf8'))
  if (['--bootstrap', '--issue-recovery', '--recover'].includes(socket)) {
    if (!auth || auth.file === ':memory:') throw new Error('configure a private persistent passkey database first')
    process.umask(0o077)
    const passkeys = openPasskeys(auth)
    try {
      const code = socket === '--bootstrap' ? passkeys.bootstrap()
        : socket === '--issue-recovery' ? passkeys.issueRecovery() : passkeys.recover(readFileSync(0, 'utf8').trim())
      process.stdout.write(code + '\n')
    } finally { passkeys.close() }
    process.exit(0)
  }
  if (!socket?.startsWith('/run/') || !socket.endsWith('.sock')) throw new Error('provide a private unix socket in /run')
  if (!heartbeatDir?.startsWith('/') || !stateDir?.startsWith('/')) throw new Error('data paths must be absolute')
  const policy = devicePolicy(devices)
  if (sessionPairing !== undefined && (!auth || typeof sessionPairing !== 'string' ||
      !policy.some(device => device.id === sessionPairing && device.platform === 'linux' && device.local))) {
    throw new Error('sessionPairing requires passkeys and the explicitly configured local Linux device')
  }
  if (auth?.file === ':memory:') throw new Error('production passkeys require a persistent database')
  // Keep new database sidecars private. Only the socket is shared with nginx.
  process.umask(0o077)
  const passkeys = auth ? openPasskeys(auth) : null
  if (taskSocket !== undefined && (taskSocket !== OWNER_TASK_SOCKET || !passkeys)) throw new Error('taskSocket requires the dedicated authority socket and passkeys')
  const bridge = taskSocket ? connectOwnerTaskAuthority(taskSocket) : null
  if (memoryAuthority !== undefined && (typeof memoryAuthority !== 'boolean' || (memoryAuthority && !bridge))) {
    throw new Error('memoryAuthority requires the private authority socket and passkeys')
  }
  if (phoneTaskOrigin !== undefined && !bridge) throw new Error('phoneTaskOrigin requires the authority socket and passkeys')
  const phonePairing = phoneTaskOrigin === undefined ? null : { origin: consoleOrigin(phoneTaskOrigin).origin,
    issue: bridge.issuePhonePairing, redeem: bridge.redeemPhonePairing }
  const tasks = bridge ? ownerTasks({ policy, bridge, allowPhonePairing: Boolean(phonePairing) }) : null
  const load = ({ includeMemory } = {}) => makeSnapshot({ policy, heartbeatDir, stateDir, includeMemory,
    loadMemory: memoryAuthority ? bridge.memory : undefined })
  const pairing = sessionPairing && ownerPairing(sessionPairing, connectPairingIssuer(PAIRING_SOCKET))
  const server = await ownerConsole({ owner, authority, passkeys, tasks, load, pairing, phonePairing })
  server.on('close', () => passkeys?.close())
  server.listen(socket, async () => { await chmod(socket, 0o660) })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close())
}
