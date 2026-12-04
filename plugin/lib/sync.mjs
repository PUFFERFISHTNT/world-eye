/**
 * lib/sync.mjs —— 多设备：用服务器上的 bare git 仓当同步中枢
 *
 * 旧版 Git 同步，通过部署者为工作区配置的远端执行拉取和推送。
 * 这条路径仍服务于兼容和迁移；启用共享记忆权威后，记忆写入
 * 由权威和设备授权控制，不以旧工作区是否成功推送作为确认。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, basename } from 'node:path'
import { withLegacyMemoryMaintenance } from '../kernel/memory-write-lock.mjs'

const run = (cwd, args, { timeout = 60_000 } = {}) => new Promise((resolve) => {
  execFile('git', args, {
    cwd,
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    /* 2026-11-15 15:5x：push 三连挂在 `send-pack: unexpected disconnect while reading sideband packet`，
       换 `-o ControlMaster=no -o ControlPath=none` 立刻推上去了——是 ~/.ssh/config 的 ControlMaster
       （ControlPath ~/.ssh/cm/）留下了一条坏掉的长连接，git 复用它就断在半路。git 别的操作不需要复用，
       一律走独立连接，别让一条坏 socket 把同步一直噎住。 */
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ControlMaster=no -o ControlPath=none' },
  }, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout || ''), err: String(stderr || ''), error: err?.message || '' }))
})

export const deviceName = (cfg = {}) => String(cfg.device?.name || hostname() || 'unknown').toLowerCase().replace(/[^\w.-]+/g, '-')

/* ── 真同步时间账本（2026-10-24 19:1x 主人要）────────────────────────────
 * 设置页原来只有「上次 fetch」——那只是 git 检查时间，不是真传了东西。
 * 这里按「真发生了什么」写 state/sync-times.json（本机运行时，不同步）：
 *   · 下载（pull）：拉完上游 ref 真的变了才记，数量 = 新进来的提交数。
 *   · 上传（push）：真有领先提交、push 成功才记；只 fetch 不动这两行。
 *   · 每次尝试都更新 lastCheckAt / lastOk / lastError，供面板单独显示「上次检查」。
 */
const timesPath = (root) => join(root, 'state', 'sync-times.json')
const readTimes = (root) => { try { return JSON.parse(readFileSync(timesPath(root), 'utf8')) || {} } catch { return {} } }
const writeTimes = (root, patch) => {
  try {
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(timesPath(root), JSON.stringify({ ...readTimes(root), ...patch }, null, 2), 'utf8')
  } catch { /* 记不上不影响同步本身 */ }
}

/** 拉 + 提交 + 推。返回每一步的结果（不会抛） */
export async function sync(root, options = {}) {
  if (!existsSync(join(root, '.git'))) return { ok: false, error: '这个目录还不是 git 仓（缺 .git）', steps: [] }
  const result = await withLegacyMemoryMaintenance(root, () => syncCheckout(root, options))
  return { steps: [], ...result }
}

