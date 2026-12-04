#!/usr/bin/env node
/** Inventory a pinned legacy memory snapshot without printing record contents. */
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { repo: { type: 'string' }, commit: { type: 'string' } } })
const { repo, commit } = values
if (!repo || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit || '')) {
  console.error('用法：audit-memory-migration.mjs --repo <路径> --commit <完整提交 ID>')
  process.exit(2)
}
const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' }
for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key]
const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
  encoding: 'utf8', maxBuffer: 96 * 1024 * 1024, timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env,
})
try {
  if (git('cat-file', '-t', commit).trim() !== 'commit') throw Error('快照不是 Git 提交')
  const hot = 'memory/records.jsonl'
  const files = git('ls-tree', '-r', '--name-only', commit, '--', 'memory/').split('\n')
  const archive = files.filter((name) => /^memory\/archive\/records-\d{4}-\d{2}\.jsonl$/.test(name)).sort()
  if (!files.includes(hot)) throw Error('快照缺少热记忆文件')
  const counts = {
    commit, hot: 0, archived: 0, archiveFiles: archive.length,
    malformed: 0, invalidIdentity: 0, duplicateIds: 0, invalidTime: 0,
    private: 0, public: 0, missingVisibility: 0, unknownVisibility: 0,
    indexedSummaries: 0, recordsWithFactKey: 0, multiParentCorrections: 0,
    explicitReplacements: 0, danglingReplacementTargets: 0, implicitReplacements: 0,
  }
  const seen = new Set()
  const explicit = new Set()
  const membersByKey = new Map()
  for (const path of [hot, ...archive]) {
    for (const line of git('cat-file', 'blob', `${commit}:${path}`).split('\n')) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch { counts.malformed++; continue }
      if (!row || typeof row !== 'object' || Array.isArray(row)) { counts.malformed++; continue }
      counts[path === hot ? 'hot' : 'archived']++
      if (typeof row.id !== 'string' || !row.id || row.id !== row.id.trim()) {
        counts.invalidIdentity++
      } else if (seen.has(row.id)) {
        counts.duplicateIds++
      } else {
        seen.add(row.id)
      }
      const ms = Date.parse(row.ts)
      if (!Number.isFinite(ms)) counts.invalidTime++
      if (row.visibility === 'public' || row.visibility === 'private') counts[row.visibility]++
      else if (row.visibility == null) counts.missingVisibility++
      else counts.unknownVisibility++
      // Legacy dream summaries remain evidence but cannot supersede facts.
      if (row.consolidation) { counts.indexedSummaries++; continue }
      const prior = new Set(String(row.supersedes || '').split(',').map((id) => id.trim()).filter(Boolean))
      if (prior.size > 1) counts.multiParentCorrections++
      for (const id of prior) explicit.add(id)
      if (typeof row.factKey === 'string' && row.factKey && typeof row.id === 'string') {
        counts.recordsWithFactKey++
        let versions = membersByKey.get(row.factKey)
        if (!versions) membersByKey.set(row.factKey, versions = [])
        versions.push({ id: row.id, ts: ms || 0 })
      }
    }
  }
  counts.explicitReplacements = [...explicit].filter((id) => seen.has(id)).length
  counts.danglingReplacementTargets = explicit.size - counts.explicitReplacements
  const implicit = new Set()
  for (const versions of membersByKey.values()) {
    const newest = versions.reduce((winner, item) => item.ts > winner.ts ? item : winner)
    for (const item of versions) if (item.id !== newest.id && !explicit.has(item.id)) implicit.add(item.id)
  }
  counts.implicitReplacements = implicit.size
  console.log(JSON.stringify(counts, null, 2))
} catch {
  console.error('无法读取指定的固定记忆快照；未执行写入')
  process.exitCode = 1
}
