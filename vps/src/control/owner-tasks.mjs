import { createHash } from 'node:crypto'
import { ownerDeviceCommand, ownerSettingsCommand, ownerTaskCommand, taskFailure } from '../dispatch/owner-bridge.mjs'
import { settingsSchema } from '../dispatch/collab-settings-schema.mjs'

function taskProjection(row, deviceId) {
  return { id: row.taskId, target: deviceId, title: row.prompt, kind: row.kind, status: row.status,
    updatedAt: row.updatedAt, result: row.result }
}

const phoneDispatch = id => ({ id, platform: 'android', dispatch: { agentId: id, recipes: ['system-info', 'open-approved-app'] } })

export function ownerTasks({ policy, bridge, allowPhonePairing = false }) {
  const mapped = policy.filter(d => d.dispatch)
  const byDevice = new Map(mapped.map(d => [d.id, d]))
  const byAgent = new Map(mapped.map(d => [d.dispatch.agentId, d]))
  if (!mapped.length) throw new Error('task console requires at least one explicit dispatch binding')

  async function resolveDevice(id) {
    if (byDevice.has(id)) return byDevice.get(id)
    if (!allowPhonePairing || typeof id !== 'string' || !/^android-[a-f0-9]{24}$/.test(id)) return null
    const { devices } = await bridge.inventory()
    return devices.some(d => d.id === id && d.phoneEnrolled && d.platform === 'android') ? phoneDispatch(id) : null
  }

  async function prepare(body) {
    const { deviceId, ...bodyFields } = body
    const d = await resolveDevice(deviceId)
    if (!d) taskFailure(404, 'DEVICE_NOT_AVAILABLE')
    if (Object.hasOwn(bodyFields, 'target') || Object.hasOwn(bodyFields, 'platform')) taskFailure(400, 'BAD_TASK_REQUEST')
    const command = ownerTaskCommand({ ...bodyFields, platform: d.platform, target: d.dispatch.agentId })
    if (command.kind === 'recipe' && !d.dispatch.recipes.includes(command.recipe)) taskFailure(403, 'RECIPE_NOT_ALLOWED')
    const fingerprint = createHash('sha256').update(JSON.stringify(['world-eye-owner-task-v1', deviceId, command])).digest('hex')
    return { scope: { action: command.action, target: fingerprint }, device: deviceId, command }
  }

  async function prepareDevice(body) {
    const { deviceId, ...fields } = body
    const d = await resolveDevice(deviceId)
    if (!d) taskFailure(404, 'DEVICE_NOT_AVAILABLE')
    if (Object.hasOwn(fields, 'target') || Object.hasOwn(fields, 'platform')) taskFailure(400, 'BAD_DEVICE_REQUEST')
    const command = ownerDeviceCommand({ ...fields, platform: d.platform, target: d.dispatch.agentId })
    const fingerprint = createHash('sha256').update(JSON.stringify(['world-eye-owner-device-v1', deviceId, command])).digest('hex')
    return { scope: { action: command.action, target: fingerprint }, device: deviceId, command }
  }

  return {
    prepare, prepareDevice,
    async prepareSettings(body) {
      const { deviceId, ...fields } = body
      const d = await resolveDevice(deviceId)
      if (!d) taskFailure(404, 'DEVICE_NOT_AVAILABLE')
      if (Object.hasOwn(fields, 'target') || Object.hasOwn(fields, 'platform')) taskFailure(400, 'BAD_SETTINGS_REQUEST')
      const command = ownerSettingsCommand({ ...fields, platform: d.platform, target: d.dispatch.agentId })
      const fingerprint = createHash('sha256').update(JSON.stringify(['world-eye-owner-settings-v1', deviceId, command])).digest('hex')
      return { scope: { action: command.action, target: fingerprint }, device: deviceId, command }
    },
    async readSettings(deviceId) {
      const d = await resolveDevice(deviceId)
      if (!d) taskFailure(404, 'DEVICE_NOT_AVAILABLE')
      const { value } = await bridge.readSettings({ target: d.dispatch.agentId, platform: d.platform })
      return { deviceId, ...value }
    },
    async applySettings(intent) {
      const { value } = await bridge.applySettings(intent.command)
      return { ...value, deviceId: intent.device }
    },
    async applyDevice(intent) {
      const { status, value } = await bridge.changeDevice(intent.command)
      return { status, data: { ...value, deviceId: intent.device } }
    },
    async apply(intent) {
      const { status, value } = await bridge.apply(intent.command)
      return { status, data: { task: taskProjection(value.task, intent.device), ...(typeof value.created === 'boolean' ? { created: value.created } : {}) } }
    },
    async snapshot(view) {
      try {
        const data = await bridge.inventory()
        const agents = new Map(data.devices.map(row => [row.id, row]))
        const phones = allowPhonePairing ? data.devices.filter(d => d.phoneEnrolled && d.platform === 'android' && !byAgent.has(d.id) &&
          !view.devices.some(existing => existing.id === d.id)).map(d => ({ ...phoneDispatch(d.id), name: d.label, status: 'offline',
          capabilities: [], roles: [], evidence: [] })) : []
        const phoneById = new Map(phones.map(d => [d.id, d]))
        const items = data.tasks.flatMap(row => {
          const d = byAgent.get(row.targetNodeId) ?? phoneById.get(row.targetNodeId)
          return d ? [taskProjection(row, d.id)] : []
        })
        return { ...view, settingsSchema, tasks: { source: 'authority', observedAt: Date.now(), items }, devices: [...view.devices, ...phones].map(d => {
          const config = byDevice.get(d.id) ?? phoneById.get(d.id)
          const agent = config && agents.get(config.dispatch.agentId)
          const verified = agent?.platform === d.platform
          const online = Boolean(verified && agent.online && !agent.revoked && agent.capabilities.includes('echo'))
          const identity = verified && /^[a-f0-9]{32}$/.test(agent.generation) && Number.isSafeInteger(agent.revision) ? {
            authorityId: data.authorityId, alias: agent.alias, revision: agent.revision, generation: agent.generation,
            revoked: agent.revoked, revokedAt: agent.revokedAt, registeredName: agent.label,
          } : null
          const dispatch = config ? {
            authorityId: data.authorityId, online, revoked: Boolean(agent?.revoked),
            generation: online ? agent.generation : null,
            recipes: online ? config.dispatch.recipes.filter(name => agent.capabilities.includes('recipe:' + name)) : [],
          } : null
          const evidence = Array.isArray(d.evidence) ? d.evidence : []
          const roles = Array.isArray(d.roles) ? d.roles : []
          const taskSeen = verified ? agent.lastSeenAt : null
          return { ...d, name: identity?.alias ?? d.name, configuredName: d.name, identity, dispatch,
            settings: verified && !agent.revoked && agent.settings?.generation === agent.generation ? agent.settings : null,
            tasks: items.filter(t => t.target === d.id),
            status: identity?.revoked ? 'revoked' : online ? 'online' : d.status,
            lastSeen: Math.max(d.lastSeen ?? 0, taskSeen ?? 0) || null,
            roles: online && !roles.includes('worker') ? [...roles, 'worker'] : roles,
            evidence: taskSeen ? [...evidence, { source: 'task-agent', at: taskSeen }] : evidence,
          }
        }) }
      } catch {
        // Retain historical data for reading; never offer writes from a stale snapshot.
        return { ...view, taskAuthorityUnavailable: true }
      }
    },
  }
}
