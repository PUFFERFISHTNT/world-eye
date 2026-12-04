import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { LEGACY_ARCHIVE_PATH, LEGACY_HOT_PATH, legacyBlobOid, readLegacyBaseline } from '../../kernel/hub/legacy-memory.mjs'
import { catalogRow, checkCatalogPage } from '../../kernel/hub/memory-catalog.mjs'
import { hubError, sha256 } from '../../kernel/hub/types.mjs'
import { sharedMemoryTarget } from '../../kernel/memory-target.mjs'
import { legacyMemoryReadable } from '../../kernel/memory-write-lock.mjs'
import { connectMemoryBinding, readMemoryRemoteBinding, readRemoteMemoryStarMap } from './memory-remote.mjs'

const unavailable = () => hubError('MEMORY_AUXILIARY_UNAVAILABLE', 'The current memory source is unavailable')
const filesLimit = 24 * 1024 * 1024
const roomLimit = 10

function binding(root, role) {
  const target = sharedMemoryTarget(root, {})
  if (target?.mode !== 'remote') {
    if (target || !legacyMemoryReadable(root)) throw unavailable()
    return null
  }
  const config = readMemoryRemoteBinding(join(root, 'state', 'memory-authority', `${role}-binding.json`))
  if (!config.socket) throw unavailable()
  return config
}

function paths(root) {
  const archive = join(root, 'memory', 'archive')
  const dir = lstatSync(archive, { throwIfNoEntry: false })
  if (dir && !dir.isDirectory()) throw unavailable()
  const history = dir ? readdirSync(archive).map(name => `memory/archive/${name}`).filter(name => LEGACY_ARCHIVE_PATH.test(name)).sort() : []
  let total = 0
  const files = [LEGACY_HOT_PATH, ...history].map(name => {
    const info = lstatSync(join(root, name), { throwIfNoEntry: false, bigint: true })
    if (!info && name === LEGACY_HOT_PATH) return { name, sig: 'missing' }
    if (!info?.isFile() || info.size > BigInt(filesLimit) || (total += Number(info.size)) > filesLimit) throw unavailable()
    return { name, sig: `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` }
  })
  return { files, sig: JSON.stringify(files) }
}

/** Shared adapter for local clients that previously opened records.jsonl.
 * Each profile reads its own grant. Once the legacy store is fenced or this
 * host is enrolled, no error, absent grant or cached value can reopen it.
 */
export function createAuxiliaryMemory(root) {
  let legacyCache
  function legacy() {
    const source = paths(root)
    if (legacyCache?.sig === source.sig && legacyMemoryReadable(root)) return legacyCache.catalog
    const files = source.files.map(({ name, sig }) => {
      const text = sig === 'missing' ? '' : readFileSync(join(root, name), 'utf8')
      return { path: name, text, oid: legacyBlobOid(text, 'sha256') }
    })
    if (source.sig !== paths(root).sig || !legacyMemoryReadable(root)) throw unavailable()
    const checkpoint = sha256(JSON.stringify(files.map(({ path, oid }) => [path, oid])))
    const { rows, superseded } = readLegacyBaseline({ commit: checkpoint, files })
    const current = [...rows.values()].filter(item => !item.archived && !superseded.has(item.row.id))
      .map(item => catalogRow(item.row)).filter(Boolean)
      .sort((a, b) => b.ts.localeCompare(a.ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const catalog = { source: 'legacy', generation: null, checkpoint, rows: current }
    legacyCache = { sig: source.sig, catalog }
    return catalog
  }

  return {
    async dashboard() {
      try {
        const config = binding(root, 'cabin')
        const map = config ? await readRemoteMemoryStarMap(null, { load: () => config }) : null
        const rows = map ? map.nodes.filter(node => node.status === 'current') : legacy().rows
        return { status: 'ready', source: map ? 'shared' : 'legacy', total: map?.currentTotal ?? rows.length,
          recent: rows.slice(0, roomLimit).map(({ gist, kind, ts }) => ({ gist, kind, at: ts.slice(0, 16).replace('T', ' ') })) }
      } catch { return { status: 'unavailable', total: null, recent: [] } }
    },
    async catalog(role) {
      if (!['insights', 'ledger', 'console'].includes(role)) throw unavailable()
      const history = role === 'console'
      for (let attempt = 0; attempt < 2; attempt++) {
        const config = binding(root, role)
        if (!config) {
          if (history) throw unavailable()
          return legacy()
        }
        const client = connectMemoryBinding(config)
        const rows = []
        const ids = new Set()
        let checkpoint, total, offset = 0
        try {
          do {
            const page = checkCatalogPage(await (history ? client.consoleCatalog : client.catalog)(checkpoint, offset),
              { generation: config.generation, checkpoint, total, offset, history })
            for (const row of page.rows) {
              if (ids.has(row.id)) throw unavailable()
              ids.add(row.id)
              rows.push(row)
            }
            checkpoint = page.checkpoint
            total = page.total
            offset = page.nextOffset
          } while (offset !== null)
          if (history) {
            const latest = binding(root, role)
            if (!latest || ['socket', 'id', 'credential', 'generation'].some(key => latest[key] !== config[key]) ||
                rows.some(row => row.supersedes.split(',').some(id => id && !ids.has(id)))) throw unavailable()
          }
          return { source: 'shared', generation: config.generation, checkpoint, rows }
        } catch (error) {
          if (attempt || error.code !== 'MEMORY_RESNAPSHOT') throw error
        }
      }
      throw unavailable()
    },
  }
}
