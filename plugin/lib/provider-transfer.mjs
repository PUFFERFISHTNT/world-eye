import { randomInt, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'

export const providerTransferPath = '/world-eye/pair/v1/provider-transfer'
const lifetime = 3 * 60_000
const maxPayload = 192 * 1024
const routePattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const protocols = new Set(['openai-completions', 'openai-responses', 'anthropic-messages'])
const own = (value, key) => Object.hasOwn(value ?? {}, key) ? value[key] : undefined
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const plain = value => typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value)
const fieldNames = ['timeoutMs', 'streamIdleTimeoutMs', 'maxRequestImages', 'imageOffloadCountQuantum', 'defaultContextWindow', 'defaultMaxTokens']
const modelFields = ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat']

function readText(file, { optional = false } = {}) {
  try {
    const stat = statSync(file)
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('INVALID_SOURCE')
    const bytes = readFileSync(file)
    if (bytes.length > 2 * 1024 * 1024) throw new Error('INVALID_SOURCE')
    return bytes.toString('utf8')
  } catch (error) {
    if (optional && error.code === 'ENOENT') return ''
    throw error
  }
}

function safeProfileValue(value, depth = 0) {
  if (depth > 5) throw new Error('INVALID_PROFILE')
  if (typeof value === 'boolean' || Number.isFinite(value) || value === null) return value
  if (plain(value) && value.length <= 256) return value
  if (Array.isArray(value) && value.length <= 32) return value.map(x => safeProfileValue(x, depth + 1))
  if (object(value) && Object.keys(value).length <= 32) {
    const keys = Object.keys(value)
    // DSH's pi-ai model templates use inert binders such as { "$var": "thinking" }.
    if (keys.length === 1 && keys[0] === '$var' && typeof value.$var === 'string' && value.$var.length <= 64 &&
        /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)*$/.test(value.$var)) {
      return { $var: value.$var }
    }
    if (keys.some(k => !/^[a-zA-Z0-9_-]{1,48}$/.test(k) || ['constructor', 'prototype', '__proto__'].includes(k))) {
      throw new Error('INVALID_PROFILE')
    }
    return Object.fromEntries(keys.map(k => [k, safeProfileValue(value[k], depth + 1)]))
  }
  throw new Error('INVALID_PROFILE')
}

function classify(base) {
  if (!plain(base)) return null
  let url
  try { url = new URL(base) } catch { return null }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
      url.search || url.hash || base.includes('?') || base.includes('#')) return null
  const host = url.hostname.replace(/\.$/, '')
  // Plain HTTP and local-only destinations stay with their original DSH host.
  const ipv4 = isIP(host) === 4 ? host.split('.').map(Number) : null
  const [a, b, c] = ipv4 ?? []
  const nonPublicIpv4 = ipv4 !== null && (
    a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  )
  if (url.protocol !== 'https:' || !host.includes('.') || /\.(?:local|localhost|internal|lan)$/.test(host) ||
      nonPublicIpv4) return 'host'
  return 'portable'
}

function excluded(id, label) {
  return (/^(?:iluvatar|tianshu)(?:-|$)/i.test(id) && /(?:^|-)direct(?:-|$)/i.test(id)) || /天数.*直连/.test(label)
}

function normalizeProvider(id, data, lookup) {
  if (!protocols.has(data.api) || !Array.isArray(data.models) || !data.models.length || data.models.length > 128) {
    throw new Error('unsupported')
  }
  const models = data.models.map(row => {
    if (!object(row) || !plain(row.id) || !row.id || row.id.length > 256) throw new Error('unsupported')
    return Object.fromEntries(modelFields.filter(k => row[k] !== undefined).map(k => [k, safeProfileValue(row[k])]))
  })
  const headers = Object.entries(data.headers ?? {})
  const auth = headers.filter(([k]) => k.toLowerCase() === 'authorization')
  if (headers.length !== auth.length || auth.length > 1 || (auth.length && data.apiKeyEnv)) throw new Error('headers')
  const ref = data.apiKeyEnv || ''
  if (ref && (typeof ref !== 'string' || !/^[A-Z][A-Z0-9_]{1,100}$/.test(ref))) throw new Error('unsupported')
  const headerKey = auth.length && data.api.startsWith('openai-') && /^Bearer ([\x21-\x7e]{1,4096})$/i.exec(auth[0][1])
  if (auth.length && (!headerKey || /[{}$]/.test(headerKey[1]))) throw new Error('headers')
  const raw = headerKey ? headerKey[1] : (ref ? lookup(ref) : '')
  const key = plain(raw) && raw.trim() ? raw.trim() : ''
  const settings = { api: data.api, baseURL: data.baseURL, models }
  for (const field of fieldNames) {
    if (Number.isSafeInteger(data[field]) && data[field] >= 0) settings[field] = data[field]
  }
  for (const field of ['defaultInput', 'reasoning']) {
    if (data[field] !== undefined) settings[field] = safeProfileValue(data[field])
  }
  return { id, settings, needsKey: Boolean(ref || auth.length), ...(key ? { key } : {}) }
}

