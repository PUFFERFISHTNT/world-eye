// console/app.mjs —— 人格记忆控制台的 HTTP 应用（不监听端口，方便单测直接塞请求）
//
//   createConsoleApp({ home, pluginDir, store? }) → http.Server
//   server.mjs 只负责 listen + 打印地址。
// 路由：
//   GET  /                         控制台页面
//   GET  /api/overview             概览（条数 / 人格 / 心情 / 投影路径）
//   GET  /api/memory?q=&tag=&kind=&limit=&days=&deep=&full=   召回
//   GET  /api/memory/:id           单条（含归档）
//   GET  /api/projection           读记忆投影（没有就现算）
//   POST /api/projection           重新生成投影
//   GET  /api/starmap?mode=brain|memory|facts|world&limit=     星图数据
//   GET  /api/worldview            世界观判断
//   GET  /api/config / POST /api/config          默认配置
//   GET  /api/persona              人格状态 + 当前人格卡
//   GET  /api/persona/file?name= / POST /api/persona/file    人格文件读写
//   POST /api/persona/start / stop 启动/停用人格系统（同按钮）
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from '../lib/store.mjs'
import { SELF_FILES, personaStatus, personaCard, startPersona, stopPersona, readSelfFile, writeSelfFile } from '../lib/persona.mjs'
import { buildStarMap } from '../lib/starmap.mjs'
import * as neuron from '../lib/neuron.mjs'
import { readMood } from '../lib/mood-store.mjs'
import { writeProjection, readProjection, projectionPath, buildProjection } from '../lib/project.mjs'
import { buildContextSection } from '../lib/context.mjs'
import * as caps from '../lib/capabilities.mjs'
import * as growth from '../lib/growth.mjs'
import * as worldview from '../lib/worldview.mjs'
import { readConfig, writeConfig } from '../lib/config.mjs'
import { embedConfig, loadVectors, semanticText, textHash, vectorPaths } from '../lib/semantic.mjs'

export const CONSOLE_HOST = '127.0.0.1'
export const CONSOLE_PORT = 8793

export function resolveConsoleHome(env = process.env) {
  return env.PERSONA_MEMORY_HOME || env.WORLD_EYE_HOME || join(env.HOME || '', '.dsh', 'persona-memory')
}

