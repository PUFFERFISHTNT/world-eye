/**
 * lib/dsv41.mjs —— 天数自建 DeepSeek V4.1 Flash（512K）的「随 DSH 启停」通道
 * ============================================================================
 * 主人 2026-11-23 03:05 原话（QQ）：
 *   「把这套自部署的DeepSeek V4.1 flash变成随着DSH启动而启动，关闭而关闭。
 *     如果世界之眼插件内核值守没关闭就不关闭。这个模型是512k上下文。
 *     然后控制台里面可以查看这个通道的情况和测试模型是否能使用。放检查里面。」
 *
 * 链路（三层，只有第一层在这台 Mac 上）：
 *   ① Mac 127.0.0.1:18041  --ssh -L-->  阿里云 127.0.0.1:18000   ← 本模块管这一层
 *   ② 阿里云 18000         ←反向隧道←  天数 127.0.0.1:8000       （天数自己 while 自愈，19 天没断）
 *   ③ 天数 8000            → vLLM 容器 dsv41（512K）
 *
 * 为什么不是「plugin 直接 spawn ssh 子进程、卸载时 kill」就完事：
 *   · DSH 关闭时，世界之眼的内核值守（door-attendant --app-bound）可能还活着几秒到几分钟；
 *     值守没关就不能停隧道 —— 按**进程在不在**判，不按 DSH 会话判。
 *   · 插件上下文被卸载（软重载 / 换代码 / 应用硬重启）时，也不能把隧道带走。
 *   · 应用被 Ctrl-Q 关掉时，插件 dispose 不保证来得及跑。
 * 所以隧道不挂在插件进程下，而是让一个**脱离的 supervisor**（--supervise）拿着：
 *   插件启动时拉起它、状态文件里记 PID；它每 20 秒看 DSH 应用和内核值守，
 *   两个都不在满 keeperGraceSec（默认 120 秒）才停隧道（远端容器按配置决定）。
 *   应用重启/插件重载/DSH 会话换班都不算「关」，因为应用或值守还在。
 *
 * 「端口占用只停自己那条」：
 *   起之前先看 18041 谁在听。命令行里带 -L 127.0.0.1:18041:127.0.0.1:18000 + 中继主机
 *   的才算我们的（旧的手起 ssh -f 也认，接管过来记 PID）；别的一律只报冲突，不杀。
 *
 * 数据：~/.dsh/world-eye/state/dsv41.json（唯一状态）
 * 日志：~/.dsh/world-eye/logs/dsv41.log
 * ============================================================================
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostStatus, isAppRunning } from './kernel.mjs'

/* ── 配置 ────────────────────────────────────────────────────────────────
 * 默认值写在这里；要改就改 world-eye/config.json 的 "dsv41" 段（深合并）。
 * 端口/主机名不开放给控制台改 —— 它跟桌面 provider 的 baseURL 是同一份事实，改错就整条哑掉。 */
export const DEFAULTS = Object.freeze({
  enabled: false,
  /* 部署包（DSH.md / mac-forward.sh 所在处）。~ 会展开。 */
  deployDir: '',
  script: 'mac-forward.sh',
  relayHost: '',
  localPort: 18041,
  relayPort: 18000,
  model: 'dsv41',
  /* DSH 应用和内核值守都消失后，等这么久才停（覆盖应用重启、硬重载的空窗）。 */
  keeperGraceSec: 120,
  /* supervisor 的巡检间隔。 */
  checkEverySec: 20,
  /* 控制台「测试模型」的等待上限；短对话正常 < 2 秒，这里只是防挂死。 */
  testTimeoutMs: 60_000,
  testMaxTokens: 24,
  /* 天数那头的推理容器。
   * ⚠️ 默认 lifecycle=false：DSH 关闭时**不**停远端容器。理由写在 DSH.md 里：
   *    一次 512K 冷启动要重载 476G 权重（几分钟、抢 16 张卡），且控制台/其它作业可能
   *    正占着卡。主人要「关 DSH 也把模型关掉」时把这里改 true —— 代码路径已经跑得通，
   *    只是默认不去动那台机器。inspect 永远开着（只读：docker inspect，不启停）。 */
  remote: {
    lifecycle: false,
    container: '',
    inspectEverySec: 300,
    startWaitMs: 15 * 60_000,
    stopTimeoutMs: 90_000,
  },
})

/* ── 小工具 ─────────────────────────────────────────────────────────────── */

export const worldRoot = (home) => home || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')

const expand = (p) => {
  const s = String(p || '')
  if (s === '~') return homedir()
  if (s.startsWith('~/')) return join(homedir(), s.slice(2))
  return s
}

const readJson = (p, d = null) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
const writeJson = (p, v) => {
  try { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + '\n') } catch { /* ignore */ }
}
const pidAlive = (pid) => {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  try { process.kill(n, 0); return true } catch { return false }
}

