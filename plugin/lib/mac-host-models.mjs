import { createHash, randomUUID } from 'node:crypto'
import { openPairedDshLocalSession } from './paired-lan-gateway.mjs'
import { desktopProvidersForMacHost } from './provider-transfer.mjs'

const ns = 'llm-pi-ai'
const maxResponse = 4 * 1024 * 1024
const entry = (record, key) => Object.hasOwn(record ?? {}, key) ? record[key] : undefined
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const fail = () => Object.assign(new Error('Mac host models unavailable'), { code: 'PAIRING_MAC_MODELS_UNAVAILABLE' })

function keyReference(row) {
  const suffix = createHash('sha256').update(JSON.stringify([row.id, row.settings.api, row.settings.baseURL])).digest('hex').slice(0, 32)
  return `WORLD_EYE_MAC_${suffix.toUpperCase()}_API_KEY`
}

async function boundedJson(response) {
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > maxResponse) {
    await response.body?.cancel()
    throw fail()
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxResponse) throw fail()
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// This client is only used by the Mac's local control page, against the
// loopback DSH process launched and owned by that same installation.
export async function importDesktopModelsForMac({ current, load = desktopProvidersForMacHost }) {
  try {
    const host = current()
    const { url, cookie } = await openPairedDshLocalSession(host)
    const checkHost = () => {
      const now = current()
      if (now?.pid !== host.pid || now?.token !== host.token || now?.baseUrl !== host.baseUrl) throw fail()
    }
    const rpc = async (method, args = {}) => {
      checkHost()
      const rpcId = randomUUID()
      const response = await fetch(new URL('/api/' + method, url), {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
        redirect: 'error', signal: AbortSignal.timeout(5000),
      })
      const value = await boundedJson(response)
      if (value?.type !== 'server-response' || value.rpcId !== rpcId || value.result?.ok !== true) throw fail()
      checkHost()
      return value.result.value
    }
    const { candidates, notOnLoopback, skipped, excluded } = load()
    const described = await rpc('settings/describe')
    const view = described?.namespaces?.find(item => item.ns === ns)
    if (described?.writable !== true || !Number.isSafeInteger(view?.revision) || !object(view.value) ||
        (view.value.providers !== undefined && !object(view.value.providers))) throw fail()
    const providers = view.value.providers ?? {}
    const ops = []
    const existing = []
    const missingKeys = []
    const candidateWrites = []
    for (const row of candidates) {
      const previously = entry(providers, row.id)
      const ref = row.needsKey ? keyReference(row) : null
      if (previously !== undefined) {
        existing.push(row.label)
        // Repair a partially applied import; do not touch any other existing
        // route or key. The reference incorporates the exact API and endpoint.
        if (ref && row.key && previously.apiKeyEnv === ref && previously.baseURL === row.settings.baseURL &&
            previously.api === row.settings.api) candidateWrites.push({ row, ref, adding: false })
      } else {
        if (ref && !row.key) { missingKeys.push(row.label); continue }
        ops.push({ op: 'set', path: ['providers', row.id], value: {
          ...row.settings, displayName: row.label, ...(ref ? { apiKeyEnv: ref } : {}),
        } })
        if (ref) candidateWrites.push({ row, ref, adding: true })
      }
    }
    const writes = []
    if (candidateWrites.length) {
      const states = await rpc('credentials/describe', { refs: candidateWrites.map(item => item.ref) })
      for (const item of candidateWrites) {
        const state = entry(states, item.ref)
        if (state?.configured === false && state.writable === true) writes.push(item)
        else if (item.adding || state?.configured !== true) {
          missingKeys.push(item.row.label)
          if (item.adding) ops.splice(ops.findIndex(op => op.path[1] === item.row.id), 1)
        }
      }
    }
    if (ops.length) await rpc('settings/mutate', { ns, ops, expectedRevision: view.revision })
    const latest = writes.length ? await rpc('credentials/describe', { refs: writes.map(item => item.ref) }) : null
    let repaired = 0
    for (const { row, ref, adding } of writes) {
      const currentKey = entry(latest, ref)
      if (currentKey?.configured === true) continue
      if (currentKey?.writable !== true || currentKey.configured !== false) { missingKeys.push(row.label); continue }
      try {
        await rpc('credentials/set', { ref, value: row.key })
        if (!adding) repaired++
      } catch { missingKeys.push(row.label) }
    }
    return { created: ops.length, existing: existing.length, repaired, missingKeys, skipped: skipped.length + notOnLoopback.length, excluded }
  } catch { throw fail() }
}
