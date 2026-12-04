/**
 * lib/workbench-chat.mjs —— 工坊的群聊 / 私聊（2026-11-03 00:1x 主人要的）
 * ============================================================================
 * 主人原话：「工人之间也可以互相交流的。类似你可以做一个群聊加私聊的系统」。
 *
 * 设计（跟 Outbox 同一套规矩，别让工人直接改公共流水）：
 *   · 公共流水：workbench/chat.jsonl，只追加、宿主单写者。
 *   · 工人发消息：`workbench.mjs chat send --to <all|工人|boss> --text "…"`；
 *     沙箱写不进公共流水就落自己院子 `outbox/chat-*.json`，宿主 ingestChat 收账。
 *   · 收消息：`workbench.mjs chat inbox --as <工人|boss> [--new]`，
 *     已读游标落在自己院子 `chat-seen.json`（老板落在 workbench/chat-seen-boss.json）。
 *   · 消息形状：{ id, at, from, to, kind: group|dm, text, replyTo, taskId }
 *     to='all' 是群聊；to=<工人id> 是私聊；to='boss' 是找老板。
 *   · 不发公开内容：这套只在本机 workbench/ 里，和 B站/抖音/飞书无关。
 * ============================================================================
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WB_HOME, wbDir, workers } from './workbench.mjs'

const nowIso = () => new Date().toISOString()
const chatFile = (root) => join(wbDir(root), 'chat.jsonl')
const clean = (s, n) => String(s ?? '').replace(/\r/g, '').trim().slice(0, n)

const readJsonl = (p) => {
  let raw = ''
  try { raw = readFileSync(p, 'utf8') } catch { return [] }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  return out
}

const newId = () => `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`

/* 权限层级（2026-11-03 00:5x 主人）：
 *   主人 owner / 老板·汐 boss = root（满权限）
 *   管理员 admin（默认 audit 审核 / watchdog 值守）能看到工人之间的全部交流
 *   工人 worker 只看群聊 + 发给自己的那条
 * 角色表存在 workbench/chat-roles.json；老板（我）可以改，对应 CLI `chat role`。 */
const ROLES_FILE = (root) => join(wbDir(root), 'chat-roles.json')
const DEFAULT_ROLES = { owner: 'root', boss: 'root', audit: 'admin', watchdog: 'admin' }
export const ROOT_IDS = new Set(['owner', 'boss'])
const readJson = (p, d = null) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
const writeJson = (p, obj) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(obj, null, 2) + '\n') }

export function rolesMap(root = WB_HOME()) {
  const custom = readJson(ROLES_FILE(root), {}) || {}
  const out = { ...DEFAULT_ROLES }
  for (const w of workers(root)) if (!out[w.id]) out[w.id] = 'worker'
  for (const [k, v] of Object.entries(custom)) if (['root', 'admin', 'worker'].includes(v)) out[k] = v
  return out
}
export function roleOf(id, root = WB_HOME()) {
  return rolesMap(root)[String(id)] || 'worker'
}
export function setRole({ id, role, by = 'boss', root = WB_HOME() } = {}) {
  if (roleOf(by, root) !== 'root') return { ok: false, error: '只有 root（主人/老板·汐）能改角色' }
  if (!['root', 'admin', 'worker'].includes(role)) return { ok: false, error: '角色只有 root / admin / worker' }
  const wid = String(id || '')
  if (!wid) return { ok: false, error: '要 id' }
  const cur = rolesMap(root)
  cur[wid] = role
  writeJson(ROLES_FILE(root), cur)
  return { ok: true, id: wid, role, roles: cur }
}

