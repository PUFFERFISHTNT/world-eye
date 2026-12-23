/**
 * 手机端拉取（路 B）—— 配对记忆 + 人格包，从 Mac 的配对网关拉进本机。
 * ============================================================================
 * 2026-12-23 21:4x · 门房班
 *
 * 路 B 是 DSH GO 本机引擎（proot 里的 DSH）自己跑。那台设备上的世界之眼根
 * （root）里有一份 state/memory-authority/binding.json（配对时写的，`paired` 字段），
 * 这个模块就用那一份凭据去 Mac 的配对网关（lib/host/paired-memory-gateway.mjs）拉：
 *
 *   1) 人格包  GET /world-eye/v1/persona/pack
 *      收到先 verifyPersonaPack（指纹 + 每份 sha256），过了才落盘到 root（self/*、prompts/*）。
 *   2) 记忆快照  memory view（readRemoteMemoryView 的口径，游标增量）
 *      落 state/pair-memory.json：{ generation, cursor, records, pulledAt }。
 *      离线时面板就退回这份缓存，不当场空白。
 *
 * 两条路共用同一份绑定、同一个 generation；没配对（或绑定是本机 socket）就报未配对。
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hubError } from '../../kernel/hub/types.mjs'
import { pairedHostFetcher } from '../paired-host-client.mjs'
import { readMemoryRemoteBinding, readRemoteMemoryView } from './memory-remote.mjs'
import { applyPersonaPack, verifyPersonaPack } from './persona-pack.mjs'

export const PERSONA_PACK_PATH = '/world-eye/v1/persona/pack'
export const PAIR_MEMORY_FILE = join('state', 'pair-memory.json')
const MAX_CACHED = 60

const headersOf = (binding) => ({
  authorization: `Bearer ${binding.credential}`,
  'x-we-device': binding.id,
  'x-we-generation': binding.generation,
})

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 已经没了 */ }
    throw error
  }
}

export function readPairMemoryCache(root) {
  try {
    const value = JSON.parse(readFileSync(join(root, PAIR_MEMORY_FILE), 'utf8'))
    return value && typeof value === 'object' && Array.isArray(value.records) ? value : null
  } catch { return null }
}

/** 拉人格包：验过再落，落了记 state/persona-pack.json。 */
export async function pullPersonaPack({ root, bindingFile, fetcher = pairedHostFetcher, now = Date.now() }) {
  const binding = readMemoryRemoteBinding(bindingFile)
  if (!binding.paired) throw hubError('PERSONA_PULL_UNPAIRED', 'This device is not paired with a World Eye host')
  const endpoint = new URL(PERSONA_PACK_PATH, `https://${binding.paired.hostId}.world-eye.invalid`)
  const response = await fetcher(binding.paired)(endpoint, {
    headers: headersOf(binding), signal: AbortSignal.timeout(8000),
  })
  let data
  try { data = await response.json() } catch { throw hubError('BAD_PERSONA_PACK', 'Invalid persona pack reply') }
  if (!response.ok || data?.ok !== true) {
    throw hubError(typeof data?.error === 'string' ? data.error : 'PERSONA_PACK_UNAVAILABLE', 'Persona pack was not served')
  }
  if (data.generation !== binding.generation) throw hubError('BAD_PERSONA_PACK', 'Persona pack generation does not match')
  const pack = verifyPersonaPack(data)
  const applied = applyPersonaPack({ root, pack, generation: binding.generation, now })
  return {
    version: pack.version,
    fingerprint: pack.fingerprint,
    files: pack.files.length,
    written: applied.written,
    unchanged: applied.unchanged,
  }
}

/** 拉记忆快照：游标增量（第一页全量，后面按 upserts/removedIds 合并），落 state/pair-memory.json。 */
export async function pullMemorySnapshot({
  root, bindingFile, now = Date.now(), maxPages = 4,
  load = readMemoryRemoteBinding, view = readRemoteMemoryView,
}) {
  const binding = load(bindingFile)
  if (!binding.paired) throw hubError('MEMORY_PULL_UNPAIRED', 'This device is not paired with a World Eye host')
  const cached = readPairMemoryCache(root)
  let cursor = cached && cached.generation === binding.generation && cached.cursor ? cached.cursor : null
  let records = cursor ? cached.records : []
  let page = await view(bindingFile, cursor)
  let pages = 0
  for (;;) {
    pages += 1
    if (!cursor) records = page.records
    else {
      const byId = new Map(records.map((row) => [row.id, row]))
      for (const row of page.upserts || []) byId.set(row.id, row)
      for (const id of page.removedIds || []) byId.delete(id)
      records = [...byId.values()]
    }
    cursor = page.cursor
    if (page.hasMore !== true || pages >= maxPages) break
    page = await view(bindingFile, cursor)
  }
  records = [...records].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0)).slice(0, MAX_CACHED)
  const state = { generation: binding.generation, cursor, records, pulledAt: new Date(now).toISOString() }
  writeJsonAtomic(join(root, PAIR_MEMORY_FILE), state)
  return { seq: cursor?.seq ?? 0, records: records.length, pages }
}

/** 一次拉两样：人格包 + 记忆快照。任一样失败就抛，不吞。 */
export async function pullPairedAll({ root, bindingFile, now = Date.now(), ...options }) {
  const persona = await pullPersonaPack({ root, bindingFile, now, ...(options.fetcher ? { fetcher: options.fetcher } : {}) })
  const memory = await pullMemorySnapshot({ root, bindingFile, now, ...(options.view ? { view: options.view } : {}) })
  return { persona, memory }
}
