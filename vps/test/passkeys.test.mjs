import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { ownerConsole } from '../src/control/owner.mjs'
import { openPasskeys } from '../src/control/passkeys.mjs'
import { ownerPairing } from '../src/control/pairing.mjs'
import { ownerTasks } from '../src/control/owner-tasks.mjs'
import { devicePolicy } from '../src/control/snapshot.mjs'
import { ownerTaskAuthority, connectOwnerTaskAuthority, listenOwnerTaskAuthority } from '../src/dispatch/owner-bridge.mjs'
import { openTaskStore } from '../src/dispatch/collab-tasks.mjs'
import { makeTaskAgent } from '../src/dispatch/collab-agent.mjs'
import { makeTaskHttp } from '../src/dispatch/collab-task-http.mjs'
import { openLocalSettings } from '../src/dispatch/collab-settings-local.mjs'

const host = 'console.example.invalid'
const origin = 'https://' + host
const sha = data => createHash('sha256').update(data).digest()
const encoded = bytes => Buffer.from(bytes).toString('base64url')

// Build authentic WebAuthn wire messages with a disposable ES256 key. The
// production verifier still checks CBOR, RP hash, UV, signature and counters.
function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]))
  const id = randomBytes(32)
  let user, counter = 0
  function data(challenge, type, overrides) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...overrides }))
  }
  function fields(response) { return { id: encoded(id), rawId: encoded(id), type: 'public-key', clientExtensionResults: {}, response } }
  return {
    register(options, { flags = 0x45, ...client } = {}) {
      user = options.user.id
      const authData = Buffer.concat([sha(host), Buffer.from([flags]), Buffer.alloc(20), Buffer.from([0, id.length]), id, cose])
      return fields({ clientDataJSON: encoded(data(options.challenge, 'webauthn.create', client)), attestationObject: encoded(isoCBOR.encode(new Map([
        ['fmt', 'none'], ['attStmt', new Map()], ['authData', authData],
      ]))) })
    },
    authenticate(options, { flags = 5, signCount, userHandle = user, ...client } = {}) {
      const ticks = Buffer.alloc(4)
      ticks.writeUInt32BE(signCount ?? ++counter)
      const authData = Buffer.concat([sha(host), Buffer.from([flags]), ticks])
      const clientData = data(options.challenge, 'webauthn.get', client)
      const signature = sign('sha256', Buffer.concat([authData, sha(clientData)]), privateKey)
      return fields({ clientDataJSON: encoded(clientData), authenticatorData: encoded(authData), signature: encoded(signature), userHandle })
    },
  }
}

async function fixture(t, installTasks, overrides = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'we-passkey-test-'))
  const file = join(tmp, 'auth.sqlite')
  let time = Date.UTC(2026, 1, 1)
  const opts = { origin, file, clock: () => time, ...overrides }
  const harness = await installTasks?.({ tmp, clock: opts.clock })
  let store = openPasskeys(opts), server, port, reads = 0
  async function start() {
    server = await ownerConsole({ owner: 'only-owner', authority: host, passkeys: store, tasks: harness?.tasks, pairing: harness?.pairing,
      phonePairing: harness?.phonePairing,
      load: async () => { reads++; return harness?.view ?? { private: true } } })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    port = server.address().port
  }
  async function stop() { await new Promise(resolve => server.close(resolve)); store.close() }
  await start()
  t.after(async () => { await stop(); await harness?.stop?.(); await rm(tmp, { recursive: true, force: true }) })
  function client() {
    const jar = new Map()
    let csrf
    async function http(path, { body, headers: extra, method, inherit = true, save = true, native = false } = {}) {
      const post = body !== undefined
      const bytes = post ? JSON.stringify(body) : undefined
      const headers = { host, ...(post ? { ...(native ? {} : { origin }), 'content-type': 'application/json', 'content-length': Buffer.byteLength(bytes) } : {}),
        ...(inherit ? { cookie: [...jar].map(([n, v]) => `${n}=${v}`).join('; '), 'x-we-csrf': csrf ?? '' } : {}), ...extra }
      return await new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method: method ?? (post ? 'POST' : 'GET'), headers }, res => {
          const chunks = []
          res.on('data', data => chunks.push(data))
          res.on('error', reject)
          res.on('end', () => {
            if (save) for (const line of res.headers['set-cookie'] || []) {
              const match = /^([^=]+)=([^;]*)/.exec(line)
              if (match[2]) jar.set(match[1], match[2])
              else jar.delete(match[1])
            }
            const text = Buffer.concat(chunks).toString()
            resolve({ status: res.statusCode, text, cookies: res.headers['set-cookie'] || [], json: () => JSON.parse(text) })
          })
        })
        req.on('error', reject)
        req.end(bytes)
      })
    }
    const getSession = async () => { const data = (await http('/auth/session')).json(); csrf = data.csrf; return data }
    const options = (body, headers) => http('/auth/passkey/options', { body, headers })
    const finish = (challenge, signed, headers) => http('/auth/passkey/finish', { body: { id: challenge.id, response: signed }, headers })
    async function ceremony(mode, key, args = {}, headers) {
      const response = await options({ ...args, mode }, headers)
      assert.equal(response.status, 200, response.text)
      const selected = response.json()
      const signed = mode === 'bootstrap' || mode === 'add' ? key.register(selected.publicKey) : key.authenticate(selected.publicKey)
      const final = await finish(selected, signed, headers)
      assert.equal(final.status, 200, final.text)
      await getSession()
      return final
    }
    return { jar, http, getSession, options, finish, ceremony }
  }
  return { client, harness, get store() { return store }, file, get reads() { return reads }, advance: delta => { time += delta },
    async reopen() { await stop(); store = openPasskeys(opts); await start() } }
}

const owner = { 'x-world-eye-owner': 'only-owner' }
const snapshot = '/api/v1/snapshot'
const expectError = (response, code, error) => {
  assert.equal(response.status, code, response.text)
  assert.equal(response.json().error, error)
}

