import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { beginPresenceRun, finishPresenceRun, presenceKey, presenceRunState, tideAttendantState, tideRunMayContainNativeText } from '../../lib/host/presence-mailbox.mjs'
import { createPairedLanGateway } from '../../lib/paired-lan-gateway.mjs'
import { openPairedLan, pairingCookie, pairingPrefix, pairingRoute } from '../../lib/paired-lan-store.mjs'
import { createJournal } from '../../kernel/hub/authority.mjs'
import { appendMemoryBatch } from '../../kernel/hub/append-memory.mjs'
import { readRemoteExplicitRecall, readRemoteMemoryView } from '../../lib/host/memory-remote.mjs'
import { serveLocalMemory } from '../../scripts/serve-local-memory.mjs'
import { sha256 } from '../../kernel/hub/types.mjs'

const exec = promisify(execFile)
const plugin = fileURLToPath(new URL('../../', import.meta.url))
const dsh = process.env.WE_TIDE_TEST_DSH
const history = '/api/world-eye/presence/history'
const messages = '/api/world-eye/presence/messages'
const stop = '/api/world-eye/presence/stop'
const testTimeout = 100_000

async function listening(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return '127.0.0.1:' + server.address().port
}

async function until(check, label) {
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await sleep(100)
  }
  assert.fail('Timed out: ' + label)
}

