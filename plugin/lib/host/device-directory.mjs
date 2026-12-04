import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

const idPattern = /^[a-z0-9][a-z0-9.-]{0,63}$/
const platforms = new Set(['darwin', 'win32', 'linux', 'android', 'unknown'])

function loadBinding(path) {
  if (!isAbsolute(path)) throw new Error('A private absolute device config path is required')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.size > 16384 || (process.platform !== 'win32' && file.mode & 0o077)) {
      throw new Error('Device config must be private')
    }
    const { url, id, token, authorityId } = JSON.parse(readFileSync(fd, 'utf8'))
    return { url, id, token, authorityId }
  } finally { closeSync(fd) }
}

export async function readPairedDirectory(path, { load = loadBinding, fetcher = fetch } = {}) {
  const { url, id, token, authorityId } = load(path)
  const origin = new URL(url)
  const loopback = ['127.0.0.1', '[::1]'].includes(origin.hostname)
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/' ||
      !(origin.protocol === 'https:' || (loopback && origin.protocol === 'http:')) ||
      !idPattern.test(id || '') || !/^[A-Za-z0-9_-]{32,128}$/.test(token || '') ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(authorityId || '')) throw new Error('Bad device directory binding')
  const res = await fetcher(origin.origin + '/we/v1/devices', {
    headers: { authorization: 'Bearer ' + token, 'x-we-device': id },
    signal: AbortSignal.timeout(1800), redirect: 'error', cache: 'no-store',
  })
  if (!res.ok || !res.headers.get('content-type')?.startsWith('application/json') || !res.body) throw new Error('Device directory unavailable')
  const chunks = []
  let bytes = 0
  for await (const chunk of res.body) {
    bytes += chunk.length
    if (bytes > 256 * 1024) throw new Error('Device directory too large')
    chunks.push(chunk)
  }
  const reply = JSON.parse(Buffer.concat(chunks).toString())
  if (reply.ok !== true || reply.authorityId !== authorityId || !Array.isArray(reply.devices)) throw new Error('Wrong device directory')
  const keys = new Set()
  const nodes = reply.devices.map(row => {
    if (!row || typeof row.key !== 'string' || !row.key.startsWith('paired:') || !idPattern.test(row.key.slice(7)) ||
        keys.has(row.key) || typeof row.name !== 'string' || !row.name || row.name.length > 160 ||
        !platforms.has(row.platform) || typeof row.online !== 'boolean' || typeof row.revoked !== 'boolean' ||
        !Number.isSafeInteger(row.revision) || (row.lastSeen !== null && !Number.isSafeInteger(row.lastSeen))) {
      throw new Error('Invalid device directory')
    }
    keys.add(row.key)
    return { nodeId: row.key, name: row.name, platform: row.platform, online: row.online && !row.revoked,
      revoked: row.revoked, revision: row.revision, lastSeenAt: row.lastSeen, self: false, workspaces: [] }
  })
  return { selfId: 'paired:' + id, nodes }
}
