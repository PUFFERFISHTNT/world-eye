import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readPrivatePolicy } from '../private-policy.mjs'

export const PRESENCE_HTTP = '/world-eye/v1/presence'

export async function openPresenceRuntime({ configFile, dispatch }) {
  if (!dispatch?.verifyDeviceGeneration) throw new Error('Presence authority needs the device registry')
  const { file, workspace, persona, memoryGeneration, grantsFile, moduleFile } = readPrivatePolicy(configFile)
  if (typeof file !== 'string' || !isAbsolute(file) ||
      (moduleFile !== undefined && (typeof moduleFile !== 'string' || !isAbsolute(moduleFile)))) {
    throw new Error('Presence requires a private database and a local World Eye module')
  }
  function grants() {
    const data = readPrivatePolicy(grantsFile)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid presence grants')
    return data
  }
  grants()
  const { openPresenceAuthority, createPresenceHttp } = await import(moduleFile ? pathToFileURL(moduleFile).href : 'dsh-world-eye/presence-authority')
  const authority = openPresenceAuthority({ file, workspace, persona, memoryGeneration })
  try {
    const handle = createPresenceHttp({ authority, authenticateDevice({ id, credential }) {
      const generation = dispatch.verifyDeviceGeneration(id, credential)
      if (!generation) return null
      const configured = grants()
      const grant = Object.hasOwn(configured, id) ? configured[id] : null
      if (grant?.deviceGeneration !== generation) return { id, generation, view: false }
      return { id, generation, view: grant.view === true, owner: grant.owner === true, platform: grant.hostPlatform }
    } })
    return { handle, close: () => authority.close() }
  } catch (error) { authority.close(); throw error }
}
