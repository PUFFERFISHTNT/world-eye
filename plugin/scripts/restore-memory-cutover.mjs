#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rename, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { promisify } from 'node:util'
import { createJournal } from '../kernel/hub/journal.mjs'
import { LEGACY_BOOTSTRAP, readLegacyBootstrap } from '../kernel/hub/legacy-memory.mjs'
import { hubError } from '../kernel/hub/types.mjs'

const run = promisify(execFile)
const stop = code => { throw hubError(code, 'Offline memory restore stopped') }
const owned = info => (!process.getuid || info.uid === process.getuid()) &&
  (process.platform === 'win32' || (info.mode & 0o077) === 0)
const checkpointPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const privateFile = async (path, limit) => {
  const entry = await lstat(path)
  if (!entry.isFile() || !owned(entry) || !entry.size || entry.size > limit) stop('UNSAFE_MEMORY_HANDOFF')
  return entry
}

/** First activation only. Restore to a fresh container under the service
 * account. Neither an existing authority nor an advanced checkpoint is
 * overwritten. The private descriptor and bundle never go to a remote Git.
 */
export async function restoreMemoryCutover({ staging, target }) {
  if (!staging || !target || !isAbsolute(staging) || !isAbsolute(target)) stop('USAGE')
  if (!(await lstat(staging)).isDirectory()) stop('UNSAFE_MEMORY_HANDOFF')
  const transfer = await realpath(staging)
  if (!owned(await lstat(transfer))) stop('UNSAFE_MEMORY_HANDOFF')
  const output = join(await realpath(dirname(resolve(target))), basename(resolve(target)))
  await lstat(output).then(() => stop('MEMORY_TARGET_EXISTS'), error => { if (error.code !== 'ENOENT') throw error })
  const descriptor = join(transfer, 'cutover.json')
  const bundle = join(transfer, 'mac-baseline.bundle')
  await privateFile(descriptor, 8192)
  await privateFile(bundle, 128 * 1024 * 1024)
  const fd = await open(descriptor, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  let data
  try {
    const info = await fd.stat()
    if (!info.isFile() || !owned(info) || info.size > 8192) stop('UNSAFE_MEMORY_HANDOFF')
    data = JSON.parse(await fd.readFile('utf8'))
  } catch { stop('BAD_MEMORY_HANDOFF') }
  finally { await fd.close() }
  if (data?.backup !== 'mac-baseline.bundle' || data.sourceDevice !== 'mac' ||
      !checkpointPattern.test(data.checkpoint ?? '') || !/^[a-f0-9]{64}$/.test(data.digest ?? '') ||
      (data.retainedDigest !== undefined && (typeof data.retainedDigest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(data.retainedDigest)))) stop('BAD_MEMORY_HANDOFF')
  const scratch = await mkdtemp(join(dirname(output), '.memory-restore-'))
  const git = async (...args) => {
    try {
      await run('git', args, { cwd: scratch, windowsHide: true, timeout: 45000, env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0',
      } })
    } catch { stop('MEMORY_BUNDLE_RESTORE_FAILED') }
  }
  let outputCreated = false
  try {
    const repoDir = join(scratch, 'authority.git')
    await git('clone', '--quiet', '--bare', '--', bundle, repoDir)
    await git('--git-dir=' + repoDir, 'remote', 'remove', 'origin')
    if (process.platform !== 'win32') await chmod(repoDir, 0o700)
    await git('--git-dir=' + repoDir, 'fsck', '--no-reflogs', '--strict')
    const journal = createJournal({ repoDir })
    try {
      const { head, events } = await journal.readEvents()
      const first = events[0]
      if (head !== data.checkpoint || events.length !== 1 || first.type !== LEGACY_BOOTSTRAP ||
          first.data.digest !== data.digest || first.data.retained?.digest !== data.retainedDigest) {
        stop('MEMORY_HANDOFF_PARITY_FAILED')
      }
      readLegacyBootstrap(first.data)
      // The entire snapshot must replay before the directory is published.
      const { head: replayed, lastSeq, memoryHistory } = await journal.readSnapshot()
      if (replayed !== head || lastSeq !== 1) stop('MEMORY_HANDOFF_PARITY_FAILED')
      try { await mkdir(output, { mode: 0o700 }) }
      catch (error) { if (error.code === 'EEXIST') stop('MEMORY_TARGET_EXISTS'); throw error }
      outputCreated = true
      await rename(repoDir, join(output, 'authority.git'))
      return { restored: true, active: false, records: memoryHistory.records.size, seq: lastSeq, checkpoint: head,
        ...(data.retainedDigest ? { retained: memoryHistory.retained.size } : {}) }
    } finally { await journal.release() }
  } catch (error) {
    // Never remove a target we didn't create, or a repository that made it
    // through publication. rmdir removes only an incomplete empty container.
    if (outputCreated) await rmdir(output).catch(() => {})
    throw error
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { staging: { type: 'string' }, target: { type: 'string' } } })
    console.log(JSON.stringify(await restoreMemoryCutover(values)))
  } catch (error) {
    console.error('Offline memory restore failed: ' + (error.code || error.name))
    if (error.code === 'USAGE') console.error('Usage: restore-memory-cutover.mjs --staging /absolute/private-transfer --target /absolute/new-container')
    process.exitCode = 1
  }
}