test('owner pairs a phone once, the Android identity stays scoped, and disconnect cancels pending work', async t => {
  const f = await fixture(t, async ({ tmp, clock }) => {
    const authority = openTaskStore(join(tmp, 'tasks.sqlite'), { clock })
    const socket = join(tmp, 'phone.sock')
    const server = ownerTaskAuthority(authority)
    await new Promise(resolve => server.listen(socket, resolve))
    const bridge = connectOwnerTaskAuthority(socket)
    const policy = devicePolicy([{ id: 'mac', name: 'Mac', platform: 'darwin', dispatch: { agentId: 'mac' } }])
    const handler = makeTaskHttp({ store: () => authority })
    const agent = createServer((req, res) => handler(req, res, req.url))
    await new Promise(resolve => agent.listen(0, '127.0.0.1', resolve))
    return { authority, agent, tasks: ownerTasks({ policy, bridge, allowPhonePairing: true }),
      phonePairing: { origin: 'https://tasks.example.invalid', issue: bridge.issuePhonePairing, redeem: bridge.redeemPhonePairing },
      view: { devices: [{ id: 'mac', name: 'Mac', platform: 'darwin' }] },
      async stop() {
        await Promise.all([server, agent].map(listener => new Promise(resolve => listener.close(resolve))))
        authority.close()
      },
    }
  })
  const browser = f.client(), app = f.client(), key = authenticator()
  const route = '/we/v1/phone-pairing'
  const label = '华为测试机'
  const form = (step, name = label) => ({ body: { step, label: name } })
  const redeem = code => app.http(route + '/redeem', { inherit: false, native: true, body: { code } })
  expectError(await browser.http(route, form('prepare')), 401, 'OWNER_LOGIN_REQUIRED')
  await browser.ceremony('bootstrap', key, { code: f.store.bootstrap() }, owner)
  expectError(await browser.http(route, { ...form('prepare'), headers: { 'x-we-csrf': 'wrong' } }), 403, 'BAD_CSRF')
  expectError(await browser.http(route, form('issue')), 409, 'PASSKEY_RECHECK_REQUIRED')
  const { scope } = (await browser.http(route, form('prepare'))).json()
  await browser.ceremony('step-up', key, scope)
  expectError(await browser.http(route, form('issue', 'different device')), 409, 'PASSKEY_RECHECK_REQUIRED')
  const issued = await browser.http(route, form('issue'))
  assert.equal(issued.status, 201, issued.text)
  const { code } = issued.json()
  assert.match(code, /^[2-9A-HJ-NP-Z]{16}$/)
  expectError(await browser.http(route + '/redeem', { body: { code } }), 403, 'NATIVE_APP_REQUEST_REQUIRED')
  const concurrent = await Promise.all([redeem(code), redeem(code)])
  assert.deepEqual(concurrent.map(res => res.status).sort(), [200, 410])
  const { id, token, authorityId, url } = concurrent.find(res => res.status === 200).json()
  assert.equal(url, 'https://tasks.example.invalid')
  assert.match(id, /^android-[a-f0-9]{24}$/)
  const view = async () => (await browser.http(snapshot)).json().devices.find(d => d.id === id)
  const offline = await view()
  assert.equal(offline.name, label)
  assert.equal(offline.dispatch.online, false)
  assert.ok(!(await browser.http(snapshot)).text.includes(token))
  const call = async (action, fields) => fetch('http://127.0.0.1:' + f.harness.agent.address().port + '/.dsh-mesh/v1/agent/' + action, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-we-device': id, 'content-type': 'application/json' },
    body: JSON.stringify({ ...fields, authorityId }),
  })
  assert.equal((await call('claim', { platform: 'darwin' })).status, 403)
  assert.equal((await call('claim', { platform: 'android', recipes: ['system-info', 'workspace-inventory'] })).status, 200)
  const current = await view()
  assert.deepEqual(current.dispatch.recipes, ['system-info'])
  const task = { action: 'task.dispatch', authorityId, deviceId: id, idempotencyKey: randomUUID(), kind: 'recipe',
    title: 'Android read-only version', recipe: 'system-info', generation: current.dispatch.generation }
  const review = await browser.http('/api/v1/tasks/intent', { body: task })
  assert.equal(review.status, 200, review.text)
  await browser.ceremony('step-up', key, review.json().scope)
  const queued = await browser.http('/api/v1/tasks/execute', { body: task })
  assert.equal(queued.status, 201, queued.text)
  const taskId = queued.json().task.id
  assert.equal((await call('disconnect-phone', {})).status, 200)
  assert.equal((await call('claim', { platform: 'android' })).status, 401)
  assert.equal((await view()).identity.revoked, true)
  assert.equal(f.harness.authority.read(taskId).status, 'cancelled')
  await browser.ceremony('step-up', key, scope)
  const expired = (await browser.http(route, form('issue'))).json().code
  f.advance(180_000)
  expectError(await redeem(expired), 410, 'PHONE_PAIRING_EXPIRED')
})

test('the VPS pairing page binds the single-use passkey check to its device and does not return a code after logout', async t => {
  const qr = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg=='
  let calls = 0, wait
  const f = await fixture(t, async () => ({
    view: { devices: [{ id: 'server' }, { id: 'mac' }] },
    pairing: ownerPairing('server', async () => {
      calls++
      if (wait) { wait.started.resolve(); await wait.finish.promise }
      return { qr, expires: Date.now() + 200_000, hidden: 'must-not-escape' }
    }),
  }))
  const browser = f.client(), key = authenticator()
  const endpoint = '/we/v1/devices/server/pairing'
  const prepare = { body: { step: 'prepare' } }
  const issue = { body: { step: 'issue' } }
  expectError(await browser.http(endpoint, { ...prepare, headers: owner }), 401, 'OWNER_LOGIN_REQUIRED')
  await browser.ceremony('bootstrap', key, { code: f.store.bootstrap() }, owner)
  assert.deepEqual((await browser.http(snapshot)).json().devices, [{ id: 'server', sessionPairing: true }, { id: 'mac' }])
  expectError(await browser.http(endpoint, { ...prepare, headers: { origin: 'https://foreign.example' } }), 403, 'BAD_ORIGIN')
  expectError(await browser.http('/we/v1/devices/mac/pairing', prepare), 404, 'NOT_FOUND')
  expectError(await browser.http(endpoint, { body: { step: 'issue', socket: '/tmp/not-allowed' } }), 400, 'BAD_PAIRING_REQUEST')
  expectError(await browser.http(endpoint, issue), 409, 'PASSKEY_RECHECK_REQUIRED')
  const prepared = await browser.http(endpoint, prepare)
  assert.equal(prepared.status, 200)
  const { scope } = prepared.json()
  expectError(await browser.options({ mode: 'step-up', action: scope.action, target: 'f'.repeat(64) }), 400, 'BAD_SCOPE')
  await browser.ceremony('step-up', key, scope)
  const result = await browser.http(endpoint, issue)
  assert.equal(result.status, 201)
  assert.deepEqual(Object.keys(result.json()).sort(), ['expires', 'qr'])
  assert.equal(result.json().qr, qr)
  expectError(await browser.http(endpoint, issue), 409, 'PASSKEY_RECHECK_REQUIRED')
  assert.equal(calls, 1)
  assert.ok((await browser.getSession()).audit.some(entry => entry.event === 'pairing.issued' && entry.target === 'server'))
  await browser.ceremony('step-up', key, scope)
  wait = { started: Promise.withResolvers(), finish: Promise.withResolvers() }
  const pending = browser.http(endpoint, issue)
  await wait.started.promise
  const logout = await browser.http('/auth/logout', { body: {} })
  wait.finish.resolve()
  assert.equal(logout.status, 200)
  expectError(await pending, 401, 'OWNER_LOGIN_REQUIRED')
  assert.equal(calls, 2)
})

