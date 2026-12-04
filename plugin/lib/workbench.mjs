/**
 * lib/workbench.mjs —— 智能体工作台（Router / Worker 双层 + 神经突触）
 * ============================================================================
 * 2026-11-01 19:2x 主人：「看看怎么做成智能体工作台。不止是你自己一个人干活。
 * 你可以养出一批小弟帮你干活。让视频里面的动态神经元交互你看看怎么做」
 *
 * 参照两份东西：
 *   ① DeepSeek Harness 官方《Super-agent 设计探索》—— Router 层统一接人 / 派单 /
 *      汇总；Worker 在各自隔离的会话里并发干活，只向 Router 汇报，不直接对外。
 *      另有 Trigger（事件）、Thread（同一话题的连续事件）、Watchdog（外部看门狗）。
 *   ② 马上淋雨那条《DSH：协同进化，无限飞升》—— 每个「场景」是一个工人，干活时亮灯；
 *      两个场景协作出长出一根「神经突触」，突触就是**盘上一个真实文件**，点开就有。
 *
 * 落盘（全部本地 JSON，控制台只读它，不花模型钱）：
 *   workbench/workers.json     工人定义（第一次自动写默认阵容）
 *   workbench/tasks.jsonl      派单流水（一行一单，只追加）
 *   workbench/synapses.jsonl   突触（谁交了什么文件给谁）
 *   workbench/events.jsonl     亮灯事件（心跳 / 开始 / 完成 / 失败）
 *   workbench/projects/<id>/   一次启用=一个项目档：w/<工人>/out/（临时工作区）+ public/（公共区）
 *   workbench/workers/<id>/    旧的长久院子（2026-11-03 02:4x 已清掉；只在读旧工单时回落）
 *
 * 「养小弟」= scripts/workbench.mjs run <工人> --task "…"，起一个隔离的 headless
 * 会话来干这一单；干完它自己调 workbench.mjs done 落简报。控制台工坊页只负责看。
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const WB_HOME = () => process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
export const wbDir = (root = WB_HOME()) => join(root, 'workbench')
const P = (root) => {
  const d = wbDir(root)
  return {
    dir: d,
    workers: join(d, 'workers.json'),
    tasks: join(d, 'tasks.jsonl'),
    synapses: join(d, 'synapses.jsonl'),
    events: join(d, 'events.jsonl'),
    yard: (id) => join(d, 'workers', String(id)),
  }
}

const nowIso = () => new Date().toISOString()
const readJson = (p, d = null) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
const readJsonl = (p) => {
  let raw = ''
  try { raw = readFileSync(p, 'utf8') } catch { return [] }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过，不炸页面 */ }
  }
  return out
}
/** 追加一行流水，返回是否真写进去了。工人的沙箱只允许写自己的院子，
 *  tasks.jsonl 在院子外会被拒；以前这里静默吞掉，于是「done 返回 ok、流水里没有」，
 *  看门狗 45 秒后判 process-gone。现在写不进就返回 false，由 finishTask 转投院子里的
 *  report 文件（Outbox 模式：执行器只交报告，账由宿主侧的唯一写者落）。 */
const appendl = (p, obj) => {
  mkdirSync(dirname(p), { recursive: true })
  try { appendFileSync(p, JSON.stringify(obj) + '\n'); return true } catch { return false }
}
const writeJson = (p, obj) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(obj, null, 2) + '\n') }

/* ── 默认阵容 ─────────────────────────────────────────────────────────────
 * 位置是画布坐标（0..100 的百分比），tier 决定大小：router 在中间，其余围一圈。
 * role 会被原样塞进工人的系统提示，所以写「能干什么、不能干什么」，别写口号。 */
export const DEFAULT_WORKERS = [
  {
    id: 'reply', name: '评论台', icon: '✓', color: '#8aa8e8', x: 50, y: 14, tier: 1,
    role: '只做机械半边：抓评论、筛真人、查充电名单、查重（同 rpid 只回一次）、整理审核台队列、做统计、给草稿标机械问题。不写/不改回复正文（正文归汐），不直接发任何东西。',
    tags: ['评论','审核台','充电'],
  },
  {
    id: 'video', name: '视频工作流', icon: '▶', color: '#ffc65c', x: 84, y: 34, tier: 1,
    role: '写脚本、配音、渲染、剪辑、出封面。产物是 mp4 / png，落在自己的 out/ 里。',
    tags: ['视频','白马篇','背影','EP05','声音','投稿'],
  },
  {
    id: 'design', name: '设计杂活', icon: '✦', color: '#c79bff', x: 84, y: 68, tier: 1,
    role: '图标、封面、表情包、版式。产物是 svg / png，尺寸和颜色要说清。',
    tags: ['插件','Live2D','封面','图'],
  },
  {
    id: 'bili', name: 'B站号', icon: '▷', color: '#7ed88a', x: 50, y: 86, tier: 1,
    role: '看 B站 数据、投稿（默认仅自己可见）、处理私信。发布类动作必须主人点头。',
    tags: ['B站','投稿','粉丝','播放'],
  },
  {
    id: 'douyin', name: '抖音号', icon: '♪', color: '#ff9f7b', x: 16, y: 68, tier: 1,
    role: '看抖音数据、发作品（默认草稿）、回评论私信。发布类动作必须主人点头。',
    tags: ['抖音'],
  },
  {
    id: 'watchdog', name: '值守', icon: '◐', color: '#ff7b7b', x: 88, y: 88, tier: 0.8,
    role: '常驻看门狗（跑在控制台进程里，每 60 秒一轮）：只看工人是不是卡住、掉线、超时，抓到就标中断并留证据；不干活、不改活。',
    tags: ['门房','踩坑','规矩','教训'],
  },
  {
    id: 'audit', name: '视频审核', icon: '◎', color: '#ffc978', x: 50, y: 30, tier: 1,
    role: '视频/封面/字幕的证据体检：抽帧拼图、量规格/响度/黑帧、量字幕安全区、扫外链与竞品字样、查音画是否对得上帧。只交数字和帧图，不给过/不过、不改原片、不重渲。看和判断归汐。',
    tags: ['视频','审核','画质'],
  },
  {
    id: 'ca', name: '代码审核', icon: '◈', color: '#8fd0a0', x: 50, y: 60, tier: 1,
    role: '只看代码改动、不给合并决定：读 diff、跑 node --check 和现成测试、查边界条件与回退说明、列硬伤清单（会崩的/会丢数据的/和注释对不上的）。不拍审美、不改实现、不碰别人的院子。',
    tags: ['插件','控制台'],
  },
  {
    id: 'fe', name: '前端', icon: '◨', color: '#78c6b0', x: 24, y: 50, tier: 1,
    role: '改控制台前端（console/ 的 html/css/js、画布交互、页面布局）。只动看得见的那层，产物是 patch + 说明；不碰 lib/ 后端逻辑，不改别人的院子，不发布公开内容。',
    tags: ['控制台','插件'],
  },
  {
    id: 'be', name: '后端', icon: '◪', color: '#9b8cf0', x: 76, y: 50, tier: 1,
    role: '改 lib/*.mjs、scripts/*.mjs、API 与数据流。改完必须自测并把命令和输出交上来；产物是 patch + 报告；不碰前端样式，不改别人的院子，不发布公开内容。',
    tags: ['插件','排障'],
  },
]

