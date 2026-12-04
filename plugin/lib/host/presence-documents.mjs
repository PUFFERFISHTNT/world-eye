import { presenceId, presenceKey, presenceTime, withPresenceRun } from './presence-mailbox.mjs'

export const tideDocumentPage = 25
const maxRevisions = 5000
const maxStorage = 96 * 1024 * 1024
const id = value => typeof value === 'string' && presenceId.test(value)
const rev = value => Number.isSafeInteger(value) && value >= 1 && value <= maxRevisions
const text = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
const titleOk = value => text(value) && value.length <= 120 && value.trim() !== '' && !/[\u0001-\u001f\u007f]/.test(value)
const bodyOk = value => text(value) && value.length <= 24_000 && Buffer.byteLength(value) <= 72_000
const exists = db => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tide_document'").get()
const versionFields = 'documentId AS id,runId,revision,at,author,title,body'
const headFields = 'd.id,d.runId,d.revision,v.at,v.author,v.title'

export function validTideDocumentSave(input) {
  return input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).every(k => ['requestId', 'documentId', 'baseRevision', 'title', 'body'].includes(k)) &&
    id(input.requestId) && titleOk(input.title) && bodyOk(input.body) &&
    (input.baseRevision === 0 ? !Object.hasOwn(input, 'documentId') : rev(input.baseRevision) && id(input.documentId))
}

function schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tide_document (
      id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES tide_run(id), revision INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tide_document_run ON tide_document(runId,id);
    CREATE TABLE IF NOT EXISTS tide_document_version (
      documentId TEXT NOT NULL REFERENCES tide_document(id), runId TEXT NOT NULL REFERENCES tide_run(id),
      revision INTEGER NOT NULL, at INTEGER NOT NULL, author TEXT NOT NULL, requestId TEXT NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL, bytes INTEGER NOT NULL,
      PRIMARY KEY(documentId,revision), UNIQUE(runId,author,requestId)
    ) STRICT;
  `)
}

export function queryTideDocuments(binding, runId, actor, { documentId, revision, before, after } = {}) {
  if ((documentId !== undefined && !id(documentId)) || (revision !== undefined && !rev(revision)) ||
      (before !== undefined && !rev(before)) || (after !== undefined && !id(after)) ||
      (documentId === undefined ? revision !== undefined || before !== undefined :
        after !== undefined || (revision !== undefined && before !== undefined))) return null
  return withPresenceRun(binding, runId, actor, false, db => {
    if (!exists(db)) return documentId ? null : { documents: [], next: null }
    if (!documentId) {
      const rows = db.prepare(`SELECT ${headFields} FROM tide_document AS d JOIN tide_document_version AS v
        ON v.documentId=d.id AND v.revision=d.revision WHERE d.runId=? AND d.id>?
        ORDER BY d.id LIMIT ?`).all(runId, after ?? '', tideDocumentPage + 1)
      const documents = rows.slice(0, tideDocumentPage)
      return { documents, next: rows.length > tideDocumentPage ? documents.at(-1).id : null }
    }
    const head = db.prepare('SELECT revision FROM tide_document WHERE runId=? AND id=?').get(runId, documentId)
    if (!head) return null
    if (revision !== undefined) {
      const document = db.prepare(`SELECT ${versionFields} FROM tide_document_version
        WHERE documentId=? AND revision=?`).get(documentId, revision)
      return document ? { document, headRevision: head.revision } : null
    }
    const document = db.prepare(`SELECT ${versionFields} FROM tide_document_version
      WHERE documentId=? AND revision=?`).get(documentId, head.revision)
    const rows = db.prepare(`SELECT revision,at,author,title FROM tide_document_version
      WHERE documentId=? AND revision<? ORDER BY revision DESC LIMIT ?`)
      .all(documentId, before ?? maxRevisions + 1, tideDocumentPage + 1)
    const versions = rows.slice(0, tideDocumentPage)
    return { document, versions, next: rows.length > tideDocumentPage ? versions.at(-1).revision : null }
  })
}

export function saveTideDocument(binding, runId, actor, input, now = Date.now()) {
  if (!validTideDocumentSave(input) || !presenceTime(now)) return { error: 'invalid' }
  const author = actor === 'owner' ? 'owner' : 'persona'
  const { baseRevision, title, body, requestId } = input
  const documentId = input.documentId ?? presenceKey(binding.workspaceId, 'document', JSON.stringify([runId, author, requestId]))
  return withPresenceRun(binding, runId, actor, true, db => {
    if (!exists(db)) schema(db)
    const previous = db.prepare(`SELECT ${versionFields} FROM tide_document_version
      WHERE runId=? AND author=? AND requestId=?`).get(runId, author, requestId)
    if (previous) return previous.id === documentId && previous.revision === baseRevision + 1 &&
      previous.title === title && previous.body === body
      ? { document: previous, replay: true } : { error: 'request_conflict' }
    if (baseRevision) {
      const head = db.prepare('SELECT revision FROM tide_document WHERE runId=? AND id=?').get(runId, documentId)
      if (!head) return { error: 'not_found' }
      if (head.revision !== baseRevision) return { error: 'version_conflict', currentRevision: head.revision }
    }
    const bytes = Buffer.byteLength(title) + Buffer.byteLength(body)
    const usage = db.prepare('SELECT COUNT(*) AS revisions, COALESCE(SUM(bytes),0) AS bytes FROM tide_document_version').get()
    if (usage.revisions >= maxRevisions || bytes + usage.bytes > maxStorage) return { error: 'storage_full' }
    const revision = baseRevision + 1
    if (baseRevision) db.prepare('UPDATE tide_document SET revision=? WHERE id=?').run(revision, documentId)
    else db.prepare('INSERT INTO tide_document VALUES(?,?,?)').run(documentId, runId, revision)
    db.prepare('INSERT INTO tide_document_version VALUES(?,?,?,?,?,?,?,?,?)')
      .run(documentId, runId, revision, now, author, requestId, title, body, bytes)
    return { document: { id: documentId, runId, revision, at: now, author, title, body }, replay: false }
  }) ?? { error: 'not_found' }
}
