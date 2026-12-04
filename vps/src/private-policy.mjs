import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export function readPrivatePolicy(file) {
  const invalid = () => new Error('Invalid private authority policy')
  if (typeof file !== 'string' || !isAbsolute(file)) throw invalid()
  const max = 64 * 1024
  let fd
  try {
    if (!lstatSync(file).isFile()) throw invalid()
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > max || (process.getuid && info.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) throw invalid()
    const bytes = Buffer.alloc(max + 1)
    let offset = 0
    while (offset < bytes.length) {
      const chunk = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!chunk) break
      offset += chunk
    }
    if (offset > max) throw invalid()
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)))
  } catch { throw invalid() }
  finally { if (fd !== undefined) closeSync(fd) }
}

