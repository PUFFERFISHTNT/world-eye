import { spawn } from 'node:child_process'
import { constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { sendSteer } from '../steer-socket.mjs'
import { dispatchTideMessage } from './presence-attendant.mjs'
import { preparePresenceChild } from './presence-child.mjs'
import { readPresenceBinding } from './presence-history.mjs'
import {
  activePresenceRun, clearTideAttendantReady, presenceRunId, readTideAttendant, requestPresenceStop, writeTideAttendantReady,
} from './presence-mailbox.mjs'

function lockWorkspace(root) {
  const state = lstatSync(join(root, 'state'))
  if (!state.isDirectory() || state.uid !== process.getuid() || (state.mode & 0o022)) throw Error('unsafe_tide_lock')
  const dir = join(root, 'state', 'tide-attendant')
  try { mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('unsafe_tide_lock')
  const file = join(dir, 'lock.sqlite')
  const fd = openSync(file, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR | constants.O_NONBLOCK, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('unsafe_tide_lock')
  } finally { closeSync(fd) }
  const db = new DatabaseSync(file)
  try { db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE') }
  catch (error) {
    db.close()
    if (error.errcode === 5) throw Error('tide_attendant_already_running')
    throw error
  }
  return { dir, unlock: () => db.close() }
}

function liveSession(directory) {
  let fd
  try {
    fd = openSync(join(directory, 'live-session.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.size > 8192 || (stat.mode & 0o077)) return null
    const record = JSON.parse(readFileSync(fd, 'utf8'))
    if (!Number.isSafeInteger(record.pid) || record.pid < 2) return null
    process.kill(record.pid, 0)
    const sock = join(directory, 'steer.sock')
    const endpoint = record.sock === sock && lstatSync(sock, { throwIfNoEntry: false })
    const activeSocket = endpoint?.isSocket() && endpoint.uid === process.getuid() && !(endpoint.mode & 0o077)
    return { ...record, sock, activeSocket }
  } catch { return null } finally { if (fd !== undefined) closeSync(fd) }
}

async function stopOwnedChild(binding, handle) {
  try { requestPresenceStop(binding, handle.runId) }
  finally {
    // The reservation's watcher normally signals the child. If the mailbox has
    // been removed or cannot be updated, still reap only this spawned handle.
    const signal = name => {
      if (handle.process.exitCode !== null || handle.process.signalCode !== null) return
      try { handle.process.kill(name) } catch { /* the exit listener remains authoritative */ }
    }
    const terminate = setTimeout(() => signal('SIGTERM'), 1000)
    const force = setTimeout(() => signal('SIGKILL'), 6500)
    try { await handle.exited } finally { clearTimeout(terminate); clearTimeout(force) }
  }
}

async function enabledBinding(bindingRoot) {
  const binding = await readPresenceBinding(bindingRoot)
  if (!binding?.appText) return null
  const native = readTideAttendant(binding.worldRoot)
  return native?.nativeMode && native.workspaceId === binding.workspaceId ? native : null
}

/** The App mailbox has one dispatcher per local root. The existing native
 * run reservation still decides whether this daemon or an offshore runner
 * starts a shift. A run whose process cannot be verified blocks new launches. */
export async function runTideSupervisor({
  bindingRoot, dshHome, command, args, signal, stdin = 'ignore', output = 'ignore',
  pollMs = 750, status = () => {},
}) {
  if (process.platform === 'win32' || ![bindingRoot, dshHome, command].every(p => typeof p === 'string' && isAbsolute(p)) ||
      !Array.isArray(args) || !signal || !Number.isSafeInteger(pollMs) || pollMs < 50) throw Error('unsupported_tide_runner_configuration')
  const binding = await enabledBinding(bindingRoot)
  if (!binding) throw Error('native_tide_binding_not_enabled')
  const state = join(binding.worldRoot, 'state')
  const { dir, unlock } = lockWorkspace(binding.worldRoot)
  const workspace = join(dir, 'workspace')
  let owned, ready, childError
  const removeReady = () => {
    clearTideAttendantReady(binding)
    ready = undefined
  }
  const invalidate = async () => {
    const current = await enabledBinding(bindingRoot)
    return signal.aborted || current?.workspaceId !== binding.workspaceId || current.worldRoot !== binding.worldRoot
  }
  const target = () => {
    const run = activePresenceRun(binding)
    if (!run) return owned || liveSession(state)?.tideRunAt ? { waiting: true } : null
    const record = liveSession(owned?.directory ?? state)
    const sameRun = record?.kind === run.kind && record.tideRunAt === run.at &&
      (!owned || record.pid === owned.process.pid)
    return sameRun && record.activeSocket
      ? { run, sock: record.sock }
      : owned?.runId === run.id ? { run, waiting: true } : { waiting: true }
  }
  const start = async ({ prepare, text }) => {
    if (await invalidate() || target()) return { notStarted: true }
    const run = { kind: 'present', at: Date.now() }
    const reservation = preparePresenceChild(binding.worldRoot, run)
    if (!reservation.managed) return { notStarted: true }
    if (!prepare(run)) {
      reservation.failed()
      return { notStarted: true }
    }
    let processHandle, directory
    try {
      // DSH keeps its own session history under a stable workspace name. Only
      // its listener and live record need a fresh, short path for each shift.
      directory = mkdtempSync(join(realpathSync('/tmp'), 'we-tide-'))
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !key.startsWith('WORLD_EYE_') && !key.startsWith('DSH_WORLD_EYE_') &&
        !['DSH_HOME', 'DSH_PERMISSION_MODE', 'ELECTRON_RUN_AS_NODE'].includes(key)))
      processHandle = spawn(command, [...args, text], {
        cwd: workspace, stdio: [stdin, output, output], env: {
          ...env, ...reservation.env, DSH_HOME: dshHome, DSH_PERMISSION_MODE: 'workspace-write',
          WORLD_EYE_HOME: binding.worldRoot, WORLD_EYE_STATE_DIR: directory, WORLD_EYE_DOOR_HOME: workspace,
          WORLD_EYE_DOOR_CHANNEL: 'tide', WORLD_EYE_NO_LAN: '1', WORLD_EYE_ISOLATED_HOST: '1',
          DSH_WORLD_EYE_WAKE: 'door', DSH_WORLD_EYE_SESSION_ID: String(run.at),
        },
      })
    } catch (error) {
      childError = error
      try { reservation.failed() }
      finally { if (directory) rmSync(directory, { recursive: true, force: true }) }
      return { notStarted: true }
    }
    const started = new Promise(resolve => {
      processHandle.once('spawn', () => resolve(true))
      processHandle.once('error', error => { childError = error; resolve(false) })
    })
    reservation.attach(processHandle, { onSettleError: error => { childError = error } })
    const handle = { directory, runId: presenceRunId(binding, run), process: processHandle, exited: null }
    handle.exited = new Promise(resolve => processHandle.once('close', () => {
      if (owned === handle) owned = null
      try { rmSync(directory, { recursive: true, force: true }) } catch (error) { childError ??= error }
      resolve()
    }))
    owned = handle
    return await started ? { launched: true } : { notStarted: true }
  }
  let mode
  try {
    try { mkdirSync(workspace, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    const workspaceStat = lstatSync(workspace)
    if (!workspaceStat.isDirectory() || workspaceStat.uid !== process.getuid() ||
        (workspaceStat.mode & 0o077) || realpathSync(workspace) !== workspace) throw Error('unsafe_tide_workspace')
    while (!await invalidate()) {
      if (childError) throw childError
      const receiver = target()
      const next = receiver?.waiting && !receiver.run ? 'waiting_for_verified_shift' : 'ready'
      if (next !== mode) { mode = next; status(mode) }
      if (next === 'ready') {
        const at = Date.now(), active = receiver?.run ?? null
        if (!ready || ready.id !== active?.id || at - ready.at >= 15_000) {
          if (!writeTideAttendantReady(binding, { active, at })) throw Error('tide_readiness_lost')
          ready = { id: active?.id, at }
        }
        await dispatchTideMessage(binding, {
          current: async () => await invalidate() ? { waiting: true } : target(),
          steer: (receiver, claim) => sendSteer(receiver.sock, '', [], { tide: claim, timeoutMs: 3500 }),
          start,
        })
      } else if (ready) removeReady()
      try { await sleep(pollMs, undefined, { signal }) }
      catch (error) { if (!signal.aborted) throw error }
    }
  } finally {
    try {
      try { removeReady() }
      finally { if (owned) await stopOwnedChild(binding, owned) }
    } finally { unlock() }
  }
}