test('Android App Link consent, PKCE, scope, expiry, rotating refresh, and owner revocation use live HTTP', async t => {
  const id = 'org.example.worldeye', devId = 'org.example.worldeye.dev'
  const fingerprint = Array(32).fill('B1').join(':')
  const fixtures = [{ packageId: id, label: 'World Eye', path: '/app/return', fingerprints: [fingerprint] },
    { packageId: devId, label: 'World Eye Trial', path: '/app/return-dev', fingerprints: [fingerprint] }]
  const f = await fixture(t, async () => ({ view: { now: 1, directory: 'ok', brain: { private: true }, private: true,
    devices: [{ id: 'desk', name: 'Test Mac', platform: 'darwin', status: 'unknown', evidence: ['should-not-escape'] }] } }),
  { androidClients: fixtures })
  const browser = f.client(), native = f.client(), key = authenticator()
  const boot = f.store.bootstrap()
  const call = (action, body, headers) => native.http('/we/v1/auth/app/' + action, { body, headers, native: true, inherit: false })
  const read = (accessToken, path = '/we/v1/app/devices') => native.http(path, { inherit: false,
    headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {} })
  const verifier = encoded(randomBytes(32)), state = encoded(randomBytes(32))
  const payload = { clientId: id, method: 'S256', challenge: encoded(sha(verifier)), state }
  const start = async () => {
    const result = await call('start', payload)
    assert.equal(result.status, 200, result.text)
    const url = new URL(result.json().authorizationUrl)
    assert.equal(url.origin, origin)
    assert.equal(url.pathname, '/app/authorize')
    assert.equal(url.search, '')
    return url.hash.slice(1)
  }
  const approve = async request => {
    const result = await browser.http('/auth/app/authorize', { body: { request } })
    assert.equal(result.status, 200, result.text)
    const url = new URL(result.json().returnUrl)
    assert.equal(url.origin, origin)
    assert.equal(url.pathname, '/app/return')
    assert.equal(url.search, '')
    const params = new URLSearchParams(url.hash.slice(1))
    assert.equal(params.get('state'), state)
    return { clientId: id, code: params.get('code'), verifier, state }
  }
  assert.equal((await native.http('/.well-known/assetlinks.json', { inherit: false })).json()[1].target.package_name, devId)
  expectError(await read(), 401, 'APP_SESSION_REQUIRED')
  expectError(await call('start', { ...payload, redirect: 'https://elsewhere.example' }), 400, 'BAD_APP_REQUEST')
  expectError(await call('start', { ...payload, method: 'plain' }), 400, 'BAD_APP_REQUEST')
  expectError(await call('start', payload, { origin }), 403, 'NATIVE_APP_REQUEST_REQUIRED')
  const request = await start()
  expectError(await browser.http('/auth/app/authorize', { body: { request } }), 401, 'OWNER_LOGIN_REQUIRED')
  await browser.ceremony('bootstrap', key, { code: boot }, owner)
  const label = await browser.http('/auth/app/intent', { body: { request } })
  assert.deepEqual(label.json(), { label: 'World Eye', scopes: ['devices.read'] })
  expectError(await browser.http('/auth/app/authorize', { body: { request }, headers: { 'x-we-csrf': 'wrong' } }), 403, 'BAD_CSRF')
  const redeem = await approve(request)
  expectError(await browser.http('/auth/app/authorize', { body: { request } }), 410, 'APP_REQUEST_EXPIRED')
  for (const wrong of [{ verifier: encoded(randomBytes(32)) }, { state: encoded(randomBytes(32)) }, { clientId: devId }]) {
    expectError(await call('exchange', { ...redeem, ...wrong }), 401, 'APP_CODE_REJECTED')
  }
  const parallel = await Promise.all([call('exchange', redeem), call('exchange', redeem)])
  assert.deepEqual(parallel.map(result => result.status).sort(), [200, 401])
  const session = parallel.find(result => result.status === 200).json()
  assert.deepEqual(session.scopes, ['devices.read'])
  assert.equal(session.audience, origin)
  assert.equal((await browser.getSession()).sessions.find(row => row.id === session.sessionId).kind, 'app')
  assert.deepEqual((await read(session.accessToken)).json(), { now: 1, directory: 'ok',
    devices: [{ id: 'desk', name: 'Test Mac', platform: 'darwin', status: 'unknown', lastSeen: null }] })
  assert.equal((await read(session.accessToken, snapshot)).status, 401)
  assert.equal((await read(session.accessToken, '/auth/session')).json().authenticated, false)
  expectError(await call('refresh', { clientId: devId, refreshToken: session.refreshToken }), 401, 'APP_SESSION_REQUIRED')
  f.advance(10 * 60_000)
  expectError(await read(session.accessToken), 401, 'APP_SESSION_REQUIRED')
  await f.reopen()
  const rotated = (await call('refresh', { clientId: id, refreshToken: session.refreshToken })).json()
  assert.equal(rotated.expiresAt, session.expiresAt)
  assert.equal((await read(rotated.accessToken)).status, 200)
  expectError(await call('refresh', { clientId: id, refreshToken: session.refreshToken }), 401, 'APP_SESSION_REQUIRED')
  expectError(await read(rotated.accessToken), 401, 'APP_SESSION_REQUIRED')
  expectError(await call('refresh', { clientId: id, refreshToken: rotated.refreshToken }), 401, 'APP_SESSION_REQUIRED')
  const active = (await call('exchange', await approve(await start()))).json()
  const scope = { action: 'session.revoke', target: active.sessionId }
  expectError(await browser.http('/auth/change', { body: scope }), 409, 'PASSKEY_RECHECK_REQUIRED')
  await browser.ceremony('step-up', key, scope)
  assert.equal((await browser.http('/auth/change', { body: scope })).status, 200)
  expectError(await read(active.accessToken), 401, 'APP_SESSION_REQUIRED')
  const expired = await approve(await start())
  f.advance(60_001)
  expectError(await call('exchange', expired), 401, 'APP_CODE_REJECTED')
  const recovered = (await call('exchange', await approve(await start()))).json()
  const recovery = f.store.issueRecovery()
  f.store.recover(recovery)
  expectError(await read(recovered.accessToken), 401, 'APP_SESSION_REQUIRED')
})