async function syncCheckout(root, { device = '', message = '', allowPush = true }) {
  const steps = []
  const git = (args, opts) => run(root, args, opts)
  const refOf = async (ref) => {
    const r = await git(['rev-parse', '--verify', '--quiet', ref])
    return r.ok ? String(r.out || '').trim() : ''
  }
  const countRange = async (range) => {
    const r = await git(['rev-list', '--count', range])
    return r.ok ? Number(String(r.out || '').trim()) || 0 : null
  }

  // 0) 设备心跳
  try {
    const dir = join(root, 'devices')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${device || 'unknown'}.json`), JSON.stringify({
      name: device || 'unknown', platform: process.platform, node: process.version, lastSeen: Date.now(), lastSeenIso: new Date().toISOString(),
    }, null, 2), 'utf8')
  } catch { /* 心跳失败不影响同步 */ }

  const upBefore = await refOf('@{upstream}')
  const pull = await git(['pull', '--rebase', '--autostash', '--no-edit'], { timeout: 120_000 })
  steps.push({ step: 'pull', ...pull })
  // 上游 ref 只会在 fetch 真的带回新提交时移动；本地 rebase 改写自己的提交不会动它。
  const upAfter = await refOf('@{upstream}')
  const pullChanged = Boolean(upBefore && upAfter && upBefore !== upAfter)
  const pullCount = pullChanged ? await countRange(`${upBefore}..${upAfter}`) : 0
  // pull 失败常见于第一次/冲突：不硬失败，继续试着提交推送（人工再处理）
  const status = await git(['status', '--porcelain'])
  const changed = String(status.out || '').split(/\r?\n/).filter(Boolean)
  // 设备心跳（devices/*.json 的 lastSeen）每次同步都会变。只有它变的时候不算「有东西要传」：
  // 不提交、不推送，否则每轮同步都多一条心跳提交，「上传」时间也就永远等于检查时间了。
  // 等到真有内容变更时，它会一起被提交。
  const onlyHeartbeat = changed.length > 0 && changed.every((l) => /\sdevices\//.test(l))
  const dirty = changed.length > 0 && !onlyHeartbeat
  if (dirty) {
    const add = await git(['add', '-A'])
    steps.push({ step: 'add', ...add })
  } else steps.push({ step: 'add', skipped: onlyHeartbeat ? 'only-device-heartbeat' : 'clean' })
  let commit = { ok: true, skipped: 'nothing-to-commit' }
  if (dirty) {
    commit = await git(['commit', '-m', message || `sync: ${device || 'device'} ${new Date().toISOString()}`])
    steps.push({ step: 'commit', ...commit })
  } else steps.push({ step: 'commit', skipped: true })
  let push = { ok: true, skipped: 'disabled' }
  let aheadBeforePush = null
  if (allowPush) {
    // 先把「领先上游几个提交」量出来：push 之后这个数就归零了。
    aheadBeforePush = await countRange('@{upstream}..HEAD')
    push = await git(['push', 'origin', 'HEAD'], { timeout: 120_000 })
    steps.push({ step: 'push', ...push })
  }
  const ok = pull.ok && (commit.ok || commit.skipped) && (push.ok || push.skipped)
  // 真上传：有领先提交（拿不到上游时退回看 push 输出，排除 Everything up-to-date）+ push 成功
  const pushSaid = `${push.out || ''}${push.err || ''}`
  const pushChanged = Boolean(allowPush && push.ok && !push.skipped) && (
    aheadBeforePush === null ? !/Everything up-to-date/i.test(pushSaid) : aheadBeforePush > 0
  )
  writeTimes(root, {
    lastCheckAt: new Date().toISOString(),
    lastOk: ok,
    lastError: ok ? '' : String(pull.error || commit.error || push.error || '').slice(0, 300),
    ...(pullChanged ? { lastPullAt: new Date().toISOString(), lastPullCount: pullCount ?? 0 } : {}),
    ...(pushChanged ? { lastPushAt: new Date().toISOString(), lastPushCount: aheadBeforePush ?? null } : {}),
  })
  return {
    ok, device: device || 'unknown', pulled: pull.out || '', committed: commit.skipped ? '' : (commit.out || ''),
    pushed: push.skipped ? '' : (push.out || ''), steps,
    transfer: { pullCount: pullChanged ? pullCount ?? 0 : 0, pushCount: pushChanged ? aheadBeforePush ?? 0 : 0 },
  }
}

/* ─────────────── 任务队列（tasks/*.json，git 就是队列） ─────────────── */

const TASK_DIR = (root) => join(root, 'tasks')

const readTasks = (root) => {
  const dir = TASK_DIR(root)
  if (!existsSync(dir)) return []
  const out = []
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    try {
      const t = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      out.push({ ...t, _file: f })
    } catch { /* 坏文件跳过 */ }
  }
  return out
}

const writeTask = (root, task) => {
  const dir = TASK_DIR(root)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const f = join(dir, `${task.id}.json`)
  writeFileSync(f, JSON.stringify({ ...task, updatedAt: new Date().toISOString() }, null, 2), 'utf8')
  return f
}

/* ── 任务契约 v1（2026-11-23，照 dsh-mesh contract-v1 抄形状，见 self/design-mesh-seam.md）──
 * 老任务文件没有这几个字段也照常读：调用方一律走 normFiles/normAttachments，缺了就是空数组。
 *   files[]        文件往来记录 {name,size,direction:'in'|'out',localPath,remotePath,status}
 *   attachments[]  派发时带过去的文件 {name,size,path}（path 相对中枢仓根，例如 attach/<taskId>/a.png）
 *   offlineReason  派发时目标不在线 → 'target-offline'；任务照旧挂着，设备一上线就能认领
 */
const ONLINE_MS = 15 * 60_000

const asList = (v) => (Array.isArray(v) ? v : (typeof v === 'string' && v.trim() ? v.split(',').map((s) => s.trim()).filter(Boolean) : []))

export const normFiles = (list) => asList(list).map((f) => (typeof f === 'string'
  ? { name: basename(f), size: 0, direction: 'out', localPath: '', remotePath: f, status: 'declared' }
  : {
    name: String(f?.name || '').slice(0, 200),
    size: Number(f?.size) || 0,
    direction: f?.direction === 'in' ? 'in' : 'out',
    localPath: String(f?.localPath || ''),
    remotePath: String(f?.remotePath || ''),
    status: String(f?.status || 'unknown'),
  })).filter((f) => f.name)

export const normAttachments = (list) => asList(list).map((a) => (typeof a === 'string'
  ? { name: basename(a), size: 0, path: a }
  : { name: String(a?.name || basename(String(a?.path || ''))), size: Number(a?.size) || 0, path: String(a?.path || '') }
)).filter((a) => a.path)

/** 目标设备在不在线（心跳 15 分钟内）。*/
export function deviceOnline(root, id) {
  const f = join(root, 'devices', `${String(id).toLowerCase()}.json`)
  try {
    const d = JSON.parse(readFileSync(f, 'utf8'))
    return Date.now() - Number(d.lastSeen || 0) < ONLINE_MS
  } catch { return false }
}

export const taskId = () => `t_${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}_${Math.random().toString(36).slice(2, 7)}`

export function createTask(root, { target = '*', title = '', detail = '', from = '', files = [], attachments = [], timeoutSec } = {}) {
  if (!String(title).trim()) return { ok: false, error: '任务要有标题' }
  const tgt = String(target || '*').trim().toLowerCase()
  const t = {
    id: taskId(), target: tgt, from, title: String(title).trim(), detail: String(detail || ''),
    status: 'pending', createdAt: new Date().toISOString(), claimedBy: '', claimedAt: '', result: '', doneAt: '',
    files: normFiles(files),
    attachments: normAttachments(attachments),
    // 目标不在线不拦着建单，只标出来 —— 设备上线认领时清掉
    offlineReason: tgt !== '*' && !deviceOnline(root, tgt) ? 'target-offline' : '',
    ...(Number(timeoutSec) > 0 ? { timeoutSec: Number(timeoutSec) } : {}),
  }
  writeTask(root, t)
  return { ok: true, task: t }
}

export function listTasks(root, { status = '', target = '' } = {}) {
  return readTasks(root)
    .filter((t) => (!status || t.status === status) && (!target || t.target === target || t.target === '*'))
    .map(({ _file, ...t }) => t)
}

export function claimTask(root, id, device) {
  const t = readTasks(root).find((x) => x.id === id)
  if (!t) return { ok: false, error: '没有这个任务' }
  if (t.status !== 'pending') return { ok: false, error: `任务状态是 ${t.status}，不能认领` }
  const next = { ...t, status: 'claimed', claimedBy: device, claimedAt: new Date().toISOString(), offlineReason: '' }
  delete next._file
  writeTask(root, next)
  return { ok: true, task: next }
}

export function finishTask(root, id, { result = '', ok = true, files = [], offlineReason = '' } = {}) {
  const t = readTasks(root).find((x) => x.id === id)
  if (!t) return { ok: false, error: '没有这个任务' }
  const next = {
    ...t,
    status: ok ? 'done' : 'failed',
    result: String(result).slice(0, 8000),
    doneAt: new Date().toISOString(),
    files: normFiles([...normFiles(t.files), ...normFiles(files)]),
    ...(offlineReason ? { offlineReason: String(offlineReason) } : {}),
  }
  delete next._file
  writeTask(root, next)
  return { ok: true, task: next }
}

/** 设备列表（读 devices/*.json，按最后心跳排序） */
export function deviceList(root) {
  const dir = join(root, 'devices')
  if (!existsSync(dir)) return []
  const out = []
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const d = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      out.push({ ...d, online: Date.now() - Number(d.lastSeen || 0) < 15 * 60_000 })
    } catch { /* 跳过 */ }
  }
  return out.sort((a, b) => Number(b.lastSeen || 0) - Number(a.lastSeen || 0))
}
