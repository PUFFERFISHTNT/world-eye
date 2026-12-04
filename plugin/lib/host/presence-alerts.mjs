import { taskAuthority } from '../collab-authority.mjs'
import { listPresenceAlerts, presenceId, readTideAttendant } from './presence-mailbox.mjs'
import { readRemoteShiftTasks } from './presence-task-authority.mjs'

export const presenceAlertsPath = '/api/world-eye/presence/alerts'
const page = 24
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const parseCursor = value => {
  if (value === null) return 0
  if (!/^\d{1,16}$/.test(value)) return NaN
  return Number(value)
}

export async function servePresenceAlerts(req, res, url, { root, send, readBinding }) {
  const fail = (status, error) => send(res, status, { ok: false, error })
  if (req.method !== 'GET') return fail(405, 'read_only')
  const { searchParams: p } = url
  const workspaceId = p.get('workspace'), authority = p.get('authority')
  const mail = parseCursor(p.get('mail')), tasks = parseCursor(p.get('tasks'))
  if (!presenceId.test(workspaceId ?? '') || (authority !== null && !uuid.test(authority)) ||
      !Number.isSafeInteger(mail) || !Number.isSafeInteger(tasks) || (tasks && !authority) ||
      [...p.keys()].some(k => !['workspace', 'mail', 'tasks', 'authority'].includes(k) || p.getAll(k).length !== 1)) {
    return fail(400, 'bad_presence_alert_query')
  }
  try {
    const binding = await readBinding(root)
    const config = binding?.appText && readTideAttendant(binding.worldRoot)
    if (!config?.nativeMode || config.workspaceId !== binding.workspaceId) return fail(404, 'presence_alerts_unconfigured')
    if (workspaceId !== binding.workspaceId) return fail(409, 'presence_workspace_mismatch')
    const mailbox = listPresenceAlerts(binding, mail, page)
    const remote = readRemoteShiftTasks(binding)
    const store = remote ?? taskAuthority(binding.worldRoot)
    const after = authority === store?.authorityId ? tasks : 0
    let dispatch
    if (remote) {
      try { dispatch = await remote.call('alerts', undefined, { after }) }
      catch { dispatch = { cursor: after, more: false, items: [] } }
    } else dispatch = store?.shiftAlerts(workspaceId, after, page)
    return send(res, 200, {
      ok: true, version: 1, workspaceId, authorityId: store?.authorityId ?? null,
      mail: mailbox.cursor, tasks: dispatch?.cursor ?? 0, more: mailbox.more || !!dispatch?.more,
      alerts: [...mailbox.items, ...(dispatch?.items ?? [])],
    })
  } catch {
    return fail(503, 'presence_alerts_unavailable')
  }
}