test('real passkey registration, signature and controls cannot leak through proxy headers or stale browser flows', async t => {
  const f = await fixture(t)
  const ownerBrowser = f.client(), secondBrowser = f.client(), key = authenticator()
  const boot = f.store.bootstrap()
  assert.equal((await ownerBrowser.http('/')).status, 200, 'only the generic login shell is public')
  assert.equal((await ownerBrowser.http(snapshot, { headers: owner })).status, 401)
  assert.equal(f.reads, 0)
  assert.equal((await ownerBrowser.getSession()).bootstrap, false)
  expectError(await ownerBrowser.options({ mode: 'bootstrap', code: boot }), 403, 'BOOTSTRAP_UNAVAILABLE')
  expectError(await ownerBrowser.options({ mode: 'bootstrap', code: boot }, { ...owner, origin: 'https://elsewhere.example' }), 403, 'BAD_ORIGIN')
  const prepare = (await ownerBrowser.options({ mode: 'bootstrap', code: boot }, owner)).json()
  const signed = key.register(prepare.publicKey)
  expectError(await secondBrowser.finish(prepare, signed, owner), 400, 'STALE_CHALLENGE')
  const added = await ownerBrowser.finish(prepare, signed, owner)
  assert.equal(added.status, 200, added.text)
  const sessionCookie = added.cookies.find(c => c.startsWith('__Host-we='))
  assert.match(sessionCookie, /Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=7776000$/)
  const state = await ownerBrowser.getSession()
  assert.equal(state.credentials.length, 1)
  assert.equal(state.sessions.length, 1)
  assert.doesNotMatch(JSON.stringify(state), new RegExp(boot))
  expectError(await ownerBrowser.finish(prepare, signed, owner), 400, 'STALE_CHALLENGE')
  expectError(await ownerBrowser.options({ mode: 'bootstrap', code: boot }, owner), 403, 'BOOTSTRAP_UNAVAILABLE')
  assert.equal((await ownerBrowser.http(snapshot)).status, 200)

  for (const overrides of [{ flags: 1 }, { origin: 'https://elsewhere.example' }, { crossOrigin: true }, { userHandle: 'another-user' }]) {
    const start = (await secondBrowser.options({ mode: 'login' })).json()
    assert.equal(start.publicKey.userVerification, 'required')
    expectError(await secondBrowser.finish(start, key.authenticate(start.publicKey, overrides)), 401, 'PASSKEY_REJECTED')
    assert.equal((await secondBrowser.http(snapshot)).status, 401)
  }
  const expired = (await secondBrowser.options({ mode: 'login' })).json()
  f.advance(120_000)
  expectError(await secondBrowser.finish(expired, key.authenticate(expired.publicKey)), 400, 'STALE_CHALLENGE')
  await secondBrowser.ceremony('login', key)
  const rollback = (await f.client().options({ mode: 'login' })).json()
  assert.ok(rollback.id)
  const rollbackBrowser = f.client()
  const challenged = (await rollbackBrowser.options({ mode: 'login' })).json()
  expectError(await rollbackBrowser.finish(challenged, key.authenticate(challenged.publicKey, { signCount: 1 })), 401, 'PASSKEY_REJECTED')
  assert.ok((await ownerBrowser.getSession()).audit.some(row => row.event === 'counter-rejected'))

  const firstState = await ownerBrowser.getSession()
  const other = firstState.sessions.find(s => !s.current)
  const scope = { action: 'session.revoke', target: other.id }
  expectError(await ownerBrowser.http('/auth/change', { body: scope, headers: { 'x-we-csrf': 'wrong' } }), 403, 'BAD_CSRF')
  expectError(await ownerBrowser.http('/auth/change', { body: scope }), 409, 'PASSKEY_RECHECK_REQUIRED')
  const previous = ownerBrowser.jar.get('__Host-we')
  await ownerBrowser.ceremony('step-up', key, scope)
  assert.notEqual(ownerBrowser.jar.get('__Host-we'), previous)
  assert.equal((await ownerBrowser.getSession()).expiresAt, firstState.expiresAt)
  assert.equal((await ownerBrowser.http(snapshot, { inherit: false, headers: { cookie: `__Host-we=${previous}` } })).status, 401)
  expectError(await ownerBrowser.http('/auth/change', { body: { ...scope, target: firstState.sessions.find(s => s.current).id } }), 409, 'PASSKEY_RECHECK_REQUIRED')
  f.advance(15 * 60_000)
  expectError(await ownerBrowser.http('/auth/change', { body: scope }), 409, 'PASSKEY_RECHECK_REQUIRED')
  await ownerBrowser.ceremony('step-up', key, scope)
  assert.equal((await ownerBrowser.http('/auth/change', { body: scope })).status, 200)
  expectError(await ownerBrowser.http('/auth/change', { body: scope }), 409, 'PASSKEY_RECHECK_REQUIRED')
  assert.equal((await secondBrowser.http(snapshot)).status, 401, 'revoke takes immediate effect for that session')
  await f.reopen()
  assert.equal((await ownerBrowser.http(snapshot)).status, 200, 'only the current session survives restart')
  assert.equal((await secondBrowser.http(snapshot)).status, 401)
  assert.equal((await ownerBrowser.http('/auth/logout', { body: {} })).status, 200)
  assert.equal((await ownerBrowser.http(snapshot)).status, 401)
  assert.throws(() => openPasskeys({ file: f.file, origin: 'https://other.example.invalid' }), /different HTTPS origin/)
})