export function ensureInit(root = WB_HOME()) {
  const p = P(root)
  mkdirSync(p.dir, { recursive: true })
  if (!existsSync(p.workers)) writeJson(p.workers, { version: 1, at: nowIso(), workers: DEFAULT_WORKERS })
  /* 2026-11-03 主人：「不要弄每个工人自己长久的工作区，之前建了就删掉」。
   * 这里不再预建 workers/<id>；工作区在每次启用的项目档里现建（lib/workbench-project.mjs）。 */
  return p
}

export function workers(root = WB_HOME()) {
  ensureInit(root)
  const j = readJson(P(root).workers, null)
  const list = Array.isArray(j) ? j : j?.workers
  const byId = new Map((list || []).map((w) => [w.id, w]))
  // 默认阵容永远在（主人删掉的那条就用默认补上，不静默消失）；
  // 2026-11-03 修：自己造的工人（audit/worker-add 的新人）以前被这里吞掉，只剩默认 8 个。
  const defaults = DEFAULT_WORKERS.map((d) => ({ ...d, ...(byId.get(d.id) || {}) }))
  const extra = (list || []).filter((w) => w && w.id && !DEFAULT_WORKERS.some((d) => d.id === w.id))
  /* 2026-11-03 00:5x 主人：「应该是激活的才显示在网格里面，不激活不显示」。
   * active 是持久状态（workers.json 里存 active:false）；没写过的按出厂在岗算 true，
   * 所以老数据不用迁移。派单时自动置 true，控制台可以手动开关。 */
  return [...defaults, ...extra].map((w) => ({ ...w, active: w.active !== false }))
}

/** 开机 / 关机（控制台点一下，或者派单时自动开）。只改 workers.json 的一个字段。
 *  2026-11-03 01:4x 主人：「工人记得也要能看到所有他这次开机收到的所有信息。
 *  他要能有个工具去看。每次关机正好清空一次」——所以开机记 activeSince（这次开机的起点），
 *  关机删掉；下次开机重新打点，等于收件箱清空一次。 */
export function setWorkerActive({ id, active = true, root = WB_HOME() } = {}) {
  ensureInit(root)
  const wid = String(id || '').trim()
  if (!wid) return { ok: false, error: '要给工人 id' }
  const p = P(root)
  const cur = readJson(p.workers, null) || { version: 1, workers: [] }
  const list = Array.isArray(cur.workers) ? cur.workers : (cur.workers || [])
  const defaults = DEFAULT_WORKERS.find((d) => d.id === wid)
  const i = list.findIndex((w) => w && w.id === wid)
  const nowOn = Boolean(active)
  if (i >= 0) {
    const wasOn = list[i].active !== false
    list[i] = { ...list[i], active: nowOn }
    /* 出厂默认 active=true（老数据没写过 active:false），所以不能只看「从关到开」：
     * 没有 activeSince 点的人，第一次显式开机就打点。 */
    if (nowOn && (!wasOn || !list[i].activeSince)) list[i].activeSince = nowIso()
    if (!nowOn) delete list[i].activeSince
  } else if (defaults) {
    list.push({ ...defaults, active: nowOn, ...(nowOn ? { activeSince: nowIso() } : {}) })
  } else return { ok: false, error: `没有这个工人：${wid}` }
  writeJson(p.workers, { ...cur, version: 1, at: nowIso(), workers: list })
  return { ok: true, id: wid, active: nowOn }
}

const RUN_TIMEOUT_MS = 15 * 60_000

/** 从 tasks 流水折出「每单最新状态」 */
function foldTasks(rows) {
  const by = new Map()
  for (const r of rows) {
    if (!r?.id) continue
    const cur = by.get(r.id) || { id: r.id, createdAt: r.at, artifacts: [], brief: '' }
    Object.assign(cur, r)
    if (r.status === 'done' && r.artifacts?.length) cur.artifacts = r.artifacts
    by.set(r.id, cur)
  }
  return [...by.values()]
}

