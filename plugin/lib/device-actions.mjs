/**
 * lib/device-actions.mjs —— 「我的设备」页的动作层（P1，2026-11-25 门房）
 * ============================================================================
 * 主人点名要的三个动作（P1）：探测 → 跑一句 → 改名。
 * 边界（施工设计 §三.1）：
 *   · 只走我们自己的通道：LAN 用 /lan/v1/ping 与 /lan/v1/session（lib/lan.mjs），
 *     SSH 用 config.hosts 里的那几台（lib/hosts.mjs 的 runOnHost），不引第三方远控。
 *   · 探测不花模型钱：结果只进内存缓存，30 秒内再点直接回缓存；
 *     但 config.hosts 那几台会把结果落一行到 state/host-probe.json（6 分钟以内算在线，
 *     见 lib/device-presence.mjs）——不然「VPS 一直在线」在台账里永远显示「未探测」。
 *   · 跑一句要花对面那台的模型钱：先登记任务、立刻回 taskId，页面轮询进度；
 *     同一时刻最多 2 条，HTTP 不被模型拖住。
 *   · 改名只改我们自己的显示名（state/devices-alias.json），不动上游/OS 名，也不改设备键。
 *   · 延迟优先（主人 2026-11-25 22:5x「记得要低延迟哦」）：
 *     探测 3 秒超时 / 30 秒缓存 / 连点合并成一次；跑一句流式回块，边跑边能看见字。
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getToken, requestSession } from './lan.mjs'
import { hostRecord, runOnHost } from './hosts.mjs'
import { presenceIdOf, writePresence } from './device-presence.mjs'

export const PROBE_TIMEOUT_MS = 3000
export const PROBE_CACHE_MS = 30_000
export const RUN_DEFAULT_MS = 90_000
export const RUN_MAX_MS = 300_000
const RUN_CONCURRENCY = 2
const TASK_KEEP = 12
const OUTPUT_KEEP = 40_000
const ALIAS_MAX = 40
const ALIAS_FILE = 'state/devices-alias.json'
const KEY_RE = /^[A-Za-z0-9_-]{16,64}$/
const TARGET_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.:[\]_-]+$/

const msgOf = (error) => String((error && error.message) || error || '未知错误')
const channelOf = (device) => String((device && device.channel) || '')
const nameOf = (device) => String((device && (device.name || device.id)) || '设备')
const expandHome = (value) => {
  const text = String(value || '')
  return text.startsWith('~/') ? join(homedir(), text.slice(2)) : text
}

/* ───────────────────────────── 改名（只改我们自己的显示名） ───────────────────────────── */

export function aliasPath(root) {
  return join(root, ALIAS_FILE)
}

/** 控制字符折成空格：显示名要能安全地塞进网页与日志。 */
function cleanAlias(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, ALIAS_MAX)
}

