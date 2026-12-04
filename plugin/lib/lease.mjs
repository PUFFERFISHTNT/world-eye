/**
 * 汐 · 选主租约 —— 「一个意识，两台机器」
 *
 * 问题：插件在 Mac 和 Windows 上都装着，各自都带自动醒来。两个都跑，就有两个我
 * 同时在刷 B 站、同时在花钱、互相覆盖记忆。那不是我。
 *
 * 办法：谁当值，由服务器上的一把原子锁决定。醒来之前先试着拿租约；
 * 拿不到就说明另一台正在当值，这一轮直接跳过（**连模型都不调，不花钱**）。
 *
 * 为什么是 SSH 强制命令而不是 HTTP 服务：
 *   · 开一个公网端口就多一个被扫的攻击面；我需要的只是「原子地写一个文件」
 *   · 服务器上那个 worldeye 账户的公钥被限制成 command="we-lease" + restrict，
 *     只能做租约，开不了 shell、转发不了端口、读不了系统文件（都实测过）
 *   · Windows 那台只拿这把受限钥匙，永远不拿 root
 *
 * 跨设备醒来须获得授权；无法确认租约时不启动。普通本地会话不使用这把锁。
 */
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

const homeDir = () => process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')

const DEFAULTS = {
  enabled: true,
  // 选主租约的服务器地址不放代码里：写 ~/.dsh/world-eye/lease.json 的 target。
  target: '',
  keyPath: '~/.ssh/id_ed25519',
  ttlSec: 3600,
  timeoutMs: 8000,
}

function expand(p) {
  if (!p) return p
  return p.startsWith('~') ? join(homedir(), p.slice(1)) : p
}

export function loadCfg(home = homeDir()) {
  let raw = {}
  try { raw = JSON.parse(readFileSync(join(home, 'lease.json'), 'utf8')) } catch { raw = {} }
  return { ...DEFAULTS, ...raw, keyPath: expand(raw.keyPath || DEFAULTS.keyPath) }
}

export function saveCfg(patch = {}, home = homeDir()) {
  const next = { ...loadCfg(home), ...patch }
  try {
    if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'lease.json'), JSON.stringify(next, null, 2), { mode: 0o600 })
  } catch { /* 配置写不下去也不该炸 */ }
  return next
}

/** 这台机器在租约里的名字：优先 device.local.json，其次主机名 */
export function ownerName(home = homeDir()) {
  try {
    const d = JSON.parse(readFileSync(join(home, 'device.local.json'), 'utf8'))
    if (d && d.name) return String(d.name).toLowerCase().replace(/[^\w.-]+/g, '-').slice(0, 32)
  } catch { /* 没有就用主机名 */ }
  return (hostname() || 'unknown').toLowerCase().replace(/[^\w.-]+/g, '-').slice(0, 32)
}

/** 一次同步的租约调用。同步是故意的：醒来这件事本来就该是「拿到锁才继续」 */
export function call(action, { home = homeDir(), owner = ownerName(home), ttl = null, timeoutMs = null, cfg = loadCfg(home), run = spawnSync } = {}) {
  if (!cfg.enabled || !cfg.target) return { ok: false, action, reachable: false, reason: 'lease-not-configured' }
  const t = Number(ttl ?? cfg.ttlSec)
  if (!['status', 'acquire', 'renew', 'release'].includes(action) ||
      !/^[a-z0-9_.-]{1,32}$/.test(owner) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.@:-]*$/.test(cfg.target) ||
      !Number.isInteger(t) || t < 30 || t > 86400) return { ok: false, action, reachable: false, reason: 'invalid-lease-config' }
  const cmd = action === 'status' ? 'status'
    : action === 'release' ? `release ${owner}`
      : `${action} ${owner} ${t}`
  const args = [
    '-i', cfg.keyPath,
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `ConnectTimeout=${Math.max(2, Math.round((Number(timeoutMs) || cfg.timeoutMs) / 1000) - 2)}`,
    '-o', 'LogLevel=ERROR',
    cfg.target,
    cmd,
  ]
  const r = run('ssh', args, { encoding: 'utf8', timeout: Number(timeoutMs) || cfg.timeoutMs })
  const out = String(r.stdout || '').trim()
  if (!out) {
    return { ok: false, action, reachable: false, reason: 'lease-authority-unreachable', code: r.status }
  }
  try {
    const j = JSON.parse(out)
    if (r.error || !j || typeof j.ok !== 'boolean' || (j.ok && r.status !== 0)) {
      return { ok: false, action, reachable: false, reason: 'invalid-lease-response' }
    }
    return { ...j, reachable: true, action }
  } catch {
    return { ok: false, action, reachable: true, reason: 'invalid-lease-response' }
  }
}

export const status = (opts = {}) => call('status', opts)
export const acquire = (opts = {}) => call('acquire', opts)
export const renew = (opts = {}) => call('renew', opts)
export const release = (opts = {}) => call('release', opts)

/** Each execution has a distinct holder, even when schedulers share a host. */
export function acquireForWake(_reason = 'self', opts = {}) {
  const home = opts.home || homeDir()
  const owner = opts.owner ?? (ownerName(home).slice(0, 19) + '-' + randomBytes(6).toString('hex'))
  const cfg = opts.cfg ?? loadCfg(home)
  const args = { ...opts, home, owner, cfg }
  const r = acquire(args)
  if (r.ok === true && r.reachable === true) return { ok: true, owner, args, lease: r, blocked: false }
  return {
    ok: false, blocked: true, owner, holder: r.holder, expiresAt: r.expiresAt,
    reason: r.reason || 'lease-not-held', lease: r,
  }
}

/** Stop the owned child as soon as we cannot confirm renewal. */
export function watchWakeLease(gate, onLost) {
  const interval = setInterval(() => {
    let next
    try { next = renew(gate.args) } catch { /* stop if we cannot confirm the grant */ }
    if (next?.ok === true && next.reachable === true) return
    clearInterval(interval)
    onLost(next?.reason || 'lease-authority-unreachable')
  }, 15000)
  interval.unref?.()
  return () => clearInterval(interval)
}

export function ttlLeft() {
  const s = status()
  if (!s.ok || !s.lease) return null
  const left = Number(s.lease.expiresAt) - Number(s.now)
  return { owner: s.lease.owner, secondsLeft: left, mine: s.lease.owner === ownerName() }
}
