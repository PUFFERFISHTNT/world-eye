/**
 * lib/workbench-doctor.mjs —— 工坊自检（2026-11-03 04:0x 门房班补）
 * ============================================================================
 * 交接单里「doctor 没写」这条：把这一班人工核过的项固化成一条命令。
 * 查九样（对应 03:0x 那一班真踩过的坑）：
 *   1. workbench 目录 / 工人名单 / 工人手册
 *   2. 项目档：目录结构、每个工作区、public 软链
 *   3. 公共区自动接力（.relay.pid 活着没）
 *   4. 公共区 outbox 有没有没搬进去的交接文件
 *   5. 项目群：存在、管理员有兜底、成员和项目档一致
 *   6. 工单：running 但进程没了（孤儿单）、卡太久
 *   7. 方案表：running 的步骤找不到工单 / 工单结了方案表没推
 *   8. 未收报告（院子里的 report-*.json）和没处理的权限申请
 *   9. 磁盘：项目目录 / 流水 / 日志大小
 *
 * 只报 + 只修「安全项」：重起接力、补工作区和软链、同步公共区、收报告、
 * 把进程已死的 running 单结账成 interrupted。**不杀活进程、不推进方案表、不改权限**——
 * 这三样要么看门狗来干，要么我自己看会话尾巴再判。
 * ============================================================================
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import * as wb from './workbench.mjs'
import * as wbp from './workbench-project.mjs'
import * as wbChat from './workbench-chat.mjs'
import { listPlans } from './workbench-plan.mjs'

const nowIso = () => new Date().toISOString()
const isSymlink = (p) => { try { return lstatSync(p).isSymbolicLink() } catch { return false } }
const readJson = (f, d = null) => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return d } }

/** 目录总大小（递归；读不进的跳过，不炸）。 */
function dirSize(dir) {
  let total = 0
  let files = 0
  const walk = (d) => {
    let names = []
    try { names = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of names) {
      const p = join(d, e.name)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) { walk(p); continue }
      try { total += statSync(p).size; files += 1 } catch { /* ignore */ }
    }
  }
  walk(dir)
  return { bytes: total, files }
}

const fmtBytes = (b) => (b > 1 << 30 ? `${(b / (1 << 30)).toFixed(2)}G` : b > 1 << 20 ? `${(b / (1 << 20)).toFixed(1)}M` : `${(b / 1024).toFixed(0)}K`)

