import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  listPresenceMessages, listPresenceRuns, findPresenceMessage, presenceId as opaqueId, presenceContent,
  presenceTime as validTime, readTideAttendant, tideAttendantState, savePresenceMessage,
  presenceRunState, requestPresenceStop, readPresenceAttachment,
} from './presence-mailbox.mjs'
import { decodeTideFiles, tideFileBytes } from './presence-attachments.mjs'
import { queryTideDocuments, saveTideDocument, validTideDocumentSave } from './presence-documents.mjs'
import { shiftTasksConfigured } from './presence-task-authority.mjs'

export const presenceHistoryPath = '/api/world-eye/presence/history'
export const presenceMessagesPath = '/api/world-eye/presence/messages'
export const presenceStopPath = '/api/world-eye/presence/stop'
export const presenceAttachmentPath = '/api/world-eye/presence/attachment'
export const presenceDocumentsPath = '/api/world-eye/presence/documents'
const pageSize = 30
const fileProfile = 'application/json; profile=world-eye-tide-files-v1'

export async function readPresenceBinding(root) {
  let file
  try {
    file = await open(join(root, 'state', 'presence-history.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stats = await file.stat()
    if (!stats.isFile() || stats.size > 4096 ||
        (process.getuid && (stats.uid !== process.getuid() || (stats.mode & 0o077)))) {
      throw new Error('unsafe_presence_binding')
    }
    const binding = JSON.parse(await file.readFile('utf8'))
    if (binding?.version !== 1 || typeof binding.workspaceId !== 'string' || !opaqueId.test(binding.workspaceId) ||
        typeof binding.worldRoot !== 'string' || !isAbsolute(binding.worldRoot)) {
      throw new Error('bad_presence_binding')
    }
    // Retain the workspace and native records when upgrading an older binding.
    // Do not read third-party archives or project legacy channel indexes.
    return { workspaceId: binding.workspaceId, worldRoot: binding.worldRoot, appText: binding.appText === true }
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  } finally { await file?.close() }
}

export async function servePresenceHistory(req, res, url, { root, send }) {
  if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'read_only' })
  const params = url.searchParams
  const view = params.get('view') ?? 'messages'
  const run = params.get('run')
  const entry = params.get('entry')
  const rawBefore = params.get('before')
  const cursor = rawBefore === null ? null : /^(\d{1,16})\.([a-f0-9]{32})$/.exec(rawBefore)
  if ([...params.keys()].some(k => !['view', 'before', 'run', 'entry'].includes(k) || params.getAll(k).length !== 1) ||
      !['messages', 'runs'].includes(view) || (run !== null && (!opaqueId.test(run) || view !== 'messages')) ||
      (entry !== null && (!opaqueId.test(entry) || run === null || rawBefore !== null)) ||
      (rawBefore !== null && (!cursor || !validTime(Number(cursor[1]))))) {
    return send(res, 400, { ok: false, error: 'invalid_history_query' })
  }
  try {
    const binding = await readPresenceBinding(root)
    if (!binding) return send(res, 404, { ok: false, error: 'presence_history_unconfigured' })
    const before = cursor ? { at: Number(cursor[1]), id: cursor[2] } : null
    const selected = entry === null ? null : findPresenceMessage(binding, run, entry)
    if (entry !== null && !selected) return send(res, 404, { ok: false, error: 'presence_entry_not_found' })
    const entries = selected ? [selected]
      : view === 'messages' ? listPresenceMessages(binding, { before, run }) : listPresenceRuns(binding, before)
    const fileAware = req.headers.accept === fileProfile
    const page = entries.slice(0, pageSize).map(entry => {
      if (fileAware || !entry.attachments) return entry
      // A previously installed App can still open a workbench that now has
      // file-only messages. Keep its text schema valid until it is upgraded.
      const { attachments, ...legacy } = entry
      return { ...legacy, text: legacy.text || '📎 附件' }
    })
    const next = entries.length > pageSize ? page.at(-1) : null
    const attendant = tideAttendantState(binding)
    const active = attendant?.active ? presenceRunState(binding, attendant.active.id) : null
    const shift = run ? presenceRunState(binding, run) : null
    const native = readTideAttendant(binding.worldRoot)
    const appDocuments = binding.appText && native?.workspaceId === binding.workspaceId && native.nativeMode && !!shift
    const appTasks = appDocuments && shiftTasksConfigured(binding)
    if (attendant?.active && active?.endedAt) delete attendant.active
    if (attendant?.active && active && !active.endedAt) {
      attendant.active.status = active.status
      attendant.active.canStop = true
    }
    return send(res, 200, { ok: true, version: 1, workspaceId: binding.workspaceId, nativeRecords: true, entries: page,
      runArchive: true, ...(shift ? { shift } : {}), ...(attendant ? { appText: true, targetedText: true, attendant } : {}),
      ...(attendant && native?.nativeMode ? { appFiles: true } : {}), ...(appDocuments ? { appDocuments: true } : {}),
      ...(appTasks ? { appTasks: true } : {}),
      next: next ? `${next.at}.${next.id}` : null })
  } catch {
    return send(res, 503, { ok: false, error: 'presence_history_unavailable' })
  }
}

