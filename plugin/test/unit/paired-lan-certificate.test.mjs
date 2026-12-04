import assert from 'node:assert/strict'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ensurePairingCertificate } from '../../lib/paired-lan-certificate.mjs'
import { choosePairingAddress, pairingInterfaces } from '../../lib/paired-lan-manager.mjs'

test('a managed install keeps its TLS pin for the same IP and renews locally as required', async () => {
  const root = await mkdtemp(join(tmpdir(), 'we-managed-cert-'))
  const now = Date.now()
  const ip = '192.168.56.18'
  try {
    const first = await ensurePairingCertificate(root, ip, now)
    const pin = new X509Certificate(first.tls.cert)
    assert.equal(pin.checkIP(ip), ip)
    assert.equal(pin.checkPrivateKey(createPrivateKey(first.tls.key)), true)
    assert.equal(pin.ca, false)
    assert.equal(first.tls.minVersion, 'TLSv1.2')
    assert.equal((await ensurePairingCertificate(root, ip, now + 60_000)).pin, first.pin)
    const moved = await ensurePairingCertificate(root, '192.168.56.19', now)
    assert.notEqual(moved.pin, first.pin)
    assert.equal(moved.keyPin, first.keyPin)
    assert.equal(new X509Certificate(moved.tls.cert).checkIP('192.168.56.19'), '192.168.56.19')
    const renewed = await ensurePairingCertificate(root, '192.168.56.19', now + 365 * 86_400_000)
    assert.notEqual(renewed.pin, moved.pin)
    assert.equal(renewed.keyPin, first.keyPin)
    const state = await stat(join(root, 'state', 'paired-lan-tls.json'))
    if (process.platform !== 'win32') assert.equal(state.mode & 0o777, 0o600)
    await assert.rejects(ensurePairingCertificate(root, '192.0.2.12', now), /PAIRING_NO_PRIVATE_NETWORK/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('address updates stay on the explicitly selected interface', () => {
  const old = { label: 'Wi-Fi', address: '192.168.56.18' }
  const next = { label: 'Wi-Fi', address: '192.168.56.19' }
  const other = { label: 'Ethernet', address: '10.1.3.4' }
  assert.equal(choosePairingAddress(old, [other, next, old]), old)
  assert.equal(choosePairingAddress(old, [other, next]), next)
  assert.equal(choosePairingAddress(old, [other]), undefined)
})

test('setup offers only assigned non-loopback private IPv4 and puts Wi-Fi first', () => {
  const n = (address, internal = false) => ({ address, internal })
  assert.deepEqual(pairingInterfaces({
    Ethernet: [n('10.1.3.4'), n('192.0.2.4'), n('fd00::6')],
    'Wi-Fi': [n('192.168.56.18'), n('192.168.56.18')],
    loop: [n('127.0.0.1', true), n('192.168.56.17', true)],
  }), [
    { label: 'Wi-Fi', address: '192.168.56.18' },
    { label: 'Ethernet', address: '10.1.3.4' },
  ])
})
