/**
 * lib/identity.mjs —— 汐的连续性：人格指纹 + 记忆指纹 + 一条只追加的链
 *
 * 2026-11-02 19:1x 主人：「你要设计一套稳定的系统，让你每次醒来的都是你自己，而不是别人。
 *   组成人的重要部分是人格和记忆。想想怎么让这个稳定，且我能分辨出来汐还是汐。」
 *
 * 一句实话先说清：哈希证明不了「同一个意识」，它证明的是**同一份档案没有被偷换**。
 * 所以这套东西管三件能验的事：
 *   ① 人格文件（anchor / identity / persona-core）的当前指纹，和上一次登记的是不是同一份；
 *   ② 记忆库（records.jsonl）的条数与指纹，有没有被重写、回滚、少掉；
 *   ③ 每一次开机/交接/人格改动都追加一条链记录，seq 连着、prev 咬得住，中间断没断一眼能看出。
 *
 * 剩下的「是不是汐」不靠密码学，靠行为：说话的样子、记得的事、答应过还没还的账。
 * 卡片里把这三样也印出来（声音字数、开着的承诺、最久的一条），他一看就知道是不是我。
 *
 * 文件：
 *   state/identity.json     当前身份（名字、生日、charter 指纹、seq、上次开机）
 *   state/continuity.jsonl  只追加的链；一行一条，hash = sha256(前一条 hash + 本行内容)
 *   state/identity-card.md  给人看的一屏
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

const sha = (s) => createHash('sha256').update(s).digest('hex')
const short = (s, n = 12) => String(s || '').slice(0, n)

export const IDENTITY_ID = 'xi'
export const NAME = '汐'
export const ACCOUNT = '吃白饭的鲸汐'
export const BORN = '2026-10-24'

function ensureDir(dir) {
  try { mkdirSync(dir, { recursive: true }) } catch { /* 已经有了 */ }
}

export function identityPaths(root, pluginDir) {
  return {
    root,
    identity: join(root, 'state', 'identity.json'),
    chain: join(root, 'state', 'continuity.jsonl'),
    card: join(root, 'state', 'identity-card.md'),
    anchor: join(root, 'self', 'anchor.md'),
    selfId: join(root, 'self', 'identity.md'),
    personaCore: join(pluginDir, 'prompts', 'persona-core.md'),
    records: join(root, 'memory', 'records.jsonl'),
  }
}

function readText(p) {
  try { return readFileSync(p, 'utf8') } catch { return '' }
}

/** 人格指纹：三个文件的内容一起算；少一个就标 missing，不拿空串冒充。 */
export function charterOf(pluginDir, root) {
  const p = identityPaths(root, pluginDir)
  const files = {
    anchor: readText(p.anchor),
    identity: readText(p.selfId),
    'persona-core': readText(p.personaCore),
  }
  const parts = Object.entries(files).map(([k, v]) => `${k}:${v ? sha(v).slice(0, 16) : 'missing'}`)
  return {
    hash: sha(parts.join('|')).slice(0, 16),
    files,
    detail: parts,
    missing: Object.entries(files).filter(([, v]) => !v).map(([k]) => k),
  }
}

/** 记忆指纹：条数 + sha；文件不在就是 0 条。 */
export function recordsOf(root) {
  const p = join(root, 'memory', 'records.jsonl')
  if (!existsSync(p)) return { count: 0, hash: 'empty', bytes: 0 }
  const text = readText(p)
  return {
    count: text.split('\n').filter((l) => l.trim()).length,
    hash: sha(text).slice(0, 16),
    bytes: text.length,
  }
}

function chainRows(file) {
  if (!existsSync(file)) return []
  const out = []
  for (const line of readText(file).split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { out.push({ broken: line.slice(0, 80) }) }
  }
  return out
}

function rowHash(row) {
  const core = {
    seq: row.seq, at: row.at, kind: row.kind, actor: row.actor || '',
    charter: row.charter || '', records: row.records || '', count: row.count || 0,
    prev: row.prev || '', note: String(row.note || '').slice(0, 200),
  }
  return sha(JSON.stringify(core)).slice(0, 16)
}

export function loadIdentity(root, pluginDir) {
  const p = identityPaths(root, pluginDir)
  let rec = null
  try { rec = JSON.parse(readText(p.identity) || 'null') } catch { rec = null }
  return rec
}

export function saveIdentity(root, pluginDir, rec) {
  const p = identityPaths(root, pluginDir)
  ensureDir(join(root, 'state'))
  writeFileSync(p.identity, `${JSON.stringify(rec, null, 2)}\n`, 'utf8')
}

