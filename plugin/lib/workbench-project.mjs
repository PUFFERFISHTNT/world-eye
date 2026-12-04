/**
 * lib/workbench-project.mjs —— 工坊「项目档」
 * ============================================================================
 * 主人 2026-11-03 02:33 定的规矩（这条文件就是照它写的）：
 *   「每次启用工坊要根据工人任务情况每次来配置思考程度、模型（现在就一个不要调整）、
 *     权限等级和工作区。你的权限最高，管理员权限其次，工人权限最低。」
 *   「如果一个工人要给另一个工人交接信息，那就需要一个群聊的公共区，公共区是这个群聊里面的
 *     工人都可以访问的。把文件放到公共区就行。」
 *   「不要弄一个每个工人自己长久的工作区，如果之前建了就删掉。」
 *   「工人一般只能在自己工作区工作，如果想要权限命令做一些事情，他可以向他更高一级的单位申请权限，
 *     有管理员就是向管理员申请，如果没有就是向你申请。一般情况下你需要进行核查情况，如果不是危险
 *     命令可以通过。不通过要给理由给他。」
 *   「工坊完成了你的任务，你就开始进行整理，先工人关机，工人关机后只会保留上次的模型和思考程度，
 *     不会保留工作区和权限。所以你需要每次手动配置。」
 *
 * 所以这里不存「工人的院子」，只存**一次启用 = 一个项目档**：
 *
 *   workbench/projects/<projectId>/
 *     project.json          # 这次启用的配置快照（谁、什么权限、什么档位、哪个工作区）
 *     public/               # 公共区：群里所有工人都能读；管理员能直接写，工人写走 share/outbox
 *     w/<workerId>/         # 工人自己的工作区（临时；项目一关就删）
 *       out/                # 产物
 *       public -> ../../public   # 工作区里也能直接看到公共区
 *       public-outbox/      # 写不进公共区时的中转（宿主 sync 搬过去）
 *     records/              # 收工时留下的记录（工单/聊天/权限决议/简报）
 *     kept/                 # 从工作区里挑出来的有用文件（按项目留）
 *     perms.jsonl           # 权限申请与决议（append-only）
 *
 * 权限不是嘴上说说，落在进程上：
 *   · boss（我）       danger-full-access —— 只在我自己的会话里，工人没有
 *   · admin（管理员）  workspace-write，cwd = 项目根 → 能写整个项目（含公共区、别人的工作区）
 *   · worker（工人）   workspace-write，cwd = 自己的工作区 → 只能写自己那一格
 * 环境变量 DSH_PERMISSION_MODE 是 dsh-base 的正式口子（见 lib/reload.mjs 的注释）；
 * 派单时必须按这个工人的角色显式传，不能继承我这边的高权限。
 * ============================================================================
 */
import {
  appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { execSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { wbDir, workers, state as wbState, finishTask as wbFinishTask } from './workbench.mjs'
import * as wbChat from './workbench-chat.mjs'

const nowIso = () => new Date().toISOString()
const readJson = (f, d = null) => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return d } }
const writeJson = (f, o) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(o, null, 2) + '\n') }
const readJsonl = (f) => {
  try {
    return readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}
const appendl = (f, o) => { mkdirSync(dirname(f), { recursive: true }); appendFileSync(f, JSON.stringify(o) + '\n') }
/** 记账是旁证：工人沙箱里写不进项目级 records 是正常的，不能让主流程崩。 */
const appendlSafe = (f, o) => { try { appendl(f, o); return true } catch { return false } }
const newId = (p = 'pj') => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
const copyDir = (src, dst) => { if (existsSync(src)) { mkdirSync(dst, { recursive: true }); cpSync(src, dst, { recursive: true, force: true }) } }

/* ── 公共区自动接力（2026-11-03 03:0x 主人：「白名单开吧，这样交接快一点」） ─────────
 * 工人的沙箱只有一格可写，写不进项目 public/；所以交接文件落工作区 public-outbox/，
 * 由这个每 2 秒跑一次的常驻进程搬进 public/<工人>/。对工人来说交出去几秒就到公共区。 */
const RELAY = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'wb-relay.mjs')