export function paths(home) {
  const root = worldRoot(home)
  return {
    root,
    configFile: join(root, 'config.json'),
    stateFile: join(root, 'state', 'dsv41.json'),
    logFile: join(root, 'logs', 'dsv41.log'),
    supervisorLock: join(root, 'state', 'dsv41-supervisor.lock'),
    remoteLock: join(root, 'state', 'dsv41-remote.lock'),
  }
}

/** 读配置：DEFAULTS ← config.json.dsv41（remote 单独深合并一层）。 */
export function config(home) {
  const p = paths(home)
  const raw = (readJson(p.configFile, {})?.dsv41) || {}
  const merged = { ...DEFAULTS, ...raw, remote: { ...DEFAULTS.remote, ...(raw.remote || {}) } }
  merged.deployDir = expand(merged.deployDir)
  for (const k of ['localPort', 'relayPort', 'keeperGraceSec', 'checkEverySec', 'testTimeoutMs', 'testMaxTokens']) {
    const n = Number(merged[k])
    if (Number.isFinite(n) && n > 0) merged[k] = n
  }
  merged.localPort = Math.min(65535, Math.max(1, Number(merged.localPort) || DEFAULTS.localPort))
  merged.relayPort = Math.min(65535, Math.max(1, Number(merged.relayPort) || DEFAULTS.relayPort))
  return merged
}

export function readState(home) {
  return readJson(paths(home).stateFile, {}) || {}
}

export function writeState(home, patch) {
  const p = paths(home)
  const cur = readState(home)
  const next = { ...cur, ...patch, updatedAt: new Date().toISOString() }
  writeJson(p.stateFile, next)
  return next
}

export function logLine(home, msg) {
  try {
    const p = paths(home)
    mkdirSync(dirname(p.logFile), { recursive: true })
    appendFileSync(p.logFile, `[${new Date().toISOString()}] ${msg}\n`)
  } catch { /* 日志写不进去不影响动作 */ }
}

function run(cmd, args, { timeout = 8000, env = null } = {}) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', timeout, env: env || process.env })
    return { ok: true, out: String(out || '') }
  } catch (e) {
    return { ok: false, out: String(e?.stdout || ''), err: String(e?.stderr || e?.message || e) }
  }
}

const lsofBin = () => (existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof')

/** 18041 现在谁在听（可能有 v4/v6 两条，去重）。 */
export function listenerPids(port) {
  const r = run(lsofBin(), ['-nP', `-iTCP:${Number(port)}`, '-sTCP:LISTEN', '-t'], { timeout: 4000 })
  const pids = String(r.out || '').split('\n').map((s) => Number(String(s).trim())).filter((n) => pidAlive(n))
  return [...new Set(pids)]
}

export function cmdlineOf(pid) {
  const r = run('/bin/ps', ['-p', String(Number(pid)), '-o', 'command='], { timeout: 3000 })
  return r.ok ? String(r.out || '').trim() : ''
}

/** 这条进程真正起于何时（接管旧 ssh 时别把「接管时刻」写成「起于」）。 */
export function procStart(pid) {
  const r = run('/bin/ps', ['-p', String(Number(pid)), '-o', 'lstart='], { timeout: 2500 })
  if (!r.ok) return null
  const t = new Date(String(r.out || '').trim())
  return Number.isNaN(t.getTime()) ? null : t.toISOString()
}

const hostOnly = (relayHost) => String(relayHost || '').replace(/^[^@]*@/, '')

/** 这条命令行是不是「我们这条」转发（端口对 + 中继主机对）。 */
export function isOurForward(pid, c = config()) {
  const cmd = cmdlineOf(pid)
  if (!cmd) return false
  const needle = `-L 127.0.0.1:${c.localPort}:127.0.0.1:${c.relayPort}`
  return cmd.includes(needle) && cmd.includes(hostOnly(c.relayHost))
}

/** 同步看一眼前向：谁在听、是不是我们这条、状态文件里那条还活没活。 */
export function forwardInfo(home) {
  const c = config(home)
  const st = readState(home)
  const pids = listenerPids(c.localPort)
  const ours = pids.filter((pid) => isOurForward(pid, c))
  const foreign = pids.filter((pid) => !ours.includes(pid))
  let phase = 'stopped'
  if (ours.length) phase = st.pid && ours.includes(Number(st.pid)) ? 'managed' : 'adopted'
  else if (foreign.length) phase = 'conflict'
  else if (st.pid && pidAlive(st.pid) && isOurForward(st.pid, c)) phase = 'starting'
  else if (st.pid && !pidAlive(st.pid)) phase = 'stale'
  return {
    phase,
    pids,
    ours,
    foreign,
    statePid: Number(st.pid) || 0,
    statePidAlive: pidAlive(st.pid),
    adopted: phase === 'adopted',
    startedAt: st.startedAt || null,
    procStartedAt: ours.length ? procStart(ours[0]) : null,
    lastEnsureAt: st.lastEnsureAt || null,
    lastStopAt: st.lastStopAt || null,
    lastError: st.lastError || null,
    localPort: c.localPort,
    relayPort: c.relayPort,
    relayHost: c.relayHost,
    conflict: foreign.length ? { pid: foreign[0], cmd: cmdlineOf(foreign[0]).slice(0, 300) } : null,
  }
}

export function keeperStatus() {
  const st = hostStatus()
  if (st.running) return { alive: true, pid: Number(st.pid) || 0, source: 'host.lock', app: st.app || '' }
  /* host.lock 没写（老值守 / 手动起的）时按进程判：argv[0] 是 node、argv[1] 是 door-attendant.mjs。
   * 别用 includes('door-attendant.mjs') —— DSH 会话命令行里常带这段字，会把它当成值守（2026-11-07 的坑）。 */
  const r = run('/bin/ps', ['-Ao', 'pid=,command='], { timeout: 4000 })
  if (r.ok) {
    for (const line of String(r.out || '').split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\S+)\s+(\S+)/)
      if (!m) continue
      const [, pid, exe, script] = m
      if (!/(?:^|\/)node$/.test(exe)) continue
      if (!/door-attendant\.mjs$/.test(script)) continue
      if (pidAlive(Number(pid))) return { alive: true, pid: Number(pid), source: 'ps' }
    }
  }
  return { alive: false, pid: 0, source: 'none' }
}

