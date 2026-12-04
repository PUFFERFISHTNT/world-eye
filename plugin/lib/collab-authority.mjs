import { existsSync } from 'node:fs'
import { join } from 'node:path'

// Keep the collaboration feature optional for hosts with older Node 22 builds.
let openTaskStore
try { ({ openTaskStore } = await import('./collab-tasks.mjs')) } catch (error) {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error
}
const stores = new Map()

export function taskAuthority(root) {
  const file = join(root, 'state', 'dispatch.sqlite')
  if (!existsSync(file)) return null
  if (!openTaskStore) throw new Error('Task dispatch requires Node.js 22.13 or later')
  if (!stores.has(file)) stores.set(file, openTaskStore(file))
  return stores.get(file)
}