async function readInput(req, max) {
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > max) {
      req.resume()
      return { large: true }
    }
    chunks.push(chunk)
  }
  try { return { input: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) } } catch {
    return {}
  }
}

const isJson = req => /^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? '')

export async function servePresenceStop(req, res, url, { root, send }) {
  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method_not_allowed' })
  if (url.searchParams.size || !isJson(req)) return send(res, 400, { ok: false, error: 'bad_presence_stop' })
  try {
    const binding = await readPresenceBinding(root)
    if (!binding?.appText) return send(res, 404, { ok: false, error: 'presence_send_unconfigured' })
    const { input } = await readInput(req, 2048)
    if (!input || Object.keys(input).length !== 2 || [input.workspaceId, input.runId].some(id =>
      typeof id !== 'string' || !opaqueId.test(id))) return send(res, 400, { ok: false, error: 'bad_presence_stop' })
    if (input.workspaceId !== binding.workspaceId) return send(res, 409, { ok: false, error: 'presence_workspace_mismatch' })
    const previous = presenceRunState(binding, input.runId)
    const active = tideAttendantState(binding)?.active
    const shift = ['stop_requested', 'stopped'].includes(previous?.status) ? previous
      : active?.id === input.runId ? requestPresenceStop(binding, input.runId) : null
    if (!shift) return send(res, 409, { ok: false, error: 'presence_shift_closed' })
    return send(res, shift.status === 'stopped' ? 200 : 202, { ok: true, version: 1, workspaceId: binding.workspaceId, shift })
  } catch {
    return send(res, 503, { ok: false, error: 'presence_stop_unavailable' })
  }
}

export async function servePresenceMessages(req, res, url, { root, send }) {
  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method_not_allowed' })
  if (url.searchParams.size || !isJson(req)) {
    return send(res, 400, { ok: false, error: 'bad_presence_message' })
  }
  try {
    const binding = await readPresenceBinding(root)
    if (binding?.appText !== true) return send(res, 404, { ok: false, error: 'presence_send_unconfigured' })
    const attendant = readTideAttendant(binding.worldRoot)
    const { input, large } = await readInput(req, 52_000 +
      (attendant?.nativeMode ? 4096 + Math.ceil(tideFileBytes / 3) * 4 : 0))
    if (large) return send(res, 413, { ok: false, error: 'presence_message_too_large' })
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(k => !['id', 'workspaceId', 'text', 'targetRun', 'replyTo', 'attachments'].includes(k)) ||
        typeof input.id !== 'string' || !opaqueId.test(input.id) ||
        typeof input.workspaceId !== 'string' || !opaqueId.test(input.workspaceId) ||
        ['targetRun', 'replyTo'].some(key => Object.hasOwn(input, key) &&
          (typeof input[key] !== 'string' || !opaqueId.test(input[key])))) {
      return send(res, 400, { ok: false, error: 'bad_presence_message' })
    }
    if (input.workspaceId !== binding.workspaceId) return send(res, 409, { ok: false, error: 'presence_workspace_mismatch' })
    if (attendant?.workspaceId !== binding.workspaceId) {
      return send(res, 503, { ok: false, error: 'presence_attendant_unavailable' })
    }
    const attachments = Object.hasOwn(input, 'attachments') ? decodeTideFiles(input.attachments) : []
    if (!attachments || !presenceContent(input.text, attachments))
      return send(res, 400, { ok: false, error: 'bad_presence_message' })
    const result = savePresenceMessage({ ...binding, nativeMode: attendant.nativeMode }, { ...input, attachments }, Date.now(), {
      availability: () => tideAttendantState(binding),
    })
    if (result.unavailable) return send(res, 503, { ok: false, error: 'presence_attendant_unavailable' })
    if (result.runClosed) return send(res, 409, { ok: false, error: 'presence_shift_closed' })
    if (result.badQuote) return send(res, 409, { ok: false, error: 'presence_quote_unavailable' })
    if (result.conflict) return send(res, 409, { ok: false, error: 'presence_message_id_conflict' })
    if (result.full) return send(res, 429, { ok: false, error: 'presence_queue_full' })
    if (result.filesFull) return send(res, 507, { ok: false, error: 'presence_attachment_storage_full' })
    if (result.filesUnsupported) return send(res, 404, { ok: false, error: 'presence_attachment_unconfigured' })
    return send(res, result.replay ? 200 : 202, {
      ok: true, version: 1, workspaceId: binding.workspaceId, entry: result.entry,
    })
  } catch {
    return send(res, 503, { ok: false, error: 'presence_send_unavailable' })
  }
}

