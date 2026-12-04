import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { localDeviceSettings } from '../../console/http/device-settings.mjs'
import { openLocalSettings } from '../../lib/collab-settings-local.mjs'

test('the device settings HTTP writer only accepts same-origin local edits with a current revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'we-local-settings-http-'))
  const handler = localDeviceSettings({ root, bind: '127.0.0.1' })
  const server = createServer(handler)
  try {
    const configFile = join(root, 'config.json')
    await writeFile(configFile, JSON.stringify({ watch: { frames: 10 }, token: 'synthetic-hidden-value' }))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const origin = `http://127.0.0.1:${port}`
    const headers = { 'x-world-eye-local-settings': '1', 'sec-fetch-site': 'same-origin' }
    const url = origin + '/api/device-settings'
    assert.equal((await fetch(url)).status, 403)
    const response = await fetch(url, { headers })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const observed = await response.json()
    assert.equal(observed.view.values['watch.frames'], 10)
    assert.equal(JSON.stringify(observed).includes('synthetic-hidden-value'), false)
    const rev = response.headers.get('etag')
    assert.equal(rev, '"' + observed.view.rev + '"')
    const patch = (extra = {}, body = { 'watch.frames': 19 }, overrideRev = rev) => fetch(url, {
      method: 'PATCH', headers: { ...headers, origin, 'content-type': 'application/json', 'if-match': overrideRev, ...extra },
      body: JSON.stringify(body),
    })
    assert.equal((await patch({ origin: 'http://not-this-device.test' })).status, 403)
    assert.equal((await patch({ 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await patch({ 'x-forwarded-for': '198.51.100.42' })).status, 403)
    for (const host of [`not-this-device.test:${port}`, '127.0.0.1:1']) {
      const status = await new Promise((resolve, reject) => {
        request(url, { headers: { ...headers, host } }, res => { res.resume(); resolve(res.statusCode) })
          .on('error', reject).end()
      })
      assert.equal(status, 403)
    }
    assert.equal((await patch({}, { 'watch.frames': 19 }, observed.view.rev)).status, 428)
    assert.equal((await patch({}, { 'watch.frames': 49 })).status, 400)
    assert.equal((await patch({}, { token: 'must-not-write' })).status, 400)
    const saved = await patch()
    assert.equal(saved.status, 200)
    assert.notEqual(saved.headers.get('etag'), rev)
    const result = await saved.json()
    assert.equal(result.outcome, 'applied')
    const sameWriter = openLocalSettings(root)
    try { assert.deepEqual(sameWriter.read(), result.view) } finally { sameWriter.close() }
    assert.equal(JSON.parse(await readFile(configFile)).watch.frames, 10)
    const stale = await patch({}, { 'watch.frames': 23 })
    assert.equal(stale.status, 409)
    assert.deepEqual((await stale.json()).view, result.view)
    const cleared = await patch({}, { 'watch.frames': null }, saved.headers.get('etag'))
    assert.equal(cleared.status, 200)
    assert.equal((await cleared.json()).view.values['watch.frames'], 10)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
})