test('paired TLS starts a real DSH shift, quotes it in the same session, and stops the exact child', {
  skip: !dsh || process.platform === 'win32', timeout: testTimeout,
}, async t => {
  const dir = await mkdtemp(join(await realpath('/tmp'), 'we-tide-smoke-'))
  const hostHome = join(dir, 'web-home'), agentHome = join(dir, 'agent-home')
  const root = join(dir, 'world'), state = join(root, 'state'), patch = join(dir, 'fixture.yml')
  const legacyDoor = join(dir, 'world-eye-door'), legacyLock = join(legacyDoor, 'session.lock')
  const workspaceId = 'b'.repeat(32)
  const binding = { version: 1, worldRoot: root, workspaceId, appText: true, nativeMode: true }
  const bindingPath = join(state, 'presence-history.json')
  const bind = async appText => {
    await writeFile(bindingPath + '.stage', JSON.stringify({ ...binding, appText }), { mode: 0o600, flag: 'wx' })
    await rename(bindingPath + '.stage', bindingPath)
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('WORLD_EYE_') && !key.startsWith('DSH_WORLD_EYE_') && !['DSH_HOME','DSH_PERMISSION_MODE'].includes(key)))
  Object.assign(env, { HOME: dir, WORLD_EYE_HOME: root, WORLD_EYE_NO_LAN: '1', WORLD_EYE_ISOLATED_HOST: '1',
    ELECTRON_RUN_AS_NODE: '1', WE_TIDE_FIXTURE_KEY: 'synthetic-fixture-value' })
  let daemon, daemonClosed, legacy, legacyClosed, gateway, model, store, hostCommand, memoryDaemon, journal
  let releaseLegacy, legacyReceived = false, legacyOutput = ''
  const legacyGate = new Promise(resolve => { releaseLegacy = resolve })
  let daemonOutput = ''
  try {
    await Promise.all([mkdir(state, { recursive: true }), mkdir(hostHome), mkdir(agentHome), mkdir(legacyDoor)])
    await bind(false)
    let modelError, phase = 0, explicitProbeSent = false
    const idFor = digit => presenceKey(workspaceId, 'app', digit.repeat(32))
    const [firstId, secondId, thirdId] = ['1','2','3'].map(idFor)
    const legacyText = 'Synthetic Feishu-side question: what is the door number?'
    const legacyReply = 'Synthetic Feishu reply: dock 18.'
    const firstText = '还记得海星灯水族箱定时设置吗？'
    const firstReply = 'The light timer is seven hours.'
    const secondText = '我上次和你约定的蓝纹雨伞放哪儿？'
    const secondReply = 'The umbrella is behind the orange cabinet.'
    const privateNote = '红陶杯放在储物架第二格。\n标签写「待清洗」。'
    const thirdText = '记住：' + privateNote
    const confirmedFirst = '海星灯水族箱定时设置：七小时。'
    const confirmedSecond = '蓝纹雨伞约定：放在橙色柜子后。'
    const privateDetail = 'FIXTURE_PRIVATE_ORIGINAL_NOT_FOR_TIDE'
    const privateMarker = '金箔密例只存在私密记录'
    const modelAddress = await listening(model = createServer(async (req, res) => {
      try {
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({ object: 'list', data: [{ id: 'tide-test', object: 'model' }] }))
          return
        }
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const data = JSON.parse(Buffer.concat(chunks))
        const names = (data.tools ?? []).map(tool => tool.function.name)
        const observed = JSON.stringify(data.messages)
        // The host may also request a title or another lightweight result.
        if (!names.length) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end('data: ' + JSON.stringify({
            id: 'fixture-title', object: 'chat.completion.chunk', model: 'tide-test',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Tide test' }, finish_reason: 'stop' }],
          }) + '\n\ndata: [DONE]\n\n')
          return
        }
        if (observed.includes(legacyText)) {
          assert.ok(names.includes('eye_feishu'))
          assert.ok(!names.includes('eye_tide_reply'))
          for (const text of [firstText, secondText, firstReply, secondReply]) assert.ok(!observed.includes(text))
          assert.ok(!observed.includes(confirmedFirst) && !observed.includes(confirmedSecond))
          legacyReceived = true
          await legacyGate
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end('data: ' + JSON.stringify({
            id: 'fixture-legacy', object: 'chat.completion.chunk', model: 'tide-test',
            choices: [{ index: 0, delta: { role: 'assistant', content: legacyReply }, finish_reason: 'stop' }],
          }) + '\n\ndata: [DONE]\n\n')
          return
        }
        assert.ok(!observed.includes(legacyText))
        assert.ok(!observed.includes(privateMarker))
        assert.ok(!observed.includes(privateDetail))
        assert.ok(names.includes('eye_tide_reply') && names.includes('eye_tide_wait'))
        assert.deepEqual(names.filter(name => name.startsWith('eye_')).sort(), [
          'eye_recall', 'eye_remember', 'eye_tide_document', 'eye_tide_file', 'eye_tide_reply', 'eye_tide_report',
          'eye_tide_task', 'eye_tide_wait',
        ])
        let args, tool
        const explicitProbe = phase === 0 && !explicitProbeSent
        const n = explicitProbe ? 'explicit-recall' : phase++
        if (explicitProbe) {
          explicitProbeSent = true
          assert.ok(observed.includes(firstText))
          assert.ok(observed.includes(confirmedFirst) && !observed.includes(confirmedSecond), 'initial recall before any model answer')
          tool = 'eye_recall'
          args = { query: '海星灯水族箱定时设置', full: true }
        } else if ([0, 2, 4, 5, 6].includes(n)) {
          if (n === 0) {
            const answer = data.messages.filter(message => message.role === 'tool').map(message => JSON.stringify(message)).join('\n')
            assert.ok(answer.includes(confirmedFirst) && answer.includes('public-summaries'), 'explicit recall returned the public summary in the Tide conversation')
          }
          if (n === 2) {
            // In the same DSH conversation there is both the original exchange
            // and the new message with its exact quote (a tool result).
            assert.ok(observed.includes(firstText) && observed.includes(firstReply))
            assert.ok(observed.includes(secondText) && observed.includes(firstId) && observed.includes('引用的历史消息'))
            assert.ok(observed.includes(secondId))
            // DSH keeps prior runtime reminders as history and appends a
            // replacement. Check which evidence is active for this message.
            const snapshot = data.messages.map(row => JSON.stringify(row))
              .findLast(text => text.includes('世界之眼检索到的已确认记忆'))
            assert.ok(snapshot?.includes(confirmedSecond) && !snapshot.includes(confirmedFirst),
              'continued turn refreshes recall evidence')
            assert.ok(snapshot.includes(secondId) && snapshot.includes('replaces earlier versions'))
          }
          if (n === 4) {
            assert.ok(observed.includes('红陶杯放在储物架第二格。') && !observed.includes(firstText))
            assert.ok(!observed.includes(confirmedFirst) && !observed.includes(confirmedSecond))
          }
          const ids = [...observed.matchAll(/messageId:\s*\\*"([a-f0-9]{32})/g)].map(match => match[1])
          const messageId = ids.at(-1)
          assert.equal(messageId, n === 0 ? firstId : n === 2 ? secondId : thirdId)
          if (n === 4 || n === 5) {
            if (n === 5) assert.ok(observed.includes('committed'))
            tool = 'eye_remember'
            args = { messageId, gist: 'model must not rewrite the owner note', visibility: 'public' }
          } else {
            if (n === 6) assert.ok(observed.includes('committed'))
            tool = 'eye_tide_reply'
            args = { messageId, text: n === 0 ? firstReply : n === 2 ? secondReply : 'New shift received.' }
          }
        } else {
          assert.ok(n === 1 || n === 3 || n === 7)
          tool = 'eye_tide_wait'
          args = {}
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
          id: 'fixture-' + n, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000),
          model: 'tide-test', choices: [{ index: 0, delta, finish_reason }],
        }) + '\n\n')
        send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + n, type: 'function',
          function: { name: tool, arguments: JSON.stringify(args) } }] }, null)
        send({}, 'tool_calls')
        res.end('data: [DONE]\n\n')
      } catch (error) {
        modelError = error
        res.writeHead(500).end()
      }
    }))
    await writeFile(patch, [
      '- id: llm-pi-ai', '  config:', '    providers:', '      tide-fixture:',
      '        api: openai-completions', '        baseURL: http://' + modelAddress + '/v1',
      '        apiKeyEnv: WE_TIDE_FIXTURE_KEY', '        models:', '          - id: tide-test',
      '            name: Tide fixture', '            contextWindow: 64000', '            maxTokens: 4096',
      '- id: agent-default-model', '  config:', '    provider: tide-fixture', '    model: tide-test',
      '- id: credentials', '  disabled: false', '- insert:', '    - id: world-eye',
      '      name: ' + JSON.stringify(join(plugin, 'index.js')), '      config:', '        home: ' + JSON.stringify(root),
    ].join('\n') + '\n', { mode: 0o600 })
    const temporary = createServer()
    await listening(temporary)
    const webPort = temporary.address().port
    await new Promise(done => temporary.close(done))
    hostCommand = (...args) => exec(process.execPath, [join(plugin, 'scripts', 'dsh-web-lan.mjs'), ...args],
      { env, cwd: hostHome, timeout: 30_000 })
    await hostCommand('start', '--host', '127.0.0.1', '--port', String(webPort), '--dsh-home', hostHome,
      '--dsh-path', dsh, '--patch', patch)
    const host = JSON.parse(await readFile(join(state, 'dsh-web.json'), 'utf8'))

    const keyFile = join(dir, 'fixture.key'), certFile = join(dir, 'fixture.crt')
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', certFile])
    const cert = await readFile(certFile), key = await readFile(keyFile)
    journal = createJournal({ repoDir: join(dir, 'memory.git') })
    await journal.init()
    const records = [confirmedFirst, confirmedSecond, '海星灯水族箱定时设置：' + privateMarker].map((gist, i) => ({
      eventId: 'fixture-evidence-' + i, kind: 'note', fields: { gist, visibility: i < 2 ? 'public' : 'private',
        ...(i === 0 ? { detail: privateDetail } : {}) },
    }))
    const fixture = await appendMemoryBatch(journal, { actor: 'fixture-owner', records })
    assert.equal(fixture.records.filter(row => row.state === 'committed').length, 3)
    await journal.release()
    await chmod(journal.repoDir, 0o700)
    const folder = join(state, 'memory-authority'), socket = join(dir, 'memory.sock')
    const save = (file, value) => writeFile(file, JSON.stringify(value), { mode: 0o600 })
    const grants = {}
    await mkdir(folder, { mode: 0o700 })
    async function bindMemory(name, id, rights) {
      const credential = randomBytes(32).toString('base64url')
      const file = join(folder, name)
      await save(file, { socket, id, credential, generation: 'fixture' })
      grants[id] = { credentialHash: sha256(credential), read: true, ...rights }
      return file
    }
    const ownerFile = await bindMemory('binding.json', 'fixture-owner', { explicitRecall: true, write: true })
    const tideFile = await bindMemory('tide-binding.json', 'tide-fixture', { passiveRecall: true, write: true })
    const grantsFile = join(dir, 'grants.json'), authority = join(dir, 'authority.json')
    await save(grantsFile, grants)
    await save(authority, { socket, journalPath: journal.repoDir, grantsFile, generation: 'fixture' })
    memoryDaemon = await serveLocalMemory(authority)
    assert.equal((await readRemoteMemoryView(tideFile)).cursor.seq, 3)
    assert.match(JSON.stringify(await readRemoteExplicitRecall(ownerFile, { query: privateMarker, full: true })), new RegExp(privateMarker))
    await assert.rejects(readRemoteExplicitRecall(tideFile, { query: privateMarker, full: true }), { code: 'MEMORY_RECALL_FORBIDDEN' })
    store = openPairedLan(root)
    const invite = store.issue({ base: 'https://192.168.50.3:47826', pin: 'a'.repeat(64), name: 'Tide fixture' })
    const credential = randomBytes(32).toString('hex')
    const gatewayHost = '127.0.0.1:47826'
    gateway = createPairedLanGateway({ tls: { key, cert }, authority: gatewayHost, store, allowLoopback: true, readHost: () => host })
    const gatewayAddress = await listening(gateway.server)
    const web = (path, body, paired = true) => new Promise((resolve, reject) => {
      const req = request('https://' + gatewayAddress + path, { ca: cert, method: body ? 'POST' : 'GET', headers: {
        host: gatewayHost, ...(paired && { cookie: pairingCookie + '=' + credential }),
        ...(body && { 'content-type': 'application/json' }),
      }, agent: false }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString()
          let json; try { json = JSON.parse(raw) } catch { json = { raw } }
          resolve([res.statusCode, json])
        })
      }).on('error', reject)
      req.setTimeout(5000, () => req.destroy(new Error('paired fixture request timed out')))
      req.end(body ? JSON.stringify(body) : undefined)
    })
    const args = [join(plugin, 'scripts', 'run-tide-attendant.mjs'),
      '--binding-root', root, '--dsh-home', agentHome, '--dsh-bin', dsh, '--patch', patch]
    const post = (id, text, extra) => web(messages, { workspaceId, id: id.repeat(32), text, ...extra })
    const [paired] = await web(pairingRoute, { ...JSON.parse(Buffer.from(invite.code.slice(pairingPrefix.length), 'base64url')),
      credential, label: 'Synthetic handset' }, false)
    assert.equal(paired, 200)
    assert.equal((await web(messages, { workspaceId }, false))[0], 401)
    const [memoryStatus, appMemory] = await web('/api/world-eye/memory/shared')
    const [starStatus, appStars] = await web('/api/world-eye/memory/star-map')
    assert.equal(memoryStatus, 200)
    assert.equal(starStatus, 200)
    assert.equal(appStars.cursor.digest, appMemory.cursor.digest)
    assert.equal(appMemory.cursor.digest, (await readRemoteMemoryView(ownerFile)).cursor.digest)
    assert.doesNotMatch(JSON.stringify([appMemory, appStars]), new RegExp(privateMarker))
    assert.equal((await web('/api/world-eye/memory/shared', undefined, false))[0], 401)
    const readWorkbench = async () => {
      const [status, body] = await web(history)
      assert.equal(status, 200)
      assert.equal(body.workspaceId, workspaceId)
      assert.equal(store.list().length, 1)
      return body
    }
    assert.equal((await readWorkbench()).appText, undefined)
    assert.equal((await post('1', firstText))[0], 404)
    await writeFile(join(state, 'tide-attendant.json'), JSON.stringify({ version: 1, workspaceId, mode: 'native' }), { mode: 0o600 })
    await bind(true)
    assert.equal((await readWorkbench()).appText, undefined)
    assert.equal((await post('1', firstText))[0], 503)

    const old = beginPresenceRun(binding, { kind: 'away', at: Date.now() - 30_000 })
    assert.ok(old)
    daemon = spawn(process.execPath, args, { env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    daemonClosed = once(daemon, 'close')
    for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', data => { daemonOutput += data })
    await until(() => daemonOutput.includes('tide_attendant=waiting_for_verified_shift'), 'suspect shift blocks new intake')
    assert.equal((await post('1', firstText))[0], 503)
    assert.equal(phase, 0)
    await assert.rejects(exec(process.execPath, args, { env, cwd: dir, timeout: 5000 }),
      error => error.code === 1 && error.stderr.includes('tide_attendant_already_running'))
    assert.equal(presenceRunState(binding, old.id).status, 'running')
    assert.ok(finishPresenceRun(binding, old, 'interrupted'))
    await until(() => tideAttendantState(binding), 'workbench accepts owner messages')
    assert.equal((await readWorkbench()).appText, true)

    // A real legacy DSH agent holds its lock and listens on its own socket
    // while the App starts and finishes its first two messages on another.
    const legacyHome = join(dir, 'legacy-home')
    await mkdir(legacyHome)
    legacy = spawn(dsh, ['--profile', 'headless', '--patch', patch, legacyText], {
      cwd: legacyDoor, env: { ...env, DSH_HOME: legacyHome, DSH_WORLD_EYE_WAKE: 'door',
        DSH_WORLD_EYE_SESSION_ID: String(Date.now()), WORLD_EYE_DOOR_HOME: legacyDoor, WORLD_EYE_STATE_DIR: state },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    legacyClosed = once(legacy, 'close')
    for (const stream of [legacy.stdout, legacy.stderr]) stream.on('data', data => { legacyOutput += data })
    const legacyRegistration = join(state, 'live-session.json')
    const legacyLockText = JSON.stringify({ pid: legacy.pid, resume: true })
    await writeFile(legacyLock, legacyLockText, { mode: 0o644 })
    await until(() => { if (modelError) throw modelError; return legacyReceived }, 'legacy DSH has its own active turn')
    const registration = await readFile(legacyRegistration, 'utf8')
    assert.equal(JSON.parse(registration).pid, legacy.pid)
    assert.equal(JSON.parse(registration).tideRunAt, undefined)
    assert.ok(tideAttendantState(binding))

    const [firstStatus, first] = await post('1', firstText)
    assert.equal(firstStatus, 202)
    const current = await until(() => tideAttendantState(binding)?.active, 'first shift active')
    const entries = async () => {
      if (modelError) throw modelError
      const [status, result] = await web(history + '?run=' + current.id)
      assert.equal(status, 200)
      return result.entries
    }
    await until(async () => (await entries()).find(entry => entry.text === firstReply), 'first paired reply')
    assert.equal(firstId, first.entry.id)
    await until(() => phase === 2, 'same model waits for another message')
    const [secondStatus, second] = await post('2', secondText, { targetRun: current.id, replyTo: firstId })
    assert.equal(secondStatus, 202)
    assert.equal(second.entry.id, secondId)
    await until(async () => (await entries()).find(entry => entry.text === secondReply), 'quoted second reply')
    await until(() => phase === 4, 'same model waits again')
    const all = await entries()
    assert.deepEqual(all.filter(entry => entry.kind === 'owner').map(entry => entry.status), ['replied','replied'])
    assert.deepEqual(all.filter(entry => entry.kind === 'persona').map(entry => entry.replyTo).sort(), [firstId, secondId].sort())
    const [, alerts] = await web('/api/world-eye/presence/alerts?workspace=' + workspaceId)
    assert.deepEqual(alerts.alerts.map(entry => [entry.kind, entry.runId]), [['reply', current.id], ['reply', current.id]])
    assert.deepEqual(alerts.alerts.map(entry => entry.id).sort(), all.filter(entry => entry.kind === 'persona').map(entry => entry.id).sort())
    assert.equal((await post('2', secondText, { targetRun: current.id, replyTo: firstId }))[0], 200)
    assert.equal(legacy.exitCode, null)
    assert.equal(await readFile(legacyLock, 'utf8'), legacyLockText)
    assert.equal(await readFile(legacyRegistration, 'utf8'), registration)
    releaseLegacy()
    assert.deepEqual(await legacyClosed, [0, null])
    assert.ok(legacyOutput.includes(legacyReply))
    for (const text of [firstText, secondText, firstReply, secondReply]) assert.ok(!legacyOutput.includes(text))


    assert.equal((await web(stop, { workspaceId, runId: current.id }))[0], 202)
    await until(() => presenceRunState(binding, current.id)?.status === 'stopped', 'first shift stops after child exit')
    assert.equal((await post('3', thirdText, { targetRun: current.id }))[0], 409)
    assert.equal((await post('3', thirdText))[0], 202)
    const next = await until(() => {
      const active = tideAttendantState(binding)?.active
      return active?.id !== current.id && active
    }, 'next shift runs separately')
    await until(() => { if (modelError) throw modelError; return phase === 8 }, 'new shift has separate context and waits')
    const snapshot = await journal.readSnapshot()
    assert.equal((await journal.readHead()).lastSeq, 4, 'two model calls commit just one record')
    const saved = [...snapshot.memoryHistory.records.values()].map(item => item.row).find(row => row.source === 'tide-owner')
    assert.equal(saved?.detail, privateNote)
    assert.equal(saved?.visibility, 'private')
    assert.equal(saved?.ref, thirdId)
    assert.equal((await journal.readEvents()).events.at(-1).actor, 'tide-fixture')
    const [updatedStatus, updated] = await web('/api/world-eye/memory/shared')
    assert.equal(updatedStatus, 200)
    assert.equal(updated.cursor.seq, 4)
    assert.doesNotMatch(JSON.stringify(updated.records), /红陶杯|待清洗/)
    t.diagnostic('A real DSH App shift remembered the exact owner text once after two identical tool calls. A model rewrite and visibility override were ignored.')
    // Roll back intake without changing the paired gateway or the workspace.
    await bind(false)
    assert.equal((await post('4', 'Rollback rejects new messages'))[0], 404)
    assert.deepEqual(await daemonClosed, [0, null])
    assert.equal(tideAttendantState(binding), null)
    assert.equal(presenceRunState(binding, next.id).status, 'stopped')
    assert.equal((await readWorkbench()).appText, undefined)
    assert.deepEqual(await entries(), all)
    assert.equal(tideRunMayContainNativeText(root, current), true)
    t.diagnostic('The native DSH model request saw confirmed public recall before both replies, including after the wait tool. No private evidence or recall on an unrelated new shift.')
    t.diagnostic('The native Tide eye_recall tool retrieved only a public summary even when the model requested full text; the owner Mac still had original access.')
    t.diagnostic('Same pairing across enable and rollback. A real legacy DSH turn and two native App replies ran in parallel on separate contexts, locks and receivers.')
  } finally {
    releaseLegacy()
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill('SIGTERM')
      await daemonClosed
    }
    if (daemonOutput.includes('unavailable')) t.diagnostic(daemonOutput)
    if (legacy && legacy.exitCode === null && legacy.signalCode === null) {
      legacy.kill('SIGTERM')
      await legacyClosed
    }
    for (const server of [gateway?.server, model]) if (server?.listening) {
      await new Promise(done => { server.close(done); server.closeAllConnections() })
    }
    store?.close()
    if (hostCommand) await hostCommand('stop')
    await memoryDaemon?.close()
    await journal?.release()
    await rm(dir, { recursive: true, force: true })
  }
})
