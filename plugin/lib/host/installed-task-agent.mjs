import { createHash, randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { authorityUrl, makeTaskAgent } from '../collab-agent.mjs'

const configError = () => Object.assign(new Error('本机任务授权的格式或权限无效。'), { code: 'TASK_AGENT_INVALID' })
const privateMode = info => (process.getuid === undefined || info.uid === process.getuid()) &&
  (process.platform === 'win32' || (info.mode & 0o077) === 0)
const configName = 'dispatch-agent.json'
const managedRecipes = ['system-info', 'disk-space']

function readPrivate(path) {
  let fd
  try {
    if (!lstatSync(path).isFile()) throw configError()
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = fstatSync(fd)
    if (!info.isFile() || !privateMode(info) || info.size > 4096) throw configError()
    const buf = Buffer.alloc(4097)
    let end = 0
    while (end < buf.length) {
      const length = readSync(fd, buf, end, buf.length - end, null)
      if (!length) break
      end += length
    }
    if (end > 4096) throw configError()
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, end)))
  } catch (error) {
    if (error.code === 'ENOENT' && fd === undefined) return undefined
    throw configError()
  } finally { if (fd !== undefined) closeSync(fd) }
}

export function createInstalledTaskAgent(root, { fetcher, clock = Date.now } = {}) {
  const directory = join(root, 'state')
  const configPath = join(directory, configName)
  const decisionPath = join(directory, 'dispatch-agent.enabled.json')
  let worker, stopping
  let closed = false

  function readConfig() {
    const config = readPrivate(configPath)
    if (config === undefined) return null
    const info = lstatSync(directory)
    if (!info.isDirectory() || !privateMode(info)) throw configError()
    // Managed desktops grant only fixed, read-only recipes.
    if (!config || Object.keys(config).some(k => !['url', 'authorityId', 'id', 'token', 'recipes'].includes(k)) ||
        typeof config.url !== 'string' || !config.url.startsWith('https://') ||
        typeof config.id !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(config.id) ||
        typeof config.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(config.token) ||
        typeof config.authorityId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(config.authorityId) ||
        !config.recipes || Array.isArray(config.recipes) || typeof config.recipes !== 'object' ||
        Object.entries(config.recipes).some(([k, v]) => !managedRecipes.includes(k) || v !== true)) throw configError()
    let origin
    try { origin = authorityUrl(config.url) } catch { throw configError() }
    const recipes = managedRecipes.filter(name => config.recipes[name] === true)
    const fingerprint = createHash('sha256').update(JSON.stringify([
      origin, config.authorityId, config.id, config.token, config.recipes['system-info'] === true,
      // Preserve approval and its receipt outbox for existing installations.
      ...(recipes.includes('disk-space') ? ['disk-space'] : []),
    ])).digest('hex')
    return { config, fingerprint, recipes }
  }

  function explicitlyEnabled(fingerprint) {
    const decision = readPrivate(decisionPath)
    return decision?.version === 1 && decision.fingerprint === fingerprint
  }

  function status() {
    try {
      const selected = readConfig()
      if (!selected) return { state: stopping ? 'stopping' : 'unconfigured', enabled: Boolean(worker && !worker.settled) }
      const enabled = explicitlyEnabled(selected.fingerprint)
      const instance = worker?.fingerprint === selected.fingerprint ? worker : null
      return { deviceId: selected.config.id, recipes: selected.recipes, enabled: Boolean(enabled || (worker && !worker.settled)),
        state: stopping ? 'stopping' : !enabled ? 'paused' : !instance ? 'paused' :
          instance.failure ? instance.failure : instance.lastContact !== null && clock() - instance.lastContact < 45_000
            ? 'online' : 'connecting',
        ...(instance?.lastContact != null ? { lastContact: instance.lastContact } : {}),
      }
    } catch { return { state: 'invalid', enabled: Boolean(worker && !worker.settled) } }
  }

  function start(selected) {
    const { config, fingerprint } = selected
    const abort = new AbortController()
    const outbox = join(directory, 'dispatch-agent.' + fingerprint + '.outbox')
    const agent = makeTaskAgent(config, { outbox, fetcher })
    const instance = { abort, fingerprint, lastContact: null, failure: null, settled: false }
    worker = instance
    instance.done = agent.run({
      signal: abort.signal,
      canClaim() {
        try { return readConfig()?.fingerprint === fingerprint && explicitlyEnabled(fingerprint) }
        catch { return false }
      },
      onContact() { instance.lastContact = clock(); instance.failure = null },
      onError(error) {
        instance.failure = error.status === 401 ? 'revoked' :
          ['WRONG_AUTHORITY', 'OUTBOX_WRONG_AUTHORITY'].includes(error.message) ? 'invalid' : 'unreachable'
      },
    }).catch(() => { instance.failure = 'unreachable' }).finally(() => { instance.settled = true })
  }

  async function stop() {
    if (stopping) return stopping
    if (!worker) return
    const instance = worker
    instance.abort.abort()
    stopping = instance.done.finally(() => { worker = undefined; stopping = undefined })
    return stopping
  }

  return {
    startSaved() {
      try {
        const selected = readConfig()
        if (!closed && !worker && selected && explicitlyEnabled(selected.fingerprint)) start(selected)
      } catch { /* Invalid machine config must not break local chat or pairing. */ }
    },
    status,
    setEnabled(enable) {
      if (closed || stopping) throw Object.assign(new Error('正在停止接单，请稍后刷新。'), { code: 'TASK_AGENT_BUSY' })
      if (!enable) {
        try { unlinkSync(decisionPath) }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        void stop()
        return status()
      }
      const selected = readConfig()
      if (!selected) throw Object.assign(new Error('这台设备还没有任务授权。'), { code: 'TASK_AGENT_NOT_CONFIGURED' })
      if (worker && !worker.settled && (worker.fingerprint !== selected.fingerprint || !explicitlyEnabled(selected.fingerprint)))
        throw Object.assign(new Error('继续之前请暂停旧任务授权。'), { code: 'TASK_AGENT_BUSY' })
      if (!worker || worker.settled) {
        const pending = decisionPath + '.' + randomUUID()
        writeFileSync(pending, JSON.stringify({ version: 1, fingerprint: selected.fingerprint }), { flag: 'wx', mode: 0o600 })
        try { renameSync(pending, decisionPath) }
        catch (error) { unlinkSync(pending); throw error }
        start(selected)
      }
      return status()
    },
    async close() { closed = true; await stop() },
  }
}