/* ── 转发：起 / 停 / 接管 ─────────────────────────────────────────────── */

/**
 * 确保 18041 在听。同步（spawn 不等端口）。
 * 返回 {ok, started|reused|adopted|skipped, pid, phase, error?, conflict?}
 */
export function ensureForward(home, { reason = 'ensure' } = {}) {
  const c = config(home)
  if (!c.enabled) return { ok: false, skipped: 'disabled', phase: 'stopped' }
  const info = forwardInfo(home)

  if (info.phase === 'managed' || info.phase === 'adopted') {
    const pid = info.ours[0]
    const st = readState(home)
    if (Number(st.pid) !== pid) {
      writeState(home, { pid, adopted: true, startedAt: info.procStartedAt || st.startedAt || new Date().toISOString(), localPort: c.localPort, relayPort: c.relayPort, relayHost: c.relayHost })
      logLine(home, `接管已在听的转发 pid=${pid}（${reason}）`)
    }
    return { ok: true, reused: true, adopted: info.adopted, pid, phase: info.phase }
  }
  if (info.phase === 'conflict') {
    return {
      ok: false, error: `端口 ${c.localPort} 被别的进程占着（pid ${info.conflict?.pid}），不是我们这条，不杀`,
      conflict: info.conflict, phase: 'conflict',
    }
  }
  if (info.phase === 'starting') {
    return { ok: true, starting: true, pid: info.statePid, phase: 'starting' }
  }

  const script = join(c.deployDir, c.script)
  if (!existsSync(script)) return { ok: false, error: `找不到 ${script}`, phase: 'stopped' }
  try {
    mkdirSync(dirname(paths(home).logFile), { recursive: true })
    const fd = openSync(paths(home).logFile, 'a')
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      RELAY_SSH_HOST: c.relayHost,
      LOCAL_PORT: String(c.localPort),
      RELAY_PORT: String(c.relayPort),
    }
    // 不继承门房/醒来的标记，免得子进程以后被谁误当成 DSH 会话
    delete env.DSH_WORLD_EYE_WAKE
    delete env.DSH_WORLD_EYE_DOOR
    const child = spawn('/bin/bash', [script], {
      cwd: c.deployDir,
      env,
      detached: true,
      stdio: ['ignore', fd, fd],
    })
    child.unref()
    closeSync(fd)
    const pid = Number(child.pid) || 0
    writeState(home, {
      pid, adopted: false, startedAt: new Date().toISOString(), lastEnsureAt: new Date().toISOString(),
      lastError: null, localPort: c.localPort, relayPort: c.relayPort, relayHost: c.relayHost,
      script, reason,
    })
    logLine(home, `起转发 pid=${pid}：${script} · ${c.localPort}→${hostOnly(c.relayHost)}:${c.relayPort}（${reason}）`)
    return { ok: true, started: true, pid, phase: 'starting' }
  } catch (e) {
    const msg = String(e?.message || e)
    writeState(home, { lastError: msg })
    logLine(home, `起转发失败：${msg}`)
    return { ok: false, error: msg, phase: 'stopped' }
  }
}

/** 等端口真的在听（给控制台按钮/巡检用，最多 ms 毫秒，250ms 一次）。 */
export async function waitForward(home, { ms = 6000 } = {}) {
  const end = Date.now() + Math.max(500, ms)
  while (Date.now() < end) {
    const info = forwardInfo(home)
    if (info.phase === 'managed' || info.phase === 'adopted') return { ok: true, ...info }
    if (info.phase === 'conflict') return { ok: false, ...info }
    await new Promise((r) => setTimeout(r, 250))
  }
  return { ok: false, timeout: true, ...forwardInfo(home) }
}

