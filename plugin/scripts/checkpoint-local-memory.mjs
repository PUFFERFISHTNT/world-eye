#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { promisify } from 'node:util'
import { createJournal } from '../kernel/hub/journal.mjs'
import { isPrivateOwner } from '../kernel/hub/private-memory-config.mjs'
import { hubError } from '../kernel/hub/types.mjs'

const exec = promisify(execFile)
const fail = code => { throw hubError(code, 'Local memory checkpoint was not published') }
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const ref = 'refs/heads/authority-v2'

async function privateDirectory(path) {
  const info = await lstat(path)
  if (!info.isDirectory() || !isPrivateOwner(info)) fail('UNSAFE_MEMORY_CHECKPOINT_PATH')
  return realpath(path)
}

/** An independent, offline copy of the whole accepted journal. Use the same
 * operation to recover into an empty location from a verified checkpoint. */
export async function checkpointLocalMemory({ source, target, expected }) {
  if (![source, target].every(path => typeof path === 'string' && isAbsolute(path)) ||
      (expected !== undefined && !oid.test(expected))) fail('USAGE')
  const sourceDir = await privateDirectory(source)
  await privateDirectory(dirname(sourceDir))
  const destination = await privateDirectory(dirname(resolve(target)))
  const output = join(destination, basename(resolve(target)))
  const rel = relative(sourceDir, output)
  if (!rel || (!isAbsolute(rel) && !rel.startsWith('..' + sep) && rel !== '..')) fail('UNSAFE_MEMORY_CHECKPOINT_PATH')
  await lstat(output).then(() => fail('MEMORY_TARGET_EXISTS'), error => { if (error.code !== 'ENOENT') throw error })
  const journal = createJournal({ repoDir: sourceDir })
  let scratch, created = false
  try {
    if (!await journal.readRef()) fail('MEMORY_CHECKPOINT_EMPTY')
    await journal.init() // A serving writer must be stopped; do not copy a moving journal.
    const { head, lastSeq } = await journal.readSnapshot()
    if (!head || !lastSeq || (expected && expected !== head)) fail('MEMORY_CHECKPOINT_MISMATCH')
    scratch = await mkdtemp(join(destination, '.memory-checkpoint-'))
    const repoDir = join(scratch, 'authority.git')
    const git = async (...args) => {
      try {
        await exec('git', args, { cwd: scratch, windowsHide: true, timeout: 45000, env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0',
        } })
      } catch { fail('MEMORY_CHECKPOINT_COPY_FAILED') }
    }
    // Export only the authority ref. The copy has neither hard links nor a Git remote.
    const bundle = join(scratch, 'authority.bundle')
    await git('--git-dir=' + sourceDir, 'bundle', 'create', bundle, ref)
    await git('clone', '--quiet', '--bare', '--', bundle, repoDir)
    await git('--git-dir=' + repoDir, 'remote', 'remove', 'origin')
    await git('--git-dir=' + repoDir, 'fsck', '--no-reflogs', '--strict')
    if (process.platform !== 'win32') await chmod(repoDir, 0o700)
    const copy = await createJournal({ repoDir }).readSnapshot()
    if (copy.head !== head || copy.lastSeq !== lastSeq || await journal.readRef() !== head) fail('MEMORY_CHECKPOINT_MISMATCH')
    try { await mkdir(output, { mode: 0o700 }) }
    catch (error) { if (error.code === 'EEXIST') fail('MEMORY_TARGET_EXISTS'); throw error }
    created = true
    await rename(repoDir, join(output, 'authority.git'))
    return { checkpoint: head, seq: lastSeq }
  } catch (error) {
    if (created) await rmdir(output).catch(() => {})
    throw error
  } finally {
    try { await journal.release() }
    finally { if (scratch) await rm(scratch, { recursive: true, force: true }) }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.umask(0o077)
    const { values } = parseArgs({ options: { source: { type: 'string' }, target: { type: 'string' }, expected: { type: 'string' } } })
    console.log(JSON.stringify(await checkpointLocalMemory(values)))
  } catch (error) {
    console.error('Local memory checkpoint stopped: ' + (error.code || error.name))
    if (error.code === 'USAGE') console.error('Usage: checkpoint-local-memory.mjs --source /private/authority.git --target /private/new-container [--expected FULL_OID]')
    process.exitCode = 1
  }
}