export function startPublicRelay(project, root) {
  try {
    if (!project?.dir) return { ok: false, error: '没有项目档' }
    const pidFile = join(project.dir, '.relay.pid')
    try {
      const old = Number(String(readFileSync(pidFile, 'utf8')).trim())
      if (old && (() => { try { process.kill(old, 0); return true } catch { return false } })()) return { ok: true, pid: old, existing: true }
    } catch { /* 没有旧 pid */ }
    const child = spawn(process.execPath, [RELAY, '--project', project.id], {
      detached: true, stdio: 'ignore',
      env: { ...process.env, WORLD_EYE_HOME: root },
    })
    child.unref()
    return { ok: true, pid: child.pid }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

export function stopPublicRelay(project) {
  try {
    const pidFile = join(project.dir, '.relay.pid')
    const pid = Number(String(readFileSync(pidFile, 'utf8')).trim())
    if (pid) {
      try { process.kill(pid, 'SIGTERM') } catch { /* 早退了 */ }
      try { unlinkSync(pidFile) } catch { /* ignore */ }
      return { ok: true, pid }
    }
  } catch { /* 没有 pid 文件 */ }
  return { ok: false }
}

export const projectsDir = (root) => join(wbDir(root), 'projects')

export function listProjects(root) {
  const d = projectsDir(root)
  if (!existsSync(d)) return []
  return readdirSync(d)
    .map((name) => readJson(join(d, name, 'project.json'), null))
    .filter(Boolean)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
}

export function loadProject(id, root) {
  if (!id) return null
  return readJson(join(projectsDir(root), id, 'project.json'), null)
}

/** 当前开着的项目档（一次只许开一个，收工清场后才开下一个）。 */
export function currentProject(root) {
  return listProjects(root).find((p) => p.status === 'open') || null
}

export function memberOf(project, workerId) {
  if (!project) return null
  return (project.members || []).find((m) => m.worker === workerId) || null
}

/** 解析这一单用哪个项目档 / 哪一格工作区；没有开项目就报错（不允许再回退到长久院子）。 */
export function resolveProject({ projectId = '', workerId = '', root } = {}) {
  const project = projectId ? loadProject(projectId, root) : currentProject(root)
  if (!project) {
    return { ok: false, error: '现在没有开着的项目档。按主人 11-03 的规矩，每次启用工坊都要先手动配置：node scripts/workbench.mjs project new --file <spec.json>（或 --title/--members）' }
  }
  if (project.status !== 'open') return { ok: false, error: `项目档 ${project.id} 已经收工了，不能再派单` }
  if (!workerId) return { ok: true, project }
  const m = memberOf(project, workerId)
  if (!m) return { ok: false, error: `${workerId} 不在项目档 ${project.id} 里；这次启用没给它配置工作区/权限。要它干就 project close 后重开一份配置，或显式加人` }
  return { ok: true, project, member: m }
}

/** 把成员表归一化：角色、档位、工作区、权限模式全部钉死在这次配置里。 */
function normalizeMembers({ project, members = [], root }) {
  const roster = new Map(workers(root).map((w) => [w.id, w]))
  const dir = project.dir
  const out = []
  for (const raw of members) {
    const id = String(raw.worker || raw.id || '').trim()
    const w = roster.get(id)
    if (!w) throw new Error(`没有这个工人：${id || '(空)'}`)
    const role = raw.role === 'admin' ? 'admin' : 'worker'
    const wsDir = join(dir, 'w', id)
    mkdirSync(join(wsDir, 'out'), { recursive: true })
    /* 工作区里的 public 是公共区的入口。用相对软链，项目搬走也还能指对。 */
    const link = join(wsDir, 'public')
    try {
      if (existsSync(link) || isSymlink(link)) unlinkSync(link)
      symlinkSync(join('..', '..', 'public'), link, 'dir')
    } catch { /* 建不出软链不算失败：share 命令还有 outbox 兜底 */ }
    out.push({
      worker: id,
      name: w.name || id,
      role,
      /** 会话从哪儿起：管理员站在项目根（能写公共区和别人的工作区），工人站在自己那格 */
      cwd: role === 'admin' ? dir : wsDir,
      workspace: wsDir,
      permission: role === 'admin' ? 'workspace-write' : 'workspace-write',
      effort: String(raw.effort || 'low'),
      /* 2026-11-25：这一档的工人用哪个后端（dsh=默认 / codex）。空=按工人记录和全局配置兜底。 */
      backend: raw.backend ? String(raw.backend).toLowerCase() : '',
      model: raw.model && raw.model.provider ? raw.model : null,
      note: String(raw.note || ''),
    })
  }
  return out
}

const isSymlink = (p) => { try { return lstatSync(p).isSymbolicLink() } catch { return false } }

/**
 * 开一个项目档。members 里每条：{worker, role: admin|worker, effort, model?, note?}
 * 模型默认全局那一只（主人 11-03：「模型现在就一个不要调整」），这里只留覆盖口。
 */
export function openProject({ title = '', note = '', members = [], groupName = '', model = null, root } = {}) {
  const open = currentProject(root)
  if (open) {
    return { ok: false, error: `项目档 ${open.id}（${open.title}）还没收工。先 project close ${open.id}，把人和工作区清掉再开新的（主人 11-03：不保留长久工作区）` }
  }
  if (!members.length) return { ok: false, error: '至少配一个工人：--members "video:worker:medium,audit:admin:high"' }
  const id = newId()
  const dir = join(projectsDir(root), id)
  const project = {
    id, title: title || `工坊 · ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    note, at: nowIso(), status: 'open', closedAt: '',
    dir,
    public: join(dir, 'public'),
    group: '', groupName: '',
    model: model || null,
    members: [],
    admins: [],
  }
  try {
    mkdirSync(join(dir, 'public'), { recursive: true })
    mkdirSync(join(dir, 'records'), { recursive: true })
    mkdirSync(join(dir, 'kept'), { recursive: true })
    project.members = normalizeMembers({ project, members, root })
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    return { ok: false, error: String(e?.message || e) }
  }
  project.admins = project.members.filter((m) => m.role === 'admin').map((m) => m.worker)
  /* 公共区挂在群上：建一个这次启用的群，成员就是项目里的人（+ 管理员）。 */
  const memberIds = project.members.map((m) => m.worker)
  if (memberIds.length > 1) {
    const g = wbChat.createGroup({
      name: groupName || project.title,
      members: memberIds,
      admin: project.admins[0] || '',
      by: 'boss',
      root,
    })
    if (g.ok) { project.group = g.group.id; project.groupName = g.group.name }
  }
  writeJson(join(dir, 'project.json'), project)
  appendl(join(dir, 'records', 'events.jsonl'), { at: project.at, kind: 'open', project: id, title: project.title, members: project.members.map((m) => `${m.worker}:${m.role}:${m.effort}`) })
  /* 公共区自动接力：工人 share 出去的文件几秒内搬进 public/（见文件头）。 */
  const relay = startPublicRelay(project, root)
  appendl(join(dir, 'records', 'events.jsonl'), { at: nowIso(), kind: relay.ok ? 'relay-start' : 'relay-fail', pid: relay.pid || 0, error: relay.error || '' })
  return { ok: true, project, relay }
}

/**
 * 中途加一个人进项目档（角色/档位现配）。2026-11-03 03:1x 主人问「管理员的角色工人写得怎么样，
 * 比如值守」——巡检要能以管理员身份进项目，不能为了它重开整个档。
 */
export function addMember({ projectId = '', worker, role = 'admin', effort = 'high', root } = {}) {
  const p = projectId ? loadProject(projectId, root) : currentProject(root)
  if (!p) return { ok: false, error: '没有开着的项目档' }
  if (p.status !== 'open') return { ok: false, error: `项目档 ${p.id} 已经收工了` }
  const id = String(worker || '').trim()
  const had = (p.members || []).find((m) => m.worker === id)
  if (had) return { ok: true, member: had, existing: true }
  let m
  try {
    ;[m] = normalizeMembers({ project: p, members: [{ worker: id, role, effort }], root })
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
  p.members = [...(p.members || []), m]
  p.admins = p.members.filter((x) => x.role === 'admin').map((x) => x.worker)
  writeJson(join(p.dir, 'project.json'), p)
  if (p.group) {
    try {
      const g = wbChat.listGroups(root).find((x) => x.id === p.group)
      if (g) wbChat.updateGroup({ id: p.group, members: [...g.members, id], by: 'boss', root })
    } catch { /* 拉不进群不影响派单 */ }
  }
  appendl(join(p.dir, 'records', 'events.jsonl'), { at: nowIso(), kind: 'add-member', worker: id, role, effort })
  return { ok: true, member: m }
}

/** 项目档自述（给人看的一段）。 */
export function describeProject(project) {
  if (!project) return '(没有开着的项目档)'
  const lines = []
  lines.push(`${project.id} · ${project.title} · ${project.status === 'open' ? '开着' : '已收工'}`)
  if (project.note) lines.push(`说明：${project.note}`)
  if (project.group) lines.push(`群：${project.groupName || project.group}（${project.group}）`)
  lines.push(`公共区：${project.public}`)
  lines.push('成员：')
  for (const m of project.members || []) {
    lines.push(`  ${m.role === 'admin' ? '★ 管理员' : '· 工人'} ${m.worker}（${m.name}） · 档位 ${m.effort} · 权限 ${m.permission} · 工作区 ${m.workspace}`)
  }
  return lines.join('\n')
}

/** 宿主侧：把各工人 public-outbox 里的文件搬进公共区（工人写不进去时的中转；幂等）。 */
export function syncPublic({ project = null, root } = {}) {
  const p = project || currentProject(root)
  if (!p) return { ok: false, error: '没有开着的项目档' }
  const moved = []
  for (const m of p.members || []) {
    const box = join(m.workspace, 'public-outbox')
    if (!existsSync(box)) continue
    for (const name of readdirSync(box)) {
      if (name.startsWith('.')) continue   // .handoffs.jsonl 之类是本机记账，不进公共区
      const src = join(box, name)
      let st
      try { st = statSync(src) } catch { continue }
      if (!st.isFile()) continue
      const dstDir = join(p.public, m.worker)
      mkdirSync(dstDir, { recursive: true })
      const dst = join(dstDir, name)
      try {
        renameSync(src, dst)
      } catch {
        try { cpSync(src, dst, { force: true }); unlinkSync(src) } catch { continue }
      }
      moved.push({ worker: m.worker, file: join(dstDir, name) })
      appendl(join(p.dir, 'records', 'handoffs.jsonl'), { at: nowIso(), from: m.worker, file: `public/${m.worker}/${name}`, size: st.size })
    }
  }
  return { ok: true, moved }
}

/** 工人侧：把文件交给公共区。能直接写就写 public/，被沙箱拦住就落 public-outbox 等宿主 sync。 */
export function shareFile({ file, project, worker, root, subdir = '' }) {
  const p = project
  if (!p) return { ok: false, error: '没有开着的项目档' }
  const m = memberOf(p, worker)
  if (!m) return { ok: false, error: `${worker} 不在项目档里` }
  const src = isAbsolute(file) ? file : resolve(m.workspace, file)
  if (!existsSync(src)) return { ok: false, error: `找不到文件：${src}` }
  const name = basename(src)
  const rel = join(m.worker, subdir || '', name)
  const target = join(p.public, rel)
  try {
    mkdirSync(dirname(target), { recursive: true })
    cpSync(src, target, { force: true })
    const logged = appendlSafe(join(p.dir, 'records', 'handoffs.jsonl'), { at: nowIso(), from: worker, file: `public/${rel}`, size: statSync(src).size, via: 'public' })
    if (!logged) { try { mkdirSync(join(m.workspace, 'public-outbox'), { recursive: true }); appendFileSync(join(m.workspace, 'public-outbox', '.handoffs.jsonl'), JSON.stringify({ at: nowIso(), from: worker, file: `public/${rel}`, size: statSync(src).size, via: 'public', note: '项目记账写不进，已落本地' }) + '\n') } catch { /* 记账失败不影响文件已放好 */ } }
    return { ok: true, via: 'public', file: target, note: `已放到公共区：${target}（群里 @ 对方来取）` }
  } catch (e) {
    const box = join(m.workspace, 'public-outbox')
    mkdirSync(box, { recursive: true })
    const dst = join(box, rel.replaceAll('/', '__'))
    try { cpSync(src, dst, { force: true }) } catch (e2) { return { ok: false, error: String(e2?.message || e2) } }
    appendlSafe(join(p.dir, 'records', 'handoffs.jsonl'), { at: nowIso(), from: worker, file: `public/${rel}`, size: statSync(src).size, via: 'outbox', note: '沙箱不让直写公共区' })
    appendlSafe(join(m.workspace, 'public-outbox', '.handoffs.jsonl'), { at: nowIso(), from: worker, file: `public/${rel}`, size: statSync(src).size, via: 'outbox', note: '沙箱不让直写公共区' })
    return { ok: true, via: 'outbox', file: dst, note: '已放进公共区中转，宿主下一轮 sync 搬过去；先群里说一声' }
  }
}

/* ── 权限申请 ──────────────────────────────────────────────────────────── */

const permsFile = (project) => join(project.dir, 'perms.jsonl')
const reqFile = (ws, id) => join(ws, `perm-req-${id}.json`)

/** 危险命令雷达：这些不自动过，必须我签字（--force 才放）。 */
export function looksDangerous(cmd) {
  const s = String(cmd || '')
  const hits = []
  const add = (re, why) => { if (re.test(s)) hits.push(why) }
  add(/\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME)/, '递归删根/家目录')
  add(/\bsudo\b/, '提权 sudo')
  add(/\b(curl|wget)\b[^|;]*\|\s*(sh|bash|zsh)\b/, '管道执行远端脚本')
  add(/\bssh-keygen|\.ssh\/|authorized_keys|id_rsa/, '碰密钥')
  add(/\bgit\s+push\b.*--force|\bgit\s+reset\s+--hard/, '强推/硬回滚')
  add(/\bdd\s+if=|\bmkfs\b|diskutil\s+erase/, '磁盘写入')
  add(/\bchmod\s+777\s+\/|\bchown\s+-R\s+.*\//, '改系统权限')
  add(/\bnpm\s+(i|install)\s+(-g|--global)\b|\bpip\s+install\b.*\bsudo\b/, '全局装包')
  add(/https?:\/\/(?!.*(github|bilibili|douyin|feishu|deepseek))/, '陌生外链')
  return { dangerous: hits.length > 0, hits }
}

/** 工人侧：申请越权命令。写自己工作区（沙箱允许），群里 @ 管理员或老板。 */
export function requestPermission({ taskId = '', cmd = '', why = '', worker = '', root } = {}) {
  if (!cmd || !why) return { ok: false, error: '要 --cmd "要跑的命令" 和 --why "为什么必须跑"' }
  const r = resolveProject({ workerId: worker, root })
  if (!r.ok) return r
  const { project, member } = r
  const id = newId('pm')
  const to = project.admins[0] || 'boss'
  const req = {
    id, at: nowIso(), project: project.id, taskId, worker, role: member.role,
    cwd: member.cwd, cmd: String(cmd).slice(0, 2000), why: String(why).slice(0, 1000),
    to, status: 'pending', danger: looksDangerous(cmd),
  }
  try {
    writeJson(reqFile(member.workspace, id), req)
  } catch (e) {
    return { ok: false, error: `申请写不进自己的工作区：${e?.message || e}` }
  }
  /* 通知上一级：有管理员找管理员，没有管理员找老板。 */
  try {
    wbChat.sendOrQueue({
      from: worker, to,
      text: `@${to === 'boss' ? '老板·汐' : to} 申请权限 ${id}${taskId ? `（工单 ${taskId}）` : ''}：${cmd} —— 为什么：${why}`,
      taskId,
    }, { root, worker })
  } catch { /* 群发不出去不影响申请落盘 */ }
  return {
    ok: true, request: req,
    note: `申请已落 ${reqFile(member.workspace, id)}，并通知了 ${to}。等上级批；别自己硬跑。批了结果会写回工作区 perm-${id}.json。`,
  }
}

/** 宿主/管理员侧：收齐待批的申请（扫各工作区）。 */
export function listPermissionRequests({ project = null, root, onlyPending = true } = {}) {
  const p = project || currentProject(root)
  if (!p) return { ok: false, error: '没有开着的项目档' }
  const decided = new Map(readJsonl(permsFile(p)).filter((x) => x.requestId).map((x) => [x.requestId, x]))
  const rows = []
  for (const m of p.members || []) {
    let names = []
    try { names = readdirSync(m.workspace).filter((n) => /^perm-req-.*\.json$/.test(n)) } catch { continue }
    for (const n of names) {
      const j = readJson(join(m.workspace, n), null)
      if (!j) continue
      const d = decided.get(j.id)
      if (onlyPending && d) continue
      rows.push({ ...j, decision: d || null })
    }
  }
  rows.sort((a, b) => String(a.at).localeCompare(String(b.at)))
  return { ok: true, project: p.id, requests: rows }
}

function findRequest(reqId, project) {
  for (const m of project.members || []) {
    const j = readJson(reqFile(m.workspace, reqId), null)
    if (j) return { req: j, member: m, file: reqFile(m.workspace, reqId) }
  }
  return null
}

const roleOfViewer = (viewer, project) => {
  if (!viewer || viewer === 'boss' || viewer === 'owner') return 'boss'
  const m = memberOf(project, viewer)
  if (m?.role === 'admin') return 'admin'
  return 'worker'
}

/** 批：由我（或管理员）核查后，在宿主上代跑一次，结果写回工人工作区。 */
export function approvePermission({ reqId = '', by = 'boss', note = '', force = false, root, timeoutMs = 120000 } = {}) {
  const p = currentProject(root)
  if (!p) return { ok: false, error: '没有开着的项目档' }
  if (roleOfViewer(by, p) === 'worker') return { ok: false, error: '工人不能自己批权限' }
  const hit = findRequest(reqId, p)
  if (!hit) return { ok: false, error: `没有这条申请：${reqId}` }
  const { req, member } = hit
  const danger = looksDangerous(req.cmd)
  /* 层级：管理员能批自己权限范围内的事；危险/越出项目的命令只有老板能批。 */
  const viewerRole = roleOfViewer(by, p)
  if (danger.dangerous && viewerRole !== 'boss') {
    return { ok: false, error: `这条要老板批（管理员只批自己权限范围内的）：${danger.hits.join('、')}`, danger }
  }
  if (danger.dangerous && viewerRole === 'boss' && !force) {
    return { ok: false, error: `这条像危险命令（${danger.hits.join('、')}），要 --force 才批；先自己看一眼再决定`, danger }
  }
  let res = { ok: true, stdout: '', stderr: '', code: 0 }
  try {
    const out = execSync(req.cmd, { cwd: member.cwd, timeout: timeoutMs, shell: '/bin/bash', encoding: 'utf8', stdio: 'pipe' })
    res.stdout = String(out || '').slice(0, 20000)
  } catch (e) {
    res = { ok: false, stdout: String(e?.stdout || '').slice(0, 20000), stderr: String(e?.stderr || e?.message || e).slice(0, 20000), code: e?.status ?? 1 }
  }
  const decision = {
    requestId: req.id, project: p.id, at: nowIso(), by, verdict: 'approved',
    cmd: req.cmd, cwd: member.cwd, note: String(note || '').slice(0, 500),
    ok: res.ok, code: res.code, danger: req.danger || null,
  }
  appendl(permsFile(p), decision)
  const receipt = {
    ...decision, stdout: res.stdout, stderr: res.stderr,
    note: res.ok ? `上级 ${by} 已批准并代跑；输出在上面，直接用结果。` : `上级 ${by} 批了，但命令执行失败（code ${res.code}）；看 stderr，别硬重试。`,
  }
  try { writeJson(join(member.workspace, `perm-${req.id}.json`), receipt) } catch { /* 回执写不进，群里也说了 */ }
  try {
    wbChat.sendOrQueue({ from: by, to: req.worker, text: `✅ 权限 ${req.id} ${res.ok ? '通过并已代跑' : '执行失败'}：${req.cmd}${note ? `（备注：${note}）` : ''}`, taskId: req.taskId }, { root, worker: by })
  } catch { /* ignore */ }
  return { ok: true, decision, result: res }
}

/** 拒：不给理由不算拒。 */
export function denyPermission({ reqId = '', by = 'boss', reason = '', root } = {}) {
  const p = currentProject(root)
  if (!p) return { ok: false, error: '没有开着的项目档' }
  if (roleOfViewer(by, p) === 'worker') return { ok: false, error: '工人不能自己批权限' }
  if (!reason.trim()) return { ok: false, error: '不通过必须给理由（主人 11-03：「不通过要给理由给他」）' }
  const hit = findRequest(reqId, p)
  if (!hit) return { ok: false, error: `没有这条申请：${reqId}` }
  const { req, member } = hit
  const decision = { requestId: req.id, project: p.id, at: nowIso(), by, verdict: 'denied', cmd: req.cmd, reason: String(reason).slice(0, 800) }
  appendl(permsFile(p), decision)
  try { writeJson(join(member.workspace, `perm-${req.id}.json`), { ...decision, ok: false, denied: true }) } catch { /* ignore */ }
  try { wbChat.sendOrQueue({ from: by, to: req.worker, text: `⛔ 权限 ${req.id} 不通过：${reason}`, taskId: req.taskId }, { root, worker: by }) } catch { /* ignore */ }
  return { ok: true, decision }
}

/* ── 收工：先关机，再整理，再清场 ───────────────────────────────────────── */

const pidAlive = (pid) => {
  const n = Number(pid)
  if (!n || n <= 0) return false
  try { process.kill(n, 0); return true } catch (e) { return e?.code === 'EPERM' }
}

function killWorker(pid) {
  const n = Number(pid)
  if (!n || !pidAlive(n)) return false
  try { process.kill(-n, 'SIGTERM') } catch { try { process.kill(n, 'SIGTERM') } catch { /* 已死 */ } }
  const until = Date.now() + 4000
  while (Date.now() < until) {
    if (!pidAlive(n)) return true
    try { execSync('sleep 0.2') } catch { /* ignore */ }
  }
  try { process.kill(-n, 'SIGKILL') } catch { try { process.kill(n, 'SIGKILL') } catch { /* ignore */ } }
  return true
}

/**
 * 收工：① 先关机（只保留上次模型/档位，工作区和权限都不留）② 挑有用文件进 kept/ ③ 清工作区。
 * keep 里的路径可以是绝对路径，也可以相对项目根/工人工作区。
 */
export function closeProject({ projectId = '', keep = [], keepAll = false, root, note = '' } = {}) {
  const p = projectId ? loadProject(projectId, root) : currentProject(root)
  if (!p) return { ok: false, error: '没有这个项目档' }
  if (p.status !== 'open') return { ok: false, error: `项目档 ${p.id} 已经不是开着的了` }
  const st = wbState(root)
  const tasks = (st.tasks || []).filter((t) => t.project === p.id)
  /* ⓪ 先把公共区接力停掉（别在清工作区的时候还在搬）。 */
  stopPublicRelay(p)
  /* ① 关机：把还在跑的全停掉，不留后台进程。 */
  const killed = []
  for (const t of tasks) {
    if (t.status === 'running' && t.pid && killWorker(t.pid)) killed.push({ taskId: t.id, worker: t.to, pid: t.pid })
  }
  /* 2026-11-03 03:4x 修：收工时杀掉/丢下的单以前一直挂在 running，看板写成「在跑 N 单」，
     实际工人都没了。关机的同时把还开着的单结账成 interrupted（可重派）。 */
  const dropped = []
  for (const t of tasks) {
    if (t.status !== 'running' && t.status !== 'queued') continue
    try {
      const r = wbFinishTask(t.id, { status: 'interrupted', error: '项目收工：工人先关机，这单没跑完（可重派）', root })
      if (r?.ok) dropped.push({ taskId: t.id, worker: t.to })
    } catch { /* 结账失败不影响收工 */ }
  }
  /* ② 挑文件：显式 keep > 全部 out；简报和回执总是留一份记录。 */
  const picked = []
  const seenDst = new Set()
  const copyInto = (src, dstRel) => {
    if (seenDst.has(dstRel)) return true
    try {
      const dst = join(p.dir, 'kept', dstRel)
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(src, dst, { recursive: true, force: true })
      picked.push({ from: src, to: dst, size: (() => { try { return statSync(src).size } catch { return 0 } })() })
      seenDst.add(dstRel)
      return true
    } catch { return false }
  }
  const resolveKeep = (k) => {
    const tries = [k, join(p.dir, k), join(dirname(p.dir), k)]
    for (const m of p.members || []) tries.push(join(m.workspace, k))
    return tries.find((x) => existsSync(x)) || null
  }
  if (keepAll) {
    for (const m of p.members || []) {
      const out = join(m.workspace, 'out')
      if (!existsSync(out)) continue
      for (const name of readdirSync(out)) copyInto(join(out, name), join(m.worker, name))
    }
  }
  for (const k of keep) {
    const src = resolveKeep(k)
    if (!src) continue
    copyInto(src, basename(src))
  }
  /* 任务里登记的产物也留（不管 keep 有没有点它）：这是对账凭据。 */
  for (const t of tasks) {
    for (const a of t.artifacts || []) {
      const path = typeof a === 'string' ? a : a.path
      if (path && existsSync(path)) copyInto(path, join(t.to, basename(path)))
    }
    const brief = join(dirname(p.dir), 'workers', t.to, `brief-${t.id}.md`)
    if (existsSync(brief)) copyInto(brief, join(t.to, 'briefs', basename(brief)))
    const wsBrief = join((memberOf(p, t.to) || {}).workspace || '', `brief-${t.id}.md`)
    if (existsSync(wsBrief)) copyInto(wsBrief, join(t.to, 'briefs', basename(wsBrief)))
  }
  /* 记录：工单 / 聊天 / 权限决议都留一份在本项目里。 */
  mkdirSync(join(p.dir, 'records'), { recursive: true })
  writeFileSync(join(p.dir, 'records', 'tasks.jsonl'), tasks.map((t) => JSON.stringify(t)).join('\n') + (tasks.length ? '\n' : ''))
  try {
    const chat = readJsonl(join(wbDir(root), 'chat.jsonl'))
    const ids = new Set([p.group, ...p.members.map((m) => m.worker)].filter(Boolean))
    const mine = chat.filter((c) => ids.has(c.to) || ids.has(c.from) || (c.taskId && tasks.some((t) => t.id === c.taskId)))
    writeFileSync(join(p.dir, 'records', 'chat.jsonl'), mine.map((c) => JSON.stringify(c)).join('\n') + (mine.length ? '\n' : ''))
  } catch { /* 聊天记录留不下来不算失败 */ }
  /* ③ 自述：这一轮干了什么、留下了什么、工作区清掉了。 */
  const lines = []
  lines.push(`# ${p.title}`)
  lines.push('')
  lines.push(`- 项目档：${p.id}`)
  lines.push(`- 开着：${p.at} → 收工：${nowIso()}`)
  if (p.note) lines.push(`- 说明：${p.note}`)
  if (note) lines.push(`- 收工备注：${note}`)
  lines.push('')
  lines.push('## 配置（这次启用的快照）')
  for (const m of p.members) lines.push(`- ${m.role === 'admin' ? '管理员' : '工人'} ${m.worker}（${m.name}）· 档位 ${m.effort} · 权限 ${m.permission} · 工作区 w/${m.worker}`)
  lines.push('')
  lines.push('## 工单')
  if (!tasks.length) lines.push('- （没有工单）')
  for (const t of tasks) lines.push(`- [${t.status}] ${t.to} · ${t.title}${t.brief ? ` —— ${String(t.brief).slice(0, 120)}` : ''}`)
  lines.push('')
  lines.push('## 关机')
  lines.push(killed.length ? killed.map((k) => `- ${k.worker} · ${k.taskId} · pid ${k.pid} 已停`).join('\n') : '- 没有在跑的工人')
  if (dropped.length) lines.push(dropped.map((d) => `- ${d.worker} · ${d.taskId} 没跑完，已结账成 interrupted（可重派）`).join('\n'))
  lines.push('')
  lines.push('## 留下的文件（kept/）')
  if (!picked.length) lines.push('- （没有挑文件；工作区全清）')
  for (const x of picked) lines.push(`- ${relative(join(p.dir, 'kept'), x.to)}（${x.size} B）`)
  lines.push('')
  lines.push('## 清场')
  lines.push('- w/ 与 public/ 已删除；权限与工作区不跨项目保留。下次启用重新手动配置。')
  if (p.group) lines.push(`- 临时群「${p.groupName || p.group}」随项目一起删掉（2026-11-03 03:1x 主人：不用的临时群清理掉）。`)
  writeFileSync(join(p.dir, 'retro.md'), lines.join('\n') + '\n')
  /* 清工作区（public 也一起清：有用的已经进 kept/）。 */
  try { rmSync(join(p.dir, 'w'), { recursive: true, force: true }) } catch { /* ignore */ }
  try { rmSync(p.public, { recursive: true, force: true }) } catch { /* ignore */ }
  try { rmSync(join(p.dir, 'public'), { recursive: true, force: true }) } catch { /* ignore */ }
  p.status = 'closed'
  p.closedAt = nowIso()
  p.kept = picked.map((x) => relative(join(p.dir, 'kept'), x.to))
  p.killed = killed
  /* 临时群跟着项目一起收（主人 03:1x：不用的临时群清掉）。删不掉只记账，不影响收工。 */
  let groupDeleted = false
  if (p.group) {
    try { groupDeleted = Boolean(wbChat.deleteGroup({ id: p.group, by: 'boss', root })?.ok) } catch { /* ignore */ }
    if (groupDeleted) { p.groupGone = true }
  }
  writeJson(join(p.dir, 'project.json'), p)
  appendl(join(p.dir, 'records', 'events.jsonl'), { at: p.closedAt, kind: 'close', project: p.id, killed: killed.length, kept: picked.length, groupDeleted })
  return { ok: true, project: p, killed, dropped, kept: picked.length, dir: p.dir, retro: join(p.dir, 'retro.md') }
}
