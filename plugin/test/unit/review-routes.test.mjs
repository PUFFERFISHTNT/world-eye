import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createRouteTable, sendJson } from '../../console/http/router.mjs'
import { createReviewRoutes } from '../../console/http/review.mjs'

const ROOT = '/test/world-eye'
const PLUGIN_ROOT = '/test/plugin'

function harness(initialItems = [], { spawnError = '' } = {}) {
  const state = {
    items: structuredClone(initialItems),
    edits: [],
    events: [],
    nudges: [],
    spawns: [],
    children: [],
  }
  const readJson = (_path, fallback) => ({ seq: 17, items: state.items }) || fallback
  const reviewStore = {
    updateDraft(_root, id, patch) {
      const item = state.items.find((row) => row.id.toUpperCase() === id.toUpperCase())
      if (!item) return null
      Object.assign(item, patch)
      return item
    },
  }
  function spawnImpl(file, args, options) {
    state.spawns.push({ file, args, options })
    if (spawnError) throw new Error(spawnError)
    const child = new EventEmitter()
    child.pid = 4321
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.unref = () => { child.unrefCalled = true }
    child.kill = (signal) => { child.killedBy = signal }
    state.children.push(child)
    if (String(args[0]).endsWith('/review-send.mjs')) {
      setImmediate(() => {
        const id = args[1]
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'item', id, ok: true, rpid: 'reply-1' }) + '\n'))
        child.emit('close', 0)
      })
    }
    return child
  }
  const routes = createRouteTable(createReviewRoutes({
    root: ROOT,
    pluginRoot: PLUGIN_ROOT,
    readJson,
    logEdit: (edit) => state.edits.push(edit),
    readBody: async (req) => req.body || {},
    sendJson,
    reviewStore,
    append: (_path, line) => state.events.push(JSON.parse(line)),
    nudge: (message, details) => state.nudges.push({ message, details }),
    spawnImpl,
    execPath: '/node',
    env: { PATH: '/bin' },
  }))
  return { state, routes }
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

async function invoke(routes, method, url, body) {
  const route = routes.resolve(method, new URL(url, 'http://127.0.0.1').pathname)
  assert.ok(route, `${method} ${url} should be registered`)
  const res = response()
  await route.handler({ method, url, body }, res)
  return res.out
}

const json = (out) => JSON.parse(out.body)

test('review routes register GET-like wildcard reads and POST-only mutations', () => {
  const { routes } = harness()
  assert.deepEqual(routes.list().map(({ method, path }) => `${method} ${path}`).sort(), [
    '* /api/review',
    '* /api/review/job',
    'POST /api/review/approve',
    'POST /api/review/delete',
    'POST /api/review/edit',
    'POST /api/review/reject',
    'POST /api/review/restore',
    'POST /api/review/round',
    'POST /api/review/send',
  ])
  assert.ok(routes.resolve('DELETE', '/api/review'))
  assert.equal(routes.resolve('GET', '/api/review/edit'), null)
})

