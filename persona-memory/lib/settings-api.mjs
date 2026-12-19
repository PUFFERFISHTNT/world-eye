// lib/settings-api.mjs —— DSH 设置 →「人格记忆」的宿主侧接口（/api/persona-memory/*）
//
// 浏览器半端是 client.js（slots.inject('settings.section', id='persona-memory', label='人格记忆')）。
// 路由：
//   GET  /api/persona-memory/state          概览：记忆条数 / 人格状态 / 默认配置 / 控制台是否在跑
//   POST /api/persona-memory/persona        { action: 'start' | 'stop' } 启动 / 停用人格系统（同控制台按钮）
//   GET  /api/persona-memory/persona?sessionId=…  会话人格按钮状态（不带 sessionId 只问按钮名/默认开没开）
//   POST /api/persona-memory/persona        { sessionId, on } 这个会话挂/摘人格（输入框旁边那颗汐按钮）
//   GET  /api/persona-memory/config         默认配置（config.json 的 persona 段）
//   POST /api/persona-memory/config         { persona: { name, account, born }, app: { personaDefault } }
//   POST /api/persona-memory/console/start  确保独立控制台（127.0.0.1:8793）在跑，返回地址
//
// 挂载照抄 dsh-world-eye：ctx.inject(['webServer', 'connection'], …) + ws.register({ kind:'prefix', auth:'required' })；
// headless / 子会话没有 webServer 就安静跳过，工具和注入照常。
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { join } from 'node:path'
import { createStore } from './store.mjs'
import { personaStatus, startPersona, stopPersona, personaCard, personaState } from './persona.mjs'
import { readConfig, writeConfig } from './config.mjs'
import { writeProjection } from './project.mjs'
import {
  PERSONA_SESSIONS_DIR, personaDefaultOn, personaIsOn, personaLabelFrom, setPersonaOn, validSessionId,
} from './session-persona.mjs'

export const SETTINGS_PREFIX = '/api/persona-memory'
export const CONSOLE_PORT = 8793
export const CONSOLE_HOST = '127.0.0.1'

const CONFIG_FIELDS = ['name', 'account', 'born']

function consoleReachable(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; try { sock.destroy() } catch { /* ignore */ } resolve(v) } }
    const sock = connect({ host: CONSOLE_HOST, port })
    sock.setTimeout(timeoutMs, () => finish(false))
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

