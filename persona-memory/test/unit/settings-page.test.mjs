import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'
import { createSettingsHandler, mountSettingsRoutes, SETTINGS_PREFIX, CONSOLE_PORT } from '../../lib/settings-api.mjs'

const pluginDir = fileURLToPath(new URL('../../', import.meta.url))

const fresh = async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-memory-settings-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

function makeReq(method, path, body) {
  const chunks = body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]
  const req = Readable.from(chunks)
  req.method = method
  req.url = path
  return req
}

function makeRes() {
  const out = { status: 0, headers: {}, body: '' }
  const res = {
    setHeader(k, v) { out.headers[k] = v },
    writeHead(code, headers = {}) { out.status = code; Object.assign(out.headers, headers) },
    end(chunk = '') { out.body += chunk },
  }
  return { res, out, json: () => JSON.parse(out.body || '{}') }
}

async function call(handler, method, path, body) {
  const { res, out, json } = makeRes()
  await handler.handle(makeReq(method, path, body), res, new URL(path, 'http://127.0.0.1'))
  return { status: out.status, json: json(), out }
}

test('设置接口：state / config 白名单 / 人格启动停用', async (t) => {
  const home = await fresh(t)
  const handler = createSettingsHandler({ home, pluginDir, port: 18793, reachable: async () => false })

  const s0 = await call(handler, 'GET', `${SETTINGS_PREFIX}/state`)
  assert.equal(s0.status, 200)
  assert.equal(s0.json.ok, true)
  assert.equal(s0.json.persona.enabled, false)
  assert.equal(s0.json.memory.hot, 0)
  assert.equal(s0.json.console.running, false)
  assert.equal(s0.json.console.port, 18793)
  assert.equal(s0.json.defaultOn, true, '默认所有会话都开人格（保持启动人格系统后的原行为）')
  assert.equal(s0.json.label, '汐', '按钮名字跟人格设置里的名字走')

  // 只收 persona.name/account/born 三个字符串字段，别的字段不落盘
  const c1 = await call(handler, 'POST', `${SETTINGS_PREFIX}/config`, {
    persona: { name: ' 测试鱼 ', account: 'test', born: '2000-01-01', evil: 'x' },
    other: { keep: false },
  })
  assert.equal(c1.status, 200)
  assert.equal(c1.json.config.persona.name, '测试鱼')
  assert.equal(c1.json.config.persona.account, 'test')
  assert.equal(c1.json.config.persona.born, '2000-01-01')
  assert.equal('evil' in c1.json.config.persona, false)
  assert.equal('other' in c1.json.config, false)
  const onDisk = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))
  assert.equal(onDisk.persona.name, '测试鱼')

  const s1 = await call(handler, 'GET', `${SETTINGS_PREFIX}/config`)
  assert.equal(s1.json.config.persona.born, '2000-01-01')

  // 改名字 → 会话按钮文字跟着变
  const c2 = await call(handler, 'POST', `${SETTINGS_PREFIX}/config`, { persona: { name: '小鱼' } })
  assert.equal(c2.json.label, '小鱼')
  // 默认开关：app.personaDefault（只收布尔）
  const c3 = await call(handler, 'POST', `${SETTINGS_PREFIX}/config`, { app: { personaDefault: false } })
  assert.equal(c3.json.config.app.personaDefault, false)
  assert.equal(c3.json.defaultOn, false)

  // 启动人格系统：建 self/ 模板 + 连续性链 + enabled=true
  const p1 = await call(handler, 'POST', `${SETTINGS_PREFIX}/persona`, { action: 'start' })
  assert.equal(p1.status, 200)
  assert.equal(p1.json.ok, true)
  assert.equal(p1.json.enabled, true)
  const s2 = await call(handler, 'GET', `${SETTINGS_PREFIX}/state`)
  assert.equal(s2.json.persona.enabled, true)
  assert.ok(s2.json.persona.startedAt)

  // 停用
  const p2 = await call(handler, 'POST', `${SETTINGS_PREFIX}/persona`, { action: 'stop' })
  assert.equal(p2.json.enabled, false)
  const s3 = await call(handler, 'GET', `${SETTINGS_PREFIX}/state`)
  assert.equal(s3.json.persona.enabled, false)

  // 未知路径 404
  const nf = await call(handler, 'GET', `${SETTINGS_PREFIX}/nope`)
  assert.equal(nf.status, 404)
  assert.equal(nf.json.ok, false)
})

