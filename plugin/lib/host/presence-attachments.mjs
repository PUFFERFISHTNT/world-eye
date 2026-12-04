import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const tideFileCount = 4
export const tideFileBytes = 4 * 1024 * 1024
export const tideFileQuota = 512 * 1024 * 1024
export const tideFileHash = bytes => createHash('sha256').update(bytes).digest('hex')

// Use portable names, including on Windows, without accepting paths or
// allowing control characters, misleading separators or device names.
export function tideFileName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 180 && name.isWellFormed() &&
    name === name.trim() && !name.startsWith('.') && !name.endsWith('.') &&
    !/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name) &&
    !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name)
}

export function decodeTideFiles(input) {
  if (!Array.isArray(input) || input.length > tideFileCount) return null
  let total = 0
  const out = []
  for (const file of input) {
    if (!file || typeof file !== 'object' || Object.keys(file).length !== 3 || !tideFileName(file.name) ||
        typeof file.data !== 'string' || file.data.length > Math.ceil((tideFileBytes - total) / 3) * 4 ||
        !/^[a-f0-9]{64}$/.test(file.sha256 ?? '')) return null
    const bytes = Buffer.from(file.data, 'base64')
    total += bytes.length
    if (!bytes.length || total > tideFileBytes || bytes.toString('base64') !== file.data ||
        tideFileHash(bytes) !== file.sha256) return null
    out.push({ name: file.name, bytes, sha256: file.sha256 })
  }
  return out
}

export function isTideFiles(files) {
  let total = 0
  return Array.isArray(files) && files.length <= tideFileCount && files.every(file =>
    tideFileName(file?.name) && Buffer.isBuffer(file.bytes) && file.bytes.length > 0 &&
    (total += file.bytes.length) <= tideFileBytes && tideFileHash(file.bytes) === file.sha256)
}

// The runner gets an isolated scratch directory. Only explicitly named
// regular exports can become reply attachments; neither HTTP nor the model
// can name an arbitrary host path for this tool to open.
export function createTideFileScratch() {
  const root = mkdtempSync(join(tmpdir(), 'world-eye-tide-'))
  const outgoing = join(root, 'out')
  mkdirSync(outgoing, { mode: 0o700 })
  const outputDir = lstatSync(outgoing)
  process.once('exit', () => { try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } })
  return {
    outgoing,
    materialize({ id, name, sha256, bytes }) {
      if (tideFileHash(bytes) !== sha256) return null
      const dir = mkdtempSync(join(root, id + '-'))
      const path = join(dir, name)
      writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' })
      return path
    },
    exports(names) {
      if (!Array.isArray(names) || names.length > tideFileCount || new Set(names).size !== names.length ||
          names.some(name => !tideFileName(name))) return null
      const stat = lstatSync(outgoing)
      if (!stat.isDirectory() || stat.dev !== outputDir.dev || stat.ino !== outputDir.ino) return null
      let remaining = tideFileBytes
      return names.map(name => {
        const fd = openSync(join(outgoing, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const stat = fstatSync(fd)
          if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > remaining) {
            throw new Error('bad_tide_export')
          }
          const bytes = Buffer.alloc(stat.size)
          for (let offset = 0; offset < bytes.length;) {
            const length = readSync(fd, bytes, offset, bytes.length - offset, null)
            if (!length) throw new Error('tide_export_changed')
            offset += length
          }
          if (fstatSync(fd).size !== stat.size) throw new Error('tide_export_changed')
          remaining -= bytes.length
          return { name, sha256: tideFileHash(bytes), bytes }
        } finally { closeSync(fd) }
      })
    },
  }
}