/** 能力表：root 什么都能；admin 能看工人交流、发公告、救火；worker 只能聊天和私聊。 */
export const CHAT_CAPS = {
  root: ['chat', 'dm', 'group', 'announce', 'roles', 'see_all', 'create_worker', 'manage_workers'],
  admin: ['chat', 'dm', 'group', 'announce', 'see_worker_chat', 'rescue'],
  worker: ['chat', 'dm', 'group'],
}
export function capsOf(id, root = WB_HOME()) {
  return CHAT_CAPS[roleOf(id, root)] || CHAT_CAPS.worker
}
export function canChat(id, cap, root = WB_HOME()) {
  return capsOf(id, root).includes(cap)
}
const isWorkerId = (id, root = WB_HOME()) => Boolean(id) && id !== 'all' && roleOf(id, root) === 'worker'

/* 群公告：2026-11-03 00:5x 主人要「微信式，每个群有自己的公告」。
 * 大群（all）还是原来那个文件；小群把公告存在群对象上（groups 里的 announcement 字段）。 */
const ANN_FILE = (root) => join(wbDir(root), 'chat-announcement.json')
export function getAnnouncement(root = WB_HOME(), groupId = '') {
  if (groupId && groupId !== 'all') {
    const g = listGroups(root).find((x) => x.id === groupId)
    return g && g.announcement?.text ? g.announcement : null
  }
  const a = readJson(ANN_FILE(root), null)
  return a && a.text ? a : null
}
export function setAnnouncement({ text, by = 'boss', groupId = '', root = WB_HOME() } = {}) {
  if (!canChat(by, 'announce', root)) return { ok: false, error: '没有发公告的权限' }
  const t = clean(text, 600)
  if (!t) return { ok: false, error: '公告是空的' }
  const a = { text: t, by, at: nowIso() }
  if (groupId && groupId !== 'all') {
    const groups = listGroups(root)
    const g = groups.find((x) => x.id === groupId)
    if (!g) return { ok: false, error: `没有这个群：${groupId}` }
    /* 群公告只有群管理员/root 能改（和微信群一致）。 */
    if (roleOf(by, root) !== 'root' && by !== g.admin && !canChat(by, 'roles', root)) return { ok: false, error: '只有群管理员能改这个群的公告' }
    g.announcement = a
    writeJson(GROUPS_FILE(root), { groups })
    return { ok: true, announcement: a }
  }
  writeJson(ANN_FILE(root), a)
  return { ok: true, announcement: a }
}

/* 工作组（2026-11-03 01:2x 主人：「我自己也可以拉一个群聊让他们干活」）：
 * workbench/chat-groups.json 存 [{id,name,members,by,at}]；发到群里的消息 to=群id，
 * 只有成员（和 root/admin）能看到。 */
const GROUPS_FILE = (root) => join(wbDir(root), 'chat-groups.json')
export function listGroups(root = WB_HOME()) {
  const j = readJson(GROUPS_FILE(root), null)
  return Array.isArray(j?.groups) ? j.groups : []
}
export function createGroup({ name, members = [], admin = '', by = 'boss', root = WB_HOME() } = {}) {
  if (!canChat(by, 'group', root)) return { ok: false, error: '没有建群权限' }
  const n = clean(name, 40)
  if (!n) return { ok: false, error: '群要有名字' }
  const ids = workers(root).map((w) => w.id)
  const mem = [...new Set((members || []).filter((m) => ids.includes(String(m))))]
  if (!mem.length) return { ok: false, error: '至少拉一个工人进群' }
  const groups = listGroups(root)
  /* 2026-11-03 03:1x 主人：「记得要塞一个管理员如果必要的话。没有就是你自己」——
   * 群管理员优先显式指定 → 群里角色为 admin 的工人（audit/watchdog）→ 老板我自己（boss）。 */
  const g = { id: `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 4)}`, name: n, members: mem, admin: mem.includes(admin) ? admin : (mem.find((m) => roleOf(m, root) === 'admin') || 'boss'), by, at: nowIso() }
  groups.push(g)
  writeJson(GROUPS_FILE(root), { groups })
  return { ok: true, group: g }
}
export function updateGroup({ id, name, members, admin, by = 'boss', root = WB_HOME() } = {}) {
  if (!canChat(by, 'announce', root)) return { ok: false, error: '没有改群配置的权限' }
  const groups = listGroups(root)
  const g = groups.find((x) => x.id === id)
  if (!g) return { ok: false, error: `没有这个群：${id}` }
  const ids = workers(root).map((w) => w.id)
  if (name) g.name = clean(name, 40)
  if (Array.isArray(members)) {
    const mem = [...new Set(members.filter((m) => ids.includes(String(m))))]
    if (!mem.length) return { ok: false, error: '群里至少留一个工人' }
    g.members = mem
  }
  if (admin !== undefined) {
    /* 显式指定 → 群里有 admin 角色的工人（audit/watchdog）→ 老板我自己。 */
    const want = String(admin)
    g.admin = g.members.includes(want) ? want : (g.members.find((m) => roleOf(m, root) === 'admin') || 'boss')
  }
  writeJson(GROUPS_FILE(root), { groups })
  return { ok: true, group: g }
}
export function deleteGroup({ id, by = 'boss', root = WB_HOME() } = {}) {
  if (roleOf(by, root) !== 'root') return { ok: false, error: '只有 root 能删群' }
  const groups = listGroups(root)
  const left = groups.filter((x) => x.id !== id)
  if (left.length === groups.length) return { ok: false, error: `没有这个群：${id}` }
  writeJson(GROUPS_FILE(root), { groups: left })
  return { ok: true, groups: left }
}
export function groupOf(id, root = WB_HOME()) {
  return listGroups(root).find((g) => g.id === id) || null
}

