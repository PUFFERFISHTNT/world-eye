#!/usr/bin/env node
import { timingSafeEqual } from 'node:crypto'
import { chmod, lstat, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJournal, createMemoryHttp } from '../kernel/hub/authority.mjs'
import { checkMemorySocket, isPrivateOwner, readPrivateMemoryJson } from '../kernel/hub/private-memory-config.mjs'
import { hubError, sha256 } from '../kernel/hub/types.mjs'

const invalid = () => hubError('BAD_MEMORY_AUTHORITY_CONFIG', 'Expected a private local memory authority configuration')
const policy = file => readPrivateMemoryJson(file, { maxBytes: 32768, code: 'BAD_MEMORY_AUTHORITY_CONFIG' })
const proof = /^[a-f0-9]{64}$/

async function dropStaleSocket(file) {
  const previous = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!previous) return
  if (!previous.isSocket() || !isPrivateOwner(previous)) throw invalid()
  const vacant = await new Promise(resolve => {
    const peer = createConnection({ path: file })
    const answer = value => { resolve(value); peer.destroy() }
    peer.setTimeout(300, () => answer(false))
    peer.once('connect', () => answer(false))
    peer.once('error', error => answer(error.code === 'ECONNREFUSED'))
  })
  if (!vacant) throw hubError('MEMORY_SOCKET_IN_USE', 'Another service owns this memory socket')
  const latest = await lstat(file)
  if (latest.ino !== previous.ino || latest.dev !== previous.dev) throw invalid()
  await unlink(file)
}

export async function serveLocalMemory(configFile) {
  const { socket, journalPath, generation, grantsFile } = policy(configFile)
  checkMemorySocket(socket, { listening: false })
  if (typeof journalPath !== 'string' || !isAbsolute(journalPath) ||
      typeof grantsFile !== 'string' || !isAbsolute(grantsFile) || !/^[a-zA-Z0-9_-]{1,80}$/.test(generation ?? '')) throw invalid()
  const parent = await lstat(dirname(journalPath))
  const repo = await lstat(journalPath)
  if (!parent.isDirectory() || !isPrivateOwner(parent) || !repo.isDirectory() || !isPrivateOwner(repo)) throw invalid()
  policy(grantsFile)
  const journal = createJournal({ repoDir: journalPath })
  let server
  try {
    if (!await journal.readRef()) throw invalid()
    await journal.init()
    await journal.readSnapshot()
    await dropStaleSocket(socket)
    const handler = createMemoryHttp({ journal, generation, allowExplicitRecall: true, allowLocalCatalog: true, authenticateDevice({ id, credential }) {
      const grants = policy(grantsFile)
      const grant = Object.hasOwn(grants, id) ? grants[id] : null
      if (!proof.test(grant?.credentialHash ?? '') ||
          !timingSafeEqual(Buffer.from(sha256(credential), 'hex'), Buffer.from(grant.credentialHash, 'hex'))) return null
      return { actor: id, read: grant.read === true, write: grant.write === true,
        explicitRecall: grant.explicitRecall === true, passiveRecall: grant.passiveRecall === true, derive: grant.derive === true,
        consoleHistory: grant.consoleHistory === true }
    } })
    server = createServer({ requestTimeout: 12000, headersTimeout: 5000, keepAliveTimeout: 1000,
      connectionsCheckingInterval: 1000, maxHeaderSize: 8192 }, handler)
    await new Promise((done, fail) => {
      server.once('error', fail)
      server.listen(socket, () => { server.off('error', fail); done() })
    })
    await chmod(socket, 0o600)
    checkMemorySocket(socket)
    let closing
    return { close: () => closing ??= new Promise((done, fail) => server.close(error => error ? fail(error) : done()))
      .finally(() => journal.release()) }
  } catch (error) {
    if (server?.listening) await new Promise(done => server.close(done))
    await journal.release()
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.umask(0o077)
    const memory = await serveLocalMemory(process.argv[2])
    console.log('World Eye local memory authority is ready')
    let stopping = false
    const stop = async () => {
      if (stopping) return
      stopping = true
      try { await memory.close() } catch { process.exitCode = 1 }
    }
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, stop)
  } catch (error) {
    console.error('Could not start local memory authority: ' + (error.code || error.name))
    process.exitCode = 1
  }
}
