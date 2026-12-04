import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { hubError } from './types.mjs'

export const isPrivateOwner = info => (!process.getuid || info.uid === process.getuid()) &&
  (process.platform === 'win32' || (info.mode & 0o077) === 0)

export function readPrivateMemoryJson(file, { maxBytes = 8192, code = 'BAD_MEMORY_BINDING' } = {}) {
  const invalid = () => hubError(code, 'Private memory configuration is missing or invalid')
  if (typeof file !== 'string' || !isAbsolute(file)) throw invalid()
  let fd
  try {
    if (!lstatSync(file).isFile()) throw invalid()
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = fstatSync(fd)
    if (!info.isFile() || !isPrivateOwner(info) || info.size > maxBytes) throw invalid()
    const bytes = Buffer.alloc(maxBytes + 1)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) break
      offset += count
    }
    if (offset > maxBytes) throw invalid()
    const value = JSON.parse(bytes.subarray(0, offset).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
    return value
  } catch { throw invalid() }
  finally { if (fd !== undefined) closeSync(fd) }
}

export function checkMemorySocket(path, { listening = true } = {}) {
  const invalid = () => hubError('BAD_MEMORY_SOCKET', 'Memory requires a private local socket')
  if (process.platform === 'win32' || typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') ||
      Buffer.byteLength(path) > 100) throw invalid()
  try {
    const parent = lstatSync(dirname(path))
    if (!parent.isDirectory() || !isPrivateOwner(parent)) throw invalid()
    if (listening) {
      const entry = lstatSync(path)
      if (!entry.isSocket() || !isPrivateOwner(entry)) throw invalid()
    }
  } catch { throw invalid() }
  return path
}