test('会话人格按钮接口：单会话 .on/.off；默认开时点关只关自己；全局开没开看 ready', async (t) => {
  const home = await fresh(t)
  const handler = createSettingsHandler({ home, pluginDir, port: 18797, reachable: async () => false })
  const q = (sid) => `${SETTINGS_PREFIX}/persona?sessionId=${encodeURIComponent(sid)}`

  const intro = await call(handler, 'GET', `${SETTINGS_PREFIX}/persona`)
  assert.equal(intro.status, 200)
  assert.equal(intro.json.ok, true)
  assert.equal(intro.json.label, '汐')
  assert.equal(intro.json.defaultOn, true)
  assert.equal(intro.json.ready, false, '人格系统还没启动')

  // 没启动时请求也能记标记，但 ready=false（按钮灰着）
  const g0 = await call(handler, 'GET', q('sess-a'))
  assert.equal(g0.json.on, true, '默认开：没写 .off 的会话算开')
  assert.equal(g0.json.ready, false)

  // 启动人格系统后 ready=true
  await call(handler, 'POST', `${SETTINGS_PREFIX}/persona`, { action: 'start' })
  const g1 = await call(handler, 'GET', q('sess-a'))
  assert.equal(g1.json.ready, true)
  assert.equal(g1.json.on, true)

  // 点一下关掉 → 写 .off 只关 sess-a；sess-b 照旧开
  const p1 = await call(handler, 'POST', `${SETTINGS_PREFIX}/persona`, { sessionId: 'sess-a', on: false })
  assert.equal(p1.json.ok, true)
  assert.equal(p1.json.on, false)
  assert.equal((await call(handler, 'GET', q('sess-a'))).json.on, false)
  assert.equal((await call(handler, 'GET', q('sess-b'))).json.on, true)

  // 再点开
  const p2 = await call(handler, 'POST', `${SETTINGS_PREFIX}/persona`, { sessionId: 'sess-a', on: true })
  assert.equal(p2.json.on, true)

  // 关掉默认全开：只有点过的会话才开
  await call(handler, 'POST', `${SETTINGS_PREFIX}/config`, { app: { personaDefault: false } })
  assert.equal((await call(handler, 'GET', q('sess-b'))).json.on, false)
  assert.equal((await call(handler, 'GET', q('sess-a'))).json.on, true, 'sess-a 有 .on 文件')
  assert.equal((await call(handler, 'POST', `${SETTINGS_PREFIX}/persona`, { sessionId: 'sess-b', on: true })).json.on, true)

  // 非法 sessionId → 400
  const bad = await call(handler, 'GET', q('../etc/passwd'))
  assert.equal(bad.json.ok, false)
  const bad2 = await call(handler, 'POST', `${SETTINGS_PREFIX}/persona`, { sessionId: 'a/b', on: true })
  assert.equal(bad2.status, 400)
  assert.equal(bad2.json.ok, false)
})

test('设置接口：打开控制台——已在跑就只给地址；没跑就拉起来并等端口', async (t) => {
  const home = await fresh(t)
  // 已在跑
  const running = createSettingsHandler({ home, pluginDir, port: 18794, reachable: async () => true })
  const r1 = await call(running, 'POST', `${SETTINGS_PREFIX}/console/start`, {})
  assert.equal(r1.json.ok, true)
  assert.equal(r1.json.running, true)
  assert.equal(r1.json.started, false)
  assert.equal(r1.json.url, 'http://127.0.0.1:18794')

  // 没跑：spawn 一次，第二次探活为 true
  let spawned = null
  let probes = 0
  const spawnFn = (cmd, args, opts) => { spawned = { cmd, args, opts }; return { unref() {} } }
  const starting = createSettingsHandler({
    home, pluginDir, port: 18795, spawnFn, pollMs: 5, tries: 3,
    reachable: async () => { probes += 1; return probes > 1 },
  })
  const r2 = await call(starting, 'POST', `${SETTINGS_PREFIX}/console/start`, {})
  assert.equal(r2.json.ok, true)
  assert.equal(r2.json.running, true)
  assert.equal(r2.json.started, true)
  assert.ok(spawned)
  assert.equal(spawned.cmd, process.execPath)
  assert.equal(spawned.args[0], join(pluginDir, 'console', 'server.mjs'))
  // 2026-12-19 主人：「关闭一起关闭，不要出现命令行弹窗」—— 不 detached、隐藏控制台窗口、带宿主 pid
  assert.equal(spawned.opts.detached, false)
  assert.equal(spawned.opts.windowsHide, true)
  assert.equal(spawned.opts.env.PERSONA_MEMORY_HOME, home)
  assert.equal(spawned.opts.env.PERSONA_MEMORY_PORT, '18795')
  assert.equal(spawned.opts.env.PERSONA_MEMORY_PARENT_PID, String(process.pid))

  // 没跑且端口一直不回：报错但不是子进程失败
  const never = createSettingsHandler({
    home, pluginDir, port: 18796, spawnFn: () => ({ unref() {} }), pollMs: 5, tries: 2,
    reachable: async () => false,
  })
  const r3 = await call(never, 'POST', `${SETTINGS_PREFIX}/console/start`, {})
  assert.equal(r3.json.ok, false)
  assert.equal(r3.json.started, true)
  assert.match(r3.json.error, /没应端口/)
})

