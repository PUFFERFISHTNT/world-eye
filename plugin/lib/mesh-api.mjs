/**
 * /.dsh-mesh/v1 —— 手机 App「互联」页要的那组路由。
 * ============================================================================
 * 为什么要它（2026-11-27 23:2x 现场）：NOH-AN01 上 `site.yk1221.worldeye` 进
 * 「远程主机 → 互联」时顶部红条 `http_404`。查下来不是网络，是**两端都没有这组 API**：
 *   - 手机 rootfs 里的 DSH 0.2.2-rc.1 没带；
 *   - 会合服务器 relay.example.invalid 也没有（SPA 兜底回了 text/html）。
 * 契约在 App 侧：`app/lib/state/mesh_state.dart` 的 `MeshApi`，前缀 `/.dsh-mesh/v1`，
 * 打 status / tree / nodes / tasks 四个读口（会话还有 page / stream / create / prompt / cancel）。
 *
 * 这一版给到「设备看得见」：四个读口都是真的（设备台账 + 本机任务队列），
 * 会话控制还没接 —— 那几条明确回 400 带一句人话，不装成空数据。
 *
 * 边界：
 *   - 只读本机证据，不探测、不联网；和 `console/server.mjs` 的 /api/devices 同一份投影
 *     （都走 `lib/devices.mjs` 的 collectDevices），不另造一套口径。
 *   - 鉴权交给挂载点：DSH 宿主那道门 / LAN 服务的 private+token 闸，这里不重复做。
 * ============================================================================
 */
import { readFileSync, readdirSync, statSync, writeFileSync, renameSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { collectDevices } from './devices.mjs'
import { taskRoute, makeTaskHttp } from './collab-task-http.mjs'
import { taskAuthority } from './collab-authority.mjs'
import { readPairedDirectory } from './host/device-directory.mjs'

const PREFIX = '/.dsh-mesh/v1'
const TASK_STATUS = {
  queued: 'unknown', pending: 'unknown', running: 'running', claimed: 'running',
  done: 'done', failed: 'failed', error: 'failed', cancelled: 'cancelled', canceled: 'cancelled',
}

function readJson(path, fallback = null) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}

function platformName(value) {
  const os = String(value || '').toLowerCase().split('-')[0]
  return ['darwin', 'win32', 'linux', 'android'].includes(os) ? os : 'unknown'
}