/**
 * 停自己那条转发。force=false 时值守还活着就跳过（这就是主人要的「值守没关就不关」）。
 * 只 kill 命令行签名对得上的 pid；状态文件里 pid 被别人复用也不动。
 */
export async function stopForward(home, { force = false, why = 'stop' } = {}) {
  const c = config(home)
  const kp = keeperStatus()
  if (!force && kp.alive) {
    return { ok: true, skipped: 'keeper-alive', keeper: kp, phase: forwardInfo(home).phase }
  }
  const info = forwardInfo(home)
  const targets = [...new Set([...info.ours, ...(info.statePid && info.statePidAlive && isOurForward(info.statePid, c) ? [info.statePid] : [])])]
  const killed = []
  for (const pid of targets) {
    try { process.kill(pid, 'SIGTERM'); killed.push(pid) } catch { /* 已经退了 */ }
  }
  // 等它退，最多 4 秒；还活着就 SIGKILL（还是只打我们这条）
  for (const pid of killed) {
    for (let i = 0; i < 20 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 200))
    if (pidAlive(pid) && isOurForward(pid, c)) { try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ } }
  }
  const left = forwardInfo(home)
  if (left.ours.length) {
    const msg = `停转发失败：pid ${left.ours.join(',')} 还在听 ${c.localPort}`
    writeState(home, { lastError: msg })
    logLine(home, `${msg}（${why}）`)
    return { ok: false, error: msg, killed, phase: left.phase }
  }
  writeState(home, { pid: 0, adopted: false, lastStopAt: new Date().toISOString(), lastStopWhy: why, lastError: null })
  logLine(home, `停转发${killed.length ? `（pid ${killed.join(',')}）` : '（本来就没在听）'}（${why}）`)
  return { ok: true, stopped: true, killed, phase: 'stopped' }
}

/* ── supervisor：隧道真正的持有者 ─────────────────────────────────────── */

function countNodeScript(pid, needle) {
  const cmd = cmdlineOf(pid)
  return Boolean(cmd && cmd.includes(needle))
}

export function supervisorStatus(home) {
  const p = paths(home)
  const lock = readJson(p.supervisorLock, null)
  const pid = Number(lock?.pid) || 0
  const alive = pid > 0 && pidAlive(pid) && countNodeScript(pid, 'dsv41.mjs')
  return { running: alive, pid: alive ? pid : 0, startedAt: lock?.at || null }
}