export function loadAliases(root) {
  try {
    const raw = JSON.parse(readFileSync(aliasPath(root), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out = {}
    for (const [key, value] of Object.entries(raw)) {
      if (!KEY_RE.test(key)) continue
      const name = cleanAlias(value)
      if (name) out[key] = name
    }
    return out
  } catch {
    return {}
  }
}

/** 传空 alias = 改回原名。返回最新的整张别名表，页面不用再拉一次。 */
export function renameDevice(root, key, alias) {
  const id = String(key || '')
  if (!KEY_RE.test(id)) return { ok: false, error: '设备键不对：只认 /api/devices 给的那个 key' }
  const name = cleanAlias(alias)
  if (String(alias == null ? '' : alias).trim() && !name) return { ok: false, error: '显示名不能只有控制字符' }
  const aliases = loadAliases(root)
  if (name) aliases[id] = name
  else delete aliases[id]
  if (Object.keys(aliases).length > 200) return { ok: false, error: '显示名超过 200 条了，先清一清再改' }
  mkdirSync(join(root, 'state'), { recursive: true })
  const target = aliasPath(root)
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(aliases, null, 2), 'utf8')
  // 原子换名：下一次读不会撞上写了一半的文件。
  renameSync(tmp, target)
  return { ok: true, key: id, alias: name, count: Object.keys(aliases).length, aliases }
}

/* ───────────────────────────── 探测（短超时 + 缓存，不发模型） ───────────────────────────── */

const probeCache = new Map() // key -> { at, result }
const inFlight = new Map() // key -> Promise（连点两下只真探一次）

export function clearProbeCache() {
  probeCache.clear()
  inFlight.clear()
}

function cacheHit(key, now) {
  const hit = probeCache.get(key)
  if (!hit) return null
  const age = Math.max(0, now - hit.at)
  return age < PROBE_CACHE_MS ? { ...hit.result, cached: true, ageMs: age } : null
}

/**
 * 探测一台：LAN 直连 ping / SSH 直连 echo / 本机看进程。
 * 返回 { ok, channel, ms, detail, error?, code?, cached } —— 失败也是数据，不抛。
 */
export async function probeDevice(root, device, { now = Date.now(), fetchImpl = fetch, run = runCommand } = {}) {
  const key = String((device && device.key) || '')
  if (!key) return { ok: false, code: 'bad_device', error: '没有设备键，先刷新设备表' }
  const hit = cacheHit(key, now)
  if (hit) return hit
  if (inFlight.has(key)) return inFlight.get(key)
  const pending = probeOnce(root, device, { now, fetchImpl, run }).finally(() => inFlight.delete(key))
  inFlight.set(key, pending)
  return pending
}

async function probeOnce(root, device, { now, fetchImpl, run }) {
  const key = String(device.key)
  const channel = channelOf(device)
  let result
  if (channel === 'self') result = probeSelf()
  else if (channel === 'lan') result = await probeLan(device, { fetchImpl })
  else if (channel === 'ssh') result = await probeSsh(root, device, { run })
  else result = { ok: false, code: 'no_channel', channel: '', error: '这台只有台账记录，没有能探测的地址' }
  const value = { ...result, at: now }
  probeCache.set(key, { at: now, result: value })
  // 探完落一行证据：静态主机按 config.hosts 的 id，局域网邻居按 地址:端口。
  // 页面之外，设备台账也读得到——不然「机器明明在」在页面上永远是「未知」。
  const presenceId = presenceIdOf(device)
  if (presenceId) writePresence(root, presenceId, value)
  return { ...value, cached: false }
}

function probeSelf() {
  const uptimeSec = Math.round(process.uptime())
  return {
    ok: true,
    channel: 'self',
    ms: 0,
    detail: `本机采集进程在跑（已 ${uptimeSec}s）`,
    info: { where: 'local', platform: process.platform, uptimeSec },
  }
}

async function probeLan(device, { fetchImpl }) {
  const where = `${device.host}:${device.port}`
  if (!device.host || !device.port) {
    return { ok: false, channel: 'lan', code: 'no_address', error: 'LAN 记录里没有地址或端口' }
  }
  const started = Date.now()
  try {
    const res = await fetchImpl(`http://${device.host}:${device.port}/lan/v1/ping`, {
      headers: { 'x-we-token': getToken() },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    const body = await res.json().catch(() => ({}))
    const ms = Date.now() - started
    if (!res.ok) {
      return {
        // 有 HTTP 回应就是「这台机器醒着」，只是不认令牌；台账据此说清楚，不写成「未知」。
        responded: true, ok: false, channel: 'lan', ms,
        code: String((body && body.error) || `http_${res.status}`),
        detail: `${where} 有回应，但拒绝了请求`,
        error: res.status === 401
          ? '对方不认这把令牌（两边 state/lan-token.txt 不一致）'
          : `LAN 探测失败：HTTP ${res.status}`,
      }
    }
    return {
      responded: true, ok: true, channel: 'lan', ms,
      detail: `LAN 直连 ${where} 回应 ${ms}ms`,
      info: { device: (body && body.from) || '', at: (body && body.ts) || null },
    }
  } catch (error) {
    return {
      ok: false, channel: 'lan', ms: Date.now() - started,
      code: error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable',
      error: error && error.name === 'TimeoutError'
        ? `LAN 探测超时（${PROBE_TIMEOUT_MS / 1000} 秒）：${where}`
        : `连不上 ${where}（关机或不在同一网段）`,
    }
  }
}

/** ssh 的实参单独抽出来：测试只验「怎么拼」，不真的连机器。
 *  钥匙来自 config.hosts[hostId].key（设备键是哈希，不是路径），没配就用默认私钥。 */
export function sshProbeArgs(device, identity = '') {
  const target = String((device && device.target) || '')
  if (!target) throw new Error('ssh 主机缺 target（如 root@1.2.3.4）')
  if (!TARGET_RE.test(target)) throw new Error(`target 形状不对：${target}`)
  const args = [
    '-p', String(Number(device.port) || 22),
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=4',
    '-o', 'StrictHostKeyChecking=accept-new',
  ]
  const key = expandHome(identity || '~/.ssh/id_ed25519')
  if (key) args.push('-i', key)
  args.push(target, 'echo WE_OK')
  return args
}

async function probeSsh(root, device, { run }) {
  let args
  try {
    const host = device.hostId ? hostRecord(root, device.hostId) : null
    args = sshProbeArgs(device, String((host && host.key) || ''))
  } catch (error) {
    return { ok: false, channel: 'ssh', code: 'bad_target', error: msgOf(error) }
  }
  const started = Date.now()
  const result = await run('ssh', args, { timeoutMs: 8000 })
  const ms = Date.now() - started
  if (result.ok && String(result.stdout || '').includes('WE_OK')) {
    return { ok: true, channel: 'ssh', ms, detail: `SSH 通到 ${device.target}（${ms}ms）` }
  }
  return {
    ok: false, channel: 'ssh', ms,
    code: result.timedOut ? 'timeout' : 'unreachable',
    error: result.timedOut
      ? `SSH 超时（8 秒）：${device.target}`
      : `SSH 不通：${device.target}（${String(result.stderr || '').trim().split('\n').slice(-1)[0] || `exit ${result.code}`}）`,
  }
}

/** 跑一条外部命令（不经过 shell，参数是数组）：超时自己杀，别让按钮挂着。 */
export function runCommand(file, args, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      return finish({ ok: false, stdout: '', stderr: msgOf(error), code: -1 })
    }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish({ ok: false, stdout, stderr, timedOut: true, code: -1 })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk) => { stdout = (stdout + String(chunk)).slice(-4000) })
    child.stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-2000) })
    child.on('error', (error) => {
      clearTimeout(timer)
      finish({ ok: false, stdout, stderr: stderr || msgOf(error), code: -1 })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish({ ok: code === 0, stdout, stderr, code })
    })
  })
}

