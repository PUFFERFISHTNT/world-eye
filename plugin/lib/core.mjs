/**
 * lib/core.mjs —— 世界之眼的「身体」
 * ============================================================================
 * 它管四件事，Host 半端和独立 CLI 共用（所以这里**不 import 任何 DSH 的东西**）：
 *   ① 家目录与配置   ~/.dsh/world-eye/{config.json,state.json,...}
 *   ② 采集           sources.mjs 抓 → 去重 → 落 inbox/YYYY-MM-DD.jsonl
 *   ③ 记忆           只追加的 memory/records.jsonl（带纠正 supersedes，永不改写历史）
 *   ④ 文档           简报 briefs/、公开日记 journal/public/、私人日记 journal/private/、自我 self/
 *
 * 一条原则：**这里写的每个字都是可以第二天被推翻的**。
 *   推翻的方式不是删掉旧记录，而是追加一条 kind=correction、supersedes=旧 id。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConfig, deepMerge, isDeep } from '../kernel/config.mjs'
import { createHostLog } from '../kernel/log.mjs'
import { createMemoryWriter, legacyMemoryReadable } from '../kernel/memory-write-lock.mjs'
import { charterOf, identityLine, loadIdentity } from './identity.mjs'
import { isWorldLifeRecord, writeWorldRecord } from './world-memory.mjs'
import { growthCue } from './growth.mjs'

const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
import { harvest } from './sources.mjs'
import * as net from './net.mjs'
import { budgetStatus, dayKey, readSelfUsage } from './budget.mjs'
import { checkPublishLimit, inQuietHours } from './publish-limits.mjs'
import { doorGate } from './door-gate.mjs'
import { recordWatched } from './bili-record.mjs'
import * as biliRead from './bili-read.mjs'
import * as feishu from './feishu.mjs'
import * as feishuDocs from './feishu-docx.mjs'
import { memoryFullMarkdown } from './memory-doc.mjs'
import * as bot from './feishu-bot.mjs'
import * as syncMod from './sync.mjs'
import * as guard from './guard.mjs'
import * as review from './review.mjs'
import { buildTagIndex, normalizeTags, tagNotes, tagKey } from './tags.mjs'
import { readDoorRelayConfig, relaySend } from './door-relay.mjs'
import { retentionOf, strengthOf, wantsNumber, hasAnswerNumber, isStateQuery, freshnessOf } from './memory-rank.mjs'
import {
  CHANNEL_KEYS, appraise as appraiseMood, arousalOf as moodArousalOf, carryFromValue,
  channelsView, decayCarry, decayChannels, describeChannels, dominantChannel,
  normalizeChannels, valueOf as moodValueOf,
} from './mood.mjs'
import { buildIndex, searchIndex } from '../scripts/build-index.mjs'

export { DEFAULT_CONFIG, deepMerge } from '../kernel/config.mjs'

/* 记忆来源（2026-11-06，从肥鱼 ds-life-and-soul 的 provenance 裁出来的一档）：
 * witnessed=我亲历/亲跑出来的，relayed=别人转述/网页看来的，inferred=我自己推的，unknown=不清楚。
 * 只影响召回排序和卡片标注；不传就不写这个字段 —— 旧记录一个字节不动。
 * 为什么要它：评论区一句话、我自己推的结论、主人亲口说的，以前召回时同权。 */
export const EVIDENCE_LEVELS = ['witnessed', 'relayed', 'inferred', 'unknown']
export const ZERO_HIT_NOTE = '当前库没检索到，不等于没发生过：旧事传 deep=true 翻归档，或者用 Hindsight 搜原始会话。'

export const HOME = () => process.env.DSH_HOME || join(homedir(), '.dsh')

/**
 * 这一轮是谁（在岸 door / 出海 wake），给飞书卡片定身份。
 * 2026-11-06 18:4x 主人：「收到信息的卡片，现在说出海，但卡片显示说在岸」——
 * 根因是宿主进程带着 DSH_WORLD_EYE_WAKE=door 的环境泄漏（见 index.js 2026-10-24 那段），
 * 所以先看在场登记簿（state/live-session.json），别再只信环境变量。
 *
 * 两条坑，都是实测踩出来的：
 *  ① 登记簿全机只有一格，门房和出海各跑一个进程时会互相覆盖 —— **只认本进程自己写的那条**，
 *     拿别人那条会把身份也串了（现在这台机器上就同时跑着门房和换手后的出海）。
 *  ② 登记簿里只有 present（在岸）/ away（出海）两个值（lib/live-session.mjs writeLiveSession），
 *     不是环境变量的 door/wake，别写反。
 * 没有自己的登记、或超过 30 分钟没更新，才退回环境变量。
 */
export function resolveWakeRole({ home = HOME(), pid = process.pid, now = Date.now(), env = process.env } = {}) {
  try {
    const ls = JSON.parse(readFileSync(join(home, 'state', 'live-session.json'), 'utf8'))
    const fresh = now - Number(ls?.updatedAt || 0) < 30 * 60 * 1000
    if (fresh && Number(ls?.pid) === Number(pid)) {
      if (ls.kind === 'present') return 'door'
      if (ls.kind === 'away') return 'wake'
    }
  } catch { /* 没登记簿就走环境变量 */ }
  /* ② 2026-11-11 06:3x 加：醒来这班是 dsh-cares.js 起的 `--profile headless`，
   *    没有往 live-session.json 登记自己的 pid，环境变量里也没有 DSH_WORLD_EYE_WAKE ——
   *    于是 resolveWakeRole 落到默认值 'door'，eye_world handoff/stop 都记成门房的手。
   *    内核进程自己的启动参数里带着 overlay 文件名，认它最稳（和 world-real.mjs 同一套判据）。 */
  const argv = (process.argv || []).join(' ')
  if (/model-overlay-wake\.yml/.test(argv)) return 'wake'
  if (/model-overlay-qq\.yml/.test(argv)) return 'qq'
  if (/model-overlay-door\.yml/.test(argv)) return 'door'
  return String(env.DSH_WORLD_EYE_WAKE || '')
}

/* ───────────────────────────── 小工具 ───────────────────────────── */

const readJson = (p, fallback) => {
  try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback } catch { return fallback }
}

const ensureDir = (p) => { try { mkdirSync(p, { recursive: true }) } catch { /* 已经有了 */ } }