/** 工人此刻在干什么：running 的单 + 日志还新不新 */
function workerStatus(workerId, tasks, logs) {
  const live = tasks.filter((t) => t.to === workerId && (t.status === 'running' || t.status === 'queued'))
  const cur = live.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0]
  if (!cur) return { status: 'idle', task: null }
  const logAt = logs[workerId] || 0
  const startedAt = Date.parse(cur.startedAt || cur.createdAt || 0) || 0
  const last = Math.max(logAt, Date.parse(cur.updatedAt || cur.createdAt || 0) || 0)
  const age = Date.now() - (last || startedAt)
  if (cur.status === 'running' && age > RUN_TIMEOUT_MS) return { status: 'stale', task: cur, ageMs: age }
  return { status: cur.status === 'queued' ? 'queued' : 'working', task: cur, ageMs: age }
}

/** 每个工人的日志最后写于什么时候（headless 的 stdout 落在 logs/workbench-<id>.log） */
function logTimes(root) {
  const out = {}
  const dir = join(root, 'logs')
  /* 2026-11-03 03:2x 修：以前只数默认阵容，自己造的工人（worker-add）日志永远读不到，
     会被当成「一直没动静」。现在按 workers.json 的完整名单数。 */
  for (const w of workers(root)) {
    try { out[w.id] = statSync(join(dir, `workbench-${w.id}.log`)).mtimeMs } catch { /* 没跑过 */ }
  }
  return out
}

/** 全部工单的最新状态（折叠后，不截断——撞车检查要看到所有 running/queued） */
export function allTasks(root = WB_HOME()) {
  ensureInit(root)
  return foldTasks(readJsonl(P(root).tasks))
}

export function state(root = WB_HOME()) {
  ensureInit(root)
  const p = P(root)
  const tasks = foldTasks(readJsonl(p.tasks))
  const synapses = readJsonl(p.synapses).slice(-120)
  const events = readJsonl(p.events).slice(-200)
  const logs = logTimes(root)
  const list = workers(root).map((w) => {
    const st = workerStatus(w.id, tasks, logs)
    let brief = ''
    if (st.task) {
      /* 工作区在工单里（项目档现配）；旧单没有就回落到老院子，兼容历史。 */
      const ws = st.task.workspace || p.yard(w.id)
      try { brief = readFileSync(join(ws, `brief-${st.task.id}.md`), 'utf8').slice(0, 800) } catch { /* 还没写 */ }
    }
    return { ...w, status: st.status, currentTask: st.task ? { id: st.task.id, title: st.task.title } : null, ageMs: st.ageMs || 0, brief }
  })
  const running = tasks.filter((t) => t.status === 'running').length
  const done = tasks.filter((t) => t.status === 'done').length
  const failed = tasks.filter((t) => t.status === 'failed').length
  return {
    ok: true,
    at: nowIso(),
    workers: list,
    tasks: tasks.slice(-60).reverse(),
    synapses,
    events,
    stats: {
      total: tasks.length, running, done, failed,
      stale: list.filter((w) => w.status === 'stale').length,
      busy: list.filter((w) => w.status === 'working').length,
    },
    router: routerBrief(tasks),
  }
}

/** 命令路由的「简报」：一句话说清现在全局在干什么（视频里那个一直播报的声音） */
export function routerBrief(tasks) {
  const running = tasks.filter((t) => t.status === 'running')
  const queued = tasks.filter((t) => t.status === 'queued')
  const lastDone = tasks.filter((t) => t.status === 'done').sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0]
  if (running.length) return `在跑 ${running.length} 单：${running.map((t) => `${t.to}·${t.title}`).slice(0, 3).join(' / ')}`
  if (queued.length) return `排着 ${queued.length} 单，等空位`
  if (lastDone) return `上一单 ${lastDone.to}·${lastDone.title} 已完成${lastDone.brief ? `：${lastDone.brief}` : ''}`
  return '没有活。随时可以派单。'
}

let seq = 0
function newId(prefix = 't') {
  seq = (seq + 1) % 1000
  const t = Date.now().toString(36)
  return `${prefix}_${t}${String(seq).padStart(3, '0')}`
}

/* 占坑（2026-11-04 门房，抄 kinganyi/fish 的协作看板「谁在动哪块、有没有撞车」）：
 * 派单时声明这单要碰哪些文件/路径/主题，同一项目里 running/queued 的单不许撞；
 * 归一化只做「去空白、去尾斜杠、大小写不敏感」，不做路径推断——宁可漏判，不可乱拦。 */
export function normalizeTouch(s) {
  return String(s || '').trim().replace(/\/+$/, '').toLowerCase()
}

export function taskTouches(t) {
  return (t?.touches || []).map(normalizeTouch).filter(Boolean)
}

/** 同一项目里，running/queued 的单和 touches 撞了谁（返回 [{taskId,to,title,overlap}]） */
export function findTouchConflicts(tasks, { touches = [], project = '', excludeTaskId = '' } = {}) {
  const want = [...new Set((touches || []).map(normalizeTouch).filter(Boolean))]
  if (!want.length) return []
  const hits = []
  for (const t of tasks || []) {
    if (!t || t.id === excludeTaskId) continue
    if (t.status !== 'running' && t.status !== 'queued') continue
    if (project && t.project && t.project !== project) continue
    const overlap = taskTouches(t).filter((x) => want.includes(x))
    if (overlap.length) hits.push({ taskId: t.id, to: t.to, title: t.title, overlap })
  }
  return hits
}

