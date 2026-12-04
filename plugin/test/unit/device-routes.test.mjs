import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRouteTable, sendJson } from '../../console/http/router.mjs'
import { deviceRoutes } from '../../console/http/devices.mjs'

const ROOT = '/test/world-eye'

function routeHarness(overrides = {}) {
  const calls = { directories: [], keys: [], probes: [], runs: [], tasks: [], aliases: [], frames: [], inputs: [], execs: [] }
  const deps = {
    root: ROOT,
    sendJson,
    readBody: async (req) => {
      if (req.bodyError) throw new Error('bad body')
      return req.body || {}
    },
    buildDirectory(root, options) {
      calls.directories.push({ root, options })
      return { devices: [] }
    },
    findDevice(_directory, key) {
      calls.keys.push(key)
      return key && key !== 'missing' ? { key, name: 'Test device', channel: 'lan' } : null
    },
    async probeDevice(root, device) {
      calls.probes.push({ root, device })
      return { ok: true, ms: 7 }
    },
    startRun(root, device, prompt, options) {
      calls.runs.push({ root, device, prompt, options })
      return { ok: true, id: 'task-1' }
    },
    listTasks() {
      calls.tasks.push('list')
      return [{ id: 'task-1' }]
    },
    getTask(id) {
      calls.tasks.push(id)
      return id === 'known' ? { id } : null
    },
    renameDevice(root, key, alias) {
      calls.aliases.push({ root, key, alias })
      return { ok: alias !== 'invalid', alias }
    },
    async screenFrame(device, options) {
      calls.frames.push({ device, options })
      return { ok: true, buffer: Buffer.from('frame'), mime: 'image/png', ms: 4, peerMs: 2, source: 'lan', width: 80, height: 60 }
    },
    async screenInput(device, body) {
      calls.inputs.push({ device, body })
      return body.result || { ok: true }
    },
    async screenExec(device, options) {
      calls.execs.push({ device, options })
      return options.cmd === 'slow' ? { ok: false, code: 'timeout' } : { ok: true, stdout: 'done' }
    },
    ...overrides,
  }
  return { calls, table: createRouteTable(deviceRoutes(deps)) }
}

function response() {
  const out = { status: 0, headers: {}, body: undefined }
  return {
    out,
    setHeader(name, value) { out.headers[name] = value },
    writeHead(status, headers = {}) { out.status = status; Object.assign(out.headers, headers) },
    end(body) { out.body = body },
  }
}

async function invoke(table, method, url, body) {
  const route = table.resolve(method, new URL(url, 'http://127.0.0.1').pathname)
  assert.ok(route, `${method} ${url} should be registered`)
  const res = response()
  await route.handler({ method, url, body }, res)
  return res.out
}

function json(out) {
  return JSON.parse(out.body)
}

test('device router registers only the expected method and path pairs', () => {
  const { table } = routeHarness()
  assert.deepEqual(table.list().map(({ method, path }) => `${method} ${path}`).sort(), [
    'GET /api/devices',
    'GET /api/devices/screen',
    'GET /api/devices/tasks',
    'POST /api/devices/alias',
    'POST /api/devices/exec',
    'POST /api/devices/probe',
    'POST /api/devices/run',
    'POST /api/devices/screen/input',
  ])
  assert.equal(table.resolve('DELETE', '/api/devices'), null)
})

