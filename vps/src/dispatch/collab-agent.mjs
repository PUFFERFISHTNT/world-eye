import { readdir, readFile, open, rename, rm, mkdir, statfs } from 'node:fs/promises'
import { isIP } from 'node:net'
import { dirname, isAbsolute } from 'node:path'
import { arch, platform } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { randomBytes } from 'node:crypto'
import { AGENT_PREFIX } from './collab-task-http.mjs'
import { settingsPatch, settingsRev } from './collab-settings-schema.mjs'

function isPrivateV4(host) {
  if (isIP(host) !== 4) return false
  const [a, b] = host.split('.').map(Number)
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

export function authorityUrl(value) {
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('BAD_AUTHORITY_URL')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (isPrivateV4(url.hostname) || url.hostname === '[::1]'))) {
    throw new Error('AUTHORITY_REQUIRES_HTTPS')
  }
  return url.origin
}

const recipeNames = ['system-info', 'workspace-inventory', 'disk-space']

export function makeTaskAgent(config, { outbox, fetcher = fetch, os = platform(), localSettings } = {}) {
  const base = authorityUrl(config.url)
  if (!outbox || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(config.id) ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(config.token) || !/^[a-f\d-]{36}$/.test(config.authorityId)) {
    throw new Error('BAD_AGENT_CONFIG')
  }
  const recipes = recipeNames.filter((name) => config.recipes?.[name] === true ||
      (name === 'workspace-inventory' && typeof config.recipes?.[name] === 'string' && isAbsolute(config.recipes[name])))
    .filter((name) => name !== 'workspace-inventory' || typeof config.recipes[name] === 'string')

  async function request(action, args) {
    const response = await fetcher(base + AGENT_PREFIX + '/' + action, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.token, 'x-we-device': config.id },
      body: JSON.stringify({ ...args, authorityId: config.authorityId }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    const data = await response.json()
    if (!response.ok || data.ok !== true) throw Object.assign(new Error(data.error || 'BAD_AUTHORITY_RESPONSE'), { status: response.status })
    return data
  }

  async function save(record, path = outbox) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temp = path + '.tmp-' + randomBytes(12).toString('hex')
    const file = await open(temp, 'wx', 0o600)
    try {
      try { await file.writeFile(JSON.stringify(record)); await file.sync() }
      finally { await file.close() }
      await rename(temp, path)
    } finally { await rm(temp, { force: true }) }
  }

  async function returnResult(record) {
    if (record.authorityId !== config.authorityId || record.deviceId !== config.id) throw new Error('OUTBOX_WRONG_AUTHORITY')
    try {
      await request('finish', record.receipt)
    } catch (error) {
      if (error.message !== 'STALE_ATTEMPT') throw error
      await rm(outbox, { force: true })
      return { stale: record.receipt.taskId }
    }
    await rm(outbox, { force: true })
    return { done: record.receipt.taskId }
  }

  async function execute(job) {
    if (job.kind === 'echo' && typeof job.input?.message === 'string') return job.input.message
    const name = job.input?.recipe
    if (job.kind !== 'recipe' || !recipes.includes(name)) throw new Error('RECIPE_NOT_APPROVED')
    if (name === 'system-info') return JSON.stringify({ platform: os, architecture: arch(), node: process.versions.node }, null, 2)
    if (name === 'disk-space') {
      // Inspect only the volume containing this agent's own state. The request
      // cannot supply a path, and the result contains no paths or filenames.
      const { blocks, bsize, bavail } = await statfs(dirname(outbox), { bigint: true })
      if (bsize <= 0n || blocks <= 0n || bavail < 0n || bavail > blocks) throw new Error('INVALID_VOLUME_STATS')
      return JSON.stringify({
        volume: 'task-agent-data',
        totalBytes: String(blocks * bsize),
        availableBytes: String(bavail * bsize),
      }, null, 2)
    }
    const directory = await readdir(config.recipes[name], { withFileTypes: true })
    return JSON.stringify(directory.filter((entry) => !entry.name.startsWith('.')).slice(0, 100)
      .map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' })), null, 2)
  }

  const settingsOutbox = outbox + '.settings'
  async function settingsStep() {
    if (!localSettings) return
    let record
    try { record = JSON.parse(await readFile(settingsOutbox, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    async function acknowledge({ authorityId, deviceId, receipt }) {
      if (authorityId !== config.authorityId || deviceId !== config.id) throw new Error('OUTBOX_WRONG_AUTHORITY')
      try { await request('settings/finish', receipt) }
      catch (error) {
        if (!['SETTINGS_OFFER_EXPIRED', 'SETTINGS_OPERATION_NOT_FOUND'].includes(error.message)) throw error
      }
      await rm(settingsOutbox, { force: true })
    }
    if (record) await acknowledge(record)
    let view = null
    try { view = localSettings.read() } catch {}
    const { operation } = await request('settings/poll', { view })
    if (!operation) return
    const { opId, rev, patch, grant } = operation
    if (!view || rev !== view.rev || !settingsRev(rev) || !settingsPatch(patch) ||
        typeof opId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(opId) ||
        typeof grant !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(grant)) throw new Error('BAD_SETTINGS_OFFER')
    // A missing start reply never authorizes a local write. Never retry start.
    await request('settings/start', { opId, grant })
    let result
    try { result = localSettings.apply({ rev, patch }) }
    catch { result = { outcome: 'local_failure', view: null } }
    record = { authorityId: config.authorityId, deviceId: config.id, receipt: { opId, grant, ...result } }
    await save(record, settingsOutbox)
    await acknowledge(record)
  }

  async function step(canClaim = () => true) {
    let record
    try { record = JSON.parse(await readFile(outbox, 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (record) return returnResult(record)
    if (!canClaim()) return { paused: true }
    const { job } = await request('claim', { platform: os, recipes })
    if (!job) return { idle: true }
    // A pause during claim or renew leaves the offer to expire. Work already
    // started still saves and sends its receipt.
    if (!canClaim()) return { paused: true }
    const { taskId, lease } = job
    // Renew before starting local work and while obtaining its result.
    await request('renew', { taskId, lease })
    if (!canClaim()) return { paused: true }
    const heartbeat = setInterval(() => {
      request('renew', { taskId, lease }).catch(() => {})
    }, 12_000)
    heartbeat.unref?.()
    try {
      let receipt
      try {
        const result = Array.from((await execute(job)).slice(0, 7800)).join('').replaceAll('\0', '�')
        receipt = { taskId, lease, ok: true, result,
          artifact: Buffer.from(result).toString('base64') }
      } catch (error) {
        receipt = { taskId, lease, ok: false, result: error.message === 'RECIPE_NOT_APPROVED' ? error.message : 'LOCAL_RECIPE_FAILED' }
      }
      record = { authorityId: config.authorityId, deviceId: config.id, receipt }
      await save(record)
      return await returnResult(record)
    } finally {
      clearInterval(heartbeat)
    }
  }

  return {
    async step() { await settingsStep(); return step() },
    async run({ signal, canClaim = () => true, onError = () => {}, onContact = () => {} } = {}) {
      const fatal = error => error.status === 401 || error.message === 'WRONG_AUTHORITY' || error.message === 'OUTBOX_WRONG_AUTHORITY'
      const active = () => !signal?.aborted && canClaim()
      while (active()) {
        let wait = 2_000
        try { await settingsStep() }
        catch (error) {
          onError(error)
          if (fatal(error)) return
        }
        if (!active()) return
        try {
          const result = await step(active)
          if (result.paused || !active()) return
          onContact()
        }
        catch (error) {
          onError(error)
          if (fatal(error)) return
          wait = 8_000
        }
        try { await delay(wait, undefined, { signal }) }
        catch (error) { if (error.name !== 'AbortError') throw error }
      }
    },
  }
}