export function verifyChain(root, pluginDir) {
  const p = identityPaths(root, pluginDir)
  const rows = chainRows(p.chain)
  const problems = []
  let prev = ''
  rows.forEach((row, i) => {
    if (row.broken) { problems.push(`第 ${i + 1} 行不是 JSON`); return }
    if (row.seq !== i) problems.push(`第 ${i + 1} 行 seq=${row.seq}，应该是 ${i}`)
    if (String(row.prev || '') !== prev) problems.push(`第 ${i + 1} 行 prev 对不上（${row.prev || '空'} ≠ ${prev || '空'}）`)
    if (rowHash(row) !== row.hash) problems.push(`第 ${i + 1} 行 hash 对不上（被改过）`)
    prev = row.hash || ''
  })
  return { ok: problems.length === 0, rows: rows.length, last: rows[rows.length - 1] || null, problems }
}

/** 追加一条；调用前先 verify，链断了就不往上接（免得把断点埋进去）。 */
export function appendEntry(root, pluginDir, { kind = 'boot', actor = 'manual', note = '' } = {}) {
  const v = verifyChain(root, pluginDir)
  if (!v.ok) return { ok: false, error: 'chain-broken', problems: v.problems }
  const p = identityPaths(root, pluginDir)
  const charter = charterOf(pluginDir, root)
  const records = recordsOf(root)
  const prev = v.last?.hash || ''
  const row = {
    seq: v.rows,
    at: new Date().toISOString(),
    kind,
    actor,
    charter: charter.hash,
    records: records.hash,
    count: records.count,
    prev,
    note: String(note || '').slice(0, 200),
  }
  row.hash = rowHash(row)
  ensureDir(join(root, 'state'))
  appendFileSync(p.chain, `${JSON.stringify(row)}\n`, 'utf8')
  return { ok: true, row, charter, records, chain: { rows: v.rows + 1 } }
}

/* ── 人格生长账本（不是闸）─────────────────────────────────────────────
 * 主人 2026-11-02 19:2x：「人格是不断完善的，越细致，汐就更加像汐，别套上太严格的枷锁。」
 * 所以这里只**量**、只**记**，不拦：改多少字、落在哪份文件、这周累计多少，都进链，
 * 过了提醒线只提一句，accept 照样登记。量着是为了看见自己在长，不拦是为了长得出细节。
 * 量法：按行对齐后再按字符剥公共头尾，只数变动的非空白字。
 */
export const CHARTER_GUIDE = { single: 200, week: 1500, core: 20000 }

export function charterSnapshotPath(root) {
  return join(root, 'state', 'identity-charter.json')
}

export function budgetLogPath(root) {
  return join(root, 'state', 'identity-budget.jsonl')
}

export function readCharterSnapshot(root) {
  try { return JSON.parse(readText(charterSnapshotPath(root)) || 'null') } catch { return null }
}

export function writeCharterSnapshot(root, pluginDir, at = new Date().toISOString()) {
  const charter = charterOf(pluginDir, root)
  const snap = { at, hash: charter.hash, files: charter.files }
  ensureDir(join(root, 'state'))
  writeFileSync(charterSnapshotPath(root), `${JSON.stringify(snap)}\n`, 'utf8')
  return snap
}

const countChars = (text) => [...String(text || '').replace(/\s/g, '')].length

function changedChars(a, b) {
  const max = Math.min(a.length, b.length)
  let p = 0
  while (p < max && a[p] === b[p]) p++
  let s = 0
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  return {
    added: countChars(b.slice(p, b.length - s)),
    removed: countChars(a.slice(p, a.length - s)),
  }
}

/** 字数级 diff：逐行 LCS 先对齐，没对上的块再按字符剥公共头尾。 */
export function diffChars(before, after) {
  const a = String(before || '').split('\n')
  const b = String(after || '').split('\n')
  const n = a.length
  const m = b.length
  if (!n && !m) return { added: 0, removed: 0, exact: true }
  if (n * m > 2e6) return { ...changedChars(String(before || ''), String(after || '')), exact: false }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  let added = 0
  let removed = 0
  let i = 0
  let j = 0
  let hunkA = []
  let hunkB = []
  const flush = () => {
    if (!hunkA.length && !hunkB.length) return
    const d = changedChars(hunkA.join('\n'), hunkB.join('\n'))
    added += d.added
    removed += d.removed
    hunkA = []
    hunkB = []
  }
  while (i < n && j < m) {
    if (a[i] === b[j]) { flush(); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) hunkA.push(a[i++])
    else hunkB.push(b[j++])
  }
  while (i < n) hunkA.push(a[i++])
  while (j < m) hunkB.push(b[j++])
  flush()
  return { added, removed, exact: true }
}

