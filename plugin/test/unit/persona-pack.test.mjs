import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  applyPersonaPack, PERSONA_PACK_FILES, readPersonaPack, readPersonaPackState, verifyPersonaPack,
} from '../../lib/host/persona-pack.mjs'
import { createPairedMemoryGateway, PERSONA_PACK_PATH } from '../../lib/host/paired-memory-gateway.mjs'
import { pullMemorySnapshot, pullPersonaPack, readPairMemoryCache } from '../../lib/host/persona-pull.mjs'

const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'we-persona-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const write = (file, text) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text) }

function fixture(t) {
  const root = tmp(t), pluginDir = tmp(t)
  write(join(root, 'self', 'identity.md'), '# 汐\n我是汐。\n')
  write(join(root, 'self', 'anchor.md'), '# 锚点\n')
  write(join(root, 'self', 'questions.md'), '还没想通的。\n')
  write(join(root, 'self', 'taste.md'), '口味。\n')
  write(join(root, 'self', 'capabilities.md'), '会什么。\n')
  write(join(root, 'self', 'privacy.md'), '红线。\n')
  write(join(pluginDir, 'prompts', 'persona-core.md'), '# 人格卡\n')
  write(join(pluginDir, 'prompts', 'style-rules.md'), '# 文风\n')
  return { root, pluginDir }
}

test('人格包：读出来有版本、指纹、八份文件；指纹能验，改一个字就验不过', (t) => {
  const { root, pluginDir } = fixture(t)
  const pack = readPersonaPack({ root, pluginDir })
  assert.equal(pack.files.length, PERSONA_PACK_FILES.length)
  assert.match(pack.fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(Number.isNaN(Date.parse(pack.version)), false)
  assert.equal(pack.missing, undefined)
  assert.deepEqual(verifyPersonaPack(pack).fingerprint, pack.fingerprint)

  const edited = structuredClone(pack)
  edited.files[0].text += '改一个字'
  assert.throws(() => verifyPersonaPack(edited), { code: 'BAD_PERSONA_PACK' })

  const wrong = structuredClone(pack)
  wrong.fingerprint = '0'.repeat(64)
  assert.throws(() => verifyPersonaPack(wrong), { code: 'BAD_PERSONA_PACK' })

  const unknown = structuredClone(pack)
  unknown.files.push({ key: 'extra', sha256: sha('x'), text: 'x' })
  assert.throws(() => verifyPersonaPack(unknown), { code: 'BAD_PERSONA_PACK' })
})

test('人格包：落到手机 root 的 self/* 与 prompts/*（personal 层），状态记进 state/persona-pack.json', (t) => {
  const { root, pluginDir } = fixture(t)
  const pack = readPersonaPack({ root, pluginDir })
  const phone = tmp(t)
  const first = applyPersonaPack({ root: phone, pack, generation: 'gen-1', now: Date.parse('2026-12-23T13:40:00Z') })
  assert.equal(first.written.length, PERSONA_PACK_FILES.length)
  assert.equal(readFileSync(join(phone, 'self', 'identity.md'), 'utf8'), '# 汐\n我是汐。\n')
  assert.equal(readFileSync(join(phone, 'prompts', 'persona-core.md'), 'utf8'), '# 人格卡\n')
  const state = readPersonaPackState(phone)
  assert.equal(state.fingerprint, pack.fingerprint)
  assert.equal(state.version, pack.version)
  assert.equal(state.generation, 'gen-1')
  assert.equal(state.pulledAt, '2026-12-23T13:40:00.000Z')

  const again = applyPersonaPack({ root: phone, pack })
  assert.equal(again.written.length, 0)
  assert.equal(again.unchanged.length, PERSONA_PACK_FILES.length)

  // 手机 root 再读一遍（prompts 走 personal 层）→ 同一个指纹
  assert.equal(readPersonaPack({ root: phone, pluginDir }).fingerprint, pack.fingerprint)
})

test('配对网关：同一条配对凭据 + 世代号才给人格包', async (t) => {
  const { root, pluginDir } = fixture(t)
  const credential = 'c'.repeat(64)
  mkdirSync(join(root, 'state', 'memory-authority'), { recursive: true, mode: 0o700 })
  writeFileSync(join(root, 'state', 'memory-authority', 'pairing-gateway.json'),
    JSON.stringify({ generation: 'gen-1', peers: { 'peer-a': credential } }), { mode: 0o600 })
  const gateway = createPairedMemoryGateway(root, { pluginDir })
  const req = (generation = 'gen-1', method = 'GET') => ({ url: PERSONA_PACK_PATH, method, headers: { 'x-we-generation': generation } })
  const call = (overrides = {}) => gateway({ req: req(), peer: 'peer-a', current: () => 'peer-a',
    signal: AbortSignal.timeout(1000), ...overrides })

  const ok = await call()
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.generation, 'gen-1')
  assert.equal(ok.body.files.length, PERSONA_PACK_FILES.length)
  assert.equal(verifyPersonaPack(ok.body).fingerprint, ok.body.fingerprint)

  assert.equal((await call({ req: req('gen-2') })).status, 409)
  assert.equal((await call({ peer: null })).status, 401)
  assert.equal((await call({ current: () => null })).status, 401)
  assert.equal((await call({ req: req('gen-1', 'POST') })).status, 405)
  assert.equal((await call({ peer: 'peer-b' })).status, 403)
})