test('migration boundary: device endpoints live in the extracted module, not server.mjs', () => {
  const server = readFileSync(fileURLToPath(new URL('../../console/server.mjs', import.meta.url)), 'utf8')
  const routes = readFileSync(fileURLToPath(new URL('../../console/http/devices.mjs', import.meta.url)), 'utf8')
  for (const path of [
    '/api/devices', '/api/devices/probe', '/api/devices/run', '/api/devices/tasks',
    '/api/devices/alias', '/api/devices/screen', '/api/devices/screen/input', '/api/devices/exec',
  ]) {
    assert.ok(routes.includes(`path: '${path}'`), `${path} should be in the device module`)
    assert.ok(!server.includes(`path: '${path}'`), `${path} should not be duplicated in server.mjs`)
  }
  assert.match(server, /\.\.\.deviceRoutes\(\{/)
})

test('device directory forwards the redaction flag', async () => {
  const { calls, table } = routeHarness()
  const out = await invoke(table, 'GET', '/api/devices?redact=1')
  assert.equal(out.status, 200)
  assert.deepEqual(calls.directories, [{ root: ROOT, options: { redact: true } }])
  assert.deepEqual(json(out), { ok: true, directory: { devices: [] } })
})

test('probe and run resolve devices by key and preserve failure status mapping', async () => {
  const { calls, table } = routeHarness()
  const missing = await invoke(table, 'POST', '/api/devices/probe', { key: 'missing' })
  assert.equal(missing.status, 404)
  assert.equal(calls.probes.length, 0)

  const probe = await invoke(table, 'POST', '/api/devices/probe', { key: 'device-1' })
  assert.equal(probe.status, 200)
  assert.deepEqual(json(probe), { ok: true, key: 'device-1', probe: { ok: true, ms: 7 } })
  assert.equal(calls.probes[0].root, ROOT)

  const run = await invoke(table, 'POST', '/api/devices/run', { key: 'device-1', prompt: 'hello', timeoutSec: 12 })
  assert.equal(run.status, 200)
  assert.deepEqual(json(run), { ok: true, id: 'task-1' })
  assert.deepEqual(calls.runs, [{
    root: ROOT,
    device: { key: 'device-1', name: 'Test device', channel: 'lan' },
    prompt: 'hello',
    options: { timeoutSec: 12 },
  }])

  const busy = routeHarness({ startRun: () => ({ ok: false, code: 'busy' }) })
  assert.equal((await invoke(busy.table, 'POST', '/api/devices/run', { key: 'device-1' })).status, 429)
})

test('task listing, task lookup, alias success, and alias validation retain their response codes', async () => {
  const { calls, table } = routeHarness()
  assert.deepEqual(json(await invoke(table, 'GET', '/api/devices/tasks')), { ok: true, tasks: [{ id: 'task-1' }] })
  assert.deepEqual(json(await invoke(table, 'GET', '/api/devices/tasks?id=known')), { ok: true, task: { id: 'known' } })
  assert.equal((await invoke(table, 'GET', '/api/devices/tasks?id=gone')).status, 404)
  assert.equal((await invoke(table, 'POST', '/api/devices/alias', { key: 'device-1', alias: 'Desk Mac' })).status, 200)
  assert.equal((await invoke(table, 'POST', '/api/devices/alias', { key: 'device-1', alias: 'invalid' })).status, 400)
  assert.deepEqual(calls.tasks, ['list', 'known', 'gone'])
  assert.equal(calls.aliases[0].root, ROOT)
})

test('screen route preserves binary frame headers and query parameters', async () => {
  const { calls, table } = routeHarness()
  const out = await invoke(table, 'GET', '/api/devices/screen?key=device-1&w=800&fmt=png')
  assert.equal(out.status, 200)
  assert.equal(out.body.toString(), 'frame')
  assert.equal(out.headers['content-type'], 'image/png')
  assert.equal(out.headers['cache-control'], 'no-store')
  assert.equal(out.headers['x-frame-ms'], '4')
  assert.equal(out.headers['x-frame-peer-ms'], '2')
  assert.equal(out.headers['x-screen-source'], 'lan')
  assert.equal(out.headers['x-frame-width'], '80')
  assert.equal(out.headers['x-frame-height'], '60')
  assert.equal(out.headers['x-frame-bytes'], '5')
  assert.deepEqual(calls.frames[0].options, { width: '800', format: 'png' })
})

test('screen failures map timeout to 504 and other unavailable states to 503', async () => {
  const timeout = routeHarness({ screenFrame: async () => ({ ok: false, code: 'timeout' }) })
  assert.equal((await invoke(timeout.table, 'GET', '/api/devices/screen?key=device-1')).status, 504)
  const unavailable = routeHarness({ screenFrame: async () => ({ ok: false, code: 'no_desktop' }) })
  assert.equal((await invoke(unavailable.table, 'GET', '/api/devices/screen?key=device-1')).status, 503)
})

test('screen input supports deviceKey and legacy key and maps locked actions to 423', async () => {
  const { calls, table } = routeHarness()
  assert.equal((await invoke(table, 'POST', '/api/devices/screen/input', { deviceKey: 'target', key: 'home', action: 'key' })).status, 200)
  assert.equal(calls.keys[0], 'target')
  assert.equal((await invoke(table, 'POST', '/api/devices/screen/input', { key: 'legacy-target', action: 'click' })).status, 200)
  assert.equal(calls.keys[1], 'legacy-target')
  assert.equal((await invoke(table, 'POST', '/api/devices/screen/input', { deviceKey: 'target', result: { ok: false, code: 'locked' } })).status, 423)
})

test('exec returns the established no-device, timeout, and ordinary failure codes', async () => {
  const { calls, table } = routeHarness()
  assert.equal((await invoke(table, 'POST', '/api/devices/exec', { key: 'missing' })).status, 404)
  assert.deepEqual(calls.execs, [])
  assert.equal((await invoke(table, 'POST', '/api/devices/exec', { key: 'device-1', cmd: 'pwd', timeoutSec: 9 })).status, 200)
  assert.deepEqual(calls.execs, [{
    device: { key: 'device-1', name: 'Test device', channel: 'lan' },
    options: { cmd: 'pwd', timeoutSec: 9 },
  }])

  const failures = routeHarness({ screenExec: async (_device, options) => options.cmd === 'slow'
    ? { ok: false, code: 'timeout' }
    : { ok: false, code: 'unsupported' } })
  assert.equal((await invoke(failures.table, 'POST', '/api/devices/exec', { key: 'device-1', cmd: 'slow' })).status, 504)
  assert.equal((await invoke(failures.table, 'POST', '/api/devices/exec', { key: 'device-1', cmd: 'invalid' })).status, 400)
})