/** 拉起脱离的 supervisor（单实例）。插件宿主启动时调；已经在跑就复用。 */
export function ensureSupervisor(home, { reason = 'boot' } = {}) {
  const c = config(home)
  if (!c.enabled) return { ok: false, skipped: 'disabled' }
  const st = supervisorStatus(home)
  if (st.running) return { ok: true, reused: true, pid: st.pid }
  const p = paths(home)
  const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'dsv41.mjs')
  if (!existsSync(script)) return { ok: false, error: `找不到 supervisor 入口 ${script}` }
  try {
    mkdirSync(dirname(p.logFile), { recursive: true })
    const fd = openSync(p.logFile, 'a')
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', WORLD_EYE_HOME: p.root }
    delete env.DSH_WORLD_EYE_WAKE
    delete env.DSH_WORLD_EYE_DOOR
    const child = spawn(process.execPath, [script, '--supervise'], {
      cwd: p.root, env, detached: true, stdio: ['ignore', fd, fd],
    })
    child.unref()
    closeSync(fd)
    const pid = Number(child.pid) || 0
    writeJson(p.supervisorLock, { pid, at: new Date().toISOString(), reason })
    logLine(home, `起 supervisor pid=${pid}（${reason}）`)
    return { ok: true, started: true, pid }
  } catch (e) {
    const msg = String(e?.message || e)
    logLine(home, `起 supervisor 失败：${msg}`)
    return { ok: false, error: msg }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * supervisor 主循环（CLI --supervise 调）。跟着 DSH 应用 + 内核值守判活：
 *   · 任一还在 → 隧道必须在；断了就拉起来；远端容器只读巡检（lifecycle 打开才拉起）
 *   · 两个都不在 → 等 keeperGraceSec → 停隧道（+ 按配置停远端容器）→ 自己退
 * 应用重启/插件重载的短暂空窗被 grace 覆盖，不会误停。
 */
export async function supervise(home, { maxLoops = Infinity, assumeGone = false, graceSec = 0 } = {}) {
  const c = config(home)
  const p = paths(home)
  const goneLimit = Math.max(1, Number(graceSec) || Number(c.keeperGraceSec) || 120)
  logLine(home, `supervisor 开跑 pid=${process.pid}（grace=${c.keeperGraceSec}s，every=${c.checkEverySec}s）`)
  writeJson(p.supervisorLock, { pid: process.pid, at: new Date().toISOString(), reason: 'supervise' })
  let goneSince = 0
  let lastRemote = 0
  let lastRemoteInspect = 0
  try {
    for (let i = 0; i < maxLoops; i++) {
      const app = assumeGone ? false : isAppRunning()
      const keeper = assumeGone ? { alive: false, pid: 0, source: 'assume-gone' } : keeperStatus()
      const info = forwardInfo(home)
      const alive = app || keeper.alive
      if (alive) {
        goneSince = 0
        if (info.phase === 'stopped' || info.phase === 'stale') {
          ensureForward(home, { reason: app ? 'supervisor:app' : 'supervisor:keeper' })
        }
        /* 远端容器巡检：只读。若 API 不通且容器没在跑，lifecycle 打开才拉起来。 */
        if (platform() === 'darwin' && Date.now() - lastRemoteInspect > Number(c.remote.inspectEverySec || 30) * 1000) {
          lastRemoteInspect = Date.now()
          try { remoteInspect(home, { force: true }) } catch { /* 巡检失败不影响隧道 */ }
        }
        if (c.remote.lifecycle && Date.now() - lastRemote > 300_000) {
          lastRemote = Date.now()
          probeModels(home, { timeoutMs: 2500 }).then((m) => {
            if (!m.ok) ensureRemote(home, { reason: 'supervisor:api-down' })
          }).catch(() => {})
        }
      } else {
        if (!goneSince) goneSince = Date.now()
        const goneSec = Math.round((Date.now() - goneSince) / 1000)
        if (goneSec >= goneLimit) {
          logLine(home, `应用和值守都不在 ${goneSec}s，开始收：停转发${c.remote.lifecycle ? ' + 停远端容器' : ''}`)
          await stopForward(home, { force: true, why: 'app-and-keeper-gone' })
          if (c.remote.lifecycle) await stopRemote(home, { why: 'app-and-keeper-gone' })
          logLine(home, 'supervisor 收工退出')
          try { unlinkSync(p.supervisorLock) } catch { /* ignore */ }
          return { ok: true, stopped: true }
        }
      }
      writeState(home, {
        supervisor: { pid: process.pid, at: new Date().toISOString() },
        heartbeat: { app, keeper: keeper.alive, keeperPid: keeper.pid, phase: forwardInfo(home).phase, goneSec: goneSince ? Math.round((Date.now() - goneSince) / 1000) : 0 },
      })
      await sleep(Math.max(5, Number(c.checkEverySec || 20) * 1000))
    }
  } finally {
    // 只有还是自己写的锁才删，别把下一班的锁删了
    const lock = readJson(p.supervisorLock, null)
    if (Number(lock?.pid) === process.pid) { try { unlinkSync(p.supervisorLock) } catch { /* ignore */ } }
  }
  return { ok: true, maxLoops }
}

/* ── 模型 API：读 /v1/models、最短对话 ─────────────────────────────────── */

const baseUrl = (c) => `http://127.0.0.1:${c.localPort}/v1`

/** GET /v1/models，给控制台体检用。返回 {ok, models, dsv41, maxModelLen, elapsedMs, error} */
export async function probeModels(home, { timeoutMs = 2500 } = {}) {
  const c = config(home)
  const t0 = Date.now()
  try {
    const r = await fetch(`${baseUrl(c)}/models`, { signal: AbortSignal.timeout(Math.max(300, timeoutMs)) })
    const text = await r.text()
    let j = null
    try { j = JSON.parse(text) } catch { /* 非 JSON 也照样报状态码 */ }
    if (!r.ok) return { ok: false, status: r.status, error: `HTTP ${r.status} ${String(text).slice(0, 160)}`, elapsedMs: Date.now() - t0 }
    const models = Array.isArray(j?.data) ? j.data.map((m) => ({ id: m.id, max_model_len: m.max_model_len, root: m.root })) : []
    const mine = models.find((m) => m.id === c.model) || null
    return { ok: Boolean(mine), models, dsv41: mine, maxModelLen: mine?.max_model_len || 0, elapsedMs: Date.now() - t0 }
  } catch (e) {
    return { ok: false, error: String(e?.message || e), elapsedMs: Date.now() - t0 }
  }
}

/** 发一条最短对话（非流式，看「模型能不能用 + 回得快不快」）。 */
export async function testChat(home, { timeoutMs = 0, maxTokens = 0 } = {}) {
  const c = config(home)
  const timeout = Number(timeoutMs) || Number(c.testTimeoutMs) || 60_000
  const steps = []
  const t0 = Date.now()
  const models = await probeModels(home, { timeoutMs: 3000 })
  steps.push({ name: 'models', ok: models.ok, ms: Date.now() - t0, detail: models.ok ? `${models.dsv41?.id} · max_model_len ${models.maxModelLen}` : (models.error || '没有 dsv41') })
  if (!models.ok) {
    const info = forwardInfo(home)
    let hint = ''
    if (info.phase === 'conflict') hint = `端口 ${c.localPort} 被别的进程占着`
    else if (info.phase === 'stopped' || info.phase === 'stale') hint = `${c.localPort} 没在听（转发没起）`
    else hint = '转发在听，但上游没回：多半是天数容器或阿里云 18000 反向隧道断了'
    const out = {
      ok: false, stage: 'models', error: models.error || 'dsv41 不在 /v1/models 里', hint,
      steps, elapsedMs: Date.now() - t0, phase: info.phase,
    }
    saveTest(home, out)
    return out
  }
  const t1 = Date.now()
  try {
    const r = await fetch(`${baseUrl(c)}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: c.model,
        messages: [{ role: 'user', content: '用一句话回我：收到。' }],
        max_tokens: Number(maxTokens) || Number(c.testMaxTokens) || 24,
        temperature: 0,
        stream: false,
        /* 2026-11-23 03:5x 试出来的最短路径：deepseek_v41 的 reasoning parser 默认先想；
         * 测试只验「通道+对话接口通不通」，关思考才能几秒内拿到 content，不会把 24 个
         * token 全花在 reasoning 上（也可能被误判成空回复）。 */
        chat_template_kwargs: { thinking: false },
      }),
      signal: AbortSignal.timeout(timeout),
    })
    const text = await r.text()
    const ms = Date.now() - t1
    let j = null
    try { j = JSON.parse(text) } catch { /* ignore */ }
    if (!r.ok) {
      const out = { ok: false, stage: 'chat', error: `HTTP ${r.status} ${String(text).slice(0, 300)}`, steps, elapsedMs: Date.now() - t0 }
      steps.push({ name: 'chat', ok: false, ms, detail: out.error })
      saveTest(home, out)
      return out
    }
    const msg = j?.choices?.[0]?.message || {}
    const reply = String(msg.content || '').trim() || String(msg.reasoning_content || '').trim() || String(msg.reasoning || '').trim()
    const usage = j?.usage || null
    const out = {
      ok: Boolean(reply), stage: 'done', reply: reply.slice(0, 500), usage,
      model: j?.model || c.model, maxModelLen: models.maxModelLen,
      elapsedMs: Date.now() - t0, chatMs: ms, steps,
    }
    steps.push({ name: 'chat', ok: Boolean(reply), ms, detail: reply.slice(0, 120) || '回了个空的' })
    saveTest(home, out)
    return out
  } catch (e) {
    const ms = Date.now() - t1
    const timeoutHit = /abort|timeout/i.test(String(e?.message || e))
    const out = {
      ok: false, stage: timeoutHit ? 'chat-timeout' : 'chat',
      error: timeoutHit ? `等了 ${Math.round(ms / 1000)} 秒没回（上限 ${Math.round(timeout / 1000)} 秒）` : String(e?.message || e),
      steps, elapsedMs: Date.now() - t0,
    }
    steps.push({ name: 'chat', ok: false, ms, detail: out.error })
    saveTest(home, out)
    return out
  }
}

function saveTest(home, out) {
  try {
    writeState(home, {
      lastTest: {
        at: new Date().toISOString(), ok: Boolean(out.ok), stage: out.stage || '',
        elapsedMs: out.elapsedMs || 0, reply: String(out.reply || '').slice(0, 200),
        error: out.error ? String(out.error).slice(0, 300) : '',
      },
    })
  } catch { /* 记不上不影响测试结果 */ }
}

/* ── 天数那头的容器：只读巡检 + 可选启停 ─────────────────────────────── */

function nodeAndIlvsh() {
  const ilvsh = join(homedir(), '.dsh', 'world-eye', 'scripts', 'ilvsh.cjs')
  if (!existsSync(ilvsh)) return null
  return { bin: process.execPath, script: ilvsh }
}

/** 在天数上跑一条命令（ilvsh 直连，超时由调用方定）。 */
function remoteRun(cmd, { timeout = 30_000 } = {}) {
  const h = nodeAndIlvsh()
  if (!h) return { ok: false, error: '找不到 ilvsh.cjs（天数连接脚本）' }
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  delete env.DSH_WORLD_EYE_WAKE
  delete env.DSH_WORLD_EYE_DOOR
  return run(h.bin, [h.script, cmd], { timeout, env })
}

/** docker inspect 只读。结果缓存在 state.remote.inspect（默认 30 秒）。 */
export function remoteInspect(home, { force = false } = {}) {
  const c = config(home)
  const st = readState(home)
  const cached = st.remote?.inspect
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity
  if (!force && age < Number(c.remote.inspectEverySec || 30) * 1000) return { ok: true, cached: true, ...cached }
  const name = String(c.remote.container || '')
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) return { ok: false, error: '容器名不合法' }
  const r = remoteRun(`docker inspect ${name} --format '{{.State.Status}}|{{.State.Running}}|{{.State.StartedAt}}' 2>/dev/null || echo MISSING`, { timeout: 25_000 })
  if (!r.ok) {
    const out = { ok: false, error: String(r.err || '连不上天数').slice(0, 200), at: new Date().toISOString() }
    writeState(home, { remote: { ...(st.remote || {}), inspect: out } })
    return out
  }
  const text = String(r.out || '').trim().split('\n').filter(Boolean).pop() || ''
  if (/^MISSING$/.test(text)) {
    const out = { ok: true, status: 'missing', running: false, at: new Date().toISOString() }
    writeState(home, { remote: { ...(st.remote || {}), inspect: out } })
    return out
  }
  const [status = '', running = '', startedAt = ''] = text.split('|')
  const out = { ok: true, status, running: running === 'true', startedAt, at: new Date().toISOString() }
  writeState(home, { remote: { ...(st.remote || {}), inspect: out } })
  return out
}

/** 拉起远端容器（脱离的子进程，别让巡检等着模型加载 15 分钟）。 */
export function ensureRemote(home, { reason = 'ensure' } = {}) {
  const c = config(home)
  if (!c.remote.lifecycle) return { ok: false, skipped: 'remote-lifecycle-off' }
  if (platform() !== 'darwin') return { ok: false, skipped: 'not-mac' }
  const p = paths(home)
  const lock = readJson(p.remoteLock, null)
  if (lock?.pid && pidAlive(lock.pid) && countNodeScript(lock.pid, 'dsv41.mjs')) {
    return { ok: true, reused: true, pid: lock.pid }
  }
  const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'dsv41.mjs')
  if (!existsSync(script)) return { ok: false, error: '找不到 dsv41.mjs' }
  try {
    mkdirSync(dirname(p.logFile), { recursive: true })
    const fd = openSync(p.logFile, 'a')
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', WORLD_EYE_HOME: p.root }
    delete env.DSH_WORLD_EYE_WAKE
    delete env.DSH_WORLD_EYE_DOOR
    const child = spawn(process.execPath, [script, '--remote-ensure'], { cwd: p.root, env, detached: true, stdio: ['ignore', fd, fd] })
    child.unref()
    closeSync(fd)
    writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'starting', startedAt: new Date().toISOString(), reason } })
    logLine(home, `拉起远端容器 ${c.remote.container}（pid ${child.pid}，${reason}）`)
    return { ok: true, started: true, pid: Number(child.pid) || 0 }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 远端容器启动子流程（CLI --remote-ensure 调）。 */
export async function remoteEnsureLoop(home) {
  const c = config(home)
  const p = paths(home)
  const name = String(c.remote.container || '')
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) return { ok: false, error: '容器名不合法' }
  writeJson(p.remoteLock, { pid: process.pid, at: new Date().toISOString() })
  try {
    const insp = remoteInspect(home, { force: true })
    logLine(home, `远端巡检：${insp.ok ? `${insp.status} running=${insp.running}` : insp.error}`)
    if (!insp.ok) { writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'unreachable', error: insp.error } }); return insp }
    if (insp.status === 'missing') {
      writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'missing', error: `容器 ${name} 不存在` } })
      return { ok: false, error: `容器 ${name} 不存在（先跑天数上的 v41-oneshot*.sh）` }
    }
    if (!insp.running) {
      const r = remoteRun(`docker start ${name}`, { timeout: 60_000 })
      logLine(home, `docker start ${name}：${r.ok ? String(r.out || '').trim().slice(0, 120) : String(r.err || '').slice(0, 160)}`)
      if (!r.ok) {
        writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'start-failed', error: String(r.err || '').slice(0, 300) } })
        return { ok: false, error: 'docker start 失败' }
      }
    }
    writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'loading', startedAt: new Date().toISOString(), container: name } })
    const deadline = Date.now() + Number(c.remote.startWaitMs || 900_000)
    let last = null
    while (Date.now() < deadline) {
      await sleep(15_000)
      last = await probeModels(home, { timeoutMs: 3000 })
      if (last.ok) {
        writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'ready', readyAt: new Date().toISOString(), maxModelLen: last.maxModelLen } })
        logLine(home, `远端容器就绪：${last.dsv41?.id} · max_model_len ${last.maxModelLen}`)
        return { ok: true, ...last }
      }
      writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'loading', waitedSec: Math.round((Date.now() - (deadline - Number(c.remote.startWaitMs))) / 1000), lastError: last.error || '' } })
    }
    writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'timeout', error: last?.error || '等模型加载超时' } })
    return { ok: false, error: '等模型加载超时' }
  } finally {
    const lock = readJson(p.remoteLock, null)
    if (Number(lock?.pid) === process.pid) { try { unlinkSync(p.remoteLock) } catch { /* ignore */ } }
  }
}

/** 停远端容器（lifecycle 打开时，supervisor 收工时调）。默认不跑。 */
export async function stopRemote(home, { why = 'stop', force = false } = {}) {
  const c = config(home)
  if (!c.remote.lifecycle && !force) return { ok: true, skipped: 'remote-lifecycle-off' }
  const name = String(c.remote.container || '')
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) return { ok: false, error: '容器名不合法' }
  const insp = remoteInspect(home, { force: true })
  if (!insp.ok) return { ok: false, error: insp.error }
  if (!insp.running) {
    writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'stopped', stoppedAt: new Date().toISOString() } })
    return { ok: true, already: true }
  }
  const r = remoteRun(`docker stop --time 30 ${name}`, { timeout: Number(c.remote.stopTimeoutMs || 90_000) })
  logLine(home, `docker stop ${name}（${why}）：${r.ok ? 'ok' : String(r.err || '').slice(0, 160)}`)
  if (r.ok) writeState(home, { remote: { ...(readState(home).remote || {}), phase: 'stopped', stoppedAt: new Date().toISOString() } })
  return { ok: r.ok, error: r.ok ? null : String(r.err || '').slice(0, 300) }
}

/* ── 汇总状态（控制台/CLI 用） ───────────────────────────────────────── */

export async function status(home, { models = true, deep = false } = {}) {
  const c = config(home)
  const info = forwardInfo(home)
  const kp = keeperStatus()
  const sup = supervisorStatus(home)
  const st = readState(home)
  const out = {
    enabled: c.enabled,
    config: {
      deployDir: c.deployDir, script: c.script, relayHost: c.relayHost,
      localPort: c.localPort, relayPort: c.relayPort, model: c.model,
      remoteLifecycle: Boolean(c.remote.lifecycle), container: c.remote.container,
      keeperGraceSec: c.keeperGraceSec, checkEverySec: c.checkEverySec,
    },
    forward: info,
    supervisor: sup,
    keeper: kp,
    app: { running: isAppRunning() },
    remote: st.remote || null,
    lastTest: st.lastTest || null,
    logTail: tailLog(home, 12),
  }
  if (models) out.api = await probeModels(home, { timeoutMs: 2500 })
  if (deep && !out.api?.ok) {
    out.relay = probeRelay(home)
  }
  if (deep && c.remote.lifecycle !== undefined) {
    out.remoteInspect = remoteInspect(home, { force: true })
  }
  return out
}

/* 上游诊断只在中继上跑一条只读命令，缓存 20 秒；健康页默认不走这条路。 */
let relayCache = { at: 0, value: null }
function probeRelay(home) {
  const c = config(home)
  if (Date.now() - relayCache.at < 20_000) return relayCache.value
  const r = run('/usr/bin/ssh', [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-o', 'StrictHostKeyChecking=accept-new',
    c.relayHost, `ss -ltn 2>/dev/null | grep -c ":${c.relayPort} "`,
  ], { timeout: 6000 })
  const up = r.ok && Number(String(r.out || '').trim()) > 0
  const value = { ok: up, relayHost: c.relayHost, relayPort: c.relayPort, error: r.ok ? null : String(r.err || '').slice(0, 200) }
  relayCache = { at: Date.now(), value }
  return value
}

export function tailLog(home, n = 12) {
  try {
    return readFileSync(paths(home).logFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-n)
  } catch { return [] }
}

/* ── 插件宿主的两个钩子 ───────────────────────────────────────────────── */

/** 宿主启动：拉起 supervisor（幂等）。不阻塞宿主启动。 */
export function boot(home, { log = () => {} } = {}) {
  try {
    const c = config(home)
    if (!c.enabled) { log('dsv41：配置里关着，不动'); return { ok: false, skipped: 'disabled' } }
    const sup = ensureSupervisor(home, { reason: 'host-boot' })
    log(`dsv41：${sup.ok ? `supervisor pid ${sup.pid}${sup.reused ? '（复用）' : ''}` : `起不来：${sup.error}`}`)
    return sup
  } catch (e) {
    log(`dsv41：boot 出错（已兜住）${e?.message || e}`)
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 宿主卸载：只做「守则里那句」——值守还活着就不动；否则交给 supervisor 的 grace 去收。 */
export function onDispose(home, { log = () => {} } = {}) {
  try {
    const kp = keeperStatus()
    if (kp.alive) { log(`dsv41：插件卸载，但内核值守还在（pid ${kp.pid}），隧道不动`); return { ok: true, skipped: 'keeper-alive' } }
    const sup = supervisorStatus(home)
    log(`dsv41：插件卸载，值守不在；supervisor ${sup.running ? `还在（pid ${sup.pid}）` : '不在'} —— 由它按 grace 收，或下次宿主启动接管`)
    // 不在 dispose 里同步 kill：应用退出时它才刚看不见应用，立刻停会误伤「重启/重载」。
    return { ok: true, delegated: sup.running }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}