test('backup keys, last-key protection, 90-day expiry and one-use offline recovery', async t => {
  const f = await fixture(t)
  const a = f.client(), b = f.client(), first = authenticator(), second = authenticator()
  await a.ceremony('bootstrap', first, { code: f.store.bootstrap() }, owner)
  const keyA = (await a.getSession()).credentials[0]
  const remove = { action: 'credential.remove', target: keyA.id }
  const add = { action: 'credential.add', target: '' }
  await a.ceremony('step-up', first, remove)
  expectError(await a.http('/auth/change', { body: remove }), 409, 'LAST_PASSKEY')
  expectError(await a.options({ mode: 'add' }), 409, 'PASSKEY_RECHECK_REQUIRED')
  await a.ceremony('step-up', first, add)
  await a.ceremony('add', second)
  assert.equal((await a.getSession()).credentials.length, 2)
  expectError(await a.options({ mode: 'add' }), 409, 'PASSKEY_RECHECK_REQUIRED')
  await b.ceremony('login', second)
  await b.ceremony('step-up', second, remove)
  assert.equal((await b.http('/auth/change', { body: remove })).status, 200)
  assert.equal((await a.http(snapshot)).status, 401)
  const recovery = f.store.issueRecovery()
  assert.throws(() => f.store.recover('bad'), /recovery code rejected/)
  const boot = f.store.recover(recovery)
  assert.throws(() => f.store.recover(recovery), /recovery code rejected/)
  assert.equal((await b.http(snapshot)).status, 401)
  await a.ceremony('bootstrap', authenticator(), { code: boot }, owner)
  assert.equal((await a.getSession()).credentials.length, 1)
  await f.reopen()
  assert.equal((await a.http(snapshot)).status, 200)
  f.advance(90 * 86_400_000)
  assert.equal((await a.http(snapshot)).status, 401)
})

