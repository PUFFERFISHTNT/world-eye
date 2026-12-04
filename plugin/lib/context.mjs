/**
 * 看自己的上下文（2026-11-07 02:18 主人：「你给自己加一个工具能看自己的上下文。
 * 这样我和你可以随时了解具体信息了」）
 *
 * 以前「还剩多少上下文」只能靠估 —— 2026-11-07 02:1x 我就估错过一次（把上一班的时间套在
 * 这一班上，跟主人说错了）。这里改成读真的：DSH 每一轮调用都会把 usage 写进会话文件的
 * JSONL 里，最后一条的 input+cacheRead+cacheWrite 就是「这一刻上下文多大」。
 *
 * 找的是「我这一班」的会话文件：door-attendant 起班时把 startedAt 塞进
 * DSH_WORLD_EYE_SESSION_ID，会话文件头里的 createdAt 跟它对得上就是这一班
 * （跟 door-attendant.mjs 的 findSessionFile 同一套判据，两边不能分叉）。
 */
import { spawn } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sessionCreatedAt, sessionDirName, sessionFilePath } from './wake-cost.mjs'

const SESSIONS_ROOT = () => process.env.DSH_SESSIONS_DIR || join(process.env.DSH_HOME || join(process.env.HOME || '', '.dsh'), 'sessions')
const ZSTD = () => process.env.ZSTD_BIN || '/opt/homebrew/bin/zstd'

/** 这一班的会话文件：createdAt 落在 [startedAt-90s, startedAt+240s] 里、mtime 不早于起班前 60s 的最近那个。
 *  cwd / 家目录算不出会话目录名时，再扫 sessions 根下 world-eye 那几个目录兜底。 */
export function findMySessionFile(startedAt, { root = '', extraRoots = [] } = {}) {
  const start = Number(startedAt) || 0
  if (!start) return ''
  const bases = []
  const push = (r) => { if (r) bases.push(join(SESSIONS_ROOT(), sessionDirName(r))) }
  push(root || process.cwd())
  for (const r of extraRoots) push(r)
  // 兜底：只添世界之眼自己的那几个会话目录（不动别人的）
  try {
    for (const name of readdirSync(SESSIONS_ROOT())) {
      if (!/world-eye/.test(name)) continue
      const base = join(SESSIONS_ROOT(), name)
      if (!bases.includes(base)) bases.push(base)
    }
  } catch { /* 读不到就只用手上这两个 */ }

  let best = null
  for (const base of bases) {
    let names = []
    try { names = readdirSync(base).filter((n) => n.startsWith('session-')) } catch { continue }
    for (const name of names) {
      const file = sessionFilePath(join(base, name))
      if (!file) continue
      let mt = 0
      try { mt = statSync(file).mtimeMs } catch { continue }
      if (mt < start - 60_000) continue
      const created = sessionCreatedAt(file)
      if (!created) continue
      if (created < start - 90_000 || created > start + 240_000) continue
      const diff = Math.abs(created - start)
      if (!best || diff < best.diff) best = { file, created, diff }
    }
  }
  return best?.file || ''
}

/** 流式解压，只留最后一条 usage（= 这一刻的上下文大小）。整份不读进内存。 */
export function readContextTokens(file) {
  return new Promise((resolve) => {
    if (!file) return resolve(0)
    let last = 0
    let buf = ''
    let done = false
    let p = null
    const finish = () => {
      if (done) return
      done = true
      try { p?.kill('SIGKILL') } catch { /* ignore */ }
      resolve(last)
    }
    try {
      p = spawn(ZSTD(), ['-dc', file], { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch { return resolve(0) }
    p.stdout.setEncoding('utf8')
    p.stdout.on('data', (d) => {
      buf += d
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (line.length < 40 || !line.includes('"usage"')) continue
        try {
          const u = JSON.parse(line)?.data?.usage
          if (!u) continue
          const n = (Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheWriteTokens) || 0)
          if (n) last = n
        } catch { /* 单行坏了跳过 */ }
      }
      if (buf.length > 8 * 1024 * 1024) buf = ''
    })
    p.on('close', finish)
    p.on('error', finish)
    setTimeout(finish, 25_000).unref?.()
  })
}

/** 一句话给主人看的读数。
 *  2026-11-07 11:57 主人：「出海上下文应该没有限制」—— 出海这一轮不设交接线，
 *  只报真实 tokens 和起了多久，不再拿门房的 210k/300k 去算百分比。 */
export function describeContext({ k, limitK, ageHours, channel, role = '' }) {
  const wake = role === 'wake' || role === 'away'
  const pct = limitK ? Math.round((k / limitK) * 100) : 0
  const age = ageHours >= 1 ? `${ageHours.toFixed(1)} 小时` : `${Math.max(1, Math.round(ageHours * 60))} 分钟`
  const line = wake
    ? `出海这一轮：上下文约 ${k}k（不设交接线），这一轮起了 ${age}`
    : `${channel === 'qq' ? 'QQ' : '门房'}这一班：上下文约 ${k}k / ${limitK}k（${pct}%），这一班起了 ${age}`
  return { pct, age, line }
}
