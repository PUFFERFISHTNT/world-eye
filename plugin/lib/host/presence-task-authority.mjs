import { constants, closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  authorityIdPattern, shiftCredential, shiftTaskPath, shiftArtifactLimit, shiftTaskId,
} from '../collab-shift-task-http.mjs'

const maxPolicy = 4096
const maxReply = 4 * 1024 * 1024
const ownerActions = new Set(['submit', 'review', 'cancel'])
export const tideTaskFailure = (status, code) => Object.assign(new Error(code), { status, code })
const unavailable = () => tideTaskFailure(503, 'DISPATCH_UNAVAILABLE')
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)

function readPolicy(root, file) {
  let fd
  try {
    fd = openSync(join(root, 'state', file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxPolicy ||
        (process.getuid && stat.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (stat.mode & 0o077))) throw unavailable()
    const buffer = Buffer.alloc(maxPolicy + 1)
    let n = 0
    while (n < buffer.length) {
      const length = readSync(fd, buffer, n, buffer.length - n, null)
      if (!length) break
      n += length
    }
    if (n > maxPolicy) throw unavailable()
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, n)))
    if (value?.version !== 1) throw unavailable()
    return value
  } catch (error) {
    if (fd === undefined && error.code === 'ENOENT') return null
    throw unavailable()
  } finally { if (fd !== undefined) closeSync(fd) }
}

export function readRemoteShiftTasks({ worldRoot, workspaceId }, ownerRoot) {
  const policy = readPolicy(worldRoot, 'tide-task-authority.json')
  if (!policy) return null
  const { origin, authorityId, proposalToken } = policy
  let address
  try { address = typeof origin === 'string' && new URL(origin) } catch { throw unavailable() }
  if (address?.protocol !== 'https:' || address.origin !== origin || policy.workspaceId !== workspaceId ||
      !matches(authorityIdPattern, authorityId) || !matches(shiftCredential, proposalToken)) throw unavailable()
  return {
    authorityId,
    async call(action, runId, args = {}) {
      let credential = proposalToken
      if (ownerActions.has(action)) {
        if (!ownerRoot) throw tideTaskFailure(403, 'TIDE_TASK_FORBIDDEN')
        const owner = readPolicy(ownerRoot, 'tide-task-review.json')
        if (owner?.workspaceId !== workspaceId || owner.authorityId !== authorityId || owner.origin !== origin ||
            !matches(shiftCredential, owner.ownerToken) || owner.ownerToken === proposalToken) throw unavailable()
        credential = owner.ownerToken
      }
      let response, result
      try {
        response = await fetch(origin + shiftTaskPath, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
          body: JSON.stringify({ ...args, action, runId, authorityId, workspaceId }),
        })
        if (!response.headers.get('content-type')?.startsWith('application/json') || !response.body ||
            Number(response.headers.get('content-length')) > maxReply) {
          await response.body?.cancel()
          throw unavailable()
        }
        const chunks = []
        let size = 0
        for await (const chunk of response.body) {
          size += chunk.length
          if (size > maxReply) throw unavailable()
          chunks.push(chunk)
        }
        result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
      } catch { throw unavailable() }
      if (!response.ok) {
        if ([400, 403, 404, 409, 413].includes(response.status) && result?.ok === false &&
            matches(/^[A-Z_]{3,60}$/, result.error)) throw tideTaskFailure(response.status, result.error)
        throw unavailable()
      }
      if (result?.ok !== true || result.version !== 1 || result.authorityId !== authorityId ||
          result.workspaceId !== workspaceId || result.runId !== runId) throw unavailable()
      const { ok, version, authorityId: _, workspaceId: __, runId: ___, ...value } = result
      if (action === 'artifact') {
        if (value.taskId !== args.taskId || typeof value.data !== 'string' ||
            value.data.length > Math.ceil(shiftArtifactLimit / 3) * 4) throw unavailable()
        const bytes = Buffer.from(value.data, 'base64')
        if (bytes.toString('base64') !== value.data || bytes.length > shiftArtifactLimit ||
            createHash('sha256').update(bytes).digest('hex') !== value.sha256) throw unavailable()
        return { bytes }
      }
      if (action === 'list' && (!Array.isArray(value.targets) || value.targets.length > 256 ||
          !Array.isArray(value.tasks) || value.tasks.length > 50)) throw unavailable()
      if (action === 'alerts' && (!Number.isSafeInteger(value.cursor) || value.cursor < args.after ||
          typeof value.more !== 'boolean' || !Array.isArray(value.items) || value.items.length > 24 ||
          value.items.some((item, index) => !Number.isSafeInteger(item?.seq) ||
            item.seq <= (index ? value.items[index - 1].seq : args.after) || item.seq > value.cursor ||
            !matches(shiftTaskId, item.id) || !/^[a-f0-9]{32}$/.test(item.runId ?? '') ||
            !['review', 'review-closed', 'task-result'].includes(item.kind)))) throw unavailable()
      if (['task', 'review', 'cancel', 'stage', 'publish', 'submit'].includes(action) &&
          (!matches(shiftTaskId, value.task?.taskId) || (args.taskId && value.task.taskId !== args.taskId) ||
            (action === 'review' && (value.task.review?.decision !== args.decision ||
              !Number.isSafeInteger(value.task.review.decidedAt) || value.task.review.decidedAt <= 0 ||
              (args.decision === 'reject' ? value.task.status !== 'cancelled' : value.task.status === 'awaiting-review'))) ||
            (action === 'cancel' && value.task.status !== 'cancelled'))) throw unavailable()
      return value
    },
  }
}

export function shiftTasksConfigured(binding) {
  try {
    return !!readRemoteShiftTasks(binding) || existsSync(join(binding.worldRoot, 'state', 'dispatch.sqlite'))
  } catch { return false }
}