/* 班组（2026-11-03 01:4x 主人：「剪视频只是个例子，按你自己的实际需求来」）：
 * 存一套可复用的工作组合：谁执行、谁复核、要什么验收。接到活时选班组 → 拉这次的任务群，
 * 不用每次重新点人。workbench/chat-crews.json。 */
const CREWS_FILE = (root) => join(wbDir(root), 'chat-crews.json')
export function listCrews(root = WB_HOME()) {
  const j = readJson(CREWS_FILE(root), null)
  return Array.isArray(j?.crews) ? j.crews : []
}
function normSteps(steps, members, ids) {
  if (!Array.isArray(steps)) return []
  return steps.slice(0, 20).map((x, i) => ({
    title: clean(x?.title || `第 ${i + 1} 步`, 60),
    // 步骤可以点班组以外的专人（比如复核点 audit、归档点 archive），只要 id 存在。
    worker: ids.includes(String(x?.worker || '')) ? String(x.worker) : (members[0] || 'router'),
    task: clean(x?.task || '', 4000),
    check: clean(x?.check || '', 500),
    output: clean(x?.output || '', 80),
    timeout: Number(x?.timeout) > 0 ? Math.min(120, Number(x.timeout)) : 20,
    onFail: ['retry', 'block', 'escalate'].includes(String(x?.onFail)) ? String(x.onFail) : 'retry',
    pause: Boolean(x?.pause),
  }))
}
export function addCrew({ name, members = [], reviewer = '', note = '', check = '', steps = [], by = 'boss', root = WB_HOME() } = {}) {
  if (!canChat(by, 'group', root)) return { ok: false, error: '没有建班组的权限' }
  const n = clean(name, 40)
  if (!n) return { ok: false, error: '班组要有名字' }
  const ids = workers(root).map((w) => w.id)
  const mem = [...new Set((members || []).filter((m) => ids.includes(String(m))))]
  if (!mem.length) return { ok: false, error: '至少选一个工人' }
  const crews = listCrews(root)
  /* 2026-11-03 01:0x 主人：「有些班组应该大部分都配一个审核来节省你的工作」。
   * 没指定复核人时自动挂 audit（审核），它自己是 admin 角色，能跨群看进度。 */
  const rev = String(reviewer || (ids.includes('audit') ? 'audit' : '')).trim()
  const c = { id: `crew_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 4)}`, name: n, members: mem, reviewer: rev, note: clean(note, 300), check: clean(check, 300), steps: normSteps(steps, mem, ids), by, at: nowIso() }
  /* 2026-11-03 01:2x 主人：「工程那里网络显示有个班组，群聊那里没这个班组啊。网络要和真实群聊启用情况挂钩」
   * → 建班组就连群建好，groupId 记在班组上；网络图只画有群的班组。 */
  try {
    const g = createGroup({ name: n, members: [...new Set([...mem, ...(rev ? [rev] : [])])], admin: rev, by, root })
    if (g.ok) c.groupId = g.group.id
  } catch { /* 群建不上不影响班组本身 */ }
  crews.push(c)
  writeJson(CREWS_FILE(root), { crews })
  return { ok: true, crew: c }
}
export function setCrewSteps({ id, steps = [], by = 'boss', root = WB_HOME() } = {}) {
  if (!canChat(by, 'group', root)) return { ok: false, error: '没有改班组的权限' }
  const crews = listCrews(root)
  const c = crews.find((x) => x.id === id || x.name === id)
  if (!c) return { ok: false, error: `没有这个班组：${id}` }
  const ids = workers(root).map((w) => w.id)
  c.steps = normSteps(steps, c.members, ids)
  writeJson(CREWS_FILE(root), { crews })
  return { ok: true, crew: c }
}
export function removeCrew({ id, by = 'boss', root = WB_HOME() } = {}) {
  if (roleOf(by, root) !== 'root') return { ok: false, error: '只有 root 能删班组' }
  const all = listCrews(root)
  const gone = all.find((c) => c.id === id)
  const crews = all.filter((c) => c.id !== id)
  writeJson(CREWS_FILE(root), { crews })
  /* 班组删了，对应群也收掉，别让群里留一个没人看的空壳。 */
  if (gone?.groupId) { try { deleteGroup({ id: gone.groupId, by, root }) } catch { /* 群可能已经没了 */ } }
  return { ok: true, crews }
}

