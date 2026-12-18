#!/usr/bin/env node
// console/server.mjs —— 人格记忆子系统的小控制台（独立本地服务）
//   node console/server.mjs      → http://127.0.0.1:8793
// 只读为主 + 两个写口：保存人格文件、按「启动人格系统」按钮。
// 不花模型钱：全部是本地文件。
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from '../lib/store.mjs'
import { SELF_FILES, personaStatus, personaCard, startPersona, stopPersona, readSelfFile, writeSelfFile } from '../lib/persona.mjs'
import { buildStarMap } from '../lib/starmap.mjs'
import * as worldview from '../lib/worldview.mjs'
import { readConfig, writeConfig } from '../lib/config.mjs'

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)))
const home = process.env.PERSONA_MEMORY_HOME || process.env.WORLD_EYE_HOME || join(process.env.HOME || '', '.dsh', 'persona-memory')
const store = createStore({ home })
const port = Number(process.env.PERSONA_MEMORY_PORT || 8793)
const HOST = '127.0.0.1'

const json = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
}

const readBody = (req) => new Promise((resolve) => {
  let raw = ''
  req.on('data', (c) => { raw += c; if (raw.length > 2e6) req.destroy() })
  req.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) } })
})

const moodOf = () => { try { return JSON.parse(readFileSync(join(home, 'state', 'mood.json'), 'utf8')) } catch { return null } }

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${port}`)
    const p = url.pathname
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = readFileSync(join(pluginDir, 'console', 'index.html'), 'utf8')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(html)
    }
    if (req.method === 'GET' && p === '/api/overview') {
      return json(res, 200, { ok: true, home, memory: store.stats(), persona: personaStatus({ home, pluginDir }), mood: moodOf() })
    }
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
    if (req.method === 'GET' && p === '/api/starmap') {
      return json(res, 200, { ok: true, ...buildStarMap(store, { mode: url.searchParams.get('mode') || 'memory' }) })
    }
    if (req.method === 'GET' && p === '/api/config') return json(res, 200, { ok: true, config: readConfig(home) })
    if (req.method === 'POST' && p === '/api/config') return json(res, 200, { ok: true, config: writeConfig(home, await readBody(req)) })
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
    if (req.method === 'POST' && p === '/api/persona/start') return json(res, 200, startPersona({ home, pluginDir }))
    if (req.method === 'POST' && p === '/api/persona/stop') return json(res, 200, stopPersona({ home, pluginDir }))
    if (req.method === 'GET' && p === '/api/worldview') {
      const { claims, errors } = worldview.loadClaims(home)
      return json(res, 200, { ok: true, claims, errors })
    }
    return json(res, 404, { ok: false, error: 'not found' })
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e?.message || e) })
  }
})

server.listen(port, HOST, () => {
  console.log(`人格记忆控制台: http://${HOST}:${port}  （数据目录 ${home}）`)
})
