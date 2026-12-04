import {
  presenceHistoryPath, presenceMessagesPath, presenceStopPath, presenceAttachmentPath, presenceDocumentsPath,
  readPresenceBinding, servePresenceHistory, servePresenceMessages, servePresenceStop, servePresenceAttachment,
  servePresenceDocuments,
} from './presence-history.mjs'
import { presenceTasksPath, servePresenceTasks } from './presence-tasks.mjs'
import { presenceAlertsPath, servePresenceAlerts } from './presence-alerts.mjs'

const endpoints = new Map([
  [presenceHistoryPath, servePresenceHistory],
  [presenceMessagesPath, servePresenceMessages],
  [presenceStopPath, servePresenceStop],
  [presenceAttachmentPath, servePresenceAttachment],
  [presenceDocumentsPath, servePresenceDocuments],
  [presenceTasksPath, servePresenceTasks],
  [presenceAlertsPath, servePresenceAlerts],
])

// Attach behind the host's authenticated adapter. This module owns workbench
// routes and data binding; importing it does not start a listener or a shift.
export function createPresenceRoutes({ root, send }) {
  const ports = { root, send, readBinding: readPresenceBinding }
  return {
    match(path) { return endpoints.has(path) },
    handle(req, res, url) { return endpoints.get(url.pathname)(req, res, url, ports) },
  }
}