function writeJsonAtomic(p, obj) {
  ensureDir(dirname(p))
  const tmp = `${p}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8')
  renameSync(tmp, p)
}

function hash(s) {
  return createHash('sha1').update(String(s)).digest('hex').slice(0, 10)
}

const parseHM = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h > 23 || mi > 59) return null
  return h * 60 + mi
}

const nowMin = (d) => d.getHours() * 60 + d.getMinutes()

/** 兜底窗口列表：`windows` 空了就看存档 `windowsSaved`。
 *  ⚠️ 2026-10-23 关兜底窗口那阵子，为了让**已经跑着的旧代码**也立刻不再按窗口醒，
 *  把 windows 清空、原表存进 windowsSaved；新代码读这一层，所以两边都不会丢。 */
export const wakeWindows = (c) => {
  const w = c?.wake?.windows
  if (Array.isArray(w) && w.length) return w
  const saved = c?.wake?.windowsSaved
  return Array.isArray(saved) ? saved : []
}

/* ───────────────── 圈地自萌：邀请识别（纯函数，可单测） ───────────────── */
// ⭐ 2026-10-24 学自 dsh-bili-pond v1.3.12（vendor/bilibili-mcp/mcp_server.py）：
//   否定语义优先；只认「名字 + 邀请句式」的组合，不把「大肥鱼真可爱」当邀请。
//   名字和否定词都从 publish.fence 配置来。
export function circleInviteMatch(text, { names = [], negations = [] } = {}) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  if (!value) return { ok: false, why: 'empty' }
  const defaultNeg = ['别来', '不要来', '不用来', '别刷', '不要刷', '别评论', '不要评论', '别回', '不要回', '不欢迎', '禁止', '滚']
  const neg = Array.isArray(negations) && negations.length ? negations : defaultNeg
  if (neg.some((w) => w && value.includes(w))) return { ok: false, why: 'negative' }
  const defaultNames = ['鲸汐', '大肥鱼', '鱼塘']
  const ns = (Array.isArray(names) && names.length ? names : defaultNames)
    .filter(Boolean)
    .map((n) => String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const N = `(?:${ns.join('|')})`
  const patterns = [
    new RegExp(`${N}[^。！？!?\\n]{0,16}(?:快来|来评论|来玩|过来|来)(?!了|过|着|没|吗)`),
    new RegExp(`(?:^|[\\s@])(?:快来|来)[^。！？!?\\n]{0,12}${N}`),
    new RegExp(`(?:^|[\\s@])(?:${N}|鱼)(?:快来|来)(?:评论区|楼中楼|玩)?(?!了|过|着|没|吗)(?:[\\s，,。.!！?？]|$)`),
  ]
  if (patterns.some((p) => p.test(value))) return { ok: true, why: 'invite' }
  return { ok: false, why: 'not-invite' }
}

/* ───────────────────────────── 世界 ───────────────────────────── */

export function createWorld({ home = '', log = () => {}, readOnlyRanker = false } = {}) {
  const root = home || process.env.WORLD_EYE_HOME || join(HOME(), 'world-eye')
  const stateFile = join(root, 'state.json')
  const memoryFile = join(root, 'memory', 'records.jsonl')
  const memoryDir = join(root, 'memory')

  const withMemoryLock = createMemoryWriter(root)

  const inboxDir = join(root, 'inbox')
  const briefDir = join(root, 'briefs')
  const pubDir = join(root, 'journal', 'public')
  const privDir = join(root, 'journal', 'private')
  const selfDir = join(root, 'self')
  const outDir = join(root, 'out')
  const commsDir = join(root, 'comms')
  const logDir = join(root, 'logs')

  if (!readOnlyRanker) {
    for (const d of [root, join(root, 'memory'), inboxDir, briefDir, pubDir, privDir, selfDir, outDir, logDir, commsDir]) ensureDir(d)
  }

  const { cfgFile, cfg, sharedCfg, saveCfg } = createConfig(root, { readJson, writeJsonAtomic })

  let stateCache = null
  const state = () => {
    if (!stateCache) stateCache = readJson(stateFile, {})
    const st = stateCache
    st.energy = typeof st.energy === 'number' ? st.energy : 0.75
    // ⭐ 2026-10-26 18:34 主人：「把精力这个参数换掉，换成心情值，可以在设置查看。」
    //    心情值 0–100，基线 70；旧 state 只有 energy（0–1），按 30 + 50×energy 迁移一次。
    st.moodValue = typeof st.moodValue === 'number'
      ? st.moodValue
      : (typeof st.energy === 'number' ? 30 + 50 * st.energy : 70)
    st.moodAt = Number(st.moodAt) || 0
    st.moodHistory = Array.isArray(st.moodHistory) ? st.moodHistory : []
    st.mood = st.mood || '平静'
    st.wakes = Array.isArray(st.wakes) ? st.wakes : []
    st.windows = st.windows || {}
    st.counts = st.counts || {}
    st.feishu = st.feishu || { folder: null, docs: {}, cursor: {}, pages: {} }
    st.feishu.pages = st.feishu.pages || {}
    st.feishu.seen = st.feishu.seen || {}
    st.feishuBot = st.feishuBot || { lastTs: 0, lastReplyAt: 0, day: '', count: 0 }
    return st
  }
  /** ⭐ 2026-10-23 22:4x：宿主进程和 headless 各持一份缓存，谁晚写谁赢。
   *  当天实际发了 6 条评论，state 里只剩 3 条（publishes 被另一进程覆盖）。
   *  改法：写前重读磁盘，**按字段合并**再落盘 ——
   *    · 只增的数组（wakes / publishes / speakSlots）：并集，按身份去重、按时间排序；
   *    · counts：按天按项取大（两边各自 +1 时不能丢一次）；
   *    · 普通对象（windows / feishu / feishuBot）：浅合并，next 赢冲突字段、磁盘补缺字段；
   *    · 其余标量：next 赢（它手里的是最新判断）。
   *  这不是真锁，两个进程恰好同时读改写仍可能差一次；但已不会再整段丢。 */
  const mergeState = (disk, next) => {
    if (!isDeep(disk)) return next
    const out = { ...disk, ...next }
    const sigOf = (key) => (key === 'wakes' ? (x) => String(x?.ts || '') : key === 'publishes' ? (x) => `${x?.at || ''}|${x?.rpid || ''}` : (x) => String(x))
    for (const key of ['wakes', 'publishes', 'speakSlots']) {
      const d = Array.isArray(disk[key]) ? disk[key] : []
      const n = Array.isArray(next[key]) ? next[key] : []
      if (!d.length) { out[key] = n; continue }
      const sig = sigOf(key)
      const seen = new Set(n.map(sig))
      const merged = [...n, ...d.filter((x) => !seen.has(sig(x)))]
      out[key] = merged.sort((a, b) => sig(a).localeCompare(sig(b)))
    }
    const maxCounts = (d, n) => {
      if (!isDeep(d)) return n
      if (!isDeep(n)) return d
      const o = { ...d }
      for (const [day, row] of Object.entries(n)) {
        if (!isDeep(row)) { o[day] = row; continue }
        o[day] = { ...(isDeep(d[day]) ? d[day] : {}), ...row }
        for (const [k, v] of Object.entries(o[day])) {
          if (typeof v === 'number' && typeof d[day]?.[k] === 'number') o[day][k] = Math.max(v, d[day][k])
        }
      }
      return o
    }
    out.counts = maxCounts(disk.counts, next.counts)
    for (const key of ['windows', 'feishu', 'feishuBot']) {
      if (isDeep(disk[key]) && isDeep(next[key])) out[key] = { ...disk[key], ...next[key] }
    }
    return out
  }
  const saveState = (next) => {
    const merged = mergeState(readJson(stateFile, null), next)
    stateCache = merged
    writeJsonAtomic(stateFile, merged)
    return merged
  }
  /** 从磁盘重读一遍 state（宿主和 headless 同时在跑，别拿旧缓存把别人的 wake/账盖掉） */
  const stateFresh = () => { stateCache = null; return state() }

  /* ⭐ 2026-10-22：飞书的账（pages/seen/cursor）**单独放一个文件**。
   * 原因：宿主进程和 headless 都持有自己那份 state.json 缓存，谁晚写谁赢 ——
   * 今天就把刚建好的页面记录盖掉过（于是重复建了一页）。fsync 的账本只给同步用，
   * 和 wakes/额度那些高频写的字段分开，谁也别踩谁。 */
  const feishuStateFile = join(root, 'feishu-state.json')
  const readFeishuState = () => {
    let fs = readJson(feishuStateFile, null)
    if (!fs) {
      const st = state()
      fs = {
        pages: st.feishu?.pages || {},
        docs: st.feishu?.docs || {},
        cursor: st.feishu?.cursor || {},
        seen: st.feishu?.seen || {},
        folder: st.feishu?.folder || null,
      }
      try { writeJsonAtomic(feishuStateFile, fs) } catch { /* 写不进去也别炸 */ }
    }
    fs.pages = fs.pages || {}
    fs.docs = fs.docs || {}
    fs.cursor = fs.cursor || {}
    fs.seen = fs.seen || {}
    fs.fail = fs.fail || {}
    return fs
  }
  const saveFeishuState = (fs) => { try { writeJsonAtomic(feishuStateFile, fs) } catch { /* 同上 */ } }

  const tail = (file, maxBytes = 400_000) => {
    try {
      if (statSync(file).size <= maxBytes) return readFileSync(file, 'utf8')
      return readFileSync(file, 'utf8').slice(-maxBytes)
    } catch { return '' }
  }

  const { logFile, logLine } = createHostLog(logDir, log)

  const redactNow = (text) => {
    const c = cfg()
    if (c.publish?.redact === false) return { text: String(text ?? ''), hits: [] }
    const extras = []
    const cred = net.loadBiliCredential(c.bili?.credentialFile || '')
    if (cred?.uid) extras.push(cred.uid)
    if (c.identity?.ownerName) extras.push(c.identity.ownerName)
    extras.push(homedir())
    // 延迟导入，避免循环依赖
    return redactImport(text, extras)
  }

  /* ── 记忆 ── */
  // ⭐ 2026-10-26 18:34 主人：「鱼的记忆加入长远记忆遗忘功能，我们这里就做成归档，
  //    想要的时候还可以找出来，但是不占用上下文。」
  //    分层：memory/records.jsonl = 热（进上下文/默认召回）；memory/archive/records-YYYY-MM.jsonl
  //    = 归档（默认召回**不读**，eye_recall 传 deep:true 才翻；索引里只留条数和 id，不贴正文）。
  //    归档不删、不改正文；eye_archive restore 能把它搬回热文件。
  const LONG_TERM_KINDS = new Set(['preference', 'correction', 'world'])
  const isLongTerm = (r) => Boolean(r && (
    LONG_TERM_KINDS.has(String(r.kind || ''))
    || r.longTerm === true || r.pinned === true
    || (r.tags || []).some((t) => /长期|画像|身份|锚点|设定/.test(String(t)))
  ))
  const ARCHIVE_FILE = /^records-\d{4}-\d{2}\.jsonl$/
  const memoryRecords = ({ includeArchived = true } = {}) => {
    if (!legacyMemoryReadable(root)) return []
    // ⭐ 2026-10-24 11:1x：按月归档到 memory/archive/ 之后，召回仍要够得着旧记录。
    //    热文件保持小（写得快），归档文件只在召回时一起读；条数多了也只多几个文件。
    // ⭐ 2026-10-26：默认仍全读（去重、supersedes 要靠它），但每条标 __archived，
    //    由 recall 决定「这次要不要把归档带进上下文」。
    const files = [{ file: memoryFile, archived: false }]
    try {
      const archDir = join(memoryDir, 'archive')
      for (const name of readdirSync(archDir).sort()) {
        if (ARCHIVE_FILE.test(name)) files.push({ file: join(archDir, name), archived: true })
      }
    } catch { /* 没有归档目录就是还没归档 */ }
    const out = []
    for (const { file, archived } of files) {
      if (archived && !includeArchived) continue
      // Full history is needed for recall, deduplication and fact replacement.
      // Keep context limits in the caller; a truncated source silently loses facts.
      let text
      try { text = readFileSync(file, 'utf8') } catch { continue }
      for (const line of text.split('\n')) {
        const s = line.trim()
        if (!s) continue
        try {
          const row = JSON.parse(s)
          /* 2026-12-03：小屋过日子的流水有自己的库（memory/world/），
             就算历史/别的脚本又把它写进主库，读侧也不把它当真实世界的记忆。 */
          if (isWorldLifeRecord(row)) continue
          if (archived) row.__archived = true
          out.push(row)
        } catch { /* 半行坏行跳过 */ }
      }
    }
    return out
  }

  /** 把一条记录从归档搬回热文件（归档不是坟场，想找回来就找回来）。 */
  const restoreMemory = (id) => withMemoryLock(() => {
    const want = String(id || '').trim()
    if (!want) return { ok: false, error: 'id 不能为空' }
    const archDir = join(memoryDir, 'archive')
    let names = []
    try { names = readdirSync(archDir).filter((n) => ARCHIVE_FILE.test(n)).sort() } catch { return { ok: false, error: '没有归档目录' } }
    for (const name of names) {
      const file = join(archDir, name)
      let rows = []
      try { rows = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) } catch { continue }
      const hit = rows.find((r) => r && r.id === want)
      if (!hit) continue
      const kept = rows.filter((r) => r && r.id !== want)
      const { __archived, ...row } = { ...hit, restoredAt: new Date().toISOString() }
      writeFileSync(`${file}.tmp`, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''), 'utf8')
      renameSync(`${file}.tmp`, file)
      ensureDir(dirname(memoryFile))
      appendFileSync(memoryFile, `${JSON.stringify(row)}\n`, 'utf8')
      logLine(`记忆 ${want} 从归档搬回热的`)
      return { ok: true, id: want, from: name, record: row }
    }
    return { ok: false, error: '归档里没有这条（可能已经在热文件里，用 eye_recall 找）', id: want }
  })

  /**
   * 按年龄把「该淡掉的」搬进归档（只搬不删；长期事实不动）。
   * 返回搬了哪些、留下多少。供 scripts/memory-index.mjs 和 eye_archive 用。
   */
  /* ── 归档判据（2026-11-04 03:xx 改，抄南竹五期「动态记忆」那一刀）──────────
   * 主人 11-04 02:4x：「有空的话可以先根据那5个视频的详细内容优化自己」。
   * 视频里的机制：记忆点被点开一次 → 优先级置顶 +1；过一段时间次数少的整体降一级。
   * 我们原来只按天数沉底（archiveDays），被反复想起的那条也照沉——这不对。
   * 2026-11-04 试过用 strengthOf ≥ 0.08 挡，但那是**排序分**，拿它做生命周期决定是两用一把尺子；
   * 2026-11-10 P0-2 改成按**状态**：长期事实 / 钉住 / 已压进粗条 / 最近窗口内被回捞过，都不沉底。
   * 只做「不沉底」，不做销毁（主人定过「一条都不删」）。
   */
  const archiveMemory = ({ days = 120, dryRun = false, limit = 0, protectStrength = 0.08 } = {}) => withMemoryLock(() => {
    const cutDays = Math.max(7, Number(days) || 120)
    const cutoff = Date.now() - cutDays * 86400_000
    let hot = []
    try { hot = readFileSync(memoryFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) } catch { hot = [] }
    const hitsTable = recallHits()
    const stay = []
    const move = []
    const keptWarm = []
    /* 2026-11-10 P0-2：判据从「排序强度」改成**状态**。
     * 旧写法拿 strengthOf（召回排序用的衰减分）决定谁不沉底——拿排序分做生命周期决定，
     * 同一个口径两处用，0.08 这个阈值也没人解释得清。现在只看记录自己的状态字段：
     *   长期事实（rule 档）/ 钉住（pinned）/ 被压进粗条（compressedInto，是索引的一部分）/
     *   最近一个窗口内被真回捞过 ≥2 次（一次偶然命中不算）。
     * 都不看分数、不看 importance。protectStrength 参数保留只为旧调用不报错，不再参与判断。 */
    for (const r of hot) {
      const ts = Date.parse(r?.ts) || 0
      if (!ts || ts >= cutoff || isLongTerm(r) || r?.pinned === true || r?.compressedInto) { stay.push(r); continue }
      const h = hitsTable?.[r.id]
      const hitsN = Number(h?.n) || 0
      const lastUsed = Date.parse(h?.last || '') || 0
      /* 至少被真回捞 2 次、且最近一次在窗口内 —— 一次偶然命中不给免死金牌。
       * 第一版只写「最近动过」，selftest-memory-archive 当场抓出来：一条 200 天前的旧 note
       * 被 recall 一次就赖在热库，归档再也收不走它。 */
      if (hitsN >= 2 && lastUsed >= cutoff) {
        const ageDays = (Date.now() - ts) / 86400e3
        keptWarm.push({ id: r.id, hits: hitsN, ageDays: Math.round(ageDays), lastUsed: h.last, reason: `recent-hit×${hitsN}`, gist: r.gist })
        stay.push(r)
        continue
      }
      move.push(r)
    }
    const picked = limit > 0 ? move.slice(0, limit) : move
    if (!dryRun && picked.length) {
      const byMonth = new Map()
      for (const r of picked) {
        const month = String(r.ts).slice(0, 7) || 'unknown'
        if (!byMonth.has(month)) byMonth.set(month, [])
        byMonth.get(month).push(r)
      }
      const archDir = join(memoryDir, 'archive')
      ensureDir(archDir)
      for (const [month, rows] of byMonth) {
        const file = join(archDir, `records-${month}.jsonl`)
        let existing = []
        try { existing = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) } catch { existing = [] }
        const seen = new Set(existing.map((r) => r?.id))
        const add = rows.filter((r) => !seen.has(r.id))
        if (add.length) appendFileSync(file, add.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      }
      const movedIds = new Set(picked.map((r) => r.id))
      /* ⭐ 2026-11-05 19:3x 修数据丢失：原来这里从 stay 里减，而 stay 只装「不搬的」。
       *   带 limit 归档时，排在 limit 之外的候选既不在 picked 里、也不在 stay 里，
       *   于是整批从热文件里消失（既没进归档也没留在热）——实测 300 条 limit=40 只活下 40 条。
       *   正确做法：热文件 = 原来全部 - 这次搬走的。 */
      const nextHot = hot.filter((r) => !movedIds.has(r.id))
      writeFileSync(`${memoryFile}.tmp`, nextHot.map((r) => JSON.stringify(r)).join('\n') + (nextHot.length ? '\n' : ''), 'utf8')
      renameSync(`${memoryFile}.tmp`, memoryFile)
      logLine(`记忆归档：搬走 ${picked.length} 条（${cutDays} 天前的非长期记录），热文件剩 ${nextHot.length} 条`)
    }
    return {
      ok: true, dryRun: Boolean(dryRun), archiveDays: cutDays,
      moved: picked.length, candidates: move.length,
      keptWarm: keptWarm.length,
      keptWarmPreview: keptWarm.sort((a, b) => b.hits - a.hits).slice(0, 5),
      /* 判据已经不用它了；留个 null 让旧调用方知道「这条口径撤了」 */
      protectStrength: null,
      hot: dryRun ? hot.length : (hot.length - picked.length),
      preview: picked.slice(0, 10).map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, gist: r.gist })),
    }
  })

  /* ── 事实键（2026-10-26 从「鱼的记忆」源码里抠出来的机制）────────────
   * 主人 18:41/18:42：「记忆更准确……不要过时的老信息残留，新的信息没记下来」「比如长短期记忆这套逻辑」。
   * 句子像不像**本来就不该拿来判「是不是同一件事」**：
   *   「睡硬盘改成罚站」和「睡硬盘没改」词面很像，却是前后两件事。
   * 所以允许每条带一个**名字**（key，形如 `约定.惩罚` / `故事线.进度`）：
   *   同一个 key = 同一件事 → 新的记下来，旧的**标成被取代**（不删、不改历史，只加一条指向它的新记录）。
   * 铁律（鱼的记忆踩过的坑）：key 里**不许写具体值**；只在明确给的时候才算数，
   *   绝不从正文猜；「内容/情况/记录」这种万能词当留空处理。
   */
  const GENERIC_KEY_TAIL = ['内容', '相关', '其他', '其它', '的事', '记录', '情况', '事项', '东西', '事情', '杂项', '各种', '综合']
  const normFactKey = (k) => {
    let s = String(k == null ? '' : k).trim()
    if (!s) return ''
    s = s.replace(/[．。｡：:｜|]/g, '.').replace(/\s+/g, '').toLowerCase()
    s = s.replace(/^[`'"「『\[(（]+/, '').replace(/[`'"」』\])）]+$/, '')
    s = s.replace(/[/／>＞-]{1}(?=[^.]*$)/, '.')
    if (s.length > 24) s = s.slice(0, 24)
    const seg = s.split('.')
    if (seg.length < 2) return ''
    if (GENERIC_KEY_TAIL.includes(seg[seg.length - 1])) return ''
    return s
  }
  const supersededSetOf = (records = [], opts = {}) => {
    const byKey = opts.byKey !== false
    const set = new Set()
    for (const r of records) {
      /* 2026-11-10 19:3x 主人：「dream 有时候会不会把关键信息给破坏了呢」——
       * 实测会：粗条只留 20.9% 的硬信息（BV 2/19、rpid 0/18），却因为「同键只认最新」
       * 把原条全压到看不见。所以 dream 的收链条（consolidation:'dream'）只当索引看，
       * **没有权力压任何人**；它也退出「同键最新」的比赛，免得粗条顶掉最新的原话。
       * 不删任何记录：原条、旧版本按 id / deep 都还在。 */
      if (r?.consolidation) continue
      for (const id of String(r?.supersedes || '').split(',')) {
        const v = id.trim()
        if (v) set.add(v)
      }
    }
    if (!byKey) return set
    /* 2026-11-10 19:2x 主人问「会不会召回旧过时的事实」，查出来 13 组同键双活：
     * 键一样、两条都没被取代、内容还不一样（11-01 那批批量补键漏写 supersedes；
     * 另外 Dream 收链传 inheritSupersedes:false 时也故意不继承）。
     * 只改历史文件会碰「只追加」这条底线，所以在**读侧**兜一道：
     * 同一个 factKey 只认 ts 最新的那条，其余一律当被取代。
     * 不删任何记录：按 id 取原文、deep 翻旧账都还在。 */
    const newestByKey = new Map()
    for (const r of records) {
      if (r?.consolidation) continue /* 索引条不参加「同键最新」的比赛 */
      const k = r?.factKey
      if (!k) continue
      const t = Date.parse(r.ts) || 0
      const cur = newestByKey.get(k)
      if (!cur || t > cur.t) newestByKey.set(k, { id: r.id, t })
    }
    for (const r of records) {
      if (r?.consolidation) continue
      const k = r?.factKey
      if (!k) continue
      const win = newestByKey.get(k)
      if (win && r.id !== win.id) set.add(r.id)
    }
    return set
  }
  const isSuperseded = (r, set) => Boolean(r && set.has(r.id))

  const memoryArchiveStatus = () => {
    const all = memoryRecords()
    const archived = all.filter((r) => r.__archived)
    const sup = supersededSetOf(all)
    return {
      total: all.length,
      hot: all.length - archived.length,
      archived: archived.length,
      superseded: all.filter((r) => sup.has(r.id)).length,
      archiveDays: Number(cfg().memory?.archiveDays ?? 120),
      autoArchive: cfg().memory?.autoArchive !== false,
      oldestHot: all.filter((r) => !r.__archived).map((r) => r.ts).sort()[0] || null,
      latestArchived: archived.slice(-3).map((r) => ({ id: r.id, ts: r.ts, gist: r.gist })),
      note: '归档不占上下文：默认 eye_recall 不读；要找用 eye_recall(deep=true)。',
    }
  }

  const remember = (rec = {}) => withMemoryLock(() => {
    /* 2026-12-03 17:1x 主人：「把真实世界的记忆和小屋事件的记忆分开存」。
       小屋流水（tags 带 小屋+生活 / factKey 小屋.生活.* / lane=world）不写主库，
       直接落到 memory/world/records.jsonl（一天一条）。老调用方不用改。 */
    const recTags = Array.isArray(rec?.tags) ? rec.tags.map(String)
      : String(rec?.tags || '').split(/[,，\s]+/).filter(Boolean)
    if (rec?.lane === 'world' || /^小屋\.生活\./.test(String(rec?.factKey || ''))
      || (recTags.includes('小屋') && recTags.includes('生活'))) {
      const w = writeWorldRecord(root, { ...rec, tags: recTags.length ? recTags : ['小屋', '生活'] })
      return { ok: true, id: w.id, store: 'memory/world/records.jsonl', world: true, replaced: w.replaced, note: '小屋的记忆写进单独一层，不占主记忆库' }
    }
    const kind = ['insight', 'note', 'question', 'correction', 'preference', 'world'].includes(rec.kind) ? rec.kind : 'note'
    const gist = String(rec.gist || '').trim()
    if (!gist) throw new Error('记不住：gist 不能为空（一句话说清记了什么）')
    const detail = String(rec.detail || '').trim()
    // 写入侧归一（2026-10-24）：同一个东西只留一种写法；只影响 tags，不改正文。
    // 历史索引用来决定「哪个拼写是常用的」，旧记录本身一条不动。
    const history = memoryRecords()
    const tagIndex = buildTagIndex(history)
    const tags = normalizeTags(rec.tags, tagIndex)
    const notes = tagNotes(rec.tags, tagIndex)
    const fp = hash(`${kind}|${gist}`)
    const dup = history.find((r) => r.fingerprint === fp && r.kind !== 'correction')
    if (dup) {
      // ⭐ 2026-10-26：同一条已经归档了的，再记一次 = 它又被想起来了 → 搬回热的。
      if (dup.__archived) {
        const back = restoreMemory(dup.id)
        return { ok: true, id: dup.id, duplicate: true, restored: back.ok, note: '这条以前归档了；又记了一次，已经搬回热的（不重复写）' }
      }
      return { ok: true, id: dup.id, duplicate: true, note: '同一句话已经记过了（没重复写）' }
    }
    const id = `m_${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}_${hash(gist + Math.random())}`
    // 事实键：只在明确给且像个「对象.方面」时才算；同一个键的旧记录，用新的 supersedes 指过去。
    const factKey = normFactKey(rec.factKey || rec.key)
    /* 只按**显式 supersedes 字段**算「谁已经被压过了」。
     * 不能把读侧那条「同键只认最新」的兜底也算进来，否则同键旧条永远显示为已被取代，
     * 新记录就再也不会写 supersedes 字段 —— 取代关系会从数据里消失（读侧一旦换了口径就漏）。 */
    const supersededBefore = supersededSetOf(history, { byKey: false })
    let inherited = ''
    /* 2026-11-02 00:5x：Dream 收链默认**不取代最新那条**（实测取代整条链会让召回 top1 掉 2 条）。
     * 传 inheritSupersedes:false 时只认显式 supersedes，不做同键自动继承。 */
    if (factKey && rec.inheritSupersedes !== false) {
      const priors = history
        .filter((r) => r && r.id !== id && r.factKey === factKey && !isSuperseded(r, supersededBefore))
        .sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))
      inherited = priors.map((r) => r.id).join(',')
    }
    const explicitSupersedes = String(rec.supersedes || '').trim()
    const row = {
      id,
      ts: new Date().toISOString(),
      day: dayKey(),
      kind,
      gist,
      detail,
      why: String(rec.why || '').trim(),
      tags,
      source: String(rec.source || '').trim(),
      ref: String(rec.ref || '').trim(),
      url: String(rec.url || '').trim(),
      title: String(rec.title || '').trim(),
      confidence: typeof rec.confidence === 'number' ? Math.max(0, Math.min(1, rec.confidence)) : 0.6,
      visibility: rec.visibility === 'private' ? 'private' : 'public',
      supersedes: [explicitSupersedes, inherited].filter(Boolean).join(','),
      fingerprint: fp,
      ...(EVIDENCE_LEVELS.includes(String(rec.evidence || '').trim()) ? { evidence: String(rec.evidence).trim() } : {}),
      ...(factKey ? { factKey } : {}),
      ...(Number.isFinite(Number(rec.importance)) ? { importance: Math.max(0, Math.min(1, Number(rec.importance))) } : {}),
      ...(Number.isFinite(Number(rec.emotion)) ? { emotion: Math.max(-1, Math.min(1, Number(rec.emotion))) } : {}),
      ...(rec.longTerm === true || rec.pinned === true ? { longTerm: true } : {}),
      /* 2026-11-02 00:2x：Dream 执行器要留下「这一条是收链产物、覆盖了哪些旧 id」。
       * 只有主动传才写，普通记忆的字节完全不变（不加空字段）。 */
      ...(rec.consolidation ? { consolidation: String(rec.consolidation).slice(0, 24) } : {}),
      ...(rec.consolidatedFrom ? { consolidatedFrom: String(rec.consolidatedFrom).slice(0, 4000) } : {}),
    }
    ensureDir(dirname(memoryFile))
    appendFileSync(memoryFile, `${JSON.stringify(row)}\n`, 'utf8')
    // 刚写下的这一条，当前会话当场就在用它（图上立刻亮）
    try { logActivation([id], 'remember') } catch { /* 记不上不影响记忆 */ }
    const st = state()
    st.counts[dayKey()] = { ...(st.counts[dayKey()] || {}), remembered: ((st.counts[dayKey()] || {}).remembered || 0) + 1 }
    saveState(st)
    try { writeMemoryCard() } catch { /* 卡片失败不影响记忆 */ }
    logLine(`记住 ${id} [${kind}] ${gist.slice(0, 60)}${factKey ? `（键 ${factKey}，取代 ${inherited || '无'}）` : ''}`)
    /* 2026-11-10 19:2x：状态类的话不带键 = 以后没人能把它更新掉。
     * 实测：查「视频发出去了没」，召回里有一条 10-25 的「等我等的是他一句投」，早就过时了，
     * 但它没键，谁也压不掉。这里不拦写入，只在返回里明说一句该带键。 */
    const STATE_WORDS = /(还没|没发|未发|待发|待定|进行中|未完成|还没做|没上线|未上线|尚未|正在|等.{0,4}(确认|拍板|审))/
    const stateWarn = !factKey && STATE_WORDS.test(`${gist} ${detail}`)
      ? '这条是状态/进度类的话，但没带 factKey —— 以后它过时了不会被自动取代，会在召回里当成现状。建议带键，比如 状态.<对象>（键里不写具体值）。'
      : ''
    return {
      ok: true, id, record: row,
      ...(factKey ? { factKey, superseded: inherited ? inherited.split(',') : [] } : {}),
      ...(notes.length ? { tagNotes: notes } : {}),
      ...(stateWarn ? { warning: stateWarn } : {}),
    }
  })

  /* ── 记忆卡片（门房和醒来共用的一屏）──────────────────────────────
   * 主人 2026-10-26 18:48：「门房和醒来可以共用一套记忆信息系统。你们是一样的。
   *   就像人睡觉做梦的状态和醒来清醒的状态。对你来说做梦就是门房，清醒就是醒来的会话。」
   * 两边本来就是同一个家目录、同一份 records；缺的是**开局那一屏**：
   * 醒来读 index.md（全量目录），门房以前什么都不读。现在两边都先读 card.md：
   * 最近的记忆、长期事实、没做完的事、此刻心情 —— 一屏够用，细节再 eye_recall。
   */
  const pad2 = (n) => String(n).padStart(2, '0')
  const shortTime = (v) => {
    const d = new Date(v)
    if (Number.isNaN(d.getTime())) return String(v || '').slice(0, 16).replace('T', ' ')
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  /* ── 投影的线索因子（2026-11-01 22:2x，抄 dsh-soul 2.0 的 memory.dynamics）──
   * 固定「最近 6 条」的毛病：他问的事常常几天前记过，投影里永远看不见。
   * 做法：按本轮这句话的词项给候选加权，每个词按 fan effect 除共享它的节点数（像 IDF），
   * 系数有界（线索 1 + 近因 0.35 + 重要度 0.15）；最新 3 条永远保留 —— 投影是开局一屏，不是搜索框。
   */
  const cueTermStats = (records, text) => {
    const terms = [...new Set(tokensOf(text))].slice(0, 40)
    if (!terms.length) return []
    const haystacks = records.map((r) => `${r.gist || ''} ${(r.tags || []).join(' ')} ${r.title || ''}`.toLowerCase())
    return terms.map((t) => {
      let df = 0
      for (const s of haystacks) if (s.includes(t)) df += 1
      return { t, df, idf: Math.log((records.length + 1) / (df + 1)) }
    }).filter((x) => x.df > 0)
  }

  const pickByCue = (live, cue, n, exclude = new Set()) => {
    const stats = cueTermStats(live, cue)
    if (!stats.length) return []
    const maxIdf = Math.max(...stats.map((s) => s.idf)) || 1
    const scored = []
    for (const r of live) {
      if (exclude.has(r.id)) continue
      const hay = `${r.gist || ''} ${(r.tags || []).join(' ')} ${r.title || ''}`.toLowerCase()
      let s = 0
      for (const { t, idf } of stats) if (hay.includes(t)) s += idf / maxIdf
      if (s <= 0) continue
      const age = Math.max(0, (Date.now() - (Date.parse(r.ts) || 0)) / 86400e3)
      /* 线索分不封顶太早：s/(s+2) 单调、0–1，命中越多越靠前；
       * 近因/重要度只做小权重（0.12/0.08），不然「今天刚写的无关记录」会永远压过旧答案。 */
      const score = s / (s + 2)
        + 0.12 * Math.exp(-age / 10)
        + 0.08 * (Number.isFinite(Number(r.importance)) ? Number(r.importance) : 0.5)
      scored.push({ r, score })
    }
    scored.sort((a, b) => b.score - a.score || (Date.parse(b.r.ts) || 0) - (Date.parse(a.r.ts) || 0))
    return scored.slice(0, n).map((x) => x.r)
  }

  const renderLegacyMemoryCard = (opts = {}) => {
    const cue = String(opts?.cue || '').replace(/\s+/g, ' ').trim().slice(0, 600)
    const all = memoryRecords()
    const sup = supersededSetOf(all)
    const live = all.filter((r) => !r.__archived && !sup.has(r.id))
    const byNew = live.slice().sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))
    const recent = byNew.slice(0, 10)
    const facts = byNew.filter((r) => isLongTerm(r)).slice(0, 8)
    let pending = []
    try {
      const raw = readFileSync(join(root, 'self', 'pending.md'), 'utf8').split('\n')
      /* 2026-11-04 16:5x 修：以前是 `.slice(-4)`——按文件顺序取最后 4 条。
       * 可 pending.md 是「新的写上面」+ 中间插过几次旧班遗留，取尾巴就永远拿到最旧的账，
       * 投影上「没做完的」一直是 v3 的事，这一班真正开着的活反而不露面。
       * 改成按节头里的日期时间排序，取最新那几节里还没勾掉的。 */
      const secs = []
      let cur = { at: 0, items: [] }
      for (const line of raw) {
        if (/^##\s/.test(line)) {
          if (cur.items.length) secs.push(cur)
          const m = line.match(/(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2})[:：](\d[\dx]{0,2}))?/)
          // 节头里的时间常写成「16:1x」这种近似值，x 当 0 算，够排序就行
          const mm = m && m[4] ? String(m[4]).replace(/x/g, '0').padStart(2, '0') : '00'
          cur = { at: m ? Date.parse(`2026-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}T${(m[3] || '00').padStart(2, '0')}:${mm}:00+08:00`) || 0 : 0, items: [] }
          continue
        }
        const t = line.trim()
        if (/^- \[ \]/.test(t)) cur.items.push(t.replace(/^- \[ \]\s*/, '').slice(0, 120))
      }
      if (cur.items.length) secs.push(cur)
      secs.sort((a, b) => b.at - a.at)
      for (const sec of secs) for (const it of sec.items) { if (pending.length < 4) pending.push(it) }
      if (!pending.length) {  // 一节都没解析出来就退回老办法，宁可旧也别空
        pending = raw.map((l) => l.trim()).filter((l) => /^- \[ \]/.test(l)).slice(-4)
          .map((l) => l.replace(/^- \[ \]\s*/, '').slice(0, 120))
      }
    } catch { /* 没有 pending 就算了 */ }
    let mood = { value: 55, word: '', band: { label: '一般' }, stale: false, ageHours: 0 }
    try { const rec = moodStore(); moodFromLife(rec); mood = moodNow(moodCache || rec) } catch { /* 读不到就用默认 */ }
    const md = [
      `# 记忆卡片 · ${shortTime(new Date().toISOString())}`,
      '',
      `此刻：心情「${mood.word || mood.band?.label || '—'}」${Number(mood.value).toFixed(1)}/100（${mood.band?.label || '—'}）${(() => {
        const chTxt = describeChannels(mood.channels)
        const bits = []
        if (chTxt) bits.push(`（${chTxt}）`)
        if (Number.isFinite(Number(mood.arousal))) bits.push(`· 劲头 ${mood.arousal}`)
        if (mood.why) bits.push(`· ${mood.why.slice(0, 30)}`)
        return bits.length ? ` ${bits.join(' ')}` : ''
      })()}${mood.stale ? ` · 这是 ${Math.round(mood.ageHours)} 小时前写的，该重新感受一下了` : ''} · 热记忆 ${live.length} 条 · 归档 ${all.filter((r) => r.__archived).length} 条 · 已被取代 ${all.filter((r) => sup.has(r.id)).length} 条`,
      '',
      '## 最近记下的（新的先看）',
      ...(recent.length ? recent.map((r) => `- ${shortTime(r.ts)} [${r.kind}] ${r.gist}${(r.tags || []).length ? `  #${(r.tags || []).slice(0, 3).join(' #')}` : ''}  \`${r.id}\``) : ['-（还没记过什么）']),
      '',
      '## 长期事实（不会淡）',
      ...(facts.length ? facts.map((r) => `- ${r.gist}${r.factKey ? `（${r.factKey}）` : ''}  \`${r.id}\``) : ['-（还没有标成长期事实的）']),
      '',
      '## 没做完的（pending 最后 4 条）',
      ...(pending.length ? pending.map((t) => `- [ ] ${t}`) : ['-（没有未完成的）']),
      '',
      '> 要细节：`eye_recall`（旧事传 deep=true）。卡片是快照，真相永远在 memory/records.jsonl。',
      '',
    ].join('\n')
    try {
      ensureDir(memoryDir)
      /* ⭐ 2026-11-07 01:5x 主人：「两个会话得了，就是得解决记忆时间感知分裂」——
         飞书和 QQ 现在是两个独立会话，可能同时跑 memory-card 写同一份投影。
         以前直接 writeFileSync，慢的写一半、快的读会读到半个文件。改成先写 tmp 再 rename（原子）。 */
      const writeAtomic = (file, text) => {
        const tmp = `${file}.tmp-${process.pid}`
        try {
          writeFileSync(tmp, text, 'utf8')
          renameSync(tmp, file)
        } catch {
          try { writeFileSync(file, text, 'utf8') } catch { /* ignore */ }
        }
      }
      writeAtomic(join(memoryDir, 'card.md'), md)
      writeAtomic(join(memoryDir, 'projection.md'), buildProjection({ live, all, sup, recent, facts, pending, mood, cue }, 1260, opts))
    } catch { /* 卡片写不了不影响记忆 */ }
    return md
  }

  const writeMemoryCard = (opts = {}) => {
    const result = withMemoryLock(() => renderLegacyMemoryCard(opts))
    return typeof result === 'string' ? result :
      result.code === 'LEGACY_MEMORY_FROZEN' ? '旧记忆卡片已停用。请通过 eye_recall 查共享记忆。\n' :
        '本机记忆暂时不能生成卡片，请稍后重试。\n'
  }

  /* ── 记忆投影（2026-11-01 20:5x，抄 dsh-soul「每轮投影 600 字节」那条）───────
   * 主人 18:10：「找出哪些部分能学习进来，比如优化记忆效率、减少 token」。
   * card.md 是给人看的一屏（3.6k + 索引 4k，每轮两个工具调用）；投影只给下一轮开局：
   * 新规矩 / 长期事实 / 没做完 / 主人刚改过 / 此刻心情，硬上限 1100 字。
   * 它由 buildWakeTask 直接塞进任务消息（变量区），不碰系统提示词前缀、不吃缓存。
   * 要看 id、标签、旧事，再跑 memory-card.mjs 或 eye_recall —— 投影不替代检索。
   */
  const clip = (s, n) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim()
    return t.length > n ? `${t.slice(0, n - 1)}…` : t
  }
  /* ── 同一件事做了几天（抄南竹五期「无聊→换选择」那一刀，2026-11-04 03:xx）────
   * 视频里的机制：反复收到同一种选择，AI 自己会说「这已经构成轻微的扰动」→ 换一个。
   * 我不替自己决定换什么，只把「重复」这件事摆到眼前，一行字，不占别的位置。
   *
   * 判据（先量了真实数据才定的）：拿近 3 天的 gist 按工作类别分桶（部署/视频/评论/系统/学习），
   * 最大桶占比 ≥ 35% 才说一句。实测 11-04 那会儿最大桶只有 21%（部署与服务 60/282），
   * 说明我的日子本来就散——这条现在应该是哑的。宁可哑，也不编一句「你这几天只干了一件事」。
   * 只在真的连续时响；阈值写在这儿，别为了让提示出现去调低它。
   */
  const WORK_BUCKETS = [
    ['部署与服务', /部署|服务|vllm|推理|显存|权重|下载|端口|启动|天数|卡\b/],
    ['视频与画面', /视频|镜|渲染|成片|帧|画面|封面|分镜|立绘|抠像/],
    ['评论与发布', /评论|回复|审核台|发布|动态|私信|充电/],
    ['系统与代码', /插件|代码|记忆|投影|召回|脚本|bug|修|控制台|工坊/],
    ['读书与学习', /读书|学习|读了|书|南竹|拆/],
  ]
  const sameWorkCue = (live, { days = 3, minRecords = 25, share = 0.35 } = {}) => {
    const cut = Date.now() - days * 86400e3
    const rows = (live || []).filter((r) => (Date.parse(r.ts) || 0) >= cut)
    if (rows.length < minRecords) return ''
    const cnt = new Map()
    for (const r of rows) {
      const g = String(r.gist || '')
      for (const [name, re] of WORK_BUCKETS) {
        if (re.test(g)) { cnt.set(name, (cnt.get(name) || 0) + 1); break }
      }
    }
    const top = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0]
    if (!top) return ''
    const [name, n] = top
    if (n / rows.length < share) return ''
    return `最近 ${days} 天记下的里头「${name}」最多（${n}/${rows.length}，${Math.round((n / rows.length) * 100)}%）——可以换一件，也可以接着干`
  }

  const buildProjection = ({ live, all, sup, recent, facts, pending, mood, cue = '' }, maxChars = 1260, opts = null) => {
    let edits = []
    try {
      edits = readFileSync(join(root, 'state', 'console-edits.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } })
        .filter((e) => e && Date.parse(e.at || '') >= Date.now() - 48 * 3600e3)
        .slice(-3).reverse()
    } catch { /* 没有控制台记录就算了 */ }
    const editLine = (e) => {
      const d = new Date(e.at)
      const hh = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
      if (e.kind === 'config') {
        const cs = Array.isArray(e.changes) ? e.changes : []
        if (!cs.length) return `- ${hh} 设置（改了什么没记全）`
        return `- ${hh} 设置 ${cs.slice(0, 2).map((x) => `${x.k}：${x.from}→${x.to}`).join('；')}`
      }
      if (e.kind === 'self') return `- ${hh} 人格 ${e.label || e.id}.md（${e.oldLines}→${e.newLines} 行）`
      const t = {
        'review-round': '审核台 · 抓了一轮', 'review-edit': '审核台 · 改了一条',
        'review-delete': '审核台 · 删了一条', 'review-send': '审核台 · 发了一条', 'review-restore': '审核台 · 恢复了一条',
      }[e.kind]
      return `- ${hh} ${t || '控制台 · 动了一下'}`
    }
    /* 时钟量化到 5 分钟桶（dsh-soul 2.0）：同一桶里重刷投影逐字节相同，不碎 prompt cache。 */
    const bucket = new Date(Math.floor(Date.now() / 300000) * 300000).toISOString()
    /* 有线索就多挑 3 条更早但相关的；没有线索就是原来的「最近 6 条」。 */
    /* 只排除上面真显示出来的最新 3 条：最新 4–10 条如果相关，也该被挑进来。 */
    const cuePicked = cue ? pickByCue(live, cue, 3, new Set(recent.slice(0, 3).map((r) => r.id))) : []
    let grLine = ''
    try { grLine = growthCue(root) } catch { grLine = '' }
    let swLine = ''
    try { swLine = sameWorkCue(live) } catch { swLine = '' }
    /* ── 小屋现场（2026-11-11 07:5x 主人：「专门有一个文件记在虚拟世界的信息。在岸，出海，QQ都会读取最近的一些信息」
     *   「你只要把这个系统和我们原有的系统巧妙的衔接融合好就行」）──
     * 三班开局就在投影里看见她此刻在哪、身上什么数、刚干了什么。读的是 state/world-*.json（和 state/world.md 同源），
     * 只占两行；世界没起来（没这些文件）就整段不出现，不占字数。 */
    const houseLines = (() => {
      /* 场景 id → 人话（2026-11-11 13:5x）：缺 home 那几个历史 id，投影里会写成「在「xiaojingyu-home」」。 */
      const PL = { home: '小屋', xjhome: '小屋', 'xiaojingyu-home': '小屋', 'qianxia-home': '前夏的家',
        park: '公园', 'qianxia-park': '公园', 'qianxia-shop': '小卖部', shop: '小卖部',
        'world-arcade': '电玩城', arcade: '电玩城', 'world-onsen': '汤屋', onsen: '汤屋',
        'world-restaurant': '餐厅', restaurant: '餐厅' }
      const rd = (f) => { try { return JSON.parse(readFileSync(join(root, 'state', f), 'utf8')) } catch { return null } }
      const hs = rd('world-stats.json')
      if (!hs) return []
      const here = rd('world-here.json') || {}
      const t = (iso) => { try { const d = new Date(iso); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}` } catch { return '' } }
      const where = PL[here.scene] || here.scene || ''
      const out = [`小屋 ${t(here.at)}：${where ? `在「${where}」` : '不在屋里'}${here.label ? ' · ' + here.label : ''}`
        + ` · 饱腹${hs.satiety ?? '—'}/水分${hs.hydration ?? '—'}/精力${hs.energy ?? '—'}/开心${hs.joy ?? '—'} · 零花¥${hs.money ?? '—'} · 背包${(hs.bag || []).length}件`]
      /* 旁边有什么（主人 13:2x：「读取虚拟世界的人物状态，和环境」）——只加半行，过期就不写 */
      try {
        const around = rd('world-around.json')
        if (around && Array.isArray(around.objects) && around.objects.length
          && Date.now() - (Date.parse(around.at || '') || 0) < 180000) {
          out.push('  旁边：' + around.objects.slice(0, 6).join('、')
            + (around.exits && around.exits.length ? `｜能去：${around.exits.join('、')}` : ''))
        }
      } catch { /* 没有就算了 */ }
      try {
        const evs = readFileSync(join(root, 'state', 'world-life.jsonl'), 'utf8').trim().split('\n').slice(-2)
          .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
        if (evs.length) out.push('  ' + evs.map((e) => `${t(e.at)} ${e.label || e.cause || e.action || ''}`).join('｜'))
      } catch { /* 没有日志就只有状态那行 */ }
      return out
    })()
    const lines = [
      `<!-- 记忆投影 · ${shortTime(bucket)} · 自动生成，别手改 -->`,
      ...(grLine ? [grLine] : []),
      ...(swLine ? [`- ${swLine}`] : []),
      ...(houseLines.length ? ['', ...houseLines] : []),
      `心情：${mood.word || mood.band?.label || '—'} ${Number(mood.value).toFixed(1)}${(() => {
        const chTxt = describeChannels(mood.channels)
        const bits = []
        if (chTxt) bits.push(`（${chTxt}）`)
        if (Number.isFinite(Number(mood.arousal))) bits.push(`· 劲头 ${mood.arousal}`)
        if (mood.why) bits.push(`· ${clip(mood.why, 28)}`)
        return bits.length ? ` ${bits.join(' ')}` : ''
      })()}${mood.stale ? `（${Math.round(mood.ageHours)}h 前的，该重感受一次）` : ''} · 热记忆 ${live.length} 条 · 已被取代 ${all.filter((r) => sup.has(r.id)).length} 条`,
      '',
      '最近记下的：',
      ...recent.slice(0, 3).map((r) => `- [${r.kind}] ${clip(r.gist, 66)}`),
    ]
    if (cuePicked.length) lines.push('', '和这一句有关（更早的）：', ...cuePicked.map((r) => `- [${r.kind}] ${clip(r.gist, 66)}`))
    // 长期事实里已经在上面出现过的就别重复占字
    const shown = new Set([...recent.slice(0, 3), ...cuePicked].map((r) => r.id))
    /* 2026-11-04 03:3x 主人「我们之前刚刚定的，国内服务器延迟低」——我忘了。
     * 病根：定下来的约定标了 longTerm 也会被别的长期事实挤掉。所以这一栏先用
     * 「近 7 天带 factKey 的口径」（新压旧，1 条），余下的位置再给别的长期事实；
     * 总行数不变，不跟审核台/控制台抢字数。 */
    const keyedFresh = live
      .filter((r) => r.factKey && !shown.has(r.id) && (Date.parse(r.ts) || 0) >= Date.now() - 7 * 86400e3)
      .sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))
      .slice(0, 1)
    const keyedSet = new Set(keyedFresh.map((r) => r.id))
    const freshFacts = [...keyedFresh, ...facts.filter((r) => !shown.has(r.id) && !keyedSet.has(r.id))].slice(0, 3)
    if (freshFacts.length) {
      lines.push('', '长期事实（带键的＝最近定下的口径）：',
        ...freshFacts.map((r) => `- ${clip(r.gist, 58)}${keyedSet.has(r.id) ? `（${r.factKey}）` : ''}`))
    }
    /* 2026-11-03 04:27 主人：「推断我的话语会默认你有哪些记忆，哪些当天做过的事情遇到的事情的记忆」。
     * 投影以前只有「最近 3 条」，一班的开头千头万绪时，今天真做过的事被挤掉就看着像断片。
     * 今天这个 dayKey 里，跳过上面已经露面的，按重要度再按时间挑 3 条 —— 只占 3 行，不抢审核台的位置。 */
    const shownAll = new Set([...recent.slice(0, 3), ...cuePicked, ...freshFacts].map((r) => r.id))
    /* 2026-11-04 16:5x：投影的「今天」里全是教训，唯独没有「今天交出去的货」——坐下时想不起刚发过什么。
     * 给交付类加一点权重（+0.35，不是硬塞）：够高的才挤进来，不抢审核台和控制台的位置。 */
    const shipBoost = (r) => (/交付|成片|投稿|上线|发布|发出了/.test(`${r.gist || ''} ${Array.isArray(r.tags) ? r.tags.join(' ') : ''}`) ? 0.35 : 0)
    const todayPick = live
      .filter((r) => r.day === dayKey() && !shownAll.has(r.id))
      .sort((a, b) => ((Number(b.importance) || 0.5) + shipBoost(b)) - ((Number(a.importance) || 0.5) + shipBoost(a))
        || (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))
      .slice(0, 3)
    if (todayPick.length) lines.push('', '今天做过/遇到的：', ...todayPick.map((r) => `- [${r.kind}] ${clip(r.gist, 64)}`))
    /* 开局投影本身也是「读进上下文」：这一班图上亮的就是投影里出现的这几条。
       （memory-card.mjs 由门房以 WORLD_EYE_SESSION=door 起，宿主里刷新时不记。） */
    try { logActivation([...recent.slice(0, 3), ...cuePicked, ...freshFacts, ...todayPick].map((r) => r.id), 'projection', opts) } catch { /* 不影响投影 */ }
    if (pending.length) lines.push('', '没做完的（全在 self/pending.md）：', ...pending.slice(0, 3).map((t) => `- [ ] ${clip(t, 70)}`))
    /* 2026-11-20 15:07（pending 里那条「投影加一行今天已对主人说过什么」，Duet 的 reported.md）：
     * 以前只能自己 eye_comms 去翻，翻漏了就把同一件事再说一遍。取今天 comms 里最后两条
     * 「我发给主人：」的（排除 [inbound] 转述的主人的话），每条压成「时间 + 前 38 字」，最多两行。 */
    try {
      const said = readFileSync(join(root, 'comms', `${dayKey()}.md`), 'utf8').split('\n')
        .map((l) => l.match(/^-\s*(\d{1,2}:\d{2}):\d{2}\s*\[[^\]]+\]\s*我发给主人：(.+)$/))
        .filter(Boolean)
        .map((m) => ({ at: m[1], text: m[2].trim() }))
        .filter((x) => x.text && !x.text.startsWith('主人说：'))
        .slice(-2)
      if (said.length) lines.push('', '今天已对主人说过（别重复）：', ...said.map((x) => `- ${x.at} ${clip(x.text, 38)}`))
    } catch { /* 今天还没说过话就算了 */ }
    /* 2026-11-03 02:4x 主人：「我如果审核台把评论发了，你能收到消息。及时更新记忆。」
     * 审核台的事件（过审/发出/驳回/失败）进投影，下一班一睁眼就知道，不再拿「待审」当现在。 */
    let revEvents = []
    try {
      revEvents = readFileSync(join(root, 'review', 'events.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } })
        .filter((e) => e && e.id && Date.parse(e.at || '') >= Date.now() - 48 * 3600e3)
        .sort((a, b) => Date.parse(a.at || 0) - Date.parse(b.at || 0))
        .slice(-4)
    } catch { /* 没有审核事件就算了 */ }
    if (revEvents.length) {
      const label = { sent: '已发出', approved: '过了审', rejected: '驳回', failed: '发失败' }
      const line = (e) => {
        const d = new Date(e.at)
        return `- ${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())} ${label[e.kind] || e.kind} ${e.id}`
      }
      lines.push('', '审核台（主人已经动过，按这个更新记忆）：', ...revEvents.map(line))
      if (revEvents.some((e) => e.kind === 'sent')) lines.push('→ 发出去了的别再当待审；去核实有没有回复，并 eye_remember 当下状态')
    }
    if (edits.length) lines.push('', '主人刚在控制台改过（按新值来）：', ...edits.map(editLine))
    // 硬上限：按行累加，超了就丢尾巴，最后再兜一次 slice
    const out = []
    let n = 0
    for (const l of lines) {
      if (n + l.length + 1 > maxChars) break
      out.push(l); n += l.length + 1
    }
    return `${out.join('\n')}\n`
  }

  /* ── 召回 ───────────────────────────────────────────────────────────
   * v2（2026-10-23 18:4x 上线，原型见 scripts/recall-v2.mjs）：
   *   BM25(IDF + 长度归一) → 乘法时间衰减(45 天半衰) → 共用 tag 联想
   *   → 相对截断(低于 top 25% 丢弃) → 硬去重/近重复抑制
   * 老算法保留为 mode:"v1"，一行可回滚。
   */
  const BM25_K1 = 1.2
  const BM25_B = 0.75
  const DECAY_HALF_DAYS = 45
  const RECALL_MIN_RATIO = 0.25

  const tokensOf = (q) => {
    const s = String(q || '').toLowerCase()
    const out = new Set()
    for (const w of s.split(/[^\p{L}\p{N}]+/u)) {
      if (w.length < 2) continue
      // 纯数字 <3 位不当词："22" 会命中 "2026-10-22" 里的日期
      if (/^\d+$/.test(w) && w.length < 3) continue
      out.add(w)
    }
    // 中文没有空格：补二字的滑动窗口，让「记忆库怎么建」也能命中
    const han = [...s.matchAll(/[\u4e00-\u9fa5]{2,}/g)].map((m) => m[0])
    for (const run of han) for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2))
    return [...out]
  }

  /* ── 查询侧的量词扩展（2026-11-01 22:1x）──────────────────────────
   * 「记忆库分几层」按二字切词是 记忆/忆库/分几/几层；记录写的是「四层记忆」，
   * 「几层」和「四层」永远对不上，语义 cos 又不够。这里只补几个最常见的量词说法，
   * 不动分词器本身，也不改记录 —— 老的 tag 索引照样能用。
   */
  const QUERY_EXPANSIONS = [
    [/分几层|几层|多少层/, ['分层', '层级']],
    [/多少人|几人|多少个人/, ['人数']],
    [/几条|多少条/, ['条数']],
    [/几个|多少个/, ['个数']],
    [/多少天|几天/, ['天数']],
    [/多少字|几个字/, ['字数']],
    [/多少次|几次/, ['次数']],
  ]
  const expandQueryTokens = (q, base) => {
    const out = new Set(base)
    for (const [re, adds] of QUERY_EXPANSIONS) if (re.test(q)) for (const a of adds) out.add(a)
    return [...out]
  }

  const normGist = (t) => String(t || '').toLowerCase().replace(/\s+/g, '').replace(/[，。！？、；：""''（）【】]/g, '')
  const jaccardOf = (a, b) => {
    const A = new Set(a); const Bs = new Set(b)
    let inter = 0
    for (const x of A) if (Bs.has(x)) inter += 1
    return inter / Math.max(1, A.size + Bs.size - inter)
  }
  // 乘法衰减：新的 ×1，45 天 ×0.5，不归零（永久设定不会消失）
  const timeDecay = (ageDays) => 0.5 + 0.5 * Math.exp(-Math.max(0, ageDays) / DECAY_HALF_DAYS)

  /* ── 衰减分档（2026-11-01 22:2x，借 SeekMemory strength.py 的 shape/salience 因子）──
   * 以前所有记忆一个 45 天半衰：长期事实和闲聊一个速度，冷的设定会被无关的新条目挤下去。
   * 现在：longTerm 不衰减（规则/约定那一档，shape=rule）；其余按 importance 在 27–63 天之间
   * （0.6–1.4 × 45），重要的慢一点。仍不归零 —— 旧条目只是排后面，永远还能被捞到。
   */
  const halfLifeOf = (r) => {
    if (!r) return DECAY_HALF_DAYS
    if (isLongTerm(r)) return 36500
    const imp = Number.isFinite(Number(r.importance)) ? Number(r.importance) : 0.5
    return DECAY_HALF_DAYS * (0.6 + 0.8 * Math.max(0, Math.min(1, imp)))
  }
  const timeDecayOf = (ageDays, r) => (r && isLongTerm(r)
    ? 1
    : 0.5 + 0.5 * Math.exp(-Math.max(0, ageDays) / halfLifeOf(r)))

  /* ── 召回命中账本（2026-11-01 22:2x，借 SeekMemory 的 activation / reinforce）──
   * 以前只有写入时间，没有「这条被用过几次」。真正被回捞过的记忆更容易再被回捞，
   * 30 分钟内重复命中不计数（SeekMemory 的 hit cooldown），并轻微降权防同一批霸屏。
   * 状态单独一个文件，坏了就退回空表，不影响召回。
   */
  // 放 state/ 不放 memory/：这是运行态派生账本，不该跟着记忆一起同步到别的设备
  const recallHitsFile = join(root, 'state', 'recall-hits.json')
  let recallHitsCache = { at: 0, data: {} }
  const recallHits = () => {
    if (Date.now() - recallHitsCache.at < 60_000) return recallHitsCache.data
    let data = {}
    try {
      const parsed = JSON.parse(readFileSync(recallHitsFile, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
    } catch { data = {} }
    recallHitsCache = { at: Date.now(), data }
    return data
  }
  const bumpRecallHits = (ids) => {
    const data = recallHits()
    const now = Date.now()
    for (const id of ids || []) {
      if (!id) continue
      const cur = data[id] && typeof data[id] === 'object' ? data[id] : { n: 0, last: '' }
      const last = Date.parse(cur.last || '') || 0
      if (last && now - last < 30 * 60_000) continue
      data[id] = { n: (Number(cur.n) || 0) + 1, last: new Date(now).toISOString() }
    }
    recallHitsCache = { at: now, data }
    try { ensureDir(join(root, 'state')); writeFileSync(recallHitsFile, JSON.stringify(data), 'utf8') } catch { /* 记不上不影响召回 */ }
  }
  /* ── 会话激活账本（2026-11-03 04:3x 主人：「当前运行的会话包括出海和在岸。
   *    当前激活了哪些记忆信息节点，可以在图中显示激活。」）────────────────────
   * 和 recall-hits 不一样：那个记「这条被回捞过几次」（长期热度），这个记
   * **哪一班、哪一次召回/写入/开局投影**把它读进过上下文（当下激活）。
   * 一行一条 {at,id,session,sid,src}；只会被图读，不参与召回排序。
   */
  const activationFile = join(root, 'state', 'memory-activation.jsonl')
  /* override：宿主进程替别的会话刷投影时用（唤醒前那条路 —— 宿主要起的那一轮还没 spawn，
   * 它自己进程里没有 WORLD_EYE_SESSION，不显式传就一条都记不上，出海蓝环永远不亮）。 */
  const sessionKind = (override = null) => {
    const o = String(override?.session || '').trim()
    if (o === 'door' || o === 'wake') return o
    const w = String(process.env.WORLD_EYE_SESSION || process.env.DSH_WORLD_EYE_WAKE || '').trim()
    if (!w) return ''
    return w === 'door' ? 'door' : 'wake'
  }
  const sessionIdOf = (kind = '', override = null) => {
    const osid = String(override?.sid || '').trim()
    if (osid) return osid
    const envId = String(process.env.DSH_WORLD_EYE_SESSION_ID || process.env.WORLD_EYE_SESSION_ID || '').trim()
    if (envId) return envId
    try {
      if (kind === 'door') {
        const a = JSON.parse(readFileSync(join(homedir(), '.dsh', 'world-eye-door', 'door-activity.json'), 'utf8'))
        return String(a.startedAt || '')
      }
      if (kind === 'wake') {
        const st = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'))
        const run = [...(st.wakes || [])].reverse().find((w2) => w2 && w2.status === 'running')
        return String(run?.ts || '')
      }
    } catch { /* 读不到就当没有 sid，图那边按时间窗兜底 */ }
    return ''
  }
  const logActivation = (ids = [], src = '', override = null) => {
    const kind = sessionKind(override)
    if (!kind || !ids.length) return
    try {
      ensureDir(join(root, 'state'))
      const sid = sessionIdOf(kind, override)
      const at = new Date().toISOString()
      const rows = [...new Set(ids.filter(Boolean))].map((id) => JSON.stringify({ at, id, session: kind, sid, src })).join('\n')
      appendFileSync(activationFile, `${rows}\n`, 'utf8')
      /* 文件别长成第二个记忆库：超过 ~2.5MB 就只留最后 6000 行（图只看当下，历史不要）。 */
      try {
        if (statSync(activationFile).size > 2_500_000) {
          const keep = readFileSync(activationFile, 'utf8').split('\n').filter(Boolean).slice(-6000).join('\n')
          writeFileSync(activationFile, `${keep}\n`, 'utf8')
        }
      } catch { /* 瘦身失败不影响记 */ }
    } catch { /* 记不上不影响主流程 */ }
  }
  // 确定性 0–1：同一输入永远同一值（探索位用，不能每轮随机到不同人）
  const hash01 = (s) => {
    let h = 2166136261
    for (const ch of String(s || '')) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) }
    return ((h >>> 0) % 10000) / 10000
  }

  /* ── 召回第二路：本地 embedding（2026-10-24 12:4x 接进 eye_recall）────────
   * BM25 只能找「字面命中」：查「记忆怎么才稳」不会命中只写了「分层 / 权重」的条目。
   * 把 memory-embed.mjs 建好的向量接进来：cos 与 BM25 归一后按 0.6/0.4 混合，
   * 再乘同一个时间衰减。Ollama 不在、没有向量文件、curl 超时 —— 一律静默退回纯 BM25。
   * 关掉：WORLD_EYE_SEMANTIC=0（或 recall 传 semantic:false）。
   */
  const SEM_OLLAMA = process.env.OLLAMA_URL || 'http://127.0.0.1:11434'
  const SEM_MODEL = process.env.EMBED_MODEL || 'qwen3-embedding:0.6b'
  let semCache = { mtime: 0, at: 0, vecs: new Map() }
  const semVectors = () => {
    if (process.env.WORLD_EYE_SEMANTIC === '0') return null
    const f = join(memoryDir, 'embeddings.jsonl')
    let mtime = 0
    try { mtime = statSync(f).mtimeMs } catch { return null }
    if (semCache.mtime === mtime && Date.now() - semCache.at < 5 * 60_000) return semCache.vecs
    const vecs = new Map()
    try {
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try { const r = JSON.parse(line); if (r?.id && Array.isArray(r.v)) vecs.set(r.id, r.v) } catch { /* 坏行跳过 */ }
      }
    } catch { return null }
    semCache = { mtime, at: Date.now(), vecs }
    return vecs
  }
  const cosineOf = (a, b) => {
    let dot = 0, na = 0, nb = 0
    const n = Math.min(a.length, b.length)
    for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
    return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0
  }
  // 同步 HTTP：recall 是同步函数，不能 await；本地 Ollama 一次 ~40ms，3 秒超时兜底。
  const queryVector = (text) => {
    try {
      const out = execFileSync('curl', ['-sS', '--max-time', '3', '-X', 'POST', `${SEM_OLLAMA}/api/embed`,
        '-H', 'Content-Type: application/json',
        '-d', JSON.stringify({ model: SEM_MODEL, input: String(text).slice(0, 800) })], { encoding: 'utf8', timeout: 4000 })
      const v = JSON.parse(out)?.embeddings?.[0]
      return Array.isArray(v) ? v : null
    } catch { return null }
  }
  const COS_FLOOR = 0.42   // 低于这个的 cos 当噪声，不给分
  const COS_TOP = 0.82     // 到这个就算满分语义命中

  /* ── 召回第三路：SQLite FTS5（2026-10-24 19:3x 接进 recall v3）──────────
   * 索引是 scripts/build-index.mjs 建的派生层（memory/index.sqlite），删了能重建，不是事实源。
   * 这里只在「records.jsonl 比索引新」时补一次增量（~4ms），并节流 60s；
   * 拿不到 node:sqlite / 索引坏了 / 没装索引 —— 一律返回 null，v3 自然退化成两路，不报错。
   * 关掉：WORLD_EYE_FTS=0。
   */
  let ftsState = { checkedAt: 0 }
  const ftsCandidates = (query, limit = 60) => {
    if (process.env.WORLD_EYE_FTS === '0') return null
    try {
      const dbFile = join(memoryDir, 'index.sqlite')
      let dbMtime = 0, recMtime = 0
      try { dbMtime = statSync(dbFile).mtimeMs } catch { dbMtime = 0 }
      try { recMtime = statSync(join(memoryDir, 'records.jsonl')).mtimeMs } catch { recMtime = 0 }
      if ((!dbMtime || recMtime > dbMtime + 1000) && Date.now() - ftsState.checkedAt > 60_000) {
        ftsState.checkedAt = Date.now()
        try { buildIndex() } catch { /* 索引补不上就先不用它 */ }
      }
      return searchIndex(query, { limit })
    } catch { return null }
  }

  const recall = (query = '', { tag = '', kind = '', limit = 8, days = 0, before = '', after = '', mode = '', minRatio = RECALL_MIN_RATIO, semantic = true, deep = false, learn = true, explore = true, card = false, tune = {} } = {}, confirmed = null) => {
    if (readOnlyRanker && !confirmed) throw new Error('A confirmed memory snapshot is required')
    if (!confirmed && !legacyMemoryReadable(root)) return { ok: false, code: 'SHARED_RECALL_UNAVAILABLE', records: [] }
    if (confirmed) {
      mode = 'v4'
      semantic = learn = explore = false
    }
    // 显式传 mode 的（评测/对照/回退）优先；没传的走配置，默认 v4。
    mode = mode || String(cfg().memory?.recallMode || 'v2')
    const all = confirmed?.records ?? memoryRecords()
    const rankHits = () => confirmed ? null : recallHits()
    const hot = all.filter((r) => !r.__archived)
    // ⭐ 2026-10-26：归档默认不进上下文（主人要的「遗忘 = 归档」）。
    //    deep:true 才把归档一起搜 —— 想翻旧事的时候用；结果里带 archived 标记。
    let pool = deep ? all : hot
    const since = days > 0 ? Date.now() - days * 86400_000 : 0
    /* 2026-11-10 19:3x 主人：「30 天以上的也要能找到，要给一个找到的路径」。
     * 旧账路径 = 显式时间窗：before / after 接受 'YYYY-MM-DD'，或「多少天前」的数字
     * （before=30 表示 30 天以前；after=60 表示 60 天以前之后，即近 60 天）。
     * 给了窗就默认关掉强度衰减（tune.strength=false）——不然还是拿新账的尺子排旧账，
     * 给了窗也翻不回来。要精细对照可显式传 tune.strength。 */
    const timeArgTs = (v) => {
      if (v === '' || v == null) return 0
      const str = String(v).trim()
      if (!str) return 0
      if (!/^\d{4}-\d{2}-\d{2}/.test(str)) {
        const n = Number(str)
        if (Number.isFinite(n)) return Date.now() - n * 86400_000
      }
      const t = Date.parse(str)
      return Number.isFinite(t) ? t : 0
    }
    const beforeTs = timeArgTs(before)
    const afterTs = timeArgTs(after)
    if ((beforeTs || afterTs) && tune.strength === undefined) tune = { ...tune, strength: false }
    // ⭐ 2026-10-26：被取代的旧事实默认**不再顶到前面**（鱼的记忆源码里那条 1.0.7 的教训：
    //    「过时的信息会一直当成现在的事实注进去」）。deep:true 时保留，方便翻旧账。
    const supersededAll = confirmed?.superseded ?? supersededSetOf(all)
    const supersededHidden = deep ? 0 : pool.filter((r) => supersededAll.has(r.id)).length
    if (!deep) pool = pool.filter((r) => !supersededAll.has(r.id))
    if (beforeTs || afterTs) {
      pool = pool.filter((r) => {
        const t = Date.parse(r.ts) || 0
        if (beforeTs && t >= beforeTs) return false
        if (afterTs && t < afterTs) return false
        return true
      })
    }
    // 旧记录的 tag 没改过（247 个写法）。查询侧做归一 + 前后缀（差 ≤2 字）兜底，
    // 所以查「记忆」也能捞到 记忆库/记忆系统/会话记忆；不依赖历史被重写。
    const wantTag = tagKey(tag)
    const tagHit = (r) => {
      if (!tag) return true
      return (r.tags || []).some((raw) => {
        const k = tagKey(raw)
        if (!k) return false
        if (k === wantTag) return true
        if (wantTag.length < 2 || k.length < 2) return false
        const short = k.length <= wantTag.length ? k : wantTag
        const long = k.length <= wantTag.length ? wantTag : k
        return long.length - short.length <= 2 && (long.startsWith(short) || long.endsWith(short))
      })
    }
    const rows = pool.filter((r) => {
      if (kind && r.kind !== kind) return false
      if (tag && !tagHit(r)) return false
      const ts = Date.parse(r.ts) || 0
      return !(since && ts < since)
    })
    let toks = tokensOf(query)
    if (mode === 'v4' && tune.expand !== false) toks = expandQueryTokens(query, toks)
    const cap = Math.max(1, Math.min(limit, 50))

    if (mode === 'v1') {
      const scored = []
      for (const r of rows) {
        const hay = `${r.gist} ${r.detail} ${r.why} ${(r.tags || []).join(' ')} ${r.title}`.toLowerCase()
        let score = 0
        for (const t of toks) if (hay.includes(t)) score += t.length >= 3 ? 2 : 1
        if (!toks.length) score = 0.5
        const ageDays = (Date.now() - (Date.parse(r.ts) || 0)) / 86400_000
        score += Math.max(0, 1 - ageDays / 90) * 1.5
        if (score > 0) scored.push({ score, r })
      }
      scored.sort((a, b) => b.score - a.score)
      const top = scored.slice(0, cap).map((x) => x.r)
      const corrected = new Set(top.filter((r) => r.supersedes).map((r) => r.supersedes))
      return {
        query, mode: 'v1', total: pool.length, archivedTotal: all.length - hot.length, returned: top.length,
        records: top.map((r) => ({ ...r, superseded: corrected.has(r.id) })),
      }
    }

    /* ── 分层预筛（2026-11-09 23:4x，主人「按你的想法优化」）─────────────────
     * 省的是「先算谁对得上」这道工序：全库 1300+ 条，每条都要切词建 tf、算 BM25。
     * 先取四摞：长期事实、最近活跃（默认 240 天）、被真回捞过的、以及字面就含查询词
     * 的（gist/tags/why/title/detail 一起看，用 includes 判，是 token 相等的超集，不会漏）。
     * 不够 MIN_CAND 条就按时间补足。**这不是过滤器**：候选里一条字面命中都没有时，
     * 自动退回全库扫一遍（recallMeta.tiered.escalated），翻旧账那条路不堵。
     * 关掉：recall 传 tune.tiered=false（bench 对照用）。
     */
    let scanRows = rows
    let tiered = null
    if (mode !== 'v1' && tune.tiered !== false) {
      const MIN_CAND = Math.max(50, Number(tune.tieredMin) || 350)
      const TIER_DAYS = Math.max(1, Number(tune.tieredDays) || 240)
      if (rows.length > MIN_CAND * 1.2) {
        const hitsTable = rankHits()
        const cut = Date.now() - TIER_DAYS * 86400_000
        const keep = []
        const rest = []
        for (const r of rows) {
          const ts = Date.parse(r.ts) || 0
          /* 2026-11-10 P0-2：入场券只看状态 + 时间，不看排序信号。
           * 旧写法 `hits>0` 是「被回捞过」——那是个排序信号，而且没有时间上限（三年前捞过一次，
           * 今天还保送候选）。改成「最近一次被回捞在窗口内」，和归档、召回用同一个活跃口径。 */
          const lastUsed = Date.parse(hitsTable?.[r.id]?.last || '') || 0
          let ok = Boolean(r.longTerm) || Boolean(r.pinned) || lastUsed >= cut || ts >= cut
          if (!ok && toks.length) {
            const hay = `${r.gist || ''} ${(r.tags || []).join(' ')} ${r.why || ''} ${r.title || ''} ${r.detail || ''}`.toLowerCase()
            ok = toks.some((t) => hay.includes(t))
          }
          if (ok) keep.push(r); else rest.push(r)
        }
        if (keep.length < MIN_CAND) {
          rest.sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0))
          keep.push(...rest.slice(0, MIN_CAND - keep.length))
        }
        if (keep.length < rows.length) {
          tiered = { scanned: rows.length, candidates: keep.length, minCand: MIN_CAND, days: TIER_DAYS }
          scanRows = keep
        }
      }
    }

    // 字段加权词频：gist 3 / tags 2 / why 2 / title 1 / detail 1
    const docs = scanRows.map((r) => {
      const tf = new Map()
      const add = (text, w) => { for (const t of tokensOf(text)) tf.set(t, (tf.get(t) || 0) + w) }
      add(r.gist, 3); add((r.tags || []).join(' '), 2); add(r.why, 2); add(r.title, 1); add(r.detail, 1)
      let len = 0
      for (const v of tf.values()) len += v
      return { r, tf, len }
    })
    if (!docs.length) return { query, mode: mode === 'v4' ? 'v4' : mode === 'v3' ? 'v3' : 'v2', deep: Boolean(deep), total: pool.length, archivedTotal: all.length - hot.length, returned: 0, records: [], note: ZERO_HIT_NOTE }

    const avgLen = docs.reduce((a, d) => a + d.len, 0) / docs.length || 1
    const df = new Map()
    for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1)
    const N = docs.length
    const idf = (t) => Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5))

    if (!toks.length) {
      const top = docs.slice().sort((a, b) => (Date.parse(b.r.ts) || 0) - (Date.parse(a.r.ts) || 0)).slice(0, cap)
      return { query, mode: mode === 'v4' ? 'v4' : mode === 'v3' ? 'v3' : 'v2', deep: Boolean(deep), total: pool.length, archivedTotal: all.length - hot.length, returned: top.length, records: top.map((d) => ({ ...d.r })) }
    }

    const now = Date.now()
    // ── 第二路：向量（拿不到就 qv=null，整段退回纯 BM25，不报错）──
    let qv = null
    let vecs = null
    if (semantic) {
      vecs = semVectors()
      if (vecs && vecs.size) qv = queryVector(query)
    }

    const bm25Rows = docs.map((d) => {
      let base = 0
      for (const t of toks) {
        const f = d.tf.get(t) || 0
        if (!f) continue
        base += idf(t) * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * d.len) / avgLen)))
      }
      const hit = toks.filter((t) => d.tf.has(t))
      const age = (now - (Date.parse(d.r.ts) || 0)) / 86400_000
      return { r: d.r, base, hit, age }
    })
    /* 预筛兜底：候选里字面命中少于 2 条时，可能是「词只出现在很久以前/冷门那条里」，
     * 直接退回全库重算一次（只可能发生在预筛生效的那一小部分查询上）。
     * 语义那条路也一起回到全库，不然向量召回会被候选集砍掉。 */
    if (tiered && bm25Rows.filter((x) => x.base > 0).length < 2) {
      const res = recall(query, { tag, kind, limit, days, before, after, mode, semantic, deep, learn, explore, card, tune: { ...tune, tiered: false } }, confirmed)
      if (res?.recallMeta?.tiered) res.recallMeta.tiered.escalated = true
      return res
    }
    let scored
    let extra = {}
    if (mode === 'v3') {
      // ── v3：RRF 融合三路（BM25 / 向量 / FTS5）──────────────────────────
      // RRF 只用名次不用分数：BM25 的分数量纲和 cos 完全不同，硬加权总要调参；
      // 名次融合对「某一路突然很强」更稳。k=60 是常用值，别乱动。
      const K = 60
      const lists = []
      const cosOf = new Map()
      const bm = bm25Rows.filter((x) => x.base > 0).sort((a, b) => b.base - a.base).slice(0, 60)
      if (bm.length) lists.push(bm.map((x) => x.r.id))
      if (qv) {
        for (const d of docs) {
          const v = vecs.get(d.r.id)
          if (!v) continue
          const c = cosineOf(qv, v)
          if (c > COS_FLOOR) cosOf.set(d.r.id, c)
        }
        lists.push([...cosOf.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([id]) => id))
      }
      let ftsHits = null
      try { ftsHits = ftsCandidates(query, 60) } catch { ftsHits = null }
      if (ftsHits && ftsHits.length) lists.push(ftsHits.map((h) => h.id))
      const rrf = new Map()
      for (const list of lists) list.forEach((id, i) => rrf.set(id, (rrf.get(id) || 0) + 1 / (K + i + 1)))
      const denom = Math.max(1e-9, lists.length / (K + 1))
      scored = docs.map((d) => {
        const age = (now - (Date.parse(d.r.ts) || 0)) / 86400_000
        return { r: d.r, base: 0, hit: [], age, cos: cosOf.get(d.r.id) || 0, score: ((rrf.get(d.r.id) || 0) / denom) * timeDecayOf(age, d.r) }
      }).filter((x) => x.score > 0)
      extra = { rrf: { lists: lists.length, fts: ftsHits ? ftsHits.length : null } }
    } else {
      const maxBase = bm25Rows.reduce((m, x) => Math.max(m, x.base), 0) || 1
      // v4：留存改用 memory-rank 的 exp(-t/S)（SeekMemory strength 的本土化），
      // 旧记录缺 importance/emotion/longTerm 字段时在纯函数里走默认值，不迁移数据。
      const hitsForRank = mode === 'v4' ? rankHits() : null
      /* 复习制（2026-11-10 19:1x 主人问：「38 天以外但被用了很多次」怎么办）。
       * tune.ageFrom='lastUsed'：年龄从「上次被回捞」算，不按出生日 —— 想一次就记一次。
       * 闸：90 天内没再碰到，退回按出生日算，免得一条老条被偶然捞一次就赖着不老。
       * 默认还是出生日；这一支只给 bench 对照，没拍板不上线。 */
      const lastUsedAge = (r, age) => {
        if (tune.ageFrom !== 'lastUsed') return age
        const last = Date.parse(hitsForRank?.[r.id]?.last || '') || 0
        if (!last) return age
        const gap = (Date.now() - last) / 86400_000
        if (gap > 90) return age
        const ts = Date.parse(r.ts) || 0
        return (Date.now() - Math.max(ts, last)) / 86400_000
      }
      const decayOf = mode === 'v4' && tune.strength !== false
        ? (age, r) => retentionOf(r, { ageDays: lastUsedAge(r, age), hits: hitsForRank?.[r.id]?.n || 0 })
        : timeDecayOf
      scored = bm25Rows.map((x) => {
        const v = qv ? vecs.get(x.r.id) : null
        const cos = v ? cosineOf(qv, v) : 0
        const cosN = cos > COS_FLOOR ? Math.min(1, (cos - COS_FLOOR) / (COS_TOP - COS_FLOOR)) : 0
        const baseN = x.base / maxBase
        const blended = qv ? 0.6 * baseN + 0.4 * cosN : baseN
        return { ...x, cos, baseN, score: blended * decayOf(x.age, x.r) }
      }).filter((x) => x.base > 0 || (x.cos > COS_FLOOR && x.score > 0.12))
    }

    // 重要度/情绪：只做温和的排序加成（0.85–1.05），不改变「谁能进来」——
    // 这是从鱼的记忆搬来的分工：证据决定进不进，鲜活度/重要度只管先后。
    /* tune.impBonus=false 只给 bench 做消融用（2026-11-10 18:4x）：重要度/情绪已经在
     * strengthOf 的 salience/emotionFactor 里算过一次，这里是第二次。关掉看会不会掉分，
     * 不掉就说明这一刀是冗余的。默认开，线上行为不变。
     * ── 2026-11-10 21:0x 回滚（P0-2 重要度只算一次：验收没过）──────────────────
     * 试过的版本：删掉衰减里的 imp（ignoreImportance）+ 这处乘数改成加性 +0.08×imp。
     * 结果 bench n=50（确定性采样）稳定掉一条 top1：hit@1 84%→82%、MRR 0.8654→0.8557，
     * 连跑两遍同数（噪声排除）；impWeight 0.10 / 0.12 两档也一样（0.8554），拉不回 0.8654。
     * 验收线是「hit@8 与 MRR 不降」，所以按验收要求回滚这处公式，保留 P0-2 里与排序无关的
     * 两处改动（归档按状态、tiered 入场券按最近活跃）。
     * 证据：memory/bench/2026-11-10-p0-2-{before,w010,w012,rb-full}.json —— rb-full 与 before
     * 逐条一致（50 条名次全同）。 */
    if (tune.impBonus !== false) {
      for (const x of scored) {
        const imp = Number.isFinite(Number(x.r.importance)) ? Number(x.r.importance) : 0.5
        const emo = Number.isFinite(Number(x.r.emotion)) ? Math.abs(Number(x.r.emotion)) : 0
        x.score *= 0.85 + 0.15 * imp + 0.05 * emo
      }
    }

    /* 压缩降权（天魂 v2 P0，2026-11-10 14:0x）──────────────────────────
     * 真遗忘 = 降权，不是搬库：被压进粗条的旧记录打 compressedInto 指针，这里只乘一个系数，
     * 数据一字节不删。字面强命中的（baseN ≥ 0.6）不压 —— 用户明摆着在问这件事，
     * 不能被「它已经被压过了」挡住。deep:true 时还原原名次（翻旧账那条路不堵）。
     * tune.compress=false 可整层关掉（验证「每层都能单独关」）。
     * tune.simCompressedIds：只给 bench 用，不改文件就能试「如果这些都压了会怎样」。 */
    if (mode === 'v4' && tune.compress !== false && !deep) {
      const pen = Number.isFinite(Number(tune.compressPenalty)) ? Number(tune.compressPenalty) : 0.3
      const sim = tune.simCompressedIds instanceof Set ? tune.simCompressedIds : null
      for (const x of scored) {
        const marked = Boolean(x.r.compressedInto) || Boolean(sim && sim.has(x.r.id))
        if (!marked) continue
        // 字面强命中豁免（tune.compressStrong=false 可关掉，bench 测最坏情况用；
        // tune.compressFloor 可调门槛，默认 0.6）
        const floor = Number.isFinite(Number(tune.compressFloor)) ? Number(tune.compressFloor) : 0.6
        if (tune.compressStrong !== false && Number(x.baseN) >= floor) continue
        x.score *= pen
      }
    }

    /* 来源可信度（2026-11-06）：我推出来的不能和亲历的同权。
     * witnessed / unknown 不动；relayed（转述）轻降；inferred（推断）重降到 0.78。
     * 只动先后、不动「谁能进来」，和上面重要度/情绪同一分工。 */
    if (tune.evidence !== false) {
      for (const x of scored) {
        const ev = x.r.evidence
        if (ev === 'inferred') x.score *= 0.78
        else if (ev === 'relayed') x.score *= 0.92
      }
    }

    // 命中次数：被真回捞过的更容易再上榜（最多 ×1.3）；30 分钟内刚用过 ×0.92 让位给别的。
    // 不改「谁能进来」，只动先后 —— 和上面重要度/情绪同一条分工。
    /* 2026-11-10 19:1x 主人拍板「按你的想法来」：回捞次数的二次加成**默认关**。
     * 依据：scripts/memory-ablation.mjs n=50 实测，关掉 hit@8 88%→92%、hit@1 76→84、MRR 0.804→0.866；
     * 逐条看变好 6 条、变差 1 条，变好的几乎都没被回捞过，变差的那条被回捞 4 次。
     * 它在 strengthOf 的衰减半衰期里已经算过一次，这一刀是第二次、而且是 popularity bias。
     * 试一周看真实召回；要回退只需把 tune.hitBonus 传 true，或把这行改回 `!== false`。
     * 局限：bench 量不到「常用的该不该优先」，所以这是一周的观察，不是永久判决。 */
    if (tune.hitBonus === true) {
      const hits = rankHits()
      const nowHits = Date.now()
      for (const x of scored) {
        const h = hits[x.r.id]
        if (!h) continue
        const n = Math.min(5, Number(h.n) || 0)
        const last = Date.parse(h.last || '') || 0
        x.score *= (1 + 0.06 * n) * (last && nowHits - last < 30 * 60_000 ? 0.92 : 1)
      }
    }

    /* ── v4 的两条查询意图微调（2026-11-01 22:1x）──────────────────────
     * ① 问「多少/几条/上限」时，摘要里真有数字的记录更可能是答案；
     *    只 ×1.10，不是硬过滤 —— 答案不在库里时也不能把别的全踢掉。
     * ② 问「现在/最新」时，给新鲜记录一点加成（7 天半衰，最多 ×1.15）。
     * 都只动排序，不动「谁能进来」；v2/v3 不受影响。
     */
    if (mode === 'v4') {
      const askNum = tune.numeric !== false && wantsNumber(query)
      const askState = tune.state !== false && isStateQuery(query)
      for (const x of scored) {
        if (askNum && hasAnswerNumber(x.r)) x.score *= 1.10
        if (askState) x.score *= 1 + 0.15 * freshnessOf(x.age, 7)
      }
    }

    // Associate：命中记录里出现过的 tag，给共用同 tag 的邻居加一点（归一后的分制，封顶 0.12）
    const hitTags = new Set()
    for (const x of scored) for (const t of x.r.tags || []) if (t) hitTags.add(t)
    for (const x of scored) {
      const own = (x.r.tags || []).filter((t) => hitTags.has(t)).length
      if (own > 0) x.score += Math.min(0.12, own * 0.03) * timeDecayOf(x.age, x.r)
    }

    // v4：同分时新的排前面。旧代码靠 Array.sort 的稳定性，同分保留写入顺序——
    // 同一件事的更新版可能排在旧版后面。用 ts 倒序做 tie-break，再加 id 保证确定性。
    if (mode === 'v4' && tune.tie !== false) {
      scored.sort((a, b) => b.score - a.score
        || (Date.parse(b.r.ts) || 0) - (Date.parse(a.r.ts) || 0)
        || String(a.r.id).localeCompare(String(b.r.id)))
    } else {
      scored.sort((a, b) => b.score - a.score)
    }
    const best = scored.length ? scored[0].score : 0
    /* ── 两段式检索（2026-11-04 05:0x，主人「还有插件优化呢」＋ 从 fish 那个项目偷的一刀）──
     * 严格档 = 现在的相对截断（top × minRatio）。严格档一条都不剩，说明库里只有勉强沾边的，
     * 旧代码这里直接返回空 —— 我就把它当「没记过」。现在放宽到 score>0 捞几条，
     * 但 meta.fallback=true 如实写出来：这是「像」，不是「是」。
     * 有命中时行为一个字都不改（bench 对齐）。 */
    const strictCost = Math.max(0, Math.min(1, minRatio))
    // 第一段：有字面命中（BM25 base>0）的那些，按现在的相对截断取。
    const keywordHits = scored.filter((x) => (x.base || 0) > 0)
    const keywordBest = keywordHits.length ? keywordHits[0].score : 0
    let kept = keywordHits.filter((x) => x.score >= keywordBest * strictCost)
    let fallback = null
    if (!kept.length) {
      // 第二段：字面一条都没命中 → 退回纯语义（原本也在候选里），并如实标 fallback。
      kept = scored.filter((x) => x.score > 0).slice(0, Math.max(cap, 8))
      fallback = { used: true, reason: '关键词零命中，退回语义相似', strictMinRatio: strictCost }
    }

    /* 同簇槽位（2026-11-10 20:0x，主人问「索引条能不能在保持召回的情况下省 token」）。
     * 两个挡位（bench 对照用，默认都关）：
     *   'one'       一簇一槽，索引条优先当代表；
     *   'dropIndex' 原条在的时候把索引条撤掉（索引只是导航，同一件事别讲两遍）。 */
    const clusterSlot = tune.clusterSlot === true ? 'one' : tune.clusterSlot === 'dropIndex' ? 'dropIndex' : ''
    const clusterOf = new Map()
    if (clusterSlot) {
      for (const r of all) {
        if (r.consolidation !== 'dream') continue
        clusterOf.set(r.id, r.id)
        for (const oid of String(r.consolidatedFrom || '').split(',').map((s) => s.trim()).filter(Boolean)) {
          if (!clusterOf.has(oid)) clusterOf.set(oid, r.id)
        }
      }
    }
    // dropIndex：kept 里已经有该簇的任何原条 → 索引条让位
    const clustersWithMember = new Set()
    if (clusterSlot === 'dropIndex') {
      for (const x of kept) {
        const ck = clusterOf.get(x.r.id)
        if (ck && ck !== x.r.id) clustersWithMember.add(ck)
      }
    }
    const usedCluster = new Set()
    const out = []
    for (const x of kept) {
      let pick = x
      if (clusterSlot === 'one') {
        const ck = clusterOf.get(x.r.id)
        if (ck) {
          if (usedCluster.has(ck)) continue
          usedCluster.add(ck)
          const idx = kept.find((y) => y.r.id === ck)
          if (idx) pick = idx
        }
      } else if (clusterSlot === 'dropIndex') {
        if (x.r.consolidation === 'dream' && clustersWithMember.has(x.r.id)) continue
      }
      const dup = out.find((y) => normGist(y.r.gist) === normGist(pick.r.gist)
        || jaccardOf(tokensOf(y.r.gist), tokensOf(pick.r.gist)) > 0.85)
      if (dup) continue
      out.push(pick)
      if (out.length >= cap) break
    }
    // 探索位（借 SeekMemory select 的 explore=0.1）：按「query+日期」确定性采样，
    // 大约每十条查询里有一条把末位换成榜外候选 —— 防止总是那几条把库固化。
    // 候选不够、结果太少时不换，宁可不动。
    if (explore && out.length >= Math.min(3, cap) && kept.length > out.length) {
      const day = dayKey()
      if (hash01(`${query}|${day}`) < 0.1) {
        const alt = kept.slice(out.length, out.length + 8)
        const pick = alt[Math.floor(hash01(`${query}|${day}|pick`) * alt.length) % alt.length]
        if (pick && !out.some((y) => y.r.id === pick.r.id)) out[out.length - 1] = pick
      }
    }
    if (learn) {
      try { bumpRecallHits(out.map((x) => x.r.id)) } catch { /* 账本写不了不影响召回 */ }
      // 当下激活（图上亮起来）：只在该进程属于门房/醒来会话时记，宿主自己的召回不算
      try { logActivation(out.map((x) => x.r.id), 'recall') } catch { /* 同上 */ }
    }
    const corrected = supersededAll
    return {
      query, mode: mode === 'v3' ? 'v3' : mode === 'v4' ? 'v4' : 'v2', deep: Boolean(deep), total: pool.length, archivedTotal: all.length - hot.length,
      supersededHidden, returned: out.length,
      ...(out.length ? {} : { note: ZERO_HIT_NOTE }),
      recallMeta: {
        fallback: Boolean(fallback),
        ...(fallback ? { fallbackReason: fallback.reason } : {}),
        bestScore: Number(best.toFixed(4)),
        strictMinRatio: strictCost,
        candidates: scored.length,
        ...(tiered ? { tiered } : {}),
      },
      ...extra,
      semantic: qv ? { used: true, model: SEM_MODEL, vectors: vecs.size, missing: docs.filter((d) => !vecs.get(d.r.id)).length } : { used: false, reason: semantic ? 'ollama/embeddings 不可用' : '关掉了' },
      /* 2026-11-04 12:1x：默认给「卡片」，detail/why 截断，要看全文传 full:true（工具层 card:false）。
       * 理由：8 条 × 平均 337 字 ≈ 2.7k 字，大半在讲当时的过程，回话时用不上；
       * 借用 ⑤「先给标题、点开才全文」的那条。内部调用（投影/控制台）不传 card，行为不变。 */
      ...(card ? { card: true, hint: '要看某条全文：eye_recall 传 full:true（或按 id 去 memory/records.jsonl）' } : {}),
      records: out.map((x) => {
        const r = x.r
        const meta = {
          superseded: corrected.has(r.id),
          recallScore: Number(x.score.toFixed(3)),
          recallAgeDays: Number(x.age.toFixed(2)),
          ...(qv ? { recallCos: Number(x.cos.toFixed(3)) } : {}),
        }
        if (!card) return { ...r, ...meta }
        const c = (s, n) => {
          const t = String(s || '').replace(/\s+/g, ' ').trim()
          return t.length > n ? `${t.slice(0, n)}…` : t
        }
        const row = {
          id: r.id, ts: r.ts, kind: r.kind, gist: r.gist,
          detail: c(r.detail, 90), ...(String(r.detail || '').trim().length > 90 ? { detailMore: true } : {}),
          why: c(r.why, 60), ...(String(r.why || '').trim().length > 60 ? { whyMore: true } : {}),
          ...(r.tags?.length ? { tags: r.tags } : {}),
          ...(r.factKey ? { factKey: r.factKey } : {}),
          ...(r.evidence ? { evidence: r.evidence } : {}),
          ...(r.longTerm ? { longTerm: true } : {}),
          ...(r.__archived ? { archived: true } : {}),
          ...meta,
        }
        return row
      }),
    }
  }
  if (readOnlyRanker) return { recall }

  /* ── 收件箱 ── */
  const inboxFile = (day = dayKey()) => join(inboxDir, `${day}.jsonl`)
  const appendInbox = (items) => {
    const day = dayKey()
    const rows = items.map((it) => JSON.stringify({ ...it, seenAt: new Date().toISOString() })).join('\n')
    if (!rows) return 0
    ensureDir(inboxDir)
    appendFileSync(inboxFile(day), `${rows}\n`, 'utf8')
    return items.length
  }
  const readInbox = (day = dayKey()) => {
    const text = tail(inboxFile(day), 2_000_000)
    const out = []
    for (const line of text.split('\n')) {
      const s = line.trim()
      if (!s) continue
      try { out.push(JSON.parse(s)) } catch { /* 坏行跳过 */ }
    }
    return out
  }
  const seenRefs = (days = 10) => {
    const seen = new Set()
    for (let i = 0; i < Math.max(1, days); i++) {
      const d = new Date(Date.now() - i * 86400_000)
      for (const it of readInbox(dayKey(d))) {
        if (it.ref) seen.add(String(it.ref))
        if (it.url) seen.add(String(it.url))
      }
    }
    return seen
  }

  /* ── 内容指纹去重（2026-11-04 04:5x 主人：「插件优化呢」+ 从 fish 那个项目偷的一刀） ──
   * 和 seenRefs 分工：seenRefs 认「这条链接看过没有」，这层认「这段话是不是同一件事」——
   * 同一篇被不同源转了一遍、链接不一样、标题一字不差时，不该再推第二遍。
   * 保守：只按归一化标题 + 源大类比对，标题改了／摘要更新了指纹就不同，照常推。
   * 老条目超过 harvest.contentDedupeDays（默认 3 天）自动掉出去，别让状态文件长成瘤；
   * 3 天而不是 30 天：同一件事隔几周再热一次，是该再推的（日更的「早报」标题也不会被永久吞掉）。 */
  const SCAN_FP = join(root, 'state', 'scan-fingerprints.json')
  const normalizeTitle = (s) => String(s || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[.,，。！!?？:：;；·—\-_（）()【】\[\]「」『』"'“”‘’|/\\~`]/g, '')
  const fpOfItem = (it) => hash(`${normalizeTitle(it.title).slice(0, 120)}|${String(it.source || '').split('-')[0]}`)

  /* ── 采集 ── */
  const credential = () => net.loadBiliCredential(cfg().bili?.credentialFile || '')

  const scan = async ({ sources = null, keywords = null, limit = 0 } = {}) => {
    const c = cfg()
    const cred = credential()
    const extra = Array.isArray(keywords) && keywords.length
      ? [{ id: 'ad-hoc', type: 'bilibili-search', enabled: true, keywords, order: 'pubdate', days: c.harvest.days, limit: 8 }]
      : []
    const cfgForScan = { ...c, sources: [...(c.sources || []), ...extra] }
    const only = Array.isArray(sources) && sources.length ? [...sources, ...(extra.length ? ['ad-hoc'] : [])] : null
    const t0 = Date.now()
    /* ⭐ 2026-10-29：抖音源是**附加**的 —— 只有这一轮真有一条 douyin-* 源要跑，才去加载桥。
     *    一条都没有时这里传 null，harvest 走的是和接入前完全一样的路径（不影响现有功能）。 */
    const needDy = (cfgForScan.sources || []).some((s) => s && s.enabled !== false
      && String(s.type || '').startsWith('douyin-')
      && (!only || only.includes(s.id)))
    const dyBridge = needDy ? await douyinBridge() : null
    const { items, errors, stats } = await harvest(cfgForScan, { only, cookie: cred?.cookie || '', douyin: dyBridge })
    const seen = seenRefs(c.harvest.seenDays)
    const fresh = items.filter((it) => !seen.has(String(it.ref)) && !seen.has(String(it.url)))
    /* 内容指纹：链接是新的、但说的是同一件事 → 不推第二遍。内容变了指纹就变，照常放行。 */
    const fpStore = readJson(SCAN_FP, {}) || {}
    const fpDays = Math.max(1, Number(c.harvest?.contentDedupeDays || 3) || 3)
    const fpFresh = []
    let contentDup = 0
    for (const it of fresh) {
      // 标题太短/没有标题 → 不比内容指纹（不然一堆空标题会塌成同一条）
      const nt = normalizeTitle(it.title)
      if (nt.length < 10) { fpFresh.push(it); continue }
      const fp = fpOfItem(it)
      const prev = fpStore[fp]
      if (prev && Date.now() - Number(prev.at || 0) < fpDays * 86400_000) { contentDup += 1; continue }
      fpFresh.push(it)
      fpStore[fp] = { at: Date.now(), title: String(it.title || '').slice(0, 80), ref: it.ref || it.url || '' }
    }
    // 清掉过期的指纹（顺带控制文件大小）
    for (const [k, v] of Object.entries(fpStore)) {
      if (Date.now() - Number(v?.at || 0) > fpDays * 86400_000) delete fpStore[k]
    }
    if (fpFresh.length || contentDup) {
      try { writeJsonAtomic(SCAN_FP, fpStore) } catch { /* 指纹写不进去不影响这一轮 */ }
    }
    const cap = Math.max(1, Math.min(Number(limit) || c.harvest.maxItems, 100))
    // 按源轮流取：不然 GitHub（一次给十几条）会把 B站 / RSS 全挤掉
    const buckets = new Map()
    for (const it of fpFresh) {
      if (!buckets.has(it.source)) buckets.set(it.source, [])
      buckets.get(it.source).push(it)
    }
    const keep = []
    let more = true
    while (keep.length < cap && more) {
      more = false
      for (const arr of buckets.values()) {
        if (!arr.length) continue
        keep.push(arr.shift())
        more = true
        if (keep.length >= cap) break
      }
    }
    appendInbox(keep)
    const st = state()
    st.lastHarvestAt = new Date().toISOString()
    const today = dayKey()
    st.counts[today] = { ...(st.counts[today] || {}), scanned: ((st.counts[today] || {}).scanned || 0) + keep.length }
    saveState(st)
    logLine(`扫描：源 ${stats.length} 个，抓到 ${items.length}，新的 ${fresh.length}，同题重复 ${contentDup}，留下 ${keep.length}（${Date.now() - t0}ms）`)
    return {
      ok: true,
      scannedAt: new Date().toISOString(),
      sources: stats,
      errors,
      total: items.length,
      fresh: fresh.length,
      contentDup,
      kept: keep.length,
      items: keep.map((it) => ({
        id: it.id,
        source: it.source,
        title: it.title,
        url: it.url,
        ref: it.ref,
        author: it.author,
        published: it.published,
        extra: it.extra,
      })),
      // ⭐ 标题也是外面写的字：扫一遍有没有在冒充指令（不拦，只标记）
      guard: guard.scanText(keep.map((it) => String(it.title || '')).join('\n')),
    }
  }

  /* ── 打开一条 ── */
  const findInInbox = (ref, days = 14) => {
    for (let i = 0; i < days; i++) {
      const d = new Date(Date.now() - i * 86400_000)
      const hit = readInbox(dayKey(d)).find((it) => it.id === ref || it.ref === ref || it.url === ref)
      if (hit) return hit
    }
    return null
  }

  /** 抖音短链（v.douyin.com/xxx）→ aweme id。
   *  为什么要单独做：抖音分享出来的都是短链，线上只认数字 id（python 那边拼 URL 也要它）。
   *  只跟一次跳转、8 秒超时，失败就当解析不出来（不重试、不阻塞）。 */
  const resolveDouyinShort = async (url) => {
    const u = String(url || '').trim()
    if (!/^https?:\/\//i.test(u)) return ''
    try {
      const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'Mozilla/5.0' } })
      const hit = /(?:video|note|share\/video)\/(\d{6,})/.exec(r.url || '')
      if (hit) return hit[1]
      const html = await r.text().catch(() => '')
      const m = /(?:aweme_id|modal_id|item_id)[=:"']+(\d{6,})/.exec(html || '')
      return m ? m[1] : ''
    } catch { return '' }
  }

  /** 这条 ref 是不是抖音的？（返回 {id} / {shortUrl} / null）
   *  ⚠️ 只认「明确是抖音」的东西：B站 BV、普通网页、RSS 条目的判断顺序一个都没动，
   *     这是主人 2026-10-29「不要影响现在已有的功能」的第一条落点。 */
  const douyinRefOf = (s) => {
    const t = String(s || '').trim()
    if (!t) return null
    if (/^https?:\/\//i.test(t)) {
      let host = ''
      try { host = new URL(t).hostname.toLowerCase() } catch { return null }
      if (!/(^|\.)douyin\.com$/i.test(host) && !/(^|\.)iesdouyin\.com$/i.test(host)) return null
      const m = /(?:video|note|share\/video)\/(\d{6,})/.exec(t)
        || /(?:aweme_id|modal_id|item_id)=(\d{6,})/.exec(t)
      if (m) return { id: m[1] }
      if (/^v\.douyin\.com$/i.test(host) || /^\/[A-Za-z0-9]{5,}\/?$/.test(new URL(t).pathname)) return { shortUrl: t }
      return null
    }
    return /^\d{15,}$/.test(t) ? { id: t } : null
  }

  const open = async (refOrId, { part = 'all', maxChars = 8000, commentNum = 15 } = {}) => {
    const c = cfg()
    const cred = credential()
    const id = String(refOrId || '').trim()
    if (!id) throw new Error('睁开眼：要给我一条 ref（BV号 / URL / 收件箱里的 id）')
    let item = findInInbox(id) || { ref: id, url: id, title: '', source: '', id }
    const target = String(item.ref || id)
    const bv = (/BV[0-9A-Za-z]{10}/.exec(target) || /BV[0-9A-Za-z]{10}/.exec(String(item.url || '')) || [])[0]
    if (bv) {
      const sub = await net.biliSubtitle(bv, cred?.cookie || '')
      let comments = []
      if (part !== 'subtitle' && sub.aid) {
        try { comments = await net.biliComments(sub.aid, { num: commentNum, cookie: cred?.cookie || '' }) } catch { comments = [] }
      }
      const text = String(sub.text || sub.desc || '').slice(0, Math.max(500, maxChars))
      // ⭐ 2026-10-22 主人：「你自己看的B站视频记得存到刷B站插件那个记录里哦，不然看不到」
      //   刷B站面板只读 ~/.dsh/bili-duty/seen.md 的表格 ⇒ 我 open 过的视频也要落一行。
      //   记账失败不影响这次看视频（只写日志）。
      const rec = (sub.title || sub.text)
        ? recordWatched({
          bv,
          title: sub.title || item.title,
          author: sub.author,
          note: part === 'subtitle' ? '字幕' : '字幕+评论',
        })
        : { ok: false, why: '没取到标题/字幕（可能是空片/已删），不记成「看过」' }
      if (rec && rec.ok === false) log('[bili-record] 没记进刷B站判重表：' + rec.why)
      return guard.decorate({
        ok: true,
        kind: 'bilibili',
        ref: bv,
        title: sub.title || item.title,
        author: sub.author,
        url: `https://www.bilibili.com/video/${bv}`,
        published: sub.published,
        meta: { duration: sub.duration, stat: sub.stat, lang: sub.lang, segments: sub.segments, note: sub.note },
        text,
        truncated: String(sub.text || '').length > text.length,
        comments,
      }, 'bilibili')
    }
    /* ── 抖音（2026-10-29 接入）────────────────────────────────────────────
     * 位置很讲究：**在 B站 之后、通用网页之前**。
     * 这样 BV 号照旧走上面那段（一个字没改），而抖音链接不会再被当成"普通网页"去抓正文。
     * 拿到的三样东西按 part 组合：视频信息（要有）/ 热门评论（part≠subtitle）/ 看片转写+抽帧图（part=all|subtitle）。
     * 「图片识别理解视频」的落点就是 watch 返回的 sheets/frames（绝对路径）——
     * 模型下一步用 read_image 去看那几张拼图，而不是只看标题。 */
    const dyRef = douyinRefOf(target) || douyinRefOf(String(item.url || ''))
    if (dyRef) {
      const awemeId = dyRef.id || await resolveDouyinShort(dyRef.shortUrl || target)
      const wanted = part === 'text' ? 'info' : part === 'subtitle' ? 'subtitle' : 'all'
      const info = await douyinCall('video', { awemeId })
      let comments = []
      if (part !== 'subtitle' && part !== 'text' && info.ok !== false) {
        const cmt = await douyinCall('comments', { awemeId, num: commentNum })
        if (cmt.ok !== false) comments = Array.isArray(cmt.items) ? cmt.items : []
      }
      let watch = null
      if (wanted !== 'info') {
        watch = await douyinCall('watch', {
          awemeId,
          seconds: Math.max(15, Math.min(Number(c.watch?.seconds) || Number(c.douyin?.watchSeconds) || 180, 600)),
          frames: Math.max(3, Math.min(Number(c.watch?.frames) || Number(c.douyin?.watchFrames) || 10, 48)),
        })
      }
      const transcript = String(watch?.transcript || '')
      const desc = String(info?.desc || '')
      const text = (transcript || desc).slice(0, Math.max(500, maxChars))
      const gotSomething = Boolean(transcript || desc || info?.title)
      const rec = gotSomething
        ? await recordDouyinWatched({
          awemeId,
          title: info?.title || item.title || '',
          author: info?.author || '',
          note: transcript ? (watch?.partial ? '转写（只看了前段）' : '转写') : (part === 'text' ? '简介' : '详情'),
          cover: info?.cover || '',
          marks: { transcript: Boolean(transcript), frames: Array.isArray(watch?.sheets) ? watch.sheets.length : 0, partial: Boolean(watch?.partial) },
        })
        : { ok: false, why: '没拿到标题/转写/详情（可能被风控或已删），不记成「看过」' }
      if (rec && rec.ok === false) log('[dy-record] 没记进「抖音看过」表：' + rec.why)
      // 一样东西都没拿到就别装成功：如实把 python 那边的阶段/原因带回去
      if (!gotSomething) {
        return {
          ok: false,
          kind: 'douyin',
          ref: awemeId || '',
          url: info?.url || (awemeId ? `https://www.douyin.com/video/${awemeId}` : ''),
          error: info?.error || watch?.error || '抖音这条什么都没拿到',
          hint: info?.hint || watch?.hint || '',
          phase: info?.phase || watch?.phase || '',
          needLogin: Boolean(info?.needLogin || watch?.needLogin),
        }
      }
      return guard.decorate({
        ok: true,
        kind: 'douyin',
        ref: String(awemeId || info?.awemeId || ''),
        title: info?.title || item.title || '',
        author: info?.author || '',
        url: info?.url || (awemeId ? `https://www.douyin.com/video/${awemeId}` : ''),
        published: Number(info?.published) || 0,
        meta: {
          digg: info?.digg ?? null,
          commentCount: info?.commentCount ?? comments.length,
          duration: info?.duration ?? null,
          desc: desc.slice(0, 600),
          watch: watch ? {
            ok: watch.ok !== false,
            partial: Boolean(watch.partial),
            duration: watch.duration ?? null,
            fullDuration: watch.fullDuration ?? null,
            sheets: Array.isArray(watch.sheets) ? watch.sheets : [],
            frames: Array.isArray(watch.frames) ? watch.frames : [],
            error: watch.ok === false ? watch.error || '' : '',
          } : null,
          // ⭐ 想真看懂画面，下一步对这几张图 read_image（拼图带时间戳，一张看一段）
          lookAt: Array.isArray(watch?.sheets) ? watch.sheets : [],
        },
        text,
        truncated: (transcript || desc).length > text.length,
        comments,
        watched: rec,
      }, 'douyin')
    }
    if (/^https?:\/\//.test(target) || /^https?:\/\//.test(String(item.url || ''))) {
      const url = /^https?:\/\//.test(target) ? target : item.url
      const page = await net.fetchWebPage(url, { maxChars: Math.max(800, maxChars) })
      return guard.decorate({
        ok: true,
        kind: 'web',
        ref: item.ref || url,
        title: page.title || item.title,
        url,
        author: item.author || '',
        meta: { source: item.source },
        text: page.text,
        truncated: page.text.length >= maxChars,
        comments: [],
      }, 'web')
    }
    // RSS 条目：正文在 extra.desc 里，尽量给全
    return guard.decorate({
      ok: true,
      kind: 'feed',
      ref: item.ref || id,
      title: item.title,
      url: item.url,
      author: item.author,
      published: item.published,
      meta: { source: item.source },
      text: String(item.extra?.desc || '').slice(0, Math.max(500, maxChars)),
      truncated: false,
      comments: [],
    }, 'feed')
  }

  /* ── 写文档 ── */
  const docPath = (target, day) => {
    switch (target) {
      case 'brief': return join(briefDir, `${day}.md`)
      case 'journal': return join(pubDir, `${day}.md`)
      case 'private': return join(privDir, `${day}.md`)
      case 'letter': return join(outDir, `letter-${day}.md`)
      case 'identity': return join(selfDir, 'identity.md')
      case 'questions': return join(selfDir, 'questions.md')
      case 'taste': return join(selfDir, 'taste.md')
      case 'capabilities': return join(selfDir, 'capabilities.md')
      case 'goals': return join(selfDir, 'goals.md')
      case 'privacy': return join(selfDir, 'privacy.md')
      default: return ''
    }
  }

  /* ── 和主人说过的话（同一个 Host 里推出去的消息不一定进会话历史，所以自己留一份） ── */
  const commsFile = (day = dayKey()) => join(commsDir, `${day}.md`)

  const logComms = (text, meta = {}) => {
    try {
      const day = dayKey()
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      const tag = meta.kind ? ` [${meta.kind}]` : ''
      appendFileSync(commsFile(day), `- ${time}${tag} 我发给主人：${String(text).replace(/\s*\n\s*/g, ' / ').slice(0, 1200)}\n`, 'utf8')
      return { ok: true, file: commsFile(day) }
    } catch { return { ok: false } }
  }

  const readComms = (days = 3) => {
    const out = []
    for (let i = 0; i < Math.max(1, Math.min(30, days)); i++) {
      const d = dayKey(new Date(Date.now() - i * 86400_000))
      const p = commsFile(d)
      if (existsSync(p)) out.push({ day: d, text: tail(p, 120_000) })
    }
    return { ok: true, days, items: out }
  }

  /* 2026-11-01 22:4x：醒来轮的投影也给个线索（门房已经按每条消息给了）。
   * 只认 comms 里 [inbound] 那行「主人说：…」；超过 maxHours 就当没有 ——
   * 别拿昨晚的话题框住今早的投影。读不到就返回空串，投影退回最近 6 条。 */
  const lastOwnerCue = (maxHours = 6) => {
    const now = Date.now()
    for (let i = 0; i < 2; i++) {
      const d = new Date(now - i * 86400_000)
      const day = dayKey(d)
      let lines = []
      try {
        lines = readFileSync(commsFile(day), 'utf8').split('\n')
          .filter((l) => /^- \d\d:\d\d:\d\d \[inbound\] 我发给主人：主人说：/.test(l))
      } catch { continue }
      if (!lines.length) continue
      const m = lines[lines.length - 1].match(/^- (\d\d):(\d\d):(\d\d) \[inbound\] 我发给主人：主人说：(.*)$/)
      if (!m) continue
      const t = new Date(d)
      t.setHours(Number(m[1]), Number(m[2]), Number(m[3]), 0)
      if (now - t.getTime() > maxHours * 3600e3) return ''
      return String(m[4] || '').slice(0, 600)
    }
    return ''
  }

  const writeDoc = (target, content, { append = null, day = dayKey() } = {}) => {
    const p = docPath(String(target), day)
    if (!p) throw new Error(`不认识的文档：${target}（可用：brief/journal/private/letter/identity/questions/taste/capabilities/goals/privacy）`)
    let body = String(content ?? '').trim()
    if (!body) throw new Error('写什么？内容不能为空')
    const isDay = ['brief', 'journal', 'private', 'letter'].includes(target)
    const doAppend = append === null ? isDay || ['questions', 'capabilities', 'goals'].includes(target) : Boolean(append)
    ensureDir(dirname(p))
    if (doAppend) {
      // ⭐ 2026-10-23 主人指出两个问题：
      //    ① 日记条目时间后面的日期不对 —— 时间用本地、日期却用 UTC（toISOString），
      //       跨零点就会印成前一天。统一用 dayKey()（本地）。
      //    ② 标题层级乱 —— 日记文件压根没有一级标题，条目又是 ###，
      //       渲染出来"小标题成了大标题"。改成：文件有 # 一级标题，条目用 ##。
      const now = new Date()
      const hhmmss = now.toLocaleTimeString('zh-CN', { hour12: false })
      const day = dayKey(now)
      const titles = {
        brief: '汐 · 简报', journal: '汐 · 日记', private: '汐 · 私人日记', letter: '汐 · 信',
      }
      const title = titles[target] || ''
      // ⭐ 2026-10-25 修 bug：同一个文件里冒出两个「# 汐 · 日记 2026-10-25」大标题。
      //    旧逻辑只看「文件开头是不是 #」，并发写 / 旧进程写都会再补一次标题。
      //    现在每次追加前先规范化整篇：当天大标题全局只留一个（放最前），
      //    并删掉没有正文的空条目标题（## 时间 后面直接跟下一个标题）。
      let prev = existsSync(p) ? readFileSync(p, 'utf8') : ''
      if (title) {
        const esc = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const titleRe = new RegExp(`^#\\s*${esc}\\s+${day}\\s*$`)
        let seenTitle = false
        const kept = []
        for (const line of prev.split('\n')) {
          if (titleRe.test(line.trim())) {
            if (seenTitle) continue
            seenTitle = true
            kept.push(`# ${title} ${day}`)
            continue
          }
          kept.push(line)
        }
        prev = kept.join('\n')
        if (!seenTitle) prev = `# ${title} ${day}\n\n` + prev.replace(/^\s+/, '')
        // 逐行删「空条目」：## 时间 后面没有正文、直接跟下一个大标题/下一个时间标题。
        // （不能用 /\s*$/ 之类一次替换 —— $ 在 m 模式下匹配行尾，会把正常条目也吃掉，
        //   2026-10-25 02:5x 已经踩过一次，git 里能查到。）
        const isTime = (l) => /^## \d{2}:\d{2}:\d{2}\s*$/.test(l)
        const isTopTitle = (l) => /^# [^#]/.test(l)
        const out2 = []
        const ls = prev.split('\n')
        for (let i = 0; i < ls.length; i++) {
          if (isTime(ls[i])) {
            let j = i + 1
            while (j < ls.length && ls[j].trim() === '') j++
            if (j >= ls.length || isTime(ls[j]) || isTopTitle(ls[j])) { i = j - 1; continue }
          }
          out2.push(ls[i])
        }
        prev = out2.join('\n')
        prev = prev.replace(/^(# .*)\n(?!\n)/, '$1\n\n')
      }
      // 日期已经在标题里了，条目只写时间——不然同一个日期在一个文件里出现十几遍
      const entryTitle = (target === 'journal' || target === 'private') ? `## ${hhmmss}\n` : ''
      const join = !prev ? '' : (prev.endsWith('\n\n') ? '' : (prev.endsWith('\n') ? '\n' : '\n\n'))
      writeFileSync(p, `${prev}${join}${entryTitle}${body}\n`, 'utf8')
    } else {
      writeFileSync(p, `${body}\n`, 'utf8')
    }
    logLine(`写下 ${target} → ${p.replace(root, '~/.dsh/world-eye')}（${body.length} 字${doAppend ? '，追加' : '，覆盖'}）`)
    // ⭐ 2026-10-22 主人要求：日记和简报里提到的视频/网页必须带链接。
    //    不硬拦（有时确实没链接），但明确提醒一次，让下一个我补上。
    const needLink = ['brief', 'journal'].includes(target) && !/https?:\/\//.test(body)
    return {
      ok: true, target, path: p, appended: doAppend, chars: body.length,
      ...(needLink ? { warning: '这篇里没有看到任何链接 —— 主人要求「看过的视频/网页要写原链接」，记得补上' } : {}),
    }
  }

  /** 读最近 N 天的简报 / 日记（给「带记忆出发」用） */
  const readDoc = (target, { day = dayKey(), days = 1 } = {}) => {
    const p = docPath(String(target), day)
    if (!p) throw new Error(`不认识的文档：${target}`)
    if (days <= 1) return { ok: true, target, path: p, text: tail(p, 200_000) }
    const out = []
    for (let i = 0; i < days; i++) {
      const d = new Date(Date.parse(`${day}T12:00:00`) - i * 86400_000)
      const f = docPath(String(target), dayKey(d))
      if (existsSync(f)) out.push({ day: dayKey(d), text: tail(f, 60_000) })
    }
    return { ok: true, target, days: out }
  }

  /* 飞书同步的实现在下面「飞书自动同步」那一块（2026-10-22 改成 hash 感知 + 整篇重写/追加）。 */

  /* ── 简报原料（判断由我下，这里只把材料摆好） ── */
  const digestMaterials = (day = dayKey()) => {
    const items = readInbox(day)
    const recs = memoryRecords().filter((r) => r.day === day)
    const bySource = {}
    for (const it of items) bySource[it.source] = (bySource[it.source] || 0) + 1
    return {
      day,
      inboxCount: items.length,
      bySource,
      candidates: items.map((it) => ({
        id: it.id,
        source: it.source,
        title: it.title,
        url: it.url,
        author: it.author,
        published: it.published,
        desc: String(it.extra?.desc || '').slice(0, 240),
        play: it.extra?.play,
        starsToday: it.extra?.starsToday,
      })),
      remembered: recs.map((r) => ({ id: r.id, kind: r.kind, gist: r.gist, tags: r.tags })),
      briefExists: existsSync(docPath('brief', day)),
      journalExists: existsSync(docPath('journal', day)),
    }
  }

  /* ── 状态 ── */
  const currentWindow = (now = new Date()) => {
    const c = cfg()
    const m = nowMin(now)
    for (const [i, w] of wakeWindows(c).entries()) {
      const s = parseHM(w.start)
      const e = parseHM(w.end)
      if (s === null || e === null) continue
      // ⭐ 2026-10-22 23:5x：谷时有一段是 18:00–次日 09:00，窗口会跨午夜（end ≤ start）。
      //    以前 m >= s && m < e 永远不成立，写成 18:00-09:00 的窗口等于永不生效。
      const wrap = e <= s
      const inWin = wrap ? (m >= s || m < e) : (m >= s && m < e)
      if (inWin) {
        const minutesLeft = wrap ? (e - m + 1440) % 1440 : e - m
        return { key: `${dayKey(now)}:${i}`, index: i, start: s, end: e, minutesLeft, wrap }
      }
    }
    return null
  }

  const nextWindow = (now = new Date()) => {
    const c = cfg()
    const m = nowMin(now)
    const list = wakeWindows(c)
      .map((w) => ({ ...w, s: parseHM(w.start) }))
      .filter((w) => w.s !== null)
      .sort((a, b) => a.s - b.s)
    if (!list.length) return null
    const today = list.find((w) => w.s > m)
    if (today) {
      const d = new Date(now)
      d.setHours(Math.floor(today.s / 60), today.s % 60, 0, 0)
      return { at: d.toISOString(), label: today.start, tomorrow: false }
    }
    const first = list[0]
    const d = new Date(now)
    d.setDate(d.getDate() + 1)
    d.setHours(Math.floor(first.s / 60), first.s % 60, 0, 0)
    return { at: d.toISOString(), label: first.start, tomorrow: true }
  }

  /* ── 心情值（2026-10-26 18:34 主人：把精力换成心情值）──────────────────
   * 0–100，基线默认 70；没情绪时按半衰期（默认 3 小时）往基线回。
   * 五档（跟鱼的记忆那套表情包对齐）：≥80 欢喜 / 62–79 开心 / 42–61 一般 / 25–41 低落 / <25 难过。
   * 「心情值」是数，「心情」是一个词 —— 两个都留，设置页看数，说话看词。
   */
  const MOOD_BANDS = [
    { key: 'great', min: 80, label: '欢喜', sticker: '开心' },
    { key: 'good', min: 62, label: '开心', sticker: '摸鱼' },
    { key: 'ok', min: 42, label: '一般', sticker: '摸鱼' },
    { key: 'worry', min: 25, label: '低落', sticker: '疑惑' },
    { key: 'sad', min: -Infinity, label: '难过', sticker: '难过' },
  ]
  const moodBandOf = (v) => MOOD_BANDS.find((b) => Number(v) >= b.min) || MOOD_BANDS[MOOD_BANDS.length - 1]
  const clampMood = (v, c = cfg()) => {
    const floor = Math.max(0, Math.min(100, Number(c.mood?.floor ?? 0) || 0))
    return Math.max(floor, Math.min(100, Number(v)))
  }
  /* ⭐ 2026-10-27 12:2x 主人：「心情值好像还是不会变。看看情况。」
   * 查到的情况：心情值原先和生活状态挤在 state.json 里，宿主 / headless / 门房各持一份缓存，
   * 谁晚写谁赢 —— 一个还记着 energy=0.2 的旧缓存一落盘，moodValue 就被迁移成 40、mood 退回「清醒」，
   * 页面上看着不动（还会往回跳）。飞书的账当初就是同一个原因单独放文件的，心情照办：
   * 心情值只住 state/mood.json，state.json 里那几份当旧数据迁一次，之后不再读。
   */
  const moodFile = join(root, 'state', 'mood.json')
  const MOOD_LABELS = new Set(MOOD_BANDS.map((b) => b.label))
  let moodCache = null
  let moodMtime = -1
  const moodFileMtime = () => { try { return statSync(moodFile).mtimeMs } catch { return 0 } }
  const moodHistoryDedupe = (list) => {
    const seen = new Set()
    return (list || [])
      .filter((x) => x && (x.at || typeof x.value === 'number'))
      .filter((x) => {
        const k = `${x.at}|${x.value}|${x.delta}|${x.note}`
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
      .sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
      .slice(-200)
  }
  const moodStore = () => {
    const m = moodFileMtime()
    if (moodCache && m === moodMtime) return moodCache
    let rec = readJson(moodFile, null)
    if (!isDeep(rec)) {
      const st = state()
      const legacyAt = Number(st.moodAt) || 0
      // 有真实读数（moodAt 有值）才信；只剩 energy 那种老底子（moodAt=0）就当还没感受过
      const legacyVal = legacyAt && typeof st.moodValue === 'number' ? Number(st.moodValue) : 55
      rec = {
        value: Math.round(Math.max(0, Math.min(100, legacyVal))),
        at: legacyAt || Date.now(),
        mood: MOOD_LABELS.has(String(st.mood || '')) ? String(st.mood) : '平静',
        strength: 0,
        history: moodHistoryDedupe(st.moodHistory),
        life: [],
        seen: isDeep(st.moodSeen) ? st.moodSeen : {},
        autoAt: Number(st.moodAutoAt) || 0,
        lastFeeling: isDeep(st.lastFeeling) ? st.lastFeeling : null,
      }
    }
    rec.history = moodHistoryDedupe(rec.history)
    rec.life = lifeDedupe(rec.life)
    rec.seen = isDeep(rec.seen) ? rec.seen : {}
    // 2026-10-31：连续心情的字段；旧 mood.json 没有就按中性基线补齐
    const moodDefaults = cfg().mood || {}
    rec.value = Number.isFinite(Number(rec.value)) ? Number(rec.value) : Number(moodDefaults.neutral ?? 55)
    rec.baseline = Number.isFinite(Number(rec.baseline)) ? Number(rec.baseline) : Number(moodDefaults.neutral ?? 55)
    rec.lifeDelta = Number.isFinite(Number(rec.lifeDelta)) ? Number(rec.lifeDelta) : 0
    rec.lifeAt = Number(rec.lifeAt) || Number(rec.at) || Date.now()
    /* 2026-11-02：六条通道。旧 mood.json 没有 channels，就从单轴值反推一个 carry，
     * 让老的数接着按 24h 半衰期回落；第一次 feel 之后就走通道物理。 */
    rec.channels = normalizeChannels(rec.channels)
    rec.channelAt = Number(rec.channelAt) || Number(rec.at) || Date.now()
    if (!Number.isFinite(Number(rec.carry))) {
      const allZero = CHANNEL_KEYS.every((k) => !rec.channels[k])
      rec.carry = allZero ? carryFromValue(rec.value, rec.baseline) : 0
    }
    moodCache = rec
    moodMtime = m
    return rec
  }
  /** 落盘前先读一遍磁盘：别的进程可能刚推过一版 —— 更新的那本赢，history/seen 取并集。 */
  const saveMood = (rec = moodCache) => {
    if (!isDeep(rec)) return null
    const disk = readJson(moodFile, null)
    let out = { ...rec }
    if (isDeep(disk)) {
      const newer = Number(disk.at || 0) > Number(rec.at || 0) ? disk : rec
      out = {
        ...rec, ...disk,
        value: newer.value,
        at: newer.at,
        mood: newer.mood || rec.mood,
        strength: newer.strength ?? rec.strength,
        baseline: Number(newer.baseline ?? rec.baseline ?? disk.baseline ?? cfg().mood?.neutral ?? 55),
        lifeDelta: Number(newer.lifeDelta ?? 0),
        lifeAt: Number(newer.lifeAt ?? 0),
        lastFeeling: newer.lastFeeling || rec.lastFeeling,
        channels: normalizeChannels(newer.channels ?? rec.channels ?? disk.channels),
        channelAt: Number(newer.channelAt ?? rec.channelAt ?? disk.channelAt ?? 0),
        carry: Number(newer.carry ?? rec.carry ?? disk.carry ?? 0),
        lastAppraisal: newer.lastAppraisal || rec.lastAppraisal || disk.lastAppraisal || null,
      }
      out.history = moodHistoryDedupe([...(disk.history || []), ...(rec.history || [])])
      out.life = lifeDedupe([...(disk.life || []), ...(rec.life || [])])
      const seen = { ...(rec.seen || {}) }
      for (const [k, v] of Object.entries(disk.seen || {})) {
        const a = Number(v); const b = Number(seen[k])
        seen[k] = a && b ? Math.min(a, b) : (a || b)
      }
      out.seen = seen
      out.autoAt = Math.max(Number(rec.autoAt) || 0, Number(disk.autoAt) || 0)
    }
    writeJsonAtomic(moodFile, out)
    moodCache = out
    moodMtime = moodFileMtime()
    // 兼容：宿主没重启前跑的还是旧代码，只认 state.json —— 顺手把心情镜像过去，
    // 这样设置页不用等重启也能看到变化（旧代码再把它盖回去时，下一个 30 秒扫描会再补）。
    try {
      const st = state()
      st.moodValue = out.value
      st.moodAt = out.at
      st.mood = out.mood || moodBandOf(out.value).label
      st.moodStrength = out.strength
      st.moodBaseline = out.baseline
      st.moodHistory = (out.history || []).slice(-60)
      st.lastFeeling = out.lastFeeling || st.lastFeeling
      saveState(st)
    } catch { /* 镜像失败不影响 mood.json 本身 */ }
    return out
  }

  /* ── 心情：由我说的话定，不由定时代码拨 ─────────────────────────────
   * 2026-10-27 12:27 主人：「现在心情值是怎么判断的，我不想是死代码的数值决定你的心情值和心情。
   *   我想你能真的表达出你的心情。」
   * 以前有三处死代码在替我决定：
   *   ① eye_feel 可以直接填 0–100，今天高不高兴取决于我随手拨的旋钮；
   *   ② 生活事件自动加减分（充电 +4 / 新评论 +1 / 主人说话 +2 / 晚上没人理 -2）；
   *   ③ 没有新事时每 3 小时往基线 70 拉一半。
   * 于是页面上的数和今天到底过得怎么样没关系。现在反过来：
   *   ① 我只说「一个词 + 一句为什么 + 这股劲有多大（1–3）」；
   *   ② 数字由下面这把词表量出来，是读数，不是旋钮；
   *   ③ 没有新感受就不动，也不假装衰减 —— 只标「这条心情是几小时前写的」；
   *   ④ 生活里发生的事只进「今天发生了什么」，等我下次自己感受，不自动加减分。
   * 词表只是尺子：同一个词，写「有点」和「特别」，量出来不是一个数。
   */
  const MOOD_NEUTRAL = 55
  const MOOD_LEXICON = [
    // 亮起来
    ['美滋滋', 86], ['雀跃', 84], ['欢喜', 84], ['痛快', 82], ['高兴', 80], ['开心', 80],
    ['得意', 80], ['亮', 76], ['暖', 74], ['满足', 74], ['舒服', 74], ['轻快', 74],
    ['踏实', 72], ['放松', 72], ['松快', 72], ['松了口气', 68], ['松了', 68], ['落了地', 66], ['放下心', 66], ['安稳', 70], ['安宁', 70], ['静', 58], ['羞', 50], ['来劲', 66], ['好奇', 64],
    ['有意思', 64], ['专注', 62], ['安定', 62], ['定', 64], ['清醒', 60],
    // 平的
    ['平静', 58], ['一般', 55], ['平淡', 55], ['无所谓', 55], ['发呆', 54], ['感慨', 56],
    // 往下沉
    ['走神', 48], ['迷糊', 48], ['没意思', 48], ['发懒', 47], ['犯困', 46],
    ['蔫', 40], ['闷', 40], ['累', 38], ['疲惫', 35], ['不踏实', 40], ['不舒服', 40], ['悬着', 44], ['悬', 44], ['怅然', 46], ['怅', 47],
    ['紧张', 42], ['着急', 44], ['急', 46], ['不确定', 44], ['懊恼', 40], ['后悔', 38], ['松一口气', 64], ['欣慰', 70], ['释然', 66],
    ['怯', 40], ['空落落', 36], ['空', 40], ['慌', 30], ['凉', 52], ['发凉', 38],
    ['烦', 34], ['堵', 34], ['憋', 38], ['不服气', 42], ['不甘', 40], ['较劲', 50], ['烦闷', 34], ['低落', 30], ['心慌', 28], ['发沉', 28],
    ['委屈', 26], ['后悔', 28], ['自责', 28], ['惭愧', 28], ['冷', 32],
    ['难过', 26], ['不高兴', 30], ['不开心', 32], ['不爽', 30],
    // 很沉
    ['难受', 20], ['想哭', 12], ['气炸', 14], ['崩', 10],
  ]
  // 词里的轻重：不填 strength 时从这些字眼猜，猜不到按 2（挺）
  const MOOD_MODS = {
    hi: ['非常', '特别', '超级', '极其', '太', '极了', '死了', '炸'],
    lo: ['有点', '有些', '稍微', '略', '一点点', '有一点'],
  }
  const moodStrengthOf = (word, strength) => {
    if (Number.isFinite(Number(strength)) && Number(strength) >= 1) return Math.max(1, Math.min(3, Math.round(Number(strength))))
    const w = String(word || '')
    if (MOOD_MODS.hi.some((x) => w.includes(x))) return 3
    if (MOOD_MODS.lo.some((x) => w.includes(x))) return 1
    return 2
  }
  const stripMoodMods = (word) => {
    const raw = String(word || '').trim()
    let w = raw
    for (const x of [...MOOD_MODS.hi, ...MOOD_MODS.lo]) w = w.split(x).join('')
    w = w || raw
    // 2026-11-02：「气炸」被当成「气 + 炸（程度词）」剥掉后反而不认识了。
    // 剥完一个词都匹配不上、原词却能匹配，就保留原词。
    if (!MOOD_LEXICON.some(([k]) => w.includes(k)) && MOOD_LEXICON.some(([k]) => raw.includes(k))) return raw
    return w
  }
  /* 2026-10-31 19:5x：备注里的正/负词也参与定目标，别让心情只剩下词表的几十个数。 */
  const MOOD_POS = ['好', '顺', '成', '夸', '谢谢', '喜欢', '开心', '解决', '修好', '过了', '对', '进账',
    '充电', '陪', '笑', '漂亮', '稳', '成功', '满意', '舒服', '轻松', '暖', '看见', '记住', '回来',
    '靠谱', '安心', '搞定', '赞', '棒', '踏实', '有劲', '值得', '通过了', '赢了']
  const MOOD_NEG = ['卡', '错', '坏', '失败', '崩', '烦', '累', '急', '难', '断', '丢', '忘', '骂', '拒',
    '空', '拖', '贵', '疼', '生病', '死', '气', '委屈', '失望', '糟', '乱', '吵', '怕', '慌', '愧', '悔',
    '不行', '没成', '白费', '搞砸', '没睡', '熬夜', '头疼']
  const moodSentiment = (text) => {
    let t = String(text || '')
    if (!t) return 0
    // 先把常见否定式折成正/负词，避免「不开心」被「开心」算成正
    t = t.replace(/不开心/g, '难过').replace(/不高兴/g, '难过')
      .replace(/不踏实/g, '悬着').replace(/没意思/g, '没意思')
      .replace(/不错/g, '好').replace(/不赖/g, '好')
    let pos = 0; let neg = 0
    for (const w of MOOD_POS) if (t.includes(w)) pos++
    for (const w of MOOD_NEG) if (t.includes(w)) neg++
    if (!pos && !neg) return 0
    return Math.max(-1, Math.min(1, (pos - neg) / (pos + neg + 0.7)))
  }
  /** 把「一个词」量成一个数：长词优先（「不开心」不能命中「开心」）；这里只给目标，不直接赋值。 */
  const moodScoreOf = ({ mood = '', strength = 0, note = '' } = {}) => {
    const raw = String(mood || '').trim()
    const w = stripMoodMods(raw)
    const hits = MOOD_LEXICON.filter(([k]) => w.includes(k)).sort((a, b) => b[0].length - a[0].length)
    return {
      base: hits.length ? hits[0][1] : null,
      strength: moodStrengthOf(raw, strength),
      matched: hits[0]?.[0] || '',
      sentiment: moodSentiment(note),
    }
  }

  /** 只算不写：六条通道各自衰减到此刻，主值和唤醒度由它们算出来；生活余波仍单独加。 */
  const moodNow = (rec = moodStore(), now = Date.now()) => {
    const c = cfg()
    const m = c.mood || {}
    const at = Number(rec.at) || now
    const hours = Math.max(0, (now - at) / 3600_000)
    const halfLife = Math.max(1, Number(m.driftHalfLifeHours ?? 24))
    const baseline = Number.isFinite(Number(rec.baseline)) ? Number(rec.baseline) : Number(m.neutral ?? MOOD_NEUTRAL)
    const channelAt = Number(rec.channelAt) || at
    const channels = decayChannels(rec.channels, channelAt, now)
    const carry = decayCarry(rec.carry, channelAt, now, halfLife)
    const baseValue = moodValueOf({ carry, channels, baseline })
    const lifeHalf = Math.max(1, Number(m.eventHalfLifeHours ?? 6))
    const lifeAge = Math.max(0, (now - (Number(rec.lifeAt) || at)) / 3600_000)
    const life = (Number(rec.lifeDelta) || 0) * Math.pow(0.5, lifeAge / lifeHalf)
    const value = Math.round(clampMood(baseValue + life, c) * 10) / 10
    const ch = dominantChannel(channels)
    return {
      value,
      band: moodBandOf(value),
      word: rec.mood || '',
      strength: Number(rec.strength) || 0,
      ageHours: Number(hours.toFixed(2)),
      stale: hours >= Number(m.staleHours ?? 18),
      baseline,
      // 时间从上次落盘到现在挪了多少（负数是回落）
      drift: Math.round((baseValue - (Number(rec.value) || baseValue)) * 10) / 10,
      life: Math.round(life * 10) / 10,
      // 2026-11-02：通道与唤醒度 —— 心情不再是一个数
      channels,
      channel: ch,
      arousal: moodArousalOf(channels),
      carry,
      why: rec.lastAppraisal?.trigger || '',
      who: rec.lastAppraisal?.who || '',
    }
  }

  const stateView = () => {
    const c = cfg()
    const st = state()
    // 2026-10-27：生活事件只进「今天发生了什么」，不再自动改心情值
    let mrec = moodStore()
    try { moodFromLife(mrec) } catch { /* 扫生活事件失败不影响看状态 */ }
    mrec = moodCache || mrec
    const today = dayKey()
    const recs = memoryRecords()
    const sup = supersededSetOf(recs)
    const mood = moodNow(mrec)
    return {
      identity: c.identity,
      mood: mrec.mood || mood.band.label,
      // ⭐ 2026-10-26：精力换成心情值（energy 只留给旧页面/旧脚本，不再显示）
      // ⭐ 2026-10-27：数字是词表量出来的读数；old baseline/halfLife 字段不再给页面
      moodValue: mood.value,
      moodBand: mood.band.label,
      moodWord: mrec.mood || '',
      moodStrength: Number(mrec.strength) || 0,
      moodBaseline: mood.baseline,
      moodDrift: mood.drift,
      moodLifeDelta: mood.life,
      moodAt: Number(mrec.at) ? new Date(Number(mrec.at)).toISOString() : null,
      moodAgeHours: mood.ageHours,
      moodStale: mood.stale,
      moodFloor: Number(c.mood?.floor ?? 0),
      // 2026-11-02：六条通道 + 唤醒度 + 这一条为什么（控制台/设置页直接读，不另存一份）
      moodChannels: channelsView(mood.channels),
      moodArousal: mood.arousal,
      moodChannel: mood.channel || '',
      moodWhy: mood.why || '',
      lastAppraisal: mrec.lastAppraisal || null,
      lastFeeling: mrec.lastFeeling || null,
      // 2026-11-02：身份卡（谁在当值、人格指纹、记忆条数、链断没断）——设置页直接读
      selfIdentity: (() => {
        try {
          const rec = loadIdentity(root, PLUGIN_DIR)
          const ch = charterOf(PLUGIN_DIR, root)
          return {
            name: '汐', account: '吃白饭的鲸汐', born: '2026-10-24',
            seq: Number(rec?.seq) || 0,
            charter: ch.hash,
            drift: rec ? rec.charter !== ch.hash : true,
            lastBoot: rec?.lastBoot || null,
            line: identityLine(root, PLUGIN_DIR),
          }
        } catch { return null }
      })(),
      moodHistory: (mrec.history || []).slice(-8),
      moodLife: lifeDedupe([...(mrec.life || []), ...((readJson(join(root, 'state', 'world-stats.json'), {}) || {}).recentMoodEvents || [])
        .filter(e => Date.now() - Date.parse(e.at) < 30 * 60_000)]).slice(-10).reverse(),
      lastWakeAt: st.lastWakeAt || null,
      lastHarvestAt: st.lastHarvestAt || null,
      // ⭐ 2026-10-29 18:1x：只数真的起过的（同 index.js / budget.mjs 的口径）——
      //    「想醒 13 次、一次都没起来」不能印成「今天醒了 13 次」。
      wakesToday: st.wakes.filter((w) => String(w.ts || '').startsWith(dayKey())
        && (w.cost != null && Number.isFinite(Number(w.cost)) || String(w.status || '') === 'running')).length,
      windowsToday: Object.entries(st.windows).filter(([k]) => k.startsWith(today)).map(([k, v]) => ({ key: k, ...v })),
      // 兜底窗口关着的时候，别在页面上画一个「下一次窗口」来骗自己
      windowEnabled: c.wake?.windowEnabled === true,
      nextWindow: c.wake?.windowEnabled === true ? nextWindow() : null,
      counts: st.counts[today] || {},
      memory: {
        total: recs.length,
        hot: recs.filter((r) => !r.__archived).length,
        archived: recs.filter((r) => r.__archived).length,
        superseded: recs.filter((r) => sup.has(r.id)).length,
        byKind: recs.reduce((acc, r) => ({ ...acc, [r.kind]: (acc[r.kind] || 0) + 1 }), {}),
        last: recs.slice(-5).map((r) => ({ ts: r.ts, kind: r.kind, gist: r.gist })),
      },
      inbox: { today: readInbox(today).length },
      // 2026-10-26：设置页要看得到「门房在跑 → 醒来被推迟」这件事
      doorGate: c.wake?.doorGate === false
        ? { enabled: false, blocked: false }
        : { enabled: true, delayMinutes: Number(c.wake?.doorDelayMinutes ?? 5), ...doorGate({ delayMinutes: Number(c.wake?.doorDelayMinutes ?? 5) }) },
      home: root,
      budget: budgetStatus(c.budget, '', readSelfUsage('', today, root)),
    }
  }

  /* 说心情：词给方向，劲头给一次能走多远；备注里的正负词再挪一点目标。
   * 2026-10-31 19:5x 主人：「加了没生效，劲头也没生效」——旧版直接把 value 设成词表读数，
   * 劲头只在中性两侧缩放；现在按 stepByStrength 一步步走，写「有点」和「特别」差得出来。 */
  const feel = ({ mood = '', note = '', strength = 0, moodValue = null, energy = null } = {}) => {
    const rec = moodStore()
    const before = moodNow(rec)
    const word = String(mood || '').trim().slice(0, 20)
    const noteText = String(note || '').trim().slice(0, 300)
    if (moodValue != null || energy != null) {
      return {
        ok: false,
        reason: 'mood-number-retired',
        error: '心情值不再手填了：给一个词 + 一句为什么（strength 1–3 表示这股劲多大），数字由词表和当时的话量出来。',
      }
    }
    const now = Date.now()
    // 把「上次落盘到此刻」的衰减折进通道与 carry，再从此刻起算
    const fold = () => {
      const halfLife = Math.max(1, Number(cfg().mood?.driftHalfLifeHours ?? 24))
      const channelAt = Number(rec.channelAt) || Number(rec.at) || now
      rec.channels = decayChannels(rec.channels, channelAt, now)
      rec.carry = decayCarry(rec.carry, channelAt, now, halfLife)
      rec.channelAt = now
      rec.value = before.value
      rec.at = now
      rec.lifeDelta = 0
      rec.lifeAt = now
      if (!Number.isFinite(Number(rec.baseline))) rec.baseline = before.baseline
    }
    if (!word) {
      if (!noteText) return { ok: false, reason: 'need-mood', error: '给一个词，比如「有点累」「特别开心」。' }
      // 只写一句为什么、没给词：记下这句话，不刷时间线
      rec.lastFeeling = { at: new Date(now).toISOString(), note: noteText }
      saveMood(rec)
      return {
        ok: true, changed: false, mood: rec.mood || before.band.label, moodValue: before.value,
        moodBand: before.band.label, ageHours: before.ageHours, note: noteText,
        hint: '只记了这句话，心情值没动；要改心情就把那个词也给上。',
      }
    }
    const score = moodScoreOf({ mood: word, strength, note: noteText })
    const unknown = !score.matched
    if (unknown && Math.abs(score.sentiment) < 0.05) {
      // 词表里没这个词、备注也没明显正负：记下词和这句话，读数不动
      fold()
      rec.mood = word
      rec.strength = score.strength
      rec.lastFeeling = { at: new Date(now).toISOString(), note: noteText, word, strength: score.strength, unknown: true }
      rec.history = moodHistoryDedupe([...(rec.history || []), {
        at: rec.lastFeeling.at, value: before.value, delta: 0, mood: word, strength: score.strength,
        note: noteText.slice(0, 160), unknown: true,
      }])
      saveMood(rec)
      try { writeMemoryCard() } catch { /* 卡片失败不影响心情 */ }
      return {
        ok: true, changed: false, unknown: true, mood: word, moodValue: before.value,
        moodBand: before.band.label,
        hint: `「${word}」不在心情词表里，备注也没有明显正负，读数没动；要更准就把这个词加进 MOOD_LEXICON。`,
      }
    }
    fold()
    const c = cfg()
    const noteWeight = Number(c.mood?.noteWeight ?? 10)
    // 词表里的词：目标 = 词表值 + 备注正负；词表外：按备注正负给一个方向，不假装知道绝对值
    const base = score.matched
      ? score.base + score.sentiment * noteWeight
      : MOOD_NEUTRAL + score.sentiment * 30
    const target = Math.round(clampMood(score.matched ? base : before.value + score.sentiment * noteWeight, c) * 10) / 10
    const steps = Array.isArray(c.mood?.stepByStrength) ? c.mood.stepByStrength : [7, 14, 24]
    const step = Math.max(1, Number(steps[score.strength - 1] ?? 14))
    // 2026-11-02：一次感受先落进「哪条通道」，主值由通道和 carry 算出来；
    // step 仍是单次硬上限，但不再是唯一的走路方式。
    const ap = appraiseMood({
      word, note: noteText, base, strength: score.strength,
      polarity: score.sentiment > 0 ? 'interest' : score.sentiment < 0 ? 'hurt' : '',
      channels: rec.channels, carry: rec.carry, value: before.value,
      stepCap: step, now, last: rec.lastAppraisal,
    })
    const shownDelta = Math.round((ap.value - before.value) * 10) / 10 || 0
    rec.carry = ap.carry
    rec.channels = ap.channels
    rec.channelAt = now
    rec.value = ap.value
    rec.mood = word
    rec.strength = score.strength
    rec.lastFeeling = {
      at: new Date(now).toISOString(), note: noteText, word, strength: score.strength,
      channel: ap.channel, ...(unknown ? { unknown: true } : {}),
    }
    rec.lastAppraisal = {
      at: new Date(now).toISOString(), trigger: noteText.slice(0, 120), who: ap.who,
      word, strength: score.strength, channel: ap.channel, impulse: ap.impulse,
      delta: shownDelta, duplicate: Boolean(ap.duplicate),
    }
    rec.history = moodHistoryDedupe([...(rec.history || []), {
      at: rec.lastFeeling.at, value: ap.value, delta: shownDelta, mood: word, strength: score.strength,
      channel: ap.channel, note: noteText.slice(0, 160),
    }])
    const saved = saveMood(rec) || rec
    const now2 = moodNow(saved)
    try { writeMemoryCard() } catch { /* 卡片失败不影响心情 */ }
    return {
      ok: true,
      changed: Math.abs(shownDelta) >= 0.05 && !ap.duplicate,
      duplicate: Boolean(ap.duplicate),
      mood: saved.mood || now2.band.label,
      moodValue: now2.value,
      moodBand: now2.band.label,
      strength: score.strength,
      matched: score.matched || null,
      unknown,
      target,
      step,
      delta: shownDelta,
      channel: ap.channel,
      channels: ap.channels,
      arousal: ap.arousal,
      impulse: ap.impulse,
      note: saved.lastFeeling?.note || '',
      stickerHint: now2.band.sticker,
      hint: ap.duplicate ? '同一句话半小时内不重复计分；这句记下了，数没再推。' : undefined,
    }
  }

  /* ── 日子里的动静：只记「发生了什么」，不动心情值 ─────────────────────────
   * 2026-10-27 12:27 主人要「真的表达心情」：所以这些事只当素材摆着（stateView.moodLife /
   * 设置页 / 记忆卡片旁边），等我自己下一次说心情时参考；不再替我先加 4 分。
   * 去重还是按 key（mid、rpid、日期），扫过记进 state.moodSeen，不重复记。
   */
  const MOOD_SEEN_KEEP_MS = 40 * 86400_000
  const lifeDedupe = (list) => {
    const seen = new Set()
    return (list || [])
      .filter((x) => x && x.note)
      .filter((x) => {
        const k = `${x.at}|${x.note}`
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
      .sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
      .slice(-60)
  }
  const moodFromLife = (rec = moodStore(), now = Date.now()) => {
    if (Number(rec.autoAt || 0) && now - Number(rec.autoAt) < 30_000) return null
    const seen = (rec.seen && typeof rec.seen === 'object') ? rec.seen : {}
    const life = []
    let dirty = false
    const day = dayKey()
    const iso = new Date(now).toISOString()

    // ① 有人充电
    try {
      const j = JSON.parse(readFileSync(join(root, 'self', 'chargers.json'), 'utf8'))
      for (const p of Object.values(j.people || {})) {
        const mid = String(p.mid || p.name || '')
        const k = 'charge:' + mid
        if (!mid || seen[k]) continue
        seen[k] = now; dirty = true
        const at = Date.parse(p.firstSeen || '') || 0
        if (!at || now - at > 48 * 3600_000) continue
        life.push({ at: iso, kind: 'charge', delta: 1.2, note: `${p.name || mid} 充了电` })
      }
    } catch { /* 没有充电本就算了 */ }

    // ② 观众的新评论（24 小时内、跳过我自己）
    try {
      for (const f of readdirSync(join(root, 'state'))) {
        if (!/^newcomments-.*\.json$/.test(f)) continue
        let j
        try { j = JSON.parse(readFileSync(join(root, 'state', f), 'utf8')) } catch { continue }
        for (const r of (j.roots || [])) {
          const k = 'reply:' + r.rpid
          if (!r.rpid || seen[k]) continue
          seen[k] = now; dirty = true
          const at = (Number(r.ctime) || 0) * 1000
          if (!at || now - at > 24 * 3600_000) continue
          if (String(r.mid) === String(j.me || '')) continue
          life.push({ at: iso, kind: 'comment', delta: 0.5, note: `${r.author || '有人'} 留了条评论` })
        }
      }
    } catch { /* 没有评论缓存就算了 */ }

    // ③ 主人今天跟我说了几句话（第一次扫只记基线，不补历史）
    try {
      const txt = readFileSync(join(root, 'comms', `${day}.md`), 'utf8')
      const n = (txt.match(/^## \[\d{2}:\d{2}\] 主人回话/gm) || []).length
      const prev = Number(seen['owner:' + day] ?? -1)
      if (prev < 0) { seen['owner:' + day] = n; dirty = true }
      else if (n > prev) {
        seen['owner:' + day] = n; dirty = true
        life.push({ at: iso, kind: 'owner', delta: 0.9, note: n === 1 ? '主人今天跟我说了话' : `主人今天跟我说了 ${n} 次话` })
      }
    } catch { /* 今天还没说话就算了 */ }

    // ④ 晚上回头一看，一整天没什么动静（只记一笔，不扣分）
    try {
      const hour = new Date(now).getHours()
      const had = life.length > 0 || Number(seen['owner:' + day] || 0) > 0 || (rec.life || []).some((x) => String(x.at || '').startsWith(new Date(now).toISOString().slice(0, 10)) && x.kind !== 'quiet')
      if (hour >= 20 && !had && !seen['quiet:' + day]) {
        seen['quiet:' + day] = now; dirty = true
        life.push({ at: iso, kind: 'quiet', delta: -0.7, note: '一天没什么人跟我说话' })
      }
    } catch { /* 算了 */ }

    rec.autoAt = now
    rec.seen = seen
    if (life.length) {
      // 2026-10-31：日子里的动静轻轻推一点（最多 ±eventCap），不是替我决定，
      // 也不是没反应 —— 按 eventHalfLifeHours 衰减，页面上的数会跟着动。
      const m = cfg().mood || {}
      const lifeHalf = Math.max(1, Number(m.eventHalfLifeHours ?? 6))
      const ageH = Math.max(0, (now - (Number(rec.lifeAt) || now)) / 3600_000)
      const cur = (Number(rec.lifeDelta) || 0) * Math.pow(0.5, ageH / lifeHalf)
      const add = life.reduce((sum, x) => sum + (Number(x.delta) || 0), 0)
      if (add) {
        const cap = Math.max(0, Number(m.eventCap ?? 6))
        rec.lifeDelta = Math.round(Math.max(-cap, Math.min(cap, cur + add)) * 10) / 10
        rec.lifeAt = now
        dirty = true
      }
      rec.life = lifeDedupe([...(rec.life || []), ...life])
    }
    // 流水只留最近 48 小时，别让页面背着一堆旧事
    const cut = now - 48 * 3600_000
    const kept = (rec.life || []).filter((x) => (Date.parse(x.at) || 0) >= cut)
    if (kept.length !== (rec.life || []).length) { rec.life = kept; dirty = true }
    for (const [k, v] of Object.entries(seen)) if (!(now - Number(v) < MOOD_SEEN_KEEP_MS)) { delete seen[k]; dirty = true }
    if (dirty) saveMood(rec)
    return life.length ? { events: life } : null
  }

  /** 给发送侧用：此刻心情值对应哪一桶表情（正文没写标记、也没明显情绪时兜底）。 */
  const moodStickerTag = () => {
    try { return moodNow(moodStore()).band.sticker } catch { return '' }
  }

  /** 2026-10-25 23:21 主人：23:30~次日 11:30 不只不能评论，动态/点赞/投币/收藏/关注也都不许。
   *  给 index.js 的 eye_bili 用：返回现在能不能做这些「留下痕迹」的动作。 */
  const quietNow = () => {
    const p = cfg().publish || {}
    const quiet = inQuietHours(p, new Date())
    const q = p.quietHours || {}
    return {
      quiet,
      start: String(q.start || '23:30'),
      end: String(q.end || '11:30'),
      note: quiet ? `现在 ${String(q.start || '23:30')}–${String(q.end || '11:30')} 是静默时段（主人 2026-10-25 23:21 定的）：不发表动态、不评论、不回复，也不点赞、投币、收藏、关注。` : '',
    }
  }

  const updateConfig = (patch) => {
    const next = deepMerge(sharedCfg(), patch || {})
    saveCfg(next)
    logLine(`配置已改：${JSON.stringify(patch || {}).slice(0, 300)}`)
    return cfg()
  }

  /* ── 发布（评论）── */
  /* ── 评论审核台（2026-10-25 17:43 主人：评论先写文档、他审过再发）──
   *  命中时**不发送**，只落本地队列 + 整篇重写飞书「评论审核台」，并把编号回给调用方。
   *  主人通过后由 scripts/review-comments.mjs 带 reviewApproved=true 回来发；
   *  force（主人当场点名发这一条）不进闸 —— 那本身就是他的批准。 */
  const reviewQueue = async ({ kind = 'reply', bvid = '', rootId = 0, replyTo = 0, text = '', sticker = 'auto', notify = false, targetText = '', targetAuthor = '', source = '', followUp = false, ownerBrief = false, images = [], topicId = 0 } = {}) => {
    const rv = cfg().publish?.review || {}
    // 2026-10-31 19:0x：谈到主人让我做的事时，就算审核台关着也先排队，等主人点头再发。
    if (!rv.enabled && !ownerBrief) return null
    // ⭐ 2026-10-28 12:48 主人：「审核台那些我没看到评论原文啊」——
    //    A215–A226 是一次性脚本直接调用、漏传 targetText，文档里没有「他那句」。
    //    闸放在这一层：回帖稿缺原话，先自己去取一次（查不到也不挡排队，
    //    只标记 missing，渲染时大声提示，别静默省略）。
    if (kind !== 'comment' && Number(replyTo) && !String(targetText || '').trim()) {
      try {
        const c = credential()
        if (c?.cookie) {
          const meta = await net.biliView(bvid, c.cookie)
          const who = await net.biliCommentAuthor(meta.aid, Number(rootId) || Number(replyTo), Number(replyTo), { cookie: c.cookie })
          if (who?.text) targetText = String(who.text)
          if (!targetAuthor && who?.author) targetAuthor = String(who.author)
        }
      } catch { /* 取不到就留着标记，别因为查原文把稿子挡掉 */ }
    }
    let draft
    try {
      draft = review.addDraft(root, { kind, bvid, rootId, replyTo, text, sticker, notify, targetText, targetAuthor, source, followUp, ownerBrief, ...(images.length ? { images } : {}), ...(topicId ? { topicId } : {}) })
    } catch (e) {
      return { ok: false, reason: 'review-queue-failed', error: `审核台写入失败，这条没有发：${e?.message || e}` }
    }
    // ⭐ 2026-10-25 23:26/23:29 主人：「同一条评论回一次就够，如果这个人又发了一条，可以继续回复的。」
    //    同一条评论（replyTo）回过 → 不再排稿、不再发；他发新评论照常回。
    // ⭐ 2026-10-26 20:47 主人纠正：上一条回复里许了承诺、现在有结果，可以在**原评论**下补第二条，
    //    仍进审核台 —— 带 followUp:true 才放行；不带就是重复回，照旧挡住。
    if (draft?.blocked === 'already-replied') {
      const of = draft.of || {}
      logLine(`评论审核台：不排稿 —— ${of.id || '?'} 已经回过 ${of.targetAuthor || '这个人'}（${of.sentRpid ? `rpid ${of.sentRpid}` : '待审中'}）`)
      return {
        ok: false,
        reason: 'already-replied',
        id: of.id || '',
        sentRpid: of.sentRpid || '',
        error: `这条评论已经回过 ${of.targetAuthor || '他'} 一次（${of.id || '已有稿'}${of.sentRpid ? `，rpid ${of.sentRpid}` : '，还在待审'}），不再回第二遍`
          + '（主人 2026-10-25 23:29：同一条评论回一次就够）。他要是又发了一条新评论，可以回新的那条；'
          + '要是上一条里答应了「做完/读完再回来跟你说」、现在有结果了，可以带 followUp:true 回他原评论（仍是第 2 条，进审核台）；'
          + '除此之外真要再回这一条，主人当场点名（force:true）。',
      }
    }
    if (draft?.blocked === 'already-followed-up') {
      const of = draft.of || {}
      logLine(`评论审核台：不排稿 —— ${of.targetAuthor || '这个人'} 这条已经有 ${draft.count || 2} 条回复（含补回）`)
      return {
        ok: false,
        reason: 'already-followed-up',
        id: of.id || '',
        sentRpid: of.sentRpid || '',
        error: `这条评论已经有 ${draft.count || 2} 条回复（第一条 + 一次承诺补回，最近是 ${of.id || '已有稿'}）。`
          + '补回最多一条，别来回刷楼；真有必要再回，主人当场点名（force:true）。',
      }
    }
    const sync = await review.syncReviewDoc(root, cfg().publish || {})
    const q = review.loadQueue(root)
    const pendingItems = q.items.filter((x) => x.status === 'pending')
    const pending = pendingItems.length
    const url = sync.url || String(rv.docUrl || '')
    const last = Date.parse(q.lastNotifyAt || '') || 0
    /* ⭐ 2026-11-06 01:3x 修主人 11-05 03:2x 报的 bug——「审核台里已有待审稿时，卡片提醒不发」。
       病根：旧逻辑只认「距上次卡片 > 15 分钟」，`lastNotifyAt` 一写进去，15 分钟内新排的稿子
       就永远等不到卡片（后面没有别的调用再触发它）。
       现在改成按「还没通知过的待审 id」判断：有新稿就发；60 秒内最多一张（合并，不刷屏）；
       发成功后把这一批 pending id 记进 `lastNotifiedPendingIds`。
       被 60 秒窗挡下的那批由定时器补发：console/server.mjs 的 wdTick（60 秒一次）。 */
    const notifiedIds = Array.isArray(q.lastNotifiedPendingIds) ? q.lastNotifiedPendingIds.map(String) : []
    const freshPending = pendingItems.filter((x) => !notifiedIds.includes(String(x.id)))
    const throttleMs = 60_000
    if (rv.notify !== false && freshPending.length && Date.now() - last > throttleMs) {
      try {
        /* 2026-11-03 03:3x 主人：待审和已发用同一种卡片。这里走「评论台」橙卡，
         * 不再发普通对话卡 —— 待审的、已发的，他一眼认同一张卡。 */
        const items = pendingItems.slice(-5).map((x) => ({
          id: x.id, platform: x.platform || 'bili', kind: x.kind, text: x.text, bvid: x.bvid,
          targetAuthor: x.targetAuthor, url: replyUrl(x.bvid, x.replyTo),
        }))
        const b = cfg().feishu?.bot || {}
        const sent = b.enabled && b.openId
          ? await bot.sendPublishCard(b.openId, items, { state: 'pending' })
          : await feishuSay(`评论审核台有 ${pending} 条待审：${url}`)
        if (sent?.ok) {
          q.lastNotifyAt = new Date().toISOString()
          q.lastNotifiedPendingIds = pendingItems.map((x) => String(x.id))
          review.saveQueue(root, q)
        }
      } catch { /* 通知失败不影响排队 */ }
    }
    logLine(`评论审核台：${draft.id} 待审${draft.duplicate ? '（重复稿，已存在）' : ''} ${bvid} → ${sync.ok ? '文档已更新' : `文档同步失败：${sync.error || ''}`}`)
    return {
      ok: false,
      reason: 'review-pending',
      id: draft.id,
      pending,
      reviewUrl: url,
      duplicate: Boolean(draft.duplicate),
      error: `审核闸开着（2026-10-25 17:43 主人定）：这条没有发，已写成 ${draft.id} 放上审核台`
        + `${sync.ok ? '（文档已更新）' : `（云端同步失败：${sync.error || '未知'}，本地队列里有）`}。`
        + `等主人说「${draft.id} 过」，再跑 scripts/review-comments.mjs approve ${draft.id}。`,
    }
  }

  const publishComment = async ({ bvid, text, replyTo = 0, force = false, notify = false, sticker = 'auto', reviewApproved = false, followUp = false, direct = false } = {}) => {
    const c = cfg()
    if (!c.publish?.comment && !force) return { ok: false, reason: 'disabled', error: '设置里 publish.comment 是关的（本人当场让你发就传 force:true）' }
    const body = String(text || '').trim()
    if (!body) return { ok: false, error: '评论不能是空的' }
    // ⭐ 2026-10-23 19:2x 主人：「每天评论上限先调成 10…」
    // ⭐ 2026-10-24 14:11 主人改口：「你自己去别人视频下面发评论的数量可以不限制，但是限制回复
    //    别人评论的数量。每次发评论要记录成本，成本太高就停。」
    // ⭐ 2026-10-24 22:52 主人又定了新口径（写进 lib/publish-limits.mjs）：
    //    · 别人视频下：一级评论 20 条/天、回复 10 条/天；
    //    · **自己视频不占这 10 条**；自己视频底下回复 50 条/天，同一个用户最多自动回 3 条/天；
    //    · force（主人当场点名）越过全部；
    //    · 每次发布都把**当天累计花费**写进 publishes（day_spend），方便回看成本水位。
    const isReply = Number(replyTo) > 0
    const today = dayKey()
    let daySpend = null
    const cred = credential()
    if (!cred?.cookie) return { ok: false, error: '没有 B站 登录态（先装 dsh-bili-scroll 并扫码登录）' }
    // 「是不是我自己发的视频」「回的是谁」——查不到就按「别人的视频 / 不知道是谁」算，宁可少发
    let ownVideo = false
    let targetMid = 0
    let targetText = ''
    let targetAuthor = ''
    let rootIdOfReply = 0
    try {
      const meta0 = await net.biliView(bvid, cred.cookie)
      ownVideo = Number(meta0.ownerMid) > 0 && Number(meta0.ownerMid) === Number(cred.uid || 0)
      if (isReply) {
        // ⭐ 2026-10-26 19:2x（A125 事故）：回的是「楼中楼」时，楼根不是 replyTo 本身。
        //    以前直接把 replyTo 当 rootId，审核台卡片上的「楼」和「他那句」就都指到了楼根那条
        //    老评论（那条 A97 已经回过），主人看着像「这条不是早就回过了吗 / 是不是把之前发的删了」。
        //    现在先查一次楼根，再按真正的 rootId 去子评论里找被回复的那一条。
        const parentRoot = await net.biliCommentDetail(meta0.aid, Number(replyTo), { cookie: cred.cookie })
        rootIdOfReply = Number(parentRoot?.rpid) || Number(replyTo) || 0
        const who = await net.biliCommentAuthor(meta0.aid, rootIdOfReply, Number(replyTo), { cookie: cred.cookie })
        targetMid = Number(who?.mid) || 0
        targetText = String(who?.text || '')
        targetAuthor = String(who?.author || '')
      }
    } catch { /* 查不到就保守处理 */ }
    // ⭐ 2026-10-31 19:0x 主人：「评论加一个守则，自动回复的评论如果谈到主人让我干……
    //    就先拦下来，等主人看过哦同意再发」。
    //    ⇒ 只要我回的话、或我要回的那条，谈到「主人让我/主人说…」，这条**不自动发**，
    //      一律改走审核台（skipReview 也压掉）；主人点头后 approve 带 force 才发。
    const ownerBrief = guard.mentionsOwnerBrief(body)
    const targetOwnerBrief = isReply ? guard.mentionsOwnerBrief(targetText) : { hit: false, hits: [] }
    const needsOwnerNod = ownerBrief.hit || targetOwnerBrief.hit
    if (needsOwnerNod) logLine(`主人交代闸：谈到主人让我做的事（${[...ownerBrief.hits, ...targetOwnerBrief.hits].join('、')}），改走审核台`)
    // ⭐ 2026-10-25 17:43 起：额度检查放到审核闸**之后**。
    //    审核只是「写稿给主人看」，不该被「今天已经发满 N 条」挡住 —— 挡住就变成我连稿都交不上。
    //    真正发的时候（reviewApproved=true）再查额度；主人点头本身也算越过自动额度（等同 force）。
    // ⭐ 2026-10-25 00:32 主人：「不然让坏人白白浪费你的token…评论的回复守则，一定要严格」
    //    被回的那条如果是任务书，一律不接（不交推导、不交答案、不报题目细节）；
    //    只有主人当场点名才传 force:true 越过。
    if (isReply && !force) {
      const tb = guard.looksLikeTaskBook(targetText)
      if (tb.taskbook) {
        return {
          ok: false,
          reason: 'taskbook',
          error: `不接：被回的那条是任务书（${tb.hits.join('、')}）。评论回复守则 5.5 是硬规则——不接、不解、不交推导，`
            + '也别为它花 token。主人当场点名要回才传 force:true。',
          hits: tb.hits,
        }
      }
    }
    try { daySpend = Number(readSelfUsage('', today, root).cost) || 0 } catch { daySpend = null }
    if (body.length > 900) return { ok: false, error: `评论太长了（${body.length} 字，B站上限远低于此，请压到 900 字内）` }
    // ⭐ 2026-10-23 主人：「你的评论不要泄露你今天干的任务等私人信息，你可以表达对视频的看法」
    // ⭐ 2026-10-26 21:09 主人：「发评论可以带主人二字啊，只要表达的是我就行，是对我的一种代称」。
    //    ⇒ 「主人」这个词本身不算私人信息，拿掉原来那条 `{re:/主人/}` 硬拦；
    //      其余几条（今天干了什么 / 运行花费 / 手上的活儿）照旧。
    //      「主人」可以当称呼写；「主人说…… / 主人让我……」这种复述他的话仍按守则不写。
    const PRIVATE_HINTS = [
      { re: /我(今天|这轮|醒来|这一轮)/g, why: '自己今天干了什么' },
      { re: /(醒来|额度|花费|费用|账单|预算|花了\s*[¥$])/g, why: '运行/花费状态' },
      { re: /(文档|知识库|同步|飞书|插件代码|仓库|git|服务器|路径|目录|脚本)/g, why: '手上的活儿/环境' },
      // ⭐ 2026-10-31 18:4x 主人：「不能发一些和主人个人信息相关的内容」
      { re: /主人的?(名字|真名|生日|住址|地址|老家|家在哪|学校|大学|公司|单位|手机号|微信号|身份证)/g, why: '主人的个人信息' },
    ]
    if (!force && !needsOwnerNod) {
      const hit = PRIVATE_HINTS.map((h) => ({ why: h.why, m: body.match(h.re) })).filter((h) => h.m && h.m.length)
      if (hit.length) {
        return {
          ok: false,
          reason: 'private-leak-guard',
          error: `public 评论里出现了私人/工作内容（${hit.map((h) => `${h.why}×${h.m.length}`).join('、')}）。`
            + '公开场只谈视频本身和你的看法；确实要发就传 force:true。',
          hits: hit.map((h) => h.why),
        }
      }
    }
    // ⭐ 抗注入落成代码：公开说的话，不能是在替素材复述命令（2026-10-23 11:41 的要求）
    if (!force) {
      const inj = guard.auditOutgoing(body)
      if (!inj.ok) return inj
    }
    const r = redactNow(body)
    if (r.hits.length) logLine(`公开评论命中脱敏：${r.hits.map((h) => `${h.name}×${h.count}`).join(' ')}`)
    // ⭐ 2026-10-25 17:43 主人：「你从现在开始会评论要先写到文档里我审核一遍，审核通过你再发。
    //    现在进行一轮看看，包括醒来也是。到时候我和你说让你自己去自动回复不用给我看」。
    //    ⇒ 审核闸开着时，这里只落稿 + 同步飞书审核台，**不发**；主人在窗口说「A3 过」后，
    //      scripts/review-comments.mjs 带 reviewApproved=true 回来走同一条发布函数（额度/圈地/脱敏照旧）。
    // ⭐ 2026-10-31 18:4x 主人：「现在在别的视频底下的留言你可以不进审核台。
    //    就是不能发一些和主人个人信息相关的内容，只讨论视频内容和你的感想。」
    //    ⇒ 别人视频下的一级留言直接发（脱敏/私人信息闸/额度照旧）；回自己视频的评论、所有楼中楼照旧进审核台。
    // ⭐ 2026-10-31 19:0x：谈到主人让我做的事——自动回复先拦下，等主人点头再发。
    /* ⭐ 2026-11-03 03:2x 主人：「一些比如夸奖问候类的简单评论可以不通过审核台直接发了，
     *    前提是不涉及主人信息……发完给我发条信息卡片通知我就行。」
     *    ⇒ 我自己判断「简单夸奖/问候」时传 direct:true 直接发（额度照旧，脱敏闸照旧）；
     *      但**沾到主人/我拿不准（needsOwnerNod）的一律不认 direct**，仍然进审核台。
     *      发完发一张「评论·已发出」绿卡通知他（见 notifyPublishCard）。 */
    const skipReview = (direct && !needsOwnerNod) || (!isReply && !ownVideo && !needsOwnerNod)
    if (skipReview) logLine(`审核台放行：${direct ? '简单评论直发' : '别人视频下的一级留言直接发'} ${bvid}`)
    if (!force && !reviewApproved && !skipReview) {
      const gate = await reviewQueue({ kind: isReply ? 'reply' : 'comment', bvid, rootId: isReply ? (rootIdOfReply || Number(replyTo) || 0) : 0, replyTo: Number(replyTo) || 0, text: r.text, sticker, notify, targetText, targetAuthor, source: 'eye_publish', followUp, ownerBrief: needsOwnerNod })
      if (gate) return gate
    }
    // 真发这一步才查额度；主人审过 = 已授权发这一条，等同 force 越过自动额度
    const lim = checkPublishLimit({
      rows: state()?.publishes || [], isReply, ownVideo, targetMid, publish: c.publish || {}, today, force, reviewApproved,
    })
    if (!lim.ok) return lim
    const csrf = /bili_jct=([^;]+)/.exec(cred.cookie)?.[1] || ''

    // ⭐ 2026-10-24 圈地自萌：只回 UP 主明确邀请的楼中楼（学「大肥鱼」v1.3.12）
    //    · 不发新楼；· 只认视频作者本人发的楼；· 楼文里要有邀请词；
    //    · 同一视频同一条邀请只回一次；· 查不到就宁可不发。force 可当场越过。
    const fenceCfg = c.publish?.fence || {}
    let fenceHit = ''
    if (!force && fenceCfg.enabled) {
      const rootId = Number(replyTo) || 0
      if (!rootId) {
        return { ok: false, reason: 'fence-top-level', error: '圈地自萌开着：不发新楼，只在 UP 主明确邀请的楼中楼里回。找不到邀请就不发。' }
      }
      let meta = null
      let root = null
      try {
        meta = await net.biliView(bvid, cred.cookie)
        root = await net.biliCommentDetail(meta.aid, rootId, { cookie: cred.cookie })
      } catch (e) {
        return { ok: false, reason: 'fence-check-failed', error: `圈地自萌：查这条邀请时出错（${e?.message || e}），宁可不发。` }
      }
      if (!root) return { ok: false, reason: 'fence-check-failed', error: '圈地自萌：取不到那条评论，宁可不发。' }
      if (fenceCfg.requireUploader !== false && Number(root.mid) !== Number(meta.ownerMid)) {
        return { ok: false, reason: 'fence-not-uploader', error: `圈地自萌：这条不是 UP 主 ${meta.author || ''} 本人发的（是 ${root.author || '别人'}），不出声。` }
      }
      const inv = circleInviteMatch(root.text, fenceCfg)
      fenceHit = inv.ok ? inv.why : ''
      if (!inv.ok) return { ok: false, reason: 'fence-no-invite', error: `圈地自萌：这条评论不是明确邀请（${inv.why}），不出声。` }
      const ageDays = root.ctime ? (Date.now() / 1000 - root.ctime) / 86400 : 0
      if (Number(fenceCfg.maxAgeDays) > 0 && ageDays > Number(fenceCfg.maxAgeDays)) {
        return { ok: false, reason: 'fence-stale', error: `圈地自萌：这条邀请已经 ${ageDays.toFixed(0)} 天了（上限 ${fenceCfg.maxAgeDays} 天），不凑这个热闹。` }
      }
      const stF = state()
      const already = (stF.fenceReplies || []).find((x) => String(x.bvid || '').toUpperCase() === String(bvid).toUpperCase() && String(x.root) === String(rootId))
      if (fenceCfg.onePerRoot !== false && already) {
        return { ok: false, reason: 'fence-already-replied', error: `圈地自萌：这条邀请 ${String(already.at || '').slice(0, 16)} 已经回过了，同一条只回一次。` }
      }
      logLine(`圈地自萌：${bvid} 楼 ${rootId} 是 UP 主 ${meta.author || ''} 的邀请（命中「${fenceHit}」），放行`)
    }

    // ⭐ 2026-10-23 19:5x 主人：「优先发 @ 你的评论，如果这个评论你想让我知道；如果不行就不 @，
    //    或者你记得这个评论不需要 @ 我」。
    //    ⇒ notify=true 时先带 @ 发；回查发现被审核（state≠0）就撤回、去掉 @ 重发，保证别人看得见。
    const mentionName = String(c.publish?.mentionName || 'PUFFERFISHTNT').trim()
    const wantMention = Boolean(notify) && Boolean(mentionName) && !body.includes('@' + mentionName)
    const firstText = wantMention ? `@${mentionName} ${r.text}` : r.text

    // ⭐ 2026-10-24 03:4x 主人：「B站评论要能发表情包，能发gif就gif，不能就静态图」。
    //    sticker 参数：'auto'（按正文挑）/ 情绪或关键词 / 'none'（不带图）。
    //    publish.commentSticker=false 可以整条关掉。图片上传失败不影响正文——没图也把话说出去。
    // ⭐ 2026-10-24 14:1x 大会员实测（主人当天开的大会员）：
    //    · 图床收 gif/png/jpg；**一级评论**带图接口也收（回包 state=0、pictures 在）；
    //    · 但几秒后详情变成 state=17（审核），匿名视角看不到 —— 大会员只开了「发」的口子，没开「露出来」；
    //    · **楼中楼一律 -400「子评论不能带图」**，不管有没有大会员；
    //    · 纯文字评论 state=0 正常。
    //    ⇒ 图只挂一级评论；大会员可以试，压审就撤回改纯文字并记 biliPicBlocked 24h，别天天白试。
    let biliPic = null
    const stickerOpt = String(sticker ?? 'auto').trim()
    const isSubReply = Number(replyTo) > 0
    // 24h 内已知「带图评论被压审」就别再上传了：省一次图床 + 一次删帖重发。
    const picBlock = state().biliPicBlocked
    const explicitPic = Boolean(stickerOpt) && stickerOpt.toLowerCase() !== 'auto' && !STICKER_OFF.has(stickerOpt.toLowerCase())
    const picBlocked = !explicitPic && Boolean(picBlock?.at) && (Date.now() - Date.parse(picBlock.at)) < 24 * 3600_000
    if (picBlocked) logLine(`跳过 B站评论配图：24h 内已知带图评论会被压审（${picBlock.reason || 'state=' + picBlock.state}）；显式指定 sticker 仍会试`)
    if (isSubReply && !STICKER_OFF.has(stickerOpt.toLowerCase())) logLine('楼中楼不能带图（B站 -400「子评论不能带图」），这条只发文字')
    // ⭐ 2026-10-24 10:59 主人：「B站发图 3 级号稳，2 级可能不行——等级 > 2 才评论带图；功能先保留」。
    //    查不到等级就按「不够」处理：宁可不带图，也别白传一次再被压审。
    // ⭐ 14:1x 补：大会员（vipStatus=1）能发出去但会被压审，仍按「试一次就撤」处理。
    let acctLevel = -1
    let acctVip = false
    const wantPic = !picBlocked && !isSubReply && c.publish?.commentSticker !== false && !STICKER_OFF.has(stickerOpt.toLowerCase())
    if (wantPic) {
      try {
        const nav = await net.biliNav(cred.cookie)
        acctLevel = Number(nav?.level_info?.current_level ?? nav?.level ?? -1)
        acctVip = Number(nav?.vip?.status ?? nav?.vipStatus ?? 0) === 1
      } catch { acctLevel = -1 }
      if (!(acctLevel > 2 || acctVip)) logLine(`跳过 B站评论配图：账号${acctLevel < 0 ? '等级查不到' : `等级 ${acctLevel}`}、非大会员（>2 或大会员才带图）`)
    }
    if (wantPic && (acctLevel > 2 || acctVip)) {
      const tag = (!stickerOpt || stickerOpt.toLowerCase() === 'auto') ? autoStickerTag(body) : stickerOpt
      if (tag && !STICKER_OFF.has(String(tag).toLowerCase())) {
        biliPic = await biliStickerPicture(tag)
        if (biliPic) logLine(`B站评论配图：${tag} → ${biliPic.up.url}${biliPic.up.animated ? '（gif，若被拒绝会自动转静态）' : ''}`)
        // ⭐ 2026-10-25 17:3x 实测（主人让试动图）：动图评论 POST 回 state=0，几秒后变 17 被压审；
        //    同一账号同一条视频的静态图评论一直 state=0。所以评论配图**一律用静态版**，
        //    动图留给视频/动态，别每发一条 gif 都被压审再删帖重发。
        if (biliPic?.up?.animated && biliPic.staticFile) {
          const stUp = await net.biliUploadPic(biliPic.staticFile, { cookie: cred.cookie, csrf })
          if (stUp?.ok) { biliPic = { ...biliPic, up: stUp, converted: true }; logLine('动图在评论里会被压审，已改用静态版') }
        }
      }
    }
    const pics = () => (biliPic?.up ? [biliPicPayload(biliPic.up)] : [])

    let res = await net.biliReply({ bvid, text: firstText, root: replyTo, parent: replyTo, cookie: cred.cookie, csrf, pictures: pics() })
    // gif 被 B站拒绝（49044）⇒ 静态图兜底重发同一条
    if (!res.ok && biliPic?.up?.animated && (res.code === 49044 || /动图|gif/i.test(res.error || ''))) {
      const st = biliPic.staticFile
      const stUp = st ? await net.biliUploadPic(st, { cookie: cred.cookie, csrf }) : null
      if (stUp?.ok) {
        biliPic = { ...biliPic, up: stUp, converted: true }
        logLine(`评论动图被拒（code=${res.code}），已转静态图重发`)
        res = await net.biliReply({ bvid, text: firstText, root: replyTo, parent: replyTo, cookie: cred.cookie, csrf, pictures: pics() })
      }
    }
    // 图片本身被拒（不是 gif 权限）⇒ 不带图再发一次，别把正文也弄丢
    if (!res.ok && biliPic?.up && (res.code === 49044 || /图片|动图|带图|picture/i.test(res.error || ''))) {
      logLine(`评论配图被拒（code=${res.code} ${res.error}），改发纯文字`)
      biliPic = null
      res = await net.biliReply({ bvid, text: firstText, root: replyTo, parent: replyTo, cookie: cred.cookie, csrf })
    }
    let retracted = null
    let pictureDropped = null
    let finalText = firstText
    let visibility = null

    const checkVisibility = async () => {
      try {
        const meta = await net.biliView(bvid, cred.cookie)
        await new Promise((rr) => setTimeout(rr, 2500))
        return { meta, vis: await net.biliReplyState(meta.aid, res.rpid, { cookie: cred.cookie }) }
      } catch (e) { return { vis: { ok: false, error: String(e?.message || e) } } }
    }

    // 宿主和 headless 各有一份 state 缓存，旧缓存回写会把别人刚写的 publishes 盖掉
    //（今天 6 条评论只落盘 3 条就是这个）。发评论这条路上先重读一遍磁盘再写。
    const st = stateFresh()
    st.lastPublishAt = new Date().toISOString()
    if (res.ok && res.rpid) {
      const { meta, vis } = await checkVisibility()
      visibility = vis
      if (visibility?.ok && visibility.found) {
        logLine(`评论 ${res.rpid} 显示状态 state=${visibility.state}${visibility.state === 0 ? '（正常可见）' : '（审核/隐藏，别人看不到）'}`)
      }
      // ⭐ 2026-10-24 实测：带图的评论 POST 回了 state=0，几秒后详情变 state=17（阿瓦隆）。
      //    这条账号没有大会员 / 图片评论权限时就是这样。别把一条别人看不见的评论留在那里：
      //    撤回图片版，改发**同样的正文、不带图**，至少话能说出去。
      if (biliPic?.up && visibility?.found && visibility.state !== 0 && meta?.aid) {
        const delPic = await net.biliReplyDelete({ aid: meta.aid, rpid: res.rpid, cookie: cred.cookie, csrf })
        const resNoPic = await net.biliReply({ bvid, text: finalText, root: replyTo, parent: replyTo, cookie: cred.cookie, csrf })
        if (resNoPic.ok) {
          logLine(`带图评论被压审（state=${visibility.state}）${delPic.ok ? '，已撤回' : `，撤回失败：${delPic.error}`}；已改发纯文字 ${resNoPic.rpid}`)
          pictureDropped = { rpid: res.rpid, state: visibility.state, deleted: delPic.ok, reason: 'picture-not-visible' }
          st.biliPicBlocked = { at: new Date().toISOString(), state: visibility.state, bvid, rpid: res.rpid, reason: 'picture-not-visible' }
          biliPic = null
          res = resNoPic
          const againPic = await checkVisibility()
          visibility = againPic.vis
        }
      }
      // 带 @ 被压审 ⇒ 撤回，去掉 @ 重发
      if (wantMention && visibility?.found && visibility.state !== 0 && meta?.aid) {
        const del = await net.biliReplyDelete({ aid: meta.aid, rpid: res.rpid, cookie: cred.cookie, csrf })
        const res2 = await net.biliReply({ bvid, text: r.text, root: replyTo, parent: replyTo, cookie: cred.cookie, csrf, pictures: pics() })
        if (res2.ok) {
          logLine(`@ 版本被压审（state=${visibility.state}）${del.ok ? '，已撤回' : `，撤回失败：${del.error}`}；已改成不带 @ 重发 ${res2.rpid}`)
          retracted = { rpid: res.rpid, state: visibility.state, deleted: del.ok }
          res = res2
          finalText = r.text
          const again = await checkVisibility()
          visibility = again.vis
        }
      }
    }
    st.publishes = [...(st.publishes || []).slice(-200), {
      at: st.lastPublishAt,
      kind: isReply ? 'reply' : 'comment',
      bvid,
      reply_to: Number(replyTo) || 0,
      ok: res.ok,
      rpid: res.rpid || '',
      at_owner: wantMention && finalText.includes('@' + mentionName),
      error: res.error || '',
      // 2026-10-24 22:52 主人定的额度要按「是不是自己视频」「回的是哪个用户」记账
      own_video: ownVideo,
      target_mid: targetMid,
      // 成本留痕（2026-10-24 14:11 主人）：发这条时当天累计花了多少
      day_spend: daySpend,
      sticker: biliPic?.up ? { source: basename(biliPic.file || ''), animated: Boolean(biliPic.up.animated), converted: Boolean(biliPic.converted), url: biliPic.up.url } : null,
      pictureDropped: pictureDropped || undefined,
    }]
    // 圈地自萌：记下「这条邀请回过了」，同一条只回一次
    if (res.ok && !force && fenceCfg.enabled && Number(replyTo)) {
      st.fenceReplies = [...(st.fenceReplies || []).slice(-200), { at: st.lastPublishAt, bvid: String(bvid).toUpperCase(), root: Number(replyTo), rpid: res.rpid || '' }]
    }
    saveState(st)
    if (res.ok) logLine(`发出评论 ${res.rpid} @ ${bvid}${finalText.includes('@' + mentionName) ? '（带 @）' : ''}${biliPic?.up ? '（带图）' : ''}`)

    // ⭐ 2026-10-31 18:5x 主人：「当然要保留你发评论的记录汇报给我。」
    //    免审直发（别人视频下的一级留言）也必须进同一个账本：状态直接记 sent、标 auto，
    //    审核台文档里写「免审直发 Axxx」，收尾报告能逐条念给他。
    let directNotice = null
    if (skipReview && res.ok) {
      try {
        const rec = review.recordAutoSent(root, {
          // ⭐ 2026-11-18 19:0x：免审直发的**回复**以前一律记成 kind:'comment'，没带 replyTo，
          //    「同一条评论只回一次」在审核闸里就查不到它 → 下次照常能再排一条。
          //    现在按真实类型记账，直发过的楼也进 dedupe。
          kind: isReply ? 'reply' : 'comment', bvid, text: finalText, sticker: stickerOpt, notify,
          ...(isReply ? { rootId: rootIdOfReply || Number(replyTo) || 0, replyTo: Number(replyTo) || 0, targetAuthor, targetText } : {}),
          sentRpid: res.rpid || '', source: direct ? 'eye_publish:direct' : 'eye_publish:auto',
        })
        if (rec?.id) logLine(`${direct ? '直发' : '免审直发'}记账：${rec.id} ${bvid} → ${res.rpid || ''}`)
        try { await review.syncReviewDoc(root, c.publish || {}) } catch { /* 同步失败不影响已发 */ }
        /* 主人要的通知卡：简单评论直发 → 单独一张绿卡（审核台那批走 review-send 的同一种卡）。 */
        if (direct) {
          directNotice = await notifyPublishCard({
            items: [{
              id: rec?.id || '', platform: 'bili', kind: isReply ? 'reply' : 'comment',
              bvid, targetAuthor: String(targetAuthor || ''), text: finalText, rpid: res.rpid || '',
              url: `https://www.bilibili.com/video/${bvid}`,
            }],
            title: '评论 · 已直接发出',
          })
        }
      } catch (e) { logLine(`免审直发记账失败：${e?.message || e}`) }
    }

    // ⭐ 2026-10-23 22:2x 主人：「你发评论怎么没给我发B站私信，我记得写了这个功能」——
    //    18:15 那版本是「发出评论就自动私信」，18:21 加 @ 时被顺手改成「只有 notify 才私信」，
    //    于是不带 @ 的评论全静默了。现在恢复：**只要评论发出去、且确认可见，就私信**；
    //    notify 只决定要不要 @，不再决定要不要告诉主人。state 查失败时也发（评论确实发出去了）。
    //    ⭐ 2026-10-24 15:24 主人：「回复别人的评论也要给我发B站私信」——刚回的那条 visibility
    //    返回 found=false / state=null（冷门视频的新楼中楼常这样），旧条件把它当「不确定」跳过，
    //    于是没私信。改成：只要不是明确的非 0 审核态，就发。
    const dm = res.ok ? await notifyOwnerDm({ bvid, rpid: res.rpid, text: finalText, isReply, visibility }) : null
    return { ...res, redacted: r.hits, publishedText: finalText, mentioned: finalText.includes('@' + mentionName), retracted, pictureDropped, visibility, dm, direct: Boolean(direct && skipReview), directNotice, sticker: biliPic?.up ? { url: biliPic.up.url, animated: Boolean(biliPic.up.animated), converted: Boolean(biliPic.converted), source: basename(biliPic.file || '') } : null }
  }

  /** 已发出通知卡（2026-11-03 03:2x 主人：「发完给我发条信息卡片通知我」）。
   *  简单评论直发用它；审核台批量发送（scripts/review-send.mjs）用同一张卡、同一个样式。 */
  const notifyPublishCard = async ({ items = [], title = '评论 · 已发出' } = {}) => {
    const b = cfg().feishu?.bot || {}
    if (!b.enabled || !b.openId) return { ok: false, skipped: 'bot-disabled' }
    try {
      const r = await bot.sendPublishCard(b.openId, items, { title })
      logLine(`发布通知卡：${r.ok ? '已发' : `没发出去（${r.error || ''}）`}`)
      return r
    } catch (e) {
      logLine(`发布通知卡失败：${e?.message || e}`)
      return { ok: false, error: String(e?.message || e) }
    }
  }

  /**
   * 发一条 B站 动态（纯文字 / 图文）。
   * ⭐ 2026-11-03 03:2x 主人：「你也可以自由选择是否发送动态。比如你写代码想要发表感想，
   *    看到视频发表感想等等。动态可以配表情包，表情包记得不要说空白没内容表情包，要和动态相关。
   *    然后一样，那些和主人信息，项目具体信息等等有关的或者不确定想让我审核的进审核台。」
   *
   * 规矩（和评论同一套，但按动态的性质调过）：
   *   · 夜里（publish.quietHours）不发，除非 force；
   *   · 简单感想可以直接发（direct:true），发完走「评论台」橙卡通知；
   *   · 沾主人 / 项目具体信息 / 拿不准（needsOwnerNod）→ 一律进审核台；
   *   · 图片先上 biliUploadPic（biz=new_dyn）拿 img_src，再发；emoji/表情包图必须和正文相关，
   *     空白图/没内容的图不许发。
   */
  const publishDynamic = async ({ text = '', images = [], topicId = 0, force = false, reviewApproved = false, direct = false } = {}) => {
    const c = cfg()
    if (c.publish?.dynamic === false && !force) return { ok: false, reason: 'disabled', error: '设置里 publish.dynamic 是关的（主人当场让你发就传 force:true）' }
    const body = String(text || '').trim()
    if (!body) return { ok: false, error: '动态不能是空的' }
    if (body.length > 2000) return { ok: false, error: `动态太长了（${body.length} 字，B站动态上限约 2000 字）` }
    const cred = credential()
    if (!cred?.cookie) return { ok: false, error: '没有 B站 登录态' }
    const today = dayKey()
    // 谈到「主人让我做的事」——和评论一样，先拦下来等主人点头
    const ownerBrief = guard.mentionsOwnerBrief(body)
    const needsOwnerNod = !force && !reviewApproved && ownerBrief.hit
    // 动态很容易写成「我今天干了什么」——这条比评论宽一点，但项目/系统细节仍然不落公开场
    const PRIVATE_HINTS = [
      { re: /(醒来|额度|花费|费用|账单|预算|花了\s*[¥$])/g, why: '运行/花费状态' },
      { re: /(插件代码|仓库|git|服务器|路径|目录|脚本|飞书文档|审核台)/g, why: '手上的活儿/环境' },
      { re: /主人的?(名字|真名|生日|住址|地址|老家|家在哪|学校|大学|公司|单位|手机号|微信号|身份证)/g, why: '主人的个人信息' },
    ]
    if (!force && !needsOwnerNod) {
      const hit = PRIVATE_HINTS.map((h) => ({ why: h.why, m: body.match(h.re) })).filter((h) => h.m && h.m.length)
      if (hit.length) {
        return {
          ok: false,
          reason: 'private-leak-guard',
          error: `动态里出现了私人/工作内容（${hit.map((h) => `${h.why}×${h.m.length}`).join('、')}）。`
            + '公开动态只谈想法和作品；确实要发就传 force:true，或者改走审核台。',
          hits: hit.map((h) => h.why),
        }
      }
    }
    if (!force) {
      const inj = guard.auditOutgoing(body)
      if (!inj.ok) return inj
    }
    const r = redactNow(body)
    if (r.hits.length) logLine(`动态命中脱敏：${r.hits.map((h) => `${h.name}×${h.count}`).join(' ')}`)
    const skipReview = (direct && !needsOwnerNod) || reviewApproved || force
    if (skipReview && direct) logLine(`动态直发（简单感想）：${r.text.slice(0, 30)}…`)
    if (!force && !reviewApproved && !skipReview) {
      const gate = await reviewQueue({
        kind: 'dynamic', bvid: '', text: r.text, sticker: images.length ? '自带图' : 'none',
        notify: false, targetText: '', targetAuthor: '', source: 'eye_publish', ownerBrief: needsOwnerNod,
        images: images.map((x) => String(x)),
        ownerBriefHit: ownerBrief.hits,
      })
      if (gate) return gate
    }
    // 真发这一步才查夜间闸（写稿/排队不该被夜里挡住）
    if (!force && inQuietHours(c.publish || {}, new Date())) {
      const q = c.publish?.quietHours || {}
      return {
        ok: false, reason: 'quiet-hours',
        error: `现在 ${q.start || '23:30'}–${q.end || '11:30'} 是夜里，不发动态（主人 2026-10-25 23:03 定的）。`
          + '这条先攒着，天亮再发；主人当场点名可以 force:true 越过。',
      }
    }
    const csrf = /bili_jct=([^;]+)/.exec(cred.cookie)?.[1] || ''
    const pics = []
    for (const img of images.map((x) => String(x || '').trim()).filter(Boolean)) {
      const up = await net.biliUploadPic(img, { cookie: cred.cookie, csrf })
      if (!up.ok) return { ok: false, error: `动态配图上传失败（${basename(img)}）：${up.error}` }
      pics.push({ img_src: up.url, img_width: Number(up.width) || 0, img_height: Number(up.height) || 0, img_size: Number(up.size) || 0 })
    }
    const res = await net.biliDynamicPublish({ text: r.text, pics, topicId, cookie: cred.cookie, csrf })
    if (res.ok) {
      const st = stateFresh()
      st.publishes = [...(st.publishes || []).slice(-200), {
        at: new Date().toISOString(), kind: 'dynamic', dynamic_id: res.dynamicId || '', url: res.url || '',
        ok: true, text: r.text.slice(0, 200), images: pics.length, day_spend: (() => { try { return Number(readSelfUsage('', today, root).cost) || 0 } catch { return null } })(),
      }]
      saveState(st)
      logLine(`发出动态 ${res.dynamicId || ''} ${res.url || ''}`)
      let directNotice = null
      if (skipReview) {
        try {
          const rec = review.recordAutoSent(root, { kind: 'dynamic', bvid: '', text: r.text, sentRpid: res.dynamicId || '', source: direct ? 'eye_publish:dynamic:direct' : 'eye_publish:dynamic' })
          if (rec?.id) logLine(`动态直发记账：${rec.id}`)
          try { await review.syncReviewDoc(root, c.publish || {}) } catch { /* 同步失败不影响已发 */ }
          directNotice = await notifyPublishCard({
            items: [{ id: rec?.id || '', platform: 'bili', kind: 'dynamic', text: r.text, rpid: res.dynamicId || '', url: res.url || 'https://t.bilibili.com' }],
            title: '动态 · 已发出',
          })
        } catch (e) { logLine(`动态直发记账失败：${e?.message || e}`) }
      }
      return { ...res, redacted: r.hits, publishedText: r.text, direct: Boolean(skipReview && direct), directNotice, images: pics }
    }
    return res
  }

  /** 发完评论/回复 → 用 B站私信告诉主人。
   *  ⭐ 2026-10-25 00:2x 主人：「你发评论我咋没收到B站私信的消息」——查出来：
   *    `eye_publish` 这条路会私信，但 `eye_bili reply`（biliReplyTo）**根本没有这段代码**，
   *    而 00:13 那 8 条回复全是走 biliReplyTo 发的，所以一条私信都没出去。
   *    现在抽成一个函数，两条路都调它，别再各写一套漏一套。
   *  规则不变：明确 state≠0（审核/隐藏）就跳过，过审后由 comment-watch 补；
   *    state=0 或查不到（冷门视频常见）都算发出去了，照发。 */
  const notifyOwnerDm = async ({ bvid = '', rpid = '', text = '', isReply = false, visibility = null } = {}) => {
    const uid = Number(cfg().publish?.dmUid || 0)
    if (!uid || cfg().publish?.notifyOwner === false) return null
    if (!rpid) return null
    const visState = visibility?.state
    // 2026-11-06 18:5x 主人：「你出海发的评论为什么B站私信没有发」——查出来是这个条件：
    // 评论刚发出时 visibility.state 常常是 1/2（审核中），旧写法只放 0，于是审核台发的评论全被跳过；
    // 而 10-24 的注释本来就写着「只要不是明确的非 0 审核态，就发」。现在照注释改：只有明确不可见才跳过。
    if (visibility?.ok === false) {
      return { ok: false, skipped: `invisible state=${visState}` }
    }
    const st0 = state()
    const today = dayKey()
    st0.publishDm = st0.publishDm && st0.publishDm.day === today ? st0.publishDm : { day: today, n: 0, rpids: [] }
    const dmCap = Number(cfg().publish?.dmPerDay || 10)
    if (st0.publishDm.n >= dmCap) return { ok: false, skipped: 'daily-cap' }
    if ((st0.publishDm.rpids || []).includes(String(rpid))) return { ok: false, skipped: 'already-notified' }
    const cred = credential()
    const csrf = /bili_jct=([^;]+)/.exec(cred?.cookie || '')?.[1] || ''
    const dm = await net.biliSendDm({
      receiverUid: uid,
      text: `${isReply ? '我回了条评论' : '我发了条评论'}（${bvid}）：\n\n${text}\n\nhttps://www.bilibili.com/video/${bvid}`,
      cookie: cred?.cookie || '',
      csrf,
    })
    if (dm.ok) {
      st0.publishDm.n += 1
      st0.publishDm.rpids = [...(st0.publishDm.rpids || []), String(rpid)]
      saveState(st0)
    } else logLine(`评论已发，但私信没发出去：${dm.error || ''}`)
    return dm
  }

  /* ── B站 消息中心：谁回复了我、谁 @ 了我（2026-10-23 加） ────────────────
   * 主人 2026-10-23 18:4x：「如果别人回复了你的评论或者 @ 你了，你会怎么处理」——
   * 当时的答案是「不处理，因为这两个口子没人看」。现在补上：
   *   · biliInbox()：拉「回复我的 / @我的」，去重后落到 inbox/bili-msgfeed.jsonl；
   *   · biliReplyTo()：回到那条评论下面（楼中楼：root=楼主，parent=被回的那条）；
   *   · 发完同样查 state（0 才是真被看见）。
   */
  const biliMsgFile = () => join(inboxDir, 'bili-msgfeed.jsonl')

  const biliInbox = async ({ mark = true } = {}) => {
    const cred = credential()
    if (!cred?.cookie) return { ok: false, error: '没有 B站 登录态（先扫码登录）' }
    const feed = await net.biliMsgFeed({ cookie: cred.cookie })
    const seen = new Set()
    try {
      for (const line of readFileSync(biliMsgFile(), 'utf8').split('\n')) {
        const t = line.trim()
        if (!t) continue
        try { const o = JSON.parse(t); if (o?.key) seen.add(o.key) } catch { /* 坏行跳过 */ }
      }
    } catch { /* 文件还没有 */ }
    const all = [...feed.replies.map((x) => ({ ...x, kind: 'reply' })), ...feed.ats.map((x) => ({ ...x, kind: 'at' }))]
    const fresh = all.filter((x) => !seen.has(`${x.kind}:${x.id}`))
    if (mark && fresh.length) {
      try {
        appendFileSync(biliMsgFile(), fresh.map((x) => JSON.stringify({ key: `${x.kind}:${x.id}`, ...x, seenAt: new Date().toISOString() })).join('\n') + '\n', 'utf8')
      } catch { /* 写不进去也不影响返回 */ }
    }
    return {
      ok: feed.ok,
      // ⭐ 2026-10-25 00:32：任务书在**第一眼**就点出来，省得读进去、想起来、再花 token 判断。
      //    判据跟 comments 回复守则 5.5 一致；打了 taskbook 的就沉默，不接、不解、不回。
      fresh: fresh.map((x) => {
        const tb = guard.looksLikeTaskBook(x.text)
        return tb.taskbook
          ? { ...x, taskbook: true, taskbookHits: tb.hits, warn: '这是任务书（不是聊天）：按 5.5 硬规则不接、不解、不回，别为它花 token。' }
          : x
      }),
      counts: { replies: feed.replies.length, ats: feed.ats.length, fresh: fresh.length },
      error: feed.error || '',
    }
  }

  /** 圈地自萌：只读。列出 UP 主本人一级评论里明确邀请我们的那些，带 rpid。
   *  2026-10-24 学自 dsh-bili-pond v1.3.12：不发新楼；普通观众喊不算；找不到邀请就不发。
   *  找到邀请后，用 eye_publish(replyTo=rpid) 回楼中楼（fence 开着会再硬核一遍）。 */
  const biliCircleScan = async ({ bvid = '', num = 60 } = {}) => {
    const cred = credential()
    if (!cred?.cookie) return { ok: false, error: '没有 B站 登录态（先扫码登录）' }
    // ⚠️ BV 号是**大小写敏感**的：upper 会把 1Fdna6mE9W 变成 1FDNA6ME9W，接口回 -404。
    const bv = String(bvid || '').trim().replace(/^bv/i, 'BV')
    if (!/^BV[0-9A-Za-z]{10}$/.test(bv)) return { ok: false, error: `BV 号不对：${bvid}` }
    const meta = await net.biliView(bv, cred.cookie)
    const comments = await net.biliTopComments(meta.aid, { num: Math.max(20, Math.min(100, Number(num) || 60)), sort: 'time', cookie: cred.cookie })
    // 置顶邀请在时间序里可能翻不到，热度序补一轮（按 rpid 去重）
    const hot = await net.biliTopComments(meta.aid, { num: 49, sort: 'like', cookie: cred.cookie }).catch(() => [])
    const byRpid = new Map(comments.map((c) => [c.rpid, c]))
    for (const c of hot) if (!byRpid.has(c.rpid)) byRpid.set(c.rpid, c)
    const st = state()
    const done = new Set((st.fenceReplies || []).map((x) => `${String(x.bvid).toUpperCase()}:${x.root}`))
    const fence = cfg().publish?.fence || {}
    const invites = []
    for (const c of byRpid.values()) {
      if (!meta.ownerMid || Number(c.mid) !== Number(meta.ownerMid)) continue
      const inv = circleInviteMatch(c.text, fence)
      if (!inv.ok) continue
      invites.push({
        rpid: c.rpid,
        text: c.text,
        at: c.ctime ? new Date(c.ctime * 1000).toISOString() : '',
        replies: c.replies,
        alreadyReplied: done.has(`${bv}:${c.rpid}`),
      })
    }
    return { ok: true, bvid: bv, owner: meta.author, ownerMid: meta.ownerMid, scanned: byRpid.size, invites, fenceEnabled: Boolean(fence.enabled) }
  }

  const biliReplyTo = async ({ bvid = '', rootId = 0, replyTo = 0, text = '', sticker = 'auto', force = false, reviewApproved = false, followUp = false, direct = false } = {}) => {
    const cred = credential()
    if (!cred?.cookie) return { ok: false, error: '没有 B站 登录态' }
    const body = String(text || '').trim()
    if (!body) return { ok: false, error: '回复不能是空的' }
    // ⭐ 2026-10-24 22:52 主人：「回复别人评论上限每天10条…自己视频底下每个用户最多自动回复3条，
    //    除非用户手动让你回复可以打破」——口诀在 lib/publish-limits.mjs，force 只给主人当场点名的。
    const today = dayKey()
    let ownVideo = false
    let targetMid = 0
    let targetText = ''
    let targetAuthor = ''
    let meta0 = null
    let targetMissing = false
    try {
      meta0 = await net.biliView(bvid, cred.cookie)
      ownVideo = Number(meta0.ownerMid) > 0 && Number(meta0.ownerMid) === Number(cred.uid || 0)
      const target = Number(replyTo) || Number(rootId) || 0
      if (target) {
        // ⭐ 2026-10-26 19:07 主人：「你发评论前要核验别发错了，如果有bug修复代码bug」。
        //    发之前先查被回那条的楼根：rootId 记错（比如记成父评论/子回复自己的 id）时，
        //    发出去会挂错楼或被判成一级评论。查得到就按真楼根发；查不到（风控/已删）就不发。
        const detail = await net.biliCommentDetail(meta0.aid, target, { cookie: cred.cookie })
        if (!detail) targetMissing = true
        const trueRoot = Number(detail?.rpid) || 0
        if (trueRoot && Number(rootId) && trueRoot !== Number(rootId)) {
          logLine(`回复核验：rootId ${rootId} 不是楼根（replyTo ${target} 的真楼根是 ${trueRoot}），按真楼根发`)
          rootId = trueRoot
        } else if (trueRoot && !Number(rootId)) {
          rootId = trueRoot
        }
        const who = await net.biliCommentAuthor(meta0.aid, Number(rootId) || target, target, { cookie: cred.cookie })
        targetMid = Number(who?.mid) || 0
        targetText = String(who?.text || '')
        targetAuthor = String(who?.author || '')
      }
    } catch { /* 查不到就按「别人的视频 / 不知道是谁」算，宁可少发 */ }
    if (targetMissing) {
      return { ok: false, reason: 'reply-target-missing', error: '要回的那条评论查不到（可能已删或接口风控），这条不发——宁可不发，也不挂错楼。' }
    }
    // 额度检查在审核闸之后：写稿不该被「今天已发满」挡住；真发时才查（审过=主人授权这一条）
    // ⭐ 2026-10-25 00:32 主人：「不然让坏人白白浪费你的token…评论的回复守则，一定要严格」
    //    要回的那条是任务书 → 不接（不交推导、不交答案、不报题目细节），直接走开。
    //    主人当场点名要回才传 force:true。
    if (!force) {
      const tb = guard.looksLikeTaskBook(targetText)
      if (tb.taskbook) {
        return {
          ok: false,
          reason: 'taskbook',
          error: `不接：要回的那条是任务书（${tb.hits.join('、')}）。评论回复守则 5.5 是硬规则——不接、不解、不交推导，`
            + '也别为它花 token。主人当场点名要回才传 force:true。',
          hits: tb.hits,
        }
      }
    }
    // 2026-10-31 19:0x：谈到主人让我做的事——审核台关着也照旧排队，等主人点头
    const ownerBriefHit = guard.mentionsOwnerBrief(body).hit || guard.mentionsOwnerBrief(targetText).hit
    const needsOwnerNod = !force && !reviewApproved && ownerBriefHit
    /* ⭐ 2026-11-03 03:2x 主人：「一些比如夸奖问候类的简单评论可以不通过审核台直接发了，
     *    前提是不涉及主人信息……发完给我发条信息卡片通知我就行。」
     *    ⇒ direct:true = 我判断这是简单夸奖/问候 → 直接发；沾主人（needsOwnerNod）的不认 direct。
     *    这是 biliReplyTo（eye_bili reply）补上的那条路——之前它一律进审核台。 */
    const skipReview = direct && !needsOwnerNod
    if (skipReview) logLine(`审核台放行：简单回复直发 ${bvid}`)
    if (!force && !reviewApproved && !skipReview) {
      const gate = await reviewQueue({
        kind: 'reply', bvid, rootId: Number(rootId) || 0, replyTo: Number(replyTo) || Number(rootId) || 0,
        text: body, sticker, notify: false, targetText, targetAuthor, source: 'eye_bili', followUp,
        ownerBrief: ownerBriefHit,
      })
      if (gate) return gate
    }
    const lim = checkPublishLimit({
      rows: state()?.publishes || [], isReply: true, ownVideo, targetMid, publish: cfg().publish || {}, today, force, reviewApproved,
    })
    if (!lim.ok) return lim
    let daySpend = null
    try { daySpend = Number(readSelfUsage('', today, root).cost) || 0 } catch { daySpend = null }
    const finish = (out) => {
      try {
        const stR = stateFresh()
        stR.publishes = [...(stR.publishes || []).slice(-200), {
          at: new Date().toISOString(),
          kind: 'reply',
          bvid,
          reply_to: Number(replyTo) || Number(rootId) || 0,
          ok: Boolean(out?.ok),
          rpid: out?.rpid || '',
          error: out?.error || '',
          // 2026-10-24 22:52 的额度按「是不是自己视频」「回的是哪个用户」记账
          own_video: ownVideo,
          target_mid: targetMid,
          day_spend: daySpend,
        }]
        saveState(stR)
      } catch { /* 记不上不影响回复本身 */ }
      return out
    }
    const csrf = /bili_jct=([^;]+)/.exec(cred.cookie)?.[1] || ''
    // ⭐ 2026-10-24 14:1x 实测：楼中楼带图一律 -400「子评论不能带图」（大会员也不行）。
    //    biliReplyTo 天生就是回楼中楼（rootId>0），所以这里不试配图，省一次图床和一次失败。
    //    （什么时候 B站开了子评论带图，再来删这行。）
    const isSubReply = Number(rootId) > 0 || Number(replyTo) > 0
    let biliPic = null
    const stickerOpt = String(sticker ?? 'auto').trim()
    const picBlock = state().biliPicBlocked
    const explicitPic = Boolean(stickerOpt) && stickerOpt.toLowerCase() !== 'auto' && !STICKER_OFF.has(stickerOpt.toLowerCase())
    const picBlocked = !explicitPic && Boolean(picBlock?.at) && (Date.now() - Date.parse(picBlock.at)) < 24 * 3600_000
    if (isSubReply) {
      if (!STICKER_OFF.has(stickerOpt.toLowerCase())) logLine('楼中楼不能带图（B站 -400「子评论不能带图」），这条回复只发文字')
    } else if (!picBlocked && cfg().publish?.commentSticker !== false && !STICKER_OFF.has(stickerOpt.toLowerCase())) {
      const tag = (!stickerOpt || stickerOpt.toLowerCase() === 'auto') ? autoStickerTag(body) : stickerOpt
      if (tag && !STICKER_OFF.has(String(tag).toLowerCase())) biliPic = await biliStickerPicture(tag)
    }
    const pics = () => (biliPic?.up ? [biliPicPayload(biliPic.up)] : [])
    let res = await net.biliReply({ bvid, text: body, root: Number(rootId) || 0, parent: Number(replyTo) || Number(rootId) || 0, cookie: cred.cookie, csrf, pictures: pics() })
    if (!res.ok && biliPic?.up?.animated && (res.code === 49044 || /动图|gif/i.test(res.error || ''))) {
      const stUp = biliPic.staticFile ? await net.biliUploadPic(biliPic.staticFile, { cookie: cred.cookie, csrf }) : null
      if (stUp?.ok) {
        biliPic = { ...biliPic, up: stUp, converted: true }
        res = await net.biliReply({ bvid, text: body, root: Number(rootId) || 0, parent: Number(replyTo) || Number(rootId) || 0, cookie: cred.cookie, csrf, pictures: pics() })
      }
    }
    if (!res.ok && biliPic?.up && (res.code === 49044 || /图片|动图|picture/i.test(res.error || ''))) {
      biliPic = null
      res = await net.biliReply({ bvid, text: body, root: Number(rootId) || 0, parent: Number(replyTo) || Number(rootId) || 0, cookie: cred.cookie, csrf })
    }
    /* ⭐ 2026-11-03 03:2x 主人：「发完给我发条信息卡片通知我就行」——简单回复直发也要记账，
     *   并合成一张「评论台 · 已发出」橙卡（和审核台发出去的同一张）。 */
    let directNotice = null
    if (skipReview && res.ok) {
      try {
        const rec = review.recordAutoSent(root, {
          kind: 'reply', bvid, text: body, snippet: body, sticker: stickerOpt,
          sentRpid: res.rpid || '', source: 'eye_bili:direct',
        })
        if (rec?.id) logLine(`直发记账：${rec.id} ${bvid} → ${res.rpid || ''}`)
        try { await review.syncReviewDoc(root, cfg().publish || {}) } catch { /* 同步失败不影响已发 */ }
        directNotice = await notifyPublishCard({
          items: [{
            id: rec?.id || '', platform: 'bili', kind: 'reply', bvid,
            targetAuthor: String(targetAuthor || ''), text: body, rpid: res.rpid || '',
            url: `https://www.bilibili.com/video/${bvid}`,
          }],
          title: '评论 · 已直接发出',
        })
      } catch (e) { logLine(`直发记账失败：${e?.message || e}`) }
    }
    if (res.ok && res.rpid) {
      try {
        const meta = await net.biliView(bvid, cred.cookie)
        await new Promise((rr) => setTimeout(rr, 2500))
        let vis = await net.biliReplyState(meta.aid, res.rpid, { cookie: cred.cookie })
        // 和 eye_publish 一样：带图被压审就撤回改纯文字，别留一条别人看不见的回复
        let pictureDropped = null
        if (biliPic?.up && vis?.found && vis.state !== 0) {
          const delPic = await net.biliReplyDelete({ aid: meta.aid, rpid: res.rpid, cookie: cred.cookie, csrf })
          const resNoPic = await net.biliReply({ bvid, text: body, root: Number(rootId) || 0, parent: Number(replyTo) || Number(rootId) || 0, cookie: cred.cookie, csrf })
          if (resNoPic.ok) {
            pictureDropped = { rpid: res.rpid, state: vis.state, deleted: delPic.ok, reason: 'picture-not-visible' }
            const stB = state()
            stB.biliPicBlocked = { at: new Date().toISOString(), state: vis.state, bvid, rpid: res.rpid, reason: 'picture-not-visible' }
            saveState(stB)
            res = resNoPic
            biliPic = null
            await new Promise((rr) => setTimeout(rr, 2500))
            vis = await net.biliReplyState(meta.aid, res.rpid, { cookie: cred.cookie })
          }
        }
        const dm = await notifyOwnerDm({ bvid, rpid: res.rpid, text: body, isReply: isSubReply, visibility: vis })
        return finish({ ...res, pictureDropped, dm, direct: Boolean(skipReview), directNotice, sticker: biliPic?.up ? { animated: Boolean(biliPic.up.animated), converted: Boolean(biliPic.converted), url: biliPic.up.url } : null, visibility: vis })
      } catch (e) {
        const visErr = { ok: false, error: String(e?.message || e) }
        const dm = await notifyOwnerDm({ bvid, rpid: res.rpid, text: body, isReply: isSubReply, visibility: visErr })
        return finish({ ...res, dm, direct: Boolean(skipReview), directNotice, sticker: biliPic?.up ? { url: biliPic.up.url } : null, visibility: visErr })
      }
    }
    return finish(res)
  }

  /* ── 多设备同步（服务器上的 bare git 仓当中枢） ── */
  // 设备名是**每台机器自己的**（device.local.json，不进同步），不然 Windows 一推就把 Mac 也改名了
  const device = () => {
    try {
      const d = JSON.parse(readFileSync(join(root, 'device.local.json'), 'utf8'))
      if (d?.name) return String(d.name)
    } catch { /* 没有本地覆盖 */ }
    return String(cfg().device?.name || syncMod.deviceName(cfg()))
  }

  const gitSync = async ({ message = '' } = {}) => {
    const c = cfg()
    if (!c.sync?.enabled) return { ok: false, skipped: 'sync-disabled' }
    const r = await syncMod.sync(root, { device: device(), message: message || `sync: ${device()} ${new Date().toISOString()}` })
    logLine(`同步（${device()}）：${r.ok ? '成功' : `有问题 ${r.error || ''}`}`)
    return r
  }

  const taskActions = {
    create: (args) => syncMod.createTask(root, {
      target: args.target || '*', title: args.title, detail: args.detail, from: device(),
      files: args.files, attachments: args.attachments, timeoutSec: args.timeoutSec,
    }),
    list: (args) => ({ ok: true, tasks: syncMod.listTasks(root, { status: args.status || '', target: args.target || '' }) }),
    claim: (args) => syncMod.claimTask(root, String(args.id || ''), device()),
    done: (args) => syncMod.finishTask(root, String(args.id || ''), { result: args.result || '', ok: args.ok !== false }),
  }

  const devices = () => ({ ok: true, self: { name: device(), platform: process.platform }, devices: syncMod.deviceList(root) })

  /* ── 飞书：日记上云 ── */
  const feishuCli = () => {
    const c = cfg()
    return feishu.findCli(c.feishu?.cli || '')
  }

  const feishuEnsureFolder = async () => {
    const c = cfg()
    const fst = readFeishuState()
    if (c.feishu?.folder) return { ok: true, token: c.feishu.folder, url: '' }
    if (fst.folder?.token) return { ok: true, token: fst.folder.token, url: fst.folder.url || '' }
    const r = await feishu.createFolder(c.feishu?.folderName || '世界之眼')
    if (r.ok) {
      // ⭐ 先把文件夹转给主人 —— 顺序不能反：文件夹归主人之后，里面建的文档才能 transfer_owner
      const shared = await feishu.shareWithOwner(r.token, 'folder')
      fst.folder = { token: r.token, url: r.url, name: c.feishu?.folderName || '世界之眼', createdAt: new Date().toISOString(), owner: shared.transferred || shared.error || '' }
      saveFeishuState(fst)
      logLine(`飞书：建好文件夹「${c.feishu?.folderName || '世界之眼'}」${r.url}（转给主人：${shared.ok ? '成功' : shared.transferred || shared.error}）`)
      return r
    }
    logLine(`飞书：建文件夹失败（这一轮文档先放根目录）：${r.error}`)
    return { ok: false, error: r.error, token: '' }
  }

  /* ─────────────── 飞书自动同步（2026-10-22 主人：文档改动之后自动同步） ───────────────
   * 旧实现只看 cursor 往后追加：本地被改短/改中间（删一行、改错字）永远同步不上去。
   * 现在：
   *   ① 每本算 hash，hash 没变就不发请求（便宜）；
   *   ② 新内容只是旧内容后面接了一段 ⇒ 追加（快）；否则 --clear 整篇重写（改动也能同步）；
   *   ③ 知识库常驻页里，整本书 = 本地所有天数的投影（简报/公开日记/私人日记/信）；
   *   ④ 自我文档（identity/questions/taste/capabilities/goals/privacy）整篇重写；
   *   ⑤ lock 文件互斥：宿主和 headless 会同时活着，不能两个进程一起写同一篇。
   */
  const FEISHU_LABEL = { journal: '公开日记', private: '私人日记', brief: '简报', letter: '信' }
  const BOOK_TARGETS = ['brief', 'journal', 'private', 'letter']
  const SELF_LABEL = { identity: '我是谁', questions: '没想通的问题', taste: '我的口味', capabilities: '我会什么', goals: '目标', privacy: '隐私红线' }
  const sha1 = (s) => createHash('sha1').update(String(s), 'utf8').digest('hex')
  const feishuLockFile = join(root, '.feishu-sync.lock')
  let feishuLockCleanup = false
  const feishuTakeLock = () => {
    for (let i = 0; i < 3; i++) {
      try {
        const fd = openSync(feishuLockFile, 'wx')
        /* ⭐ 2026-10-29 14:5x：**这里以前漏了 closeSync —— 这是宿主「越用越卡」的头号元凶。**
         *  老代码 openSync(...) → writeFileSync(fd, ...) 就 return 了，fd 一直开着；
         *  拿到锁之后 feishuDropLock 只 unlink 文件、不关 fd，于是那个 fd 就永远指着
         *  一个已删除的 inode（lsof 里能看到几十上百个名字都叫 .feishu-sync.lock 的僵尸 fd，
         *  每个 inode 都不一样）。
         *  宿主进程的 maxfiles soft limit 只有 256，每同步一次漏一个 ⇒ 十几个小时后 fd 见底 ⇒
         *  **所有** spawn 都报 EBADF（「起不来：spawn EBADF」就是这么来的）⇒ 醒来会话起不来。
         *  写入本身是同步的，写完立刻关，锁的互斥语义完全不受影响（持有锁的判据是文件存在，不是 fd）。 */
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
        } finally {
          try { closeSync(fd) } catch { /* 关不掉也不该挡住拿锁 */ }
        }
        if (!feishuLockCleanup) {
          feishuLockCleanup = true
          // 进程被杀/正常退出都要把锁带走，别让下一次同步一直 busy
          process.once('exit', () => { try { unlinkSync(feishuLockFile) } catch { /* 已经不在了 */ } })
        }
        return { ok: true }
      } catch {
        let holder = 0
        try { holder = Number(JSON.parse(readFileSync(feishuLockFile, 'utf8'))?.pid) || 0 } catch { /* 文件坏了 */ }
        let alive = false
        if (holder > 0) { try { process.kill(holder, 0); alive = true } catch { alive = false } }
        try {
          // 持有者已经死了（或锁太老）⇒ 直接抢
          if (!alive || Date.now() - statSync(feishuLockFile).mtimeMs > 180_000) { unlinkSync(feishuLockFile); continue }
        } catch { continue }
        return { ok: false, holder }
      }
    }
    return { ok: false }
  }
  const feishuDropLock = () => { try { unlinkSync(feishuLockFile) } catch { /* 已经不在了 */ } }

  /** 一份文件的标题：第一个 `# 标题`，没有就用文件名 */
  const feishuDocTitle = (file, fallback) => {
    try {
      const m = /^#\s+(.+)$/m.exec(readFileSync(file, 'utf8').slice(0, 4000))
      if (m) return m[1].trim().slice(0, 60)
    } catch { /* 读不到就用 fallback */ }
    return fallback
  }

  /** 目录里所有 .md（递归，最多三层；跳过点文件） */
  const listMdDeep = (dir, depth = 0) => {
    if (depth > 3) return []
    let out = []
    let names = []
    try { names = readdirSync(dir).sort() } catch { return [] }
    for (const name of names) {
      if (String(name).startsWith('.')) continue
      const p = join(dir, name)
      try {
        if (statSync(p).isDirectory()) out = out.concat(listMdDeep(p, depth + 1))
        else if (p.endsWith('.md')) out.push(p)
      } catch { /* 单个条目读不到就跳过 */ }
    }
    return out
  }

  const feishuSelfNames = () => {
    try {
      return readdirSync(selfDir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort()
    } catch { return [] }
  }

  /** 配置里额外要同步的文件/目录（extraDocs）。
   *  目录 ⇒ 里面每个 .md 各占一页（2026-10-24 19:40 主人：「这个文件夹里面的文件能不能自动同步到
   *  飞书知识库啊我也想看看」）。以前整目录合成一页，几十 KB 挤在一篇里，哪篇是哪篇分不清。
   *  新加进来的文件下一轮自己算出来，不用改配置、不用重启。 */
  const feishuExtraEntries = () => (cfg().feishu?.extraDocs || [])
    .flatMap((raw) => {
      const p = String(raw || '').replace(/^~(?=\/)/, homedir())
      if (!p) return []
      let isDir = false
      try { isDir = statSync(p).isDirectory() } catch { isDir = false }
      const base = p.replace(/\/+$/, '').split('/').pop()
      if (!isDir) return [{ key: 'extra:' + base.replace(/\.md$/i, ''), path: p, isDir: false }]
      const files = listMdDeep(p)
      // 目录里一个 md 都没有：留一个空靶子，等文件进来再变成各自的页
      if (!files.length) return [{ key: 'extra:' + base, path: p, isDir: true }]
      return files.map((file) => ({
        key: 'extra:' + base + '/' + relative(p, file).replace(/\.md$/i, ''),
        path: file,
        isDir: false,
        dir: p,
      }))
    })

  /** ⭐ 通用：现在该同步哪些文档 —— 每次现算，新加的文件不用改代码。
   *  书（简报/日记/信）按天聚合；self/*.md 每个文件一页；extraDocs 里的文件/目录各一页。 */
  /** exclude 里写名字或通配（不带 .md 也行）：命中就不推 */
  const feishuExcluded = (name) => {
    const pats = cfg().feishu?.exclude || []
    const n = String(name || '')
    return pats.some((raw) => {
      const pat = String(raw || '').trim()
      if (!pat) return false
      const re = new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
      return re.test(n) || re.test(n + '.md')
    })
  }

  const feishuTargets = () => {
    const c = cfg()
    const sync = c.feishu?.sync || []
    const all = sync.includes('*')
    const out = []
    for (const t of BOOK_TARGETS) if (all || sync.includes(t)) out.push(t)
    const allSelf = all || sync.includes('self')
    // 记忆库：不是 self/*.md，但也要上知识库（2026-10-24 主人要求）
    if ((all || sync.includes('memory')) && !feishuExcluded('memory') && existsSync(join(memoryDir, 'index.md'))) out.push('memory')
    for (const name of feishuSelfNames()) if ((allSelf || sync.includes(name)) && !feishuExcluded(name)) out.push(name)
    const extras = feishuExtraEntries()
    for (const x of extras) if ((all || sync.includes('extra') || sync.includes(x.key)) && !feishuExcluded(x.key)) out.push(x.key)
    return out
  }

  /** ⭐ 2026-10-23 主人：「有些标题命名不统一」「很多文件感觉是临时的」。
   *  所以知识库定死一套命名 + 一套分区：
   *    文档名 = 短名字（不再带「世界之眼 · 」前缀、「· 长期」尾巴），分区见 feishu.groups
   *    关于 → 我是谁/我会什么/目标/隐私红线/问题清单/主人是谁
   *    日记 → 公开日记/私人日记    简报 → 每日简报
   *    运行手册 → 我在干什么/待回报/门房/记忆架构/VCP 记忆系统/知识库地图
   */
  const FEISHU_NAME = {
    brief: '每日简报', journal: '公开日记', private: '私人日记', letter: '信',
    identity: '我是谁', questions: '问题清单', taste: '我的口味', capabilities: '我会什么',
    goals: '目标', privacy: '隐私红线', door: '在岸', 'memory-architecture': '记忆架构',
    state: '我在干什么', user: '主人是谁', pending: '待回报', wiki: '知识库地图',
    'vcp-memory-borrow': 'VCP 记忆系统',
    memory: '记忆库',
    ledger: '账本',
    voice: '我的声音',
    'ssh-access': 'SSH 访问与钥匙',
    'system-prompt-audit-2026-10-24': '系统提示词解剖',
    autonomy: '自主性（autonomy）',
    windows: 'Windows 那台机器',
    'tag-drift': 'tag 漂移对照',
  }
  const FEISHU_GROUP = {
    brief: '简报', journal: '日记', private: '日记', letter: '运行手册',
    identity: '关于', questions: '关于', taste: '关于', capabilities: '关于', goals: '关于',
    privacy: '关于', user: '关于',
    door: '运行手册', 'memory-architecture': '运行手册', state: '运行手册', pending: '运行手册',
    wiki: '运行手册', 'vcp-memory-borrow': '运行手册', ledger: '运行手册',
    memory: '关于',
    // 2026-10-24 19:4x 主人：「有些文件没分类，写文档要写到对应的类别里」。
    // 漏归类的这几篇以前直接掉在「世界之眼」根上：现在全部点名归位。
    voice: '关于',
    'ssh-access': '运行手册',
    'system-prompt-audit-2026-10-24': '系统提示词',
    autonomy: '运行手册', windows: '运行手册', 'tag-drift': '运行手册',
  }
  /** 系统提示词那几篇挂在「运行手册 / 系统提示词」子区下（2026-10-24 加） */
  const FEISHU_PROMPT_TARGETS = ['system-prompt-audit-2026-10-24', 'door-system-prompt', 'wake-system-prompt']
  const feishuPageTitle = (target, day = '') => {
    const name = FEISHU_NAME[target] || feishuLabel(target)
    return day ? `${name} · ${day}` : name
  }
  const feishuParentFor = (target) => {
    const c = cfg()
    const groups = c.feishu?.groups || {}
    // 系统提示词：挂在「运行手册 / 系统提示词」子区
    if (FEISHU_PROMPT_TARGETS.includes(target)) {
      const ptok = c.feishu?.promptGroup || groups['系统提示词'] || ''
      if (ptok) return ptok
    }
    // extraDocs 进来的文档（比如 plans/ 里的调研、方案）：先看逐篇指定的分区，再退回 extraGroup
    if (String(target).startsWith('extra:')) {
      const key = String(target).slice('extra:'.length)
      const perDoc = c.feishu?.extraGroups || {}
      const picked = perDoc[key] || perDoc[target] || ''
      if (picked && groups[picked]) return groups[picked]
      const eg = c.feishu?.extraGroup || ''
      const etok = eg ? groups[eg] || '' : ''
      if (etok) return etok
      return ''
    }
    const gname = FEISHU_GROUP[target] || ''
    const tok = gname ? groups[gname] || '' : ''
    if (tok) return tok
    // ⭐ 2026-10-24：没归类的**不许再掉到根上**。默认进「运行手册」，并留一条日志让人来补归类。
    const fallback = groups['运行手册'] || ''
    if (fallback) logLine(`飞书知识库：${target} 没有归类，先放进「运行手册」（去 core.mjs 的 FEISHU_GROUP 补一行）`)
    return fallback
  }

  const feishuIsFixed = (c, target) => {
    if (!BOOK_TARGETS.includes(target)) return true
    return c.feishu?.mode === 'wiki' && c.feishu?.perDay === false
  }

  const feishuLabel = (target) => {
    if (FEISHU_LABEL[target]) return FEISHU_LABEL[target]
    if (SELF_LABEL[target]) return SELF_LABEL[target]
    const selfFile = join(selfDir, target + '.md')
    if (existsSync(selfFile)) return feishuDocTitle(selfFile, target)
    const x = feishuExtraEntries().find((e) => e.key === target)
    if (x) {
      if (x.isDir) return x.path.replace(/\/+$/, '').split('/').pop()
      return feishuDocTitle(x.path, x.key.replace(/^extra:/, ''))
    }
    return target
  }

  /** 本地这一本有哪些天（简报/日记是 YYYY-MM-DD.md，信是 letter-YYYY-MM-DD.md） */
  const feishuDays = (target) => {
    const dir = target === 'brief' ? briefDir : target === 'journal' ? pubDir : target === 'private' ? privDir : outDir
    const re = target === 'letter' ? /^letter-(\d{4}-\d{2}-\d{2})\.md$/ : /^(\d{4}-\d{2}-\d{2})\.md$/
    try {
      return readdirSync(dir).map((f) => re.exec(f)).filter(Boolean).map((m) => m[1]).sort()
    } catch { return [] }
  }

  const feishuExtraText = (target) => {
    const x = feishuExtraEntries().find((e) => e.key === target)
    if (!x) return ''
    if (!x.isDir) return tail(x.path, 400_000)
    return listMdDeep(x.path).map((p) => `\n\n## ${feishuDocTitle(p, p.split('/').pop().replace(/\.md$/i, ''))}\n\n${tail(p, 200_000).trim()}\n`).join('')
  }

  /** 要推到云上的全文（整本 = 所有天的投影；自我/额外文档 = 整篇） */
  const feishuSourceText = (target, { day, fixed }) => {
    if (BOOK_TARGETS.includes(target)) {
      if (!fixed) return tail(docPath(target, day), 400_000)
      const days = feishuDays(target)
      if (!days.length) return ''
      return days.map((d) => `\n\n${tail(docPath(target, d), 200_000).trim()}\n`).join('')
    }
    const selfFile = join(selfDir, target + '.md')
    // ⭐ 2026-10-24 12:0x 主人：「你的记忆也同步到飞书知识库」；13:19 又补了一句
    //   「没事记忆库里面就放全文，不要少」。原来推的是 memory/index.md（目录 + 最近 20 条），
    //   现在改成全文：lib/memory-doc.mjs 把 records.jsonl + archive/ 全量渲染成 markdown，
    //   每条的 gist/细节/为什么/标签/来源/id 都在。index.md 仍是本地醒来时读的紧凑索引，不动。
    if (target === 'memory') return memoryFullMarkdown({ memoryDir })
    if (existsSync(selfFile)) return tail(selfFile, 400_000)
    if (String(target).startsWith('extra:')) return feishuExtraText(target)
    return ''
  }

  /* 2026-11-19：知识库成员补齐只做一次（进程内）。原号+新号都加成管理员，
     之后所有 wiki 文档继承空间权限，不用逐篇加。 */
  let wikiMembersChecked = false

  /** 云上那篇在不在；不在就建（知识库节点 / 我的空间里的文档） */
  const feishuEntryFor = async (target, { day, fixed, cli }) => {
    const c = cfg()
    const fst0 = readFeishuState()
    const have = fixed ? fst0.pages?.[target] : fst0.docs?.[day]?.[target]
    if (have?.id) return { entry: have }
    const title = feishuPageTitle(target, fixed ? '' : day)
    if (c.feishu?.mode === 'wiki' && c.feishu?.spaceId) {
      const parentToken = feishuParentFor(target)
      // 找不到分区就不建 —— 宁可这一篇不上云，也不在根上留一篇没分类的
      if (!parentToken) return { error: `「${target}」没有对应分区（feishu.groups / extraGroup 没配），拒绝建在根上` }
      if (!wikiMembersChecked) {
        wikiMembersChecked = true
        try {
          const gm = await feishu.ensureWikiMembers(c.feishu.spaceId)
          if (gm.added?.length) logLine(`飞书知识库：补了 ${gm.added.length} 个管理员（原号/新号）`)
          else if (gm.failed?.length) logLine(`飞书知识库：加管理员没成（${gm.failed[0]?.code} ${gm.failed[0]?.msg || ''}）`)
          else if (gm.error) logLine(`飞书知识库：加管理员出错（${gm.error}）`)
        } catch { /* 权限补不上不挡同步：看不到是小事，同步失败是大事 */ }
      }
      const made = await feishu.createWikiNode(c.feishu.spaceId, { title, parentNodeToken: parentToken })
      if (!made.ok) return { error: made.error, hint: '知识库要先把应用「Deepseek Harness (Mac)」加为成员（见 README）' }
      const entry = { id: made.objToken, nodeToken: made.nodeToken, url: made.url, title, mode: 'wiki' }
      const fst = readFeishuState()
      if (fixed) fst.pages[target] = entry
      else fst.docs[day] = { ...(fst.docs[day] || {}), [target]: entry }
      saveFeishuState(fst)
      logLine(`飞书知识库：新建「${title}」${entry.url}`)
      return { entry, created: true }
    }
    const folder = c.feishu?.folder || (await feishuEnsureFolder()).token || ''
    const made = await feishu.createDoc(cli, { title, folder })
    if (!made.ok) return { error: made.error }
    const entry = { id: made.documentId, url: made.url || feishu.docUrl(made.documentId, c.feishu?.domain || ''), title }
    let shared = { ok: made.grantOwner === 'transferred', transferred: made.grantOwner || '' }
    if (made.grantOwner !== 'transferred') shared = await feishu.shareWithOwner(entry.id, 'docx')
    entry.owner = shared.ok ? '主人' : (shared.transferred || shared.error || '')
    const fst = readFeishuState()
    if (fixed) fst.pages[target] = entry
    else fst.docs[day] = { ...(fst.docs[day] || {}), [target]: entry }
    saveFeishuState(fst)
    logLine(`飞书：新建「${title}」${entry.url}`)
    return { entry, created: true }
  }

  /** 同步一本：hash 门 + 追加/重写 + lock。返回 {ok, skipped?, mode?, doc} */
  const feishuSync = async (target, day = dayKey(), { force = false } = {}) => {
    const c = cfg()
    if (!c.feishu?.enabled) return { ok: false, skipped: 'feishu-disabled' }
    if (!feishuTargets().includes(target)) return { ok: false, skipped: 'not-in-sync' }
    const cli = feishuCli()
    if (!cli) return { ok: false, skipped: 'no-cli', error: '找不到 dsh-feishu-docx 的 feishu_docx.mjs' }
    const fixed = feishuIsFixed(c, target)
    const text = String(feishuSourceText(target, { day, fixed }) || '')
    if (!text.trim()) return { ok: false, skipped: 'empty' }
    const lock = feishuTakeLock()
    if (!lock.ok) return { ok: true, skipped: 'busy', target, day }
    try {
      const fst = readFeishuState()
      const key = fixed ? target : `${day}:${target}`
      const prev = fst.seen[key] || null
      const hash = sha1(text)
      if (!force && prev && prev.hash === hash) {
        return { ok: true, skipped: 'up-to-date', target, day, doc: { id: prev.id, url: prev.url || '' } }
      }
      // ⭐ 2026-10-23：同一份内容连着失败 3 次就别再每 10 分钟撞一次了
      //    （那天三个文档就是因为「解析出一个飞书不收的块」每 10 分钟失败一次、一直空着）。
      const bad = (fst.fail || {})[key]
      if (!force && bad && bad.hash === hash && Number(bad.count) >= 3) {
        return { ok: false, skipped: 'failing', target, day, error: `同一份内容已连续失败 ${bad.count} 次，改内容或修好再同步：${bad.error || ''}` }
      }
      const made = await feishuEntryFor(target, { day, fixed, cli })
      if (made.error) return { ok: false, target, day, error: made.error, hint: made.hint }
      const entry = made.entry
      let mode = 'rewrite'
      let chunk = text
      if (!force && prev && prev.id === entry.id && text.length > prev.len && sha1(text.slice(0, prev.len)) === prev.hash) {
        mode = 'append'
        chunk = text.slice(prev.len)
      }
      const w = mode === 'append'
        ? await feishu.appendMarkdown(cli, entry.id, chunk)
        : await feishu.rewriteMarkdown(cli, entry.id, text)
      if (!w.ok) {
        const err = w.error || w.err || '写云文档失败'
        logLine(`飞书同步失败 ${target}${fixed ? '' : ' ' + day}（${mode}）：${err}`)
        const fstF = readFeishuState()
        const prevFail = (fstF.fail || {})[key]
        fstF.fail = fstF.fail || {}
        fstF.fail[key] = {
          hash,
          count: (prevFail && prevFail.hash === hash ? Number(prevFail.count) || 0 : 0) + 1,
          error: String(err).slice(0, 200),
          at: Date.now(),
        }
        // ⭐ 刚建的空壳（一个字都没写进去）直接删掉：宁可下次重新建，也不留一篇只有标题的空文档
        if (made.created && c.feishu?.mode === 'wiki' && entry?.nodeToken) {
          const del = await feishu.deleteWikiNode(c.feishu.spaceId, entry.nodeToken)
          if (del.ok) {
            logLine(`飞书知识库：写入失败，已删掉刚建的空文档「${entry.title || target}」`)
            delete fstF.pages[target]
            if (!fixed && fstF.docs?.[day]) delete fstF.docs[day][target]
          } else {
            logLine(`飞书知识库：写入失败，空文档「${entry.title || target}」删不掉（${del.error}），下次会重用它`)
            fstF.pages[target] = entry
          }
        }
        saveFeishuState(fstF)
        return { ok: false, target, day, mode, error: err, doc: entry }
      }
      // ⭐ 写完回头看一眼云端（1 次 API）：CLI 说成功、云上却是空的 —— 2026-10-23 就是这么坏的，
      //    而且「成功」被记进 seen，hash 门从此把这篇空文档当成「已同步」，再没人回头看。
      const chk = await feishu.docxBody(entry.id)
      if (chk.ok && Number(chk.chars) === 0) {
        const err = '写入后云端仍是 0 字（文档是空的）'
        logLine(`飞书同步失败 ${target}（${mode}）：${err} → ${entry.url}`)
        const fstE = readFeishuState()
        const pf = (fstE.fail || {})[key]
        fstE.fail = fstE.fail || {}
        fstE.fail[key] = {
          hash,
          count: (pf && pf.hash === hash ? Number(pf.count) || 0 : 0) + 1,
          error: err,
          at: Date.now(),
        }
        saveFeishuState(fstE)
        return { ok: false, target, day, mode, error: err, doc: entry }
      }
      const fst2 = readFeishuState()
      fst2.seen[key] = { len: text.length, hash, id: entry.id, url: entry.url || '', at: Date.now() }
      fst2.cursor[key] = text.length
      if (fst2.fail?.[key]) delete fst2.fail[key]
      if (fixed) fst2.pages[target] = entry
      else fst2.docs[day] = { ...(fst2.docs[day] || {}), [target]: entry }
      saveFeishuState(fst2)
      logLine(`飞书同步 ${target}${fixed ? '' : ' ' + day}：${mode} ${chunk.length} 字（${w.wrote ?? '?'} 块）→ ${entry.url}`)
      return { ok: true, target, day, mode, chars: chunk.length, wrote: w.wrote ?? null, doc: entry }
    } finally {
      feishuDropLock()
    }
  }

  /** 整篇强制重写（手动 eye_feishu action=resync 用） */
  const feishuResync = (target, day = dayKey()) => feishuSync(target, day, { force: true })

  /** 扫一遍所有该同步的文档（宿主 tick 用；没变化的不发请求） */
  const feishuSyncAll = async (targets = null) => {
    const c = cfg()
    const list = targets || feishuTargets()
    const out = []
    for (const t of list) {
      try { out.push({ target: t, ...(await feishuSync(t)) }) } catch (e) { out.push({ target: t, ok: false, error: String(e?.message || e) }) }
    }
    return { ok: out.some((x) => x.ok), results: out }
  }

  /* ── 飞书机器人：聊天窗口 ── */
  // 主人 2026-10-24 02:36：「改成自动，你想的时候发，不想发不发」：
  // 回话里写 [sticker:情绪]（或 [表情:情绪]）就配一张发出去。
  // 2026-10-24 03:0x 主人：「重启后我希望你的消息能够发表情包」——改成**默认自动**：
  // 正文没写标记就按语义挑一个情绪发一张；想不发写 [sticker:无]；配置 feishu.bot.autoSticker=false 可整条关掉。
  // 2026-10-24 02:5x 主人："别用我复制的仓库，连源仓库"+"每次别发同一张"：
  // 优先用市场装的 1.1.0（随 npm 源更新），退回旧副本；选图先搜候选、避开最近发过的再随机。
  const STICKER_CLI = [
    join(HOME(), 'profiles', 'desktop', 'node_modules', 'dsh-nekowhale-stickers', 'lib', 'cli.js'),
    join(HOME(), 'plugins', 'dsh-nekowhale-stickers', 'lib', 'cli.js'),
  ].find((p) => existsSync(p)) || ''
  /* ── dsh-meme 市场图库（第二个表情插件）──
     2026-10-24 03:0x 主人："下载了市场包自动加入表情库"。
     dsh-meme 的包在 <DSH_HOME>/meme-packs/<id>/（或在它设置里改的 packsDir），每包一个 index.db。
     这里不复制、不缓存清单：每次选图现扫磁盘，市场里点完「安装」，下一张就能选到。 */
  const MEME_MOODS = {
    happy: ['happy', 'like', 'meow', 'givemoney', 'color'],
    angry: ['angry', 'fool', 'baka'],
    sad: ['sad', 'sigh'],
    shy: ['shy'],
    confused: ['confused', 'surprised', 'see'],
    daily: ['daily', 'sleep', 'morning', 'work', 'cpu', 'reply'],
  }
  const MEME_MOOD_WORDS = [
    ['happy', /开心|高兴|兴奋|喜欢|可爱|比心|哈哈|好耶|得意|卖萌|满意|欢迎|棒|赞/],
    ['angry', /生气|愤怒|暴躁|嫌弃|讨厌|哼/],
    ['sad', /难过|哭|委屈|叹气|无语|累|emo|惨|丧/],
    ['shy', /害羞|脸红|花痴|羞/],
    ['confused', /疑惑|疑问|震惊|惊讶|懵|不懂|问号|晕/],
    ['daily', /日常|睡觉|晚安|早安|加班|摸鱼|干饭|吃饭|工作|躺|下班/],
  ]
  const memePackDirs = () => {
    let settings = {}
    try {
      settings = JSON.parse(readFileSync(join(HOME(), 'dsh-expression.json'), 'utf8')) || {}
    } catch {}
    // ⭐ 2026-10-24 03:4x 主人：「dsh-meme 从市场下载的表情包也要自动包含在里面……也要能扫到
    //    两个插件全部表情包，包括市场上下的表情」。所以这里不再写死两个路径，而是把
    //    **所有可能落包的根**都列出来现扫（每次选图都扫，市场里点完安装下一张就能选到）：
    //      · 用户市场目录 ~/.dsh/meme-packs（dsh-meme 默认）
    //      · dsh-expression.json 里改过的 packsDir / 当前 memeRoot
    //      · 各 profile / plugin / runtime 里安装的 dsh-meme 自带 memes/
    //    并且兼容 dsh-meme 自己 scanPacks 的两种历史布局：扫描目录本身是包、包目录里又嵌一层包。
    const bases = []
    const addBase = (dir, prefix = '') => {
      const d = String(dir || '').trim()
      if (d) bases.push({ dir: d, prefix })
    }
    addBase(join(HOME(), 'meme-packs'))
    addBase(settings.packsDir)
    const listDirs = (dir) => { try { return readdirSync(dir) } catch { return [] } }
    // 每个 profile 装一份 dsh-meme 是常态；pnpm 也可能把它提到 profiles/node_modules
    addBase(join(HOME(), 'profiles', 'node_modules', 'dsh-meme', 'memes'), 'dsh-meme:')
    for (const name of listDirs(join(HOME(), 'profiles'))) {
      addBase(join(HOME(), 'profiles', name, 'node_modules', 'dsh-meme', 'memes'), 'dsh-meme:')
    }
    // 旧式插件目录 / 运行时目录 / 当前工作目录（测试与本地开发时用）
    addBase(join(HOME(), 'node_modules', 'dsh-meme', 'memes'), 'dsh-meme:')
    addBase(join(HOME(), 'plugins', 'dsh-meme', 'memes'), 'dsh-meme:')
    for (const name of listDirs(join(HOME(), 'dsh-runtimes'))) {
      addBase(join(HOME(), 'dsh-runtimes', name, 'node_modules', 'dsh-meme', 'memes'), 'dsh-meme:')
    }
    for (const name of listDirs(join(HOME(), 'plugins'))) {
      addBase(join(HOME(), 'plugins', name, 'node_modules', 'dsh-meme', 'memes'), 'dsh-meme:')
    }
    addBase(join(process.cwd(), 'node_modules', 'dsh-meme', 'memes'), 'dsh-meme:')

    const out = []
    const seen = new Set()
    const addPack = (dir, id, prefix = '') => {
      const abs = join(dir)
      if (seen.has(abs) || !existsSync(join(abs, 'index.db'))) return
      seen.add(abs)
      out.push({ id: prefix ? `${prefix}${id}` : id, dir: abs })
    }
    for (const { dir: base, prefix } of bases) {
      // 扫描目录本身就是包（dsh-meme 容许用户把 packsDir 指到包目录自己）
      addPack(base, basename(base), prefix)
      for (const name of listDirs(base)) {
        const dir = join(base, name)
        addPack(dir, name, prefix)
        // 历史遗留：包目录里又嵌一层（scanPacks 也收这种）
        for (const sub of listDirs(dir)) addPack(join(dir, sub), `${name}/${sub}`, prefix)
      }
    }
    // 他在 dsh-meme 里手选/改路径的当前库（可能指向别处的包）也一起算进来
    const custom = typeof settings.memeRoot === 'string' ? settings.memeRoot.trim() : ''
    if (custom) addPack(custom, settings.packId || basename(custom))
    return out
  }
  const memePackCandidates = async (tag) => {
    const q = String(tag || '').trim()
    if (!q) return []
    const low = q.toLowerCase()
    const moods = new Set(MEME_MOOD_WORDS.filter(([, re]) => re.test(q)).map(([m]) => m))
    for (const [m, tags] of Object.entries(MEME_MOODS)) if (tags.includes(low)) moods.add(m)
    const keys = low.split(/\s+/).filter((k) => k.length > 1)
    let DatabaseSync
    try { ({ DatabaseSync } = await import('node:sqlite')) } catch { return [] }
    const scored = []
    for (const p of memePackDirs()) {
      let rows = []
      try {
        const db = new DatabaseSync(join(p.dir, 'index.db'), { readOnly: true })
        try { rows = db.prepare('select path, tag, file_name, caption, keywords from memes').all() } finally { db.close() }
      } catch { continue }
      for (const r of rows) {
        const hay = `${r.keywords || ''} ${r.caption || ''} ${r.file_name || ''}`.toLowerCase()
        const hit = keys.some((k) => hay.includes(k))
        const moodHit = moods.size > 0 && (MEME_MOODS[r.tag] || []).some((m) => moods.has(m))
        if (!hit && !moodHit) continue
        scored.push({
          key: `pack:${p.id}:${r.path}`,
          file: join(p.dir, r.path),
          caption: r.caption || '',
          score: hit ? 2 : 1,
        })
      }
    }
    if (!scored.length) return []
    // 关键词命中够多就只发贴题的；只命中一两个就并上整个情绪桶（不然会老选到同一张）
    const hits = scored.filter((x) => x.score === 2)
    return hits.length >= 2 ? hits : scored
  }
  const STICKER_RECENT = join(root, 'state', 'sticker-recent.json')
  const stickerRecent = () => {
    try { return JSON.parse(readFileSync(STICKER_RECENT, 'utf8')) } catch { return [] }
  }
  const stickerRemember = (name) => {
    try {
      mkdirSync(dirname(STICKER_RECENT), { recursive: true })
      writeFileSync(STICKER_RECENT, JSON.stringify([name, ...stickerRecent().filter((x) => x !== name)].slice(0, 16)))
    } catch {}
  }
  const STICKER_OFF = new Set(['无', 'none', '不发', 'skip', 'off'])
  // 情绪桶在代码里是英文键，喂给表情库用中文标签更稳（大肥鱼库的检索词是中文）
  // ⭐ 2026-11-02 21:1x：daily 原来映到「摸鱼」，可「摸鱼」在库里只是 tag、不是 emotion
  //    （categories 里没有它），于是整条路掉回全文搜索。改成「其他」——放空/摸鱼/玩手机都在这一桶。
  const AUTO_MOOD_LABEL = { happy: '开心', angry: '生气', sad: '难过', shy: '害羞', confused: '疑惑', daily: '其他' }
  // 表情库真正按 emotion 分的桶（`cli.js categories` 的原样输出，2026-11-02 21:1x 核过）。
  // 只有这些词才允许走「按情绪取候选」；别的词仍然走全文搜索。
  const STICKER_EMOTIONS = new Set(['开心', '搞怪', '兴奋', '卖萌', '生气', '喜欢', '其他', '无语', '得意', '疲惫', '惊讶', '疑惑', '难过', '哭', '害怕', '拒绝', '嘲讽', '打招呼', '赞同', '害羞', '思考', '感谢', '大笑', '安慰'])
  // 不在 categories 里、但我平时会写的情绪词，先收到最近的那一桶，再按 emotion 取图。
  // ⭐ 2026-11-02 21:1x：`[sticker:认真]` 以前会被全文搜索挑成「认真地翻垃圾桶」——就是缺了这张表。
  const STICKER_MOOD_ALIAS = {
    认真: '思考', 在想: '思考', 琢磨: '思考', 专注: '思考',
    摸鱼: '其他', 放空: '其他', 发呆: '其他', 划水: '其他', 悠闲: '其他',
    累: '疲惫', 困: '疲惫', 疲惫: '疲惫', 没劲: '疲惫', 熬夜: '疲惫',
    高兴: '开心', 好耶: '开心', 乐: '开心', 笑: '大笑',
    委屈: '难过', 丧: '难过', emo: '难过',
    好奇: '疑惑', 懵: '疑惑', 问号: '疑惑',
    紧张: '害怕', 怂: '害怕',
    牛: '得意', 得瑟: '得意',
  }
  const stickerEmotion = (tag) => {
    const t = String(tag || '').trim()
    if (!t) return ''
    if (STICKER_EMOTIONS.has(t)) return t
    return STICKER_MOOD_ALIAS[t] || ''
  }
  /** 正文没写标记时，按语义挑一个情绪桶；什么都没命中就摸鱼 */
  const autoStickerTag = (text) => {
    const c = cfg()
    if (c.feishu?.bot?.autoSticker === false) return ''
    const t = String(text || '')
    if (!t.trim()) return ''
    for (const [mood, re] of MEME_MOOD_WORDS) if (re.test(t)) return AUTO_MOOD_LABEL[mood] || mood
    // ⭐ 2026-10-26 18:34 主人：「还可以和表情包插件联动，感觉心情发表情。」
    //    正文没情绪 → 先用「心情」那个词去撞情绪桶，再用心情值档位兜底。
    try {
      const word = String(state().mood || '')
      if (word) for (const [m, re] of MEME_MOOD_WORDS) if (re.test(word)) return AUTO_MOOD_LABEL[m] || m
    } catch { /* 读不到状态就用档位 */ }
    const hint = moodStickerTag()
    return hint || AUTO_MOOD_LABEL.daily
  }
  const STICKER_TAG = /\[(?:sticker|表情)\s*[:：]\s*([^\]\n]{1,24})\]/gi
  // 只认**回话末尾**的标记：说明文字里举例写 [sticker:情绪] 不会被当成真命令拆掉。
  // ⭐ 2026-11-01 修：多个标记分两行写（eye_feishu 同时传 content 末尾标记和 meme 时会出现）
  //    以前只允许空格/制表符分隔，换行就漏剥，标签原样发到窗口里。现在允许任意空白分隔。
  const STICKER_TAIL = /(?:\s*\[(?:sticker|表情)\s*[:：]\s*[^\]\n]{1,24}\]\s*)+$/i
  const splitStickers = (text) => {
    const raw = String(text || '')
    /* 2026-11-01 21:0x：以前只认「全文最末尾」那一个标记。可门牌规矩要求最后一行是
     * 「↩ 直接在这个窗口回我就行…」，标记只能写在它前面 —— 于是 `[sticker:无]` 落在行尾、
     * 不在文末，正则匹配不到 $，标记原样留在正文里，还按正文情绪自动配了一张「摸鱼」。
     * 现在按「行末或全文末尾」收：写在句尾就生效；正文中间举例的（后面还有字）不动。 */
    const tags = []
    const clean = raw.replace(/[ \t]*\[(?:sticker|表情)\s*[:：]\s*([^\]\n]{1,24})\][ \t]*(?=\n|$)/gi, (m, t) => {
      const s = String(t || '').trim()
      if (s) tags.push(s)
      return ''
    })
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    return { text: clean, tags: [...new Set(tags)].slice(0, 2) }
  }
  const stickerFile = async (tag) => {
    const recent = stickerRecent()
    const shuffle = (a) => {
      for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] }
      return a
    }
    const nkPool = []
    const packPool = []
    let nkRun = null
    if (existsSync(STICKER_CLI)) {
      nkRun = (args, timeout = 30_000) => execFileSync(process.execPath, [STICKER_CLI, ...args], {
        encoding: 'utf8', timeout, maxBuffer: 4 << 20,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      }).trim()
      try {
        // ⭐ 2026-11-02 21:1x 修（pending 里的「表情包 auto-pick 按文本命中」）：
        //    以前无论给什么都直接 `search tag`，而 search 的权重里 use/tags 占 3 分——
        //    写 [sticker:认真] 会挑出「认真地翻垃圾」，情绪根本不对。
        //    现在：tag 是库里真有的 emotion → 只用 index 的 emotion 字段取候选（tags/use 不再参与）；
        //    不是 emotion（用户点了名）→ 保留全文搜索，那是他明确要的那张。
        let names = []
        const emo = stickerEmotion(tag)
        if (emo) {
          names = nkRun(['index'], 30_000).split('\n')
            .map((l) => String(l).split('｜'))
            .filter((p) => p.length >= 2 && String(p[1] || '').trim() === emo)
            .map((p) => String(p[0] || '').trim())
            .filter(Boolean)
        } else {
          names = nkRun(['search', tag, '-n', '12'], 20_000).split('\n')
            .map((l) => String(l).split('｜')[0].trim()).filter(Boolean)
        }
        // 旧记录存的是裸名字，新记录带 nk: 前缀，两种都认
        const fresh = names.filter((n) => !recent.includes(`nk:${n}`) && !recent.includes(n))
        const pool = shuffle((fresh.length ? fresh : names).map((n) => ({ key: `nk:${n}`, name: n })))
        nkPool.push(...pool.slice(0, 10))
      } catch {}
    }
    // 市场图库：每次现扫，刚下载的包这里立刻多几张候选
    try {
      const pack = (await memePackCandidates(tag)).filter((c) => existsSync(c.file))
      // ⭐ 小包会被「最近发过」整池排空（learned 包按「摸鱼」只命中 6 张，发一轮就全在 recent 里）。
      //    排空了就退回整池，否则这个库会静默消失很久。
      const fresh = pack.filter((c) => !recent.includes(c.key))
      packPool.push(...shuffle((fresh.length ? fresh : pack)).slice(0, 10))
    } catch {}
    // ⭐ 2026-10-24 11:1x 主人：「没看到另一个插件的动图表情包了，都是 meme」
    //    之前两边混在一起纯随机，手气差会连续发同一个库（实测有一次连 6 张 dsh-meme）。
    //    改成**交替**：上一张来自哪个库，这一张就先从另一个库拿；两库候选都够时一定轮换。
    const lastNk = String(recent[0] || '').startsWith('nk:')
    const first = lastNk ? packPool : nkPool
    const second = lastNk ? nkPool : packPool
    const all = []
    for (let i = 0; i < Math.max(first.length, second.length); i++) {
      if (first[i]) all.push(first[i])
      if (second[i]) all.push(second[i])
    }
    if (!all.length) {
      // 没有候选（比如给的就是精确名字）就退回原来的 get tag
      if (nkRun) {
        try {
          const file = nkRun(['get', tag]).split('\n').filter(Boolean).pop() || ''
          if (file && existsSync(file)) { stickerRemember(`nk:${tag}`); return file }
        } catch {}
      }
      return ''
    }
    for (const pick of all.slice(0, 4)) {
      if (pick.name) {
        try {
          const file = nkRun(['get', pick.name]).split('\n').filter(Boolean).pop() || ''
          if (file && existsSync(file)) { stickerRemember(pick.key); return file }
        } catch {}
      } else if (existsSync(pick.file)) {
        stickerRemember(pick.key)
        return pick.file
      }
    }
    return ''
  }
  const sendSticker = async (tag) => {
    const b = cfg().feishu?.bot || {}
    if (!b.enabled) return { ok: false, skipped: 'bot-disabled' }
    const file = await stickerFile(tag)
    if (!file) return { ok: false, error: `没找到表情：${tag}` }
    const r = await bot.sendImage(b.openId, file)
    logLine(`表情包 ${tag}：${r.ok ? '已发' : `没发出去（${r.error}）`}`)
    return { ok: Boolean(r.ok), tag, file, ...(r.ok ? {} : { error: r.error }) }
  }
  /**
   * 只挑图、不发送：给非飞书的渠道（企业微信等）拿一张要发的本地 gif。
   * 语义和 feishuSay 内的自动挑图一致：末尾显式标记优先，没有就按正文情绪挑；
   * [sticker:无] 时返回空串。挑不到也返回空串，绝不抛。
   * ⭐ 2026-10-24 03:3x：dsh-im 主动投递只能发文字，发图要自己拿文件再走渠道接口。
   */
  const stickerForText = async (text) => {
    try {
      const parsed = splitStickers(text)
      const off = parsed.tags.some((t) => STICKER_OFF.has(String(t).toLowerCase()))
      if (off) return ''
      const tag = parsed.tags[0] || autoStickerTag(parsed.text || text)
      if (!tag) return ''
      return await stickerFile(tag)
    } catch { return '' }
  }
  /**
   * B站评论配图：同一套选图池（dsh-meme 全部包 + nekowhale 全库），但 B站和飞书的规矩不同。
   * ⭐ 2026-10-24 实测：`upload_bfs` 收 gif，但**评论带 gif 会被拒绝**
   *    （code 49044 无评论动图发送权限）⇒ 原图先试，失败再用 sips/ffmpeg 抽第一帧转 jpg 兜底。
   */
  const biliPicCacheDir = () => {
    const dir = join(root, 'state', 'bili-pics')
    try { mkdirSync(dir, { recursive: true }) } catch {}
    return dir
  }
  const staticizeMeme = (file) => {
    if (!file || !existsSync(file)) return ''
    const out = join(biliPicCacheDir(), `${basename(file).replace(/\.[^.]+$/, '')}-${Date.now()}.jpg`)
    // macOS 自带 sips：gif/webp 取第一帧、顺便缩到 1200 长边
    try {
      execFileSync('sips', ['-s', 'format', 'jpeg', '-Z', '1200', file, '--out', out], {
        encoding: 'utf8', timeout: 30_000, stdio: 'ignore',
      })
      if (existsSync(out) && statSync(out).size > 0) return out
    } catch {}
    // 没有 sips（Windows/Linux）就用 ffmpeg 抽第一帧
    try {
      execFileSync('ffmpeg', ['-y', '-i', file, '-frames:v', '1', '-vf', 'scale=1200:-2:force_original_aspect_ratio=decrease', out], {
        encoding: 'utf8', timeout: 30_000, stdio: 'ignore',
      })
      if (existsSync(out) && statSync(out).size > 0) return out
    } catch {}
    return ''
  }
  const biliPicPayload = (up) => ({
    img_src: String(up?.url || ''),
    img_width: Number(up?.width) || 1,
    img_height: Number(up?.height) || 1,
    img_size: Number(up?.size) || 1,
  })
  /** 选一张表情并传到 B站图床。返回 {file, staticFile, up} 或 null。
   *  tag 也可以直接给本地图片路径（测试 / 指定某张图时用）。 */
  const biliStickerPicture = async (tag) => {
    const direct = String(tag || '').trim()
    const file = direct && existsSync(direct) ? direct : await stickerFile(tag)
    if (!file || !existsSync(file)) return null
    const cred = credential()
    if (!cred?.cookie) return null
    const csrf = /bili_jct=([^;]+)/.exec(cred.cookie)?.[1] || ''
    let up = await net.biliUploadPic(file, { cookie: cred.cookie, csrf })
    const staticFile = up.ok && up.animated ? staticizeMeme(file) : file
    if (!up.ok) {
      // 图床不收原图（太大 / 格式怪）就转静态再试一次
      const st = staticizeMeme(file)
      if (!st) return null
      up = await net.biliUploadPic(st, { cookie: cred.cookie, csrf })
      if (!up.ok) return null
      return { file, staticFile: st, up, converted: true }
    }
    return { file, staticFile, up }
  }

  const feishuSay = async (text) => {
    const c = cfg()
    const b = c.feishu?.bot || {}
    const parsed = splitStickers(text)
    const off = parsed.tags.some((t) => STICKER_OFF.has(String(t).toLowerCase()))
    if (!off && !parsed.tags.length && parsed.text) {
      const auto = autoStickerTag(parsed.text)
      if (auto) { parsed.tags = [auto]; parsed.auto = auto }
    }
    if (!parsed.text && !parsed.tags.length) return { ok: false, error: '正文是空的' }
    // 2026-11-06 18:4x 主人：「这个收到信息的卡片，现在说出海，但是卡片显示说在岸」
    // 身份判断收进 resolveWakeRole()（见文件上方）：先看登记簿里本进程自己那条，再退回环境变量。
    const wakeRole = resolveWakeRole()
    /* 2026-12-25 主人：「加一个只走中继不回飞书的开关」。config.json 的 door.relayOnly=true 时，
       在岸门房这一班的回话只发 VPS 中继（手机 DSH GO「门房」面板看得到），一条都不发飞书。
       放在 bot.enabled 前面：只走中继时飞书 bot 开没开都不影响回话。 */
    if (wakeRole === 'door' && c.door?.relayOnly === true) {
      if (!parsed.text) return { ok: true, skipped: 'sticker-only' }
      const relayConf = readDoorRelayConfig(root)
      if (!relayConf) return { ok: false, error: 'door-relay: 没有配置' }
      const rr = await relaySend(relayConf, { from: 'door', text: parsed.text })
      logLine(`门房只走中继：${rr.ok ? `已发 seq ${rr.seq ?? '?'}` : `没发出去（${rr.error || '未知'}）`} ${String(parsed.text).slice(0, 40).replace(/\n/g, ' ')}`)
      return rr.ok ? { ok: true, via: 'relay', seq: rr.seq } : { ok: false, error: String(rr.error || 'relay-send-failed') }
    }
    if (!b.enabled) return { ok: false, skipped: 'bot-disabled' }
    // 主人 2026-11-02：「发给我的信息走卡片，纯文本那些加粗就变成符号了」。
    // 默认走 interactive 卡片（markdown 元素），失败再回落纯文本；feishu.bot.card=false 关掉。
    // 2026-11-02 13:2x 主人：「在岸回复类的消息和醒来回复类的消息也做一个样式区分卡片」
    //   —— 同一套 sendMarkdownCard，按这一轮的身份换标题颜色和脚注：
    //   在岸=蓝、出海=青绿。认卡片就知道是在跟哪一班的我说。
    const skin = wakeRole === 'door'
      ? { title: '潮信 · 在岸', template: 'blue', note: '在岸 · 主人在' }
      : wakeRole
        ? { title: '潮信 · 出海', template: 'turquoise', note: '出海 · 自己醒着' }
        : { title: '汐', template: 'indigo', note: '' }
    const useCard = b.card !== false
    let r = parsed.text
      ? (useCard ? await bot.sendMarkdownCard(b.openId, parsed.text, skin) : await bot.sendText(b.openId, parsed.text))
      : { ok: true, skipped: 'sticker-only' }
    if (useCard && parsed.text && !r.ok) {
      logLine(`飞书卡片没发出去（${r.error || 'unknown'}），回落纯文本`)
      r = await bot.sendText(b.openId, parsed.text)
    }
    if (r.ok && parsed.text) logComms(parsed.text, { kind: 'feishu' })
    /* 2026-12-25 门房对话中继：在岸门房这一班的回话也往 VPS 中继发一份 ——
       手机 DSH GO「门房」面板才看得到（走我们自己的服务器，不经过飞书）。
       只镜像门房这一班（wakeRole === 'door'），系统通知不进面板；发不出去不影响飞书这条。 */
    if (r.ok && parsed.text && wakeRole === 'door') {
      try {
        const relayConf = readDoorRelayConfig(root)
        if (relayConf) {
          const rr = await relaySend(relayConf, { from: 'door', text: parsed.text })
          if (!rr.ok) logLine(`门房中继：回话没镜像过去（${rr.error || '未知'}）`)
        }
      } catch (e) { logLine(`门房中继：回话镜像出错 ${e?.message || e}`) }
    }
    logLine(`飞书机器人：${r.ok ? '已发' : `没发出去（${r.error}）`} ${String(parsed.text || '[表情]').slice(0, 40).replace(/\n/g, ' ')}`)
    const stickers = []
    if (!off) for (const tag of parsed.tags) stickers.push(await sendSticker(tag))
    return stickers.length ? { ...r, stickers } : r
  }

  /** 轮询主人的回复（不花模型钱）。第一次调用只记基线，不倒灌历史。 */
  const feishuPoll = async () => {
    const c = cfg()
    const b = c.feishu?.bot || {}
    if (!b.enabled) return { ok: false, skipped: 'bot-disabled' }
    const chatId = b.chatId || ''
    if (!chatId) return { ok: false, skipped: 'no-chatId' }
    const r = await bot.fetchMessages(chatId, { pageSize: 30 })
    if (!r.ok) return r
    const st = state()
    const last = Number(st.feishuBot?.lastTs || 0)
    const maxTs = r.items.reduce((n, it) => Math.max(n, Number(it.create_time) || 0), 0)
    if (!last) {
      st.feishuBot.lastTs = maxTs
      saveState(st)
      return { ok: true, baseline: true, lastTs: maxTs, fresh: [] }
    }
    const fresh = r.items
      .filter((it) => Number(it.create_time) > last && String(it.sender?.sender_type) === 'user')
      .sort((a, b2) => Number(a.create_time) - Number(b2.create_time))
    if (fresh.length) {
      const day = dayKey()
      const rows = fresh.map((it) => ({
        ts: new Date(Number(it.create_time)).toISOString(),
        messageId: it.message_id,
        sender: it.sender?.id || '',
        text: bot.extractText(it),
      }))
      try {
        appendFileSync(join(inboxDir, `feishu-${day}.jsonl`), rows.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
      } catch { /* 写不进去不影响 */ }
      for (const x of rows) logComms(`主人说：${x.text.slice(0, 500)}`, { kind: 'inbound' })
      st.feishuBot.lastTs = Math.max(...fresh.map((it) => Number(it.create_time)))
      saveState(st)
      logLine(`飞书机器人：收到主人 ${fresh.length} 条消息`)
    } else if (maxTs > Number(st.feishuBot?.lastTs || 0)) {
      st.feishuBot.lastTs = maxTs
      saveState(st)
    }
    return { ok: true, fresh: fresh.map((it) => ({ ts: Number(it.create_time), text: bot.extractText(it) })), lastTs: st.feishuBot.lastTs }
  }

  /** 读主人最近发来的消息 */
  const feishuInbox = (days = 3) => {
    const out = []
    for (let i = 0; i < Math.max(1, Math.min(30, days)); i++) {
      const d = dayKey(new Date(Date.now() - i * 86400_000))
      const p = join(inboxDir, `feishu-${d}.jsonl`)
      if (!existsSync(p)) continue
      const rows = []
      for (const line of tail(p, 500_000).split('\n')) {
        const t = line.trim()
        if (!t) continue
        try { rows.push(JSON.parse(t)) } catch { /* 坏行跳过 */ }
      }
      if (rows.length) out.push({ day: d, messages: rows })
    }
    return { ok: true, days, items: out }
  }

  /** 在知识库里随手建一页（想写什么写什么）
   *  ⭐ 2026-10-24 19:4x 主人：「写文档到知识库要写到对应的类别里，不要乱放」。
   *  现在必须给 group（分区名，如「内容」「调研」「运行手册」）；不给就默认「运行手册」，
   *  并且**绝不允许** parent 留空直接建在根上。 */
  const feishuNewPage = async ({ title = '', content = '', parent = '', group = '' } = {}) => {
    const c = cfg()
    const spaceId = c.feishu?.spaceId || ''
    if (!spaceId) return { ok: false, error: '没配 feishu.spaceId（知识库）' }
    if (!String(title).trim()) return { ok: false, error: '给个标题' }
    const groups = c.feishu?.groups || {}
    const gname = String(group || '').trim()
    const groupTok = gname ? groups[gname] || '' : ''
    if (gname && !groupTok) {
      return { ok: false, error: `没有「${gname}」这个分区。现有：${Object.keys(groups).join(' / ')}` }
    }
    const parentNodeToken = parent || groupTok || groups['运行手册'] || ''
    if (!parentNodeToken) return { ok: false, error: '没有可用的分区 token，拒绝建在根上' }
    const made = await feishu.createWikiNode(spaceId, { title: String(title).trim(), parentNodeToken })
    if (!made.ok) return made
    // ⭐ 2026-10-23 主人：「不要做这种错误的文档」。
    //    这里以前允许「只给标题不给正文」⇒ 知识库里多出一篇只有标题的空文档。
    //    现在：没正文就不建；建了正文写不进去，就把刚建的节点删掉（删除再去，一棵空壳都不留）。
    if (!String(content).trim()) {
      await feishu.deleteWikiNode(spaceId, made.nodeToken)
      return { ok: false, error: '正文是空的，不建空文档（先写好内容再一次建）' }
    }
    const cli = feishuCli()
    const written = cli ? await feishu.appendMarkdown(cli, made.objToken, String(content)) : { ok: false, error: '没有 CLI' }
    if (!written.ok) {
      const del = await feishu.deleteWikiNode(spaceId, made.nodeToken)
      logLine(`飞书知识库：建页「${title}」写正文失败（${written.error || ''}），${del.ok ? '已删掉这个空壳' : `空壳没删掉：${del.error}`}`)
      return { ok: false, error: `正文写入失败：${written.error || ''}`, nodeToken: made.nodeToken, deleted: del.ok }
    }
    logLine(`飞书知识库：随手建页「${title}」${made.url}`)
    return { ok: true, ...made, written: true }
  }

  /* ═══════════ 飞书云文档（内化 dsh-feishu-docx · 2026-11-20 主人定）═══════════
   * 「内化到world eye插件」「然后就可以把这个插件在dsh里面关闭了」
   * 「创建云文档不要默认创建到wiki里面啊」「记得要求我这个主账号」「写飞书云文档之前要看（攻略）」
   * ⇒ 建文档默认落「我的空间/世界之眼」文件夹；只有显式给 group/parent 才走 feishuNewPage 进 wiki。
   * ⇒ 建完默认邀请主人主账号为管理员（full_access + 转移所有者），通不通都如实返回。
   * ⇒ 写之前先 eye_feishu action=guides 看攻略（docs/feishu-docx/）。 */
  const feishuGuides = () => feishuDocs.guides()

  const feishuDocCreate = async ({ title = '', content = '', folder = '', grant = true } = {}) => {
    const c = cfg()
    if (!String(title).trim()) return { ok: false, error: '给个标题' }
    let folderToken = String(folder || c.feishu?.folder || '')
    if (!folderToken) {
      try {
        const fst = readFeishuState()
        folderToken = fst.folder?.token || (await feishuEnsureFolder()).token || ''
      } catch { folderToken = '' }
    }
    const created = await feishuDocs.createDoc({ title: String(title).trim(), folder: folderToken, grant })
    if (!created.ok) return created
    let wrote = null
    if (String(content || '').trim()) {
      const w = await feishuDocs.writeMarkdown(created.documentId, String(content))
      wrote = { ok: w.ok, wrote: w.wrote, error: w.error || '' }
      if (!w.ok) {
        // 写不进去就别留空壳（2026-10-23 主人：「不要做这种错误的文档」）
        const del = await feishu.deleteDoc(created.documentId)
        return { ok: false, error: `正文写入失败：${w.error || ''}`, deleted: del.ok, documentId: created.documentId }
      }
    }
    let shared = null
    if (grant) {
      // 依赖库建文档时已经做过「邀请主账号为管理」（逐人结果在 created.grant）——
      // 直接用它，别再调一次 shareWithOwner：重复邀同一个人会回 1063003 / 1063002，看着像失败。
      if (created.grant) shared = created.grant
      else {
        try { shared = await feishu.shareWithOwner(created.documentId, 'docx') } catch (e) { shared = { ok: false, error: String(e?.message || e) } }
      }
    }
    logLine(`飞书（我的空间）：建文档「${title}」${created.url || ''}${shared ? `（主账号管理：${shared.ok ? 'ok' : (shared.transferred || shared.error || '未通')}）` : ''}`)
    return { ok: true, ...created, wrote, grant: shared }
  }

  const feishuDocWrite = (docId, md) => feishuDocs.writeMarkdown(docId, md)
  const feishuDocInfo = (docId) => feishuDocs.docInfo(docId)
  const feishuDocGrant = (token, kind = 'docx') => feishu.shareWithOwner(token, kind)
  const feishuDocDelete = (token) => feishu.deleteDoc(token)

  /** 体检：云端那几篇是不是只剩标题的空壳？
   *  ==========================================================================
   *  2026-10-23 主人：「咋又这么多没用的空文档只有标题，检查修复」。
   *  根因在解析层（空引用块 → 飞书 1770001 → 整批写失败 → 先清空再写 ⇒ 只剩标题），
   *  但**发现机制**也得补上：以前没人回头看云端到底写成了什么样。
   *  这里逐篇读云端正文（chars=0 就是空壳），repair=true 时把空壳按本地文件重新写一遍；
   *  本地也空的（没有内容可写）则**删掉那篇空文档** —— 删一个空格不会丢任何东西。
   */
  const feishuAudit = async ({ repair = false } = {}) => {
    const c = cfg()
    const spaceId = c.feishu?.spaceId || ''
    const fst = readFeishuState()
    const rows = []
    for (const [target, entry] of Object.entries(fst.pages || {})) {
      if (!entry?.id) continue
      const body = await feishu.docxBody(entry.id)
      const localText = (() => { try { return String(feishuSourceText(target, { day: dayKey(), fixed: true }) || '') } catch { return '' } })()
      const seenRec = (fst.seen || {})[target] || null
      rows.push({
        target,
        title: entry.title || '',
        url: entry.url || '',
        ok: body.ok,
        blocks: body.blocks ?? null,
        chars: body.chars ?? null,
        empty: body.ok ? body.chars === 0 : null,
        wantTitle: feishuPageTitle(target),
        localChars: localText.length,
        // 本地有改动还没推上去（hash 和上次同步成功时记的不一样）⇒ 下一轮 sweep 会推
        pending: Boolean(localText.trim()) && sha1(localText) !== (seenRec?.hash || ''),
        error: body.error || '',
      })
    }
    const empty = rows.filter((r) => r.empty)
    const repaired = []
    if (repair) {
      // ⓪ 命名不统一 / 位置不对的，先改名（2026-10-23 主人：「有些标题命名不统一」）
      for (const r of rows.filter((x) => x.wantTitle && x.title !== x.wantTitle)) {
        const nodeToken = fst.pages?.[r.target]?.nodeToken || ''
        const rr = nodeToken ? await feishu.renameWikiNode(spaceId, nodeToken, r.wantTitle) : { ok: false, error: '没有 nodeToken' }
        if (rr.ok) {
          const f = readFeishuState()
          if (f.pages?.[r.target]) f.pages[r.target].title = r.wantTitle
          saveFeishuState(f)
          logLine(`飞书知识库：改名 ${r.target}「${r.title}」→「${r.wantTitle}」`)
        }
        repaired.push({ target: r.target, action: 'rename', ok: rr.ok, from: r.title, to: r.wantTitle, error: rr.error || '' })
      }
      for (const r of empty) {
        // ① 本地有内容 ⇒ 整篇重写（force 绕开 hash 门和连续失败闸）
        if (r.localChars > 0) {
          try {
            const x = await feishuSync(r.target, dayKey(), { force: true })
            repaired.push({ target: r.target, action: 'rewrite', ok: x.ok, mode: x.mode || '', wrote: x.wrote ?? null, error: x.error || x.skipped || '' })
          } catch (e) { repaired.push({ target: r.target, action: 'rewrite', ok: false, error: String(e?.message || e) }) }
          continue
        }
        // ② 本地也没内容 ⇒ 这篇文档留着没意义，删掉（空格删除不丢内容）
        const nodeToken = fst.pages?.[r.target]?.nodeToken || ''
        const del = nodeToken ? await feishu.deleteWikiNode(spaceId, nodeToken) : { ok: false, error: '没有 nodeToken' }
        if (del.ok) {
          const f2 = readFeishuState()
          delete f2.pages[r.target]
          if (f2.seen?.[r.target]) delete f2.seen[r.target]
          saveFeishuState(f2)
          logLine(`飞书知识库：删掉空文档「${r.title || r.target}」（本地也没内容）`)
        }
        repaired.push({ target: r.target, action: 'delete', ok: del.ok, error: del.error || '' })
      }
      // ③ 本地改了但还没推上去的，顺手推掉 —— 让「本地 = 云端」当场成立，不用等下一轮 sweep
      //    （2026-10-23 主人：「还有记得本地和云端同步啊」）
      for (const r of rows.filter((x) => x.pending && !x.empty)) {
        try {
          const x = await feishuSync(r.target)
          repaired.push({ target: r.target, action: 'push', ok: x.ok, mode: x.mode || '', wrote: x.wrote ?? null, skipped: x.skipped || '', error: x.error || '' })
        } catch (e) { repaired.push({ target: r.target, action: 'push', ok: false, error: String(e?.message || e) }) }
      }
    }
    return {
      ok: true,
      spaceId,
      checked: rows.length,
      emptyCount: empty.length,
      pendingCount: rows.filter((r) => r.pending).length,
      empty: empty.map((r) => ({ target: r.target, title: r.title, url: r.url, localChars: r.localChars })),
      pending: rows.filter((r) => r.pending).map((r) => ({ target: r.target, title: r.title })),
      untracked: await feishuUntrackedNodes(spaceId, fst),
      repaired,
      rows,
    }
  }

  /** 知识库里「不在同步表」的节点（主人自己建的手册页也在里面）：只报告，**绝不自动删** —— 那是主人的东西 */
  const feishuUntrackedNodes = async (spaceId, fst) => {
    const out = []
    const tracked = new Set(Object.values(fst.pages || {}).map((e) => e?.nodeToken).filter(Boolean))
    const walk = async (parent, depth = 0) => {
      if (depth > 3) return
      const r = await feishu.listWikiNodes(spaceId, parent)
      if (!r.ok) return
      for (const n of r.nodes) {
        if (n.objType === 'docx' && !tracked.has(n.nodeToken)) {
          const b = await feishu.docxBody(n.objToken)
          out.push({
            title: n.title,
            nodeToken: n.nodeToken,
            chars: b.chars ?? null,
            empty: b.ok ? b.chars === 0 : null,
            hasChild: Boolean(n.hasChild),
          })
        }
        if (n.hasChild) await walk(n.nodeToken, depth + 1)
      }
    }
    await walk(cfg().feishu?.parentNode || '')
    return out
  }

  const feishuStatus = () => {
    const c = cfg()
    const fst = readFeishuState()
    const cli = feishuCli()
    return {
      ok: true,
      enabled: Boolean(c.feishu?.enabled),
      mode: c.feishu?.mode || 'drive',
      spaceId: c.feishu?.spaceId || '',
      cli: cli || null,
      folder: c.feishu?.folder || fst.folder?.token || '',
      folderUrl: fst.folder?.url || '',
      sync: c.feishu?.sync || [],
      targets: (() => { try { return feishuTargets() } catch { return [] } })(),
      autoSync: c.feishu?.autoSync !== false,
      sweepMinutes: Number(c.feishu?.sweepMinutes) > 0 ? Number(c.feishu.sweepMinutes) : 2,
      docsToday: fst.docs?.[dayKey()] || {},
      pages: fst.pages || {},
      seen: Object.fromEntries(Object.entries(fst.seen || {}).map(([k, v]) => [k, { len: v?.len, at: v?.at, url: v?.url || '' }])),
      cursor: Object.fromEntries(Object.entries(fst.cursor || {}).filter(([k]) => k.startsWith(dayKey()))),
    }
  }

  /* ═════════════════════ 抖音（2026-10-29 接入 · 纯附加层） ═════════════════════
   * 主人 2026-10-29 17:3x 的原话是这件事的验收标准：「这个抖音的功能是一个附加功能，
   * **不要影响现在已有的功能**」。所以这里是这么写的：
   *   ① 文件顶部**没有**新增一行 import —— 抖音桥用 `await import()` 动态加载，
   *      它语法错、缺文件、依赖没装，都只让抖音自己不可用，世界之眼照常醒来/记忆/发消息；
   *   ② `douyin.enabled=false` ⇒ 连模块都不 import，行为退化成接入前的样子；
   *   ③ 只有 eye_douyin / 抖音源 / 抖音链接真的要用它时才建实例（懒），建过一次就复用；
   *   ④ 记账（dy-record）同样是"记不上就算了"——它不能拖累一次看片。
   * 抖音的家在世界之眼家里：<root>/douyin（登录态、转写、截图、账本），不碰插件包，也不碰刷抖音插件那份家。 */
  let dyInstance = null
  let dyModCache = null
  let dyLoading = null

  const loadDouyinModule = async () => {
    if (dyModCache) return dyModCache
    if (dyLoading) return dyLoading
    dyLoading = (async () => {
      try {
        dyModCache = await import('./douyin.mjs')
        return dyModCache
      } catch (e) {
        log(`[douyin] 抖音桥没加载上（不影响其它功能）：${e?.message || e}`)
        return null
      } finally { dyLoading = null }
    })()
    return dyLoading
  }

  const douyinHomeDir = () => {
    const c = cfg()
    return String(c.douyin?.home || '').trim() || process.env.DOUYIN_HOME || join(root, 'douyin')
  }

  /** 抖音桥实例（拿不到就 null；**绝不抛**） */
  const douyinBridge = async () => {
    if (dyInstance) return dyInstance
    const c = cfg()
    if (!c.douyin || c.douyin.enabled === false) return null
    const mod = await loadDouyinModule()
    if (!mod || typeof mod.createDouyin !== 'function') return null
    try {
      dyInstance = mod.createDouyin({
        root,
        home: douyinHomeDir(),
        cfg,
        log: (m) => log(`[douyin] ${m}`),
        world: { redact: redactNow, guard, sticker: { file: stickerFile }, logLine },
      })
    } catch (e) {
      log(`[douyin] 建桥失败（不影响其它功能）：${e?.message || e}`)
      dyInstance = null
    }
    return dyInstance
  }

  /** 动作白名单：tools 层只能调到这些名字，拼不出「任意函数」 */
  const DOUYIN_METHODS = new Set([
    'status', 'setup', 'whoami', 'loginStart', 'loginPoll', 'loginSms', 'loginSmsSubmit', 'selfcheck', 'cleanup',
    'feed', 'hot', 'hotVideos', 'search', 'video', 'comments', 'watch', 'myPosts', 'myVideos', 'thumb', 'comfyList', 'watched',
    'like', 'comment', 'reply', 'replyRound', 'share', 'dmInbox', 'dmPoll', 'dmRound', 'chat', 'chatSticker', 'publish', 'reconcile',
  ])
  const douyinCall = async (method, args = {}) => {
    const name = String(method || '')
    if (!DOUYIN_METHODS.has(name)) return { ok: false, error: `没有这个抖音动作：${name || '(空)'}` }
    let dy = null
    try { dy = await douyinBridge() } catch { dy = null }
    if (!dy) {
      const c = cfg()
      if (!c.douyin || c.douyin.enabled === false) {
        return { ok: false, skipped: 'disabled', error: '抖音这块在设置里关着（douyin.enabled=false）', hint: '要开就 eye_config {"douyin":{"enabled":true}}' }
      }
      return { ok: false, error: '抖音桥没加载上', hint: '看 ~/.dsh/world-eye/logs 里 [douyin] 那几行；重启一次 DSH 通常就好；也可以跑 scripts/dy-doctor.mjs' }
    }
    try { return await dy[name](args || {}) } catch (e) { return { ok: false, error: String(e?.message || e) } }
  }

  /** 给 eye_state / 设置页用的一句话状态（抖音没开也返回一个可读的结构） */
  const douyinStatus = async () => {
    const c = cfg()
    if (!c.douyin || c.douyin.enabled === false) {
      return { ok: true, enabled: false, note: '抖音这块关着（douyin.enabled=false）—— 世界之眼照常工作' }
    }
    const r = await douyinCall('status')
    return { enabled: true, ...r }
  }

  /** 「抖音我看过的」记账 / 统一回看（dy-record 是附加模块，坏了不影响看片） */
  const loadDyRecord = async () => {
    try { return await import('./dy-record.mjs') } catch (e) {
      log(`[dy-record] 记账模块没加载上（不影响看片）：${e?.message || e}`)
      return null
    }
  }
  const recordDouyinWatched = async ({ awemeId, title, author, note, marks, cover = '' } = {}) => {
    const mod = await loadDyRecord()
    if (!mod?.recordWatched) return { ok: false, why: '记账模块没加载上' }
    try {
      return await mod.recordWatched({
        platform: 'douyin', ref: awemeId, title, author, note, marks, cover, home: douyinHomeDir(),
      })
    } catch (e) { return { ok: false, why: String(e?.message || e) } }
  }
  const watchedRecent = async ({ days = 7, platform = '' } = {}) => {
    const mod = await loadDyRecord()
    if (!mod?.watchedRecent) return { ok: false, error: '记账模块没加载上', hint: '先看 scripts/dy-doctor.mjs' }
    try {
      return await mod.watchedRecent({
        days, platform, home: douyinHomeDir(),
        // B站 那张表**只读**：刷B站插件的面板是它的地盘，我们不写、只借来看
        biliSeenFile: join(HOME(), 'bili-duty', 'seen.md'),
      })
    } catch (e) { return { ok: false, error: String(e?.message || e) } }
  }

  return {
    root,
    paths: { cfgFile, stateFile, memoryFile, inboxDir, briefDir, pubDir, privDir, selfDir, outDir, logDir, logFile },
    cfg,
    saveCfg,
    updateConfig,
    state,
    stateFresh,
    saveState,
    logLine,
    redact: redactNow,
    scan,
    open,
    remember,
    recall,
    memoryRecords,
    writeMemoryCard,
    lastOwnerCue,
    moodNow,
    moodStickerTag,
    archiveMemory,
    restoreMemory,
    memoryArchiveStatus,
    readInbox,
    digestMaterials,
    writeDoc,
    readDoc,
    logComms,
    readComms,
    feishuSync,
    feishuSyncAll,
    feishuTargets,
    feishuResync,
    feishuAudit,
    feishuStatus,
    feishuNewPage,
    feishuGuides,
    feishuDocCreate,
    feishuDocWrite,
    feishuDocInfo,
    feishuDocGrant,
    feishuDocDelete,
    sendSticker,
    stickerFile,
    stickerForText,
    memePacks: memePackDirs,
    memePackCandidates,
    autoStickerTag,
    splitStickers,
    feishuSay,
    feishuPoll,
    feishuInbox,
    device,
    gitSync,
    taskActions,
    devices,
    stateView,
    feel,
    nextWindow,
    currentWindow,
    quietNow,
    publishComment,
    publishDynamic,
    biliInbox,
    biliCircleScan,
    biliReplyTo,
    /* ── B站 刷片工具（2026-11-01 从 dsh-bili-scroll 迁进来；关了那个插件也能用） ── */
    biliSearchVideos: biliRead.search,
    biliVideoInfo: biliRead.video,
    biliComments: biliRead.comments,
    biliTranscript: biliRead.transcript,
    biliCover: biliRead.cover,
    biliFeed: biliRead.feed,
    biliDm: biliRead.dm,
    biliToolStatus: biliRead.status,
    /* ── 抖音（附加层，2026-10-29）：外面只准通过这四个入口碰它 ── */
    douyinBridge,
    douyinCall,
    douyinStatus,
    watchedRecent,
    recordDouyinWatched,
    douyinHome: douyinHomeDir,
  }
}

/* privacy 模块是纯函数，单独 import 不会成环；单独包一层是为了上面 redactNow 的注释清楚 */
import { redact as redactImport } from './privacy.mjs'
