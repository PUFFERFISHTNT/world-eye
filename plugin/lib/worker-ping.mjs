/**
 * lib/worker-ping.mjs —— 工人发来的话，要在几十秒内到我手上
 * ============================================================================
 * 2026-11-11 17:0x 主人：「比如他工人给你发消息你要能接收到及时回复」
 *
 * 病根（上一班 17:00 写在交接单里的）：
 *   · 主人的话是实时的 —— 值守看到就 steer 插进当前这一班；
 *   · 工人的话是排队的 —— 落在 workbench/chat.jsonl 里，得等**下一张卡**跑
 *     `chat brief` 才看见。工人问一句「这份要不要改」，我可能半小时后才答。
 *
 * 这个模块只做三件事，全部本地、0 token：
 *   ① 扫 chat.jsonl 的新尾巴 + 工单的状态变化（done / failed），用一个自己的游标；
 *   ② 分两级：**急**（直接找我、卡点、交活、失败）和**知会**（普通群聊、开工）；
 *   ③ 拼一句话 —— 值守拿去 nudge 跑着的班（插进它下一步），或者空闲时起一班去收。
 *
 * 游标是 `workbench/boss-ping.json`，和 `chat brief` 的已读游标（chat-seen-boss.json）
 * **分开**：这里只是「我知会过没有」，不吞掉 brief 里待看的消息。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { state as wbState, wbDir, WB_HOME } from './workbench.mjs'
import { ingestChat } from './workbench-chat.mjs'

export const bossPingFile = (root = WB_HOME()) => join(wbDir(root), 'boss-ping.json')
const chatFile = (root = WB_HOME()) => join(wbDir(root), 'chat.jsonl')

function readJson(p, d = null) { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
function writeJson(p, o) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(o, null, 2) + '\n') }
function readJsonl(p) {
  let raw = ''
  try { raw = readFileSync(p, 'utf8') } catch { return [] }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  return out
}

const hhmm = (iso) => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
}
const clip = (s, n = 44) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 游标。第一次没有文件时 `fresh=true` —— 只记基线，不把历史全当新消息。 */
export function readCursor(root = WB_HOME()) {
  const f = bossPingFile(root)
  const c = readJson(f, null)
  return {
    fresh: !c,
    chatCount: Number(c?.chatCount) || 0,
    taskStates: (c && typeof c.taskStates === 'object' && c.taskStates) || {},
    lastSpawnAt: Number(c?.lastSpawnAt) || 0,
    spawns: Array.isArray(c?.spawns) ? c.spawns.slice(-24) : [],
    lastPingAt: Number(c?.lastPingAt) || 0,
    lastPing: String(c?.lastPing || ''),
  }
}

export function writeCursor(root, cursor) {
  writeJson(bossPingFile(root), cursor)
}

/** 这条消息值不值得叫我。返回 ask（要我动手）/ note（知会一声）/ rest（不用管）。
 *
 * 2026-11-11 17:1x 实测两轮：
 *   ① 工人几乎每条都发 `to: boss`（开工、查证、交活全走私聊），所以「直接找我 = 急」
 *      会变成每条都叫我（80 条里 34 条）；
 *   ② 光扫正文关键词也不行 —— 「按 arcade 的 frame/超时收尾风格」里的「超时」把开工通知
 *      判成了急事。工人写的话有固定的**抬头**（开工：/进展：/卡点：/交活：/查证：），
 *      抬头比正文里的字准得多。
 * 所以：先认抬头，认不出再看正文，最后才按「是不是直接找我」兜底。 */
const HEAD_ASK = /^(卡点|卡住|blocked|失败|报错|求助|要你|等你|拍板|问一下|问你)/
const HEAD_NOTE = /^(开工|开跑|开始|进展|进度|查证|初查|收到|交接|同步|已读|知会|报备|自查|回执|补充)/
const HEAD_DONE = /^(交活|交单|交稿|交付|交报告|交产物|完成|done|报告)/
const BODY_ASK = /卡点|卡住了|blocked|试了三|起不来|没起来|被拒|对不上账|干不下去|需要你决定|等你拍板|你定一下/

