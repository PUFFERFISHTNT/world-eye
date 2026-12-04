/**
 * lib/outbox.mjs —— 我发出去的每条消息留一张底：messageId → 时间 / 正文 / 哪个会话
 * ============================================================================
 * 主人 2026-10-23 01:07 的发现：「飞书好像能回复某一条消息，这就能实现直接某个 session 回复？」
 * 实测（01:06 他引用回复了一条）：
 *   {"id":"om_…d9906f","parent":"om_…854c90","root":"om_…854c90","sender_type":"user"}
 * 引用回复的 parent_id 就是被回复的那条消息 —— 这是**唯一**能精确知道「他在回哪一条」的硬凭据。
 *
 * 所以：每次发出去都记一行（谁发的、什么时候、正文、哪个 session），
 * 门房收到带 parent_id 的消息时回查一次 —— 就知道「他这句是在回我几点钟说的那句话」。
 *
 * 注意：它解决的是**归属**（对着哪条说），不解决**复活**（那个进程已经死了，CLI 没有 --resume）。
 * 归属对了，交给门房/下轮醒来时就能接着那条说，不用猜。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DOOR = join(homedir(), '.dsh', 'world-eye-door')
const CAP = 400

export const outboxPath = () => join(DOOR, 'outbox.json')

function load() {
  try {
    const j = JSON.parse(readFileSync(outboxPath(), 'utf8'))
    return j && typeof j.byId === 'object' ? j : { byId: {} }
  } catch { return { byId: {} } }
}

function save(db) {
  try {
    mkdirSync(DOOR, { recursive: true })
    const ids = Object.keys(db.byId)
    if (ids.length > CAP) {
      ids.sort((a, b) => Number(db.byId[a]?.at || 0) - Number(db.byId[b]?.at || 0))
      for (const id of ids.slice(0, ids.length - CAP)) delete db.byId[id]
    }
    writeFileSync(outboxPath(), JSON.stringify(db), 'utf8')
  } catch { /* 记不上不影响发送 */ }
}

/** 发出去就记一笔（feishu-bot 的发送函数直接调；不依赖是谁在发） */
export function registerSent({ messageId, text = '', at = Date.now(), chatId = '', session = '', source = 'app' } = {}) {
  if (!messageId) return null
  const db = load()
  db.byId[messageId] = { at, text: String(text || '').slice(0, 500), chatId, session, source }
  save(db)
  return db.byId[messageId]
}

export function lookupSent(messageId) {
  if (!messageId) return null
  return load().byId[messageId] || null
}

/** 补录：拿飞书历史里「我发过的」那条回填（脚本用，不依赖当时的进程还活着） */
export function backfill(items = []) {
  const db = load()
  let added = 0
  for (const it of items) {
    const id = it?.message_id || it?.id
    if (!id || db.byId[id]) continue
    let text = ''
    try { text = JSON.parse(it.body?.content || '{}').text || '' } catch { text = '' }
    db.byId[id] = { at: Number(it.create_time) || 0, text: String(text).slice(0, 500), chatId: it.chat_id || '', session: '', source: 'backfill' }
    added += 1
  }
  save(db)
  return added
}

/**
 * 这条消息大概是哪个会话发的：按会话目录 mtime 找最近的 session-*（不解压，快）。
 * 精确到「那次醒来/那班门房」，用来在回话里写清「你在回我 00:41 那次」。
 */
export function sessionIdNear(root, at = Date.now(), { slackMs = 20 * 60_000, dshHome = '' } = {}) {
  const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const dir = '--' + String(root || '').replace(/^\//, '').replace(/\//g, '-') + '--'
  const base = join(home, 'sessions', dir)
  let names = []
  try { names = readdirSync(base).filter((n) => n.startsWith('session-')) } catch { return '' }
  let best = null
  for (const n of names) {
    const p = join(base, n)
    let mt = 0
    try { mt = statSync(p).mtimeMs } catch { continue }
    const d = Math.abs(mt - Number(at || 0))
    if (d > slackMs) continue
    if (!best || d < best.d) best = { id: n.replace(/^session-/, ''), d }
  }
  return best?.id || ''
}

/** 给人看的一行：他引用的那条说什么 */
/**
 * 这条消息出自哪个工作区的哪个会话：醒来会话在工作区 A，门房会话在工作区 B，
 * 两个都扫一遍，取时间最接近的那个（不解压，纯 mtime 比较）。
 */
export function sessionCandidates(root, at = Date.now(), { slackMs = 20 * 60_000, dshHome = '' } = {}) {
  const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const dir = '--' + String(root || '').replace(/^\//, '').replace(/\//g, '-') + '--'
  const base = join(home, 'sessions', dir)
  let names = []
  try { names = readdirSync(base).filter((n) => n.startsWith('session-')) } catch { return [] }
  const out = []
  for (const n of names) {
    let mt = 0
    try { mt = statSync(join(base, n)).mtimeMs } catch { continue }
    const d = Math.abs(mt - Number(at || 0))
    if (d > slackMs) continue
    out.push({ root, session: n.replace(/^session-/, ''), d, mtime: mt })
  }
  return out
}

/**
 * 跨工作区取「时间最接近」的那个会话 —— 醒来会话在 ~/.dsh/world-eye，
 * 门房会话在 ~/.dsh/world-eye-door，两个都扫，别再按顺序取第一个
 * （2026-10-23 01:10 踩过：门房 01:00 发的那条被认成 00:46 那次醒来）。
 */
export function bestSessionFor(at = Date.now(), roots = []) {
  const list = roots.length ? roots : [join(homedir(), '.dsh', 'world-eye'), join(homedir(), '.dsh', 'world-eye-door')]
  let best = null
  for (const root of list) {
    for (const c of sessionCandidates(root, at)) {
      if (!best || c.d < best.d) best = c
    }
  }
  return best ? { session: best.session, root: best.root, d: best.d } : null
}

export function describeQuoted(messageId, root = '') {
  const s = lookupSent(messageId)
  if (!s) return null
  const at = new Date(Number(s.at) || Date.now())
  const hh = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  const found = s.session ? { session: s.session, root } : bestSessionFor(Number(s.at) || Date.now(), root ? [root] : [])
  const sess = found?.session || ''
  const where = found?.root && /world-eye-door/.test(found.root) ? '在岸那班' : '那次出海'
  return {
    messageId,
    at: at.toISOString(),
    hhmm: hh,
    text: s.text || '',
    session: sess,
    source: sess ? where : '',
    line: `他在回你 ${hh} 那条：「${String(s.text || '').slice(0, 160)}」${sess ? `（${where} · 会话 ${String(sess).slice(0, 8)}）` : ''}`,
  }
}

export const _exists = () => existsSync(outboxPath())