export function runDoctor({ root, fix = false } = {}) {
  const checks = []
  const fixed = []
  const add = (level, item, detail, fixHint = '') => { checks.push({ level, item, detail, fix: fixHint }); return checks[checks.length - 1] }
  const tryFix = (label, fn, okLevelItem) => {
    if (!fix) return false
    try {
      const r = fn()
      if (r !== false) { fixed.push({ item: okLevelItem || label, result: typeof r === 'string' ? r : 'ok' }); return true }
    } catch (e) { fixed.push({ item: label, result: `失败：${e?.message || e}` }) }
    return false
  }

  /* ── 1. 全局：目录 / 名单 / 手册 ─────────────────────────────────────── */
  const wbRoot = wb.wbDir(root)
  if (!existsSync(wbRoot)) {
    if (!tryFix('建 workbench 目录', () => { wb.ensureInit(root); return 'ok' })) add('fail', 'workbench 目录', `不存在：${wbRoot}`, 'workbench.mjs init')
  } else {
    add('ok', 'workbench 目录', wbRoot)
  }
  const roster = wb.workers(root)
  const manualDir = join(root, '..', 'plugins', 'dsh-world-eye', 'prompts', 'workers')
  const missingManual = roster.map((w) => w.id).filter((id) => !existsSync(join(manualDir, `${id}.md`)))
  if (missingManual.length) add('warn', '工人手册', `没手册：${missingManual.join('、')}（提示词会缺这块上下文）`, 'worker-add 或手写手册')
  else add('ok', '工人手册', `${roster.length} 个工人都有手册`)

  const proj = wbp.currentProject(root)
  let st = { tasks: [] }
  try { st = wb.state(root) } catch { /* 流水坏了下面按空处理 */ }
  const tasks = st.tasks || []
  const openTasks = tasks.filter((t) => t.status === 'running' || t.status === 'queued')

  /* ── 2–5. 项目档 ────────────────────────────────────────────────────── */
  if (!proj) {
    add('warn', '项目档', '没有开着的项目档（干完活收工了吗？没收工就 project new）')
  } else {
    const dirOk = existsSync(join(proj.dir, 'project.json'))
    if (dirOk) add('ok', '项目档', `${proj.id} · ${proj.title} · ${(proj.members || []).length} 人`)
    else add('fail', '项目档', `project.json 不在：${join(proj.dir, 'project.json')}（目录被删了？收工请走 project close）`)

    /* 工作区 + public 软链 */
    const wsBad = []
    for (const m of proj.members || []) {
      const ws = m.workspace
      if (!existsSync(join(ws, 'out'))) {
        wsBad.push(`${m.worker}:缺 out/`)
        tryFix(`补 ${m.worker} 工作区`, () => { mkdirSync(join(ws, 'out'), { recursive: true }); return 'ok' }, `补 ${m.worker} 的 out/`)
      }
      const link = join(ws, 'public')
      const want = join('..', '..', 'public')
      let linkOk = false
      try { linkOk = isSymlink(link) } catch { /* 不存在 */ }
      if (!linkOk) {
        wsBad.push(`${m.worker}:public 软链缺`)
        tryFix(`补 ${m.worker} 的 public 软链`, () => { try { unlinkSync(link) } catch { } symlinkSync(want, link, 'dir'); return 'ok' }, `补 ${m.worker} 的 public 软链`)
      }
    }
    if (wsBad.length) add('warn', '工作区', wsBad.join('；'), fix ? '已补' : '--fix 可补')
    else add('ok', '工作区', `${(proj.members || []).length} 格都在，public 软链都在`)

    /* 公共区接力 */
    const pidFile = join(proj.dir, '.relay.pid')
    let relayPid = 0
    try { relayPid = Number(String(readFileSync(pidFile, 'utf8')).trim()) } catch { /* 没起过 */ }
    let relayAlive = false
    try { relayAlive = relayPid > 0 && wb.pidAlive(relayPid) } catch { relayAlive = false }
    if (relayAlive) add('ok', '公共区接力', `pid ${relayPid} 活着`)
    else {
      add('fail', '公共区接力', relayPid ? `pid ${relayPid} 已经没了，工人 share 的文件搬不进公共区` : '没起接力（share 会一直躺在 outbox）', 'workbench.mjs project sync / 重开档')
      tryFix('重起公共区接力', () => { const r = wbp.startPublicRelay(proj, root); return r.ok ? `pid ${r.pid}` : false }, '重起公共区接力')
    }

    /* outbox 里没搬进去的交接文件 */
    let outbox = 0
    for (const m of proj.members || []) {
      try { outbox += readdirSync(join(m.workspace, 'public-outbox')).filter((n) => !n.startsWith('.')).length } catch { /* 没有 */ }
    }
    if (outbox) {
      add('warn', '公共区待搬', `${outbox} 个文件还在 outbox`, 'project sync')
      tryFix('同步公共区', () => { const r = wbp.syncPublic({ project: proj, root }); return `搬了 ${(r.moved || []).length} 个` }, '同步公共区')
    } else add('ok', '公共区待搬', 'outbox 是空的')

    /* 群：存在 / 管理员兜底 / 成员一致 */
    if (!proj.group) add('warn', '项目群', '项目档没挂群（只有一个成员时正常）')
    else {
      const g = wbChat.listGroups(root).find((x) => x.id === proj.group)
      if (!g) add('fail', '项目群', `project.json 里的群 ${proj.group} 找不到（被删了？）`, '重建群或改 project.json')
      else {
        const adminOk = g.admin === 'boss' || g.members.includes(g.admin)
        const memWant = (proj.members || []).map((m) => m.worker)
        const lack = memWant.filter((w) => !g.members.includes(w))
        const extra = g.members.filter((w) => !memWant.includes(w))
        const issues = []
        if (!adminOk) issues.push(`管理员 ${g.admin} 不在群里`)
        if (lack.length) issues.push(`缺成员 ${lack.join('、')}`)
        if (issues.length) {
          add('warn', '项目群', `${g.name}：${issues.join('；')}${extra.length ? `；多出 ${extra.join('、')}` : ''}`, 'updateGroup')
          tryFix('修项目群成员/管理员', () => {
            const r = wbChat.updateGroup({ id: g.id, members: [...new Set([...g.members, ...memWant])], admin: g.admin, by: 'boss', root })
            return r.ok ? '已补齐' : false
          }, '修项目群成员/管理员')
        } else add('ok', '项目群', `${g.name} · 管理员 ${g.admin} · ${g.members.length} 人`)
      }
    }
  }

  /* ── 6. 工单：孤儿 running / 卡太久 ─────────────────────────────────── */
  const ownOrphans = []
  for (const t of tasks.filter((x) => x.status === 'running')) {
    const alive = t.pid ? (() => { try { return wb.pidAlive(t.pid) } catch { return false } })() : false
    if (!alive) ownOrphans.push(t)
  }
  if (ownOrphans.length) {
    add('fail', '孤儿 running 单', ownOrphans.map((t) => `${t.id}（${t.to}·${t.title}）`).join('；'), 'workbench.mjs status 会自动收；或 --fix')
    for (const t of ownOrphans) {
      tryFix(`结账 ${t.id}`, () => { const r = wb.finishTask(t.id, { status: 'interrupted', brief: 'doctor：进程已不在', root }); return r.ok ? 'interrupted' : false }, `结账 ${t.id} 为 interrupted`)
    }
  } else add('ok', '孤儿 running 单', openTasks.length ? `${openTasks.length} 单在跑/排队，进程都在` : '没有在跑的单')

  const now = Date.now()
  const slow = tasks.filter((t) => t.status === 'running').map((t) => {
    const started = Date.parse(t.updatedAt || t.at || '') || 0
    const mins = started ? (now - started) / 60000 : 0
    return { t, mins }
  }).filter((x) => x.mins > 30)
  if (slow.length) add('warn', '跑太久的单', slow.map((x) => `${x.t.id} ${x.mins.toFixed(0)} 分钟（${x.t.title}）`).join('；'), '看会话尾巴再决定，别盲杀')

  /* ── 7. 方案表 ──────────────────────────────────────────────────────── */
  const plans = listPlans(root)
  const planIssues = []
  for (const pl of plans) {
    for (const s of pl.steps || []) {
      if (s.status !== 'running') continue
      const t = tasks.find((x) => x.id === s.taskId)
      if (!t) planIssues.push(`${pl.id}/${s.id}：找不到工单 ${s.taskId}`)
      else if (t.status !== 'running') planIssues.push(`${pl.id}/${s.id}：工单已 ${t.status}，方案表还挂 running（plan-advance --task ${t.id} --status ${t.status}）`)
    }
    const pend = (pl.steps || []).filter((s) => s.status === 'pending').length
    const run = (pl.steps || []).filter((s) => s.status === 'running').length
    const wait = (pl.steps || []).filter((s) => s.status === 'waiting').length
    if (pl.status === 'running' && !run && !wait && pend) planIssues.push(`${pl.id}：还有 ${pend} 步没跑但调度器停了（next ${pl.id}）`)
  }
  if (planIssues.length) add('warn', '方案表', planIssues.join('；'), 'plan-advance / next')
  else add('ok', '方案表', plans.length ? `${plans.length} 张，没有挂住的` : '还没有方案表')

  /* ── 8. 未收报告 / 待批权限 ─────────────────────────────────────────── */
  let pendingReports = 0
  const dirs = new Set()
  for (const t of tasks) if (t.workspace) dirs.add(t.workspace)
  if (proj) for (const m of proj.members || []) dirs.add(m.workspace)
  for (const d of dirs) {
    try { pendingReports += readdirSync(d).filter((n) => /^report-.*\.json$/.test(n)).length } catch { /* 没院子的 */ }
  }
  if (pendingReports) {
    add('warn', '未收报告', `${pendingReports} 份 report-*.json 还在院子里`, 'workbench.mjs ingest')
    tryFix('收报告', () => { const r = wb.ingestReports({ root }); return `收了 ${(r.ingested || []).length} 份` }, '收报告')
  } else add('ok', '未收报告', '院子里没有待收报告')

  const perms = proj ? wbp.listPermissionRequests({ project: proj, root }) : { ok: false, requests: [] }
  const permList = perms.ok ? perms.requests || [] : []
  if (permList.length) add('warn', '待批权限', permList.map((x) => `${x.id} ${x.worker}：${x.cmd.slice(0, 40)}`).join('；'), 'perm approve/deny')
  else add('ok', '待批权限', '没有')

  /* ── 9. 磁盘 ────────────────────────────────────────────────────────── */
  const parts = []
  if (proj) { const s = dirSize(proj.dir); parts.push(`项目 ${fmtBytes(s.bytes)}/${s.files} 文件`) }
  const shelf = dirSize(wbRoot)
  parts.push(`workbench 共 ${fmtBytes(shelf.bytes)}`)
  const logDir = join(root, 'logs')
  const logSize = existsSync(logDir) ? dirSize(logDir) : { bytes: 0, files: 0 }
  parts.push(`日志 ${fmtBytes(logSize.bytes)}`)
  const bigProject = proj ? dirSize(proj.dir).bytes : 0
  if (bigProject > 2 * 1024 ** 3) add('warn', '磁盘', `${parts.join(' · ')}——项目档超过 2G，收工时记得挑文件再清`, 'project close --keep 只留产物')
  else add('ok', '磁盘', parts.join(' · '))

  const fails = checks.filter((c) => c.level === 'fail').length
  const warns = checks.filter((c) => c.level === 'warn').length
  return {
    ok: fails === 0,
    at: nowIso(),
    project: proj ? { id: proj.id, title: proj.title } : null,
    counts: { ok: checks.filter((c) => c.level === 'ok').length, warn: warns, fail: fails },
    checks,
    fixed,
    summary: `${fails ? `✖ ${fails} 项要处理` : '✔ 没有硬伤'}${warns ? ` · ⚠ ${warns} 项提醒` : ''}${fixed.length ? ` · 🔧 修了 ${fixed.length} 项` : ''}`,
  }
}
