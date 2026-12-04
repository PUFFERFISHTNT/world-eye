import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readPrivatePolicy } from '../private-policy.mjs'

export const MEMORY_HTTP = '/world-eye/v1/memory'

/** Server adapter for the installed World Eye kernel; no second implementation. */
export async function openMemoryRuntime({ configFile, dispatch }) {
  if (!dispatch?.verifyDeviceGeneration) throw new Error('Memory authority needs the device registry')
  const { journalPath, generation, grantsFile, moduleFile, allowExplicitRecall } = readPrivatePolicy(configFile)
  if (typeof journalPath !== 'string' || !isAbsolute(journalPath) ||
      (moduleFile !== undefined && (typeof moduleFile !== 'string' || !isAbsolute(moduleFile)))) {
    throw new Error('Memory requires an existing journal and a local World Eye module')
  }
  const loadGrants = () => {
    const grants = readPrivatePolicy(grantsFile)
    if (!grants || typeof grants !== 'object' || Array.isArray(grants)) throw new Error('Invalid memory grants')
    return grants
  }
  loadGrants()
  const { createJournal, createMemoryHttp } = await import(moduleFile ? pathToFileURL(moduleFile).href : 'dsh-world-eye/memory-authority')
  const journal = createJournal({ repoDir: journalPath })
  await journal.readRef() // Configuration alone must not create a new repository.
  try {
    await journal.init()
    const handle = createMemoryHttp({ journal, generation, allowExplicitRecall: allowExplicitRecall === true, authenticateDevice({ id, credential }) {
      const proof = dispatch.verifyDeviceGeneration(id, credential)
      if (!proof) return null
      const grants = loadGrants()
      const assigned = Object.hasOwn(grants, id) ? grants[id] : null
      const grant = assigned?.deviceGeneration === proof ? assigned : null
      return {
        actor: id,
        read: grant?.read === true,
        write: grant?.write === true,
        passiveRecall: grant?.passiveRecall === true,
        explicitRecall: grant?.explicitRecall === true,
      }
    } })
    let cached
    async function ownerSummary() {
      const head = await journal.readRef()
      if (cached?.revision === head) return { ...cached, observedAt: Date.now() }
      const { head: revision, memoryHistory, lastSeq: cursor } = await journal.readSnapshot()
      const rows = [...memoryHistory.records.values()].filter(({ row, tombstoned }) => !tombstoned && !row.consolidation)
      const recent = rows
        .filter(({ row, archived }) => !archived && !memoryHistory.superseded.has(row.id))
        .sort((a, b) => b.seq - a.seq || Date.parse(b.row.ts) - Date.parse(a.row.ts) || a.row.id.localeCompare(b.row.id))
        .slice(0, 20)
        .map(({ row }) => ({ gist: [...row.gist].slice(0, 160).join(''), kind: row.kind, at: row.ts }))
      cached = { revision, generation, cursor, count: rows.length, recent }
      return { ...cached, observedAt: Date.now() }
    }
    return { handle, ownerSummary, close: () => journal.release() }
  } catch (error) {
    await journal.release()
    throw error
  }
}
