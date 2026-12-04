import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { stringify } from 'yaml'
import { createProviderTransfers, desktopProvidersForMacHost, desktopProviderTransfer } from '../../lib/provider-transfer.mjs'

test('Mac transfer includes public channels, keeps private routes local, and drops the excluded route', t => {
  const home = mkdtempSync(join(tmpdir(), 'we-channels-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profile = join(home, 'profiles', 'desktop')
  mkdirSync(profile, { recursive: true })
  const api = 'openai-completions'
  const config = {
    api, baseURL: 'https://models.example.test/v1',
    models: [{ id: 'example-model', compat: { chatTemplateKwargs: { thinking: { $var: 'request.thinking' } } } }],
  }
  writeFileSync(join(profile, 'cordis.patch.yml'), stringify([{ id: 'llm-pi-ai', config: { providers: {
    'public-token': { ...config, apiKeyEnv: 'FIXTURE_TOKEN' },
    'public-header': { ...config, headers: { Authorization: 'Bearer test_bearer_value' } },
    'mac-loopback': { ...config, baseURL: 'http://127.0.0.1:19007' },
    'documentation-net': { ...config, baseURL: 'https://192.0.2.10/v1' },
    'benchmark-net': { ...config, baseURL: 'https://198.18.0.1/v1' },
    'documentation-net-2': { ...config, baseURL: 'https://203.0.113.5/v1' },
    'iluvatar-model-direct': { ...config, apiKeyEnv: 'MUST_NOT_COPY' },
    'external-with-query': { ...config, baseURL: 'https://models.example.test/?access=not-exported' },
    'other-header': { ...config, headers: { Cookie: 'not-exported' } },
  } } }], { aliasDuplicateObjects: false }))
  writeFileSync(join(home, '.credentials.yaml'), stringify({ refs: { FIXTURE_TOKEN: 'fixture-env-value', MUST_NOT_COPY: 'never-export-this' } }))
  const result = desktopProviderTransfer({ dshHome: home })
  assert.equal(result.excluded, 1)
  assert.deepEqual(result.hostOnly, [
    { id: 'mac-loopback', label: 'mac-loopback' },
    { id: 'documentation-net', label: 'documentation-net' },
    { id: 'benchmark-net', label: 'benchmark-net' },
    { id: 'documentation-net-2', label: 'documentation-net-2' },
  ])
  assert.deepEqual(result.portable.map(row => [row.id, row.key, row.needsKey]), [
    ['public-token', 'fixture-env-value', true], ['public-header', 'test_bearer_value', true],
  ])
  assert.deepEqual(result.portable[0].settings.models, config.models)
  assert.deepEqual(result.skipped.map(row => row.reason), ['endpoint', 'headers'])
  assert.doesNotMatch(JSON.stringify(result), /not-exported|never-export-this|127\.0\.0\.1|192\.0\.2\.10|198\.18\.0\.1|203\.0\.113\.5|authorization|MUST_NOT_COPY/i)
  const mac = desktopProvidersForMacHost({ dshHome: home })
  assert.deepEqual(mac.candidates.map(row => row.id), ['public-token', 'public-header', 'mac-loopback'])
  assert.deepEqual(mac.notOnLoopback.map(row => row.id), ['documentation-net', 'benchmark-net', 'documentation-net-2'])
  assert.equal(mac.excluded, result.excluded)
  assert.doesNotMatch(JSON.stringify(mac), /not-exported|never-export-this|MUST_NOT_COPY/i)
})

test('a channel grant is bound to a peer, expires, consumes once, and caps guesses', () => {
  let now = 0
  const payload = { version: 1, portable: [], hostOnly: [], skipped: [], excluded: 1 }
  const transfers = createProviderTransfers({ load: () => payload, clock: () => now })
  try {
    const first = transfers.issue('phone-a')
    assert.equal(transfers.claim('phone-b', first.code), null)
    assert.equal(transfers.claim('phone-a', first.code), payload)
    assert.equal(transfers.claim('phone-a', first.code), null)
    const second = transfers.issue('phone-a')
    now = second.expires
    assert.equal(transfers.claim('phone-a', second.code), null)
    const third = transfers.issue('phone-a')
    for (let i = 0; i < 5; i++) assert.equal(transfers.claim('phone-a', 'invalid'), null)
    assert.equal(transfers.claim('phone-a', third.code), null)
  } finally { transfers.clear() }
})
