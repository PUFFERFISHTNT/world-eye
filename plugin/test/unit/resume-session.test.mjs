import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { readModelProbe, selectionForRun } from '../../lib/model-config.mjs'

const cli = fileURLToPath(new URL('../../scripts/resume-session.mjs', import.meta.url))
const sessionId = 'session-test'
const trailer = '</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>'
const reason = { type: 'reasoning', text: `继续执行下一步。\n${trailer}` }
const answer = { type: 'text', text: `已完成。这里引用协议示例：\n${trailer}` }
const turn = (number, content, provider = 'broken', extra = []) => [
  { type: 'turn/start', data: { turn: number } },
  { type: 'assistant/message', data: { turn: number, step: 1, message: { content, source: { provider, model: 'model' } } } },
  ...extra,
  { type: 'turn/end', data: { turn: number, reason: { kind: 'completed' } } },
]
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n'

function fixture(t, kind = 'door') {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'world-eye-resume-')))
  t.after(() => import('node:fs/promises').then(({ rm }) => rm(home, { recursive: true, force: true })))
  const world = join(home, 'world')
  const cwd = kind === 'wake' ? world : join(home, 'door')
  const file = join(home, 'sessions', `--${cwd.slice(1).replaceAll('/', '-')}--`, sessionId, 'session.v4.jsonl')
  mkdirSync(cwd)
  if (world !== cwd) mkdirSync(world)
  mkdirSync(dirname(file), { recursive: true })
  const env = { ...process.env, DSH_HOME: home, DSH_SESSIONS_DIR: join(home, 'sessions'), WORLD_EYE_HOME: world, WORLD_EYE_DOOR: cwd }
  const call = (...args) => execFileSync(process.execPath, [cli, '--cwd', cwd, ...args], { env, encoding: 'utf8', timeout: 15_000 })
  const run = (...args) => call('--session', sessionId, ...args)
  return { call, run, env, file, home, world, cwd }
}

test('DSML in the final reasoning is recoverable; a reply or a real call is not', (t) => {
  const { file, run } = fixture(t)
  const probe = (rows) => {
    writeFileSync(file, jsonl(rows))
    const result = run('--probe')
    return JSON.parse(result.slice(result.indexOf('{'))).outcome
  }
  assert.equal(probe(turn(1, [reason])), 'lost-call')
  assert.equal(probe([...turn(1, [reason]), ...turn(2, [answer])]), 'clean')
  assert.equal(probe(turn(1, [reason], 'broken', [{ type: 'tool/call', data: { turn: 1, step: 1 } }])), 'clean')
})

