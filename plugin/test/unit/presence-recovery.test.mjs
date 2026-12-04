import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { beginPresenceRun, finishPresenceRun, tideRunMayContainNativeText } from '../../lib/host/presence-mailbox.mjs'

const exec = promisify(execFile)
const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url))

test('legacy scanner resumes its own shift with App enabled but refuses an App shift after rollback', async t => {
  const home = await mkdtemp(join(tmpdir(), 'we-native-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'world-eye'), state = join(root, 'state')
  const door = join(home, 'world-eye-door')
  const plugin = join(home, 'plugins', 'dsh-world-eye', 'scripts')
  const marker = join(state, 'tide-attendant.json')
  const abnormal = join(door, 'abnormal.json')
  const dispatch = join(home, 'recovery-dispatch')
  const now = Date.now(), nativeAt = now - 5_000
  const failure = JSON.stringify({ at: now, startedAt: nativeAt, code: 1 })
  const workspaceId = 'f'.repeat(32)
  const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: home, WORLD_EYE_HOME: root, WE_TEST_RECOVERY_DISPATCH: dispatch }
  const run = (script, ...args) => exec(process.execPath, [join(scripts, script), ...args], { cwd: home, env, timeout: 5000 })
  await Promise.all([mkdir(state, { recursive: true }), mkdir(door), mkdir(plugin, { recursive: true })])
  await Promise.all([
    writeFile(abnormal, failure),
    writeFile(marker, JSON.stringify({ version: 1, workspaceId, mode: 'native' }), { mode: 0o600 }),
    writeFile(join(plugin, 'resume-session.mjs'),
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.WE_TEST_RECOVERY_DISPATCH, 'dispatched');"),
  ])

  const identity = { worldRoot: root, workspaceId, nativeMode: true }
  const native = beginPresenceRun(identity, { kind: 'present', at: nativeAt })
  assert.ok(native)
  assert.ok(finishPresenceRun(identity, native, 'interrupted'))
  await Promise.all(['resume-scan.mjs', 'resume-session.mjs', 'resume-guard.mjs']
    .map(script => run(script, '--run-at', String(nativeAt))))
  assert.deepEqual((await readdir(state)).sort(), ['tide-attendant.json', 'tide-desk'])
  assert.equal(await readFile(abnormal, 'utf8'), failure)
  await assert.rejects(readFile(dispatch), { code: 'ENOENT' })

  const card = (...args) => run('door-thinking-card.mjs', ...args)
  const nativeTempLog = join(home, 'private-tide.log')
  await writeFile(nativeTempLog, 'Synthetic private output')
  assert.equal((await card('--log', nativeTempLog, '--chat', 'fixture')).stdout, '')
  const oldPath = join(door, 'logs', `door-${nativeAt}.log`)
  assert.equal((await card('--log', oldPath, '--chat', 'fixture')).stdout, '')
  await rm(marker)
  assert.equal(tideRunMayContainNativeText(root, { kind: 'present', at: nativeAt }), true)
  await run('resume-scan.mjs')
  await assert.rejects(readFile(dispatch), { code: 'ENOENT' })
  assert.equal((await card('--log', oldPath, '--chat', 'fixture')).stdout, '')

  // A separate legacy shift keeps its scanner and retry worker.
  await writeFile(marker, JSON.stringify({version: 1, workspaceId, mode: 'native'}), { mode: 0o600 })
  const legacy = { at: now + 1, startedAt: nativeAt + 1, code: 1 }
  await writeFile(abnormal, JSON.stringify(legacy))
  await run('resume-scan.mjs')
  for (let i = 0; i < 40; i++) {
    if (await readFile(dispatch, 'utf8').catch(() => null) === 'dispatched') break
    await sleep(50)
  }
  assert.equal(await readFile(dispatch, 'utf8'), 'dispatched')
  assert.equal(JSON.parse(await readFile(join(state, 'resume-scan.json'), 'utf8')).forAt, legacy.at)
})
