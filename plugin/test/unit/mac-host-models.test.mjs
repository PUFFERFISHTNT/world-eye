import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { importDesktopModelsForMac } from '../../lib/mac-host-models.mjs'

test('the Mac owner adds host models without replacing existing routes and can retry a missing key', async t => {
  const retained = { api: 'openai-completions', baseURL: 'https://existing.example.invalid', apiKeyEnv: 'EXISTING_KEY' }
  const providers = { retained }
  const keys = new Map([['EXISTING_KEY', 'existing-value']])
  let revision = 17, rejectFirstKey = true, conflict = false, settingsWrites = 0
  const server = createServer(async (req, res) => {
    if (req.url === '/?token=local-only-launch') {
      res.writeHead(303, { 'set-cookie': 'dsh-auth-test=local-auth', location: '/' }).end()
      return
    }
    assert.equal(req.headers.cookie, 'dsh-auth-test=local-auth')
    const payload = []
    for await (const chunk of req) payload.push(chunk)
    const { type, method, rpcId, payload: { args } } = JSON.parse(Buffer.concat(payload))
    assert.equal(type, 'client-request')
    assert.equal(req.url, '/api/' + method)
    let ok = true, value
    switch (method) {
      case 'settings/describe':
        value = { writable: true, namespaces: [{ ns: 'llm-pi-ai', revision, value: { providers } }] }
        break
      case 'settings/mutate':
        assert.equal(args.expectedRevision, revision)
        if (conflict) ok = false
        else {
          settingsWrites++
          for (const op of args.ops) {
            assert.equal(Object.hasOwn(providers, op.path[1]), false)
            assert.doesNotMatch(JSON.stringify(op), /fixture-secret/)
            providers[op.path[1]] = op.value
          }
          revision++
        }
        break
      case 'credentials/describe':
        value = Object.fromEntries(args.refs.map(ref => [ref, { configured: keys.has(ref), writable: true }]))
        break
      case 'credentials/set':
        assert.match(args.ref, /^WORLD_EYE_MAC_[0-9A-F]+_API_KEY$/)
        if (rejectFirstKey) { rejectFirstKey = false; ok = false }
        else keys.set(args.ref, args.value)
        break
      default:
        assert.fail('unexpected method: ' + method)
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok, value } }))
  }).listen(0, '127.0.0.1')
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const host = { baseUrl: 'http://127.0.0.1:' + server.address().port, token: 'local-only-launch', pid: 42 }
  const def = { api: 'openai-completions', baseURL: 'http://127.0.0.1:8420/v1', models: [{ id: 'mock' }] }
  const rows = [
    { id: 'retained', label: 'Already configured', settings: def, key: 'fixture-secret-other', needsKey: true },
    { id: 'new-route', label: 'Mac model', settings: def, key: 'fixture-secret', needsKey: true },
    { id: 'needs-key', label: 'Missing key', settings: def, needsKey: true },
  ]
  const load = () => ({ candidates: rows, notOnLoopback: [{}], skipped: [], excluded: 1 })
  const run = () => importDesktopModelsForMac({ current: () => host, load })
  conflict = true
  await assert.rejects(run, { code: 'PAIRING_MAC_MODELS_UNAVAILABLE' })
  assert.deepEqual([...keys.keys()], ['EXISTING_KEY'])
  assert.deepEqual(Object.keys(providers), ['retained'])
  conflict = false
  assert.deepEqual(await run(), { created: 1, existing: 1, repaired: 0, missingKeys: ['Missing key', 'Mac model'], skipped: 1, excluded: 1 })
  assert.equal(providers.retained, retained)
  assert.equal(providers['new-route'].baseURL, def.baseURL)
  assert.equal(keys.has(providers['new-route'].apiKeyEnv), false)
  assert.deepEqual(await run(), { created: 0, existing: 2, repaired: 1, missingKeys: ['Missing key'], skipped: 1, excluded: 1 })
  assert.equal(keys.get(providers['new-route'].apiKeyEnv), 'fixture-secret')
  assert.deepEqual(await run(), { created: 0, existing: 2, repaired: 0, missingKeys: ['Missing key'], skipped: 1, excluded: 1 })
  assert.equal(keys.get('EXISTING_KEY'), 'existing-value')
  assert.equal(settingsWrites, 1)
})