function fakeKernel({ env, home, world, file }, outcomes) {
  const app = join(home, 'DSH.app')
  const bin = join(app, 'Contents', 'MacOS', 'DeepSeek Harness')
  const capture = join(home, 'attempts.jsonl')
  const overlay = join(world, 'headless-overlay.yml')
  mkdirSync(dirname(bin), { recursive: true })
  mkdirSync(join(app, 'Contents', 'Resources'), { recursive: true })
  writeFileSync(join(app, 'Contents', 'Resources', 'app.asar'), '')
  writeFileSync(join(app, 'Contents', 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.0.0</string></dict></plist>')
  writeFileSync(overlay, 'fake-base: true')
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const capture = ${JSON.stringify(capture)};
const attempt = fs.existsSync(capture) ? fs.readFileSync(capture, 'utf8').trim().split('\\n').length : 0;
const patches = args.flatMap((x,i) => x === '--patch' ? [fs.readFileSync(args[i+1], 'utf8')] : []);
const lock = (() => { try { return JSON.parse(fs.readFileSync('session.lock', 'utf8')); } catch { return null; } })();
fs.appendFileSync(capture, JSON.stringify({ id: args[args.indexOf('--session-id') + 1], patches,
  role: process.env.DSH_WORLD_EYE_WAKE, channel: process.env.WORLD_EYE_DOOR_CHANNEL,
  shift: process.env.WORLD_EYE_SHIFT_ID, wakeId: process.env.DSH_WORLD_EYE_WAKE_ID,
  wakeMarker: args.at(-1).includes('world-eye:wake-task:v1'), lockPid: lock?.pid,
  parent: process.ppid }) + '\\n');
fs.appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(outcomes)}[attempt] || '');
`, { mode: 0o700 })
  env.WORLD_EYE_DSH_APP = app
  return () => readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse)
}

function fakeWakeLease({ env, home, world }, { fail = '' } = {}) {
  const bin = join(home, 'fixture-path')
  mkdirSync(bin)
  writeFileSync(join(world, 'lease.json'), JSON.stringify({ target: 'fixture.invalid', keyPath: '/fixture-key' }))
  writeFileSync(join(bin, 'ssh'), `#!${process.execPath}
const action = process.argv.at(-1).split(' ')[0];
const ok = action !== ${JSON.stringify(fail)};
console.log(JSON.stringify({ ok, ...(!ok ? { reason: 'fixture-denied' } : {}) }));
`, { mode: 0o700 })
  env.PATH = `${bin}:${env.PATH}`
}

const errorTurn = (n, provider, code) => [
  { type: 'turn/start', data: { turn: n } },
  { type: 'request/context', data: { provider, model: 'model' } },
  { type: 'turn/end', data: { turn: n, reason: { kind: 'error', error: { message: `HTTP ${code}` } } } },
]

test('recovery keeps the session ID and retries when exit 0 still lost a tool call', (t) => {
  const f = fixture(t)
  const attempts = fakeKernel(f, [jsonl(turn(2, [reason], 'alternate')), jsonl(turn(3, [answer], 'primary'))])
  const { file, run, world } = f
  writeFileSync(join(world, 'config.json'), JSON.stringify({ model: { door: 'primary/model', doorFallbacks: ['broken/model', 'alternate/model'] } }))
  writeFileSync(file, jsonl(turn(1, [reason])))

  assert.match(run('--since', '1234', '--max', '2', '--no-guard'), /退出 0，但会话仍未完成/)
  const runs = attempts()
  assert.deepEqual(runs.map(({ id }) => id), [sessionId, sessionId])
  assert.match(runs[0].patches[1], /provider: ["']?alternate\b/)
  assert.match(runs[1].patches[1], /provider: ["']?primary\b/)
  for (const row of runs) {
    assert.equal(row.patches[0], 'fake-base: true')
    assert.equal(row.role, 'door')
    assert.equal(row.channel, 'feishu')
    assert.equal(row.shift, '1234')
    assert.equal(row.lockPid, row.parent)
  }
  const { door } = JSON.parse(readFileSync(join(world, 'state', 'resume-session.json'), 'utf8'))
  assert.equal(door.status, 'ok')
  assert.equal(door.attempt, 2)
  assert.throws(() => readFileSync(join(f.cwd, 'session.lock')), { code: 'ENOENT' })
})

test('429 then 503 continue the marked original wake session, even with a newer unrelated history', (t) => {
  const f = fixture(t, 'wake')
  fakeWakeLease(f)
  const { call, world, file } = f
  const capture = fakeKernel(f, [jsonl(errorTurn(2, 'backup', 503)), jsonl(turn(3, [answer], 'last'))])
  const since = Date.now() - 1000
  const marker = 'world-eye:shift:test-wake'
  const unrelated = join(dirname(dirname(file)), 'session-unrelated', 'session.v4.jsonl')
  mkdirSync(dirname(unrelated))
  writeFileSync(join(world, 'config.json'), JSON.stringify({ model: { wake: 'main/model', wakeFallbacks: ['backup/model', 'last/model'] } }))
  writeFileSync(file, jsonl([
    { type: 'session', createdAt: since + 25 },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: marker }] } },
    ...errorTurn(1, 'main', 429).slice(1),
  ]))
  writeFileSync(unrelated, jsonl([{ type: 'session', createdAt: since + 26 }, ...turn(1, [answer])]))
  const later = new Date(Date.now() + 60_000)
  utimesSync(unrelated, later, later)

  assert.match(call('--kind', 'wake', '--since', String(since), '--marker', marker, '--wake-reason', 'plan', '--wake-id', 'original-wake', '--max', '2', '--no-guard'), /续跑成功/)
  const runs = capture()
  assert.deepEqual(runs.map(({ id }) => id), [sessionId, sessionId])
  assert.match(runs[0].patches[1], /provider: ["']?backup\b/)
  assert.match(runs[1].patches[1], /provider: ["']?last\b/)
  assert.ok(runs.every((r) => r.role === 'plan' && r.wakeId === 'original-wake' && r.wakeMarker))
})

test('a zero exit with no new event cannot mark the interrupted session recovered', (t) => {
  const f = fixture(t)
  fakeKernel(f, [])
  writeFileSync(f.file, jsonl(errorTurn(1, 'main', 503)))
  assert.throws(() => f.run('--max', '1', '--no-guard'), (e) => e.status === 1)
  const { door } = JSON.parse(readFileSync(join(f.world, 'state', 'resume-session.json'), 'utf8'))
  assert.equal(door.status, 'fail')
})

test('a single route with an exhausted balance leaves the session pending without another request', (t) => {
  const f = fixture(t)
  const rows = errorTurn(1, 'official', 402)
  rows.at(-1).data.reason.error = { status: 402, code: 'QUOTA', message: 'Insufficient Balance' }
  writeFileSync(f.file, jsonl(rows))
  writeFileSync(join(f.world, 'config.json'), JSON.stringify({ model: { door: 'official/model' } }))
  assert.throws(() => f.run('--no-guard'), (e) => e.status === 1 && /原会话保留为待恢复/.test(e.stdout))
  const { door } = JSON.parse(readFileSync(join(f.world, 'state', 'resume-session.json'), 'utf8'))
  assert.deepEqual([door.sessionId, door.status, door.tried], [sessionId, 'fail', 0])
})

test('recharging the primary can recover on the next new session after ordered same-ID failover', (t) => {
  const f = fixture(t)
  const cfg = { model: { door: 'main/model', doorFallbacks: ['backup/model', 'last/model'] } }
  const capture = fakeKernel(f, [jsonl(errorTurn(2, 'backup', 503)), jsonl(turn(3, [answer], 'last'))])
  const initial = errorTurn(1, 'main', 402)
  initial.at(-1).data.reason.error = { code: 'QUOTA', status: 402 }
  writeFileSync(f.file, jsonl(initial))
  writeFileSync(join(f.world, 'config.json'), JSON.stringify(cfg))
  assert.match(f.run('--no-guard'), /续跑成功/)
  assert.deepEqual(capture().map(({ id, patches }) => [id, patches[1].match(/provider: '([^']+)'/)[1]]), [
    [sessionId, 'backup'], [sessionId, 'last'],
  ])
  assert.equal(readModelProbe(f.world, 'door').step, 1)
  assert.equal(selectionForRun(f.world, 'door', cfg).index, 0)
  writeFileSync(f.file, jsonl(turn(1, [answer], 'main')))
  assert.match(f.run('--no-guard', '--origin-index', '0'), /正常收工/)
  assert.equal(readModelProbe(f.world, 'door').step, 0)
})

test('a detached legacy wake callback cannot overwrite the original active recovery record', (t) => {
  const f = fixture(t, 'wake')
  const dir = join(f.world, 'state')
  mkdirSync(dir)
  writeFileSync(join(dir, 'wake-active.json'), JSON.stringify({ pid: process.pid, startedAt: 100, recovering: true }))
  const record = { wake: { at: 100, status: 'running', sessionId: 'session-original' } }
  writeFileSync(join(dir, 'resume-session.json'), JSON.stringify(record))
  writeFileSync(f.file, jsonl(turn(1, [reason])))
  assert.match(f.run('--kind', 'wake', '--since', '200', '--no-guard'), /跳过重复续跑/)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'resume-session.json'), 'utf8')), record)
})

test('wake recovery without authority cannot issue a model request', (t) => {
  const f = fixture(t, 'wake')
  const attempts = fakeKernel(f, [jsonl(turn(2, [answer]))])
  fakeWakeLease(f, { fail: 'renew' })
  writeFileSync(f.file, jsonl(errorTurn(1, 'main', 503)))
  assert.throws(() => f.run('--kind', 'wake', '--no-guard'), e => e.status === 1 && /无法确认租约/.test(e.stdout))
  assert.throws(attempts, { code: 'ENOENT' })
  assert.throws(() => readFileSync(join(f.world, 'state', 'wake-active.json')), { code: 'ENOENT' })
})