export function createSettingsHandler({
  home,
  pluginDir,
  port = Number(process.env.PERSONA_MEMORY_PORT || CONSOLE_PORT),
  spawnFn = spawn,
  reachable = (p) => consoleReachable(p),
  pollMs = 120,
  tries = 12,
  parentPid = process.pid,
} = {}) {
  const store = createStore({ home, pluginDir })
  const urlOfConsole = () => `http://${CONSOLE_HOST}:${port}`
  const sessionsDir = join(home, ...PERSONA_SESSIONS_DIR)
  /* 控制台随 DSH 一起开关（2026-12-19 主人：「能正常启动使用在 DSH 打开的时候，关闭一起关闭，
     不要出现命令行弹窗」）：宿主的设置接口挂上时拉起一次；属主子进程记在 ownedChild 里，
     插件 dispose 时 stopConsole 收掉。不 detached（Windows 不弹控制台窗、跟着宿主进程组），
     windowsHide:true 再兜一层；子进程自己也会看 PERSONA_MEMORY_PARENT_PID，宿主硬退出也能跟着走。 */
  let ownedChild = null
  let starting = null
  const labelOf = () => personaLabelFrom({
    cfg: readConfig(home),
    loadPrompt: (n) => (n === 'persona-core.md' ? personaCard({ home, pluginDir }) : ''),
  })
  const personaChipInfo = (sessionId) => {
    const cfg = readConfig(home)
    const defaultOn = personaDefaultOn(cfg)
    const ready = !!personaState(home).enabled
    const base = { ok: true, ready, label: labelOf(), defaultOn }
    if (sessionId === undefined || sessionId === null || sessionId === '') return base
    if (!validSessionId(String(sessionId))) return { ok: false, error: 'session_id_required' }
    return { ...base, on: personaIsOn({ dir: sessionsDir, id: String(sessionId), defaultOn }) }
  }
  const refresh = () => { try { writeProjection(store, { home, pluginDir }) } catch { /* 投影刷不动不影响主操作 */ } }
  const send = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(obj))
  }
  const readBody = (req) => new Promise((resolve) => {
    let raw = ''
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    req.on('data', (c) => { raw += c; if (raw.length > 2e6) { raw = ''; finish({}); req.destroy() } })
    req.on('end', () => { try { finish(JSON.parse(raw || '{}')) } catch { finish({}) } })
    req.on('error', () => finish({}))
  })

  const state = async () => {
    const memory = (() => { try { return store.stats() } catch { return null } })()
    const persona = (() => { try { return personaStatus({ home, pluginDir }) } catch (e) { return { ok: false, enabled: false, error: String(e?.message || e) } } })()
    return {
      ok: true,
      home,
      memory,
      persona,
      config: readConfig(home),
      label: labelOf(),
      defaultOn: personaDefaultOn(readConfig(home)),
      console: { port, url: urlOfConsole(), running: await reachable(port) },
    }
  }

  const spawnConsole = () => {
    const child = spawnFn(process.execPath, [join(pluginDir, 'console', 'server.mjs')], {
      detached: false,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        PERSONA_MEMORY_HOME: home,
        PERSONA_MEMORY_PORT: String(port),
        PERSONA_MEMORY_PARENT_PID: String(parentPid),
      },
    })
    ownedChild = child
    child?.unref?.()
    return child
  }

  const startConsole = async () => {
    const url = urlOfConsole()
    if (await reachable(port)) return { ok: true, running: true, started: false, url }
    if (starting) return starting
    starting = (async () => {
      try {
        spawnConsole()
      } catch (e) {
        return { ok: false, running: false, started: false, url, error: `控制台没起来：${e?.message || e}` }
      }
      for (let i = 0; i < tries; i += 1) {
        await new Promise((r) => setTimeout(r, pollMs))
        if (await reachable(port)) return { ok: true, running: true, started: true, url }
      }
      return { ok: false, running: false, started: true, url, error: '控制台进程起了，但 1.5 秒内没应端口' }
    })()
    try {
      return await starting
    } finally {
      starting = null
    }
  }

  /* 宿主退出/插件卸载时关掉自己拉起的那个控制台；不是自己起的（已有别人在跑）就不动。 */
  const stopConsole = () => {
    const child = ownedChild
    ownedChild = null
    if (!child) return { ok: true, stopped: false }
    try { child.kill?.('SIGTERM') } catch { /* 进程已经不在就算了 */ }
    return { ok: true, stopped: true }
  }

  const handle = async (req, res, url) => {
    try {
      const p = url.pathname.startsWith(SETTINGS_PREFIX) ? url.pathname.slice(SETTINGS_PREFIX.length) || '/' : url.pathname
      if (req.method === 'GET' && (p === '/state' || p === '/')) return send(res, 200, await state())
      if (req.method === 'GET' && p === '/config') return send(res, 200, { ok: true, config: readConfig(home) })
      if (req.method === 'POST' && p === '/config') {
        const b = await readBody(req)
        const src = b && typeof b.persona === 'object' && b.persona ? b.persona : {}
        const patch = {}
        for (const k of CONFIG_FIELDS) {
          if (typeof src[k] === 'string') patch[k] = src[k].trim().slice(0, 200)
        }
        const appPatch = {}
        if (b && typeof b.app === 'object' && b.app) {
          if (typeof b.app.personaDefault === 'boolean') appPatch.personaDefault = b.app.personaDefault
        }
        const out = {}
        if (Object.keys(patch).length) out.persona = patch
        if (Object.keys(appPatch).length) out.app = appPatch
        const config = writeConfig(home, out)
        return send(res, 200, { ok: true, config, label: labelOf(), defaultOn: personaDefaultOn(config) })
      }
      if (req.method === 'GET' && p === '/persona') {
        return send(res, 200, personaChipInfo(url.searchParams.get('sessionId')))
      }
      if (req.method === 'POST' && p === '/persona') {
        const b = await readBody(req)
        if (b && b.sessionId !== undefined) {
          if (!validSessionId(String(b.sessionId))) return send(res, 400, { ok: false, error: 'session_id_required' })
          const cfg = readConfig(home)
          const defaultOn = personaDefaultOn(cfg)
          const on = setPersonaOn({ dir: sessionsDir, id: String(b.sessionId), wanted: b.on === true, defaultOn })
          return send(res, 200, { ok: true, on, ready: !!personaState(home).enabled, label: labelOf(), defaultOn })
        }
        const cur = !!personaStatus({ home, pluginDir }).enabled
        const want = b?.action === 'start' ? true
          : b?.action === 'stop' ? false
            : typeof b?.enabled === 'boolean' ? b.enabled : !cur
        const r = want ? startPersona({ home, pluginDir }) : stopPersona({ home, pluginDir })
        refresh()
        return send(res, 200, r)
      }
      if (req.method === 'POST' && p === '/console/start') return send(res, 200, await startConsole())
      return send(res, 404, { ok: false, error: `not found: ${req.method} ${url.pathname}` })
    } catch (e) {
      return send(res, 500, { ok: false, error: String(e?.message || e) })
    }
  }

  return { handle, state, startConsole, stopConsole }
}

