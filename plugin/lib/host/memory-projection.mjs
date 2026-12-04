import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { legacyMemoryReadable } from '../../kernel/memory-write-lock.mjs'

export function readLegacyMemoryProjection(root) {
  if (!root || !legacyMemoryReadable(root)) return ''
  try { return readFileSync(join(root, 'memory', 'projection.md'), 'utf8').trim() } catch { return '' }
}

/** Add after personal prompt layers; those may still describe the old files. */
export function sharedMemoryInstructions(root) {
  if (!root || legacyMemoryReadable(root)) return ''
  return '\n\n## 本班记忆来源：Mac 的共享记忆\n需要回想事实、数字、原话或更正时，用 `eye_recall`；记录走 `eye_remember`，以工具的确认回执为准。'
    + '按本入口授权范围查阅；摘要查不到私密原文。旧库、卡片、持久索引和 Hindsight 派生页都不是现行事实的依据，不用它们补猜，也不直接改旧库。'
    + '跨会话的任务用获准的班次和交接记录接续；日记、小屋流水或知识文档和共享记忆各有自己的用途。'
}

// A supervised lane may refresh its local preview while still in legacy
// mode. Recheck the fence after the subprocess; it may have changed.
export function refreshLegacyMemoryProjection(root, { pluginDir, cue, limit = 1400, reuseOnError = false }) {
  if (!legacyMemoryReadable(root)) return ''
  try {
    execFileSync('node', [join(pluginDir, 'scripts', 'memory-card.mjs'), '--quiet', '--cue', String(cue ?? '').slice(0, 600)], {
      stdio: 'ignore', timeout: 20_000,
      env: { ...process.env, WORLD_EYE_HOME: root, WORLD_EYE_SESSION: 'door' },
    })
  } catch { if (!reuseOnError) return '' }
  return readLegacyMemoryProjection(root).slice(0, limit)
}
