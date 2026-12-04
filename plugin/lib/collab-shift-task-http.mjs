import { createHash, timingSafeEqual } from 'node:crypto'
import { readTaskJson, replyJson } from './collab-task-http.mjs'

export const shiftTaskPath = '/we/v1/tide-tasks'
export const shiftArtifactLimit = 24 * 1024
export const shiftId = /^[a-f0-9]{32}$/
export const authorityIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const shiftTaskId = /^dispatch-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const shiftCredential = /^[A-Za-z0-9_-]{43}$/
const deviceId = /^[a-z0-9][a-z0-9.-]{0,63}$/
const platforms = new Set(['darwin', 'win32', 'linux', 'android'])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)
const hasOnly = (input, keys) => Object.keys(input).every(key => keys.includes(key))
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
const sha = value => createHash('sha256').update(value).digest('hex')
const ownerActions = ['submit', 'review', 'cancel']
const modelActions = ['stage', 'publish']
const readable = ['list', 'task', 'artifact', 'alerts']

export function shiftTargets(authority) {
  return authority.observedDevices().filter(device => !device.revoked && device.online &&
      platforms.has(device.platform) && matches(shiftId, device.generation) && device.capabilities.length)
    .map(({ id, label, alias, platform, generation, capabilities }) =>
      ({ id, label: alias || label, platform, generation, capabilities })).slice(0, 256)
}

export function validShiftTarget(input) {
  return matches(deviceId, input.target) && platforms.has(input.platform) && matches(shiftId, input.generation) &&
    (Object.hasOwn(input, 'recipe') ? matches(deviceId, input.recipe) && !Object.hasOwn(input, 'message') :
      typeof input.message === 'string')
}

export function submitShiftTask(authority, scope, input, { reviewReason, deferReview } = {}) {
  if (!validShiftTarget(input)) fail(400, 'BAD_SHIFT_DISPATCH')
  const { target, title, recipe, message, idempotencyKey, platform, generation } = input
  return authority.submit({
    target, title, idempotencyKey, kind: recipe ? 'recipe' : 'echo',
    input: recipe ? { recipe } : { message },
  }, { shift: scope, readyPlatform: platform, readyGeneration: generation, reviewReason, deferReview })
}

export function makeShiftTaskHttp(store, policy) {
  const { workspaceId, authorityId, proposalHash, ownerHash } = policy ?? {}
  if (!store || !matches(shiftId, workspaceId) || authorityId !== store.authorityId ||
      ![proposalHash, ownerHash].every(value => matches(/^[a-f0-9]{64}$/, value)) || proposalHash === ownerHash) {
    throw new Error('Invalid Tide task authority policy')
  }
  return async (req, res) => {
    const reject = (status, error) => replyJson(res, status, { ok: false, error })
    if (req.method !== 'POST') return reject(405, 'METHOD_NOT_ALLOWED')
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
    if (!token) return reject(401, 'TIDE_TASK_AUTH_REQUIRED')
    const fingerprint = Buffer.from(sha(token), 'hex')
    const equal = digest => timingSafeEqual(fingerprint, Buffer.from(digest, 'hex'))
    const proposal = equal(proposalHash), owner = equal(ownerHash)
    if (!proposal && !owner) return reject(401, 'TIDE_TASK_AUTH_REQUIRED')
    if (req.url !== shiftTaskPath || !/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? ''))
      return reject(400, 'BAD_SHIFT_DISPATCH')
    try {
      const input = await readTaskJson(req)
      if (!record(input)) return reject(400, 'BAD_SHIFT_DISPATCH')
      const { action, runId, workspaceId: workspace, authorityId: authority, ...args } = input
      if (workspace !== workspaceId) return reject(403, 'WRONG_WORKSPACE')
      if (authority !== authorityId) return reject(409, 'WRONG_AUTHORITY')
      if (!(readable.includes(action) || ownerActions.includes(action) || modelActions.includes(action)))
        return reject(400, 'BAD_SHIFT_DISPATCH')
      if (ownerActions.includes(action) ? !owner : !proposal) return reject(403, 'TIDE_TASK_FORBIDDEN')
      const ok = (status, result) => replyJson(res, status, { ok: true, version: 1, workspaceId, authorityId, runId, ...result })
      if (action === 'alerts') {
        if (runId !== undefined || !hasOnly(args, ['after']) || !Number.isSafeInteger(args.after) || args.after < 0)
          return reject(400, 'BAD_SHIFT_DISPATCH')
        return ok(200, store.shiftAlerts(workspaceId, args.after, 24))
      }
      if (!matches(shiftId, runId)) return reject(400, 'BAD_SHIFT_DISPATCH')
      const scope = { workspaceId, runId }
      if (action === 'list' && hasOnly(args, [])) {
        return ok(200, { tasks: store.shiftTasks(scope), targets: shiftTargets(store) })
      }
      if (['artifact', 'task', 'cancel', 'review', 'publish'].includes(action) && matches(shiftTaskId, args.taskId) &&
          hasOnly(args, action === 'review' ? ['taskId', 'decision'] : ['taskId'])) {
        const { taskId, decision } = args
        if (action === 'artifact') {
          const { bytes, sha256 } = store.artifact(taskId, scope)
          return ok(200, { taskId, data: bytes.toString('base64'), sha256 })
        }
        if (action === 'task') {
          const task = store.shiftTask(taskId, scope)
          return task ? ok(200, { task }) : reject(404, 'TASK_NOT_FOUND')
        }
        if (action === 'cancel') return ok(200, { task: store.cancel(taskId, { shift: scope }) })
        if (action === 'review') return ok(200, { task: store.reviewShiftTask(taskId, scope, decision) })
        return ok(200, { task: store.publishShiftTask(taskId, scope) })
      }
      const stage = action === 'stage'
      if ((stage || action === 'submit') && hasOnly(args, ['idempotencyKey', 'target', 'platform', 'generation',
        'title', 'recipe', 'message', ...(stage ? ['reason'] : [])]) && (!stage || typeof args.reason === 'string')) {
        const result = submitShiftTask(store, scope, args, stage ? { reviewReason: args.reason, deferReview: true } : {})
        return ok(result.created ? 201 : 200, result)
      }
      return reject(400, 'BAD_SHIFT_DISPATCH')
    } catch (error) {
      return error.status ? reject(error.status, error.code) : reject(503, 'DISPATCH_UNAVAILABLE')
    }
  }
}