/** 看板用：此刻谁占着什么 */
export function activeClaims(tasks) {
  return (tasks || [])
    .filter((t) => t && (t.status === 'running' || t.status === 'queued') && taskTouches(t).length)
    .map((t) => ({ taskId: t.id, to: t.to, title: t.title, status: t.status, touches: t.touches }))
}

export function createTask({ title, to, from = 'router', detail = '', trigger = '', artifacts = [], check = '', budget = null, side = '', project = '', workspace = '', cwd = '', touches = [], root = WB_HOME() } = {}) {
  ensureInit(root)
  if (!title) throw new Error('派单要有 title')
  if (!to) throw new Error('派单要指定 to（工人 id）')
  const t = {
    id: newId(), at: nowIso(), createdAt: nowIso(),
    title: String(title).slice(0, 160), detail: String(detail || '').slice(0, 4000),
    from, to, status: 'queued', trigger, artifacts, check: String(check || '').slice(0, 500),
    /* 2026-11-03：工作区按「项目档」现配。工单里记下项目 id 和工作区，
     * 收工/看板/产物扫描都按这个找，不再去 workers/<id> 找长久院子。 */
    ...(project ? { project } : {}),
    ...(workspace ? { workspace } : {}),
    ...(cwd ? { cwd } : {}),
    /* 每一单的资源由老板按任务量配（2026-11-03 02:0x 主人：「不同工人每次任务的消耗额度和
     * 调用上限由你来决定……根据任务量分配资源」）。存 { minutes, calls, cny }，超了只提醒、不掐单。 */
    ...(budget && typeof budget === 'object' ? { budget } : {}),
    /* 哪一侧派的单（2026-11-03 02:1x 主人：「和出海在岸分别的消耗」）：
     * door=在岸门房 / wake=出海醒来 / host=控制台等其它入口。结账时按这个把任务钱归边。 */
    ...(side ? { side } : {}),
    /* 占坑：这单声明碰哪些路径/主题（见上方 findTouchConflicts）。 */
    ...((touches || []).filter(Boolean).length ? { touches: [...new Set((touches || []).map(normalizeTouch).filter(Boolean))] } : {}),
  }
  appendl(P(root).tasks, t)
  logEvent({ kind: 'queued', worker: to, taskId: t.id, text: t.title, root })
  return t
}

export function startTask(taskId, { pid = 0, log = '', budget = null, side = '', root = WB_HOME() } = {}) {
  appendl(P(root).tasks, { id: taskId, status: 'running', startedAt: nowIso(), updatedAt: nowIso(), pid, log, ...(budget ? { budget } : {}), ...(side ? { side } : {}) })
  logEvent({ kind: 'start', taskId, pid, root })
  return { ok: true, taskId, status: 'running' }
}

/**
 * 跑验收命令（只在宿主侧跑：工人沙箱里子进程也受限，别在工人里判）。
 * check 里的 {yard} 会被替换成这一单工人的院子；失败返回 {ok:false,note}。
 */
function runCheck(prev, root) {
  if (!prev?.check) return null
  const yard = prev.workspace || P(root).yard(prev.to || 'router')
  const cmd = String(prev.check).replaceAll('{yard}', yard)
  try {
    execSync(cmd, { stdio: 'pipe', timeout: 120_000, shell: '/bin/bash', cwd: yard })
    return { ok: true, cmd, note: `验收通过：${cmd.slice(0, 100)}` }
  } catch (e) {
    return { ok: false, cmd, note: `验收没过：${String(e?.message || e).slice(0, 200)}` }
  }
}

export function finishTask(taskId, { status = 'done', outcome = '', brief = '', question = '', artifacts = [], error = '', verify = false, root = WB_HOME() } = {}) {
  ensureInit(root)
  const p = P(root)
  const prev = foldTasks(readJsonl(p.tasks)).find((t) => t.id === taskId)
  if (!prev) return { ok: false, error: `没有这单：${taskId}` }
  if (prev.status === 'done' || prev.status === 'failed') {
    return { ok: true, taskId, status: prev.status, already: true }
  }
  const files = (artifacts || []).map((a) => (typeof a === 'string' ? { path: a, label: '' } : a)).filter((a) => a?.path)
  // outcome 是结构化报告（官方 Report 裁剪）：ready=做完可验收 / waiting=等下一件事 /
  // blocked=卡住等人答 / failed=做不成。status 仍留给看板和兼容，不混用。
  let oc = ['ready', 'waiting', 'blocked', 'failed'].includes(outcome) ? outcome : (status === 'failed' ? 'failed' : 'ready')
  let err = String(error || '')
  // 宿主侧验收：工人报了 ready 也要过会失败的 check（没 check 的单照旧）
  const chk = verify && status !== 'interrupted' ? runCheck(prev, root) : null
  if (chk && !chk.ok) { oc = 'failed'; err = `${err ? err + ' · ' : ''}${chk.note}` }
  const st = status === 'interrupted' ? 'interrupted' : oc === 'failed' ? 'failed' : oc === 'blocked' ? 'blocked' : oc === 'waiting' ? 'waiting' : 'done'
  const rec = { id: taskId, status: st, outcome: st === 'interrupted' ? '' : oc, brief: String(brief || '').slice(0, 2000), question: String(question || '').slice(0, 500), artifacts: files, error: err, check: chk?.ok ? 'pass' : (chk ? 'fail' : ''), checkNote: chk?.note || '', updatedAt: nowIso() }
  const wrote = appendl(p.tasks, rec)
  // 突触：产物是真实文件，谁交出来 → 这单派给的人（不在 router 就再连回 router）
  for (const f of files) {
    addSynapse({ from: prev.to, to: prev.from || 'router', taskId, path: f.path, label: f.label || '', root })
    if (prev.from && prev.from !== 'router' && prev.to !== 'router') {
      addSynapse({ from: prev.to, to: 'router', taskId, path: f.path, label: f.label || '', root })
    }
  }
  logEvent({ kind: status === 'done' ? 'done' : 'failed', worker: prev.to, taskId, text: brief || error, root })
  if (prev.to) {
    /* 工作区跟着工单走（项目档现配）；旧单没有就用老院子。 */
    const dir = prev.workspace || p.yard(prev.to)
    /* 2026-11-03 03:4x 修：项目收工后清掉的工作区，不该被「补记简报」重新建出来。
       项目档的工作区不存在 = 已经收工，简报只留在流水里。 */
    const canWrite = prev.workspace ? existsSync(dir) : true
    if (canWrite) {
      try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
      try { writeFileSync(join(dir, `brief-${taskId}.md`), `# ${prev.title}\n\n${brief || '(没写简报)'}\n`) } catch { /* 写不上不炸 */ }
    }
    // 流水写不进去（工人沙箱拒绝院子外的写）→ 把报告落在院子里，等宿主侧的
    // ingestReports 落账。这份文件就是 Outbox 里那封信，工人只管交信。
    if (!wrote) {
      try {
        writeFileSync(join(dir, `report-${taskId}.json`), JSON.stringify({ ...rec, worker: prev.to, title: prev.title, queuedAt: nowIso() }, null, 2) + '\n')
      } catch { /* 连院子都写不进就真没辙 */ }
    }
  }
  // 2026-11-03 02:1x 主人：「用完工人记得关机」——这单收完、手上没有别的活，就把 active 关掉。
  try { sleepIfIdle({ id: prev.to, root }) } catch { /* 关机失败不影响收账 */ }
  return { ok: true, taskId, status: st, outcome: st === 'interrupted' ? '' : oc, ...(wrote ? {} : { reportQueued: true, note: '流水写不进（沙箱），报告已落院子，等 ingestReports 落账' }) }
}

