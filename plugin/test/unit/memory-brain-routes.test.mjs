import { Readable } from 'node:stream'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRouteTable } from '../../console/http/router.mjs'
import { createMemoryBrainRoutes } from '../../console/http/memory-brain.mjs'

function fixture(t, { writeError = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eye-memory-brain-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rows = [
    { id: 'v2', kind: 'correction', ts: '2026-02-01T01:00:00Z', factKey: 'project.mode', gist: 'New choice', supersedes: 'v1' },
    { id: 'v1', kind: 'note', ts: '2026-01-01T01:00:00Z', factKey: 'project.mode', gist: 'Older choice' },
    { id: 'solo', kind: 'note', ts: '2026-01-15T01:00:00Z', factKey: 'other.choice', gist: 'Unrelated' },
  ]
  const recordsPath = join(root, 'memory', 'records.jsonl')
  mkdirSync(join(root, 'memory'))
  const persist = () => writeFileSync(recordsPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  persist()
  const edits = []
  const literal = "汐 <tag> $& $' and $$"
  const world = {
    memoryRecords: () => rows,
    remember(payload) {
      if (writeError) return { ok: false, error: writeError }
      rows.push({ ...payload, id: 'draft-id', ts: '2026-03-01T01:00:00Z' })
      persist()
      return { ok: true, id: 'draft-id' }
    },
  }
  const routes = createRouteTable(createMemoryBrainRoutes({
    root, world: () => world, galaxyData: (mode) => ({ label: literal, view: mode }),
    buildGraph: (limit, options) => ({ limit, ...options }), logEdit: (edit) => edits.push(edit),
  }))

  async function call(url, { method = 'GET', body } = {}) {
    const hit = routes.resolve(method, new URL(url, 'http://localhost').pathname)
    if (!hit) return null
    const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), { method, url })
    const out = {}
    await hit.handler(req, {
      writeHead(status, headers) { Object.assign(out, { status, headers }) },
      end(raw) { out.raw = raw },
    })
    if (out.headers?.['content-type']?.startsWith('application/json')) out.json = JSON.parse(out.raw)
    return out
  }

  return { call, edits, literal, recordsPath, root, rows }
}

test('galaxy shares view selection with JSON and preserves literal text in the local HTML template', async (t) => {
  const { call, literal, root } = fixture(t)
  assert.equal((await call('/galaxy')).status, 404)
  const prefix = '<script>const data = '
  const suffix = ';</script>'
  mkdirSync(join(root, 'lab', 'galaxy'), { recursive: true })
  writeFileSync(join(root, 'lab', 'galaxy', 'galaxy.tmpl.html'), prefix + '__DATA__' + suffix)
  const html = await call('/galaxy?mode=facts')
  assert.equal(html.status, 200)
  assert.equal(html.headers['cache-control'], 'no-cache')
  assert.ok(html.raw.startsWith(prefix) && html.raw.endsWith(suffix))
  const serialized = html.raw.slice(prefix.length, -suffix.length)
  assert.ok(!serialized.includes('<'))
  assert.deepEqual(JSON.parse(serialized), { label: literal, view: 'facts' })
  assert.deepEqual((await call('/api/galaxy?mode=invalid')).json, { ok: true, mode: 'memory', label: literal, view: 'memory' })
  assert.equal((await call('/log', { method: 'POST' })).raw, 'ok')
})

test('graph and fact routes keep both views and chronological versions including superseded evidence', async (t) => {
  const { call } = fixture(t)
  assert.deepEqual((await call('/api/graph?days=-1&limit=9000&mode=important')).json, { limit: 2000, days: 0, mode: 'important' })
  const graph = (await call('/api/graph?view=facts')).json
  assert.equal(graph.total, 3)
  assert.equal(graph.nodes.length, 2)
  assert.ok(graph.brain.contour.length)
  assert.equal((await call('/api/graph?view=facts&singles=0')).json.nodes.length, 1)
  const fact = (await call('/api/fact?key=chain%3Aproject.mode')).json
  assert.equal(fact.key, 'project.mode')
  assert.deepEqual(fact.versions.map(({ id, superseded }) => [id, superseded]), [['v1', true], ['v2', false]])
  assert.equal(fact.draft.from, 'v1,v2')
  assert.equal(fact.already, false)
  assert.equal((await call('/api/fact')).status, 400)
})

test('manual summary previews without editing and retries reuse the existing memory record', async (t) => {
  const { call, edits, recordsPath, rows } = fixture(t)
  const url = '/api/dream/summary'
  const post = (body) => call(url, { method: 'POST', body })
  const original = readFileSync(recordsPath, 'utf8')
  assert.equal(await call(url), null)
  assert.equal((await post({})).status, 400)
  assert.equal((await post({ key: 'chain:project.mode', dry: true })).json.dry, true)
  assert.equal(readFileSync(recordsPath, 'utf8'), original)
  assert.deepEqual(edits, [])
  assert.equal((await post({ key: 'project.mode' })).json.id, 'draft-id')
  assert.equal((await post({ key: 'project.mode' })).json.already, true)
  assert.ok(readFileSync(recordsPath, 'utf8').startsWith(original))
  assert.equal(rows.length, 4)
  assert.equal(rows.at(-1).supersedes, '')
  assert.deepEqual(edits.map((edit) => [edit.kind, edit.already]), [['dream-summary', false], ['dream-summary', true]])
  assert.equal((await call('/api/fact?key=project.mode')).json.already, true)
})

test('manual summary reports a rejected writer without recording success', async (t) => {
  const { call, edits, rows } = fixture(t, { writeError: 'writer unavailable' })
  const res = await call('/api/dream/summary', { method: 'POST', body: { key: 'project.mode' } })
  assert.equal(res.status, 500)
  assert.equal(res.json.error, 'writer unavailable')
  assert.equal(rows.length, 3)
  assert.deepEqual(edits, [])
})
