#!/usr/bin/env node
import { constants } from 'node:fs'
import { lstat, open, realpath, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readLegacySource } from '../kernel/hub/migrate-memory.mjs'
import { captureLegacyCheckout, reconcileLegacyMemory } from '../kernel/hub/reconcile-memory.mjs'

const abort = code => { throw Object.assign(new Error(code), { code }) }
const MAX_CAPTURE = 148 * 1024 * 1024 // Bounded allowance for JSON escaping exact source bytes.
const ownedPrivate = stat => process.platform === 'win32' || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0)

async function readPrivate(path) {
  if (typeof path !== 'string' || path === '-') abort('BAD_CAPTURE_PATH')
  const entry = await lstat(path)
  if (!entry.isFile() || !ownedPrivate(entry) || entry.size > MAX_CAPTURE) abort('NOT_PRIVATE_CAPTURE_FILE')
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || !ownedPrivate(stat) || stat.size > MAX_CAPTURE) abort('NOT_PRIVATE_CAPTURE_FILE')
    const result = JSON.parse(await fd.readFile('utf8'))
    const now = await fd.stat()
    if (now.size !== stat.size || now.mtimeMs !== stat.mtimeMs || now.ctimeMs !== stat.ctimeMs) abort('CAPTURE_CHANGED')
    return result
  } finally { await fd.close() }
}

async function savePrivate(path, data) {
  if (!path || path === '-') abort('PRIVATE_OUTPUT_REQUIRED')
  const directory = dirname(resolve(path))
  const stat = await lstat(directory)
  if (!stat.isDirectory() || !ownedPrivate(stat) || await realpath(directory) !== directory) abort('NOT_PRIVATE_OUTPUT_DIRECTORY')
  const fd = await open(path, 'wx', 0o600)
  try {
    try { await fd.writeFile(JSON.stringify(data) + '\n', 'utf8'); await fd.sync() }
    finally { await fd.close() }
  } catch (error) {
    await unlink(path).catch(() => {})
    throw error
  }
}

async function main() {
  const command = process.argv[2]
  const args = process.argv.slice(3)
  if (command === 'capture') {
    const { values: { root, device, out } } = parseArgs({ args,
      options: { root: { type: 'string' }, device: { type: 'string' }, out: { type: 'string' } } })
    if (!root || !device || !out) abort('USAGE')
    const { source, ...summary } = await captureLegacyCheckout(root, device)
    await savePrivate(out, { source, ...summary })
    return summary
  }
  if (command === 'compare') {
    const { values: { repo, baseline, require: required = [], source: paths = [], out } } = parseArgs({ args,
      options: { repo: { type: 'string' }, baseline: { type: 'string' }, require: { type: 'string', multiple: true },
        source: { type: 'string', multiple: true }, out: { type: 'string' } } })
    if (!repo || !baseline || !required.length || required.length > 8 || paths.length > required.length) abort('USAGE')
    const source = await readLegacySource(repo, baseline)
    const captures = []
    for (const path of paths) captures.push(await readPrivate(path))
    const report = reconcileLegacyMemory(source, captures, required)
    if (out) await savePrivate(out, report)
    return report.summary
  }
  abort('USAGE')
}

try { console.log(JSON.stringify(await main(), null, 2)) }
catch (error) {
  // Paths, original memory, malformed JSON excerpts and actual record IDs are private.
  console.error(`Memory reconciliation: ${/^[A-Z_]+$/.test(error?.code ?? '') ? error.code : 'FAILED'}`)
  if (error?.code === 'USAGE') console.error('capture --root REPO --device LABEL --out PRIVATE_FILE | compare --repo REPO --baseline COMMIT --require LABEL ... --source PRIVATE_FILE ... [--out PRIVATE_REPORT]')
  process.exitCode = 1
}