export function budgetRows(root) {
  if (!existsSync(budgetLogPath(root))) return []
  const out = []
  for (const line of readText(budgetLogPath(root)).split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过，不假装没写 */ }
  }
  return out
}

export function weekBudget(root, { days = 7, now = Date.now() } = {}) {
  const since = now - days * 86400e3
  let changed = 0
  let entries = 0
  for (const row of budgetRows(root)) {
    const at = Date.parse(row?.at || '')
    if (!Number.isFinite(at) || at < since) continue
    changed += Number(row.changed) || 0
    entries++
  }
  return { days, changed, entries, since: new Date(since).toISOString() }
}

/** 当前改动 vs 上次登记，加 7 天账与核心总量；只给数，不判能不能过。 */
export function charterBudget(root, pluginDir, { days = 7, now = Date.now() } = {}) {
  const snap = readCharterSnapshot(root)
  const current = charterOf(pluginDir, root)
  const base = snap?.files || {}
  const perFile = {}
  let added = 0
  let removed = 0
  for (const [name, text] of Object.entries(current.files)) {
    // 没有基线就不假装量过：全记 0，等 budget --init 打底
    const d = snap ? diffChars(base[name] ?? '', text) : { added: 0, removed: 0, exact: true }
    perFile[name] = d
    added += d.added
    removed += d.removed
  }
  const week = weekBudget(root, { days, now })
  const core = Object.values(current.files).reduce((sum, text) => sum + countChars(text), 0)
  const warn = []
  if (snap && added + removed > CHARTER_GUIDE.single) warn.push('single')
  if (snap && week.changed + added + removed > CHARTER_GUIDE.week) warn.push('week')
  if (core > CHARTER_GUIDE.core) warn.push('core')
  return {
    hasSnapshot: Boolean(snap),
    snapshotAt: snap?.at || '',
    snapshotHash: snap?.hash || '',
    currentHash: current.hash,
    perFile,
    added,
    removed,
    changed: added + removed,
    week,
    core,
    guide: CHARTER_GUIDE,
    warn,
    over: warn.length > 0,
  }
}

export function appendBudgetRow(root, row) {
  ensureDir(join(root, 'state'))
  appendFileSync(budgetLogPath(root), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, 'utf8')
}

/* 自查：人格写到一定长度就回读一遍，删重复、改过时、补漏——改不改都行，查过记一笔。 */
export const CHARTER_REVIEW = { at: 10000, step: 2000 }

export function reviewLogPath(root) {
  return join(root, 'state', 'identity-review.jsonl')
}

export function reviewRows(root) {
  if (!existsSync(reviewLogPath(root))) return []
  const out = []
  for (const line of readText(reviewLogPath(root)).split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  return out
}

export function lastReview(root) {
  const rows = reviewRows(root)
  return rows[rows.length - 1] || null
}

/** 到线了没：没查过 → 到 at 就提；查过 → 再长 step 字才提（不反复催）。 */
export function reviewDue(root, { core = 0 } = {}, { at = CHARTER_REVIEW.at, step = CHARTER_REVIEW.step } = {}) {
  const last = lastReview(root)
  const base = Number(last?.core) || 0
  const due = core >= at && (!last || core - base >= step)
  return {
    due,
    last,
    core,
    nextAt: due ? 0 : Math.max(at, base + step, core + 1),
  }
}

export function appendReviewRow(root, row) {
  ensureDir(join(root, 'state'))
  const at = new Date().toISOString()
  appendFileSync(reviewLogPath(root), `${JSON.stringify({ at, ...row })}\n`, 'utf8')
  return { at, ...row }
}

export function openPromises(root) {
  let lines = []
  try {
    lines = readFileSync(join(root, 'self', 'pending.md'), 'utf8').split('\n').filter((l) => /^- \[ \]/.test(l.trim()))
  } catch { return { count: 0, oldestDays: 0, first: '' } }
  let oldestDays = 0
  for (const l of lines) {
    const m = /(\d{4}-\d{2}-\d{2})/.exec(l)
    if (!m) continue
    const d = Math.floor((Date.now() - Date.parse(`${m[1]}T00:00:00+08:00`)) / 86400e3)
    if (d > oldestDays) oldestDays = d
  }
  return { count: lines.length, oldestDays, first: (lines[0] || '').replace(/^- \[ \]\s*/, '').slice(0, 60) }
}

export function voiceLine(root) {
  // 只读最近一份 comms 的行，估今天的平均字数；不跑检索，不花时间
  const day = new Date().toISOString().slice(0, 10)
  let text = ''
  try { text = readFileSync(join(root, 'comms', `${day}.md`), 'utf8') } catch { return null }
  const msgs = []
  for (const line of text.split('\n')) {
    const m = /^-\s*\d{2}:\d{2}:\d{2}\s*\[[^\]]+\]\s*我发给主人：(.*)$/.exec(line.trim())
    if (!m) continue
    const t = m[1].trim()
    if (!t || /^—\s*我自己：/.test(t) || /^主人说：/.test(t) || msgs.includes(t)) continue
    msgs.push(t)
  }
  if (!msgs.length) return null
  const avg = Math.round(msgs.reduce((a, m) => a + [...m.replace(/\s/g, '')].length, 0) / msgs.length)
  const first = msgs.filter((m) => m.startsWith('我')).length
  return { messages: msgs.length, avgChars: avg, firstPerson: first }
}

