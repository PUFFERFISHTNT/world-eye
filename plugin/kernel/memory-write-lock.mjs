import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { sharedMemoryTarget } from './memory-target.mjs'

const require = createRequire(import.meta.url)
let sqlite
const unavailable = () => ({
  ok: false, status: 'pending', code: 'MEMORY_WRITE_UNAVAILABLE',
  error: '未写入记忆：本机无法取得写锁，请稍后重试。',
})
export const frozenMemory = () => ({
  ok: false, status: 'rejected', code: 'LEGACY_MEMORY_FROZEN',
  error: '旧记忆库已停止写入。请使用共享记忆；当前原话未保存到旧库。',
})
const fenceIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const memoryDbPath = root => join(root, 'state', 'memory-write.sqlite')

export function legacyMemoryReadable(root) {
  if (sharedMemoryTarget(root)) return false
  const file = memoryDbPath(root)
  let db
  try {
    const info = lstatSync(file, { throwIfNoEntry: false })
    if (!info) return true
    if (!info.isFile() || (process.getuid && info.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (info.mode & 0o077))) return false
    sqlite ||= require('node:sqlite').DatabaseSync
    db = new sqlite(file, { readOnly: true })
    return !fence(db)
  } catch {
    return false
  } finally {
    db?.close()
  }
}

function openMemoryTransaction(file, waitMs, { create = true } = {}) {
  sqlite ||= require('node:sqlite').DatabaseSync
  if (create) mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const fd = openSync(file, constants.O_WRONLY | (create ? constants.O_CREAT : 0) | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || (process.getuid && info.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (info.mode & 0o077))) throw Error('Unsafe memory lock file')
  } finally { closeSync(fd) }
  const db = new sqlite(file)
  try {
    const limit = Number.isSafeInteger(waitMs) ? Math.min(2000, Math.max(0, waitMs)) : 2000
    db.exec('PRAGMA busy_timeout=' + limit + '; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    return db
  } catch (error) { db.close(); throw error }
}

function fence(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_memory_fence'").get()) return null
  const row = db.prepare('SELECT fence_id AS fenceId, frozen_at AS frozenAt FROM legacy_memory_fence WHERE singleton=1').get()
  if (!row || !fenceIdPattern.test(row.fenceId) || !Number.isFinite(Date.parse(row.frozenAt))) throw Error('Invalid memory fence')
  return { ...row }
}

/** Freeze only after the current writer has released the same OS lock. Live
 * writers see the committed fence even if they were opened before migration.
 * No application API can thaw it and silently reintroduce a second writer.
 */
export function freezeLegacyMemory(root, fenceId, { waitMs = 2000, resumeOnly = false } = {}) {
  if (!fenceIdPattern.test(fenceId || '')) throw new TypeError('A cutover UUID is required')
  const missingFence = () => Object.assign(new Error('Staged baseline has no matching local memory fence'), { code: 'MEMORY_FENCE_MISSING' })
  let db
  try { db = openMemoryTransaction(memoryDbPath(root), waitMs, { create: !resumeOnly }) }
  catch (error) {
    if (resumeOnly && error.code === 'ENOENT') throw missingFence()
    throw error
  }
  try {
    let value = fence(db)
    if (value && value.fenceId !== fenceId) {
      throw Object.assign(new Error('Memory is frozen for a different cutover'), { code: 'MEMORY_FENCE_CONFLICT' })
    }
    if (!value) {
      if (resumeOnly) throw missingFence()
      value = { fenceId, frozenAt: new Date().toISOString() }
      db.exec('CREATE TABLE legacy_memory_fence (singleton INTEGER PRIMARY KEY CHECK (singleton=1), fence_id TEXT NOT NULL, frozen_at TEXT NOT NULL)')
      db.prepare('INSERT INTO legacy_memory_fence VALUES (1, ?, ?)').run(value.fenceId, value.frozenAt)
    }
    db.exec('COMMIT')
    return value
  } finally { db.close() }
}

// Use the OS lock underneath SQLite. A crashed process cannot leave a
// permanent lock, and a slow writer cannot have its lock stolen by a timer.
export function createMemoryWriter(root, { waitMs = 2000, file = memoryDbPath(root), respectAuthority = true } = {}) {
  let holding = false
  return function withMemoryLock(write) {
    if (respectAuthority && sharedMemoryTarget(root)) return frozenMemory()
    if (holding) return write()
    let db
    try {
      db = openMemoryTransaction(file, waitMs)
      if (respectAuthority && fence(db)) {
        db.close()
        return frozenMemory()
      }
    } catch {
      try { db?.close() } catch {}
      return unavailable()
    }
    holding = true
    try {
      return write()
    } finally {
      holding = false
      // Appended/archived records are files; the transaction only locks them
      // and reads the cutover fence. Only freezeLegacyMemory commits metadata.
      try { db.exec('ROLLBACK') } finally { db.close() }
    }
  }
}

// Git can rewrite tracked legacy files in a subprocess. Hold the same fence
// until that subprocess is done, without sharing a reentrant writer closure.
export async function withLegacyMemoryMaintenance(root, maintain, { waitMs = 0 } = {}) {
  if (sharedMemoryTarget(root)) return frozenMemory()
  let db
  try {
    db = openMemoryTransaction(memoryDbPath(root), waitMs)
    if (fence(db)) {
      db.close()
      return frozenMemory()
    }
  } catch {
    try { db?.close() } catch {}
    return unavailable()
  }
  try {
    return await maintain()
  } finally {
    try { db.exec('ROLLBACK') } finally { db.close() }
  }
}
