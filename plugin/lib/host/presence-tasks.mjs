import { createHash } from 'node:crypto'
import { taskAuthority } from '../collab-authority.mjs'
import { readTaskJson } from '../collab-task-http.mjs'
import { authorityIdPattern, shiftTaskId, shiftTargets, submitShiftTask, validShiftTarget } from '../collab-shift-task-http.mjs'
import { presenceId, presenceKey, presenceRunState, readTideAttendant, withPresenceRun } from './presence-mailbox.mjs'
import { readRemoteShiftTasks } from './presence-task-authority.mjs'

export const presenceTasksPath = '/api/world-eye/presence/tasks'
const id = value => typeof value === 'string' && presenceId.test(value)
const taskId = value => typeof value === 'string' && shiftTaskId.test(value)
const uuid = value => typeof value === 'string' && authorityIdPattern.test(value)

async function remoteModelTask(remote, binding, runId, attempt, action, args) {
  const check = (write, fn) => withPresenceRun(binding, runId, { attempt }, write, fn)
  try {
    if (action === 'list') return check(false, () => true) ? await remote.call('list', runId) : null
    const fingerprint = createHash('sha256').update(JSON.stringify(args)).digest('hex')
    const prepared = check(true, db => {
      db.exec(`CREATE TABLE IF NOT EXISTS tide_task_intent (
        id TEXT PRIMARY KEY, runId TEXT NOT NULL, authorityId TEXT NOT NULL,
        attempt TEXT NOT NULL, fingerprint TEXT NOT NULL, taskId TEXT
      ) STRICT`)
      const old = db.prepare('SELECT * FROM tide_task_intent WHERE id=?').get(args.idempotencyKey)
      if (old) return old.attempt === attempt && old.authorityId === remote.authorityId && old.fingerprint === fingerprint
        ? true : { error: 'IDEMPOTENCY_CONFLICT' }
      if (db.prepare('SELECT COUNT(*) AS count FROM tide_task_intent WHERE runId=?').get(runId).count >= 50)
        return { error: 'SHIFT_TASK_LIMIT' }
      db.prepare('INSERT INTO tide_task_intent VALUES(?,?,?,?,?,NULL)')
        .run(args.idempotencyKey, runId, remote.authorityId, attempt, fingerprint)
      return true
    })
    if (prepared !== true) return prepared
    const draft = await remote.call('stage', runId, args)
    const draftReview = draft.task.review
    if (typeof draft.created !== 'boolean' || draft.task.targetNodeId !== args.target ||
        draft.task.prompt !== args.title.trim() ||
        draftReview?.reason !== args.reason.trim() || draftReview?.platform !== args.platform ||
        (args.recipe ? draftReview.recipe !== args.recipe : draftReview.message !== args.message)) {
      return { error: 'DISPATCH_UNAVAILABLE' }
    }
    // Staged VPS work cannot be listed, approved or claimed. Publish only
    // after the same attempt records admission; no network I/O under SQLite.
    const admitted = check(true, db => !!db.prepare(`UPDATE tide_task_intent SET taskId=?
      WHERE id=? AND runId=? AND authorityId=? AND attempt=? AND fingerprint=? AND (taskId IS NULL OR taskId=?)`)
      .run(draft.task.taskId, args.idempotencyKey, runId, remote.authorityId, attempt, fingerprint, draft.task.taskId).changes)
    if (!admitted) return { error: 'SHIFT_CLOSED' }
    const published = await remote.call('publish', runId, { taskId: draft.task.taskId })
    return { task: published.task, created: draft.created }
  } catch (error) {
    if (error.status) return { error: error.code }
    throw error
  }
}

export function modelShiftTasks(binding, runId, attempt, input) {
  if (!binding.nativeMode || !['list', 'propose'].includes(input?.action)) return null
  const propose = input.action === 'propose'
  let args
  if (propose) {
    if (typeof input.operationId !== 'string' || !input.operationId.trim() || input.operationId.length > 100 ||
        typeof input.reason !== 'string' || !validShiftTarget(input)) return { error: 'BAD_SHIFT_DISPATCH' }
    const { target, title, platform, generation, reason, recipe, message } = input
    args = { target, title, platform, generation, reason, ...(recipe ? { recipe } : { message }),
      idempotencyKey: presenceKey(binding.workspaceId, 'dispatch-op', JSON.stringify([runId, input.operationId])) }
  }
  const remote = readRemoteShiftTasks(binding)
  if (remote) return remoteModelTask(remote, binding, runId, attempt, propose ? 'propose' : 'list', args)
  return withPresenceRun(binding, runId, { attempt }, propose, () => {
    const authority = taskAuthority(binding.worldRoot)
    if (!authority) return { error: 'DISPATCH_DISABLED' }
    const scope = { workspaceId: binding.workspaceId, runId }
    if (!propose) return { targets: shiftTargets(authority), tasks: authority.shiftTasks(scope) }
    try {
      return submitShiftTask(authority, scope, args, { reviewReason: args.reason })
    } catch (error) {
      if (error.status) return { error: error.code }
      throw error
    }
  })
}

