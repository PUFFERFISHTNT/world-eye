#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rename, rm, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { createJournal } from '../kernel/hub/journal.mjs'
import { LEGACY_BOOTSTRAP, legacyBootstrapData, legacySourceDigest, readLegacyBootstrap } from '../kernel/hub/legacy-memory.mjs'
import { importLegacyBaseline, readMacRetainedSource } from '../kernel/hub/migrate-memory.mjs'
import { captureLegacyCheckout } from '../kernel/hub/reconcile-memory.mjs'
import { hubError } from '../kernel/hub/types.mjs'
import { freezeLegacyMemory } from '../kernel/memory-write-lock.mjs'

const run = promisify(execFile)
const stop = code => { throw hubError(code, 'Offline memory cutover preparation stopped') }
const within = (root, path) => {
  const rel = relative(root, path)
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}
const privateMode = info => process.platform === 'win32' || !(info.mode & 0o077)
const statIfPresent = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })

async function syncPath(path) {
  const fd = await open(path, 'r')
  try { await fd.sync() } finally { await fd.close() }
}

async function atomicPrivateJSON(file, value) {
  const temporary = join(dirname(file), '.' + basename(file) + '-' + randomUUID())
  const fd = await open(temporary, 'wx', 0o600)
  try {
    try { await fd.writeFile(JSON.stringify(value) + '\n'); await fd.sync() }
    finally { await fd.close() }
    await rename(temporary, file)
    if (process.platform !== 'win32') await syncPath(dirname(file))
  } finally {
    try { await unlink(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

async function preparePlan(stage, root, retainedDigest) {
  const path = join(stage, 'plan.json')
  try {
    await mkdir(stage, { mode: 0o700 })
    const plan = { version: 1, source: root, fenceId: randomUUID(), ...(retainedDigest ? { retainedDigest } : {}) }
    await atomicPrivateJSON(path, plan)
    if (process.platform !== 'win32') await syncPath(dirname(stage))
    return plan
  } catch (error) { if (error.code !== 'EEXIST') throw error }
  const stageInfo = await lstat(stage)
  const file = await lstat(path)
  if (!stageInfo.isDirectory() || !file.isFile() || !privateMode(stageInfo) || !privateMode(file) || file.size > 8192 ||
    (process.getuid && (stageInfo.uid !== process.getuid() || file.uid !== process.getuid()))) stop('UNSAFE_MEMORY_STAGE')
  const fd = await open(path, 'r')
  let plan
  try { plan = JSON.parse(await fd.readFile('utf8')) } finally { await fd.close() }
  if (plan.version !== 1 || plan.source !== root || typeof plan.fenceId !== 'string' ||
      plan.retainedDigest !== retainedDigest) stop('MEMORY_STAGE_MISMATCH')
  return plan
}

/** Offline only. Output stays in the owner-only staging directory, never GitHub. */
export async function prepareMemoryCutover({ checkout, staging, retainedCommit }) {
  if (!checkout || !staging || !isAbsolute(checkout) || !isAbsolute(staging)) stop('USAGE')
  const root = await realpath(checkout)
  const stage = join(await realpath(dirname(resolve(staging))), basename(resolve(staging)))
  if (within(root, stage) || within(stage, root)) stop('MEMORY_STAGE_OVERLAP')
  const preview = await captureLegacyCheckout(root, 'mac') // Validate before taking legacy writes offline.
  const historical = retainedCommit === undefined ? undefined : await readMacRetainedSource(root, preview.source, retainedCommit)
  const retainedDigest = historical && legacySourceDigest(historical)
  readLegacyBootstrap(legacyBootstrapData(preview.source, historical))
  const plan = await preparePlan(stage, root, retainedDigest)
  const journalPath = join(stage, 'authority.git')
  const authorityInfo = await statIfPresent(journalPath)
  if (authorityInfo && (!authorityInfo.isDirectory() ||
    (process.getuid && authorityInfo.uid !== process.getuid()))) stop('UNSAFE_MEMORY_STAGE')
  // A prepared stage must retain its journal; moving it into service is not
  // permission to bootstrap another authority from the same source.
  const prepared = await statIfPresent(join(stage, 'cutover.json'))
  if (!authorityInfo && prepared) stop('MEMORY_STAGED_JOURNAL_MISSING')
  const journal = createJournal({ repoDir: journalPath })
  const git = (...args) => run('git', args, { cwd: stage, windowsHide: true, timeout: 45000, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0',
  } })
  let temporary
  try {
    await journal.init()
    const current = await journal.readEvents()
    const [baseline] = current.events
    if (!baseline && prepared) stop('MEMORY_STAGED_JOURNAL_MISSING')
    if (current.events.length > 1 || (baseline && baseline.type !== LEGACY_BOOTSTRAP)) stop('MEMORY_AUTHORITY_ALREADY_WRITABLE')
    const verify = (event, digest) => {
      if (event?.data?.digest !== digest || event.data.retained?.digest !== retainedDigest) stop('MEMORY_SOURCE_PARITY_FAILED')
      readLegacyBootstrap(event.data)
    }
    if (baseline) {
      if (baseline.data.digest !== preview.digest || baseline.data.retained?.digest !== retainedDigest) stop('MEMORY_FROZEN_SOURCE_CHANGED')
      verify(baseline, preview.digest)
    }
    // Keep the target's writer lock through freeze, import and backup. An
    // existing baseline can only resume its own previous local freeze.
    const fence = freezeLegacyMemory(root, plan.fenceId, { resumeOnly: Boolean(baseline) })
    const source = await captureLegacyCheckout(root, 'mac')
    if (historical && preview.head !== source.head) await readMacRetainedSource(root, source.source, retainedCommit)
    const imported = await importLegacyBaseline(journal, source.source, { retained: historical })
    const staged = await journal.readEvents()
    if (staged.events.length !== 1) stop('MEMORY_SOURCE_PARITY_FAILED')
    verify(staged.events[0], source.digest)
    temporary = await mkdtemp(join(stage, '.restore-'))
    const bundle = join(temporary, 'mac-baseline.bundle')
    const restoredPath = join(temporary, 'restored.git')
    await git('--git-dir=authority.git', 'bundle', 'create', bundle, 'refs/heads/authority-v2')
    await chmod(bundle, 0o600)
    await git('clone', '--quiet', '--bare', bundle, restoredPath)
    await git('--git-dir=' + restoredPath, 'fsck', '--no-reflogs', '--strict')
    const restored = createJournal({ repoDir: restoredPath })
    const restoredHead = await restored.readEvents()
    if (restoredHead.head !== staged.head || restoredHead.events.length !== 1) stop('MEMORY_BACKUP_PARITY_FAILED')
    verify(restoredHead.events[0], source.digest)
    if ((await captureLegacyCheckout(root, 'mac')).digest !== source.digest) stop('MEMORY_FROZEN_SOURCE_CHANGED')
    await syncPath(bundle)
    await rename(bundle, join(stage, 'mac-baseline.bundle'))
    await atomicPrivateJSON(join(stage, 'cutover.json'), { ...fence, digest: source.digest, checkpoint: staged.head,
      backup: 'mac-baseline.bundle', sourceDevice: 'mac', ...(retainedDigest ? { retainedDigest } : {}), ...imported.report })
    return { legacyWritersFenced: true, backupRestored: true, published: false, ...imported.report }
  } finally {
    try { await journal.release() }
    finally { if (temporary) await rm(temporary, { recursive: true, force: true }) }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      checkout: { type: 'string' }, staging: { type: 'string' }, 'freeze-legacy': { type: 'boolean' },
      'retained-commit': { type: 'string' },
    } })
    if (!values['freeze-legacy']) stop('USAGE')
    console.log(JSON.stringify(await prepareMemoryCutover({ ...values, retainedCommit: values['retained-commit'] })))
  } catch (error) {
    // Private record bodies must never appear in diagnostics.
    console.error('Offline memory cutover preparation failed: ' + (error.code || error.name))
    if (error.code === 'USAGE') console.error('Usage: prepare-memory-cutover.mjs --checkout /absolute/mac-checkout --staging /absolute/private-stage --freeze-legacy [--retained-commit FULL_MAC_OID]')
    process.exitCode = 1
  }
}
