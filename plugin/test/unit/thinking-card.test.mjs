import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { thinkingCardArgs } from '../../lib/thinking-card.mjs'

const exec = promisify(execFile)
const cardCli = fileURLToPath(new URL('../../scripts/door-thinking-card.mjs', import.meta.url))
const fakeBot = { chatId: 'oc_fixture' }

test('card switch takes priority and the same launcher retains lane and resume flags', () => {
  const base = { script: cardCli, log: '/fixture.log', pid: 100, kind: 'away', resume: true, since: 123, from: 42 }
  assert.equal(thinkingCardArgs({ ...base, cfg: { feishu: { thinkingCard: false, bot: fakeBot } } }), null)
  assert.equal(thinkingCardArgs({ ...base, cfg: { feishu: { bot: { ...fakeBot, thinkingCard: false } } } }), null)
  const args = thinkingCardArgs({ ...base, cfg: { feishu: { thinkingCard: true, bot: { ...fakeBot, thinkingCard: false } } } })
  assert.deepEqual(args.slice(7), ['--kind', 'away', '--from', '42', '--resume', '--since', '123'])
})

test('Feishu receives a new shore card and an away recovery card, then updates the same card IDs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'world-eye-card-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const world = join(home, 'world')
  const config = join(home, '.config', 'feishu-docx')
  mkdirSync(config, { recursive: true })
  mkdirSync(join(world, 'state'), { recursive: true })
  writeFileSync(join(config, '.env'), 'FEISHU_APP_ID=mock-app\nFEISHU_APP_SECRET=mock-secret\n')
  const preload = join(home, 'fetch.mjs')
  writeFileSync(preload, `
import { appendFileSync } from 'node:fs';
globalThis.fetch = async (value, options) => {
  const { pathname } = new URL(value);
  if (pathname.includes('tenant_access_token')) return Response.json({code:0,tenant_access_token:'fixture',expire:3600});
  if (!pathname.includes('/im/v1/messages')) throw new Error('unexpected request');
  const body = JSON.parse(options.body);
  appendFileSync(process.env.FIXTURE_REQUESTS, JSON.stringify({method:options.method, pathname, card:JSON.parse(body.content)})+'\\n');
  return Response.json({code:0,data:{message_id:'om_fixture'}});
};`)
  const logs = join(world, 'logs')
  mkdirSync(logs)
  const doorLogs = join(home, '.dsh', 'world-eye-door', 'logs')
  mkdirSync(doorLogs, { recursive: true })
  writeFileSync(join(world, 'state', 'resume-session.json'), JSON.stringify({ wake: { at: 123, status: 'fail' } }))
  const options = [{ kind: 'present', label: '在岸', color: 'purple' }, { kind: 'away', label: '出海', color: 'orange', resume: true }, { kind: 'present', label: '在岸', color: 'purple', resume: true }]
  await Promise.all(options.map(async ({ kind, label, color, resume }) => {
    const requests = join(home, `${kind}-${!!resume}.jsonl`)
    const log = kind === 'away' ? join(logs, 'wake.log') : resume ? join(logs, 'resume-present-456.log') : join(doorLogs, 'door-123.log')
    const since = kind === 'away' ? '123' : '456'
    writeFileSync(log, 'dsh: reasoning:\nsynthetic fixture\n')
    await exec(process.execPath, ['--import', preload, cardCli, '--log', log, '--chat', fakeBot.chatId,
      '--pid', '99999999', '--kind', kind, ...(resume ? ['--resume', '--since', since] : [])],
    { timeout: 10_000, env: { ...process.env, HOME: home, DSH_HOME: join(home, '.dsh'), WORLD_EYE_HOME: world, FIXTURE_REQUESTS: requests } })
    const calls = readFileSync(requests, 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(calls[0].method, 'POST')
    assert.match(calls[0].card.header.title.content, new RegExp(label))
    assert.equal(calls[0].card.header.template, color)
    if (resume) assert.match(calls[0].card.elements[0].text.content, /接回原会话/)
    assert.equal(calls.filter(({ method }) => method === 'POST').length, 1)
    assert.equal(calls.at(-1).method, 'PATCH')
    assert.match(calls.at(-1).pathname, /\/om_fixture$/)
    assert.match(calls.at(-1).card.header.title.content, kind === 'away' ? /出海.*API 暂未恢复/ : /在岸.*收工了/)
  }))
})
