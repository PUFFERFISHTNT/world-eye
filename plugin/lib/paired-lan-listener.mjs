import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pidAlive } from './dsh-web.mjs'
import { pairedLanEndpoint } from './paired-lan-store.mjs'

export const pairedListenerPath = root => join(root, 'state', 'paired-lan-listener.json')

export function readPairedLanListener(root) {
  try {
    const state = JSON.parse(readFileSync(pairedListenerPath(root), 'utf8'))
    if (pairedLanEndpoint(state.base, state.pin) && Number.isSafeInteger(state.pid) && pidAlive(state.pid)) {
      return { base: state.base, pin: state.pin,
        ...(typeof state.keyPin === 'string' && /^[a-f0-9]{64}$/.test(state.keyPin) ? { keyPin: state.keyPin } : {}) }
    }
  } catch { /* absent, incomplete or invalid registration */ }
  return null
}
