import { lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// A directory opts this host into the authority independently of any launcher.
// Keep it in place during provisioning or rotation; until the private binding
// file is ready, access fails closed. A pairing companion uses its own root.
export function sharedMemoryTarget(root, env = process.env) {
  if (root) {
    const directory = join(root, 'state', 'memory-authority')
    try {
      const info = lstatSync(directory)
      if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) ||
          (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) return { mode: 'unavailable' }
      // Native Tide shares the working data root with the desktop, but it
      // never inherits the desktop's grant to retrieve private originals.
      return { mode: 'remote', file: join(directory, env.WORLD_EYE_TIDE_ATTEMPT ? 'tide-binding.json' : 'binding.json') }
    } catch (error) {
      if (error.code !== 'ENOENT') return { mode: 'unavailable' }
    }
  }
  const file = env.WORLD_EYE_MEMORY_REMOTE_CONFIG
  if (file) return isAbsolute(file) && !env.WORLD_EYE_TIDE_ATTEMPT ? { mode: 'remote', file } : { mode: 'unavailable' }
  const journal = env.WORLD_EYE_MEMORY_VIEW_JOURNAL
  const generation = env.WORLD_EYE_MEMORY_VIEW_GENERATION
  if (journal || generation) {
    if (!journal || !isAbsolute(journal) || !/^[a-zA-Z0-9_-]{1,80}$/.test(generation ?? '')) return { mode: 'unavailable' }
    return { mode: 'journal', journal, generation }
  }
  return null
}