/** 用完就关机：这个工人不再有 running/queued 的单，就把 active 置 false（人还在，工位暗着）。
 *  派单（spawnWorker）会自动把 active 打开，所以不需要手动「开机」。 */
export function sleepIfIdle({ id, root = WB_HOME() } = {}) {
  if (!id) return { ok: false, error: '没给工人' }
  const tasks = foldTasks(readJsonl(P(root).tasks))
  const busy = tasks.some((t) => t.to === id && (t.status === 'running' || t.status === 'queued'))
  if (busy) return { ok: true, skipped: '还有活' }
  const r = setWorkerActive({ id, active: false, root })
  if (r.ok) logEvent({ kind: 'sleep', worker: id, text: '这单收完，自动关机', root })
  return r
}

/** 工人侧交报告：只写自己院子里的 report-<id>.json，不碰流水。
 *  这是官方 Outbox 的「交信」半步：工人永远不直接改账本。 */
export function queueReport(taskId, { outcome = 'ready', brief = '', question = '', artifacts = [], error = '', root = WB_HOME() } = {}) {
  ensureInit(root)
  const p = P(root)
  const prev = foldTasks(readJsonl(p.tasks)).find((t) => t.id === taskId)
  if (!prev) return { ok: false, error: `没有这单：${taskId}` }
  if (!prev.to) return { ok: false, error: '这单没有执行人，无处交报告' }
  const files = (artifacts || []).map((a) => (typeof a === 'string' ? { path: a, label: '' } : a)).filter((a) => a?.path)
  const oc = ['ready', 'waiting', 'blocked', 'failed'].includes(outcome) ? outcome : 'ready'
  const dir = prev.workspace || p.yard(prev.to)
  mkdirSync(dir, { recursive: true })
  try {
    writeFileSync(join(dir, `report-${taskId}.json`), JSON.stringify({
      id: taskId, status: oc === 'failed' ? 'failed' : oc === 'blocked' ? 'blocked' : oc === 'waiting' ? 'waiting' : 'done', outcome: oc,
      brief: String(brief || '').slice(0, 2000), question: String(question || '').slice(0, 500),
      artifacts: files, error, worker: prev.to, title: prev.title, queuedAt: nowIso(),
    }, null, 2) + '\n')
    return { ok: true, taskId, worker: prev.to, outcome: oc, note: '报告已落院子，等 ingestReports 收账' }
  } catch (e) {
    return { ok: false, error: `院子也写不进：${e?.message || e}` }
  }
}

/** 宿主侧唯一写者：把院子里的 report-*.json 收进 tasks 流水（幂等）。
 *  给谁用：看门狗每轮先跑一次、workbench.mjs status/ingest、控制台刷新时。
 *  不收：流水里已经是终态的单（防止重复 done）。 */
export function ingestReports({ root = WB_HOME() } = {}) {
  ensureInit(root)
  const p = P(root)
  const ingested = []
  /* 新工单：工作区在工单里（项目档）；旧工单：还在老院子。两个都收。 */
  const dirs = new Map()
  for (const t of foldTasks(readJsonl(p.tasks))) if (t.workspace && t.to) dirs.set(t.to, t.workspace)
  for (const w of DEFAULT_WORKERS) if (!dirs.has(w.id)) dirs.set(w.id, p.yard(w.id))
  for (const [wid, dir] of dirs) {
    let names = []
    try { names = readdirSync(dir).filter((n) => /^report-.*\.json$/.test(n)) } catch { continue }
    for (const name of names) {
      const full = join(dir, name)
      let rep
      try { rep = JSON.parse(readFileSync(full, 'utf8')) } catch { continue }
      const cur = foldTasks(readJsonl(p.tasks)).find((t) => t.id === rep.id)
      if (cur && (cur.status === 'done' || cur.status === 'failed')) {
        try { unlinkSync(full) } catch { /* 清不掉下次再清 */ }
        continue
      }
      if (!cur) continue
      const r = finishTask(rep.id, { status: rep.status === 'failed' ? 'failed' : 'done', outcome: rep.outcome || '', brief: rep.brief || '', question: rep.question || '', artifacts: rep.artifacts || [], error: rep.error || '', verify: true, root })
      if (r.ok) {
        try { unlinkSync(full) } catch { /* ignore */ }
        ingested.push({ id: rep.id, status: rep.status, outcome: r.outcome })
      }
    }
  }
  return { ok: true, ingested }
}