test('migration boundary: every review endpoint is registered in the extracted module only', () => {
  const server = readFileSync(fileURLToPath(new URL('../../console/server.mjs', import.meta.url)), 'utf8')
  const moduleText = readFileSync(fileURLToPath(new URL('../../console/http/review.mjs', import.meta.url)), 'utf8')
  for (const path of ['/api/review', '/api/review/job', '/api/review/edit', '/api/review/delete', '/api/review/restore', '/api/review/approve', '/api/review/reject', '/api/review/round', '/api/review/send']) {
    assert.ok(moduleText.includes(`path: '${path}'`), `${path} should be in review.mjs`)
    assert.ok(!server.includes(`path === '${path}'`), `${path} should not remain in server.mjs`)
  }
  assert.match(server, /\.\.\.createReviewRoutes\(/)
})

test('review view keeps pagination, counts, pending priority, and query filtering', async () => {
  const { routes } = harness([
    { id: 'low', status: 'pending', priority: 1, at: '2026-01-01', text: 'ordinary' },
    { id: 'high', status: 'pending', priority: 5, at: '2026-02-01', text: 'whale' },
    { id: 'sending', status: 'sending', at: '2026-01-02', text: 'pending send' },
    { id: 'sent', status: 'sent', at: '2026-01-03', text: 'done' },
  ])
  const pending = json(await invoke(routes, 'GET', '/api/review?limit=2'))
  assert.equal(pending.seq, 17)
  assert.deepEqual(pending.items.map((item) => item.id), ['high', 'low'])
  assert.equal(pending.counts.sent, 1)
  assert.equal(pending.hasMore, true)
  const search = json(await invoke(routes, 'GET', '/api/review?filter=all&q=whale'))
  assert.deepEqual(search.items.map((item) => item.id), ['high'])
})

test('edit, delete, restore, approve, and reject preserve status guards and audit writes', async () => {
  const { state, routes } = harness([
    { id: 'sent', status: 'sent', text: 'published' },
    { id: 'sending', status: 'sending', text: 'in flight' },
    { id: 'pending', status: 'pending', text: 'old' },
    { id: 'deleted', status: 'deleted', text: 'gone' },
  ])

  assert.equal((await invoke(routes, 'POST', '/api/review/edit', { id: 'missing', text: 'x' })).status, 404)
  assert.equal((await invoke(routes, 'POST', '/api/review/edit', { id: 'sent', text: 'x' })).status, 409)
  assert.equal((await invoke(routes, 'POST', '/api/review/edit', { id: 'sending', text: 'x' })).status, 409)
  assert.equal((await invoke(routes, 'POST', '/api/review/edit', { id: 'pending', text: '  ' })).status, 400)
  assert.equal((await invoke(routes, 'POST', '/api/review/edit', { id: 'pending', text: 'x'.repeat(901) })).status, 400)
  const edited = await invoke(routes, 'POST', '/api/review/edit', { id: 'pending', text: '  revised  ' })
  assert.equal(edited.status, 200)
  assert.equal(json(edited).item.text, 'revised')
  assert.equal(state.edits.at(-1).kind, 'review-edit')

  assert.equal((await invoke(routes, 'POST', '/api/review/delete', { id: 'sent' })).status, 409)
  assert.equal((await invoke(routes, 'POST', '/api/review/delete', { id: 'pending' })).status, 200)
  assert.equal(state.items.find((item) => item.id === 'pending').status, 'deleted')

  const restorePending = await invoke(routes, 'POST', '/api/review/restore', { id: 'sending' })
  assert.equal(restorePending.status, 200)
  assert.equal(json(restorePending).ok, false)
  assert.equal((await invoke(routes, 'POST', '/api/review/restore', { id: 'deleted' })).status, 200)
  assert.equal(state.items.find((item) => item.id === 'deleted').status, 'pending')

  assert.equal((await invoke(routes, 'POST', '/api/review/approve', { id: 'sent' })).status, 409)
  assert.equal((await invoke(routes, 'POST', '/api/review/approve', { id: 'deleted' })).status, 200)
  assert.equal(state.events.at(-1).kind, 'approved')
  assert.equal(state.nudges.at(-1).details.kind, 'approved')

  assert.equal((await invoke(routes, 'POST', '/api/review/reject', { id: 'sent' })).status, 409)
  assert.equal((await invoke(routes, 'POST', '/api/review/reject', { id: 'deleted' })).status, 200)
  assert.equal(state.events.at(-1).kind, 'rejected')
  assert.equal(state.items.find((item) => item.id === 'deleted').status, 'rejected')
})

test('reply-round clamps the requested count and reports launch failure', async () => {
  const { state, routes } = harness()
  const out = await invoke(routes, 'POST', '/api/review/round', { limit: 999 })
  assert.equal(out.status, 200)
  assert.equal(json(out).limit, 20)
  assert.equal(state.spawns[0].file, '/node')
  assert.deepEqual(state.spawns[0].args, [`${PLUGIN_ROOT}/cli.mjs`, 'replyround', '--limit', '20'])
  assert.equal(state.spawns[0].options.cwd, PLUGIN_ROOT)
  assert.equal(state.children[0].unrefCalled, true)

  const failed = harness([], { spawnError: 'process denied' })
  const error = await invoke(failed.routes, 'POST', '/api/review/round', { limit: 4 })
  assert.equal(error.status, 500)
  assert.match(json(error).error, /process denied/)
})

test('bulk send includes pending and stale sending only, then publishes one tracked job', async () => {
  const { state, routes } = harness([
    { id: 'pending', status: 'pending' },
    { id: 'stale', status: 'sending', sendingAt: '2000-01-01T00:00:00Z' },
    { id: 'recent', status: 'sending', sendingAt: new Date().toISOString() },
    { id: 'failed', status: 'failed' },
    { id: 'approved', status: 'approved' },
    { id: 'sent', status: 'sent' },
  ])
  const started = await invoke(routes, 'POST', '/api/review/send', { all: true })
  assert.equal(started.status, 200)
  const job = json(started).job
  assert.deepEqual(job.ids, ['pending', 'stale'])
  assert.deepEqual(state.spawns[0].args.slice(1), ['pending', 'stale'])

  const duplicate = await invoke(routes, 'POST', '/api/review/send', { ids: ['failed'] })
  assert.equal(duplicate.status, 409)
  assert.match(json(duplicate).error, /上一批还在发/)

  await new Promise(setImmediate)
  const finished = json(await invoke(routes, 'GET', `/api/review/job?id=${job.id}`))
  assert.equal(finished.active, false)
  assert.equal(finished.job.running, false)
  assert.equal(finished.job.sent, 1)
})

test('single send permits approved/failed retry but refuses sent items and empty batches', async () => {
  const { state, routes } = harness([
    { id: 'approved', status: 'approved' },
    { id: 'failed', status: 'failed' },
    { id: 'pending', status: 'pending' },
    { id: 'sent', status: 'sent' },
  ])
  const out = await invoke(routes, 'POST', '/api/review/send', { ids: ['FAILED', 'sent', 'APPROVED', 'pending'] })
  assert.equal(out.status, 200)
  assert.deepEqual(json(out).job.ids, ['FAILED', 'APPROVED', 'PENDING'])

  const empty = harness([{ id: 'sent', status: 'sent' }])
  const rejected = await invoke(empty.routes, 'POST', '/api/review/send', { ids: ['sent'] })
  assert.equal(rejected.status, 200)
  assert.equal(json(rejected).ok, false)
  assert.equal(empty.state.spawns.length, 0)
})