/* @ 提到谁：@所有人 / @名字 / @老板 / @主人；落成 mentions 数组，收件箱会标出来。 */
export function parseMentions(text, root = WB_HOME()) {
  const t = String(text || '')
  const out = new Set()
  if (/@(所有人|全体|大家|all|everyone)/i.test(t)) out.add('all')
  for (const w of workers(root)) if (t.includes(`@${w.name}`) || t.includes(`@${w.id}`)) out.add(w.id)
  if (t.includes('@老板') || t.includes('@汐')) out.add('boss')
  if (t.includes('@主人')) out.add('owner')
  return [...out]
}

/** 消息的规范形；from/to 都限制在「工人 id 或 boss」，免得工人乱写收件人。 */
function normalize({ from = 'boss', to = 'all', text = '', replyTo = '', taskId = '', id = '', at = '' } = {}, { root } = {}) {
  const ids = new Set(['boss', 'owner', 'all', ...workers(root).map((w) => w.id)])
  const groups = new Set(listGroups(root).map((g) => g.id))
  const f = ids.has(String(from)) ? String(from) : 'boss'
  let t = ids.has(String(to)) ? String(to) : 'all'
  if (String(to).startsWith('grp_') && groups.has(String(to))) t = String(to)
  return {
    id: id || newId(),
    at: at || nowIso(),
    from: f,
    to: t,
    kind: (t === 'all' || t.startsWith('grp_')) ? 'group' : 'dm',
    text: clean(text, 2000),
    ...(replyTo ? { replyTo: String(replyTo).slice(0, 40) } : {}),
    ...(taskId ? { taskId: String(taskId).slice(0, 60) } : {}),
    ...(parseMentions(text, root).length ? { mentions: parseMentions(text, root) } : {}),
  }
}

