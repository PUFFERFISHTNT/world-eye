/**
 * Control-console routes for the device directory and remote desktop actions.
 * Authentication and route dispatch stay in the server entry point.
 */
export function deviceRoutes({
  root,
  readBody,
  sendJson,
  buildDirectory,
  findDevice,
  probeDevice,
  startRun,
  getTask,
  listTasks,
  renameDevice,
  screenFrame,
  screenInput,
  screenExec,
}) {
  function deviceByKey(key) {
    if (typeof key !== 'string' || !key) return null
    return findDevice(buildDirectory(root, {}), key)
  }

  return [
    { method: 'GET', path: '/api/devices', handler: (req, res) => {
      const redact = new URL(req.url, 'http://127.0.0.1').searchParams.get('redact') === '1'
      return sendJson(res, 200, { ok: true, directory: buildDirectory(root, { redact }) })
    } },
    { method: 'POST', path: '/api/devices/probe', handler: async (req, res) => {
      const body = await readBody(req).catch(() => ({}))
      const device = deviceByKey(body.key)
      if (!device) return sendJson(res, 404, { ok: false, error: '没有这台设备（先刷新设备表）' })
      const probe = await probeDevice(root, device)
      return sendJson(res, 200, { ok: true, key: device.key, probe })
    } },
    { method: 'POST', path: '/api/devices/run', handler: async (req, res) => {
      const body = await readBody(req).catch(() => ({}))
      const device = deviceByKey(body.key)
      if (!device) return sendJson(res, 404, { ok: false, error: '没有这台设备（先刷新设备表）' })
      const started = startRun(root, device, body.prompt, { timeoutSec: body.timeoutSec })
      if (!started.ok) return sendJson(res, started.code === 'busy' ? 429 : 400, started)
      return sendJson(res, 200, started)
    } },
    { method: 'GET', path: '/api/devices/tasks', handler: (req, res) => {
      const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id')
      if (!id) return sendJson(res, 200, { ok: true, tasks: listTasks() })
      const task = getTask(id)
      if (!task) return sendJson(res, 404, { ok: false, error: '这个任务不在了（重启会清空）' })
      return sendJson(res, 200, { ok: true, task })
    } },
    { method: 'POST', path: '/api/devices/alias', handler: async (req, res) => {
      const body = await readBody(req).catch(() => ({}))
      const result = renameDevice(root, body.key, body.alias)
      return sendJson(res, result.ok ? 200 : 400, result)
    } },
    { method: 'GET', path: '/api/devices/screen', handler: async (req, res) => {
      const query = new URL(req.url, 'http://127.0.0.1').searchParams
      const device = deviceByKey(query.get('key'))
      const frame = await screenFrame(device, { width: query.get('w'), format: query.get('fmt') })
      if (!frame.ok) return sendJson(res, frame.code === 'timeout' ? 504 : 503, frame)
      res.writeHead(200, {
        'content-type': frame.mime || 'image/jpeg',
        'cache-control': 'no-store',
        'x-frame-ms': String(frame.ms || 0),
        'x-frame-peer-ms': String(frame.peerMs || 0),
        'x-screen-source': frame.source || '',
        'x-frame-width': String(frame.width || 0),
        'x-frame-height': String(frame.height || 0),
        'x-frame-bytes': String(frame.buffer ? frame.buffer.length : 0),
      })
      return res.end(frame.buffer)
    } },
    { method: 'POST', path: '/api/devices/screen/input', handler: async (req, res) => {
      const body = await readBody(req).catch(() => ({}))
      const device = deviceByKey(body.deviceKey || body.key)
      const out = await screenInput(device, body)
      return sendJson(res, out.ok ? 200 : (out.code === 'locked' ? 423 : 400), out)
    } },
    { method: 'POST', path: '/api/devices/exec', handler: async (req, res) => {
      const body = await readBody(req).catch(() => ({}))
      const device = deviceByKey(body.key)
      if (!device) return sendJson(res, 404, { ok: false, code: 'no_device', error: '没有这台设备（先刷新设备表）' })
      const out = await screenExec(device, { cmd: body.cmd, timeoutSec: body.timeoutSec })
      return sendJson(res, out.ok ? 200 : (out.code === 'timeout' ? 504 : 400), out)
    } },
  ]
}