test('设置路由挂载：kind=prefix / path / auth=required；无 webServer 安静跳过；老宿主 requestRejection 拦', async (t) => {
  const home = await fresh(t)
  let desc = null
  let effectName = null
  const cx = {
    webServer: {
      register: (d) => { desc = d; return () => {} },
    },
    effect: (fn, name) => { effectName = name; fn() },
  }
  assert.equal(mountSettingsRoutes(cx, { home, pluginDir }), true)
  assert.equal(effectName, 'persona-memory: /api/persona-memory 路由')
  assert.equal(desc.kind, 'prefix')
  assert.equal(desc.path, SETTINGS_PREFIX)
  assert.equal(desc.auth, 'required')
  assert.equal(typeof desc.handler, 'function')

  const { res, out, json } = makeRes()
  await desc.handler(makeReq('GET', `${SETTINGS_PREFIX}/state`), res)
  assert.equal(out.status, 200)
  assert.equal(json().ok, true)
  assert.equal(json().console.port, CONSOLE_PORT)

  // 没有 webServer：不抛、返回 false、说一句
  const said = []
  assert.equal(mountSettingsRoutes({}, { home, pluginDir, say: (m) => said.push(m) }), false)
  assert.match(said.join('\n'), /没有 webServer/)

  // 老宿主带 requestRejection：401 时拦下
  let blocked = false
  const oldCx = {
    webServer: { register: (d) => { desc = d } },
    connection: { requestRejection: () => 401 },
  }
  mountSettingsRoutes(oldCx, { home, pluginDir })
  const r2 = makeRes()
  await desc.handler(makeReq('GET', `${SETTINGS_PREFIX}/state`), r2.res)
  assert.equal(r2.out.status, 401)
  blocked = true
  assert.equal(blocked, true)
})

test('设置页前端与包元数据：dsh.client / client.js 注册 settings.section「人格记忆」', async (t) => {
  const pkg = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./client'], './client.js')
  assert.ok(pkg.files.includes('client.js'))
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')

  const src = await readFile(join(pluginDir, 'client.js'), 'utf8')
  let loaded = null
  const appended = []
  const head = { appendChild: (el) => { appended.push(el) } }
  vm.runInNewContext(src, {
    window: { __ModuleLoader__: { load: (def) => { loaded = def } }, open: () => {} },
    document: { head, createElement: () => ({ setAttribute() {}, remove() {}, style: {}, textContent: '' }) },
  })
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-world-eye-persona-memory')
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
  }
  const plugin = loaded.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  assert.ok(plugin.inject.includes('slots'))
  const registered = []
  const slots = {
    inject: (name, cb) => cb(name),
    register: (meta, comp) => { registered.push({ meta, comp }); return comp },
  }
  const ctx = {
    get: (k) => (k === 'slots' ? slots : undefined),
    effect: (fn) => { const off = fn(); return off },
  }
  plugin.apply(ctx)
  const section = registered.find((x) => x.meta.name === 'settings.section')
  assert.ok(section)
  assert.equal(section.meta.id, 'persona-memory')
  assert.equal(section.meta.label, '人格记忆')
  assert.ok(appended.length >= 1)
  const el = section.comp()
  assert.equal(typeof el.type, 'function')
  assert.equal(el.type.name, 'Panel')

  // 会话输入框旁边 / 模型选择旁边那颗会话人格按钮（conversation.input.right）
  const chip = registered.find((x) => x.meta.name === 'conversation.input.right')
  assert.ok(chip, '要注册会话人格按钮')
  assert.equal(chip.meta.id, 'persona-memory-persona')
  assert.equal(typeof chip.meta.inject, 'function')
  assert.equal(chip.meta.inject('sess-1').sessionId, 'sess-1')
  const chipEl = chip.comp({ sessionId: 'sess-1' })
  assert.equal(typeof chipEl.type, 'function')
  assert.equal(chipEl.type.name, 'PersonaChip')
})
