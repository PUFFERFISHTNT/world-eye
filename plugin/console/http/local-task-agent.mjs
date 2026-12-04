import { isLoopbackHost } from './auth.mjs'
import { readBody, sendJson } from './router.mjs'

export function localTaskAgent({ bind, agent }) {
  return async (req, res) => {
    const fail = (status, error) => sendJson(res, status, { ok: false, error })
    const { origin, host, 'sec-fetch-site': site, 'x-world-eye-local-tasks': marker } = req.headers
    const port = req.socket.localPort
    const hosts = ['127.0.0.1', 'localhost', '[::1]'].map(name => name + (port === 80 ? '' : ':' + port))
    if (!isLoopbackHost(bind) || !['127.0.0.1', '::1'].includes(req.socket.remoteAddress) || !hosts.includes(host) ||
        marker !== '1' || Object.keys(req.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-')) ||
        (origin !== undefined && origin !== 'http://' + host) || (site !== undefined && site !== 'same-origin')) {
      return fail(403, '请从这台设备的本机控制台管理任务接收。')
    }
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, status: agent?.status() ?? { state: 'unmanaged' } })
    if (req.method !== 'POST') {
      res.setHeader('allow', 'GET, POST')
      return fail(405, '只支持读取或修改本机任务接收。')
    }
    if (origin !== 'http://' + host || req.headers['content-type'] !== 'application/json') {
      return fail(403, '此操作只接受本机页面发起的修改。')
    }
    let body
    try { body = await readBody(req, 128) } catch { return fail(400, '任务设置无效。') }
    if (typeof body?.enabled !== 'boolean' || Object.keys(body).length !== 1) return fail(400, '任务设置无效。')
    if (!agent) return fail(409, '请从世界之眼启动器打开此设备的控制台。')
    try { return sendJson(res, 200, { ok: true, status: agent.setEnabled(body.enabled) }) }
    catch (error) {
      if (['TASK_AGENT_NOT_CONFIGURED', 'TASK_AGENT_BUSY', 'TASK_AGENT_INVALID'].includes(error.code)) return fail(409, error.message)
      return fail(503, '暂时无法保存本机任务设置。')
    }
  }
}