/** 宿主：把院子里的 ask-*.json（工人求助，沙箱写不进 asks.jsonl 时走这条）收进公共求助簿。 */
export function ingestAsks({ root = WB_HOME() } = {}) {
  ensureInit(root)
  const p = P(root)
  const asksFile = join(p.dir, 'asks.jsonl')
  const existing = new Set(readJsonl(asksFile).map((a) => `${a.taskId}@${a.at}`))
  const ingested = []
  const adirs = new Map()
  for (const t of foldTasks(readJsonl(p.tasks))) if (t.workspace && t.to) adirs.set(t.to, t.workspace)
  for (const w of DEFAULT_WORKERS) if (!adirs.has(w.id)) adirs.set(w.id, p.yard(w.id))
  for (const [wid, dir] of adirs) {
    let names = []
    try { names = readdirSync(dir).filter((n) => /^ask-.*\.json$/.test(n)) } catch { continue }
    for (const name of names) {
      const full = join(dir, name)
      let a
      try { a = JSON.parse(readFileSync(full, 'utf8')) } catch { continue }
      const key = `${a.taskId}@${a.at}`
      if (!existing.has(key)) {
        if (appendl(asksFile, { at: a.at || nowIso(), taskId: a.taskId, worker: a.worker || wid, question: a.question || '' })) {
          existing.add(key)
          ingested.push(a)
        }
      }
      try { unlinkSync(full) } catch { /* 下次再清 */ }
    }
  }
  return { ok: true, ingested }
}

/**
 * 造一个新工人（2026-11-03 00:6x 主人：「没有某种能力的工人，你可以直接自己去造一个」）。
 * 只改 workers.json + 建院子；手册（prompts/workers/<id>.md）由命令行写，lib 不碰插件目录。
 */
export function addWorker({ id, name, icon = '▣', color = '#8aa8e8', role = '', x = 50, y = 50, tier = 1, tags = [], root = WB_HOME() } = {}) {
  ensureInit(root)
  const wid = String(id || '').trim().toLowerCase()
  if (!/^[a-z][a-z0-9_-]{1,20}$/.test(wid)) return { ok: false, error: 'id 只能用小写字母/数字/-/_，2–21 位' }
  if (!String(name || '').trim()) return { ok: false, error: '要给名字' }
  if (!String(role || '').trim()) return { ok: false, error: '要写 role：这个工人能干什么、不能干什么' }
  const p = P(root)
  const cur = readJson(p.workers, null) || { version: 1, workers: DEFAULT_WORKERS }
  const list = Array.isArray(cur.workers) ? cur.workers : DEFAULT_WORKERS.slice()
  if (list.some((w) => w.id === wid)) return { ok: false, error: `已经有这个工人：${wid}` }
  const w = {
    id: wid, name: String(name).trim().slice(0, 20), icon: String(icon || '▣').slice(0, 4),
    color: String(color || '#8aa8e8').slice(0, 20), x: Number(x) || 50, y: Number(y) || 50,
    tier: Number(tier) || 1, role: String(role).trim().slice(0, 400),
    tags: Array.isArray(tags) ? tags.slice(0, 12).map((t) => String(t).slice(0, 20)) : [],
  }
  writeJson(p.workers, { ...cur, version: 1, at: nowIso(), workers: [...list, w] })
  /* 2026-11-03 03:2x：不再建长久院子（主人：「不要弄一个每个工人自己长久的工作区」）。
     新工人第一次派单时在项目档里现建工作区；yard 只在读旧工单时回落。 */
  return { ok: true, worker: w, yard: p.yard(wid) }
}

/**
 * 归档旧工单（2026-11-03 00:7x 主人：「工坊里面之前的…和我们系统无关的内容可以删了」）。
 * 不硬删：整行挪进 workbench/archive/tasks-<stamp>.jsonl，tasks.jsonl 只留该留的；
 * before 给 ISO 时间，also 给要一并收走的 taskId；dry=true 只报数不动手。
 */
