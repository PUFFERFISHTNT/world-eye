import { randomBytes } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { checkMemorySocket, isPrivateOwner, readPrivateMemoryJson } from '../../kernel/hub/private-memory-config.mjs'
import { hubError, sha256 } from '../../kernel/hub/types.mjs'
import { checkPairedHost, pairedHostFetcher, pairedId } from '../paired-host-client.mjs'
import { openPairedLan, pairingPrefix, pairingRoute } from '../paired-lan-store.mjs'

const generationPattern = /^[A-Za-z0-9_-]{1,80}$/
const invalid = () => hubError('BAD_MEMORY_PAIRING', 'Invalid memory pairing input')
const secret = () => randomBytes(32).toString('hex')
const gatewayFileOf = root => join(root, 'state', 'memory-authority', 'pairing-gateway.json')

export const memoryPairCode = (generation, invite) => `we-memory:1:${generation}:${invite}`
export function unpackMemoryPairCode(value) {
  if (typeof value !== 'string' || value.length > 3100) throw invalid()
  const match = /^we-memory:1:([A-Za-z0-9_-]{1,80}):(we-host:1:[A-Za-z0-9_-]+)$/.exec(value.trim())
  if (!match) throw invalid()
  return { generation: match[1], code: match[2] }
}

export function readPairingAuthority(file, { listening = true } = {}) {
  const config = readPrivateMemoryJson(file)
  const { generation, socket, journalPath, grantsFile } = config
  if (typeof generation !== 'string' || !generationPattern.test(generation) ||
      typeof journalPath !== 'string' || !isAbsolute(journalPath)) throw invalid()
  checkMemorySocket(socket, { listening })
  const grants = readPrivateMemoryJson(grantsFile, { maxBytes: 32768 })
  return { generation, socket, grantsFile, grants }
}

export function pairedMemoryOwnerState(root, authority, devices) {
  try {
    const { generation, socket, grants } = readPairingAuthority(authority)
    const file = gatewayFileOf(root)
    const gateway = lstatSync(file, { throwIfNoEntry: false }) ? readPrivateMemoryJson(file, { maxBytes: 16384 }) : null
    if (gateway && (gateway.socket !== socket || gateway.generation !== generation)) return null
    return { generation, access: Object.fromEntries(devices.map(({ id }) => {
      const credential = gateway?.peers?.[id]
      const grant = grants[id]
      const active = typeof credential === 'string' && sha256(credential) === grant?.credentialHash && grant.read === true
      return [id, active ? grant.write === true ? 'write' : 'read' : 'off']
    })) }
  } catch { return null }
}

function bindingDir(root) {
  if (!isAbsolute(root)) throw invalid()
  const dir = join(root, 'state', 'memory-authority')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = lstatSync(dir)
  if (!file.isDirectory() || !isPrivateOwner(file)) throw invalid()
  return dir
}

const save = (file, value) => writeFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' })
function atomic(file, value) {
  const tmp = file + '.' + secret().slice(0, 12)
  save(tmp, value)
  try { renameSync(tmp, file) }
  finally { try { unlinkSync(tmp) } catch (error) { if (error.code !== 'ENOENT') throw error } }
}

/** Use the same World Eye pairing invitation and pinned TLS as the phone.
 * A claim supplies no memory permission until the Mac owner enables it. */
export async function pairMemoryHost({ code, label, root, generation, fetcher = pairedHostFetcher }) {
  if (typeof code !== 'string' || code.length > 3000 || !code.startsWith(pairingPrefix) ||
      !generationPattern.test(generation ?? '') || typeof label !== 'string' || !label.trim() || label.length > 64) throw invalid()
  const encoded = code.slice(pairingPrefix.length)
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw invalid()
  let input
  try { input = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) } catch { throw invalid() }
  const credential = secret()
  const target = checkPairedHost({ ...input, peerId: input?.hostId, credential })
  if (!target || typeof input.invitation !== 'string' || !/^[a-f0-9]{64}$/.test(input.invitation)) throw invalid()
  const dir = bindingDir(root)
  const output = join(dir, 'binding.json')
  if (lstatSync(output, { throwIfNoEntry: false })) throw hubError('MEMORY_BINDING_EXISTS', 'A memory binding is already present')
  // Lock only this provisioning action. A failed claim does not leave a
  // half-written active binding, and an independent binding is never replaced.
  const lock = join(dir, '.provision')
  closeSync(openSync(lock, 'wx', 0o600))
  try {
    const response = await fetcher(target)(new URL(pairingRoute, target.base), { method: 'POST', headers: {},
      body: JSON.stringify({ hostId: target.hostId, invitation: input.invitation, credential, label }) })
    const identity = await response.json()
    if (!response.ok || identity?.hostId !== target.hostId || !pairedId.test(identity.peerId ?? '')) {
      throw hubError('PAIRING_NOT_CONFIRMED', 'The World Eye host did not confirm this memory device')
    }
    const { peerId } = identity
    save(output, { generation, paired: { ...target, peerId } })
    return { hostId: target.hostId, peerId, generation }
  } finally { unlinkSync(lock) }
}

/** Write the two local policy files in fail-closed order under one lock. */
export function allowPairedMemory({ root, authority, peer, access }) {
  if (typeof peer !== 'string' || !pairedId.test(peer) || !['read', 'write', 'off'].includes(access)) throw invalid()
  const { generation, socket, grantsFile } = readPairingAuthority(authority, { listening: false })
  bindingDir(root)
  const gatewayFile = gatewayFileOf(root)
  const lock = grantsFile + '.pairing-lock'
  mkdirSync(lock, { mode: 0o700 })
  try {
    const grants = readPrivateMemoryJson(grantsFile, { maxBytes: 32768 })
    const current = lstatSync(gatewayFile, { throwIfNoEntry: false })
      ? readPrivateMemoryJson(gatewayFile, { maxBytes: 16384 }) : { generation, socket, peers: {} }
    if (current.generation !== generation || current.socket !== socket || !current.peers ||
        typeof current.peers !== 'object' || Array.isArray(current.peers)) throw invalid()
    const peers = { ...current.peers }
    if (access === 'off') {
      delete peers[peer]
      delete grants[peer]
      atomic(gatewayFile, { ...current, peers })
      atomic(grantsFile, grants)
    } else {
      const store = openPairedLan(root)
      try { if (!store.list().some(row => row.id === peer)) throw invalid() }
      finally { store.close() }
      const credential = typeof peers[peer] === 'string' && /^[a-f0-9]{64}$/.test(peers[peer]) ? peers[peer] : secret()
      peers[peer] = credential
      grants[peer] = { credentialHash: sha256(credential), read: true, passiveRecall: true, write: access === 'write' }
      atomic(grantsFile, grants)
      atomic(gatewayFile, { ...current, peers })
    }
    return { peerId: peer, generation, access }
  } finally { rmdirSync(lock) }
}