/** 宿主侧：直接追加公共流水。工人沙箱里写不进会返回 false。 */
export function sendChat(msg, { root = WB_HOME() } = {}) {
  const m = normalize(msg, { root })
  if (!m.text) return { ok: false, error: '消息是空的' }
  const dir = wbDir(root)
  mkdirSync(dir, { recursive: true })
  try {
    appendFileSync(chatFile(root), JSON.stringify(m) + '\n')
    return { ok: true, message: m }
  } catch (e) {
    return { ok: false, error: String(e?.message || e), message: m }
  }
}

/** 工人侧：写进自己院子的 outbox，等宿主 ingestChat 收。 */
/** 工人当前工作区：项目档里派单时写进工单的 workspace；旧单才回落到长久院子。
 *  聊天 outbox 落在工作区里（工人沙箱只准写自己那格），宿主 ingest 再收。 */
function workspaceOf(worker, root = WB_HOME()) {
  const id = String(worker || '')
  if (!id) return ''
  try {
    const rows = readFileSync(join(wbDir(root), 'tasks.jsonl'), 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter((t) => t && t.id && t.workspace)
      .filter((t) => t.to === id && t.workspace)
    if (rows.length) return rows[rows.length - 1].workspace
  } catch { /* 没流水就回落 */ }
  return join(wbDir(root), 'workers', id)
}

export function queueChat(msg, { root = WB_HOME(), worker = '' } = {}) {
  const m = normalize(msg, { root })
  if (!m.text) return { ok: false, error: '消息是空的' }
  const box = join(workspaceOf(worker || m.from, root), 'outbox')
  mkdirSync(box, { recursive: true })
  const file = join(box, `chat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`)
  writeFileSync(file, JSON.stringify(m, null, 2) + '\n')
  return { ok: true, queued: true, message: m, file }
}

/** 发一条：先试公共流水，写不进就落院子 outbox（工人走这条）。 */
export function sendOrQueue(msg, { root = WB_HOME(), worker = '' } = {}) {
  const direct = sendChat(msg, { root })
  if (direct.ok) return { ...direct, via: 'chat.jsonl' }
  const queued = queueChat(msg, { root, worker })
  if (queued.ok) return { ...queued, via: 'outbox', note: '公共流水写不进（沙箱），已落院子等宿主收' }
  return { ok: false, error: `直接写和院子都失败：${direct.error} / ${queued.error}` }
}

/** 宿主：把各工人院子 outbox 里的消息收进 chat.jsonl（幂等，按 id 去重）。 */
export function ingestChat({ root = WB_HOME() } = {}) {
  ensureSeenDirs(root)
  const existing = new Set(readJsonl(chatFile(root)).map((m) => m.id))
  const ingested = []
  for (const w of workers(root)) {
    const box = join(workspaceOf(w.id, root), 'outbox')
    let names = []
    try { names = readdirSync(box).filter((n) => /^chat-.*\.json$/.test(n)) } catch { continue }
    for (const name of names) {
      const full = join(box, name)
      let raw
      try { raw = JSON.parse(readFileSync(full, 'utf8')) } catch { continue }
      const m = normalize({ ...raw, from: raw.from || w.id }, { root })
      if (!existing.has(m.id)) {
        try {
          appendFileSync(chatFile(root), JSON.stringify(m) + '\n')
          existing.add(m.id)
          ingested.push(m)
        } catch { continue }
      }
      try { unlinkSync(full) } catch { /* 下次再清 */ }
    }
  }
  return { ok: true, ingested }
}

function ensureSeenDirs(root) {
  mkdirSync(wbDir(root), { recursive: true })
}

const seenFile = (as, root) => {
  const id = String(as || 'boss')
  const w = workers(root).find((x) => x.id === id)
  if (w) return join(wbDir(root), 'workers', id, 'chat-seen.json')
  return join(wbDir(root), `chat-seen-${id.replace(/[^\w.-]/g, '_')}.json`)
}

function readSeen(as, root) {
  try { return JSON.parse(readFileSync(seenFile(as, root), 'utf8')) } catch { return { count: 0 } }
}

function writeSeen(as, count, root) {
  const f = seenFile(as, root)
  mkdirSync(dirname(f), { recursive: true })
  try { writeFileSync(f, JSON.stringify({ count, at: nowIso() }) + '\n') } catch { /* 工人院子写不进就算了 */ }
}

/** 收件箱：群聊 + 发给我的私聊；--new 只取上次看到的之后。 */
export function inbox({ as = 'boss', newOnly = true, limit = 20, includeOwn = false, sinceBoot = false, root = WB_HOME() } = {}) {
  const all = readJsonl(chatFile(root))
  const me = String(as || 'boss')
  const seen = readSeen(me, root)
  /* 2026-11-03 01:4x 主人：「工人要能看到所有他这次开机收到的所有信息，每次关机清空一次」。
   * --boot = 从这次开机（workers.json 的 activeSince）到现在的全部消息，含已读、不看游标；
   * 关机时 activeSince 被删掉，下次开机重新打点，等于清空一次。 */
  const bootAt = sinceBoot ? String((workers(root).find((w) => w.id === me) || {}).activeSince || '') : ''
  const start = sinceBoot ? 0 : (newOnly ? Math.min(Number(seen.count) || 0, all.length) : 0)
  let slice = all.slice(start)
  if (sinceBoot) slice = bootAt ? slice.filter((m) => String(m.at) >= bootAt) : []
  const visible = slice.filter((m) => {
    if (!includeOwn && m.from === me) return false
    const role = roleOf(me, root)
    if (role === 'root') return true // 主人 / 老板·汐：全量
    const grp = m.to.startsWith('grp_') ? groupOf(m.to, root) : null
    const inGroup = Boolean(grp && grp.members.includes(me))
    if (role === 'admin') {
      // 金字塔：上层能看下层的信息。管理员能看涉及工人的私聊，看不到主人↔老板的。
      if (m.from === me || m.to === me) return true
      return m.to === 'all' || Boolean(grp) || isWorkerId(m.from, root) || isWorkerId(m.to, root)
    }
    return m.to === 'all' || m.to === me || inGroup || (Array.isArray(m.mentions) && m.mentions.includes(me))
  })
  const shown = visible.slice(-Math.max(1, Number(limit) || 20)).map((m) => ({
    ...m,
    mentionMe: Array.isArray(m.mentions) && (m.mentions.includes(me) || m.mentions.includes('all')),
  }))
  if (newOnly && !sinceBoot) writeSeen(me, all.length, root)
  return {
    ok: true,
    as: me,
    total: all.length,
    unseen: slice.length,
    bootAt,
    messages: shown,
    ...(newOnly && !sinceBoot ? { cursor: all.length } : {}),
  }
}

/* ── 老板侧消息优先级（2026-11-03 01:4x 主人：「我的会话消息优先级最高。那你怎么协同他们
 *   那里给你发的消息呢。一起发了怎么办。再和我对话的时候发过来了怎么办」）──
 * 老板（汐）收工人消息，按三档分：
 *   ask   要你拍板：工人的问题 / blocked / waiting 报告 / @老板 的点名
 *   alert 提醒：值守告警、管理员消息
 *   rest  通知：开工收工、普通群聊——折叠成数字，别打断你和主人的对话
 * 规则：主人（owner）永远最高；工人消息默认**不打断**，落步再看这一屏。 */
export function brief({ as = 'boss', root = WB_HOME(), limit = 6 } = {}) {
  const all = readJsonl(chatFile(root))
  const me = String(as || 'boss')
  const seen = readSeen(me, root)
  const slice = all.slice(Math.min(Number(seen.count) || 0, all.length))
  const items = slice.filter((m) => m.from !== me)
  const isAsk = (m) => (m.from === 'watchdog' ? false : (m.to === me || (Array.isArray(m.mentions) && m.mentions.includes(me))))
    && /卡|blocked|waiting|问|帮|确认|要你|等|失败|告警|同意|拍板|可以吗|行不行/.test(String(m.text || ''))
  const isAlert = (m) => m.from === 'watchdog' || m.from === 'audit' || m.from === 'ca' || m.from === 'owner'
  const ask = items.filter(isAsk)
  const alert = items.filter((m) => !isAsk(m) && isAlert(m))
  const rest = items.filter((m) => !isAsk(m) && !isAlert(m))
  const fmt = (m) => `${m.from}${m.to === me ? '' : ` → ${m.to === 'all' ? '大群' : m.to}`}：${String(m.text || '').replace(/\s+/g, ' ').slice(0, 72)}`
  return {
    ok: true,
    total: items.length,
    ask: ask.slice(-limit).map(fmt),
    alert: alert.slice(-limit).map(fmt),
    restCount: rest.length,
    restLast: rest.slice(-3).map(fmt),
  }
}

/** 看全量日志（宿主排查用）。 */
export function listChat({ limit = 50, root = WB_HOME() } = {}) {
  const all = readJsonl(chatFile(root))
  return { ok: true, total: all.length, messages: all.slice(-Math.max(1, Number(limit) || 50)) }
}

/** 一次能把这些消息排成给模型/人看的短行。 */
const hhmmOf = (at) => {
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return String(at || '').slice(11, 16)
  return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
}

export function formatChat(messages = [], root = WB_HOME()) {
  return messages.map((m) => {
    const hhmm = hhmmOf(m.at)
    const who = m.from === 'boss' ? '老板·汐' : m.from === 'owner' ? '主人' : m.from
    /* 2026-11-03 01:4x 主人：「私的标记要标出是私给谁」——工人这侧的收件箱也一样，
     * 别再笼统写「群/私聊」：群要写哪个群，私聊要写给谁。 */
    const to = String(m.to || 'all')
    const where = to === 'all'
      ? '大群'
      : to.startsWith('grp_')
        ? `群·${groupOf(to, root)?.name || to}`
        : `私→${to === 'boss' ? '老板·汐' : to === 'owner' ? '主人' : to}`
    return `${hhmm} [${where}] ${who}${m.mentionMe ? ' @你' : ''}：${m.text}${m.replyTo ? `（回 ${m.replyTo}）` : ''}`
  }).join('\n')
}


/** 一个人的群名片：名字/头像/简介/角色/能力。点开私聊、看权限都用它。 */
export function profileOf(id, root = WB_HOME()) {
  const wid = String(id || '')
  const w = workers(root).find((x) => x.id === wid)
  const fixed = wid === 'owner' ? { name: '主人', icon: '主', color: '#e6b562', role: '人类主人：最高权限，直接对本鱼说话。' }
    : wid === 'boss' ? { name: '老板·汐', icon: '汐', color: '#57d9d0', role: '本鱼：工坊的老板，派单、验收、对外汇报。' }
      : null
  if (!w && !fixed) return { ok: false, error: `没有这个人：${wid}` }
  const base = w || fixed
  return {
    ok: true,
    id: wid,
    name: base.name,
    icon: base.icon || '?',
    color: base.color || '#8aa8e8',
    role: base.role || '',
    tags: base.tags || [],
    chatRole: roleOf(wid, root),
    caps: capsOf(wid, root),
    yard: wid,
  }
}

/** 群成员一览（按权限从高到低）：给控制台和 CLI 用。 */
export function membersOf(root = WB_HOME()) {
  const order = { root: 0, admin: 1, worker: 2 }
  const list = [
    { id: 'owner', name: '主人', icon: '主', color: '#e6b562' },
    { id: 'boss', name: '老板·汐', icon: '汐', color: '#57d9d0' },
    ...workers(root).map((w) => ({ id: w.id, name: w.name, icon: w.icon, color: w.color })),
  ]
  return list.map((m) => ({ ...m, chatRole: roleOf(m.id, root), caps: capsOf(m.id, root) }))
    .sort((a, b) => (order[a.chatRole] - order[b.chatRole]) || a.name.localeCompare(b.name))
}