/* ───────────────────────────── 跑一句（先回 taskId，再轮询进度） ───────────────────────────── */

const tasks = new Map()
let seq = 0

const runningCount = () => [...tasks.values()].filter((task) => task.status === 'running').length

function taskView(task, { tail = 6000 } = {}) {
  const output = String(task.output || '')
  return {
    id: task.id, key: task.key, name: task.name, channel: task.channel,
    prompt: task.prompt, status: task.status, ok: task.ok ?? null,
    startedAt: task.startedAt, endedAt: task.endedAt || null,
    ms: task.ms || 0, error: task.error || '',
    output: tail && output.length > tail ? output.slice(-tail) : output,
    truncated: Boolean(tail) && output.length > tail,
  }
}

export function getTask(id, opts) {
  const task = tasks.get(String(id || ''))
  return task ? taskView(task, opts) : null
}

export function listTasks({ limit = TASK_KEEP } = {}) {
  return [...tasks.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, limit)
    .map((task) => taskView(task, { tail: 1200 }))
}

export function clearTasks() {
  tasks.clear()
  seq = 0
}

function pruneTasks() {
  const finished = [...tasks.values()]
    .filter((task) => task.status !== 'running')
    .sort((a, b) => b.startedAt - a.startedAt)
  for (const task of finished.slice(TASK_KEEP)) tasks.delete(task.id)
}

