import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createJournal } from '../../kernel/hub/journal.mjs'
import { createMemoryHttp, createMemoryHttpClient } from '../../kernel/hub/memory-http.mjs'
import { createHostMemorySubmit } from '../../lib/host/memory-submit.mjs'
import { makeMemoryTools } from '../../tools/memory/definitions.mjs'

test('DSH memory tool queues privately, resumes after restart, keeps the original and confirmed actor', async t => {
  const root = await mkdtemp(join(tmpdir(), 'we-host-submit-'))
  const savedBinding = process.env.WORLD_EYE_MEMORY_REMOTE_CONFIG
  process.env.WORLD_EYE_MEMORY_REMOTE_CONFIG = join(root, 'configured-binding.json')
  t.after(() => {
    if (savedBinding === undefined) delete process.env.WORLD_EYE_MEMORY_REMOTE_CONFIG
    else process.env.WORLD_EYE_MEMORY_REMOTE_CONFIG = savedBinding
  })
  const journal = createJournal({ repoDir: join(root, 'authority.git') })
  await journal.init()
  const generation = 'shared-test'
  const credential = 'fixture-credential'.repeat(3)
  let permitted = true
  const server = createServer(createMemoryHttp({ journal, generation, authenticateDevice({ id, credential: received }) {
    if (received !== credential || id !== 'test-host') return null
    return { actor: id, read: true, write: permitted }
  } }))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await journal.release()
    await rm(root, { recursive: true, force: true })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const config = { url: `http://127.0.0.1:${server.address().port}`, id: 'test-host', credential, generation, allowLoopbackHttp: true }
  let lost = true, wrongGeneration = false
  const load = () => wrongGeneration ? { ...config, generation: 'renewed' } : config
  const connect = data => {
    const client = createMemoryHttpClient(data)
    return { ...client, async append(rows) {
      const confirmed = await client.append(rows)
      if (lost) throw new Error('did not receive response')
      return confirmed
    } }
  }
  const setup = () => createHostMemorySubmit({ root, load, connect })
  const tools = {}
  makeMemoryTools({ tool: entry => tools[entry.name] = entry, sharedSubmit: setup(), world: {
    remember: () => assert.fail('old memory writer must never be used'),
  } })
  const saved = await tools.eye_remember.execute({
    kind: 'note', gist: '可见摘要', detail: ' 首行\n次行\n', why: '\t原样', visibility: 'public',
    factKey: 'fixture.item', parentFactId: '', evidence: 'witnessed', confidence: 0.72, ref: 'source-example', longTerm: true,
  })
  assert.equal(saved.state, 'pending')
  assert.ok(saved.eventId)
  assert.equal((await journal.readHead()).lastSeq, 1)
  await assert.rejects(readFile(join(root, 'memory', 'records.jsonl')), { code: 'ENOENT' })
  const reopened = setup()
  wrongGeneration = true
  assert.deepEqual(await reopened.retry(), [])
  wrongGeneration = false
  permitted = false
  await assert.rejects(reopened.retry(), { code: 'MEMORY_WRITE_FORBIDDEN' })
  permitted = true
  lost = false
  const [receipt] = await reopened.retry()
  assert.equal(receipt.eventId, saved.eventId)
  assert.equal(receipt.state, 'committed')
  assert.equal((await journal.readHead()).lastSeq, 1)
  const { events: [event] } = await journal.readEvents()
  assert.equal(event.actor, config.id)
  const snapshot = await journal.readSnapshot()
  const { row } = snapshot.memoryHistory.records.get(receipt.id)
  assert.equal(row.detail, ' 首行\n次行\n')
  assert.equal(row.why, '\t原样')
  assert.equal(row.ref, 'source-example')
  assert.equal(row.evidence, 'witnessed')
  assert.equal(row.confidence, 0.72)
  assert.equal(row.longTerm, true)
  const shown = await createMemoryHttpClient(config).view()
  assert.deepEqual(shown.records.map(row => row.gist), ['可见摘要'])
  assert.doesNotMatch(JSON.stringify(shown), /次行|source-example/)

  assert.equal((await reopened.remember({ gist: '缺父条目', factKey: 'fixture.item' })).code, 'MEMORY_PARENT_REQUIRED')
  const updated = await reopened.remember({ kind: 'correction', gist: '新值', factKey: 'fixture.item', supersedes: receipt.id })
  assert.equal(updated.state, 'committed')
  const conflict = await reopened.remember({ kind: 'correction', gist: '基于已过期版本', factKey: 'fixture.item', supersedes: receipt.id })
  assert.equal(conflict.state, 'conflict')
  assert.equal(conflict.factHead, updated.id)
  const changed = await createMemoryHttpClient(config).view()
  assert.deepEqual(changed.records, [])
  assert.equal((await journal.readSnapshot()).memoryHistory.records.size, 2)
})
