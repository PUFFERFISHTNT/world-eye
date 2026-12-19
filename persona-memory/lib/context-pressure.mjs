// lib/context-pressure.mjs —— 上下文压力提示（MemGPT 那条 memory pressure 的本地版）
//
// 思路：MemGPT 到上下文 70% 就往里塞一条 pressure 警告，让模型自己把要紧的东西搬去长期仓。
// 我们这里也是同一条：在 agent/pre-step 时读这一会话文件里最后一条 usage
// （inputTokens + cacheReadTokens + cacheWriteTokens，跟世界之眼 eye_context 同一口径），
// 把「已用多少 / 上限多少」算成一句短提示，下一次拼 systemPrompt 时附在人格注入末尾。
//
// 读会话文件：它是多帧 zstd（每次追加写一帧），Node 的 zstd 解压只解第一帧、读不到后面的
// usage——所以先用 zstd -dc 命令行一次解全，没有命令行才退回 Node（只拿得到第一帧）。
//
// 上限取法：门房读 config.door.handover.softTokens，QQ 读 config.qq.contextLimitTokens，
// 别的会话用 config.contextPressure.defaultLimitTokens（默认 200k）。
// 找不到会话文件 / 读不出 usage / 没有阈值都安静返回空串，不卡注入。
import { spawnSync } from 'node:child_process'
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { readConfig } from './config.mjs'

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

/** 从一条会话事件行里取 usage：input + cacheRead + cacheWrite。不是 usage 行返回 0。 */
export function usageTokensFromLine(line) {
  if (typeof line !== 'string' || line.length < 40 || !line.includes('"usage"')) return 0
  try {
    const u = JSON.parse(line)?.data?.usage
    if (!u) return 0
    return (Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheWriteTokens) || 0)
  } catch { return 0 }
}

const tokenCache = new Map() // file -> { mt, size, tokens }

/** 读会话文件最后一条 usage 行；按 mtime+size 缓存，文件没变不重读。 */
export async function readContextTokens(file) {
  if (!file) return 0
  let st
  try { st = statSync(file) } catch { return 0 }
  const hit = tokenCache.get(file)
  if (hit && hit.mt === st.mtimeMs && hit.size === st.size) return hit.tokens
  let tokens = 0
  const cli = spawnSync('zstd', ['-dc', file], { maxBuffer: 1024 * 1024 * 1024, encoding: 'utf8' })
  if (cli.status === 0 && cli.stdout) {
    for (const line of cli.stdout.split('\n')) {
      const n = usageTokensFromLine(line)
      if (n) tokens = n
    }
  } else if (typeof zlib.createZstdDecompress === 'function') {
    tokens = await new Promise((resolve) => {
      let last = 0
      let buf = ''
      let done = false
      const finish = () => { if (!done) { done = true; resolve(last) } }
      try {
        const rs = createReadStream(file)
        const zs = zlib.createZstdDecompress()
        rs.on('error', finish)
        zs.on('error', finish)
        zs.setEncoding('utf8')
        zs.on('data', (chunk) => {
          buf += chunk
          let nl
          while ((nl = buf.indexOf('\n')) >= 0) {
            const n = usageTokensFromLine(buf.slice(0, nl))
            if (n) last = n
            buf = buf.slice(nl + 1)
          }
          if (buf.length > 8 * 1024 * 1024) buf = ''
        })
        zs.on('end', finish)
        rs.pipe(zs)
      } catch { finish() }
    })
  }
  tokenCache.set(file, { mt: st.mtimeMs, size: st.size, tokens })
  return tokens
}

export function pressureSettings(home) {
  const cfg = readConfig(home)
  const raw = (cfg.contextPressure && typeof cfg.contextPressure === 'object') ? cfg.contextPressure : {}
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
  return {
    enabled: raw.enabled !== false,
    warnAt: Math.min(0.95, Math.max(0.3, num(raw.warnAt, DEFAULT_PRESSURE.warnAt))),
    criticalAt: Math.min(0.99, Math.max(0.5, num(raw.criticalAt, DEFAULT_PRESSURE.criticalAt))),
    defaultLimitTokens: Math.max(1000, num(raw.defaultLimitTokens, DEFAULT_PRESSURE.defaultLimitTokens)),
  }
}

/** 门房/QQ 的上下文上限取自世界之眼 config（同一份 config.json 里）；别的会话用默认。 */
export function resolveLimitTokens(home, { lane = '' } = {}) {
  const cfg = readConfig(home)
  const p = pressureSettings(home)
  if (lane === 'qq' && Number(cfg.qq?.contextLimitTokens) > 0) return Number(cfg.qq.contextLimitTokens)
  if (lane === 'door' && Number(cfg.door?.handover?.softTokens) > 0) return Number(cfg.door.handover.softTokens)
  return p.defaultLimitTokens
}

export function detectLane({ env = process.env, cwd = process.cwd() } = {}) {
  const ch = String(env.WORLD_EYE_DOOR_CHANNEL || '').toLowerCase()
  if (ch === 'qq') return 'qq'
  if (ch === 'feishu') return 'door'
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