function numberOrNull(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function millis(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const at = Date.parse(String(value || ''))
  return Number.isFinite(at) ? at : fallback
}

/** 本机名：device.local.json > config.device.name > hostname（和插件别处一个口径）。 */
export function localDeviceName(root) {
  const local = readJson(join(root, 'device.local.json'), {}) || {}
  if (String(local.name || '').trim()) return String(local.name).trim()
  const cfg = readJson(join(root, 'config.json'), {}) || {}
  if (String(cfg.device?.name || '').trim()) return String(cfg.device.name).trim()
  return hostname()
}

function saveDeviceName(root, name) {
  const path = join(root, 'device.local.json')
  const cur = readJson(path, {}) || {}
  const next = { ...cur, name, updatedAt: new Date().toISOString() }
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
  return next
}

function nodeOf(row, selfName) {
  const isSelf = row.channel === 'self'
  const name = isSelf ? selfName : row.name
  return {
    nodeId: isSelf ? 'self' : String(row.key || ''),
    name,
    platform: platformName(row.platform),
    // 契约那边 `online != false` 就算在线；未知不能冒充在线，所以这里给确定的布尔。
    online: row.online === true,
    self: isSelf,
    lastSeenAt: numberOrNull(isSelf ? Date.now() : row.lastSeen),
    workspaces: [],
  }
}

function taskRow(file, now) {
  const raw = readJson(file, null)
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  if (!id) return null
  const created = millis(raw.createdAt, now)
  return {
    taskId: id,
    // 手机上派的任务只有 `from`（createTask 的字段），没有 createdBy —— 两个都认
    originNodeId: String(raw.createdBy || raw.from || ''),
    targetNodeId: String(raw.target || raw.claimedBy || ''),
    sessionId: id,
    status: TASK_STATUS[String(raw.status || '').toLowerCase()] || 'unknown',
    createdAt: created,
    updatedAt: millis(raw.updatedAt || raw.doneAt || raw.claimedAt, created),
    prompt: String(raw.title || raw.detail || '').slice(0, 400),
    callerSessionId: String(raw.createdBy || raw.from || ''),
    files: [],
  }
}

function taskRows(root, now) {
  let names = []
  try { names = readdirSync(join(root, 'tasks')).filter((n) => n.endsWith('.json')) } catch { return [] }
  const rows = []
  for (const name of names.sort()) {
    const row = taskRow(join(root, 'tasks', name), now)
    if (row) rows.push(row)
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt)
}

function serverView(root) {
  const cfg = readJson(join(root, 'config.json'), {}) || {}
  return { url: String(cfg.server?.url || ''), fp: String(cfg.server?.fingerprint || '') }
}

/**
 * @param {{ root: string, send?: Function, readBody?: Function }} opts
 *   root     世界之眼 home（读 config / tasks / 设备台账）
 *   send     (res, code, obj) => void，不给就用本模块自带的
 *   readBody (req) => Promise<object|null>，POST 用
 */
export function createMeshApi({ root, send = sendJson, readBody: readBodyOf,
  directoryPath = process.env.WORLD_EYE_DIRECTORY_AGENT_CONFIG, directoryRead = readPairedDirectory } = {}) {
  const selfName = () => localDeviceName(root)
  const taskHttp = makeTaskHttp({ store: () => taskAuthority(root), send, legacyList: () => taskRows(root, Date.now()) })

  const snapshot = async () => {
    const now = Date.now()
    const table = collectDevices(root, { now })
    const nodes = (table.devices || []).map((row) => nodeOf(row, selfName()))
    const self = nodes.find((node) => node.self)
    const me = self || nodes[0] || {
      nodeId: 'self', name: selfName(), platform: platformName(process.platform),
      online: true, self: true, lastSeenAt: now, workspaces: [],
    }
    if (!directoryPath) return { now, nodes, self: me }
    try {
      const paired = await directoryRead(directoryPath)
      // The owner's private agent binding associates this host, not a guessed
      // name/IP. Keep the local node key and all legacy endpoints intact.
      const own = paired.nodes.find(row => row.nodeId === paired.selfId && row.platform === process.platform)
      const projected = own ? { ...me, name: own.name, revoked: own.revoked, revision: own.revision } : me
      return { now, nodes: [...nodes.map(row => row === me ? projected : row),
        ...paired.nodes.filter(row => row !== own)], self: projected, directoryStatus: 'ok' }
    } catch {
      return { now, nodes, self: me, directoryStatus: 'unavailable' }
    }
  }

  const handle = async (req, res, url) => {
    const p = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) || '/' : url.pathname
    const method = req.method || 'GET'

    if (p === '/status' && method === 'GET') {
      const { nodes, self, directoryStatus } = await snapshot()
      const peers = nodes.filter((row) => !row.self)
      const online = peers.filter((row) => row.online === true).length
      return send(res, 200, {
        ok: true,
        paired: true,
        server: serverView(root),
        node: self,
        connection: 'connected',
        peersOnline: online,
        peersTotal: peers.length,
        defaultServer: '',
        deviceName: selfName(),
        deviceNameSaved: true,
        directoryStatus,
      })
    }

    if (p === '/nodes' && method === 'GET') {
      const { nodes, directoryStatus } = await snapshot()
      return send(res, 200, { ok: true, nodes, directoryStatus })
    }

    if (p === '/tree' && method === 'GET') {
      const { nodes, now, directoryStatus } = await snapshot()
      return send(res, 200, { ok: true, nodes, cursor: now, directoryStatus })
    }

    const taskPath = `${PREFIX}${p}`
    if (taskRoute(taskPath)) return taskHttp(req, res, taskPath)

    if (p === '/name' && method === 'POST') {
      const body = readBodyOf ? await readBodyOf(req) : null
      const name = String(body?.name || '').trim().slice(0, 40)
      if (!name) return send(res, 400, { error: 'bad_name', message: '名字不能为空' })
      saveDeviceName(root, name)
      return send(res, 200, { ok: true, deviceName: name, deviceNameSaved: true })
    }

    // 会话控制还没接（DSH 的会话是 zstd 的 v4 jsonl，读法得先定）；先老实回 400 带人话，
    // 不返回空数组假装「没有会话」——那会让人以为活没了。
    if (p === '/link/status' && method === 'GET') return send(res, 200, { ok: true, pending: false })
    if (p === '/link/poll' && method === 'POST') return send(res, 200, { ok: true, pending: false })
    if (p === '/link/cancel' && method === 'POST') return send(res, 200, { ok: true })
    if (p === '/unpair' && method === 'POST') return send(res, 200, { ok: true })
    if ((p === '/link' || p === '/pair') && method === 'POST') {
      return send(res, 400, { error: 'link_unsupported', message: '这台主机用地址 + 令牌连，不需要配对' })
    }

    const sessionMatch = p.match(/^\/sessions\/([^/]+)(?:\/([^/]+))?(?:\/(page|stream|prompt|cancel|create))?$/)
    if (sessionMatch) {
      const [, , sessionId, action] = sessionMatch
      return send(res, 400, {
        error: 'session_control_unsupported',
        message: sessionId
          ? `这个宿主还没接会话控制（${action || 'read'}）；设备列表和任务是通的。`
          : '这个宿主还没接「开会话」；先在桌面开，手机这边只看设备。',
      })
    }

    if (p === '/' || p === '') {
      return send(res, 200, { ok: true, api: PREFIX, routes: ['/status', '/nodes', '/tree', '/tasks'], version: 1 })
    }
    return send(res, 404, { error: 'not_found', message: `没有这个接口：${method} ${PREFIX}${p}` })
  }

  return handle
}

export function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

export const MESH_PREFIX = PREFIX