test('手机端拉取：假配对客户端拉人格包 → 验过落盘；记忆快照按游标合并落 state/pair-memory.json', async (t) => {
  const { root: macRoot, pluginDir } = fixture(t)
  const pack = readPersonaPack({ root: macRoot, pluginDir })
  const phone = tmp(t)
  const hostId = '11111111-1111-1111-1111-111111111111'
  const peerId = '22222222-2222-2222-2222-222222222222'
  mkdirSync(join(phone, 'state', 'memory-authority'), { recursive: true, mode: 0o700 })
  const bindingFile = join(phone, 'state', 'memory-authority', 'binding.json')
  writeFileSync(bindingFile, JSON.stringify({
    generation: 'gen-1',
    paired: { base: 'https://192.168.40.3:47826', keyPin: 'a'.repeat(64), hostId, peerId, credential: 'b'.repeat(64) },
  }), { mode: 0o600 })

  const calls = []
  const fetcher = () => async (endpoint, options) => {
    calls.push({ url: String(endpoint), headers: options.headers })
    return { ok: true, status: 200, json: async () => ({ ok: true, generation: 'gen-1', ...pack }) }
  }
  const pulled = await pullPersonaPack({ root: phone, bindingFile, fetcher, now: Date.parse('2026-12-23T13:45:00Z') })
  assert.equal(pulled.fingerprint, pack.fingerprint)
  assert.equal(pulled.files, PERSONA_PACK_FILES.length)
  assert.equal(calls[0].url, `https://${hostId}.world-eye.invalid${PERSONA_PACK_PATH}`)
  assert.equal(calls[0].headers.authorization, 'Bearer ' + 'b'.repeat(64))
  assert.equal(calls[0].headers['x-we-device'], peerId)
  assert.equal(calls[0].headers['x-we-generation'], 'gen-1')
  assert.equal(readPersonaPackState(phone).fingerprint, pack.fingerprint)

  const cursor = { generation: 'gen-1', scope: 'public', limit: 20, seq: 2, digest: 'd'.repeat(64) }
  const row = (id, seq) => ({ id, kind: 'note', gist: 'g-' + id, ts: '2026-12-23T01:00:00Z', seq })
  const views = [
    { cursor, records: [row('a', 2), row('b', 1)] },
    { cursor: { ...cursor, seq: 3 }, upserts: [row('c', 3)], removedIds: ['b'], hasMore: false },
  ]
  const fakeLoad = () => ({ paired: { hostId, peerId }, id: peerId, credential: 'b'.repeat(64), generation: 'gen-1' })
  let page = 0
  const fakeView = async (file, prev) => {
    assert.deepEqual(prev, page === 0 ? null : views[0].cursor)
    return views[page++]
  }
  const first = await pullMemorySnapshot({ root: phone, bindingFile, load: fakeLoad, view: fakeView,
    now: Date.parse('2026-12-23T13:45:00Z') })
  assert.equal(first.seq, 2)
  assert.deepEqual(readPairMemoryCache(phone).records.map((r) => r.id).sort(), ['a', 'b'])

  const snap = await pullMemorySnapshot({ root: phone, bindingFile, load: fakeLoad, view: fakeView,
    now: Date.parse('2026-12-23T13:50:00Z') })
  assert.equal(snap.seq, 3)
  assert.equal(snap.pages, 1)
  const cache = readPairMemoryCache(phone)
  assert.deepEqual(cache.records.map((r) => r.id).sort(), ['a', 'c'])
  assert.equal(cache.cursor.seq, 3)
  assert.equal(cache.pulledAt, '2026-12-23T13:50:00.000Z')
})