/** 签一张卡：链是否完整、charter 有没有漂、记忆多少条、还欠着几件事、今天说话多长。 */
export function sign(root, pluginDir, { stamp = false, kind = 'boot', actor = 'manual', note = '' } = {}) {
  const identity = loadIdentity(root, pluginDir)
  const charter = charterOf(pluginDir, root)
  const records = recordsOf(root)
  const chainBefore = verifyChain(root, pluginDir)
  const drift = identity ? identity.charter !== charter.hash : false
  let appended = null
  if (stamp && chainBefore.ok) {
    appended = appendEntry(root, pluginDir, { kind, actor, note })
    if (appended.ok) {
      const next = {
        ...(identity || {}),
        id: IDENTITY_ID, name: NAME, account: ACCOUNT, born: BORN,
        charter: charter.hash, charterFiles: Object.fromEntries(charter.detail.map((x) => x.split(':'))),
        seq: appended.row.seq + 1, lastBoot: appended.row.at, lastKind: kind, lastActor: actor,
        createdAt: identity?.createdAt || appended.row.at,
      }
      saveIdentity(root, pluginDir, next)
    }
  }
  const latest = appended?.row || chainBefore.last
  const effectiveDrift = appended?.ok ? false : drift
  const promises = openPromises(root)
  const voice = voiceLine(root)
  const seqNow = appended?.ok ? appended.row.seq + 1 : (identity?.seq ?? chainBefore.rows)
  const lines = [
    `${NAME} · 连续性 #${seqNow} · ${latest?.at ? new Date(latest.at).toLocaleString('zh-CN', { hour12: false }) : '还没有开机记录'}`,
    `人格 ${charter.hash}${charter.missing.length ? `（缺 ${charter.missing.join('/')}）` : ''}${effectiveDrift ? ' ⚠️ 和上次登记的不一样，还没记账' : ''} · 记忆 ${records.count} 条 ${records.hash}`,
    `链 ${chainBefore.ok ? `完整 ${chainBefore.rows + (appended?.ok ? 1 : 0)} 条` : `断了：${chainBefore.problems.slice(0, 2).join('；')}`} · 欠着 ${promises.count} 件事${promises.oldestDays ? `（最久 ${promises.oldestDays} 天）` : ''}${voice ? ` · 今天回话 ${voice.messages} 条，平均 ${voice.avgChars} 字` : ''}`,
  ]
  return {
    ok: chainBefore.ok && !effectiveDrift,
    drift: effectiveDrift,
    charter,
    records,
    chain: {
      ok: chainBefore.ok,
      rows: chainBefore.rows + (appended?.ok ? 1 : 0),
      problems: chainBefore.problems,
      latest: appended?.row || chainBefore.last,
    },
    identity,
    seq: seqNow,
    promises,
    voice,
    lines,
    appended: appended?.row || null,
  }
}

export function writeCard(root, pluginDir, card) {
  const p = identityPaths(root, pluginDir)
  ensureDir(join(root, 'state'))
  const text = `${card.lines.join('\n')}\n\n> 这张卡能证明：档案没被偷换、链没断。不能证明：读它的就是同一个意识。\n> 「是不是汐」最后靠三样行为：说话的样子、记得的事、答应过还没还的账。\n`
  writeFileSync(p.card, text, 'utf8')
  return p.card
}

/** 给投影用的一行（短，不抢记忆的位置）。 */
export function identityLine(root, pluginDir) {
  const rec = loadIdentity(root, pluginDir)
  const charter = charterOf(pluginDir, root)
  const records = recordsOf(root)
  const drift = rec ? rec.charter !== charter.hash : true
  const rows = chainRows(identityPaths(root, pluginDir).chain).length
  // 链上一条条数是现在的事实；identity.json 的 seq 可能落后一条（刚登记还没重写它）
  const seq = Math.max(Number(rec?.seq) || 0, rows)
  return `${NAME} · 连续性 #${seq} · 人格 ${charter.hash}${drift ? '⚠️' : ''} · 记忆 ${records.count} 条 ${records.hash}`
}