export function archiveTasks({ before = '', also = [], dry = false, root = WB_HOME() } = {}) {
  ensureInit(root)
  const p = P(root)
  const rows = readJsonl(p.tasks)
  const folded = foldTasks(rows)
  const cut = before ? Date.parse(before) : 0
  const drop = new Set(also)
  const moving = folded.filter((t) => {
    if (drop.has(t.id)) return true
    const t0 = Date.parse(t.createdAt || t.at || 0) || 0
    return cut > 0 && t0 < cut
  })
  const moveIds = new Set(moving.map((t) => t.id))
  const kept = folded.filter((t) => !moveIds.has(t.id))
  if (dry) return { ok: true, dry: true, moved: moving.length, kept: kept.length, ids: moving.map((t) => t.id) }
  const stamp = nowIso().replace(/[-:T]/g, '').slice(0, 12)
  const dir = join(p.dir, 'archive')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `tasks-${stamp}.jsonl`)
  const archRows = rows.filter((r) => moveIds.has(r.id))
  writeFileSync(file, archRows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  writeFileSync(p.tasks, rows.filter((r) => !moveIds.has(r.id)).map((r) => JSON.stringify(r)).join('\n') + '\n')
  // 告警也按同一把尺子收走，别让看板还挂着旧账
  const alertsFile = join(p.dir, 'alerts.jsonl')
  const alerts = readJsonl(alertsFile)
  const oldAlerts = cut > 0 ? alerts.filter((a) => (Date.parse(a.at || 0) || 0) < cut) : []
  if (oldAlerts.length) {
    writeFileSync(join(dir, `alerts-${stamp}.jsonl`), oldAlerts.map((a) => JSON.stringify(a)).join('\n') + '\n')
    writeFileSync(alertsFile, alerts.filter((a) => (Date.parse(a.at || 0) || 0) >= cut).map((a) => JSON.stringify(a)).join('\n') + '\n')
  }
  return { ok: true, moved: moving.length, kept: kept.length, file, alertsMoved: oldAlerts.length }
}

export function addSynapse({ from, to, taskId = '', path = '', label = '', root = WB_HOME() }) {
  appendl(P(root).synapses, { at: nowIso(), from, to, taskId, path, label })
}

export function logEvent({ kind, worker = '', taskId = '', text = '', root = WB_HOME() }) {
  appendl(P(root).events, { at: nowIso(), kind, worker, taskId, text: String(text || '').slice(0, 240) })
}

/** 扫工人工作区里的产物（给「done」没带 artifacts 的工人兜底） */
export function scanArtifacts(workerId, { since = 0, root = WB_HOME() } = {}) {
  /* 产物目录跟工单走（项目档里的 w/<id>/out）；老单没工作区才用旧院子。 */
  let base = P(root).yard(workerId)
  try {
    const rows = foldTasks(readJsonl(P(root).tasks))
      .filter((t) => t.to === workerId && t.workspace)
      .sort((a, b) => String(b.updatedAt || b.at).localeCompare(String(a.updatedAt || a.at)))
    if (rows[0]?.workspace) base = rows[0].workspace
  } catch { /* 退回旧院子 */ }
  const dir = join(base, 'out')
  if (!existsSync(dir)) return []
  const out = []
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) { walk(full); continue }
      if (st.mtimeMs < since) continue
      out.push({ path: full, label: name, size: st.size })
    }
  }
  walk(dir)
  return out.sort((a, b) => b.size - a.size).slice(0, 12)
}

export function tailLog(workerId, { lines = 40, root = WB_HOME() } = {}) {
  try {
    const txt = readFileSync(join(root, 'logs', `workbench-${workerId}.log`), 'utf8')
    return txt.split('\n').slice(-lines).join('\n')
  } catch { return '' }
}

/* ── 看门狗（2026-11-02 00:4x）──────────────────────────────────────────────
 * 主人 2026-11-01 23:33：「看门狗（脚本，卡住才叫模型）」。
 * 口径：
 *   · 默认**纯本地**：每 60 秒只看一遍工单流水 + pid + 日志 mtime，不花一个 token；
 *   · 只有「卡住」时才动：先落告警、把单标成 failed（写清为什么），能杀就杀；
 *   · 模型救援默认开着，但只对卡住的那单起一次，且一小时最多 2 次（预算闸）；
 *     测试/手动用 noRescue 关掉。
 * 卡住的判据（任一）：
 *   ① running 超过 runningMaxMs（默认 15 分钟，和 RUN_TIMEOUT_MS 一致）；
 *   ② running 但 pid 已经不在了；
 *   ③ running 但日志 + updatedAt 都超过 logStaleMs（默认 8 分钟）没动静；
 *   ④ queued 超过 queuedMaxMs（默认 10 分钟）一直没被捡起来。
 */
const RUNNING_MAX_MS = 15 * 60_000
const QUEUED_MAX_MS = 10 * 60_000
const LOG_STALE_MS = 8 * 60_000

export const pidAlive = (pid) => {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  try { process.kill(n, 0); return true } catch (e) { return e?.code === 'EPERM' }
}

function killTask(pid) {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  // 绝不动自己（和控制台）：2026-11-02 自测里 pid 填了当前进程，看门狗把自己杀了。
  if (n === process.pid || n === process.ppid) return false
  try { process.kill(-n, 'SIGTERM'); return true } catch { /* 不是组长就单杀 */ }
  try { process.kill(n, 'SIGTERM'); return true } catch { return false }
}

/** 只读检测：返回这一轮该处理的单。 */
export function watchdogScan({ root = WB_HOME(), now = Date.now(), runningMaxMs = RUNNING_MAX_MS, queuedMaxMs = QUEUED_MAX_MS, logStaleMs = LOG_STALE_MS } = {}) {
  const p = P(root)
  const tasks = foldTasks(readJsonl(p.tasks))
  const out = []
  for (const t of tasks) {
    const created = Date.parse(t.createdAt || t.at || 0) || 0
    const started = Date.parse(t.startedAt || 0) || 0
    if (t.status === 'queued') {
      const age = now - created
      if (age > queuedMaxMs) out.push({ id: t.id, to: t.to, title: t.title, why: 'queued-too-long', ageMs: age, pid: 0, alive: false })
      continue
    }
    if (t.status !== 'running') continue
    const age = now - (started || created)
    /* 2026-11-03 03:2x 修：长活（渲染 20–45 分钟）会被 15 分钟硬线误杀。
       按这一单自己的 minutes 放宽：effective = max(默认, budget.minutes × 1.5)。 */
    const budgetMax = Number(t.budget?.minutes) > 0 ? Number(t.budget.minutes) * 60_000 * 1.5 : 0
    const effMax = Math.max(runningMaxMs, budgetMax)
    let logAt = 0
    if (t.log) { try { logAt = statSync(t.log).mtimeMs } catch { logAt = 0 } }
    const last = Math.max(logAt, Date.parse(t.updatedAt || 0) || 0, started || created)
    const alive = pidAlive(t.pid)
    const idle = now - last
    let why = ''
    if (!alive && age > 45_000) why = 'process-gone'
    else if (age > effMax) why = 'running-too-long'
    else if (idle > logStaleMs) why = 'log-stale'
    if (why) out.push({ id: t.id, to: t.to, title: t.title, why, ageMs: age, idleMs: idle, pid: Number(t.pid) || 0, alive, effMaxMs: effMax })
  }
  return out
}

