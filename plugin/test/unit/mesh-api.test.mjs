/**
 * test/unit/mesh-api.test.mjs —— 手机「互联」页那组 `/.dsh-mesh/v1` 的合同（2026-11-27 23:5x）
 *
 * 钉住四件事：
 *   ① 四个读口都在，形状对得上 App 的 MeshApi（status/tree/nodes/tasks）；
 *   ② 本机永远算「self 且在」，别的设备 online 只有 true 才算（未知不冒充在线）；
 *   ③ 任务队列是真读 `tasks/*.json`，状态翻成 App 认的那几个词；
 *   ④ 前缀下面**不许有 html 兜底**——会话控制没有就回 400 带人话，别让人以为是断网。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createMeshApi, localDeviceName } from '../../lib/mesh-api.mjs'

function makeRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-mesh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'device.local.json'), JSON.stringify({ name: 'mac' }))
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ device: { name: 'mac' }, server: { url: 'https://remote.example' } }))
  mkdirSync(join(dir, 'tasks'), { recursive: true })
  mkdirSync(join(dir, 'devices'), { recursive: true })
  writeFileSync(join(dir, 'tasks', 't-1.json'), JSON.stringify({
    id: 't-1', title: '回声测试', target: 'example-windows', target2: '', status: 'done',
    createdAt: '2026-11-27T10:00:00.000Z', updatedAt: '2026-11-27T10:00:05.000Z',
    createdBy: 'mac', result: 'ok',
  }))
  writeFileSync(join(dir, 'tasks', 't-2.json'), JSON.stringify({
    id: 't-2', title: '排队中', target: 'mac', status: 'queued', createdAt: '2026-11-27T11:00:00.000Z',
  }))
  // 一台心跳设备（10 分钟前报过活）——collectDevices 认 devices/*.json 这个台账
  writeFileSync(join(dir, 'devices', 'example-windows.json'), JSON.stringify({
    name: 'example-windows', platform: 'win32', lastSeen: Date.now() - 10 * 60_000,
  }))
  return dir
}

function call(handle, path, { method = 'GET', body = null } = {}) {
  return new Promise((resolve) => {
    const req = { method, url: path, headers: {}, socket: { remoteAddress: '127.0.0.1' } }
    const res = {
      statusCode: 0, headers: {}, body: '',
      writeHead(code, headers) { this.statusCode = code; this.headers = headers || {} },
      end(text = '') { this.body = String(text); resolve(this) },
      write() {},
      on() {}, once() {}, emit() {},
    }
    handle(req, res, new URL(path, 'http://127.0.0.1'), body)
  })
}

const json = (res) => JSON.parse(res.body)

test('status 是本机当值、连接已建立，server 从 config 读', async (t) => {
  const root = makeRoot(t)
  const res = await call(createMeshApi({ root }), '/.dsh-mesh/v1/status')
  assert.equal(res.statusCode, 200)
  assert.match(String(res.headers['content-type']), /application\/json/)
  const body = json(res)
  assert.equal(body.paired, true)
  assert.equal(body.connection, 'connected')
  assert.equal(body.deviceName, 'mac')
  assert.equal(body.node.self, true)
  assert.equal(body.node.online, true)
  const expectedPlatform = ['darwin', 'linux', 'win32', 'android'].includes(process.platform)
    ? process.platform : 'unknown'
  assert.equal(body.node.platform, expectedPlatform)
  assert.equal(body.server.url, 'https://remote.example')
  assert.equal(typeof body.peersTotal, 'number')
})

test('tree / nodes 里的本机带 self 标记，未知在线不冒充在线', async (t) => {
  const root = makeRoot(t)
  const api = createMeshApi({ root })
  const tree = json(await call(api, '/.dsh-mesh/v1/tree'))
  assert.equal(tree.ok, true)
  assert.ok(Array.isArray(tree.nodes) && tree.nodes.length >= 1)
  assert.equal(typeof tree.cursor, 'number')
  const self = tree.nodes.filter((node) => node.self)
  assert.equal(self.length, 1)
  assert.equal(self[0].nodeId, 'self')
  for (const node of tree.nodes) {
    assert.equal(typeof node.name, 'string')
    assert.equal(typeof node.online, 'boolean')
    assert.ok(Array.isArray(node.workspaces))
    assert.notEqual(node.workspaces, undefined)
  }
  const nodes = json(await call(api, '/.dsh-mesh/v1/nodes'))
  assert.equal(nodes.nodes.length, tree.nodes.length)
})

test('tasks 真读队列，状态翻成 App 认的词', async (t) => {
  const root = makeRoot(t)
  const res = await call(createMeshApi({ root }), '/.dsh-mesh/v1/tasks')
  const body = json(res)
  assert.equal(res.statusCode, 200)
  assert.equal(body.tasks.length, 2)
  const byId = new Map(body.tasks.map((row) => [row.taskId, row]))
  assert.equal(byId.get('t-1').status, 'done')
  assert.equal(byId.get('t-2').status, 'unknown') // queued 还没开跑，不吹成 running
  assert.equal(byId.get('t-1').targetNodeId, 'example-windows')
  assert.equal(byId.get('t-1').prompt, '回声测试')
  assert.ok(byId.get('t-1').updatedAt > byId.get('t-1').createdAt)
})

test('会话控制没接：回 400 + 人话，不给空数组、不给 html', async (t) => {
  const root = makeRoot(t)
  const api = createMeshApi({ root })
  const page = await call(api, '/.dsh-mesh/v1/sessions/self/abc/page')
  assert.equal(page.statusCode, 400)
  assert.match(String(page.headers['content-type']), /json/)
  assert.equal(json(page).error, 'session_control_unsupported')
  assert.ok(json(page).message.length > 4)
  const unknown = await call(api, '/.dsh-mesh/v1/nope')
  assert.equal(unknown.statusCode, 404)
  assert.equal(json(unknown).error, 'not_found')
  const root2 = await call(api, '/.dsh-mesh/v1/')
  assert.equal(root2.statusCode, 200)
  assert.deepEqual(json(root2).routes.includes('/status'), true)
})

test('改名写 device.local.json，名字回读得到', async (t) => {
  const root = makeRoot(t)
  const api = createMeshApi({
    root,
    readBody: async () => ({ name: '书桌那台' }),
  })
  const res = await call(api, '/.dsh-mesh/v1/name', { method: 'POST' })
  assert.equal(res.statusCode, 200)
  assert.equal(json(res).deviceName, '书桌那台')
  assert.equal(localDeviceName(root), '书桌那台')
})
test('无配对绑定的同名心跳、局域网节点不会在 App 里合并', async (t) => {
  const root = makeRoot(t)
  // 两个来源使用相同名称与平台，仍不能证明它们是同一台。
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'lan-peers.json'), JSON.stringify({
    'peer-1': { id: 'example-windows', name: 'example-windows', platform: 'win32', host: '192.168.50.120', port: 47824, at: Date.now() - 1000 },
  }))
  const api = createMeshApi({ root })
  const tree = json(await call(api, '/.dsh-mesh/v1/tree'))
  const windows = tree.nodes.filter(node => !node.self && node.name === 'example-windows')
  assert.equal(windows.length, 2)
  assert.notEqual(windows[0].nodeId, windows[1].nodeId)
  assert.equal(tree.nodes.filter((node) => node.self).length, 1)
})

test('App receives the paired alias and tombstone; a failed authority still serves local nodes', async (t) => {
  const root = makeRoot(t)
  const local = localDeviceName(root)
  let available = true
  const api = createMeshApi({ root, directoryPath: '/unused-test-path', directoryRead: async () => {
    if (!available) throw Error('offline')
    return { selfId: 'paired:this-host', nodes: [
      { nodeId: 'paired:this-host', name: 'Host alias', platform: process.platform, revision: 1, online: true, revoked: false },
      { nodeId: 'paired:other', name: 'Peer alias', platform: 'win32', revision: 3, online: false, revoked: true },
    ] }
  } })
  const tree = () => call(api, '/.dsh-mesh/v1/tree').then(json)
  const paired = await tree()
  assert.equal(paired.nodes.find(row => row.self)?.name, 'Host alias')
  assert.equal(paired.nodes.find(row => row.nodeId === 'paired:other')?.revoked, true)
  available = false
  const offline = await tree()
  assert.equal(offline.directoryStatus, 'unavailable')
  assert.equal(offline.nodes.find(row => row.self)?.name, local)
  assert.ok(!offline.nodes.some(row => row.nodeId.startsWith('paired:')))
})

test('旧 App 的派活请求不会写入执行旧队列', async (t) => {
  const root = makeRoot(t)
  const api = createMeshApi({ root })
  const res = await call(api, '/.dsh-mesh/v1/tasks', { method: 'POST' })
  assert.equal(res.statusCode, 503)
  assert.equal(json(res).error, 'DISPATCH_DISABLED')
  const all = json(await call(api, '/.dsh-mesh/v1/tasks'))
  assert.equal(all.tasks.length, 2)
})