export function createConsoleApp({
  home = resolveConsoleHome(),
  pluginDir = dirname(dirname(fileURLToPath(import.meta.url))),
  store = createStore({ home, pluginDir }),
} = {}) {
  const json = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(obj))
  }

  const readBody = (req) => new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => { raw += c; if (raw.length > 2e6) req.destroy() })
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) } })
    req.on('error', () => resolve({}))
  })

  const refresh = () => { try { writeProjection(store, { home, pluginDir }) } catch { /* 投影失败不影响主操作 */ } }

  /* 语义召回（可选）的状态：本地 Ollama 通不通、模型拉没拉、向量索引新不新。
     默认纯 BM25 不需要任何 embedding 模型；这里只给控制台的配置指南用，超时短、不阻塞。 */
  const embeddingStatus = async () => {
    const cfg = readConfig(home)
    const ec = embedConfig(cfg)
    let ollama = { reachable: false, models: [], modelReady: false, error: '' }
    try {
      const res = await fetch(`${ec.url}/api/tags`, { signal: AbortSignal.timeout(1200) })
      if (res.ok) {
        const data = await res.json()
        const models = (Array.isArray(data?.models) ? data.models : [])
          .map((m) => String(m?.name || m?.model || '')).filter(Boolean)
        const base = (n) => String(n).replace(/:latest$/, '')
        ollama = { reachable: true, models, modelReady: models.some((n) => n === ec.model || base(n) === base(ec.model)), error: '' }
      } else ollama.error = `HTTP ${res.status}`
    } catch (e) {
      ollama.error = e?.name === 'TimeoutError' ? '连接超时' : String(e?.message || e)
    }
    const cache = loadVectors(home, { fresh: true })
    const rows = store.all()
    let fresh = 0, stale = 0, missing = 0
    for (const r of rows) {
      const text = semanticText(r)
      if (!text) continue
      const e = cache?.items?.get(r.id)
      if (!e) missing += 1
      else if (e.h === textHash(text) && cache.model === ec.model) fresh += 1
      else stale += 1
    }
    const cap = caps.list(home).find((x) => x.id === 'semantic-recall')
    return {
      ok: true,
      config: ec,
      capabilityOn: !!cap?.enabled,
      ollama,
      index: cache
        ? { exists: true, count: cache.items.size, dim: cache.dim, model: cache.model, updatedAt: cache.updatedAt, fresh, stale, missing }
        : { exists: false, count: 0, dim: 0, model: '', updatedAt: '', fresh: 0, stale: 0, missing },
      records: rows.length,
      paths: vectorPaths(home),
    }
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const p = url.pathname
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        const html = readFileSync(join(pluginDir, 'console', 'index.html'), 'utf8')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(html)
      }
      if (req.method === 'GET' && p === '/starmap-view.js') {
        const js = readFileSync(join(pluginDir, 'console', 'starmap-view.js'), 'utf8')
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(js)
      }
      if (req.method === 'GET' && p === '/api/overview') {
        const capList = caps.list(home)
        return json(res, 200, {
          ok: true, home, memory: store.stats(), persona: personaStatus({ home, pluginDir }),
          mood: readMood(home), projection: projectionPath(home),
          growth: (() => { try { return growth.growthView(home) } catch { return null } })(),
          capabilities: { on: capList.filter((x) => x.enabled).length, total: capList.length },
          health: (() => { try { return store.health() } catch { return null } })(),
          context: (() => { try { return buildContextSection({ home, pluginDir }) } catch { return null } })(),
        })
      }
      if (req.method === 'GET' && p === '/api/health') return json(res, 200, store.health())
      if (req.method === 'GET' && p === '/api/growth') return json(res, 200, { ok: true, ...growth.growthView(home) })
      if (req.method === 'POST' && p === '/api/growth') {
        const b = await readBody(req)
        if (b.action === 'tick') {
          const r = growth.settleTurn(home, { clean: b.clean === true, signals: Array.isArray(b.signals) ? b.signals : String(b.signals || '').split(',').map((x) => x.trim()).filter(Boolean), why: String(b.why || '') })
          return json(res, 200, { ok: true, stage: r.stage, moved: r.moved, ignored: r.ignored, growth: growth.growthView(home) })
        }
        return json(res, 400, { ok: false, error: '不认识的 action（只支持 tick）' })
      }
      if (req.method === 'GET' && p === '/api/capabilities') return json(res, 200, { ok: true, capabilities: caps.list(home) })
      if (req.method === 'POST' && p === '/api/capabilities') {
        const b = await readBody(req)
        if (!b.id) return json(res, 400, { ok: false, error: '要给 id' })
        const r = caps.setEnabled(String(b.id), b.enabled === true, home)
        return json(res, r.ok ? 200 : 400, r)
      }
      if (req.method === 'GET' && p === '/api/staged') return json(res, 200, store.listStaged())
      if (req.method === 'POST' && p === '/api/staged') {
        const b = await readBody(req)
        if (b.action === 'approve') return json(res, 200, store.approveStaged(String(b.id || '')))
        if (b.action === 'reject') return json(res, 200, store.rejectStaged(String(b.id || '')))
        return json(res, 400, { ok: false, error: 'action 只能是 approve / reject' })
      }
      if (req.method === 'GET' && p === '/api/memory-doc') return json(res, 200, store.memoryDoc())
      if (req.method === 'GET' && p === '/api/memory') {
        const q = url.searchParams
        return json(res, 200, store.recall({
          query: q.get('q') || '', tag: q.get('tag') || '', kind: q.get('kind') || '',
          limit: Number(q.get('limit') || 30), days: Number(q.get('days') || 0),
          deep: q.get('deep') === '1', full: q.get('full') === '1',
        }))
      }
      if (req.method === 'GET' && p.startsWith('/api/memory/')) {
        const id = decodeURIComponent(p.slice('/api/memory/'.length))
        const rec = store.all({ deep: true }).find((r) => r.id === id)
        return json(res, rec ? 200 : 404, rec ? { ok: true, record: rec } : { ok: false, error: '没有这条' })
      }
      if (req.method === 'GET' && p === '/api/projection') {
        const cue = url.searchParams.get('cue') || ''
        if (cue) { const out = writeProjection(store, { home, pluginDir, cue }); return json(res, 200, { ok: true, path: out.path, markdown: out.markdown }) }
        let markdown = readProjection(home)
        if (!markdown) { const out = writeProjection(store, { home, pluginDir }); markdown = out.markdown }
        return json(res, 200, { ok: true, path: projectionPath(home), markdown })
      }
      if (req.method === 'POST' && p === '/api/projection') {
        const b = await readBody(req)
        const out = writeProjection(store, { home, pluginDir, cue: String(b?.cue || '') })
        return json(res, 200, { ok: true, path: out.path, chars: out.chars, generatedAt: out.generatedAt, markdown: out.markdown })
      }
      if (req.method === 'GET' && p === '/api/starmap') {
        const mode = (url.searchParams.get('mode') || 'memory').toLowerCase()
        const limit = Number(url.searchParams.get('limit')) || 0
        if (mode === 'brain') {
          const rows = store.hot()
          const g = neuron.buildGraph(rows, { limit: limit || 120, includeSingles: true })
          const layout = neuron.brainLayout(g.nodes)
          const activation = neuron.loadActivation(home)
          const act = neuron.attachActivation(layout.nodes, rows, activation)
          return json(res, 200, {
            ok: true, mode: 'brain', lobes: layout.lobes, groups: layout.groups,
            nodes: layout.nodes, edges: g.edges, stats: g.stats,
            activation: { activeNodes: act.activeNodes, sessions: act.sessions },
          })
        }
        return json(res, 200, { ok: true, ...buildStarMap(store, { mode, limit: limit || 300 }) })
      }
      if (req.method === 'GET' && p === '/api/config') return json(res, 200, { ok: true, config: readConfig(home) })
      if (req.method === 'POST' && p === '/api/config') return json(res, 200, { ok: true, config: writeConfig(home, await readBody(req)) })
      if (req.method === 'GET' && p === '/api/embedding/status') return json(res, 200, await embeddingStatus())
      if (req.method === 'POST' && p === '/api/embedding') {
        const b = await readBody(req)
        const cfg = readConfig(home)
        const cur = cfg.embedding && typeof cfg.embedding === 'object' ? cfg.embedding : {}
        const next = { ...cur }
        if (typeof b.url === 'string' && b.url.trim()) {
          const u = b.url.trim().replace(/\/+$/, '')
          if (!/^https?:\/\/[^\s/]+/i.test(u)) return json(res, 400, { ok: false, error: '地址要以 http:// 或 https:// 开头' })
          next.url = u
        }
        if (typeof b.model === 'string' && b.model.trim()) next.model = b.model.trim().slice(0, 120)
        if (b.timeoutMs !== undefined && Number.isFinite(Number(b.timeoutMs))) {
          next.timeoutMs = Math.max(500, Math.min(60000, Math.round(Number(b.timeoutMs))))
        }
        writeConfig(home, { embedding: next })
        return json(res, 200, await embeddingStatus())
      }
      if (req.method === 'GET' && p === '/api/persona') {
        return json(res, 200, { ok: true, ...personaStatus({ home, pluginDir }), card: personaCard({ home, pluginDir }) })
      }
      if (req.method === 'GET' && p === '/api/persona/file') {
        return json(res, 200, readSelfFile(home, url.searchParams.get('name') || 'identity'))
      }
      if (req.method === 'POST' && p === '/api/persona/file') {
        const b = await readBody(req)
        if (!SELF_FILES.includes(b.name)) return json(res, 400, { ok: false, error: '没有这份人格文件' })
        return json(res, 200, writeSelfFile(home, b.name, b.text))
      }
      if (req.method === 'POST' && p === '/api/persona/start') {
        const r = startPersona({ home, pluginDir }); refresh()
        return json(res, 200, r)
      }
      if (req.method === 'POST' && p === '/api/persona/stop') {
        const r = stopPersona({ home, pluginDir }); refresh()
        return json(res, 200, r)
      }
      if (req.method === 'GET' && p === '/api/worldview') {
        const { claims, errors } = worldview.loadClaims(home)
        return json(res, 200, { ok: true, claims, errors })
      }
      return json(res, 404, { ok: false, error: 'not found' })
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e?.message || e) })
    }
  })
}
