#!/usr/bin/env node
/**
 * scripts/workbench.mjs —— 给「工坊」派单 / 收单 / 看板
 * ============================================================================
 * 用法（2026-11-03 改：工作区/权限/公共区都按「项目档」现配，不再有长久院子）：
 *   node scripts/workbench.mjs project new --file spec.json   # 每次启用先配这一份
 *   node scripts/workbench.mjs project status                 # 这次启用的配置 + 待批权限
 *   node scripts/workbench.mjs project close --keep a,b       # 关机→挑文件→清工作区
 *   node scripts/workbench.mjs project sync                   # 把工人的公共区中转搬进 public/
 *   node scripts/workbench.mjs status [--json]                # 看板（控制台也读同一份）
 *   node scripts/workbench.mjs workers                        # 阵容
 *   node scripts/workbench.mjs run <工人> --title "…" --task "…"
 *        [--touches "out/shots/shot4.mp4,out/plates"]   # 占坑：同一项目里别人正占着就拦，确实要并行加 --force
 *   node scripts/workbench.mjs done|report|ingest …
 *   node scripts/workbench.mjs perm request --cmd "…" --why "…"   # 工人：越权申请
 *   node scripts/workbench.mjs perm list|approve <id>|deny <id> --reason "…"
 *   node scripts/workbench.mjs share <文件>                   # 工人：交给公共区
 *
 * 一次 run 会花钱（一个 headless 会话）。主人没点头不要批量跑。
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { readModelPage, selectionFromConfig, writeModelOverlay } from '../lib/model-config.mjs'
import { kernelLaunch } from '../lib/kernel.mjs'
import { headlessEnv } from '../lib/reload.mjs'
import * as wb from '../lib/workbench.mjs'
import * as wbp from '../lib/workbench-project.mjs'
import * as wbChat from '../lib/workbench-chat.mjs'
import * as ws from '../lib/workbench-session.mjs'
import { listPlans, loadPlan, makePlan, nextStep, planSummary, updateStep } from '../lib/workbench-plan.mjs'
import { runDoctor } from '../lib/workbench-doctor.mjs'
import { makeTaskBudget } from '../lib/task-budget.mjs'
import { execSync } from 'node:child_process'

/* 档位从低到高。2026-11-04 07:0x 修：原来声明在文件后半（第 925 行），
 * 但派单那段是模块顶层代码（第 403 行）先跑，const 还在 TDZ 里 → 一派单就
 * ReferenceError: Cannot access 'EFFORT_RANK' before initialization。
 * 常量挪到文件顶部，用它的地方在哪都不会踩到。 */
const EFFORT_RANK = ['minimal', 'low', 'medium', 'high', 'max']

const argv = process.argv.slice(2)
const cmd = argv[0] || 'status'
const flag = (name, d = '') => {
  const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (i < 0) return d
  const a = argv[i]
  if (a.includes('=')) return a.slice(a.indexOf('=') + 1)
  const v = argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}
const out = (o) => console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2))

/* 每一单的资源由老板按任务量配（2026-11-03 02:0x 主人：「不同工人每次任务的消耗额度和
 * 调用上限由你来决定给他每次任务，你根据任务量分配资源」「要考虑到当前模型的单价情况，
 * 峰还是谷时」）。calls/minutes 手动给；cny 没给就按实测单次 token 结构 × 当前峰谷价估。
 * 越过这组数只提醒老板、不杀工人；工人差几步就交时用 report --outcome waiting 申请追加。 */
const workerModelOf = (w) => {
  let cfgW = {}
  try { cfgW = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8')) } catch { /* 用默认 */ }
  const forced = cfgW?.workbench?.workerModel
  return w?.model?.provider ? w.model : (forced?.provider ? forced : WORKER_MODEL)
}
/* 这一单是哪一侧派的（在岸门房 / 出海醒来 / 控制台）—— 账本按它分边。 */
const sideOfEnv = () => {
  const w = String(process.env.DSH_WORLD_EYE_WAKE || '')
  if (w === 'door') return 'door'
  if (w === 'self' || w === 'reload' || w === 'watchdog') return 'wake'
  /* 2026-11-03 02:2x 实测：工具的 shell 里 DSH_WORLD_EYE_WAKE 被剥掉了（只有 DSH_PROFILE），
   * 而且我常常先 cd 到插件目录再跑命令，cwd 也不可靠。最稳的是会话 id：
   * 门房会话的目录在 sessions/--…-.dsh-world-eye-door--/session-<id>，醒来在 --…-.dsh-world-eye--。 */
  const sid = String(process.env.DSH_SESSION_ID || '')
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  if (sid) {
    const esc = (p) => String(p).replace(/^\/+/, '').replace(/\//g, '-')
    const sessions = join(dshHome, 'sessions')
    const user = process.env.HOME || ''
    if (existsSync(join(sessions, `--${esc(join(user, '.dsh', 'world-eye-door'))}--`, sid))) return 'door'
    if (existsSync(join(sessions, `--${esc(join(user, '.dsh', 'world-eye'))}--`, sid))) return 'wake'
  }
  const cwd = process.cwd()
  if (/[\\/]world-eye-door$/.test(cwd)) return 'door'
  if (/[\\/]\.dsh[\\/]world-eye$/.test(cwd)) return 'wake'
  return 'host'
}
const pickBudget = (w, minutes = '') => {
  const sel = workerModelOf(w)
  return makeTaskBudget({
    minutes: minutes || flag('minutes', ''),
    calls: flag('calls', ''),
    cny: flag('cny', ''),
    provider: sel.provider,
    model: sel.model,
    root: ROOT,
  })
}
const budgetLine = (b) => `约 ${b.minutes} 分钟 / ${b.calls} 次工具调用 / ¥${b.cny} 以内`
  + (b.price?.billed === false ? '（这条模型路线不记钱，但调用次数照算）' : `（派单时${b.price?.label || '谷时'}；峰时会翻倍）`)

const ROOT = wb.WB_HOME()
const HERE = dirname(fileURLToPath(import.meta.url))

/* ── 工人后端（2026-11-25 主人）：工人本身就可以是 Codex ──────────────────────
 * 「对于 GPT 系列的模型在 codex 上跑能力会强很多」——所以不是给工人发一个「调用 codex」的工具，
 * 而是让这一单直接由 `codex exec` 跑：它在自己那格里用自己的工具干活，产物/日志/收单全走老路。
 * 默认仍然是 dsh；要切：工人记录里 backend:'codex'、项目档成员 backend、`run --backend codex`、
 * 或 config.json 的 workbench.backend。 */
const CODEX_BIN = process.env.WORLD_EYE_CODEX_BIN
  || join(homedir(), '.dsh/profiles/desktop/node_modules/.bin/codex')
/* 工人模型（2026-11-03 00:3x 主人：「现在只有 DeepSeek V4.1 flash 1017 性价比最高能用，先都用这个」）。
 * 单个工人可以在 workers.json 里写 model/effort 覆盖；config.workbench.workerModel 也能整体换。
 * 思考强度按活走：工人自身 effort=auto 时按任务关键词挑 low/medium/high。 */
const WORKER_MODEL = { provider: 'aliyun-token-plan', model: 'deepseek-v4.1-flash-1017' }
/* 时间统一按本机时区显示：流水里存 ISO(UTC)，直接 slice(11,16) 会差 8 小时（2026-11-03 踩到）。 */
const localHm = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }) }

/* 2026-11-03 01:2x 主人：「派单群聊信息不显示吗」「网络是实时显示当前已激活班组群聊状态的可视化页面」——
 * 派单/收单都往这个工人所在班组的**真实群**里投一条，群聊有动静，网络图那边才是在看真的东西。 */
function crewGroupOf(workerId) {
  try {
    const crews = wbChat.listCrews(ROOT)
    const c = crews.find((x) => [...(x.members || []), ...(x.reviewer ? [x.reviewer] : []), ...(x.admins || [])].includes(workerId))
    if (!c) return 'all'
    if (c.groupId && wbChat.groupOf(c.groupId, ROOT)) return c.groupId
    const g = wbChat.listGroups(ROOT).find((x) => x.name === c.name)
    return g?.id || 'all'
  } catch { return 'all' }
}
function announce(text, { workerId = '', taskId = '' } = {}) {
  try {
    wbChat.sendChat({ from: 'boss', to: crewGroupOf(workerId), text, taskId }, { root: ROOT })
  } catch { /* 群发不出去不影响派单 */ }
}

/* 派单前先找这次启用的项目档：工作区、权限、档位都从它来（主人 11-03：每次手动配置）。 */
function launchContext(workerId) {
  const r = wbp.resolveProject({ projectId: String(flag('project', '') || ''), workerId, root: ROOT })
  if (!r.ok) return r
  mkdirSync(join(r.member.workspace, 'out'), { recursive: true })
  return r
}

