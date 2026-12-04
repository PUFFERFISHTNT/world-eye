import { createHash, createPrivateKey, createPublicKey, generateKeyPair, randomBytes, X509Certificate } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import forge from 'node-forge'
import { privateLanIPv4 } from './paired-lan-store.mjs'

const makeKeyPair = promisify(generateKeyPair)
const day = 86400_000
const tlsOptions = { minVersion: 'TLSv1.2' }

function identity(value, ip, now) {
  try {
    const leaf = new X509Certificate(value.cert)
    if (!leaf.checkIP(ip) || !leaf.checkPrivateKey(createPrivateKey(value.key)) ||
        Date.parse(leaf.validFrom) > now || Date.parse(leaf.validTo) <= now + day) return null
    return { tls: { ...tlsOptions, cert: value.cert, key: value.key },
      pin: leaf.fingerprint256.replaceAll(':', '').toLowerCase(),
      keyPin: createHash('sha256').update(leaf.publicKey.export({ format: 'der', type: 'spki' })).digest('hex'),
      renewAt: Date.parse(leaf.validTo) - day }
  } catch { return null }
}

export async function ensurePairingCertificate(root, ip, now = Date.now()) {
  if (!privateLanIPv4(ip)) throw new Error('PAIRING_NO_PRIVATE_NETWORK')
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const path = join(state, 'paired-lan-tls.json')
  let keyPair
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    const persisted = identity(value, ip, now)
    if (persisted) return persisted
    const key = createPrivateKey(value.key)
    if (key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength >= 2048) {
      keyPair = { privateKey: key.export({ type: 'pkcs8', format: 'pem' }), publicKey: createPublicKey(key).export({ type: 'spki', format: 'pem' }) }
    }
  } catch (error) {
    if (error.code && error.code !== 'ENOENT') throw error
  }

  const { publicKey, privateKey } = keyPair ?? await makeKeyPair('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const leaf = forge.pki.createCertificate()
  const name = [{ shortName: 'CN', value: 'World Eye LAN' }]
  leaf.publicKey = forge.pki.publicKeyFromPem(publicKey)
  leaf.serialNumber = '01' + randomBytes(15).toString('hex')
  leaf.validity.notBefore = new Date(now - 15 * 60_000)
  leaf.validity.notAfter = new Date(now + 365 * day)
  leaf.setSubject(name)
  leaf.setIssuer(name)
  leaf.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 7, ip }] },
  ])
  leaf.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create())
  const value = { cert: forge.pki.certificateToPem(leaf), key: privateKey }
  const result = identity(value, ip, now)
  if (!result) throw new Error('PAIRING_CERTIFICATE_INVALID')
  const tmp = path + '.' + randomBytes(8).toString('hex')
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
  } finally { rmSync(tmp, { force: true }) }
  return result
}
