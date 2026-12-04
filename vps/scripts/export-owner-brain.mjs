#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

const [gitDir, file] = process.argv.slice(2)
if (!gitDir?.startsWith('/') || !file?.startsWith('/')) throw new Error('absolute git dir and output path required')
const git = (...args) => execFileSync('git', ['--git-dir=' + gitDir, ...args], {
  encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 12000, stdio: ['ignore', 'pipe', 'ignore'],
})
const revision = git('rev-parse', 'refs/heads/main').trim()
if (!/^[a-f0-9]{40,64}$/.test(revision)) throw new Error('invalid shared main revision')
const raw = git('show', revision + ':memory/records.jsonl')
const recent = []
const records = raw.split('\n').filter(row => row.trim())
for (let index = records.length - 1; index >= 0 && recent.length < 20; index--) {
  try {
    const r = JSON.parse(records[index])
    if (typeof r?.gist === 'string' && r.gist.trim()) {
      recent.push({
        at: typeof r.ts === 'string' ? r.ts.slice(0, 40) : '',
        kind: typeof r.kind === 'string' ? r.kind.slice(0, 32) : '',
        gist: r.gist.trim().slice(0, 160),
      })
    }
  } catch { /* malformed history stays in the source, without exposing it in the UI */ }
}
const tmp = file + '.' + randomUUID() + '.tmp'
try {
  const fd = openSync(tmp, 'wx', 0o640)
  try {
    writeFileSync(fd, JSON.stringify({ observedAt: Date.now(), revision, count: records.length, recent }) + '\n')
    fsyncSync(fd)
  } finally { closeSync(fd) }
  renameSync(tmp, file)
} finally {
  try { unlinkSync(tmp) } catch (error) { if (error.code !== 'ENOENT') throw error }
}