test('browser dispatch and cancel use an exact one-use passkey intent, the existing agent and the same persisted receipt', async t => {
  const close = server => new Promise(resolve => server.close(resolve))
  const f = await fixture(t, async ({ tmp, clock }) => {
    const authority = openTaskStore(join(tmp, 'tasks.sqlite'), { clock })
    const agentKeys = authority.enroll({ id: 'test-vps', label: 'Same label' })
    const otherKeys = authority.enroll({ id: 'other-vps', label: 'Same label' })
    const policy = devicePolicy([
      { id: 'target-a', name: 'Same label', platform: 'linux', dispatch: { agentId: 'test-vps', recipes: ['system-info'] } },
      { id: 'target-b', name: 'Same label', platform: 'linux', dispatch: { agentId: 'other-vps' } },
      { id: 'unbound', name: 'Unbound', platform: 'linux' },
    ])
    const socket = join(tmp, 'w.sock')
    const privateListener = ownerTaskAuthority(authority)
    const gid = process.getgid() || 65534
    await chown(tmp, -1, gid)
    await chmod(tmp, 0o755)
    await assert.rejects(listenOwnerTaskAuthority(privateListener, socket, gid), /restricted/)
    await chmod(tmp, 0o750)
    await listenOwnerTaskAuthority(privateListener, socket, gid)
    const unix = await lstat(socket)
    assert.equal(unix.mode & 0o777, 0o660)
    assert.equal(unix.gid, gid)
    const bridge = connectOwnerTaskAuthority(socket)
    const handler = makeTaskHttp({ store: () => authority })
    const agentHttp = createServer((req, res) => handler(req, res, req.url))
    await new Promise(resolve => agentHttp.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + agentHttp.address().port
    const agent = makeTaskAgent({ ...agentKeys, url, authorityId: authority.authorityId,
      recipes: { 'system-info': true, 'workspace-inventory': tmp } }, { outbox: join(tmp, 'outbox'), os: 'linux' })
    const second = makeTaskAgent({ ...otherKeys, url, authorityId: authority.authorityId }, { outbox: join(tmp, 'outbox-b'), os: 'linux' })
    assert.deepEqual(await agent.step(), { idle: true })
    assert.deepEqual(await second.step(), { idle: true })
    // A known but unbound device must not leak its tasks or capabilities into the web view.
    authority.enroll({ id: 'elsewhere', label: 'Not mapped' })
    authority.submit({ idempotencyKey: randomUUID(), kind: 'echo', target: 'elsewhere', title: 'unmapped-secret', input: { message: 'x' } })
    return {
      authority, agent, second, privateListener, agentKeys,
      tasks: ownerTasks({ policy, bridge }),
      view: { devices: policy.map(({ id, name, platform }) => ({ id, name, platform })), tasks: null },
      async stop() {
        if (privateListener.listening) await close(privateListener)
        await close(agentHttp)
        authority.close()
      },
    }
  })
  const { authority, agent, second, privateListener, agentKeys } = f.harness
  const browser = f.client(), otherBrowser = f.client(), key = authenticator()
  const intent = '/api/v1/tasks/intent', execute = '/api/v1/tasks/execute'
  expectError(await browser.http(intent, { body: {}, headers: owner }), 401, 'OWNER_LOGIN_REQUIRED')
  expectError(await browser.http(execute, { body: {}, headers: owner }), 401, 'OWNER_LOGIN_REQUIRED')
  assert.equal(f.reads, 0)
  await browser.ceremony('bootstrap', key, { code: f.store.bootstrap() }, owner)
  await otherBrowser.ceremony('login', key)
  const initial = await browser.http(snapshot)
  const data = initial.json()
  assert.doesNotMatch(initial.text, /unmapped-secret|test-vps|other-vps|workspace-inventory/)
  assert.ok(!initial.text.includes(agentKeys.token))
  assert.deepEqual(data.devices[0].dispatch.recipes, ['system-info'])
  assert.equal(data.devices[0].dispatch.online, true)
  assert.equal(data.devices[2].dispatch, null)
  const make = fields => ({
    action: 'task.dispatch', authorityId: data.devices[0].dispatch.authorityId, deviceId: 'target-a', idempotencyKey: randomUUID(),
    generation: data.devices[0].dispatch.generation,
    kind: 'echo', title: 'Read back this text', message: '跨端回显: receipt stays the same', ...fields,
  })
  const dispatch = make()
  const post = (path, body, headers) => browser.http(path, { body, headers })
  const confirm = async body => {
    const prepared = await post(intent, body)
    assert.equal(prepared.status, 200, prepared.text)
    return browser.ceremony('step-up', key, prepared.json().scope)
  }
  expectError(await post(intent, dispatch, { origin: 'https://elsewhere.example' }), 403, 'BAD_ORIGIN')
  expectError(await post(intent, dispatch, { 'x-we-csrf': 'wrong' }), 403, 'BAD_CSRF')
  expectError(await post(intent, { ...dispatch, target: 'other-vps' }), 400, 'BAD_TASK_REQUEST')
  expectError(await post(intent, { ...dispatch, deviceId: 'unbound' }), 404, 'DEVICE_NOT_AVAILABLE')
  const recipe = make({ kind: 'recipe', recipe: 'workspace-inventory' })
  delete recipe.message
  expectError(await post(intent, recipe), 403, 'RECIPE_NOT_ALLOWED')
  expectError(await post(execute, dispatch), 409, 'PASSKEY_RECHECK_REQUIRED')
  await confirm(dispatch)
  expectError(await post(execute, { ...dispatch, message: 'changed' }), 409, 'PASSKEY_RECHECK_REQUIRED')
  expectError(await post(execute, { ...dispatch, deviceId: 'target-b' }), 409, 'PASSKEY_RECHECK_REQUIRED')
  expectError(await otherBrowser.http(execute, { body: dispatch }), 409, 'PASSKEY_RECHECK_REQUIRED')
  const paired = await Promise.all([post(execute, dispatch), post(execute, dispatch)])
  assert.deepEqual(paired.map(r => r.status).sort(), [201, 409])
  const receipt = paired.find(r => r.status === 201).json()
  assert.equal(receipt.created, true)
  assert.equal(receipt.task.status, 'queued')
  assert.equal(receipt.task.target, 'target-a')
  const taskId = receipt.task.id
  assert.deepEqual(await second.step(), { idle: true }, 'same label is not a binding')
  assert.deepEqual(await agent.step(), { done: taskId })
  const completed = (await browser.http(snapshot)).json().devices[0].tasks
  assert.deepEqual(completed.map(t => [t.id, t.status, t.result]), [[taskId, 'done', dispatch.message]])
  await confirm(dispatch)
  const retry = await post(execute, dispatch)
  assert.equal(retry.status, 200)
  assert.equal(retry.json().task.id, taskId)
  const different = { ...dispatch, title: 'different title' }
  await confirm(different)
  expectError(await post(execute, different), 409, 'IDEMPOTENCY_CONFLICT')

  const cancel = (id, fields) => ({ action: 'task.cancel', authorityId: authority.authorityId,
    deviceId: 'target-a', idempotencyKey: randomUUID(), taskId: id, ...fields })
  const alreadyStarted = cancel(taskId)
  await confirm(alreadyStarted)
  expectError(await post(execute, alreadyStarted), 409, 'TASK_ALREADY_STARTED')
  const willCancel = make({ title: 'Cancel before claim' })
  await confirm(willCancel)
  const queued = (await post(execute, willCancel)).json().task.id
  const wrongDevice = cancel(queued, { deviceId: 'target-b' })
  await confirm(wrongDevice)
  expectError(await post(execute, wrongDevice), 404, 'TASK_NOT_FOUND')
  const cancelWork = cancel(queued)
  await confirm(cancelWork)
  assert.equal((await post(execute, cancelWork)).json().task.status, 'cancelled')
  await confirm(cancelWork)
  assert.equal((await post(execute, cancelWork)).json().task.status, 'cancelled')
  const reusedCancel = { ...cancelWork, taskId }
  await confirm(reusedCancel)
  expectError(await post(execute, reusedCancel), 409, 'IDEMPOTENCY_CONFLICT')
  assert.deepEqual(await agent.step(), { idle: true })
  assert.ok((await browser.getSession()).audit.some(row => row.event === 'task.receipt' && row.target === queued))

  const stale = make({ title: 'Wrong generation after verification' })
  await confirm(stale)
  const replacement = authority.enroll({ id: 'test-vps', label: 'Same label' })
  authority.claim({ ...replacement, platform: 'linux', recipes: ['system-info'] })
  expectError(await post(execute, stale), 409, 'TARGET_REPLACED')
  const afterRotation = (await browser.http(snapshot)).json().devices[0].dispatch
  const recipeTask = make({ generation: afterRotation.generation, kind: 'recipe', recipe: 'system-info' })
  delete recipeTask.message
  await confirm(recipeTask)
  const recipeQueued = (await post(execute, recipeTask)).json().task.id
  authority.enroll({ id: 'test-vps', label: 'Same label' })
  assert.equal(authority.read(recipeQueued).status, 'cancelled', 'new credentials cannot inherit the old queue')

  const afterDisconnect = make({ title: 'Lost connection' })
  await confirm(afterDisconnect)
  await close(privateListener)
  expectError(await post(execute, afterDisconnect), 503, 'TASK_AUTHORITY_UNAVAILABLE')
  assert.equal((await browser.http(snapshot)).json().taskAuthorityUnavailable, true)
})

test('device alias and revoke bind the owner, revision, exact target and credential generation', async t => {
  const f = await fixture(t, async ({ tmp, clock }) => {
    const path = join(tmp, 'devices.sqlite')
    const db = openTaskStore(path, { clock })
    const agents = ['device-a', 'device-b'].map(id => db.enroll({ id, label: 'Same source name' }))
    for (const agent of agents) db.claim({ ...agent, platform: 'linux' })
    const policy = devicePolicy(agents.map(({ id }) => ({
      id: 'card-' + id, name: 'Original name', platform: 'linux', dispatch: { agentId: id },
    })))
    let report = 'Heartbeat one'
    const listener = ownerTaskAuthority(db)
    const socket = join(tmp, 'identity.sock')
    await new Promise(resolve => listener.listen(socket, resolve))
    return {
      db, path, agents, tasks: ownerTasks({ policy, bridge: connectOwnerTaskAuthority(socket) }),
      set report(value) { report = value },
      get view() { return { devices: policy.map(d => ({ ...d, evidence: [{ source: 'heartbeat', name: report }] })) } },
      async stop() { await new Promise(resolve => listener.close(resolve)); db.close() },
    }
  })
  const { db, path, agents } = f.harness
  const [a, b] = agents
  const browser = f.client(), key = authenticator()
  const prep = '/we/v1/device-intent', card = '/we/v1/devices/card-device-a'
  const authz = d => ({ authorityId: db.authorityId, generation: d.generation, revision: d.revision, idempotencyKey: randomUUID() })
  const inspect = () => browser.http(snapshot).then(response => response.json().devices)
  const confirm = async (action, fields, deviceId = 'card-device-a') => {
    const prepared = await browser.http(prep, { body: { action, deviceId, ...fields } })
    assert.equal(prepared.status, 200, prepared.text)
    await browser.ceremony('step-up', key, prepared.json().scope)
  }
  const write = ({ revision, ...body }, { method = 'PATCH', route = card, headers = {} } = {}) =>
    browser.http(route, { method, body, headers: { 'if-match': '"' + revision + '"', ...headers } })

  expectError(await browser.http(prep, { body: {}, headers: owner }), 401, 'OWNER_LOGIN_REQUIRED')
  await browser.ceremony('bootstrap', key, { code: f.store.bootstrap() }, owner)
  const records = await inspect()
  const first = { ...authz(records[0].identity), alias: '工作台 · 新别名' }
  expectError(await write(first, { headers: { origin: 'https://another.example' } }), 403, 'BAD_ORIGIN')
  expectError(await write(first, { headers: { 'if-match': '*' } }), 428, 'DEVICE_REVISION_REQUIRED')
  expectError(await write(first), 409, 'PASSKEY_RECHECK_REQUIRED')
  await confirm('device.alias', first)
  expectError(await write({ ...first, alias: 'swapped' }), 409, 'PASSKEY_RECHECK_REQUIRED')
  expectError(await write(first, { route: '/we/v1/devices/card-device-b' }), 409, 'PASSKEY_RECHECK_REQUIRED')
  expectError(await write({ ...first, revision: 1 }), 409, 'PASSKEY_RECHECK_REQUIRED')
  const concurrent = await Promise.all([write(first), write(first)])
  assert.deepEqual(concurrent.map(x => x.status).sort(), [200, 409])
  const renamed = concurrent.find(x => x.status === 200).json()
  assert.equal(renamed.receipt.revision, 1)
  assert.equal(renamed.receipt.alias, first.alias)
  await confirm('device.alias', first)
  const replay = (await write(first)).json()
  assert.deepEqual(replay.receipt, renamed.receipt)
  assert.equal(replay.replayed, true)

  const stale = { ...first, alias: 'Stale view', idempotencyKey: randomUUID() }
  await confirm('device.alias', stale)
  const conflict = await write(stale)
  expectError(conflict, 409, 'DEVICE_REVISION_CONFLICT')
  assert.equal(conflict.json().currentRev, 1)
  f.harness.report = 'Heartbeat two'
  let [renamedCard, unaffectedCard] = await inspect()
  assert.equal(renamedCard.name, first.alias)
  assert.equal(renamedCard.evidence[0].name, 'Heartbeat two')
  assert.equal(unaffectedCard.name, 'Original name')
  assert.equal(db.devices().find(row => row.id === a.id).label, first.alias)

  const enqueue = title => db.submit({ idempotencyKey: randomUUID(), kind: 'echo', target: a.id, title, input: { message: 'fixture' } }).task.taskId
  const running = enqueue('already started')
  const lease = db.claim({ ...a, platform: 'linux' })
  assert.equal(lease.taskId, running)
  const queued = enqueue('still waiting')
  const revoke = authz(renamedCard.identity)
  await confirm('device.revoke', revoke)
  const revoked = await write(revoke, { method: 'DELETE' })
  assert.equal(revoked.status, 200, revoked.text)
  assert.equal(revoked.json().receipt.revoked, true)
  assert.equal(db.verifyDevice(a.id, a.token), false)
  assert.equal(db.verifyDevice(b.id, b.token), true)
  for (const call of ['claim','renew','finish']) {
    assert.throws(() => db[call]({ ...a, platform: 'linux', taskId: running, lease: lease.lease }), { code: 'DEVICE_AUTH_REQUIRED' })
  }
  assert.equal(db.read(running).status, 'outcome-unknown')
  assert.equal(db.read(queued).status, 'cancelled')
  assert.equal((await inspect())[0].status, 'revoked')

  const second = openTaskStore(path)
  try {
    assert.equal(second.verifyDevice(a.id, a.token), false)
    const oldTombstone = second.observedDevices()[0].revokedAt
    assert.ok(oldTombstone > 0)
    const replacement = second.enroll({ id: a.id, label: 'Repaired' })
    assert.equal((await inspect())[0].identity, null, 'a replacement must prove its platform before enabling owner writes')
    second.claim({ ...replacement, platform: 'linux' })
    assert.notEqual((await inspect())[0].identity.generation, revoke.generation)
    await confirm('device.revoke', revoke)
    const repeated = (await write(revoke, { method: 'DELETE' })).json()
    assert.deepEqual(repeated.receipt, revoked.json().receipt)
    const wrongGeneration = { ...revoke, idempotencyKey: randomUUID() }
    await confirm('device.revoke', wrongGeneration)
    expectError(await write(wrongGeneration, { method: 'DELETE' }), 409, 'TARGET_REPLACED')
    assert.equal(second.verifyDevice(replacement.id, replacement.token), true)
    assert.equal(second.verifyDevice(a.id, a.token), false)
  } finally { second.close() }
  assert.ok((await browser.getSession()).audit.some(row => row.event === 'device.receipt' && row.target === 'card-device-a'))
})

test('owner settings require an exact revision and device confirmation through the real settings agent', async t => {
  const close = server => new Promise(resolve => server.close(resolve))
  const f = await fixture(t, async ({ tmp, clock }) => {
    const db = openTaskStore(join(tmp, 'settings-authority.sqlite'), { clock })
    const agents = ['settings-one', 'settings-two'].map(id => db.enroll({ id, label: 'Same label' }))
    const policy = devicePolicy(agents.map((d, i) => ({ id: 'card-' + i, name: 'Same label',
      platform: 'linux', dispatch: { agentId: d.id } })))
    const socket = join(tmp, 'settings.sock')
    const privateListener = ownerTaskAuthority(db)
    const gid = process.getgid() || 65534
    await chown(tmp, -1, gid)
    await chmod(tmp, 0o750)
    await listenOwnerTaskAuthority(privateListener, socket, gid)
    const handler = makeTaskHttp({ store: () => db })
    const http = createServer((req, res) => handler(req, res, req.url))
    await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + http.address().port
    const subject = join(tmp, 'subject')
    await mkdir(subject)
    await writeFile(join(subject, 'config.json'), JSON.stringify({ watch: { frames: 12 }, credential: 'fake-not-in-view' }))
    const adapter = openLocalSettings(subject)
    let writes = 0, loseReceipt = false, race = false
    const localSettings = {
      read: adapter.read,
      apply(input) { writes++; return adapter.apply(input) },
    }
    const fetcher = async (path, options) => {
      if (loseReceipt && path.endsWith('/settings/finish')) {
        loseReceipt = false
        throw new Error('fixture reply transport outage')
      }
      const res = await fetch(path, options)
      if (race && path.endsWith('/settings/start') && res.ok) {
        race = false
        // The owner changed a different local setting between grant and apply.
        adapter.apply({ rev: adapter.read().rev, patch: { 'watch.seconds': 222 } })
      }
      return res
    }
    const runner = () => makeTaskAgent({ ...agents[0], url, authorityId: db.authorityId }, {
      outbox: join(tmp, 'receipt'), os: 'linux', localSettings, fetcher,
    })
    const second = makeTaskAgent({ ...agents[1], url, authorityId: db.authorityId }, { outbox: join(tmp, 'other'), os: 'linux' })
    await second.step()
    await runner().step()
    return { db, agents, runner, adapter, subject, lost() { loseReceipt = true }, race() { race = true }, get writes() { return writes },
      tasks: ownerTasks({ policy, bridge: connectOwnerTaskAuthority(socket) }),
      view: { devices: policy.map(({ id, name, platform }) => ({ id, name, platform, evidence: [], roles: [] })) },
      async stop() { await close(privateListener); await close(http); adapter.close(); db.close() } }
  })
  const h = f.harness
  const client = f.client(), key = authenticator()
  const schema = '/we/v1/settings/schema', cardOne = '/we/v1/devices/card-0/settings', cardTwo = '/we/v1/devices/card-1/settings'
  expectError(await client.http(schema, { headers: owner }), 401, 'OWNER_LOGIN_REQUIRED')
  expectError(await client.http(cardOne), 401, 'OWNER_LOGIN_REQUIRED')
  await client.ceremony('bootstrap', key, { code: f.store.bootstrap() }, owner)
  assert.deepEqual(Object.keys((await client.http(schema)).json().fields), ['watch.frames', 'watch.seconds'])
  assert.equal((await client.http(cardTwo)).json().settings, null)
  const status = async () => (await client.http(cardOne)).json().settings
  const device = await status()
  assert.equal(device.view.values['watch.frames'], 12)
  assert.doesNotMatch(JSON.stringify(device), /fake-not-in-view|credential|token/)
  const prepare = (state, patch) => ({
    action: 'settings.apply', deviceId: 'card-0', authorityId: h.db.authorityId,
    generation: state.generation, opId: randomUUID(), rev: state.view.rev, patch,
  })
  const verify = async body => {
    const request = await client.http('/we/v1/settings-intent', { body })
    assert.equal(request.status, 200, request.text)
    await client.ceremony('step-up', key, request.json().scope)
  }
  const write = ({ rev, action, deviceId, ...body }, headers = {}, path = cardOne) => client.http(path, {
    method: 'PATCH', body, headers: { 'if-match': '"' + rev + '"', ...headers },
  })
  const change = prepare(device, { 'watch.frames': 22 })
  expectError(await write(change, { 'if-match': '*' }), 428, 'SETTINGS_REVISION_REQUIRED')
  expectError(await write(change, { origin: 'https://other.example' }), 403, 'BAD_ORIGIN')
  expectError(await write(change, { 'x-we-csrf': 'incorrect' }), 403, 'BAD_CSRF')
  expectError(await write(change), 409, 'PASSKEY_RECHECK_REQUIRED')
  await verify(change)
  expectError(await write(change, {}, cardTwo), 409, 'PASSKEY_RECHECK_REQUIRED')
  expectError(await write({ ...change, patch: { 'watch.frames': 23 } }), 409, 'PASSKEY_RECHECK_REQUIRED')
  expectError(await write({ ...change, patch: { 'model.key': 'not allowed' } }), 400, 'BAD_SETTINGS_REQUEST')
  const delivered = await write(change)
  assert.equal(delivered.status, 202, delivered.text)
  assert.equal(delivered.json().operation.status, 'queued')
  assert.equal((await status()).view.values['watch.frames'], 12)

  h.lost()
  await assert.rejects(h.runner().step(), /fixture reply transport outage/)
  assert.equal(h.adapter.read().values['watch.frames'], 22)
  assert.equal((await status()).operation.status, 'grant')
  assert.equal(h.writes, 1)
  f.advance(31_000)
  assert.equal((await status()).operation.status, 'uncertain')
  await h.runner().step()
  assert.equal(h.writes, 1, 'the durable receipt was retried, not the write')
  assert.equal((await status()).operation.status, 'applied')
  assert.equal((await status()).view.rev, h.adapter.read().rev)
  assert.equal((await status()).view.values['watch.frames'], 22)
  assert.equal(JSON.parse(await readFile(join(h.subject, 'config.json'), 'utf8')).watch.frames, 12)
  await verify(change)
  const replay = await write(change)
  assert.equal(replay.status, 200)
  assert.equal(replay.json().operation.opId, change.opId)
  assert.equal(replay.json().operation.status, 'applied')

  const stale = { ...prepare(device, { 'watch.frames': 34 }) }
  await verify(stale)
  const conflict = await write(stale)
  expectError(conflict, 409, 'SETTINGS_REVISION_CONFLICT')
  assert.equal(conflict.json().currentRev, (await status()).view.rev)
  const next = prepare(await status(), { 'watch.frames': 30 })
  await verify(next)
  assert.equal((await write(next)).status, 202)
  h.race()
  await h.runner().step()
  assert.equal((await status()).operation.status, 'conflict')
  assert.equal((await status()).view.values['watch.frames'], 22)
  assert.equal((await status()).view.values['watch.seconds'], 222)

  const removing = prepare(await status(), { 'watch.frames': null })
  await verify(removing)
  assert.equal((await write(removing)).status, 202)
  const offered = h.db.settings.poll({ ...h.agents[0], view: h.adapter.read() })
  assert.equal(offered.opId, removing.opId)
  assert.throws(() => h.db.settings.start({ ...h.agents[1], ...offered }), { code: 'SETTINGS_OPERATION_NOT_FOUND' })
  h.db.revoke(h.agents[0].id)
  assert.throws(() => h.db.settings.start({ ...h.agents[0], ...offered }), { code: 'DEVICE_AUTH_REQUIRED' })
  assert.equal(await status(), null)
  assert.equal(h.adapter.read().values['watch.frames'], 22)
  assert.ok((await client.getSession()).audit.some(row => row.event === 'settings.queued'))
})
