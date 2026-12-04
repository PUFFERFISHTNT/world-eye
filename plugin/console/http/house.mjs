import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCabinClient } from '../../lib/cabin-native.mjs'
import { addWorldEvent, recentWorldEvents } from '../../lib/world-events.mjs'
import { createCabinViews } from './cabin-views.mjs'
import { parseRequest, readBody, sendJson } from './router.mjs'

const WALL_ORIGIN = 'http://127.0.0.1:53022'
const JSON_HEADER = { 'Content-Type': 'application/json' }
const NO_CACHE = { ...JSON_HEADER, 'Cache-Control': 'no-store' }
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const readJson = (path, fallback) => {
  try { return JSON.parse(readFileSync(path, 'utf8')) ?? fallback } catch { return fallback }
}
const send = (res, code, body, headers = JSON_HEADER) => {
  res.writeHead(code, headers)
  return res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

export function createHouseRoutes({
  root, runtime, logEdit,
  wallFetch = fetch, launch = spawn, cabinRequest = createCabinClient(root).request,
}) {
  const state = join(root, 'state')
  const localProject = join(root, 'projects', 'pixel-house', 'site')
  const wallViewPath = join(state, 'wall-view.json')
  const views = createCabinViews({ root, stopped: () => runtime.stopped(), request: cabinRequest })

  function readWallView() {
    const view = readJson(wallViewPath, {})
    return {
      yaw: Number.isFinite(view.yaw) ? view.yaw : Math.PI * 0.18,
      pitch: Number.isFinite(view.pitch) ? clamp(view.pitch, 0.15, 1.45) : 0.99,
      zoom: Number.isFinite(view.zoom) ? clamp(view.zoom, 3.5, 14) : 5.9,
      follow: view.follow !== false,
      seq: Number.isFinite(view.seq) ? view.seq : 0,
      at: view.at || null,
    }
  }

  async function wallOnline() {
    try {
      const reply = await wallFetch(WALL_ORIGIN + '/view.json', { signal: AbortSignal.timeout(900) })
      return reply.ok
    } catch { return false }
  }

  async function wallView(req, res) {
    const online = await wallOnline()
    const view = readWallView()
    if (req.method !== 'POST') return sendJson(res, 200, { ...view, online, url: WALL_ORIGIN + '/' })
    const b = await readBody(req)
    const next = {
      yaw: Number.isFinite(b.yaw) ? b.yaw : view.yaw,
      pitch: Number.isFinite(b.pitch) ? clamp(b.pitch, 0.15, 1.45) : view.pitch,
      zoom: Number.isFinite(b.zoom) ? clamp(b.zoom, 3.5, 14) : view.zoom,
      follow: typeof b.follow === 'boolean' ? b.follow : view.follow,
      seq: view.seq + 1,
      at: new Date().toISOString(),
      by: 'console',
    }
    mkdirSync(state, { recursive: true })
    writeFileSync(wallViewPath + '.tmp', JSON.stringify(next))
    renameSync(wallViewPath + '.tmp', wallViewPath)
    return sendJson(res, 200, { ...next, online })
  }

  async function start(_req, res) {
    if (runtime.stopped()) return sendJson(res, 409, { ok: false, error: '请用游戏开关打开小屋' })
    if (await wallOnline()) return sendJson(res, 200, { ok: true, already: true })
    const script = join(root, 'scripts', 'room-wall.mjs')
    if (!existsSync(script)) return sendJson(res, 503, { ok: false, error: '未安装小屋壁纸服务' })
    try {
      const child = launch(process.execPath, [script], { detached: true, stdio: 'ignore' })
      await once(child, 'spawn')
      child.unref()
    } catch {
      return sendJson(res, 503, { ok: false, error: '小屋壁纸服务未能启动' })
    }
    logEdit({ kind: 'house-start' })
    return sendJson(res, 200, { ok: true, started: true })
  }

  const toggle = (game) => async (req, res) => {
    if (req.method === 'GET') {
      if (game) return sendJson(res, 200, { ok: true, ...await runtime.status() })
      const result = await runtime.wallpaper()
      return sendJson(res, result.code, result.body)
    }
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '不支持这个请求方法' })
    const body = await readBody(req, 1000).catch(() => null)
    const choice = game ? body?.on : body?.show
    if (typeof choice !== 'boolean') return sendJson(res, 400, { ok: false, error: '没有指定要打开还是关闭' })
    const result = await (game ? runtime.setGame(choice) : runtime.wallpaper(choice))
    return sendJson(res, result.code, result.body)
  }

  async function intent(req, res) {
    if (req.method !== 'POST') return sendJson(res, 200, views.intent())
    let body
    try { body = await readBody(req) }
    catch { return sendJson(res, 400, { ok: false, error: 'body must be JSON' }) }
    if (typeof body?.auto !== 'boolean') return sendJson(res, 400, { ok: false, error: 'auto 要 true 或 false' })
    mkdirSync(state, { recursive: true })
    const file = join(state, 'cabin-auto.json')
    writeFileSync(file + '.tmp', JSON.stringify({ enabled: body.auto, at: Date.now(), by: 'console' }) + '\n')
    renameSync(file + '.tmp', file)
    return sendJson(res, 200, views.intent())
  }

  // The legacy wall service remains the sole writer of its inventory and world stats.
  const forward = (route, { post = false, headers, error = {} } = {}) => async (req, res) => {
    try {
      let options
      if (post) {
        const body = await readBody(req)
        options = { method: 'POST', headers: JSON_HEADER, body: typeof body === 'string' ? body : JSON.stringify(body || {}) }
      }
      const upstream = await wallFetch(WALL_ORIGIN + (typeof route === 'function' ? route(req) : route), options)
      return send(res, 200, await upstream.text(), headers)
    } catch (e) {
      return send(res, 503, { ok: false, ...error, error: String(e.message || e) })
    }
  }

  function broadcast(req, res) {
    return readBody(req).then((body) => {
      const b = body || {}
      const text = String(b.text || '').trim()
      if (!text) return sendJson(res, 400, { ok: false, error: '要说一句什么' })
      let row
      try {
        row = addWorldEvent({
          text, scope: b.scope || 'global', kind: b.kind === 'whisper' ? 'whisper' : 'broadcast',
          by: 'operator', tone: b.tone || '',
        }, { root, strict: true })
      } catch {
        return sendJson(res, 503, { ok: false, error: '世界事件没有写入' })
      }
      return sendJson(res, 200, { ok: true, event: row })
    }, () => sendJson(res, 400, { ok: false, error: 'body must be JSON' }))
  }

  return [
    { path: '/api/house/view', handler: wallView },
    { method: 'POST', path: '/api/house/start', handler: start },
    { path: '/api/house/game', handler: toggle(true) },
    { path: '/api/house/wall', handler: toggle(false) },
    { path: '/api/house/cabin-decisions', handler: async (_req, res) => sendJson(res, 200, await views.decisions()) },
    { path: '/api/house/cabin-intent', handler: intent },
    { path: '/api/world/stats', handler: forward('/world/stats.json') },
    { method: 'POST', path: '/api/world/act', handler: forward('/world/act', { post: true }) },
    { path: '/api/world/places', handler: (_req, res) => {
      const data = readJson(join(localProject, 'world2d.json'), {})
      return send(res, 200, { scenes: data.scenes || {}, avatar: data.avatar || null })
    } },
    { path: '/api/world/activity', handler: forward(
      (req) => '/life.json?n=' + Math.min(200, Number(parseRequest(req).query.get('n')) || 40),
      { headers: NO_CACHE, error: { events: [] } },
    ) },
    { path: '/api/world/catalog', handler: (_req, res) =>
      send(res, 200, readJson(join(localProject, 'catalog.json'), { products: [], wallet: {} })) },
    ...['buy', 'eat'].map((action) => ({
      method: 'POST', path: '/api/world/' + action, handler: forward('/world/' + action, { post: true }),
    })),
    { path: '/api/world/diary', handler: (_req, res) => {
      try { return send(res, 200, { ok: true, md: readFileSync(join(state, 'world.md'), 'utf8') }) }
      catch (e) { return send(res, 200, { ok: false, md: '', error: String(e.message || e) }) }
    } },
    { path: '/api/world/here', handler: forward('/world/here', { headers: NO_CACHE, error: { none: true } }) },
    { method: 'GET', path: '/api/world/events', handler: (_req, res) =>
      sendJson(res, 200, { ok: true, events: recentWorldEvents({ limit: 30, withinHours: 72 }, { root }) }) },
    { method: 'POST', path: '/api/world/broadcast', handler: broadcast },
  ]
}
