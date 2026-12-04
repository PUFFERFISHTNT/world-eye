/**
 * /.dsh-mesh/v1 —— 手机 App 的「互联」页在**会合服务器**这一侧要的那组只读路由。
 *
 * 为什么服务器也要有一份（2026-11-28 00:0x）：App 的 MeshApi 用
 * `/.dsh-mesh/v1/{status,tree,nodes,tasks}` 打「当前这台宿主」。同一台手机连的既可能
 * 是家里那台 Mac 的 DSH 宿主（插件负责这组路由），也可能是这台 VPS 上的会合服务器；
 * 少一边，换网段时页面就又是红的 http_404。
 *
 * 口径：
 *   - 设备和 `GET /api/devices` 是同一份台账（collectDevices），这里只换形状；
 *   - 这台服务器自己算一个 self 节点（它就是那台「在等大家来登记」的机器）；
 *   - 它不跑设备任务，也没有会话可控制 —— 任务回空表（本来就没有队列），
 *     会话控制回 400 带一句人话，不装成空数据。
 */

const PREFIX = '/.dsh-mesh/v1'

// These rows represent credential identities. Legacy device evidence remains
// separate until the owner explicitly binds it; never join by label or IP.
export const registeredDirectory = store => store?.observedDevices().map(row => ({
  key: 'paired:' + row.id, name: row.alias ?? row.label, platform: row.platform || 'unknown',
  online: row.online && !row.revoked, revoked: row.revoked, lastSeen: row.lastSeenAt,
  revision: row.revision,
})) ?? []

const nodeOf = (device, now) => ({
  nodeId: String(device.key || device.name || ''),
  name: String(device.name || 'device'),
  platform: String(device.platform || 'unknown'),
  online: device.online === true,
  ...(typeof device.revoked === 'boolean' ? { revoked: device.revoked, revision: device.revision } : {}),
  self: false,
  lastSeenAt: Number(device.lastSeen) || null,
  workspaces: [],
})

/**
 * @param {{ self?: {name?: string}, devices: object[], now?: number }} input
 * @returns {(req, res) => boolean} 处理了返回 true，交回去返回 false
 */
export function handleMesh({ self = {}, devices = [], now = Date.now() } = {}) {
  const selfNode = {
    nodeId: 'self',
    name: String(self.name || 'world-eye-server'),
    platform: 'linux',
    online: true,
    self: true,
    lastSeenAt: now,
    workspaces: [],
  }
  const nodes = [selfNode, ...devices.map((device) => nodeOf(device, now))]
  const peers = nodes.slice(1)

  const routes = {
    '/status': () => ({
      ok: true,
      paired: true,
      server: { url: String(self.url || ''), fp: '' },
      node: selfNode,
      connection: 'connected',
      peersOnline: peers.filter((node) => node.online).length,
      peersTotal: peers.length,
      defaultServer: '',
      deviceName: selfNode.name,
      deviceNameSaved: true,
    }),
    '/nodes': () => ({ ok: true, nodes }),
    '/tree': () => ({ ok: true, nodes, cursor: now }),
    '/tasks': () => ({ ok: true, tasks: [] }),
  }

  return (req, res, send) => {
    if (!req.url) return false
    let path
    try { path = new URL(req.url, 'http://server').pathname } catch { return false }
    if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return false
    const rest = path.slice(PREFIX.length) || '/'
    const route = routes[rest]
    if (route) {
      send(res, 200, route())
      return true
    }
    if (rest === '/link/status') return send(res, 200, { ok: true, pending: false }), true
    if (rest.startsWith('/sessions')) {
      send(res, 400, {
        error: 'session_control_unsupported',
        message: '会合服务器只做登记与转发，不开会话；把主机切到具体那台再试。',
      })
      return true
    }
    send(res, 404, { error: 'not_found', message: `没有这个接口：${PREFIX}${rest}` })
    return true
  }
}

export const MESH_PREFIX = PREFIX