if (cmd === 'project') {
  /* 项目档：一次启用 = 一份配置 + 一批临时工作区 + 一个公共区；收工清场。 */
  const sub = String(argv[1] || 'status').toLowerCase()
  if (sub === 'new') {
    const file = String(flag('file', '') || '').trim()
    let spec = null
    if (file) {
      try { spec = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { out({ ok: false, error: `spec 解析失败：${e.message}` }); process.exit(1) }
    }
    const parseMember = (s) => {
      const [worker, role, effort] = String(s).split(':').map((x) => x.trim())
      return { worker, role: role || 'worker', effort: effort || 'low' }
    }
    const membersArg = String(flag('members', '') || '').trim()
    const members = membersArg ? membersArg.split(',').map(parseMember) : (spec?.members || [])
    const r = wbp.openProject({
      title: String(flag('title', '') || spec?.title || '').trim(),
      note: String(flag('note', '') || spec?.note || '').trim(),
      groupName: String(flag('group', '') || spec?.group || '').trim(),
      members,
      model: spec?.model || null,
      root: ROOT,
    })
    if (!r.ok) { out(r); process.exit(1) }
    out({ ok: true, projectId: r.project.id, dir: r.project.dir, say: wbp.describeProject(r.project) })
  } else if (sub === 'list') {
    out(wbp.listProjects(ROOT).map((p) => `${p.status === 'open' ? '● 开着' : '○ 已收工'}  ${p.id}  ${p.at.slice(0, 16).replace('T', ' ')}  ${p.title}  · ${(p.members || []).length} 人`).join('\n') || '(还没有项目档)')
  } else if (sub === 'status') {
    const pidArg = String(argv[2] || '').trim().startsWith('--') ? '' : String(argv[2] || '').trim()
    const p = pidArg ? wbp.loadProject(pidArg, ROOT) : wbp.currentProject(ROOT)
    if (!p) { out('(没有开着的项目档；每次启用先 project new)'); process.exit(0) }
    out(wbp.describeProject(p))
    const st = wb.state(ROOT)
    const ts = (st.tasks || []).filter((t) => t.project === p.id)
    out('')
    out(`工单 ${ts.length} 单：` + (ts.length ? '' : '（还没有）'))
    for (const t of ts.slice(-10)) out(`  ${localHm(t.updatedAt || t.at)} [${t.status}] ${t.to} · ${t.title}`)
    const pr = wbp.listPermissionRequests({ project: p, root: ROOT })
    if (pr.ok && pr.requests.length) {
      out('')
      out(`待批权限 ${pr.requests.length} 条：`)
      for (const r of pr.requests) out(`  ${r.id} · ${r.worker}${r.taskId ? `（${r.taskId}）` : ''} · ${r.cmd}${r.danger?.dangerous ? ` ⚠️ ${r.danger.hits.join('、')}` : ''}`)
    }
    if (p.kept?.length) out(`\n收工时留下 ${p.kept.length} 个文件，见 kept/。`)
  } else if (sub === 'close') {
    const id = String(argv[2] || '').trim().startsWith('--') ? '' : String(argv[2] || '').trim()
    const keep = String(flag('keep', '') || '').split(',').map((x) => x.trim()).filter(Boolean)
    const r = wbp.closeProject({ projectId: id, keep, keepAll: argv.includes('--keep-all'), note: String(flag('note', '') || ''), root: ROOT })
    if (!r.ok) { out(r); process.exit(1) }
    out({ ok: true, projectId: r.project.id, killed: r.killed, kept: r.kept, dir: r.dir, retro: r.retro })
  } else if (sub === 'sync') {
    const sid = String(argv[2] || '').trim().startsWith('--') ? '' : String(argv[2] || '').trim()
    out(wbp.syncPublic({ project: sid ? wbp.loadProject(sid, ROOT) : null, root: ROOT }))
  } else if (sub === 'add') {
    /* 中途加一个人（值守巡检这类）：角色/档位现配，不重开整个档。 */
    const pidArg = String(argv[2] || '').trim().startsWith('--') ? '' : String(argv[2] || '').trim()
    const worker = String(flag('worker', '') || '').trim()
    const r = wbp.addMember({
      projectId: pidArg, worker,
      role: String(flag('role', 'admin') || 'admin'),
      effort: String(flag('effort', 'high') || 'high'),
      root: ROOT,
    })
    out(r)
    if (!r.ok) process.exit(1)
  } else {
    out({ ok: false, error: `不认识的 project 子命令：${sub}（new / add / list / status / close / sync）` })
    process.exit(1)
  }
} else if (cmd === 'perm') {
  /* 权限申请：工人只能写自己的工作区 + 群里 @ 上一级；决议由管理员/老板在宿主侧落。 */
  const sub = String(argv[1] || 'list').toLowerCase()
  const worker = String(process.env.WORLD_EYE_WORKER || flag('as', '') || '').trim()
  if (sub === 'request' || sub === 'req') {
    const cmdText = String(flag('cmd', '') || '').trim()
    const why = String(flag('why', '') || '').trim()
    const r = wbp.requestPermission({ taskId: String(flag('task', '') || ''), cmd: cmdText, why, worker, root: ROOT })
    out(r)
    if (!r.ok) process.exit(1)
  } else if (sub === 'list') {
    const lid = String(argv[2] || '').trim().startsWith('--') ? '' : String(argv[2] || '').trim()
    const r = wbp.listPermissionRequests({ project: lid ? wbp.loadProject(lid, ROOT) : null, root: ROOT })
    if (!r.ok) { out(r); process.exit(1) }
    if (argv.includes('--json')) out(r)
    else if (!r.requests.length) out('(没有待批的权限申请)')
    else for (const x of r.requests) {
      out(`${x.id} · ${x.at.slice(11, 16)} · ${x.worker}${x.taskId ? `（${x.taskId}）` : ''} · 交给 ${x.to}`)
      out(`  命令：${x.cmd}`)
      out(`  为什么：${x.why}`)
      if (x.danger?.dangerous) out(`  ⚠️ 像危险命令：${x.danger.hits.join('、')}（要 --force 才批）`)
    }
  } else if (sub === 'approve' || sub === 'ok') {
    const reqId = String(argv[2] || '').trim()
    const r = wbp.approvePermission({ reqId, by: String(flag('as', '') || 'boss'), note: String(flag('note', '') || ''), force: argv.includes('--force'), root: ROOT })
    out(r)
    if (!r.ok) process.exit(1)
  } else if (sub === 'deny' || sub === 'no') {
    const reqId = String(argv[2] || '').trim()
    const r = wbp.denyPermission({ reqId, by: String(flag('as', '') || 'boss'), reason: String(flag('reason', '') || ''), root: ROOT })
    out(r)
    if (!r.ok) process.exit(1)
  } else {
    out({ ok: false, error: `不认识的 perm 子命令：${sub}（request / list / approve / deny）` })
    process.exit(1)
  }
} else if (cmd === 'share') {
  /* 工人把文件放进群公共区；沙箱不让直写就落中转，宿主 sync 搬过去。 */
  const file = String(flag('file', '') || argv[1] || '').trim()
  const worker = String(process.env.WORLD_EYE_WORKER || flag('as', '') || '').trim()
  if (!file || !worker) { out({ ok: false, error: '用法（工人侧）：share <文件>；--as 只在宿主侧代理时用' }); process.exit(1) }
  const r = wbp.shareFile({ file, project: wbp.currentProject(ROOT), worker, root: ROOT })
  out(r)
  if (!r.ok) process.exit(1)
} else if (cmd === 'init') {
  wb.ensureInit(ROOT)
  out({ ok: true, dir: wb.wbDir(ROOT), workers: wb.workers(ROOT).map((w) => `${w.icon} ${w.id} ${w.name}`) })
} else if (cmd === 'workers') {
  out(wb.workers(ROOT).map((w) => ({ id: w.id, name: w.name, role: w.role })))
} else if (cmd === 'worker-set') {
  // 改单个工人的模型/思考强度：worker-set <id> --effort auto|low|medium|high|max [--model-provider p --model m]
  const id = String(argv[1] || '').trim()
  const cur = wb.workers(ROOT).find((w) => w.id === id)
  if (!cur) { out({ ok: false, error: `没有这个工人：${id}` }); process.exit(1) }
  const effort = String(flag('effort', '') || '').trim()
  const mp = String(flag('model-provider', '') || '').trim()
  const mm = String(flag('model', '') || '').trim()
  const j = JSON.parse(readFileSync(join(wb.wbDir(ROOT), 'workers.json'), 'utf8'))
  const i = j.workers.findIndex((w) => w.id === id)
  if (i < 0) { out({ ok: false, error: 'workers.json 里没有这个人（默认阵容不可改？先 worker-add）' }); process.exit(1) }
  if (effort) j.workers[i].effort = effort
  if (mp && mm) j.workers[i].model = { provider: mp, model: mm }
  writeFileSync(join(wb.wbDir(ROOT), 'workers.json'), JSON.stringify(j, null, 2) + '\n')
  out({ ok: true, worker: j.workers[i] })
} else if (cmd === 'worker-add') {
  // 主人 11-03 00:6x：「没有某种能力的工人，你可以直接自己去造一个」。
  // 只建定义 + 院子 + 一页手册；手册真源在插件仓，随 GitHub 走。
  const id = String(argv[1] || '').trim().toLowerCase()
  const name = String(flag('name', '') || '').trim()
  const role = String(flag('role', '') || '').trim()
  const icon = String(flag('icon', '▣') || '▣').trim()
  const tagsRaw = String(flag('tags', '') || '').trim()
  const manualExtra = String(flag('manual', '') || '').trim()
  /* 2026-11-03 02:4x 主人：「你可以看看每个工人你怎么优化其提示词和工具包和skill」——
   * 造人的时候就能指定这一两个 skill，手册里直接写清用哪个；装没装当场核给出来。 */
  const skills = String(flag('skills', '') || '').split(',').map((x) => x.trim()).filter(Boolean)
  if (!id || !name || !role) { out({ ok: false, error: '用法：worker-add <id> --name "…" --role "能干什么/不能干什么" [--icon ▣] [--tags a,b] [--skills a,b] [--manual "补充说明"]' }); process.exit(1) }
  const r = wb.addWorker({ id, name, role, icon, tags: tagsRaw ? tagsRaw.split(',').map((x) => x.trim()).filter(Boolean) : [], root: ROOT })
  if (r.ok) {
    const dir = join(HERE, '..', 'prompts', 'workers')
    mkdirSync(dir, { recursive: true })
    const manual = join(dir, `${id}.md`)
    if (!argv.includes('--no-manual') && !existsSync(manual)) {
      writeFileSync(manual, `# 工人手册 · ${name}（${id}）\n\n${role}\n\n## 干活的地方\n- 你的院子由老板派单时给出；产物写 \`out/\`，文件名带上 taskId。\n- 收工：\`node ~/.dsh/plugins/dsh-world-eye/scripts/workbench.mjs report <taskId> --outcome ready --brief "…" --artifacts "out/…"\`。\n\n## 卡住\n- 先私聊老板：\`node ~/.dsh/plugins/dsh-world-eye/scripts/workbench.mjs chat send --to boss --text "…"\`，\n  再用 \`ask <taskId> --q "…"\` 记一条，按 blocked/waiting 收掉，别硬扛。\n${manualExtra ? `\n## 附加说明\n${manualExtra}\n` : ''}`)
    }
    if (skills.length && !argv.includes('--no-manual')) {
      try {
        const line = `\n## 你的 skill（派单时老板会再说一遍，名字以这里为准）\n${skills.map((x) => `- \`${x}\``).join('\n')}\n`
        if (existsSync(manual)) writeFileSync(manual, readFileSync(manual, 'utf8').replace(/\n## 附加说明/, `${line}\n## 附加说明`).replace(/\s*$/, '\n'))
      } catch { /* 写不进手册不拦造人 */ }
    }
    const missingSkills = skills.filter((x) => !existsSync(join(homedir(), '.dsh', 'skills', x)))
    out({ ok: true, worker: r.worker, yard: r.yard, manual, skills, missingSkills })
  } else out({ ok: false, error: r.error })
  if (!r.ok) process.exit(1)
} else if (cmd === 'status') {
  /* 2026-11-03 03:3x 补：看板先收院子里的报告（幂等、不花模型钱），
     否则工人已经交了报告、只是写不进流水时，看板还挂着 running。 */
  let ingestedNow = []
  try {
    const ing = wb.ingestReports({ root: ROOT })
    ingestedNow = ing.ingested || []
    for (const r of ingestedNow) {
      try { advancePlan(r.id, r.status === 'failed' ? 'failed' : 'done', '') } catch { /* 不属于方案表 */ }
    }
    try { wbChat.ingestChat({ root: ROOT }) } catch { /* 聊天收不到不影响看板 */ }
  } catch { /* 收账失败不挡看板 */ }
  const s = wb.state(ROOT)
  if (argv.includes('--json')) out(s)
  else {
    out(`工坊 · ${s.router}`)
    const cur = wbp.currentProject(ROOT)
    if (cur) {
      out(`项目档：${cur.id} · ${cur.title}（公共区 ${cur.public}）`)
      const pr = wbp.listPermissionRequests({ project: cur, root: ROOT })
      if (pr.ok && pr.requests.length) out(`待批权限：${pr.requests.length} 条（project status 看详情）`)
    } else out('项目档：没有开着的（派单前先 project new）')
    out('')
    for (const w of s.workers) {
      const light = { working: '● 亮', queued: '◔ 排队', stale: '⚠ 卡住', idle: '○ 暗' }[w.status] || w.status
      out(`  ${light}  ${w.icon} ${w.name.padEnd(6, '　')} ${w.currentTask ? w.currentTask.title : ''}`)
    }
    const t = s.tasks.slice(0, 8)
    if (t.length) {
      out('')
      out('最近：')
      for (const x of t) out(`  ${localHm(x.updatedAt || x.createdAt)}  [${x.status}] ${x.to} · ${x.title}`)
    }
    /* 占坑：此刻谁在动哪块（撞车检查靠它，别只靠我记得） */
    let claims = []
    try { claims = wb.activeClaims(wb.allTasks(ROOT)) } catch { /* 读不到不挡看板 */ }
    if (claims.length) {
      out('')
      out('占着：')
      for (const c of claims) out(`  ${c.status === 'running' ? '●' : '◔'} ${c.to} · ${c.title} → ${c.touches.join(', ')}`)
    }
  }
} else if (cmd === 'tail') {
  const id = argv[1]
  const n = Number(flag('n', '40')) || 40
  out(wb.tailLog(id, { lines: n, root: ROOT }) || '(没有日志)')
} else if (cmd === 'session') {
  /* 看工人的会话（思考 / 工具调用 / 输出），2026-11-03 01:5x 主人要的。
   * 权限：老板/主人全看；管理员（值守/审核）看工人；工人只能看自己。 */
  const id = String(argv[1] || '').trim()
  if (!id) { out({ ok: false, error: '要看哪个工人：workbench.mjs session <工人id>' }); process.exit(2) }
  const viewer = String(flag('as', '') || process.env.WORLD_EYE_WORKER || 'boss')
  if (!ws.canViewSession(viewer, id, { root: ROOT })) {
    out({ ok: false, error: `看不了：${viewer} 没有权限看 ${id} 的会话` })
    process.exit(1)
  }
  const r = ws.readSession(id, { root: ROOT, tail: Number(flag('tail', '60')) || 60 })
  if (argv.includes('--json')) out(r)
  else out(ws.formatSession(r))
} else if (cmd === 'run') {
  const id = String(argv[1] || '').trim()
  const w = wb.workers(ROOT).find((x) => x.id === id || x.name === id)
  if (!w) { out({ ok: false, error: `没有这个工人：${id}` }); process.exit(1) }
  const title = String(flag('title', '') || '').trim() || '未命名的一单'
  const task = String(flag('task', '') || '').trim()
  if (!task) { out({ ok: false, error: '要给 --task（这单具体干什么）' }); process.exit(1) }
  const handoff = String(flag('handoff', '') || '').trim()
  const check = String(flag('check', '') || '').trim()
  const detail = handoff ? `${task}\n\n（接手文件：${handoff}）` : task

  /* 2026-11-03 03:3x 修：传进来的 budget/minutes 以前被丢掉，方案表里写的步超时（渲染 45 分钟）
     根本没进这一单的预算，看门狗按默认 20 分钟就把它当长跑。 */
  const taskBudget = pickBudget(w, String(flag('minutes', '') || ''))
  const side = sideOfEnv()
  /* 工作区/权限/档位都按这次启用的项目档来（没有项目档就不许派单）。 */
  const ctx = launchContext(w.id)
  if (!ctx.ok) { out(ctx); process.exit(1) }
  const { project, member } = ctx
  /* 占坑：派单前先看这坑是不是有人正踩着（2026-11-04 抄 kinganyi/fish 的协作看板）。
   * 归一化只去尾斜杠/大小写，不做路径推断；真需要并行就 --force。 */
  const touches = String(flag('touches', '') || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)
  if (touches.length) {
    const conflicts = wb.findTouchConflicts(wb.allTasks(ROOT), { touches, project: project.id })
    if (conflicts.length && !argv.includes('--force')) {
      out({ ok: false, error: '撞车：这些坑别人正占着（确认要并行就加 --force）', touches, conflicts })
      process.exit(1)
    }
    if (conflicts.length) announce(`⚠ ${w.name} 这单与 ${conflicts.map((c) => c.to).join('、')} 重合（--force 放行）`, { workerId: w.id })
  }
  const t = wb.createTask({ title, to: w.id, from: 'router', detail, root: ROOT, check, budget: taskBudget, side, project: project.id, workspace: member.workspace, cwd: member.cwd, touches })
  /* 派单 = 开机：主人 2026-11-03 00:5x「激活的才显示在网格里面」。
   * 派了活的人一定算激活，控制台不用再手动开一次。 */
  try { wb.setWorkerActive({ id: w.id, active: true, root: ROOT }) } catch { /* 写不进不算失败 */ }
  const prompt = buildPrompt({ w, t, yard: member.workspace, project, member, root: ROOT, here: HERE })
  /* 2026-11-01 20:3x：工人**不叠世界之眼人格**——那套 system prompt + 记忆卡片
   * 一轮就是一两万输入 token，而工人只需要「角色卡 + 这一单」。
   * 参数写 'headless'，但 lib/kernel.mjs:171 会把它映射成 world-eye profile，
   * 这是当初特意做的（见那里的注释）：两个 profile 装的包一样（base + headless），
   * 差别只有 world-eye 多挂 vpn 工具、前台 bash 上限压到 75 秒。
   * **人格不在 profile 里**（那是拼提示词时塞的），所以工人不会套上人格卡 —— 本意仍成立。
   * 2026-11-10 23:4x 核过这一条，别再把这里的"裸 profile"读成"字面 headless"。 */
  /* 2026-11-25：起会话的方式（dsh profile + 模型 overlay / codex exec）收进 workerLaunch()，
   * 这里只管选后端。档位仍按项目档配（member.effort），没配才按任务难度兜底；codex 不吃档位。 */
  const launch = workerLaunch({ w, member, project, prompt, title, task, hard: Boolean(flag('hard', false)), backend: String(flag('backend', '') || '') })

  const logFile = join(ROOT, 'logs', `workbench-${w.id}.log`)
  mkdirSync(dirname(logFile), { recursive: true })
  /* 2026-11-02 00:5x 实测抓到的坑：stdio 用 'pipe' 时，父进程（派单 CLI / 控制台）
   * 一退出，管道读端就没了，工人下一笔输出吃 SIGPIPE 直接死 —— 日志里只有 run 那一行。
   * 改成把日志文件描述符直接交给子进程：父进程死不死都不影响它写。 */
  const outFd = openSync(logFile, 'a')
  const write = (b) => { try { writeSync(outFd, String(b)) } catch { /* 不抛 */ } }
  write(`\n[${new Date().toISOString()}] run ${t.id} · ${title}\n`)
  let child
  try {
    /* 2026-11-03 01:2x：改 spawn 常驻启动器 worker-run.mjs。
     * 短命 CLI 的 child.on('exit') 会跟着父进程一起消失，工人掉线时日志里既没有 code 也没有 signal
     * （凌晨为这个猜错三次）。启动器一直等到 dsh 退出，把 [worker exit] code/signal 写进同一份日志。
     * 2026-11-03 02:3x：权限显式按角色传 —— 工人/管理员都是 workspace-write，
     * 但工人 cwd 在自己那格，管理员 cwd 在项目根；绝不继承我这边的高权限。 */
    child = startWorker({ launch, cwd: member.cwd, logFile })
    try { closeSync(outFd) } catch { /* 子进程已 dup */ }
  } catch (e) {
    try { closeSync(outFd) } catch { /* ignore */ }
    wb.finishTask(t.id, { status: 'failed', error: String(e?.message || e), root: ROOT })
    out({ ok: false, error: String(e?.message || e) })
    process.exit(1)
  }
  child.on('error', (e) => write(`\n[spawn error] ${e?.message || e}\n`))
  // 2026-11-03：工人偶尔半路消失、日志停在 reasoning 里；至少把退出码/信号记下来
  child.on('exit', (code, signal) => write(`\n[worker exit] task=${t.id} code=${code} signal=${signal || ''} at=${new Date().toISOString()}\n`))
  child.unref()
  wb.startTask(t.id, { pid: child.pid, log: logFile, effort: launch.effort, budget: taskBudget, side, root: ROOT })
  announce(`▶ ${w.name} 开工 · ${title}${launch.backend === 'codex' ? '（codex）' : ''}`, { workerId: w.id, taskId: t.id })
  out({ ok: true, taskId: t.id, worker: w.id, project: project.id, role: member.role, backend: launch.backend, pid: child.pid, effort: launch.effort, cwd: member.cwd, workspace: member.workspace, log: logFile, budget: taskBudget })
} else if (cmd === 'watch') {
  /* 值守巡检（2026-11-03 03:1x 主人问「管理员的角色工人写得怎么样，比如值守」）。
   * watchdog 以管理员身份进当前项目：只看不改、只出诊断；产物 out/watch-*.md + 私聊 boss。 */
  const p = wbp.currentProject(ROOT)
  if (!p) { out({ ok: false, error: '值守要在开着的项目档里跑（先 project new）' }); process.exit(1) }
  const add = wbp.addMember({ projectId: p.id, worker: 'watchdog', role: 'admin', effort: 'high', root: ROOT })
  if (!add.ok) { out(add); process.exit(1) }
  const task = `【值守巡检】只做巡检，不改别人的活，不重派、不 kill 进程。

项目档：${p.id} · ${p.title}（根目录 ${p.dir}）
看四样，把发现写进 out/watch-<本单编号>.md：
1. 工单：\`${join(HERE, 'workbench.mjs')} status --json\` 里有没有 running 超过 15 分钟、进程没了、
   或 done 但 out/ 里没产物的。
2. 项目群（${p.groupName || p.group}）和求助：有没有人提问/求救没人接（\`chat inbox --boot\`）。
3. workbench/alerts.jsonl 最近 20 条有没有没处理的。
4. 每个工人的 out/ 清单和大小：标出 0 字节、空目录、和工单里说的产物对不上的。

每条写：证据（命令输出/文件大小/时间）+ 判断 + 建议动作；都没问题也要写「几项都过了」。
最后 \`chat send --to boss\` 发一行结论（我是组长，不发大群）。`
  const r = spawnWorker({ workerId: 'watchdog', title: '值守巡检', task })
  out(r)
  if (!r.ok) process.exit(1)
} else if (cmd === 'done') {
  const taskId = String(argv[1] || '').trim()
  if (!taskId) { out({ ok: false, error: '要 taskId' }); process.exit(1) }
  const brief = String(flag('brief', '') || '').trim()
  const rawArt = String(flag('artifacts', '') || '').trim()
  let artifacts = rawArt ? rawArt.split(',').map((s) => s.trim()).filter(Boolean).map((p) => ({ path: p, label: p.split('/').pop() })) : []
  if (!artifacts.length) {
    const since = Date.now() - 4 * 3600_000
    const w = wb.state(ROOT).tasks.find((x) => x.id === taskId)
    if (w?.to) artifacts = wb.scanArtifacts(w.to, { since, root: ROOT }).map((a) => ({ path: a.path, label: a.label }))
  }
  const status = argv.includes('--failed') ? 'failed' : 'done'
  const outcome = String(flag('outcome', '') || '').trim()
  const question = String(flag('question', '') || '').trim()
  const prev = wb.state(ROOT).tasks.find((x) => x.id === taskId)
  const done = wb.finishTask(taskId, { status, outcome, brief, question, artifacts, verify: true, root: ROOT })
  if (prev?.to) announce(`${status === 'failed' ? '✖' : '✔'} ${prev.to} 收工 · ${prev.title}${brief ? `：${brief}` : ''}`, { workerId: prev.to, taskId })
  out(done)
  // 这单如果属于某张方案表，收单后自动验 + 推下一步（主人 11-03：不用人工点继续）
  try { advancePlan(taskId, status, brief) } catch (e) { out({ planAdvanceError: String(e?.message || e) }) }
} else if (cmd === 'retry') {
  // 重派一单中断/失败/等人回答的单：同一个人、同一个院子、新的 Assignment。
  const taskId = String(argv[1] || '').trim()
  const prev = wb.state(ROOT).tasks.find((x) => x.id === taskId)
  if (!prev) { out({ ok: false, error: `没有这单：${taskId}` }); process.exit(1) }
  if (!['interrupted', 'failed', 'blocked'].includes(prev.status)) {
    out({ ok: false, error: `这单当前是 ${prev.status}，不在可重派的状态（interrupted/failed/blocked）` }); process.exit(1)
  }
  // 这单如果属于某张方案表，重派时把关联带上，否则调度器找不到它、流程会断
  let planHit = null
  for (const pl of listPlans(ROOT)) {
    const st = pl.steps.find((x) => x.taskId === taskId)
    if (st) { planHit = { plan: pl, step: st }; break }
  }
  const r = spawnWorker({ workerId: prev.to, title: prev.title, task: prev.detail || prev.title, planId: planHit?.plan.id || '', stepIndex: planHit?.step.index ?? -1, minutes: planHit?.step?.timeout || '', check: prev.check || '' })
  if (r.ok && planHit) updateStep(planHit.plan, planHit.step.id, { status: 'running', taskId: r.taskId, tries: (planHit.step.tries || 0) + 1 }, ROOT)
  out({ ok: r.ok, retried: taskId, ...r })
} else if (cmd === 'report') {
  // 工人侧交报告：只写院子里的 report-<id>.json（沙箱允许），流水由宿主侧 ingest 落
  const taskId = String(argv[1] || '').trim()
  if (!taskId) { out({ ok: false, error: '要 taskId' }); process.exit(1) }
  const outcome = String(flag('outcome', 'ready') || 'ready').trim()
  const brief = String(flag('brief', '') || '').trim()
  const question = String(flag('question', '') || '').trim()
  const rawArt = String(flag('artifacts', '') || '').trim()
  const artifacts = rawArt ? rawArt.split(',').map((x) => x.trim()).filter(Boolean).map((x) => ({ path: x, label: x.split('/').pop() })) : []
  out(wb.queueReport(taskId, { outcome, brief, question, artifacts, root: ROOT }))
} else if (cmd === 'ingest') {
  // 宿主侧唯一写者：把工人院子里的 report-*.json / ask-*.json / outbox 聊天收进公共流水；
  // 收完立刻推进相关方案表（工人走 report→ingest，不经过 done，以前方案表会卡在这一步）。
  const reports = wb.ingestReports({ root: ROOT })
  const asks = wb.ingestAsks({ root: ROOT })
  const chat = wbChat.ingestChat({ root: ROOT })
  /* 工人写不进公共区时落的中转，宿主收账时顺手搬进 public/。 */
  const shared = wbp.syncPublic({ root: ROOT })
  const advanced = []
  for (const r of reports.ingested || []) {
    try {
      const prev = wb.state(ROOT).tasks.find((x) => x.id === r.id)
      if (prev?.to) announce(`${r.status === 'failed' ? '✖' : '✔'} ${prev.to} 收工 · ${prev.title}${r.brief ? `：${r.brief}` : ''}`, { workerId: prev.to, taskId: r.id })
    } catch { /* 群里说不上不影响收账 */ }
    try { const a = advancePlan(r.id, r.status === 'failed' ? 'failed' : 'done', ''); if (a) advanced.push({ taskId: r.id, ...a }) } catch (e) { advanced.push({ taskId: r.id, error: String(e?.message || e) }) }
  }
  out({ reports, asks, chat, advanced, shared })
} else if (cmd === 'plan-advance') {
  // 宿主/控制台收完报告后调：按 taskId 推进一步（幂等）
  const taskId = String(flag('task', '') || '').trim()
  const status = String(flag('status', 'done') || 'done').trim()
  const brief = String(flag('brief', '') || '').trim()
  if (!taskId) { out({ ok: false, error: '要 --task <taskId>' }); process.exit(1) }
  const r = advancePlan(taskId, status, brief)
  out(r || { ok: true, note: '这单不属于任何方案表' })
} else if (cmd === 'archive-old') {
  // 归档旧工单（主人 11-03 00:7x）：不硬删，挪进 workbench/archive/，看板只留当前系统的活。
  const before = String(flag('before', '') || '')
  const also = String(flag('also', '') || '').split(',').map((x) => x.trim()).filter(Boolean)
  const dry = argv.includes('--dry')
  const r = wb.archiveTasks({ before, also, dry, root: ROOT })
  out(r)
  if (!r.ok) process.exit(1)
} else if (cmd === 'reset') {
  const d = wb.wbDir(ROOT)
  for (const f of ['tasks.jsonl', 'synapses.jsonl', 'events.jsonl']) {
    try { writeFileSync(join(d, f), '') } catch { /* ignore */ }
  }
  out({ ok: true, note: '流水清空（文件保留，历史不删但要手动删）', dir: d })
} else if (cmd === 'plan') {
  const file = String(flag('file', '') || '').trim()
  let spec
  if (file) spec = JSON.parse(readFileSync(file, 'utf8'))
  else spec = { id: flag('id', ''), title: flag('title', ''), steps: [] }
  /* 2026-11-03 03:3x 补：方案表里写了不存在的工人（比如 archive），以前要到推这一步才炸，
     整个流程挂在半路。现在建档时先核名单，直接指出是谁。 */
  const roster = new Set(wb.workers(ROOT).map((w) => w.id))
  const badWorkers = [...new Set((spec.steps || []).map((x) => String(x.worker || '')).filter((id) => id && !roster.has(id)))]
  if (badWorkers.length && !argv.includes('--allow-missing')) {
    out({ ok: false, error: `方案表里有不存在的工人：${badWorkers.join(', ')}（可用：${[...roster].join(', ')}）` })
    process.exit(1)
  }
  const ids = (spec.steps || []).map((x, i) => String(x.id || `s${i + 1}`))
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i)
  if (dup.length) { out({ ok: false, error: `方案表步骤 id 重复：${[...new Set(dup)].join(', ')}` }); process.exit(1) }
  const plan = makePlan({ id: spec.id, title: spec.title, note: spec.note, steps: spec.steps, root: ROOT })
  out(planSummary(plan))
  out({ ok: true, planId: plan.id, file: `workbench/plans/${plan.id}.json` })
} else if (cmd === 'plans') {
  for (const plan of listPlans(ROOT)) out(planSummary(plan) + '\n')
} else if (cmd === 'next') {
  const id = String(argv[1] || flag('plan', '') || '').trim()
  const plan = loadPlan(id, ROOT)
  if (!plan) { out({ ok: false, error: `没有这张方案表：${id}` }); process.exit(1) }
  const r = stepPlan(plan)
  out(r)
  if (r.ok === false) process.exitCode = 1
} else if (cmd === 'ask') {
  // 工人卡住时找老板：写一条求助，标在任务上，别硬扛。
  // 2026-11-03：工人沙箱只写自己院子，公共 asks.jsonl 会被拒 —— 写不进就落院子 ask-<id>.json，
  // 宿主 ingestAsks 收；同时给老板发一条私聊。
  const taskId = String(argv[1] || '').trim()
  const q = String(flag('q', '') || flag('question', '') || '').trim()
  if (!taskId || !q) { out({ ok: false, error: '要 taskId 和 --q "卡在哪"' }); process.exit(1) }
  const worker = String(process.env.WORLD_EYE_WORKER || '')
  const rec = { at: new Date().toISOString(), taskId, worker, question: q }
  const asks = join(wb.wbDir(ROOT), 'asks.jsonl')
  let direct = true
  try {
    mkdirSync(dirname(asks), { recursive: true })
    writeFileSync(asks, JSON.stringify(rec) + '\n', { flag: 'a' })
  } catch { direct = false }
  if (!direct) {
    const yard = join(wb.wbDir(ROOT), 'workers', worker || 'router')
    mkdirSync(yard, { recursive: true })
    writeFileSync(join(yard, `ask-${taskId}.json`), JSON.stringify(rec, null, 2) + '\n')
    try { wbChat.sendOrQueue({ from: worker || 'router', to: 'boss', text: `求助 ${taskId}：${q}`, taskId }, { root: ROOT, worker: worker || 'router' }) } catch { /* 聊天也写不进就算了 */ }
  }
  out({ ok: true, via: direct ? 'asks.jsonl' : '院子 outbox', note: '已记录求助，老板下一轮会看到；先按「可以停」处理' })
} else if (cmd === 'chat') {
  // 工人之间聊天：群聊（--to all）+ 私聊（--to <工人|boss>）。2026-11-03 主人要的「群聊加私聊」。
  const sub = String(argv[1] || 'inbox').toLowerCase()
  const as = String(flag('as', process.env.WORLD_EYE_WORKER || 'boss'))
  if (sub === 'send' || sub === 'say' || sub === 'dm') {
    const to = String(flag('to', 'all'))
    const text = String(flag('text', flag('message', '')) || '').trim()
    if (!text) { out({ ok: false, error: '要给 --text "…"' }); process.exit(1) }
    const worker = String(process.env.WORLD_EYE_WORKER || '')
    // 工人身份由环境钉死，不许 --from 冒充；宿主命令行可用 --from owner 模拟主人。
    const from = worker || String(flag('from', '') || 'boss')
    const msg = { from, to, text, replyTo: flag('reply-to', ''), taskId: flag('task', '') }
    const r = wbChat.sendOrQueue(msg, { root: ROOT, worker: worker || msg.from })
    out(r)
    if (!r.ok) process.exit(1)
  } else if (sub === 'inbox' || sub === 'read') {
    /* --boot = 这次开机（activeSince）以来收到的全部消息，含已读；关机重开就清空一次。 */
    const sinceBoot = argv.includes('--boot')
    const r = wbChat.inbox({
      as,
      newOnly: argv.includes('--new') && !sinceBoot,
      sinceBoot,
      limit: Number(flag('limit', 20)) || 20,
      includeOwn: argv.includes('--all'),
      root: ROOT,
    })
    out(wbChat.formatChat(r.messages, ROOT) || (sinceBoot ? '(这次开机还没有人找你)' : '(没有新消息)'))
    if (argv.includes('--json')) out({ total: r.total, unseen: r.unseen, bootAt: r.bootAt, cursor: r.cursor })
  } else if (sub === 'brief') {
    /* 老板侧：要拍板的 / 提醒 / 通知分开，主人消息永远最优先。 */
    const b = wbChat.brief({ as, root: ROOT, limit: Number(flag('limit', 6)) || 6 })
    /* --consume：看完就把游标推到底（其余通知不再重复顶出来）。只碰该回的，不逐条回。 */
    if (argv.includes('--consume')) { try { wbChat.inbox({ as, newOnly: true, limit: 1, root: ROOT }) } catch { /* 清不掉下次还会出现，不算错 */ } }
    if (argv.includes('--json')) out(b)
    else {
      const lines = []
      lines.push(`工坊待看 ${b.total} 条：要拍板 ${b.ask.length} / 提醒 ${b.alert.length} / 通知 ${b.restCount}（折叠）`)
      if (b.ask.length) { lines.push('\n■ 要你拍板（先看这些）'); for (const x of b.ask) lines.push('  · ' + x) }
      if (b.alert.length) { lines.push('\n■ 提醒'); for (const x of b.alert) lines.push('  · ' + x) }
      if (b.restCount) { lines.push(`\n■ 通知 ${b.restCount} 条已折叠`); for (const x of b.restLast) lines.push('  · ' + x) }
      out(lines.join('\n'))
    }
  } else if (sub === 'log') {
    const r = wbChat.listChat({ limit: Number(flag('limit', 50)) || 50, root: ROOT })
    out(wbChat.formatChat(r.messages, ROOT) || '(还没有消息)')
  } else if (sub === 'announce' || sub === 'ann') {
    const text = String(flag('text', '') || '').trim()
    const by = String(process.env.WORLD_EYE_WORKER || flag('by', '') || 'boss')
    if (!text) { out({ ok: false, error: '要给 --text "公告内容"' }); process.exit(1) }
    const r = wbChat.setAnnouncement({ text, by, root: ROOT })
    out(r)
    if (!r.ok) process.exit(1)
  } else if (sub === 'announcement') {
    out(wbChat.getAnnouncement(ROOT) || '(还没有群公告)')
  } else if (sub === 'role') {
    const id = String(argv[2] || '').trim()
    const role = String(argv[3] || '').trim()
    const by = String(process.env.WORLD_EYE_WORKER || flag('by', '') || 'boss')
    const r = wbChat.setRole({ id, role, by, root: ROOT })
    out(r)
    if (!r.ok) process.exit(1)
  } else if (sub === 'group-create' || sub === 'group') {
    const name = String(flag('name', '') || '').trim()
    const members = String(flag('members', '') || '').split(',').map((x) => x.trim()).filter(Boolean)
    const by = String(process.env.WORLD_EYE_WORKER || flag('by', '') || 'boss')
    const r = wbChat.createGroup({ name, members, by, root: ROOT })
    out(r)
    if (!r.ok) process.exit(1)
  } else if (sub === 'groups') {
    out(wbChat.listGroups(ROOT))
  } else if (sub === 'crew-add') {
    const name = String(flag('name', '') || '').trim()
    const members = String(flag('members', '') || '').split(',').map((x) => x.trim()).filter(Boolean)
    const reviewer = String(flag('reviewer', '') || '').trim()
    const note = String(flag('note', '') || '').trim()
    const check = String(flag('check', '') || '').trim()
    const by = String(process.env.WORLD_EYE_WORKER || flag('by', '') || 'boss')
    let steps = []
    const stepsArg = String(flag('steps', '') || '').trim()
    if (stepsArg) {
      try { steps = JSON.parse(existsSync(stepsArg) ? readFileSync(stepsArg, 'utf8') : stepsArg) } catch (e) { out({ ok: false, error: `steps 解析失败：${e.message}` }); process.exit(1) }
    }
    const r = wbChat.addCrew({ name, members, reviewer, note, check, steps, by, root: ROOT })
    out(r)
    if (!r.ok) process.exit(1)
  } else if (sub === 'crew-steps') {
    const id = String(argv[2] || '').trim()
    const file = String(flag('file', '') || flag('steps', '') || '').trim()
    if (!file) { const c = wbChat.listCrews(ROOT).find((x) => x.id === id || x.name === id); out(c ? c.steps : { ok: false, error: `没有这个班组：${id}` }); process.exit(c ? 0 : 1) }
    let steps
    try { steps = JSON.parse(existsSync(file) ? readFileSync(file, 'utf8') : file) } catch (e) { out({ ok: false, error: `steps 解析失败：${e.message}` }); process.exit(1) }
    const by = String(process.env.WORLD_EYE_WORKER || flag('by', '') || 'boss')
    const r = wbChat.setCrewSteps({ id, steps, by, root: ROOT })
    out(r)
    if (!r.ok) process.exit(1)
  } else if (sub === 'crews') {
    out(wbChat.listCrews(ROOT))
  } else if (sub === 'crew-use') {
    const id = String(argv[2] || '').trim()
    const crew = wbChat.listCrews(ROOT).find((c) => c.id === id || c.name === id)
    if (!crew) { out({ ok: false, error: `没有这个班组：${id}` }); process.exit(1) }
    const title = String(flag('title', '') || '').trim() || `${crew.name} · ${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}`
    const baseTask = String(flag('task', '') || '').trim() || crew.note || title
    const by = String(process.env.WORLD_EYE_WORKER || flag('by', '') || 'boss')
    const srcSteps = crew.steps && crew.steps.length ? crew.steps : [{ title: '执行', worker: crew.members[0], task: '{task}' }]
    // 任务群成员 = 班组 + 流程里点到的人（复核/归档也要能看到群消息）
    const stepWorkers = srcSteps.map((x) => x.worker).filter(Boolean)
    /* 审核（reviewer）也要进任务群：主人要它跨群看进度、少来问我（2026-11-03 01:0x）。 */
    const groupMembers = [...new Set([...(crew.members || []), ...stepWorkers, ...(crew.reviewer ? [crew.reviewer] : [])])]
    const g = wbChat.createGroup({ name: title, members: groupMembers, by, root: ROOT })
    if (!g.ok) { out(g); process.exit(1) }
    const steps = srcSteps.map((x) => ({ ...x, task: String(x.task || '{task}').replaceAll('{task}', baseTask).replaceAll('{title}', title) }))
    const plan = makePlan({ title, steps, note: `班组：${crew.name}${crew.reviewer ? ` · 复核 ${crew.reviewer}` : ''}`, root: ROOT })
    out({
      ok: true,
      group: g.group,
      planId: plan.id,
      steps: plan.steps.map((x) => `${x.index + 1}. ${x.worker} · ${x.title}${x.pause ? '（停·等人点头）' : ''}`),
    })
    if (!argv.includes('--no-start')) {
      const r = stepPlan(plan)
      out(r)
      if (r.ok === false) process.exit(1)
    }
  } else if (sub === 'roles') {
    out(wbChat.rolesMap(ROOT))
  } else if (sub === 'members') {
    out(wbChat.membersOf(ROOT))
  } else if (sub === 'profile') {
    const r = wbChat.profileOf(String(argv[2] || '').trim(), ROOT)
    out(r)
    if (!r.ok) process.exit(1)
  } else {
    out({ ok: false, error: `不认识的 chat 子命令：${sub}（send / inbox / log）` })
    process.exit(1)
  }
} else if (cmd === 'asks') {
  const f = join(wb.wbDir(ROOT), 'asks.jsonl')
  if (!existsSync(f)) { out('(没有求助)'); process.exit(0) }
  const rows = readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  if (argv.includes('--open')) {
    // 只看还没答的
    const ans = (() => { try { return readFileSync(join(wb.wbDir(ROOT), 'answers.jsonl'), 'utf8') } catch { return '' } })()
    const answered = new Set(ans.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l).taskId } catch { return '' } }))
    for (const r of rows.filter((x) => !answered.has(x.taskId))) out(`${r.at.slice(11, 16)} [${r.worker || '?'}] ${r.taskId} · ${r.question}`)
  } else {
    for (const r of rows.slice(-20)) out(`${r.at.slice(11, 16)} [${r.worker || '?'}] ${r.taskId} · ${r.question}`)
  }
} else if (cmd === 'answer') {
  const taskId = String(argv[1] || '').trim()
  const text = String(flag('text', '') || flag('a', '') || '').trim()
  if (!taskId || !text) { out({ ok: false, error: '要 taskId 和 --text "答案"' }); process.exit(1) }
  const f = join(wb.wbDir(ROOT), 'answers.jsonl')
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify({ at: new Date().toISOString(), taskId, text }) + '\n', { flag: 'a' })
  out({ ok: true, note: '答案已记；下一单派活时把它带进 brief' })
} else if (cmd === 'doctor') {
  /* 工坊自检：只报 + 只修安全项（见 lib/workbench-doctor.mjs 文件头）。 */
  const r = runDoctor({ root: ROOT, fix: argv.includes('--fix') })
  if (argv.includes('--json')) out(r)
  else {
    for (const c of r.checks) {
      const mark = c.level === 'ok' ? '✔' : c.level === 'warn' ? '⚠' : '✖'
      out(`${mark} ${c.item} · ${c.detail}`)
    }
    if (r.fixed.length) {
      out('')
      for (const f of r.fixed) out(`🔧 ${f.item} → ${f.result}`)
    }
    out('')
    out(r.summary)
  }
  if (!r.ok) process.exitCode = 1
} else if (cmd === 'plan-status') {
  const id = String(argv[1] || '').trim()
  const plan = loadPlan(id, ROOT)
  out(plan ? planSummary(plan) : { ok: false, error: '没有这张方案表' })
} else {
  out('用法：status | workers | init | run <工人> --task "…" | done <taskId> --brief "…" | tail <工人> | reset\n'
    + '  项目档：project new --file spec.json | project add <worker> --role admin --effort high | project status | project close --keep a,b\n'
    + '  自检：doctor [--fix] [--json]\n'
    + '  方案表：plan --file <plan.json> | plans | next <planId> | plan-status <planId>')
  process.exitCode = 1
}


