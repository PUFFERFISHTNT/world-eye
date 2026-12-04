import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readLegacyBaseline, LEGACY_HOT_PATH, legacyBlobOid } from '../../kernel/hub/legacy-memory.mjs'
import { attachPassiveRecall } from '../../lib/host/passive-recall.mjs'

test('automatic recall stays within the opted-in session and clears its context on a new topic or outage', async () => {
  const data = [
    { id: 'public-light', gist: '海星灯水族箱设置：七小时 <提示>', visibility: 'public' },
    { id: 'private-light', gist: '海星灯水族箱设置：保密证据', visibility: 'private' },
  ].map(row => JSON.stringify({ ...row, kind: 'note', ts: '2026-10-01T12:00:00Z' })).join('\n') + '\n'
  const baseline = readLegacyBaseline({ commit: 'a'.repeat(40), files: [{ path: LEGACY_HOT_PATH, oid: legacyBlobOid(data, 'sha1'), text: data }] })
  let provider, prepare, probes = 0, outdated = false
  const ctx = {
    systemPrompt: { context(def) { provider = def } },
    on(event, fn) { assert.equal(event, 'agent/pre-step'); prepare = fn },
  }
  const journal = {
    async readRef() { probes++; if (outdated) throw Error('network outage'); return 'revision' },
    async readSnapshot() { return { head: 'revision', memoryHistory: { records: baseline.rows, superseded: baseline.superseded } } },
  }
  const stop = attachPassiveRecall(ctx, { journalPath: process.cwd(), readJournal: () => journal, shouldRecall: agent => agent.session.enabled })
  const on = { session: { enabled: true } }, off = { session: { enabled: false } }
  const message = (text, kind = 'user') => ({ source: { kind }, content: [{ type: 'text', text }] })
  const step = (agent, turn, msg) => prepare({ agent, turn, step: 1, messages: [msg] }, () => provider.text({ agent }))
  const question = '还记得海星灯水族箱的设置吗？'
  const found = await step(on, 2, message(question))
  assert.match(found, /七小时/)
  assert.match(found, /\\u003c提示\\u003e/)
  assert.doesNotMatch(found, /保密证据/)
  assert.equal(await step(off, 2, message(question)), '')
  assert.equal(await step(on, 3, message('帮我生成一首小诗')), '')
  assert.equal(await step(on, 4, message(question, 'runtime-context')), '')
  assert.equal(probes, 1)
  outdated = true
  assert.equal(await step(on, 5, message(question)), '')
  assert.equal(probes, 2)
  stop()
})

test('remote passive recall uses the current authority and never falls back to the local journal', async () => {
  let provider, prepare, requests = 0, disconnected = false
  const ctx = {
    systemPrompt: { context(def) { provider = def } },
    on(_, fn) { prepare = fn },
  }
  attachPassiveRecall(ctx, {
    journalPath: process.cwd(), remoteFile: '/fixture/private.json', shouldRecall: () => true,
    readJournal: () => assert.fail('a configured remote binding must not read a local journal'),
    remoteRecall: async (_, query) => {
      requests++
      assert.match(query, /海星灯/)
      if (disconnected) throw new Error('offline')
      return { results: [{ id: 'remote-fact', ts: '2026-10-01T12:00:00Z', status: 'current', gist: '海星灯确认了五小时' }] }
    },
  })
  const agent = { session: {} }
  const turn = turn => prepare({
    agent, turn, step: 1, messages: [{ source: { kind: 'user' },
      content: [{ type: 'text', text: '还记得海星灯的设置吗？' }] }],
  }, () => provider.text({ agent }))
  assert.match(await turn(1), /五小时/)
  disconnected = true
  assert.equal(await turn(2), '')
  assert.equal(requests, 2)
})
