// lib/context-pressure.mjs —— 上下文压力提示（MemGPT memory pressure 的本地版）
//
// 从 persona-memory 0.5.0 的 lib/context-pressure.mjs 镜像进主插件（2026-12-20）：
// 主插件自带三班守则与记忆工具，不装那个子插件（两份同名工具会撞），这段自己带。
//
// 思路：MemGPT 到上下文 70% 就往里塞一条 pressure 警告，让模型自己把要紧的东西搬去
// 长期仓。这里在 agent/pre-step 时读这一会话文件里最后一条 usage
// （inputTokens + cacheReadTokens + cacheWriteTokens，跟 eye_context 同一口径），
// 把「已用多少 / 上限多少」算成一句短提示，下一次拼 systemPrompt 时附在注入末尾。
//
// 上限取法：门房读 config.door.handover.softTokens，QQ 读 config.qq.contextLimitTokens，
// 出海（wake）不设线（主人 2026-11-07 11:57）→ 0、不出提示；
// 别的会话用 config.contextPressure.defaultLimitTokens（默认 200k）。
// 找不到会话文件 / 读不出 usage / 没有阈值都安静返回空串，不卡注入。
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// ⚠️ 会话文件是多帧 zstd（每次追加写一帧）；Node 的 zstd 解压只解第一帧，
// 读不到后面的 usage。这里直接用 lib/context.mjs 的 readContextTokens（zstd -dc）。
export { readContextTokens } from './context.mjs'

export const DEFAULT_PRESSURE = {
  enabled: true,
  warnAt: 0.70,
  criticalAt: 0.85,
  defaultLimitTokens: 200000,
}

const SESSIONS_ROOT = () => process.env.DSH_SESSIONS_DIR
  || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/

export function sessionDirName(root) {
  return '--' + String(root).replace(/^\//, '').replace(/\//g, '-') + '--'
}

/** 按会话 id 找这一会话的会话文件（v4 优先，兼容 v3）。先试 cwd 对应目录，再兜底扫 sessions 根。 */
export function sessionFileFor(sessionId, { root = '', sessionsRoot = '' } = {}) {
  const id = String(sessionId || '')
  if (!SESSION_ID_RE.test(id)) return ''
  const baseDir = sessionsRoot || SESSIONS_ROOT()
  const bases = []
  if (root) bases.push(join(baseDir, sessionDirName(root)))
  try {
    for (const name of readdirSync(baseDir)) {
      const base = join(baseDir, name)
      if (!bases.includes(base)) bases.push(base)
    }
  } catch { /* 读不到 sessions 根就只试 root 对应目录 */ }
  for (const base of bases) {
    const dir = join(base, `session-${id}`)
    for (const name of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd']) {
      const file = join(dir, name)
      if (existsSync(file)) return file
    }
  }
  return ''
}

/** 读 config.contextPressure（主插件传 world.cfg() 的整份配置进来）。 */
export function pressureSettings(cfg) {
  const c = cfg || {}
  const raw = (c.contextPressure && typeof c.contextPressure === 'object') ? c.contextPressure : {}
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
  return {
    enabled: raw.enabled !== false,
    warnAt: Math.min(0.95, Math.max(0.3, num(raw.warnAt, DEFAULT_PRESSURE.warnAt))),
    criticalAt: Math.min(0.99, Math.max(0.5, num(raw.criticalAt, DEFAULT_PRESSURE.criticalAt))),
    defaultLimitTokens: Math.max(1000, num(raw.defaultLimitTokens, DEFAULT_PRESSURE.defaultLimitTokens)),
  }
}

/** 门房/QQ 的上下文上限取自主插件 config；出海不设线（0 = 不出提示）；别的会话用默认。 */
export function resolveLimitTokens(cfg, { lane = '' } = {}) {
  const c = cfg || {}
  const p = pressureSettings(c)
  if (lane === 'qq' && Number(c.qq?.contextLimitTokens) > 0) return Number(c.qq.contextLimitTokens)
  if (lane === 'door' && Number(c.door?.handover?.softTokens) > 0) return Number(c.door.handover.softTokens)
  if (lane === 'wake') return 0
  return p.defaultLimitTokens
}

/** 这一进程是哪条车道：门房 / QQ / 出海 / 普通会话。 */
export function detectLane({ env = process.env, cwd = process.cwd() } = {}) {
  const ch = String(env.WORLD_EYE_DOOR_CHANNEL || '').toLowerCase()
  if (ch === 'qq') return 'qq'
  if (ch === 'feishu' || ch === 'tide') return 'door'
  const wake = String(env.DSH_WORLD_EYE_WAKE || '')
  if (wake && wake !== 'door') return 'wake'
  const c = String(cwd || '')
  if (/world-eye-door/.test(c)) return 'door'
  return ''
}

/** 一句短提示；没过 warnAt 返回空串。 */
export function pressureNote({ tokens = 0, limitTokens = 0, warnAt = 0.70, criticalAt = 0.85 } = {}) {
  if (!(limitTokens > 0) || !(tokens > 0)) return ''
  const ratio = tokens / limitTokens
  if (ratio < warnAt) return ''
  const pct = Math.round(ratio * 100)
  const k = Math.round(tokens / 1000)
  const lk = Math.round(limitTokens / 1000)
  const head = `## 上下文压力（约 ${k}k / ${lk}k，${pct}%）`
  if (ratio >= criticalAt) {
    return `${head}\n> 上下文快到线了。先停下手头不紧要的：把最重要的结论、文件路径、下一步和数字写进记忆（eye_remember）或日记/交接单，再继续；别等换班时带丢。`
  }
  return `${head}\n> 上下文过了 ${Math.round(warnAt * 100)}%。顺手把要紧的东西记下来（eye_remember / 日记 / 交接），别只留在上下文里。`
}
