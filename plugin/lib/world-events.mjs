/**
 * lib/world-events.mjs —— 小屋世界的「事件流」（世界操控的最小闭环）
 * ==================================================================
 * 2026-11-12 13:5x 主人：「开优化我们整个虚拟世界，比如世界操控」+「目标是让你真的活在这个世界里面」。
 *
 * 抄 WorldX 的上帝模式，但落到我们的账上：
 *   · WorldX 的 broadcast：往世界/地点注入一条 event_triggered，角色下一次感知能看到；
 *   · 我们这里：写一行 state/world-events.jsonl，cabin-step 的感知读最近几条，
 *     同时写进 world-life 流水（控制台能看到「这条事件让她改了什么」）。
 *   · 不做它那套 SQLite event store —— 我们一条 jsonl 够用，接回记忆库另走 eye_remember。
 *
 * 事件不直接改数值，只进「感知」；数值还是游戏自己结算。这样世界是真在动，但不会两本账。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const defaultRoot = () => process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')

/** 追加一条世界事件。scope: global | 场景 id | 'home'；kind: broadcast | whisper | world。 */
export function addWorldEvent(
  { text, scope = 'global', kind = 'broadcast', by = 'operator', tone = '', at = null } = {},
  { root = defaultRoot(), strict = false } = {},
) {
  const row = {
    at: at || new Date().toISOString(),
    kind,
    scope: String(scope || 'global'),
    text: String(text || '').trim().slice(0, 240),
    tone: String(tone || '').slice(0, 40),
    by: String(by || 'operator'),
  }
  if (!row.text) throw new Error('事件内容不能为空')
  try {
    const state = join(root, 'state')
    mkdirSync(state, { recursive: true })
    appendFileSync(join(state, 'world-events.jsonl'), JSON.stringify(row) + '\n')
  } catch (error) {
    if (strict) throw error
  }
  return row
}

/** 最近的事件（新的在后），可按场景过滤。读不到就空数组。 */
export function recentWorldEvents({ scene = '', limit = 5, withinHours = 12 } = {}, { root = defaultRoot() } = {}) {
  try {
    const file = join(root, 'state', 'world-events.jsonl')
    if (!existsSync(file)) return []
    const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    const since = Date.now() - Number(withinHours || 12) * 3600 * 1000
    const rows = []
    for (const line of lines.slice(-80)) {
      try {
        const r = JSON.parse(line)
        if (!r || !r.text) continue
        if (Date.parse(r.at) && Date.parse(r.at) < since) continue
        if (r.scope !== 'global' && scene && r.scope !== scene && r.scope !== 'home') continue
        rows.push(r)
      } catch { /* skip bad line */ }
    }
    return rows.slice(-limit)
  } catch { return [] }
}