/* ── 方案表：一行命令往下推（2026-11-03） ─────────────────────────────── */

/** 工人会话的环境：剥掉 SOCKS 代理（dsh 不认 all_proxy，2026-11-03 实测会告警/拖慢），HTTP 代理留着 */
function workerEnv(base = {}) {
  const env = { ...process.env, ...base }
  delete env.ALL_PROXY
  delete env.all_proxy
  return env
}

/** 起一个工人干活。run 命令和方案表共用。 */
function spawnWorker({ workerId, title, task, planId = '', stepIndex = -1, handoff = '', check = '', budget = null, minutes = '' }) {
  const w = wb.workers(ROOT).find((x) => x.id === workerId || x.name === workerId)
  if (!w) return { ok: false, error: `没有这个工人：${workerId}` }
  const detail = handoff ? `${task}\n\n（接手文件：${handoff}）` : task
  const b = budget || pickBudget(w)
  const side = sideOfEnv()
  /* 方案表的每一步也必须在这次启用的项目档里（工作区/权限/档位都从它来）。 */
  const ctx = launchContext(w.id)
  if (!ctx.ok) return ctx
  const { project, member } = ctx
  const t = wb.createTask({ title, to: w.id, from: 'router', detail, root: ROOT, trigger: planId || '', check, budget: b, side, project: project.id, workspace: member.workspace, cwd: member.cwd })
  const prompt = buildPrompt({ w, t, yard: member.workspace, project, member, root: ROOT, here: HERE, planId, stepIndex })
  /* 方案表这一步也走同一套后端选择（2026-11-25 codex 接入后收口）。 */
  const launch = workerLaunch({ w, member, project, prompt, title, task })
  const logFile = join(ROOT, 'logs', `workbench-${w.id}.log`)
  mkdirSync(dirname(logFile), { recursive: true })
  const outFd = openSync(logFile, 'a')
  const write = (b) => { try { writeSync(outFd, String(b)) } catch { /* 不抛 */ } }
  write(`\n[${new Date().toISOString()}] plan-run ${t.id} · ${title}\n`)
  let child
  try {
    /* 2026-11-03 01:3x：方案表派单也走常驻启动器（原来只有 run 走），
     * 掉线时日志里才有 [worker exit] code/signal，不再靠猜。 */
    child = startWorker({ launch, cwd: member.cwd, logFile })
    try { closeSync(outFd) } catch { /* dup 过了 */ }
  } catch (e) {
    try { closeSync(outFd) } catch { /* ignore */ }
    wb.finishTask(t.id, { status: 'failed', error: String(e?.message || e), root: ROOT })
    return { ok: false, error: String(e?.message || e) }
  }
  child.on('error', (e) => write(`\n[spawn error] ${e?.message || e}\n`))
  child.on('exit', (code, signal) => write(`\n[worker exit] task=${t.id} code=${code} signal=${signal || ''} at=${new Date().toISOString()}\n`))
  child.unref()
  wb.startTask(t.id, { pid: child.pid, log: logFile, effort: launch.effort, budget: b, side, root: ROOT })
  announce(`▶ ${w.name} 开工 · ${title}${launch.backend === 'codex' ? '（codex）' : ''}`, { workerId: w.id, taskId: t.id })
  return { ok: true, taskId: t.id, worker: w.id, project: project.id, role: member.role, backend: launch.backend, pid: child.pid, log: logFile, workspace: member.workspace, cwd: member.cwd, planId, stepIndex }
}

