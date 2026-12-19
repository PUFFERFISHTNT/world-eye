/**
 * lib/session-persona.mjs —— 「会话人格按钮」（输入框右边那颗）的开关状态
 * ============================================================================
 * 2026-12-19 04:3x 主人：「插件设置页面里面加一个按钮，如果开启就默认一直开启人格按钮
 *   对于任何会话，就是那个汐的按钮，当然这个可以重命名，根据人格的名字」
 *
 * 三件事（照世界之眼原版 lib/host/persona-sessions.mjs 同一套语义，键名兼容）：
 *   · 默认：每个会话自己点（state/persona-sessions/<sha256(sessionId)>.on 存在 = 开）
 *   · config app.personaDefault=true：所有普通会话默认开；哪一个被点关 → 写一份 .off，只关它
 *   · 按钮文字 = 人格设置里的命名（config.persona.name / 人格卡「我叫**汐**」），
 *     不另设一套名字（主人 2026-12-19：「按钮名字和人格设置里面的命名相同」）。
 * ============================================================================
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const PERSONA_SESSIONS_DIR = ['state', 'persona-sessions']

export const validSessionId = (id) => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(id)

const keyOf = (id) => createHash('sha256').update(id).digest('hex')

export function personaSessionFile(dir, id, ext) { return join(dir, keyOf(id) + ext) }

/** 全局「默认所有会话都开」：config.app.personaDefault === true */
export const personaDefaultOn = (cfg) => cfg?.app?.personaDefault === true

/** 按钮文字 = 人格设置里的名字：config.persona.name 优先，其次人格卡「我叫**名字**」，再其次 identity.name */
export function personaLabelFrom({ cfg, loadPrompt } = {}) {
  const named = String(cfg?.persona?.name || '').trim()
  if (named) return named.slice(0, 24)
  try {
    const txt = String(loadPrompt?.('persona-core.md') || '')
    const m = txt.match(/我叫\s*\*\*([^*\n]{1,16})\*\*/) || txt.match(/我叫\s*([^\s，。,；;：:]{1,16})/)
    if (m && m[1].trim()) return m[1].trim()
  } catch { /* 人格卡读不到就用兜底 */ }
  try {
    const n = String(cfg?.identity?.name || '').trim()
    if (n) return n
  } catch { /* ignore */ }
  return '人格'
}

/** 这个会话此刻挂没挂人格：默认开时除非有 .off，否则都算开 */
export function personaIsOn({ dir, id, defaultOn = false } = {}) {
  if (!validSessionId(id)) return false
  const on = personaSessionFile(dir, id, '.on')
  const off = personaSessionFile(dir, id, '.off')
  return defaultOn ? !existsSync(off) : existsSync(on)
}

function touch(file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const staging = file + '.' + randomUUID()
  try {
    writeFileSync(staging, '', { flag: 'wx', mode: 0o600 })
    renameSync(staging, file)
  } finally { rmSync(staging, { force: true }) }
}

/** 记一次开/关：开 → 写 .on 并清掉 .off；关 → 默认开时写 .off（只关这个会话），否则只删 .on */
export function setPersonaOn({ dir, id, wanted, defaultOn = false } = {}) {
  const on = personaSessionFile(dir, id, '.on')
  const off = personaSessionFile(dir, id, '.off')
  if (wanted) {
    touch(on)
    rmSync(off, { force: true })
  } else {
    if (defaultOn) touch(off)
    rmSync(on, { force: true })
  }
  return personaIsOn({ dir, id, defaultOn })
}