/** 把 /api/persona-memory/* 挂到宿主 webServer（照 dsh-world-eye 的挂法）。挂上了返回 true。 */
export function mountSettingsRoutes(cx, { home, pluginDir, say, port, autoStart = false, spawnFn, reachable, pollMs, tries, parentPid } = {}) {
  let ws = null
  try { ws = cx?.webServer } catch { ws = null }
  if (!ws?.register) { try { ws = cx?.get?.('webServer') } catch { ws = null } }
  if (!ws?.register) {
    if (say) say('没有 webServer —— 设置页接口没挂（工具和注入照常）')
    return false
  }
  const { handle, startConsole, stopConsole } = createSettingsHandler({ home, pluginDir, port, spawnFn, reachable, pollMs, tries, parentPid })
  const authorize = (req, res) => {
    res.setHeader('cache-control', 'no-store')
    const connection = cx.connection
    /* 新版宿主把准入交给路由的 auth:'required'；老宿主还在 requestRejection 上复核一次。 */
    if (typeof connection?.requestRejection !== 'function') return true
    const rejected = connection.requestRejection(req)
    if (rejected === undefined) return true
    res.writeHead(rejected === 403 ? 403 : 401, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'host_auth_required' }))
    return false
  }
  const register = () => ws.register({
    kind: 'prefix',
    path: SETTINGS_PREFIX,
    auth: 'required',
    handler: async (req, res) => {
      try {
        if (!authorize(req, res)) return
        await handle(req, res, new URL(req.url, 'http://127.0.0.1'))
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: e?.message || String(e) }))
      }
    },
  })
  if (typeof cx.effect === 'function') cx.effect(register, 'persona-memory: /api/persona-memory 路由')
  else register()
  /* DSH 打开时把控制台一起拉起来；DSH 关闭（插件 dispose）时一起关掉。 */
  if (autoStart) {
    startConsole()
      .then((r) => { if (say) say(r?.ok ? `控制台${r.started ? '已拉起' : '已在跑'}：${r.url}` : `控制台没起来：${r?.error || '未知原因'}`) })
      .catch(() => { /* 控制台起不来不影响设置接口和注入 */ })
    if (typeof cx.effect === 'function') cx.effect(() => () => { try { stopConsole() } catch { /* ignore */ } }, 'persona-memory: 控制台随 DSH 关闭')
    else process.once('exit', () => { try { stopConsole() } catch { /* ignore */ } })
  }
  if (say) say('设置页接口已挂：/api/persona-memory/*')
  return true
}