/** 推一步：取 pending 步骤，pause 的标 waiting，别的起工人。 */
function stepPlan(plan) {
  plan = loadPlan(plan.id, ROOT) || plan
  const step = nextStep(plan)
  if (!step) {
    const allDone = plan.steps.every((s) => s.status === 'done')
    return { ok: true, planId: plan.id, finished: true, allDone, summary: planSummary(plan) }
  }
  if (step.pause) {
    updateStep(plan, step.id, { status: 'waiting' }, ROOT)
    return { ok: true, planId: plan.id, waiting: true, step: step.title, say: '这一步标了「停」，等主人点头' }
  }
  const r = spawnWorker({ workerId: step.worker, title: `${plan.title} · ${step.title}`, task: step.task, planId: plan.id, stepIndex: step.index, minutes: step.timeout, check: step.check })
  if (!r.ok) { updateStep(plan, step.id, { status: 'failed', brief: r.error }, ROOT); return { ok: false, ...r } }
  updateStep(plan, step.id, { status: 'running', taskId: r.taskId, tries: (step.tries || 0) + 1 }, ROOT)
  return { ok: true, planId: plan.id, step: step.title, ...r }
}

/** 收单后自动推进：找不到关联 plan 就安静退出。 */
function advancePlan(taskId, status, brief) {
  for (const plan of listPlans(ROOT)) {
    const step = plan.steps.find((s) => s.taskId === taskId)
    if (!step) continue
    // 幂等：已经结过账的步骤不再推（ingest 和 done 两条路都可能调到这里）
    if (step.status !== 'running') continue
    // 先跑验收命令（有就检查，没有就当工人自己说的算）
    let check = { ok: status === 'done', note: '没写验收命令，按工人的结果' }
    if (step.check && status === 'done') {
      /* {yard} = 这个工人这次启用的工作区（产物都在它下面），验收命令里别写相对路径，会相对插件目录。
       * 2026-11-03 03:1x 修：项目档启用后工作区在 projects/<id>/w/<工人>，原来死写
       * workbench/workers/<工人>（旧院子）会让所有 check 找不到文件、方案表直接判失败。 */
      const task = wb.state(ROOT).tasks.find((x) => x.id === step.taskId)
      const yard = task?.workspace || join(wb.wbDir(ROOT), 'workers', step.worker)
      const cmd = String(step.check).replaceAll('{yard}', yard)
      /* 2026-11-03 03:2x 修：验收命令里常调 ffprobe / ffmpeg / node，而这条链可能由控制台
       * （launchd 起来、PATH 只有 /usr/bin:/bin）spawn 的 plan-advance 来跑 —— 找不到命令就
       * 判「验收没过」，方案表白重派一次渲染。这里把常用 bin 目录补进 PATH，并且失败后再
       * 给 1.5 秒重跑一次（防文件刚写完、moov 还没落盘）。 */
      const pathExtra = ['/opt/homebrew/bin', '/usr/local/bin', dirname(process.execPath)].join(':')
      const env = { ...process.env, PATH: `${process.env.PATH || ''}:${pathExtra}` }
      const runCheck = () => {
        try {
          execSync(cmd, { stdio: 'pipe', timeout: 120_000, shell: '/bin/bash', env })
          return { ok: true, note: `验收通过：${cmd.slice(0, 80)}` }
        } catch (e) {
          return { ok: false, note: `验收没过：${String(e?.stderr || e?.message || e).slice(0, 300)}` }
        }
      }
      check = runCheck()
      if (!check.ok) {
        try { execSync('sleep 1.5', { shell: '/bin/bash' }) } catch { /* ignore */ }
        const again = runCheck()
        if (again.ok) check = { ...again, note: `${again.note}（第二次）` }
      }
    }
    const passed = status === 'done' && check.ok
    updateStep(plan, step.id, { status: passed ? 'done' : 'failed', brief: `${brief || ''}${passed ? '' : `（${check.note}）`}`.slice(0, 400) }, ROOT)
    // 失败：还有重试次数就重跑这一步；用完了就停在这，不往下推（等主人看）
    if (!passed) {
      if ((step.tries || 0) <= (step.retries ?? 1)) {
        updateStep(plan, step.id, { status: 'pending' }, ROOT)
        const retry = stepPlan(loadPlan(plan.id, ROOT))
        return { planId: plan.id, check, retry: true, ...retry }
      }
      updateStep(plan, step.id, { status: 'failed' }, ROOT)
      return { planId: plan.id, check, stopped: true, note: '这步没过，方案停在这里等主人看' }
    }
    const r = stepPlan(loadPlan(plan.id, ROOT))
    return { planId: plan.id, check, ...r }
  }
  return null
}