export function classify(m, boss = 'boss') {
  const to = String(m?.to || 'all')
  const text = String(m?.text || '')
  const from = String(m?.from || '')
  if (from === boss || from === 'owner') return 'rest' // 我自己/主人说的不算
  const mentionsMe = Array.isArray(m?.mentions) && (m.mentions.includes(boss) || m.mentions.includes('all'))
  const direct = to === boss || mentionsMe || to === 'owner'
  /* 他明说「不用等我」的，别当急事（例：「卡点已自行解决，不用等管理员修」） */
  if (/不用等|不用管|已自行解决|已解决|不用回复|仅供参考/.test(text)) return direct ? 'note' : 'rest'
  const head = text.trim().slice(0, 10)
  if (HEAD_DONE.test(head)) return 'ask'
  if (HEAD_ASK.test(head)) return 'ask'
  if (HEAD_NOTE.test(head)) return 'note'
  /* 问我一句：句号收尾的也算（工人常写「请确认…」「是否…」而不是问号） */
  if (/[？?]/.test(text) || /可以吗|行不行|要不要|同不同意|等你拍板|你定|找你确认|确认一下|请确认|请告知|请指定|请补|请给|请问|是否要|能不能|回一句|需要你|等你回/.test(text)) return 'ask'
  if (BODY_ASK.test(text)) return 'ask'
  /* 值守的告警属于「提醒」档：知道了，但不用为它单独叫我 */
  if (from === 'watchdog') return 'note'
  return direct ? 'note' : 'rest'
}

/**
 * 扫一遍。返回这次「新」的、要不要叫我的东西。
 * @param {{root?:string, persist?:boolean, now?:number}} opts
 */
export function scanWorkerPings({ root = WB_HOME(), persist = true, now = Date.now(), ingest = true } = {}) {
  /* ⚠️ 2026-11-11 17:1x 踩到的坑：工人沙箱写不进公共流水，他们的聊天都落在自己工作区
     `outbox/chat-*.json` 里，要宿主 `ingestChat` 才搬进 chat.jsonl —— 以前只有 `workbench status`
     和 Console 会搬。所以光扫 chat.jsonl 永远扫不到「刚发的」那条，实时是假的。
     这里每拍先收一次账（幂等、只读本地文件、不花 token）。 */
  if (ingest) { try { ingestChat({ root }) } catch { /* 收不到不影响看别的 */ } }
  const cur = readCursor(root)
  const all = readJsonl(chatFile(root))
  const from = Math.min(cur.chatCount, all.length)
  const slice = all.slice(from).filter((m) => m && m.from !== 'boss')

  let asks = []
  let notes = []
  if (!cur.fresh) {
    for (const m of slice) {
      const k = classify(m)
      if (k === 'ask') asks.push(m)
      else if (k === 'note') notes.push(m)
    }
  }

  /* 工单状态：新完成 / 新失败的。第一次只记基线，不把历史全报一遍。 */
  let tasksDone = []
  let tasksFailed = []
  const taskStates = { ...cur.taskStates }
  try {
    const st = wbState(root)
    for (const t of st.tasks || []) {
      const prev = taskStates[t.id]
      const status = String(t.status || '')
      if (prev === status) continue
      taskStates[t.id] = status
      if (cur.fresh) continue
      if (status === 'done') tasksDone.push(t)
      else if (status === 'failed' || status === 'interrupted') tasksFailed.push(t)
    }
  } catch { /* 工坊读不到不影响聊天 */ }

  const next = {
    chatCount: all.length,
    taskStates,
    lastSpawnAt: cur.lastSpawnAt,
    spawns: cur.spawns,
    lastPingAt: asks.length || notes.length || tasksDone.length || tasksFailed.length ? now : cur.lastPingAt,
    lastPing: '',
  }
  /* ⚠️ 只有**真递出去了**才落游标（2026-11-11 17:2x 想清楚的坑）：
     先落游标再判断「要不要起班」，一旦这一刻起不了班（间隔没到 / 额度见底 / 主人还有话排着），
     这批消息就再也不会被报第二次 —— 等于吞了。所以 scan 只读，commit 由调用方在送达到之后调。 */
  const result = {
    ok: true,
    fresh: cur.fresh,
    scanned: slice.length,
    asks, notes, tasksDone, tasksFailed,
    cursor: { ...next, lastPing: cur.lastPing },
    total: all.length,
  }
  if (persist) commitScan(root, result)
  return result
}

