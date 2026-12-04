import { openLocalSettings } from '../../lib/collab-settings-local.mjs'
import { settingsPatch, settingsRev, settingsSchema } from '../../lib/collab-settings-schema.mjs'
import { isLoopbackHost } from './auth.mjs'
import { readBody, sendJson } from './router.mjs'

export function localDeviceSettings({ root, bind }) {
  return async (req, res) => {
    const fail = (status, error) => sendJson(res, status, { ok: false, error })
    const { origin, host, 'sec-fetch-site': fetchSite } = req.headers
    const port = req.socket.localPort
    const allowed = ['127.0.0.1', 'localhost', '[::1]'].map(name => name + (port === 80 ? '' : ':' + port))
    if (!isLoopbackHost(bind) || !['127.0.0.1', '::1'].includes(req.socket.remoteAddress) ||
        !allowed.includes(host) || req.headers.forwarded !== undefined || req.headers['x-forwarded-host'] !== undefined ||
        req.headers['x-forwarded-for'] !== undefined || req.headers['x-forwarded-proto'] !== undefined ||
        (fetchSite !== undefined && fetchSite !== 'same-origin') ||
        (origin !== undefined && origin !== 'http://' + host) || req.headers['x-world-eye-local-settings'] !== '1') {
      return fail(403, '请从这台设备的本机控制台打开「此设备」。')
    }
    let command
    if (req.method === 'PATCH') {
      if (origin !== 'http://' + host || req.headers['content-type'] !== 'application/json') {
        return fail(403, '此设置只接受本机页面发起的修改。')
      }
      const rev = req.headers['if-match']?.slice(1, -1)
      if (!settingsRev(rev) || req.headers['if-match'] !== '"' + rev + '"') return fail(428, '请重新读取设备设置。')
      let patch
      try { patch = settingsPatch(await readBody(req, 2048)) } catch { /* invalid or oversized body */ }
      if (!patch) return fail(400, '设置值无效。')
      command = { rev, patch }
    } else if (req.method !== 'GET') {
      res.setHeader('allow', 'GET, PATCH')
      return fail(405, '此设置仅支持读取和修改。')
    }
    let settings
    try {
      settings = openLocalSettings(root)
      const result = command ? settings.apply(command) : { view: settings.read() }
      res.setHeader('etag', '"' + result.view.rev + '"')
      const conflict = result.outcome === 'conflict'
      return sendJson(res, conflict ? 409 : 200, { ok: !conflict, schema: settingsSchema, ...result })
    } catch {
      return fail(503, '暂时无法保存或读取本机设置。请在本机检查数据目录。')
    } finally { settings?.close() }
  }
}
