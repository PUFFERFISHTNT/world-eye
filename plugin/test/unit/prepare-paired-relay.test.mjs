import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openPairedLan } from '../../lib/paired-lan-store.mjs'
import { pairedRelayConfigPath, preparePairedRelay, readPairedRelayConfig } from '../../lib/paired-relay.mjs'

test('relay setup preserves an existing pairing identity and hands off only key digests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'we-relay-setup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = openPairedLan(root)
  const identity = store.hostId
  store.close()
  assert.equal(readPairedRelayConfig(pairedRelayConfigPath(root)), null)
  const origin = 'https://relay.example.invalid'
  const route = preparePairedRelay(root, origin)
  const file = pairedRelayConfigPath(root)
  const config = readPairedRelayConfig(file)
  if (process.platform !== 'win32') assert.equal((await lstat(file)).mode & 0o777, 0o600)
  const hash = key => createHash('sha256').update(key).digest('hex')
  assert.deepEqual(route, { routes: { [identity]: { hostDigest: hash(config.hostKey), peerDigest: hash(config.peerKey) } } })
  assert(!JSON.stringify(route).includes(config.hostKey) && !JSON.stringify(route).includes(config.peerKey))
  assert.deepEqual(preparePairedRelay(root, origin), route)
  assert.throws(() => preparePairedRelay(root, 'https://other.example.invalid'), /RELAY_ORIGIN_ALREADY_CONFIGURED/)
  assert.deepEqual(readPairedRelayConfig(file), config)
})
