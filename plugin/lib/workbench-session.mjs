/**
 * lib/workbench-session.mjs —— 看工人会话（2026-11-03 01:5x 主人：
 * 「你要能看到每个工人具体工作的情况，比如工具调用思考信息等等就像我看会话一样」
 * 「同理对于那种监控每个工人状态的值守也是，他能看到他权限下面工人所有会话」）
 *
 * 数据源：dsh 自己的会话文件
 *   ~/.dsh/sessions/--<cwd 转义>--/session-<uuid>/session.v4.jsonl.zstd
 * 2026-11-03 起工人的 cwd 在「项目档」里现配（workbench/projects/<pj>/w/<id>，
 * 管理员是项目根），所以从工单里读 cwd/workspace 再去推目录名；旧单回落到长久院子。
 *
 * 不复制、不改写：只读、解压（zstd -dc）、折成时间线给控制台/CLI。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WB_HOME, wbDir, workers } from './workbench.mjs'
import { roleOf } from './workbench-chat.mjs'

const SESSIONS = () => join(homedir(), '.dsh', 'sessions')
/* 控制台是 launchd 起的，PATH 里没有 /opt/homebrew/bin —— 用全路径，别指望 which。 */
const ZSTD = ['/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', '/usr/bin/zstd'].find((p) => existsSync(p)) || 'zstd'

/** dsh 的会话目录名：/a/b/c → --a-b-c-- */
export function sessionDirFor(cwd) {
  const tail = String(cwd || '').replace(/^\/+/, '').replace(/\//g, '-')
  return join(SESSIONS(), `--${tail}--`)
}

/** 工人最新一份会话文件；没有就 null */
function candidateCwds(workerId, root) {
  const out = []
  try {
    const rows = readFileSync(join(wbDir(root), 'tasks.jsonl'), 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter((t) => t && t.to === workerId)
    for (const t of rows) { if (t.cwd) out.push(t.cwd); else if (t.workspace) out.push(t.workspace) }
  } catch { /* 没有流水就只看旧院子 */ }
  out.push(join(wbDir(root), 'workers', workerId))
  return [...new Set(out.filter(Boolean))]
}

export function latestSessionFile(workerId, { root = WB_HOME() } = {}) {
  const rows = []
  for (const cwd of candidateCwds(workerId, root)) {
    const dir = sessionDirFor(cwd)
    let names = []
    try { names = readdirSync(dir).filter((n) => n.startsWith('session-')) } catch { continue }
    for (const n of names) {
      const p = join(dir, n, 'session.v4.jsonl.zstd')
      if (!existsSync(p)) continue
      try { rows.push({ p, n, mtime: statSync(p).mtimeMs }) } catch { /* 读不到跳过 */ }
    }
  }
  rows.sort((a, b) => b.mtime - a.mtime)
  return rows[0] || null
}

/** 解压 + 解析成时间线（不花模型钱，纯本地） */
export function readSession(workerId, { root = WB_HOME(), tail = 60 } = {}) {
  const f = latestSessionFile(workerId, { root })
  if (!f) return { ok: false, error: `没有会话文件：${workerId}` }
  let raw = ''
  try {
    raw = execFileSync(ZSTD, ['-dc', f.p], { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' })
  } catch (e) {
    return { ok: false, error: `解压失败：${e?.message || e}` }
  }
  const rows = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { rows.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  const meta = rows.find((r) => r.type === 'session') || {}
  const timeline = []
  for (const r of rows) {
    const d = r.data || {}
    if (r.type === 'assistant/message') {
      for (const c of d.message?.content || []) {
        if (c.type === 'reasoning' && String(c.text || '').trim()) timeline.push({ kind: 'think', at: r.time, text: String(c.text).trim() })
        else if (c.type === 'text' && String(c.text || '').trim()) timeline.push({ kind: 'say', at: r.time, text: String(c.text).trim() })
      }
    } else if (r.type === 'tool/call') {
      timeline.push({ kind: 'call', at: r.time, name: d.name || '?', args: String(d.arguments || '') })
    } else if (r.type === 'tool/result') {
      const txt = (d.message?.content || []).map((x) => x.text || '').join('\n').trim()
      timeline.push({ kind: 'result', at: r.time, isError: Boolean(d.message?.isError), text: txt })
    } else if (r.type === 'user/message' && d.message) {
      const txt = (d.message.content || []).map((x) => x.text || '').join('\n').trim()
      if (txt) timeline.push({ kind: 'user', at: r.time, text: txt })
    }
  }
  const kept = timeline.slice(-Math.max(1, Number(tail) || 60))
  return {
    ok: true,
    worker: workerId,
    sessionId: meta.id || f.n,
    createdAt: meta.createdAt || 0,
    updatedAt: f.mtime,
    total: timeline.length,
    timeline: kept,
    file: f.p,
  }
}

/** 谁能看谁的会话：老板/主人全量；管理员看工人（下层）；工人只能看自己。 */
export function canViewSession(viewer, target, { root = WB_HOME() } = {}) {
  const v = String(viewer || '')
  const t = String(target || '')
  if (!v || !t) return false
  if (v === t) return true
  const role = roleOf(v, root)
  if (role === 'root') return true
  if (role === 'admin') return workers(root).some((w) => w.id === t)
  return false
}

/** 把时间线折成给人看的文字（CLI 用）；控制台拿 JSON 自己画。 */
export function formatSession(r, { width = 220 } = {}) {
  if (!r?.ok) return `看不了：${r?.error || '未知错误'}`
  const hhmmss = (ms) => {
    const d = new Date(Number(ms) || 0)
    return `0${d.getHours()}`.slice(-2) + ':' + `0${d.getMinutes()}`.slice(-2) + ':' + `0${d.getSeconds()}`.slice(-2)
  }
  const cut = (s) => {
    const one = String(s || '').replace(/\s+/g, ' ').trim()
    return one.length > width ? one.slice(0, width) + ' …' : one
  }
  const lines = r.timeline.map((e) => {
    if (e.kind === 'think') return `${hhmmss(e.at)} 想  ${cut(e.text)}`
    if (e.kind === 'say') return `${hhmmss(e.at)} 说  ${cut(e.text)}`
    if (e.kind === 'user') return `${hhmmss(e.at)} 收  ${cut(e.text)}`
    if (e.kind === 'call') {
      let a = e.args
      try { const j = JSON.parse(e.args); a = j.command || j.description || e.args } catch { /* 原文 */ }
      return `${hhmmss(e.at)} 调  ${e.name}：${cut(a)}`
    }
    return `${hhmmss(e.at)} ${e.isError ? '✖' : '←'}  ${cut(e.text) || '(空)'}`
  })
  return `# ${r.worker} · ${r.sessionId}（共 ${r.total} 条，显示最后 ${r.timeline.length} 条）\n` + lines.join('\n')
}