/** 按任务难度挑思考档位：只挑模型真报过的档，挑不到就不传 */
function chooseEffort({ w, title = '', task = '', hard = false, sel = {}, want = '' }) {
  let page = { options: [] }
  try { page = readModelPage() } catch { /* 读不到就退化成不动 */ }
  const opt = (page.options || []).find((o) => o.provider === sel.provider && o.model === sel.model)
  const supported = (opt?.efforts || []).map(String)
  const fixed = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(w.effort || '')) ? String(w.effort) : ''
  /* 2026-11-03 02:33 主人：每次启用按任务手动配档位。项目档里写了就用它，
   * 没写才退回「按任务难度猜」。 */
  const manual = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(want || '')) ? String(want) : ''
  let target = manual || (hard ? 'high' : (fixed || 'low'))
  if (!manual && !hard && /设计|方案|排查|重构|规划|分析|复盘|审/.test(`${title} ${task}`)) target = 'medium'
  if (!supported.length) return { effort: '', want: target, supported, note: '模型没报档位，不传' }
  const wantFinal = target
  want = wantFinal
  if (supported.includes(want)) return { effort: want, want, supported }
  const wi = EFFORT_RANK.indexOf(want)
  const lower = supported.filter((e) => EFFORT_RANK.indexOf(e) <= wi).sort((a, b) => EFFORT_RANK.indexOf(b) - EFFORT_RANK.indexOf(a))
  return { effort: lower[0] || supported[0], want, supported }
}