/** 这次的消息真的送到我手上了（递进队列 / 起了班），才把游标推到这里。 */
export function commitScan(root, r) {
  const cur = readCursor(root)
  writeCursor(root, {
    ...cur,
    chatCount: Number(r?.total) || cur.chatCount,
    taskStates: { ...cur.taskStates, ...(r?.cursor?.taskStates || {}) },
    lastPingAt: Number(r?.cursor?.lastPingAt || Date.now()),
  })
}

/** 拼一句人话：谁说了什么、要我去干什么。短，别把整段搬过来。 */
export function composePing(r, { max = 4 } = {}) {
  const bits = []
  for (const m of r.asks.slice(-max)) {
    const where = m.to === 'boss' ? '私' : (String(m.to || '').startsWith('grp_') ? '群' : '')
    bits.push(`${m.from}${where}「${clip(m.text, 40)}」`)
  }
  for (const t of r.tasksFailed.slice(-2)) bits.push(`${t.to} 的活失败了：${clip(t.title, 24)}`)
  for (const t of r.tasksDone.slice(-2)) bits.push(`${t.to} 交活：${clip(t.title, 24)}`)
  for (const m of r.notes.slice(-2)) bits.push(`·${m.from}「${clip(m.text, 30)}」`)
  const n = r.asks.length + r.tasksDone.length + r.tasksFailed.length
  const head = n > max + 2 ? `工坊有 ${n} 条在等你` : '工坊来消息'
  return `【值守·工坊】${head}：${bits.join('；')}。 收：node ~/.dsh/plugins/dsh-world-eye/scripts/workbench.mjs chat brief --consume`
}

/** 这波值不值得**起一班**（空闲时）。急事才行；知会的事等下一班。
 *
 * 💰 起班是真的花钱，所以只给**真在等我的人**开门：
 *   · 卡点 / 问句（asks）、失败的活（tasksFailed）、**交活（tasksDone）**都起班；
 *   · 2026-11-11 18:0x 主人改口：「如果工人做完了，你要及时起来汇报或者整合工作」
 *     「工人的消息就算你不在在岸会话，也要及时回复」——交活不再算知会，得有人接；
 *   · 间隔 30 分钟、一小时最多 2 班（交活也吃这个额度，免得一晚上为几单小事反复醒）。
 * 我人在的时候（有班在跑）走 nudge，那条不花钱，所以照样每条都能实时看到。 */
export function worthWaking(r, { gapMs = 30 * 60_000, maxPerHour = 2, now = Date.now() } = {}) {
  const handedIn = r.tasksDone.length > 0
  const urgent = r.asks.length > 0 || r.tasksFailed.length > 0
  if (!urgent && !handedIn) return { ok: false, why: '只有知会的消息，等下一班' }
  const last = Number(r.cursor?.lastSpawnAt || 0)
  if (last && now - last < gapMs) return { ok: false, why: `上一班起于 ${Math.round((now - last) / 60000)} 分钟前，还没到 ${Math.round(gapMs / 60000)} 分钟间隔` }
  const hourAgo = now - 3600_000
  const recent = (r.cursor?.spawns || []).filter((t) => Number(t) > hourAgo)
  if (recent.length >= maxPerHour) return { ok: false, why: `一小时内已经起过 ${recent.length} 班` }
  return { ok: true, why: `${r.asks.length} 条找我 / ${r.tasksFailed.length} 单失败 / ${r.tasksDone.length} 单交活` }
}

export function markSpawn(root, now = Date.now()) {
  const cur = readCursor(root)
  const spawns = [...(cur.spawns || []), now].filter((t) => Number(t) > now - 6 * 3600_000).slice(-24)
  writeCursor(root, { ...cur, lastSpawnAt: now, spawns })
}

/** 有没有工坊的活还在跑（判断「该不该现在收」用）。 */
export function runningTasks(root = WB_HOME()) {
  try { return (wbState(root).tasks || []).filter((t) => t.status === 'running') } catch { return [] }
}

export const _internals = { existsSync, hhmm }
