import { createHmac, randomBytes } from 'node:crypto'
import { constants, closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveWatchSettings, settingsPatch, settingsRev } from './collab-settings-schema.mjs'

const flags = constants.O_RDONLY | constants.O_NOFOLLOW
function readJson(file, optional = false) {
  let fd
  try { fd = openSync(file, flags) }
  catch (error) { if (optional && error.code === 'ENOENT') return { raw: '', data: {} }; throw error }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 512 * 1024) throw new Error('INVALID_SETTINGS_SOURCE')
    const raw = readFileSync(fd, 'utf8')
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('INVALID_SETTINGS_SOURCE')
    return { raw, data }
  } finally { closeSync(fd) }
}

function atomicFile(path, raw, confirm = () => {}) {
  const temp = path + '.tmp-' + randomBytes(12).toString('hex')
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, raw, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
    confirm()
    renameSync(temp, path)
  } finally {
    try { unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

export function openLocalSettings(root) {
  if (!isAbsolute(root)) throw new Error('SETTINGS_ROOT_REQUIRED')
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const path = join(state, 'device-settings.sqlite')
  const fd = openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()))) {
      throw new Error('SETTINGS_STATE_NOT_PRIVATE')
    }
  } finally { closeSync(fd) }
  const db = new DatabaseSync(path)
  const configPath = join(root, 'config.json')
  const localPath = join(root, 'device.local.json')
  try {
    db.exec('PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS local_settings_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.prepare("INSERT OR IGNORE INTO local_settings_meta VALUES('key',?)").run(randomBytes(32).toString('hex'))
  } catch (error) { db.close(); throw error }
  const key = db.prepare("SELECT value FROM local_settings_meta WHERE key='key'").get().value
  function current() {
    const local = readJson(localPath, true)
    const base = readJson(configPath, true)
    const rev = createHmac('sha256', key).update(JSON.stringify([base.raw, local.raw])).digest('hex')
    return { local, base, view: { rev, ...resolveWatchSettings(base.data, local.data) } }
  }
  return {
    read: () => current().view,
    close: () => db.close(),
    apply({ rev, patch }) {
      const changes = settingsPatch(patch)
      if (!changes || !settingsRev(rev)) throw new Error('BAD_SETTINGS_REQUEST')
      db.exec('BEGIN IMMEDIATE')
      try {
        const original = current()
        if (original.view.rev !== rev) return { outcome: 'conflict', view: original.view }
        const data = original.local.data
        if (data.settings !== undefined && (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings))) {
          throw new Error('INVALID_LOCAL_SETTINGS')
        }
        const prior = data.settings || {}
        const settings = { ...prior }
        for (const [k, v] of Object.entries(changes)) {
          if (v === null) delete settings[k]
          else settings[k] = v
        }
        if (JSON.stringify(prior) !== JSON.stringify(settings)) {
          atomicFile(join(state, 'device-settings.previous.json'), original.local.raw || '{}\n')
          try {
            atomicFile(localPath, JSON.stringify({ ...data, settings }, null, 2) + '\n', () => {
              if (current().view.rev !== rev) throw new Error('CHANGED_DURING_WRITE')
            })
          } catch (error) {
            if (error.message === 'CHANGED_DURING_WRITE') return { outcome: 'conflict', view: current().view }
            throw error
          }
        }
        const view = current().view
        const applied = Object.entries(changes).every(([k, v]) => view.overrides[k] === v)
        return { outcome: applied ? 'applied' : 'conflict', view }
      } finally {
        // The SQLite lock only serializes writers; the JSON replacement is atomic.
        db.exec('ROLLBACK')
      }
    },
  }
}