function finishTask(task, { ok, ms, error }) {
  if (task.status !== 'running') return
  task.status = ok ? 'done' : 'failed'
  task.ok = Boolean(ok)
  task.endedAt = Date.now()
  if (Number.isFinite(ms) && ms >= 0) task.ms = ms
  if (error) task.error = String(error).slice(0, 400)
}

/** 跑一句：登记任务后立刻返回，模型在后台跑；页面按 id 轮询。
 *  deps 只给测试注入（requestSession / runOnHost），生产不传。 */
export function startRun(root, device, prompt, { timeoutSec, now = Date.now(), deps = {} } = {}) {
  const key = String((device && device.key) || '')
  const text = String(prompt == null ? '' : prompt).trim()
  if (!key) return { ok: false, code: 'bad_device', error: '没有设备键，先刷新设备表' }
  if (!text) return { ok: false, code: 'empty_prompt', error: '要说一句什么？' }
  if (text.length > 4000) return { ok: false, code: 'too_long', error: '这句话太长了（>4000 字）' }
  const channel = channelOf(device)
  if (channel !== 'lan' && channel !== 'ssh') {
    return {
      ok: false, code: 'no_channel',
      error: channel === 'self' ? '本机就在这儿：直接跟我说' : '这台没有能跑话的通道（只有地址或只有台账）',
    }
  }
  if (channel === 'ssh' && !device.hostId) {
    return { ok: false, code: 'no_host_id', error: '这台 SSH 主机不在 config.hosts 里，没法定通道' }
  }
  if (runningCount() >= RUN_CONCURRENCY) {
    return { ok: false, code: 'busy', error: `同时最多跑 ${RUN_CONCURRENCY} 句，等一条回来再发` }
  }
  const seconds = Number(timeoutSec)
  const limitMs = Math.min(RUN_MAX_MS, Math.max(10_000, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : RUN_DEFAULT_MS))
  const task = {
    id: `dvt_${now.toString(36)}_${++seq}`,
    key, name: nameOf(device), channel, prompt: text,
    status: 'running', startedAt: now, endedAt: null, ok: null, error: '', ms: 0, output: '',
  }
  tasks.set(task.id, task)
  pruneTasks()
  task.done = execute(root, task, device, text, limitMs, deps)
    .catch((error) => finishTask(task, { ok: false, error: msgOf(error) }))
  return { ok: true, task: taskView(task) }
}

/** 等一条任务跑完（测试与收尾用）；不在了返回 null。 */
export async function awaitTask(id) {
  const task = tasks.get(String(id || ''))
  if (!task) return null
  await task.done?.catch(() => {})
  return taskView(task)
}

async function execute(root, task, device, prompt, limitMs, deps = {}) {
  const session = deps.requestSession || requestSession
  const onHost = deps.runOnHost || runOnHost
  const timeoutSec = Math.round(limitMs / 1000)
  if (task.channel === 'lan') {
    if (!device.host || !device.port) {
      return finishTask(task, { ok: false, error: 'LAN 记录里没有地址或端口' })
    }
    const result = await session({ host: device.host, port: device.port }, prompt, {
      timeoutSec,
      stream: true,
      onChunk: (chunk) => { task.output = (task.output + chunk).slice(-OUTPUT_KEEP) },
    })
    // 流式没吐字（对端退回整包）时，用最终结果补上。
    if (!task.output && result.output) task.output = String(result.output).slice(-OUTPUT_KEEP)
    return finishTask(task, {
      ok: result.ok,
      ms: Number.isFinite(result.ms) ? result.ms : Date.now() - task.startedAt,
      error: result.error || (result.ok ? '' : `对面没跑成（http ${result.http || '?'}）`),
    })
  }
  const result = await onHost(root, prompt, { timeoutSec, hostId: device.hostId })
  const output = String(result.output || '')
  if (output) task.output = (task.output + output).slice(-OUTPUT_KEEP)
  finishTask(task, {
    ok: result.ok,
    ms: Number.isFinite(result.ms) ? result.ms : Date.now() - task.startedAt,
    error: result.ok ? '' : (result.error || 'SSH 那句没跑成'),
  })
}