export async function servePresenceAttachment(req, res, url, { root, send }) {
  if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'read_only' })
  const params = url.searchParams
  const workspace = params.get('workspace'), id = params.get('id'), message = params.get('message'), run = params.get('run')
  if ([...params.keys()].some(k => !['workspace', 'id', 'message', 'run'].includes(k) || params.getAll(k).length !== 1) ||
      ![workspace, id, message].every(value => value !== null && opaqueId.test(value)) || (run !== null && !opaqueId.test(run))) {
    return send(res, 400, { ok: false, error: 'bad_presence_attachment' })
  }
  try {
    const binding = await readPresenceBinding(root)
    const file = binding?.workspaceId === workspace && readPresenceAttachment(binding, { messageId: message, fileId: id, run })
    if (!file) return send(res, 404, { ok: false, error: 'presence_attachment_not_found' })
    res.writeHead(200, {
      'content-type': 'application/octet-stream', 'content-length': file.size,
      'content-disposition': 'attachment', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    })
    return res.end(file.bytes)
  } catch {
    return send(res, 503, { ok: false, error: 'presence_attachment_unavailable' })
  }
}

const wireId = value => typeof value === 'string' && opaqueId.test(value)
const wireRevision = value => value !== null && /^[1-9][0-9]{0,3}$/.test(value) && Number(value) <= 5000

export async function servePresenceDocuments(req, res, url, { root, send }) {
  const reject = (status, error) => send(res, status, { ok: false, error: `presence_document_${error}` })
  if (req.method !== 'GET' && req.method !== 'POST') return reject(405, 'method_not_allowed')
  try {
    const binding = await readPresenceBinding(root)
    const config = binding?.appText && readTideAttendant(binding.worldRoot)
    if (!config?.nativeMode || config.workspaceId !== binding.workspaceId) return reject(404, 'unconfigured')
    const ok = (status, runId, result) => send(res, status, { ok: true, version: 1, workspaceId: binding.workspaceId, runId, ...result })
    if (req.method === 'GET') {
      const params = url.searchParams
      const workspace = params.get('workspace'), run = params.get('run'), documentId = params.get('document')
      const revision = params.get('revision'), before = params.get('before'), after = params.get('after')
      if ([...params.keys()].some(k => !['workspace', 'run', 'document', 'revision', 'before', 'after'].includes(k) ||
          params.getAll(k).length !== 1) || !wireId(workspace) || !wireId(run) ||
          (documentId !== null && !wireId(documentId)) || (revision !== null && !wireRevision(revision)) ||
          (before !== null && !wireRevision(before)) || (after !== null && !wireId(after)) ||
          (documentId === null ? (revision !== null || before !== null) :
            (after !== null || (revision !== null && before !== null)))) return reject(400, 'invalid')
      if (workspace !== binding.workspaceId) return reject(409, 'workspace_mismatch')
      const result = queryTideDocuments(binding, run, 'owner', {
        documentId: documentId ?? undefined, revision: revision === null ? undefined : Number(revision),
        before: before === null ? undefined : Number(before), after: after ?? undefined,
      })
      return result ? ok(200, run, result) : reject(404, 'not_found')
    }
    if (url.searchParams.size || !isJson(req)) return reject(400, 'invalid')
    // JSON may escape each 16-bit code unit into six ASCII bytes.
    const { input, large } = await readInput(req, 150_000)
    if (large) return reject(413, 'too_large')
    if (!input || typeof input !== 'object' || Array.isArray(input)) return reject(400, 'invalid')
    const { workspaceId, runId, ...document } = input
    if (!wireId(workspaceId) || !wireId(runId) || !validTideDocumentSave(document)) return reject(400, 'invalid')
    if (workspaceId !== binding.workspaceId) return reject(409, 'workspace_mismatch')
    const current = readTideAttendant(binding.worldRoot)
    if (!current?.nativeMode || current.workspaceId !== workspaceId) return reject(404, 'unconfigured')
    const result = saveTideDocument(binding, runId, 'owner', document)
    switch (result.error) {
      case 'version_conflict': return send(res, 409, { ok: false, error: 'presence_document_version_conflict',
        currentRevision: result.currentRevision })
      case 'request_conflict': return reject(409, 'request_conflict')
      case 'not_found': return reject(404, 'not_found')
      case 'storage_full': return reject(507, 'storage_full')
      case 'invalid': return reject(400, 'invalid')
      default: return ok(result.replay ? 200 : 201, runId, { document: result.document })
    }
  } catch { return reject(503, 'unavailable') }
}