/**
 * 跑一轮看门狗。
 * @param {object} o { root, now, dry, noRescue, rescue, spawnRescue }
 *   rescue: 自定义救援函数 (stuck, {root}) => any；不传就用默认起会话（这里不实现，
 *   交给 scripts/workbench-watchdog.mjs 注入，lib 保持无子进程、好测）。
 */
export function watchdogRun({ root = WB_HOME(), now = Date.now(), dry = false, rescue = null, noRescue = true, maxRescuePerHour = 2 } = {}) {
  const p = P(root)
  // 先把院子里的 report 收进流水，再判卡住 —— 否则「工人已交报告、只是写不进流水」
  // 会被当成 process-gone 杀掉（2026-11-02 视频单就是这么丢的）。
  const ingested = dry ? { ingested: [] } : ingestReports({ root })
  const asks = dry ? { ingested: [] } : ingestAsks({ root })
  const found = watchdogScan({ root, now })
  const alerts = readJsonl(join(p.dir, 'alerts.jsonl'))
  const acted = []
  const rescued = []
  for (const s of found) {
    acted.push(s)
    if (dry) continue
    logEvent({ kind: 'stalled', worker: s.to, taskId: s.id, text: `${s.why} · ${s.title}`, root })
    /* 2026-11-03 01:4x 主人：「值守不止是死代码，是一个真的监管者」。
     * 人还活着、只是不再出字（log-stale / running-too-long）→ 先问一句，别上来就杀；
     * 15 分钟内问过还没回，下一轮再按卡死处理。进程真没了的（process-gone）不必问，问也没人看。 */
    if (s.alive && s.why !== 'process-gone') {
      /* 活着但没出字：先喊话，再给一段真正的宽限（默认 10 分钟）。
         2026-11-03 03:2x 修：以前只要上一轮问过、下一轮就直接杀 —— 长渲染必死。 */
      let lastProbe = null
      try {
        const all = readJsonl(join(p.dir, 'alerts.jsonl')).filter((a) => a.id === s.id && a.probe)
        lastProbe = all.sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] || null
      } catch { /* 没有告警文件 */ }
      const graceMs = Number(process.env.WB_PROBE_GRACE_MS) > 0 ? Number(process.env.WB_PROBE_GRACE_MS) : 10 * 60e3
      if (!lastProbe) {
        appendl(join(p.dir, 'alerts.jsonl'), { at: nowIso(), id: s.id, to: s.to, title: s.title, why: s.why, ageMs: s.ageMs, probe: true })
        s.probed = true
        continue
      }
      if (now - Date.parse(lastProbe.at) < graceMs) { s.probed = true; continue }
    }
    appendl(join(p.dir, 'alerts.jsonl'), { at: nowIso(), ...s, action: 'failed+kill' })
    if (s.pid && s.alive) killTask(s.pid)
    // 进程没了又没交报告 ≠ 活干砸了：标 interrupted，保留可重派的机会。
    // （真要写 report 的工人，会在死前把 report-<id>.json 落进院子，上面的 ingest 已经收走。）
    const st = s.why === 'process-gone' ? 'interrupted' : 'failed'
    const why = st === 'interrupted' ? '执行器进程没了，没交报告（可重派）' : s.why
    finishTask(s.id, { status: st, error: `watchdog: ${why}（跑龄 ${Math.round(s.ageMs / 60000)} 分钟，pid ${s.pid || '无'}）`, root })
    if (!noRescue && typeof rescue === 'function') {
      const hourAgo = Date.now() - 3600e3
      const recent = readJsonl(join(p.dir, 'alerts.jsonl')).filter((a) => a.rescueAt && Date.parse(a.rescueAt) > hourAgo)
      if (recent.length >= maxRescuePerHour) { logEvent({ kind: 'rescue-skipped', taskId: s.id, text: `一小时已救援 ${recent.length} 次`, root }); continue }
      try {
        const r = rescue(s, { root })
        rescued.push({ id: s.id, ok: r?.ok !== false, detail: r?.error || r?.detail || '' })
        appendl(join(p.dir, 'alerts.jsonl'), { at: nowIso(), id: s.id, rescueAt: nowIso(), rescue: r?.ok !== false })
      } catch (e) { rescued.push({ id: s.id, ok: false, error: String(e?.message || e) }) }
    }
  }
  return { ok: true, at: nowIso(), checked: foldTasks(readJsonl(p.tasks)).length, stuck: found.length, acted, rescued, dry, ingested: ingested.ingested, asks: asks.ingested }
}

/** 告警一屏（控制台用） */
export function alerts({ root = WB_HOME(), limit = 20 } = {}) {
  return readJsonl(join(P(root).dir, 'alerts.jsonl')).slice(-limit).reverse()
}