function readDesktopProviders(dshHome) {
  const yamlOptions = { maxAliasCount: 0, logLevel: 'silent' }
  const patch = parse(readText(join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')), yamlOptions)
  if (!Array.isArray(patch)) throw new Error('INVALID_SOURCE')
  const sources = patch.filter(e => e?.id === 'llm-pi-ai')
  if (sources.length !== 1 || !object(sources[0]?.config?.providers)) throw new Error('INVALID_SOURCE')
  const directory = Object.entries(sources[0].config.providers)
  if (directory.length > 64) throw new Error('INVALID_SOURCE')
  const refs = parse(readText(join(dshHome, '.credentials.yaml'), { optional: true }), yamlOptions)?.refs
  return { directory, refs }
}

function classifyDesktopProviders(dshHome, { onMacHost = false } = {}) {
  const { directory, refs } = readDesktopProviders(dshHome)
  const payload = { version: 1, portable: [], hostOnly: [], skipped: [], excluded: 0 }
  for (const [id, data] of directory) {
    if (!object(data) || !routePattern.test(id) || id.length > 90) throw new Error('INVALID_SOURCE')
    const label = plain(data.displayName) && data.displayName.length <= 96 ? data.displayName : id
    if (excluded(id, label)) { payload.excluded++; continue }
    const transport = classify(data.baseURL)
    const macLoopback = onMacHost && transport === 'host' && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:\/|$)/i.test(data.baseURL)
    if (transport === 'host' && !macLoopback) { payload.hostOnly.push({ id, label }); continue }
    try {
      if (transport !== 'portable' && !macLoopback) throw new Error('endpoint')
      payload.portable.push({ ...normalizeProvider(id, data, ref => own(refs, ref)), label })
    } catch (error) {
      const reason = ['endpoint', 'headers', 'unsupported'].includes(error.message) ? error.message : 'profile'
      payload.skipped.push({ id, label, reason })
    }
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > maxPayload) throw new Error('INVALID_SOURCE')
  return payload
}

export function desktopProviderTransfer({ dshHome = join(homedir(), '.dsh') } = {}) {
  return classifyDesktopProviders(dshHome)
}

export function desktopProvidersForMacHost({ dshHome = join(homedir(), '.dsh') } = {}) {
  const { portable: candidates, hostOnly, skipped, excluded } = classifyDesktopProviders(dshHome, { onMacHost: true })
  return { candidates, notOnLoopback: hostOnly, skipped, excluded }
}

export function createProviderTransfers({ load = desktopProviderTransfer, clock = Date.now } = {}) {
  let pending, timer
  const clear = () => { pending = undefined; clearTimeout(timer) }
  return {
    clear,
    issue(peerId) {
      clear()
      const payload = load()
      const code = String(randomInt(100_000_000)).padStart(8, '0')
      const expires = clock() + lifetime
      pending = { peerId, code, expires, attempts: 0, payload }
      timer = setTimeout(clear, lifetime).unref()
      return { code, expires, counts: {
        portable: payload.portable.length, hostOnly: payload.hostOnly.length,
        skipped: payload.skipped.length, excluded: payload.excluded,
      } }
    },
    claim(peerId, code) {
      if (!pending || pending.peerId !== peerId) return null
      if (clock() >= pending.expires || pending.attempts >= 5) { clear(); return null }
      if (typeof code !== 'string' || !/^\d{8}$/.test(code) || !timingSafeEqual(Buffer.from(code), Buffer.from(pending.code))) {
        pending.attempts++
        if (pending.attempts >= 5) clear()
        return null
      }
      const { payload } = pending
      clear()
      return payload
    },
  }
}
