import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { validAgentId } from '../dispatch/owner-bridge.mjs'

const validId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/
const isId = v => typeof v === 'string' && validId.test(v)
const platforms = new Set(['darwin', 'win32', 'android', 'linux'])
const capabilities = new Set(['console', 'chat', 'workspace', 'dispatch', 'screen-view', 'screen-control', 'local-action'])
const activeRoles = new Set(['host', 'client', 'worker'])
const text = (v, n = 120) => typeof v === 'string' ? v.trim().slice(0, n) : ''
const limitList = (v, allow) => Array.isArray(v) ? [...new Set(v.filter(x => allow.has(x)))] : []
const time = (v, now) => Number.isSafeInteger(v) && v > 0 && v <= now + 120_000 ? Math.min(v, now) : null

async function objectAt(path) {
  const raw = await readFile(path, 'utf8')
  if (raw.length > 1_000_000) throw new Error('snapshot too large')
  const value = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid snapshot')
  return value
}

export function devicePolicy(rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 30) throw new Error('invalid device policy')
  const ids = new Set(), sources = new Set(), agents = new Set()
  return rows.map(row => {
    const aliases = row?.sources || []
    if (!row || !isId(row.id) || ids.has(row.id) || !text(row.name) ||
        !platforms.has(row.platform) || !Array.isArray(aliases) ||
        aliases.some(key => !isId(key) || sources.has(key)) ||
        new Set(aliases).size !== aliases.length) throw new Error('duplicate or invalid device binding')
    let dispatch = null
    if (row.dispatch !== undefined) {
      const { agentId, recipes = [] } = row.dispatch ?? {}
      if (!validAgentId(agentId) || agents.has(agentId) ||
          !Array.isArray(recipes) || recipes.length > 20 ||
          recipes.some(name => !validAgentId(name)) || new Set(recipes).size !== recipes.length) {
        throw new Error('duplicate or invalid task agent binding')
      }
      agents.add(agentId)
      dispatch = { agentId, recipes }
    }
    ids.add(row.id)
    for (const key of aliases) sources.add(key)
    return {
      id: row.id, name: text(row.name), platform: row.platform, sources: aliases,
      dispatch, local: row.local === true, capabilities: limitList(row.capabilities, capabilities),
    }
  })
}

export async function makeSnapshot({ policy, heartbeatDir, stateDir, loadMemory, includeMemory = true, now = Date.now() }) {
  let heartbeats = new Map(), heartbeatRead = 'ok'
  try {
    const files = new Set((await readdir(heartbeatDir, { withFileTypes: true }))
      .filter(x => x.isFile()).map(x => x.name))
    await Promise.all(policy.flatMap(row => row.sources).filter(id => files.has(id + '.json')).map(async id => {
      try {
        const report = await objectAt(join(heartbeatDir, id + '.json'))
        if (report.id !== id) throw new Error('source mismatch')
        heartbeats.set(id, report)
      } catch { heartbeatRead = 'partial' }
    }))
  } catch { heartbeatRead = 'unavailable' }

  const [memory, dispatch] = await Promise.allSettled([
    includeMemory ? (loadMemory ? Promise.resolve().then(loadMemory) : objectAt(join(stateDir, 'brain-status.json'))) : null,
    objectAt(join(stateDir, 'task-status.json')),
  ])
  const memorySource = loadMemory ? 'authority' : 'legacy'
  const brain = includeMemory && memory.status === 'fulfilled' && memory.value ? brainView(memory.value, now, memorySource) : null
  const tasks = dispatch.status === 'fulfilled' ? taskView(dispatch.value, now) : null
  const devices = policy.map(device => {
    const samples = device.sources.flatMap(id => {
      const row = heartbeats.get(id)
      if (!row || (row.platform && row.platform !== 'unknown' && row.platform !== device.platform)) return []
      const at = time(row.lastSeen, now)
      return [{ source: 'heartbeat', at, name: text(row.name), roles: limitList([row.role], activeRoles) }]
    }).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
    const lastSeen = device.local ? now : samples[0]?.at ?? null
    return {
      id: device.id, name: device.name, platform: device.platform, lastSeen,
      roles: device.local ? ['host'] : samples[0]?.roles ?? [],
      status: device.local ? 'online' : 'unknown',
      evidence: device.local ? [{ source: 'console', at: now }, ...samples] : samples,
      capabilities: device.capabilities,
      tasks: tasks?.items.filter(task => task.target === device.id) ?? [],
    }
  })
  return { now, devices, brain, memorySource, tasks, directory: heartbeatRead }
}

function brainView(row, now, source) {
  if (!/^[a-f0-9]{40,64}$/.test(text(row.revision)) || !Number.isSafeInteger(row.count) || row.count < 0) return null
  if (source === 'authority' && (!/^[a-zA-Z0-9_-]{1,80}$/.test(text(row.generation)) ||
      !Number.isSafeInteger(row.cursor) || row.cursor < 0)) return null
  return {
    observedAt: time(row.observedAt, now), revision: row.revision, count: row.count,
    ...(source === 'authority' ? { generation: row.generation, cursor: row.cursor } : {}),
    recent: (Array.isArray(row.recent) ? row.recent : []).slice(0, 30).map(entry => ({
      at: text(entry?.at, 40), kind: text(entry?.kind, 32), gist: text(entry?.gist, 160),
    })).filter(entry => entry.gist),
  }
}

function taskView(row, now) {
  if (!Array.isArray(row.items)) return null
  const states = new Set(['queued', 'claimed', 'running', 'done', 'failed', 'cancelled', 'canceled', 'expired', 'uncertain'])
  return {
    observedAt: time(row.observedAt, now),
    items: row.items.slice(0, 100).flatMap(task => isId(task?.id) && states.has(task?.status) ? [{
      id: text(task.id), target: text(task.target), title: text(task.title), status: task.status,
      updatedAt: time(task.updatedAt, now),
    }] : []),
  }
}