export async function servePresenceTasks(req, res, url, { root, send, readBinding }) {
  const reject = (status, error) => send(res, status, { ok: false, error })
  if (!['GET', 'POST'].includes(req.method)) return reject(405, 'METHOD_NOT_ALLOWED')
  try {
    const params = url.searchParams
    const workspaceId = params.get('workspace'), runId = params.get('run')
    const authorityId = params.get('authority'), artifactId = params.get('artifact')
    const selectedTask = params.get('task')
    if ([...params.keys()].some(key => !['workspace', 'run', 'authority', 'artifact', 'task'].includes(key) ||
        params.getAll(key).length !== 1) || !id(workspaceId) || !id(runId) ||
        (authorityId !== null && !uuid(authorityId)) ||
        (artifactId !== null && !(taskId(artifactId) && req.method === 'GET' && authorityId)) ||
        (selectedTask !== null && !(taskId(selectedTask) && req.method === 'GET' && authorityId && artifactId === null)) ||
        (req.method === 'POST' && (!authorityId || !/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? '')))) {
      return reject(400, 'BAD_SHIFT_DISPATCH')
    }
    const input = req.method === 'POST' ? await readTaskJson(req) : null
    const binding = await readBinding(root)
    const current = binding?.appText && readTideAttendant(binding.worldRoot)
    if (!current?.nativeMode || current.workspaceId !== binding.workspaceId) return reject(404, 'DISPATCH_DISABLED')
    if (binding.workspaceId !== workspaceId || !presenceRunState(binding, runId)) return reject(404, 'SHIFT_NOT_FOUND')
    const scope = { workspaceId, runId }
    const remote = readRemoteShiftTasks(binding, root)
    const authority = remote ?? taskAuthority(binding.worldRoot)
    if (!authority) return reject(404, 'DISPATCH_DISABLED')
    if (authorityId !== null && authority.authorityId !== authorityId) return reject(409, 'WRONG_AUTHORITY')
    const ok = (status, value) => send(res, status, {
      ok: true, version: 1, ...scope, authorityId: authority.authorityId, ...value,
    })

    if (req.method === 'GET') {
      if (artifactId) {
        const { bytes } = remote ? await remote.call('artifact', runId, { taskId: artifactId }) : authority.artifact(artifactId, scope)
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length,
          'content-disposition': 'attachment', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        return res.end(bytes)
      }
      if (selectedTask) {
        const task = remote ? (await remote.call('task', runId, { taskId: selectedTask })).task : authority.shiftTask(selectedTask, scope)
        return task ? ok(200, { task }) : reject(404, 'TASK_NOT_FOUND')
      }
      const value = remote ? await remote.call('list', runId) : { tasks: authority.shiftTasks(scope), targets: shiftTargets(authority) }
      return ok(200, { tasks: value.tasks, targets: value.targets })
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return reject(400, 'BAD_SHIFT_DISPATCH')
    if (input.action === 'cancel' && Object.keys(input).length === 2 && taskId(input.taskId)) {
      const task = remote ? (await remote.call('cancel', runId, { taskId: input.taskId })).task
        : authority.cancel(input.taskId, { shift: scope })
      return ok(200, { task })
    }
    if (input.action === 'review') {
      if (Object.keys(input).length !== 3 || !taskId(input.taskId) ||
          !['approve', 'reject'].includes(input.decision)) return reject(400, 'BAD_TASK_REVIEW')
      const task = remote ? (await remote.call('review', runId, { taskId: input.taskId, decision: input.decision })).task
        : authority.reviewShiftTask(input.taskId, scope, input.decision)
      return ok(200, { task })
    }
    if (input.action !== 'submit' || Object.keys(input).some(key => !['action', 'idempotencyKey', 'target',
      'platform', 'generation', 'title', 'message', 'recipe'].includes(key)) || !validShiftTarget(input))
      return reject(400, 'BAD_SHIFT_DISPATCH')
    const { action, ...args } = input
    const { created, task } = remote ? await remote.call('submit', runId, args) : submitShiftTask(authority, scope, args)
    return ok(created ? 201 : 200, { task })
  } catch (error) {
    return error.status ? reject(error.status, error.code) : reject(503, 'DISPATCH_UNAVAILABLE')
  }
}