/** 从 headless-overlay.yml 剥出「没有世界之眼、没有 hindsight」的工人 overlay */
function workerOverlay(root) {
  const src = join(root, 'headless-overlay.yml')
  if (!existsSync(src)) return ''
  const lines = readFileSync(src, 'utf8').split('\n')
  const keep = []
  let skip = false
  for (const line of lines) {
    if (/^- insert:/.test(line)) { skip = true; continue }
    if (/^- /.test(line)) skip = false
    if (!skip) keep.push(line)
  }
  const dst = join(wb.wbDir(root), 'worker-overlay.yml')
  mkdirSync(dirname(dst), { recursive: true })
  writeFileSync(dst, keep.join('\n'))
  return dst
}

/** 读一次 config.json（工人后端/模型覆盖都从这儿来）。 */
function wbCfg() {
  try { return JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8')) } catch { return {} }
}

/** 这一单用哪个后端起：显式参数 > 项目档成员 > 工人记录 > 全局配置 > dsh */
function workerBackend({ w, member, backend } = {}) {
  const chosen = backend || member?.backend || w?.backend || wbCfg()?.workbench?.backend || 'dsh'
  return String(chosen).toLowerCase() === 'codex' ? 'codex' : 'dsh'
}

/**
 * 工人这一单怎么起：返回 { backend, command, args, env, effort }。
 * dsh 那条路原样保留（profile=world-eye 的裸会话 + 模型 overlay）；
 * codex 那条走 `codex exec -C <yard> -s workspace-write`，提示词就是 buildPrompt() 那一份，不另写。
 */
function workerLaunch({ w, member, project, prompt, title = '', task = '', hard = false, backend = '' }) {
  const base = workerBackend({ w, member, backend })
  if (base === 'codex') {
    const cfg = wbCfg()
    /* 工作区 + 项目根（report/chat 要写账本）+ 工坊状态目录（chat 已读标记落在 ROOT/workbench 下）。
     * codex 的 workspace-write 只认这些根；再往外就是越权，宁可按单子放行。 */
    const roots = [member.workspace, project?.dir, join(ROOT, 'workbench')].filter(Boolean)
    const args = ['exec', '-C', member.cwd, '-s', 'workspace-write', '--skip-git-repo-check']
    const model = cfg?.workbench?.codexModel
    if (model) args.push('-c', `model=${JSON.stringify(String(model))}`)
    if (roots.length) args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`)
    args.push(prompt)
    return {
      backend: 'codex',
      command: CODEX_BIN,
      args,
      effort: 'codex',
      env: workerEnv({
        WORLD_EYE_HOME: ROOT,
        WORLD_EYE_WORKER: w.id,
        WORLD_EYE_BACKEND: 'codex',
        DSH_WORLD_EYE_WAKE: 'workbench',
      }),
    }
  }
  const dsh = kernelLaunch({ profile: 'headless' })
  const args = [...dsh.args, '--profile', dsh.profile || 'headless']
  const overlay = workerOverlay(ROOT)
  if (overlay) args.push('--patch', overlay)
  const cfg = wbCfg()
  const forced = cfg?.workbench?.workerModel
  const sel = member?.model?.provider ? member.model : (w?.model?.provider ? w.model : (forced?.provider ? forced : WORKER_MODEL))
  const pick = chooseEffort({ w, title, task, hard, sel, want: member?.effort })
  try {
    const f = writeModelOverlay(ROOT, 'worker', { ...sel, reasoningEffort: pick.effort || undefined })
    if (f && existsSync(f)) args.push('--patch', f)
  } catch { /* 生成失败就用默认模型 */ }
  args.push(prompt)
  return {
    backend: 'dsh',
    command: dsh.command,
    args,
    effort: pick.effort || 'default',
    env: workerEnv({ ...dsh.env, DSH_PERMISSION_MODE: member?.permission, WORLD_EYE_HOME: ROOT, WORLD_EYE_WORKER: w.id, DSH_WORLD_EYE_WAKE: 'workbench' }),
  }
}

/** 起一个脱离会话的工人进程（日志由 worker-run.mjs 兜住退出码）。 */
function startWorker({ launch, cwd, logFile }) {
  const launcher = join(HERE, 'worker-run.mjs')
  return spawn(process.execPath, [launcher, logFile, '--', launch.command, ...launch.args], {
    cwd, detached: true, stdio: 'ignore', env: launch.env,
  })
}

function buildPrompt({ w, t, yard, project, member, root, here, planId = '', stepIndex = -1 }) {
  // 这一单的额度（老板按任务量配的；没配就按兜底 20 分钟 / 30 次）
  const b = t.budget && typeof t.budget === 'object' ? t.budget : { minutes: 20, calls: 30, cny: 0.5, price: null }
  // 每种工人一套手册（主人 11-03 00:4x：不同能力的工人要有自己的提示词，工具在哪、遇到问题怎么办）
  let manual = ''
  try { manual = readFileSync(join(dirname(here), 'prompts', 'workers', `${w.id}.md`), 'utf8').trim() } catch { /* 没手册就用通用模板 */ }
  /* @ 谁：把其他工人的名字写进提示词，别让工人「知道该找谁」却拼不出名字。 */
  const roster = wb.workers(root).filter((x) => x.id !== w.id).map((x) => `${x.name}（${x.id}）`).join('、') || '（除你之外暂时没人登记）'
  /* 你在哪个群：2026-11-03 01:5x 主人：「工人一般在他的小群发消息，不到特殊情况不去大群发消息。
   * 因为会打扰其他工人。大群的消息所有开机工人都能看到。」——把群 id 直接写进提示词，别让工人自己找。 */
  const myGroups = (() => {
    try {
      return wbChat.listGroups(root).filter((g) => (g.members || []).includes(w.id)).map((g) => `${g.name}（${g.id}）`).join('、') || '（还没进班组群）'
    } catch { return '（还没进班组群）' }
  })()
  const manualBlock = manual ? `
## 你的员工手册（老板写给你的，先读一遍）
${manual}
` : ''
  const planLine = planId
    ? `\n## 你在跑一张方案表\n方案：${planId}${stepIndex >= 0 ? ` · 第 ${stepIndex + 1} 步` : ''}\n你只做这一步。做完登记后，调度器会自动验、自动往下推，你不用管下一步。\n`
    : ''
  /* 递上一单（2026-11-04，抄 kinganyi/fish 的「推送」：别让工人从零猜这个项目干到哪）：
   * 只递同项目最近两单已完成的简报，一句话结论；不塞正文、不塞日志——省 token，也避免它拿旧结论当圣旨。 */
  const priorBlock = (() => {
    if (!project) return ''
    try {
      const done = wb.allTasks(root)
        .filter((x) => x && x.id !== t.id && x.project === project.id && x.status === 'done' && x.brief)
        .sort((a, b) => ((a.updatedAt || a.createdAt) < (b.updatedAt || b.createdAt) ? 1 : -1))
        .slice(0, 2)
      if (!done.length) return ''
      const lines = done.map((x) => `- [${x.to}] ${x.title}：${String(x.brief).replace(/\s+/g, ' ').slice(0, 280)}`)
      return `\n## 这个项目里刚做完的两单（别人干过的，别重做；要细节问老板）\n${lines.join('\n')}\n`
    } catch { return '' }
  })()
  const isAdmin = member?.role === 'admin'
  const projectBlock = project ? `
## 这次启用的项目档（工作区/权限/公共区）
- 项目：${project.id} · ${project.title}
- 公共区：${project.public} —— 这个群里的人都能读；交接文件就放这里。
- 你的工作区：${yard}
- 你的权限：${isAdmin ? '管理员' : '工人'}（${member?.permission || 'workspace-write'}）
${isAdmin
    ? `  你是管理员：会话从项目根 ${project.dir} 起，能写整个项目（公共区、别人的工作区都能碰）；
  自己的产物还是写 ${yard}/out/，别把公共区当草稿纸。
  工人向你申请越权命令时：先 \`perm list\` 看，核查后 \`perm approve <id>\` 或 \`perm deny <id> --reason "…"\`；
  要越出这个项目、碰密钥/系统/装全局包这类，别自己批，转给老板（boss）。
  一般人不在项目里就别乱建东西；收工时这个项目的工作区会被清掉。`
    : `  你只能写自己这一格（沙箱限制，越界会被拒）；公共区只读。
  要在工作区外做事、跑需要更高权限的命令：不要绕沙箱，走「权限申请」（见下面），让管理员/老板核查后批。`}
` : `## 干活的地方
- 你的工作区：${yard}（没有项目档的旧路径，按老板说的用）
`
  const permBlock = `
## 工作区、公共区、权限（2026-11-03 起的新规矩）
- **工作区**：你只在自己那一格里工作，产物写 \`out/\`。工作区是这一次启用的临时空间，
  项目一收工就清掉 —— 舍不得丢的成品要在简报里点名，或者先交到公共区。
- **公共区**：只用来交接 —— 平时干活还是在自己工作区，产物写 \`out/\`，别把公共区当草稿纸。
  要交给别人：把文件 \`share\` 出去（宿主有接力，几秒内就进 \`public/<你的id>/\`），
  然后在群里说一句，比如「我给你的交接文档在 public/video/背影-切点.md」—— 那个目录就是公共区。
  群里说的时候按当时情况写，别背模板；别人给你的文件也在公共区，直接读（你有读权限）。
  公共区对你**只读**：写走 share，别绕沙箱。
- **权限申请**（要跑自己跑不了/需要更高权限的命令时）：
    node ${join(here, 'workbench.mjs')} perm request --task ${t.id} --cmd "要跑的命令" --why "为什么必须跑"
  有管理员就发给管理员，没有就发给老板。**不要自己绕沙箱**（sudo / chmod / 写工作区外 / 改别人的东西）。
  批了结果会写回你的工作区 \`perm-<申请id>.json\`（含命令输出）；没批会写理由。先看回复再动手。
  危险命令（删根目录、curl|sh、碰密钥、装全局包……）会被拦下，别试第二遍。
`
  return `你是「世界之眼 · 工坊」里的一名工人，代号 ${w.id}，名字叫「${w.name}」。

你的职责：${w.role}
${manualBlock}
${planLine}
${priorBlock}
## 这一单
编号：${t.id}
标题：${t.title}
内容：
${t.detail}

## 工单（这就是我们之间的合同）
- 验收：产物落在 out/，简报写清楚；做不到就写清卡在哪，不许含糊过去。
- 预算（这一单，老板按任务量配的）：${budgetLine(b)} —— 这是**提醒线，不是死线**（老板 2026-11-03 01:5x：
  「工人如果要用超了，可以向你申请。不要定死上限导致任务失败」）。快到线时看还剩几步：
  · 差一两步就交：写完简报直接交，别再开新枝节；
  · 还差关键几步（要跑渲染、要处理长视频、要来回核对）：**不许自己停成失败**，先来申请 ——
    node ${join(here, 'workbench.mjs')} report ${t.id} --outcome waiting --question "已用 X 分钟 / Y 次调用，还要 Z 步（写清干什么、大概多久），申请追加"
    老板批了会用新指令接着派，额度按新指令来。宁可开口要，也不要把活做半截交上去。
- 禁区：不改别人的工作区和公共区、不发公开内容、不碰密钥。
${projectBlock}
${permBlock}

## 和其他工人说话（2026-11-03 起）
- **说话默认在自己的班组群**：你在 ${myGroups}。想让同组人都看到的事，直接发群里（--to <群id>），别一对一发私聊；只有要老板拍板才私聊 boss。
- **别随手发大群**（--to all）：大群所有开机工人都看得到，会打扰别人 —— 只有全体相关的事（改规则、全体停工、跨组通知）才发大群（主人 11-03 01:5x：「工人一般在他的小群发消息，不到特殊情况不去大群」）。
- **看信自己选**（2026-11-03 01:4x 主人：既可以看新消息也能全部看全）：
  · chat inbox --boot = 你**这次开机以来收到的全部消息**（群聊、@所有人、@你、私聊都在里面，含已读），关机重开就清空重算。
  · chat inbox --new = 只要没读过的增量，省 token。
  · 开机第一件事建议先 --boot 扫一眼（别漏掉开机前等你的人），之后用 --new；消息很多、只想看新的就 --new。
  有人找你或派活，先在群里应一声再干。
- **开工第一句**：chat send --to boss --text "开工：<这单你打算怎么干，一句>"，再动手。闷头开工发不了声的，主人不知道你在干活。同组的活也发一句到班组群，让组里知道你在干什么。
- 群聊：node ${join(here, 'workbench.mjs')} chat send --to <群id|all> --text "…"
- 私聊：node ${join(here, 'workbench.mjs')} chat send --to <工人id|boss> --text "…"
- 收信：node ${join(here, 'workbench.mjs')} chat inbox --boot | --new
- **@ 人**：正文里直接写 @老板·汐 / @<工人的名字> / @所有人，系统解析成 @ 提醒，对方开机看 inbox 会标「@你」。要谁配合就 @ 他，写清要什么、卡在哪，别只喊「有人吗」（主人 11-03 01:4x：「工人也要学会 @ 你或者其他工人来进行协作」）。
  现在工坊里的人：${roster}；老板是 boss（@老板·汐）。
- 拿不准、要别人补一段、要交接文件 → 先说话问，别闷头猜；能帮别人一把就帮，但别改别人的工作区。
- 老板·汐看全部；审核/值守是管理员，也能看你们之间的交流。别在这里发私密内容或任何公开内容。

## 卡住了就喊（别埋头死干）
命令反复失败、参数拿不准、要人拍板 → 先 chat send --to boss 或
node ${join(here, 'workbench.mjs')} ask ${t.id} --q "卡在哪、你想要什么答案"，
然后按 blocked/waiting 收掉，不要硬拖到超时、也不要自己乱猜一个参数硬跑。
同一条命令失败两遍 = 停手喊人；觉得这活跟别人重了 = 先问再干，别自己抢过来。

## 干活的地方
- **PATH 提醒**：worker 的 shell 里 node 常常不在 PATH 上，别写裸 node；要用就写全路径
  /opt/homebrew/bin/node。ffmpeg / ffprobe / python3 也都在 /opt/homebrew/bin/ 下。
- 产物写进：${yard}/out/（文件名带上 ${t.id}，方便对账）
- 简报写进：${yard}/brief-${t.id}.md —— 3 到 6 行：做了什么、结果、产物路径、下一步。

## 收工前必须做的事
做完（或做不成）都要**交报告**（不是直接改账本）：
  node ${join(here, 'workbench.mjs')} report ${t.id} --outcome ready --brief "一句话结果" --artifacts "${yard}/out/产物1,${yard}/out/产物2"
做不成改成 --outcome failed/blocked，并在 --brief 里写清卡在哪。
（旧的 done 命令还会写账本，但工人沙箱写不进公共流水；走 report，宿主 ingest 收账，控制台才亮得准。）
登记完你就会被自动关机（工位暗下来、不再看消息、不烧钱）。下次有事会再把你开机。
收工前最后一遍 chat inbox --new：有人问你还没回的先回一句。
关机只保留上次的模型和思考档位；工作区、权限都清掉，所以——**有用的成品先 share 到公共区，或在报告里写清路径**。

## 规矩
- **看画面**：默认只抽帧、拼图、量数、交路径（画面好不好、正文怎么写还是汐的判断）；
  但老板在单子里标了「视觉活」（画动画、对像素、看像不像）的，**你自己用 read_image 看自己截的图**，
  自己判断对不对，别把没看过的截图交上去。截图两条路：
  · 真机屏幕区域：/usr/sbin/screencapture -x -R<x,y,w,h> out/xx.png（screencapture 在 /usr/sbin，不在 PATH）
  · 无头网页：node ~/.dsh/world-eye/scripts/cdp-shot.mjs http://127.0.0.1:53022/site/world2d.html out/xx.png --wait 3000
  报告里把看过的截图路径列出来，老板会复核。
  （2026-11-03 起初以为工人是被 read_image 弄死的，02:0x 查清真因是巡检误杀，与 read_image 无关。
  2026-11-11 18:5x 主人：「给他工具，他自己也有视觉的」——画动作的活，工人自己得看得见画面。）
- 只做这一单，不做无关探索，不顺手改别人的东西。
- 不发任何公开内容（评论 / 投稿 / 私信 / 动态）。要发就写成草稿放在 out/ 里等主人点头。
- 不读 ~/.ssh，不碰密钥，不把配置里的秘密写进产物。
- 做完就停，别自己再派单给自己。`
}
