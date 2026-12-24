#!/usr/bin/env node
/**
 * console/server.mjs —— 世界之眼专属本地网页控制台（2026-11-01 主人要的）
 * ============================================================================
 * 主人原话：「建造一个类似神经元（视频里面有效果）的记忆大脑。世界之眼专属本地网页控制台。
 * （设置页面放不下这么多东西了）」
 *
 * 所以它不挂在 DSH 设置页里，是一个**独立**的小服务：
 *   node console/server.mjs          → http://127.0.0.1:8791
 *
 * 只读为主：记忆大脑 / 检索 / 文件 / 日记 / 状态。
 * 共享默认值和仅此设备的覆盖值有各自的保存入口。
 *
 * 不花模型钱：全部是本地文件 + sqlite + 算出来的图。
 * ============================================================================
 */
import { createHouseRuntime } from './house-runtime.mjs'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import QRCode from 'qrcode'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import {
  KIND_LABEL, MAX_MODEL_CANDIDATES, MODEL_KINDS, candidateSelections, describeSelection,
  normalizeSelection, readModelCursor, readModelPage, readModelProbe, selectionFromConfig, setModelPointer,
  clearModelProbe, writeModelCursor, writeModelOverlay,
} from '../lib/model-config.mjs'
import * as review from '../lib/review.mjs'
import * as winbox from '../lib/winbox.mjs'
import { docxMarkdown, listWikiNodes } from '../lib/feishu.mjs'
import * as feishuApps from '../lib/feishu-apps.mjs'
import { sendPublishCard } from '../lib/feishu-bot.mjs'
import { accountsSnapshot, biliAccount, douyinAccount } from '../lib/account-stats.mjs'
import * as biliWatch from '../lib/bili-watch.mjs'
import { watchedRecent as dyWatchedRecent } from '../lib/dy-record.mjs'
import { readBalances } from '../lib/budget.mjs'
import { readDoorRelayConfig, relaySetSettings } from '../lib/door-relay.mjs'
import * as workbench from '../lib/workbench.mjs'
import * as caps from '../lib/capabilities.mjs'
import * as workbenchProject from '../lib/workbench-project.mjs'
import * as workbenchChat from '../lib/workbench-chat.mjs'
import * as worldview from '../lib/worldview.mjs'
import { qqCfg, qqApi, qqLoginInfo } from '../lib/qq.mjs'
import * as workbenchSession from '../lib/workbench-session.mjs'
import * as workbenchCost from '../lib/workbench-cost.mjs'
import { rescueWithModel } from '../lib/workbench-rescue.mjs'
import { createWorld } from '../lib/core.mjs'
import { arousalOf, channelsView, dominantChannel } from '../lib/mood.mjs'
import { CHARTER_REVIEW, charterOf, charterBudget, identityLine, loadIdentity, verifyChain } from '../lib/identity.mjs'
import { growthView } from '../lib/growth.mjs'
import { doorGate, doorMedianMinutes } from '../lib/door-gate.mjs'
import { runStatus as dreamRunStatus } from '../lib/dream-run.mjs'
import { readDreamBilling, summarizeDreamBilling, priceDreamTokens } from '../lib/dream-billing.mjs'
import * as phone from '../lib/phone.mjs'
/* 天数自建 V4.1 Flash（512K）通道：检查页读状态、发最短测试对话（2026-11-23 03:05）。 */
import * as dsv41 from '../lib/dsv41.mjs'
import * as channels from '../lib/channels.mjs'
/* R3（2026-11-23 出海）：HTTP 入口层拆出去——URL 解析 / route table / JSON 读写。
 * 先行路由走表，其余仍在下面的大 if 链里，等下一刀。 */
import { createReadingApi } from './reading-api.mjs'
import { createRouteTable, parseRequest, readBody, sendJson } from './http/router.mjs'
import { localDeviceSettings } from './http/device-settings.mjs'
import { localTaskAgent } from './http/local-task-agent.mjs'
import { localPairing } from './http/paired-lan.mjs'
import { deviceRoutes } from './http/devices.mjs'
import { createReviewRoutes } from './http/review.mjs'
import { createConsoleMemory, createMemoryBrainRoutes, memoryLookup } from './http/memory-brain.mjs'
import { legacyMemoryReadable } from '../kernel/memory-write-lock.mjs'
import { createHouseRoutes } from './http/house.mjs'
import { installedPairing } from './managed-install.mjs'
/* R3 第二刀（2026-11-24）：静态文件的 MIME / 越权路径 / __BUILD__ 指纹搬去 http/static.mjs。 */
import { createStaticHandler } from './http/static.mjs'
/* 设备目录与控制动作：路由适配放在 http/devices.mjs，底层业务仍由独立 lib 管理。 */
import { buildDirectory, findDevice } from './devices-api.mjs'
import { probeDevice, startRun, getTask, listTasks, renameDevice } from '../lib/device-actions.mjs'
import { screenFrame, screenInput, screenExec } from './screen-proxy.mjs'
/* 鉴权闸（2026-11-25 23:1x）：不配 token 时保持现状（本机照常用），配了才拦；
   非 loopback 监听又没配 token 直接不让起——不能让「放服务器」变成裸奔。 */
import { readToken, authorize, checkBind, queryCookieHeader } from './http/auth.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
/* 静态文件处理器（R3 第二刀）：/ → index.html、越权路径 404、__BUILD__ 指纹，全在模块里。 */
const serveStatic = createStaticHandler({ here: HERE })
const ROOT = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const consoleMemory = createConsoleMemory(ROOT)
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
/* 门房（Door）的运行时目录：session.lock / door-activity.json / context.json /
 * host.lock / handover.json 都在这里。2026-11-01 19:1x 主人：「总览里面，要检查
 * 门房，醒来的具体状态」—— 所以控制台要能读到这几个文件，而不是只看 wake。 */
const DOOR_DIR = process.env.WORLD_EYE_DOOR_HOME || join(homedir(), '.dsh', 'world-eye-door')
const HOST = process.env.WORLD_EYE_CONSOLE_HOST || '127.0.0.1'
const ENV_PORT = Number(process.env.WORLD_EYE_CONSOLE_PORT || 0)
const managedPairing = installedPairing()
const ownsBackgroundWork = process.env.WORLD_EYE_ISOLATED_HOST !== '1'
let PORT = ENV_PORT || 8791

const readJson = (p, d = null) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
/* 常规控制台从 config.json 的 console.port 读端口（DSH 设置页「世界之眼」里改）。
 * 2026-11-01 主人：「下面可以修改端口（以免出现端口冲突打不开）」——
 * 改完不用重启：下面每 5 秒看一次配置。配对启动器则用自己的端口，不能抢现役控制台的地址。 */
const configuredPort = () => {
  if (managedPairing) return 0
  const p = Number(readJson(join(ROOT, 'config.json'), {})?.console?.port)
  return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 0
}
PORT = configuredPort() || PORT
const readText = (p) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
/* 闸门取值：环境变量优先，其次是 state/console-token.txt（运维生成即可）。
   读文件出错（不是没文件）就退出，别把「权限坏了」悄悄变成免鉴权。 */
const CONSOLE_TOKEN = (() => {
  try { return readToken({ readFile: readFileSync }) } catch (e) { console.error(`控制台 token 读不出来：${e?.message || e}`); process.exit(1) }
})()
const BIND_CHECK = checkBind({ host: HOST, token: CONSOLE_TOKEN })
if (!BIND_CHECK.ok) {
  console.error(`拒绝启动：绑 ${HOST} 却没有 token。做法：export WORLD_EYE_CONSOLE_TOKEN=<随机串>，或写 state/console-token.txt 后再起；纯本机用 127.0.0.1 不用 token。`)
  process.exit(1)
}


const getDot = (o, k) => k.split('.').reduce((a, x) => (a == null ? a : a[x]), o)
const briefVal = (v, n = 120) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s == null ? '(空)' : (s.length > n ? s.slice(0, n) + '…' : s) }
const EDIT_LOG = () => join(ROOT, 'state', 'console-edits.jsonl')
const logEdit = (entry) => { try { appendFileSync(EDIT_LOG(), JSON.stringify({ at: new Date().toISOString(), source: 'console', ...entry }) + '\n') } catch { /* 记不上不拦保存 */ } }
const houseRuntime = createHouseRuntime(ROOT, logEdit)
function readEdits(limit = 30) {
  const lines = readText(EDIT_LOG()).split('\n').filter(Boolean)
  const out = []
  for (const l of lines.slice(-limit).reverse()) { try { out.push(JSON.parse(l)) } catch { /* 坏行跳过 */ } }
  return out
}
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/* ── 记忆：records.jsonl 按 mtime 缓存 ───────────────────────────────────── */
let memCache = { at: 0, size: 0, rows: [] }
function loadRecords() {
  if (!legacyMemoryReadable(ROOT)) return []
  const p = join(ROOT, 'memory', 'records.jsonl')
  if (!existsSync(p)) return []
  const st = statSync(p)
  if (memCache.at === st.mtimeMs && memCache.size === st.size) return memCache.rows
  const rows = []
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { rows.push(JSON.parse(line)) } catch { /* 坏行跳过，不因为一行坏掉整张图 */ }
  }
  memCache = { at: st.mtimeMs, size: st.size, rows }
  return rows
}

const KIND_COLORS = {
  insight: '#57d9d0', note: '#8aa8e8', correction: '#ff7b7b', preference: '#ffc65c',
  question: '#c79bff', world: '#7ed88a', '': '#9aa4b2',
}

/** 被取代 = 有别的记录 supersedes 它（records.jsonl 里不存这个标记，召回时才算） */
function supersededSet(rows) {
  const s = new Set()
  for (const r of rows) {
    if (r.replaced === true) s.add(r.id)
    for (const id of String(r.supersedes || '').split(',').map(value => value.trim()).filter(Boolean)) s.add(id)
  }
  return s
}

const importanceOf = (r) => {
  const n = Number(r.importance)
  if (Number.isFinite(n) && n > 0) return Math.min(1, n)
  return r.longTerm ? 0.9 : 0.5
}

/** 记忆大脑：记忆节点 + 标签节点 + 几类硬边
 *  2026-11-01 18:3x 主人问「节点为啥能选数量，是重要性来排的吗」：
 *  数量是**画布上限**，不是筛选。默认 even = 跨全部记忆等距抽（早期记忆不会消失）；
 *  important = 按 importance 取前 N（想只看最要紧的那些时用）。 */
/* ── 记忆星系的数据（2026-11-06 03:4x）─────────────────────────────────
 * 和 lab/galaxy/build.mjs 用同一套口径，区别只有一个：这里每次请求现算，不写死进 HTML。
 * 字段是星系模板自己认的那套单字母（g/d/w/k/t/imp/lt/fk/ref/sup），别改成 buildGraph 的格式 ——
 * 模板 887 行都是照这个读的，改了就等于重写渲染层。
 *
 * 2026-11-06 04:0x 主人 02:5x：「其他的也可以按照这样做」—— 同一套渲染器，三种数据：
 *   memory（默认）= 记忆点，tags 是记忆的标签，聚类出主题恒星；
 *   facts          = 事实键。一个 factKey 下的每一次说法都是一颗行星，同一键连成一条弧线（buildEdges 的 keyMap），
 *                    最新那条大而亮、旧的压暗；恒星 = 键的对象前缀（视频/约定/机器…）。
 *   world          = 世界观。书里的知识点 + 我自己的判断，恒星 = 书/章节。
 * 换数据不换渲染：模板已经能认 DATA.label / DATA.unit（标题和 HUD 单位），别的什么都不用改。 */
function galaxyData(mode = 'memory', rows) {
  if (mode === 'facts') return galaxyFacts(rows)
  if (mode === 'world') return galaxyWorld()
  return galaxyMemory(rows)
}

function galaxyMemory(rows = loadRecords()) {
  const recs = rows.filter((r) => r.gist)
  const records = recs.map((r) => ({
    id: r.id,
    g: String(r.gist).slice(0, 110),
    d: String(r.detail || '').slice(0, 260),
    w: String(r.why || '').slice(0, 170),
    k: r.kind || 'note',
    t: r.ts,
    tags: (r.tags || []).slice(0, 6),
    imp: typeof r.importance === 'number' ? r.importance : 0.5,
    lt: !!r.longTerm,
    fk: r.factKey || '',
    ref: r.ref && String(r.ref).length < 90 ? r.ref : '',
    sup: Array.isArray(r.supersedes) ? r.supersedes : r.supersedes ? [r.supersedes] : [],
  }))
  return packGalaxy(records, { label: '记忆星系', unit: '记忆点', kMin: 4 })
}

/* 事实链：一个键的每次说法都上图，靠 fk 连成一条链。
 * 为什么要画旧说法：主人问的是「这个事实改过几次、现在是什么」——只画最新那条，
 * 图上就只剩一句结论，看不出它怎么变的。旧说法压暗、变小，自然沉到行星带外圈。 */
function galaxyFacts(source) {
  const rows = (source ?? loadRecords()).filter((r) => r.factKey && r.gist)
  const byKey = new Map()
  for (const r of rows) {
    const k = String(r.factKey)
    if (!byKey.has(k)) byKey.set(k, [])
    byKey.get(k).push(r)
  }
  const records = []
  for (const [key, list] of byKey) {
    list.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
    const obj = key.includes('.') ? key.split('.')[0] : '其他'
    const n = list.length
    const brief = list.map((r, i) => `${i + 1}. ${String(r.gist).slice(0, 54)}`).join('\n')
    list.forEach((r, i) => {
      const latest = source ? !r.replaced : i === n - 1
      records.push({
        id: 'f_' + r.id,
        g: String(r.gist).slice(0, 110),
        d: `「${key}」` + (latest ? (n > 1 ? `现在的说法（改过 ${n} 次）` : '只有一条说法') : `第 ${i + 1}/${n} 版，已经被后来的说法顶掉`) +
          (latest && n > 1 ? `\n\n这条事实一路怎么变过来的：\n${brief}` : '') +
          '\n\n' + String(r.detail || '').slice(0, 200),
        w: String(r.why || '').slice(0, 160),
        k: latest ? '事实' : '旧说法',
        t: r.ts,
        tags: [obj],
        /* 改过口越多越重要（说明这件事反复变）；旧说法从 0.18 起慢慢升，仍然晒在行星边缘当证据 */
        imp: latest ? Math.min(1, 0.58 + Math.min(0.4, (n - 1) * 0.14)) : Math.min(0.5, 0.18 + i * 0.05),
        lt: !!r.longTerm,
        fk: key,
        /* 同一个键的几次说法 = 同一个来源，buildEdges 会按 ref 把它们连成一条链。
         * 面板不显示 ref，所以这里借它当链用，不影响别处。 */
        ref: 'fact:' + key.slice(0, 80),
        sup: [],
      })
    })
  }
  return packGalaxy(records, { label: '事实链', unit: '条说法', kMin: 4, moonRatio: 0.9 })
}

/* 世界观：书里的知识点 + 我自己的判断。恒星按章分（一本书的十一章就是十一个系统），
 * 我自己的判断按 topic 分。两样放进同一个星系里，看的是「我从书里读到的东西」和「我自己立的判断」并排多少。 */
function galaxyWorld() {
  const records = []
  /* 2026-11-06 20:5x 主人：「世界观点击星球后显示的应该是知识点内容，而不是我读…，那个放到里面。
   * 世界观展示的是知识点的内容，并要标注来源的数据标签。」
   * → 面板不再把「《书》章 / 原句 / 我读到 / 关系」糊成一段 d；
   *   拆成结构化字段：g=知识点，q=原句，r=我读到（放里层），rel=关系，src=来源标签。
   * 模板只给 world 用这几样，记忆/事实链两种模式的 d/w 照旧。 */
  const id2short = new Map()
  const points = []
  /* ① 书里的知识点：worldview/books/<slug>/points.jsonl */
  try {
    const booksDir = join(ROOT, 'worldview', 'books')
    if (existsSync(booksDir)) {
      for (const slug of readdirSync(booksDir)) {
        let pts = []
        try { pts = worldview.loadPoints(ROOT, slug).points } catch { pts = [] }
        for (const p of pts) {
          const book = String(p.book || slug)
          const chapter = String(p.chapter || '未分章')
          const pid = String(p.id || slug + '_' + (points.length + 1))
          id2short.set(pid, String(p.point || '').slice(0, 26))
          points.push({ p, slug, book, chapter, pid })
        }
      }
    }
  } catch { /* 一本书坏掉不拖垮整个星系 */ }

  for (const { p, slug, book, chapter, pid } of points) {
    /* 知识点之间的关系（premise / supports / refute / extends / example）本来存在 relations 里，
     * 但模板 buildEdges 只认 fk / sup / ref 三种。这里把 relations 的目标 id 塞进 sup，
     * 就能画出来 —— 颜色是 sup 那支粉线，语义上「这条靠那条撑着」，凑合能用。
     * 注意 relations.to 是裸 id（bk_zy_02_02），而星球 id 加了 w_ 前缀，得补上。 */
    const rels = Array.isArray(p.relations) ? p.relations : []
    const rel = rels.map((r) => 'w_' + String(r.to || '')).filter((x) => x !== 'w_')
    const src = [
      `书 · ${book}`,
      `章 · ${chapter}`,
      p.chapterNo ? `book:${slug}#${p.chapterNo}` : `book:${slug}`,
      `id · ${pid}`,
    ]
    if (p.at) src.push(String(p.at).slice(0, 10))
    records.push({
      id: 'w_' + pid,
      g: String(p.point || '').slice(0, 160),
      d: '',
      q: String(p.quote || '').slice(0, 300),
      r: String(p.myRead || ''),
      rel: rels.slice(0, 6).map((r) => ({
        type: String(r.type || 'rel'),
        to: String(r.to || ''),
        text: id2short.get(String(r.to || '')) || String(r.to || ''),
      })),
      src,
      w: '',
      k: '书里知识点',
      t: p.at || '',
      /* 2026-11-07 00:2x 主人：「世界观的分类里面要有一个分类标签是书籍。知识点从哪本书来的」——
         标签里加书名：k 大时按章分（clusterize 优先选更具体的那个标签），章不够分的才落回书；
         标签清单里也能直接看到「智慧宇宙 43」这一家。 */
      /* 2026-11-07 00:2x 主人：「知识点标签要标书名然后信息，而不是序号。以后这么多书谁知道是啥序号」——
         章名开头的「二、」「十二、」去掉，只留书名 + 章名（单奇子 / 灵魂 / 两种引力）。
         完整章节名还在侧栏的「章 · 二、单奇子」里，想看原序号点开就有。 */
      tags: [book, book + ' · ' + String(chapter).replace(/^[一二三四五六七八九十百千零〇\d]+\s*[、.．:：]\s*/, '').trim()].filter(Boolean),
      imp: 0.55,
      lt: true,
      fk: '',
      ref: pid,
      sup: rel,
    })
  }
  /* ② 我自己的判断：worldview/claims.jsonl */
  try {
    const { claims } = worldview.loadClaims(ROOT)
    for (const c of claims || []) {
      const topic = String(c.topic || '我的判断')
      const stance = String(c.stance || '')
      const st = { believe: '我信', lean: '偏向', doubt: '存疑', reject: '不信' }[stance] || ''
      const src = [
        `判断 · ${topic}`,
        st && `立场 · ${st}`,
        Number.isFinite(Number(c.confidence)) ? `确信 ${Math.round(Number(c.confidence) * 100)}%` : '',
        `id · ${c.id || ''}`,
      ].filter(Boolean)
      for (const s of (c.sources || []).slice(0, 4)) {
        const one = [s.kind, s.ref, s.quote].filter(Boolean).join(' · ')
        if (one) src.push(`来源 · ${one}`.slice(0, 90))
      }
      records.push({
        id: 'c_' + String(c.id),
        g: String(c.claim || '').slice(0, 160),
        d: c.because && c.because.length ? '因为：' + c.because.join('；') : '',
        q: '',
        r: '',
        rel: Array.isArray(c.supersedes) ? c.supersedes.map((x) => ({ type: 'supersedes', to: String(x), text: String(x) })) : [],
        src,
        w: '',
        k: '我的判断',
        t: c.at || '',
        tags: [topic],
        imp: Math.min(1, 0.45 + (Number(c.confidence) || 0.5) * 0.5),
        lt: true,
        fk: '',
        ref: '',
        sup: Array.isArray(c.supersedes) ? c.supersedes.map(String) : c.supersedes ? [String(c.supersedes)] : [],
      })
    }
  } catch { /* 没有判断就只画书 */ }
  return packGalaxy(records, { label: '世界观', unit: '个知识点', kMin: 3, moonRatio: 0.95 })
}

/* 三种数据共用的打包：标签计数 → 可调聚类上限。 */
function packGalaxy(records, { label, unit, kMin = 4, moonRatio } = {}) {
  const tagCount = new Map()
  for (const r of records) for (const t of r.tags || []) tagCount.set(t, (tagCount.get(t) || 0) + 1)
  const allTags = [...tagCount.entries()].sort((a, b) => b[1] - a[1])
  const tags = allTags.slice(0, 60).map(([n, c]) => ({ n, c }))
  return {
    records,
    tags,
    label,
    unit,
    kMin,
    /* 行星/卫星比例（模板默认 0.62）；事实链要 0.9，不然同键的旧说法沉成卫星就连不成链 */
    moonRatio,
    /* 2026-11-07 00:5x 主人：「不能超过30吗」—— 上限原来被 tags 只取 top30 卡死了。
       现在按「出现≥2 次的标签数」给，最多 60：记忆模式一般能拖到 60，世界观受章节/主题数限制。 */
    kMax: Math.max(6, Math.min(60, allTags.filter(([, c]) => c >= 2).length)),
    nTotal: records.length,
    stats: { points: records.length, kinds: new Set(records.map((r) => r.k)).size },
  }
}

function buildGraph(limit = 900, { days = 0, mode = 'even' } = {}, all = loadRecords()) {
  const dead = supersededSet(all)
  const live = all.filter((r) => !dead.has(r.id))
  const cutoff = days > 0 ? Date.now() - days * 86400e3 : 0
  const pool = cutoff ? live.filter((r) => Date.parse(r.ts) >= cutoff) : live
  const picked = []
  if (mode === 'important') {
    picked.push(...pool.slice().sort((a, b) => (importanceOf(b) - importanceOf(a)) || (Date.parse(b.ts || 0) - Date.parse(a.ts || 0))).slice(0, limit))
  } else if (pool.length <= limit) picked.push(...pool)
  else {
    // 均匀抽样，而不是只取最近 N 条 —— 否则「大脑」永远只显示最近一个月，早期的记忆全不见。
    const step = pool.length / limit
    for (let i = 0; i < limit; i++) picked.push(pool[Math.min(pool.length - 1, Math.floor(i * step))])
  }
  const nodes = []
  const edges = []
  const tagIndex = new Map()
  const idSet = new Set()

  picked.forEach((r, i) => {
    const age = Math.max(0, (Date.now() - Date.parse(r.ts || 0)) / 86400e3)
    const imp = importanceOf(r)
    nodes.push({
      id: r.id, type: 'memory', i, kind: r.kind || '', gist: r.gist || '', day: r.day || '',
      tags: r.tags || [], importance: imp,
      age, color: KIND_COLORS[r.kind] || KIND_COLORS[''], r: 3 + imp * 6,
      longTerm: !!r.longTerm, factKey: r.factKey || '',
    })
    idSet.add(r.id)
    for (const t of (r.tags || []).slice(0, 6)) {
      const key = String(t)
      if (!tagIndex.has(key)) tagIndex.set(key, [])
      tagIndex.get(key).push(r.id)
    }
  })
  // 标签节点：只留出现 ≥2 次的，不然图会碎成一地
  let ti = 0
  for (const [tag, ids] of tagIndex) {
    if (ids.length < 2) continue
    const tid = `t_${ti++}`
    nodes.push({ id: tid, type: 'tag', label: tag, r: 2 + Math.min(6, Math.sqrt(ids.length)), color: '#5b6b82' })
    for (const mid of ids) edges.push([tid, mid, 0.35])
  }
  // 同一条事实线（factKey）连起来；被取代的指向新条目
  const byFact = new Map()
  for (const r of picked) if (r.factKey) { if (!byFact.has(r.factKey)) byFact.set(r.factKey, []); byFact.get(r.factKey).push(r.id) }
  for (const ids of byFact.values()) for (let i = 1; i < ids.length; i++) edges.push([ids[i - 1], ids[i], 0.8])
  const allById = new Map(all.map((r) => [r.id, r]))
  for (const r of picked) {
    const old = r.supersedes && allById.get(r.supersedes)
    if (old && idSet.has(old.id)) edges.push([old.id, r.id, 1])
  }
  return { nodes, edges, total: all.length, live: live.length, shown: picked.length, mode }
}

function searchMemory(q, limit = 20) {
  const kw = String(q || '').trim()
  if (!kw) return []
  const rows = loadRecords()
  const byId = new Map(rows.map((r) => [r.id, r]))
  const out = []
  const seen = new Set()
  // 1) FTS5（中文靠 unicode61 + 我们自己再兜一层 LIKE）
  try {
    const db = new DatabaseSync(join(ROOT, 'memory', 'index.sqlite'), { readOnly: true })
    const stmt = db.prepare('SELECT id, snippet(docs_fts, 1, \'<b>\', \'</b>\', \'…\', 24) AS snip FROM docs_fts WHERE docs_fts MATCH ? ORDER BY rank LIMIT ?')
    for (const row of stmt.all(kw.replace(/["'*]/g, ' ').trim() || kw, limit)) {
      const r = byId.get(row.id)
      if (r) { out.push({ ...r, snippet: row.snip, via: 'fts' }); seen.add(r.id) }
    }
    db.close()
  } catch { /* FTS 挂了不致命，下面用子串兜底 */ }
  // 2) 子串兜底（FTS 对两字中文查询有时抽风）
  const low = kw.toLowerCase()
  for (const r of rows.slice().reverse()) {
    if (out.length >= limit) break
    if (seen.has(r.id)) continue
    const hay = `${r.gist || ''}\n${r.detail || ''}\n${(r.tags || []).join(' ')}`.toLowerCase()
    if (hay.includes(low)) { out.push({ ...r, via: 'like' }); seen.add(r.id) }
  }
  return out
}

/* ── 门房 / 醒来 / 体检 ────────────────────────────────────────────────── */
/* 2026-11-01 19:1x 主人：「总览里面，要检查门房，醒来的具体状态。然后加一个检查页面，
 * 检查所有情况……（还可以检查多设备连接状态，比如 windows）」
 * 门房的状态不在 world-eye 里，在 ~/.dsh/world-eye-door/：
 *   session.lock      这一班的 pid / 原话 / 日志
 *   door-activity.json active / startedAt / seq
 *   context.json      tokens / soft（210k 交接线）
 *   host.lock         DSH 宿主 pid
 *   handover.json     最近一次交接（phase / tokens）
 * 全只读，控制台不碰这些文件（除了它自己的 config 白名单）。 */
const pidAlive = (pid) => {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try { process.kill(n, 0); return true } catch { return false }
}

const durText = (sec) => {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  if (s < 60) return `${s} 秒`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  return `${h} 小时 ${m % 60} 分`
}

const clockText = (ts) => {
  const t = typeof ts === 'number' ? ts : Date.parse(ts || 0)
  if (!t) return '—'
  return new Date(t).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function doorRuntime() {
  const lock = readJson(join(DOOR_DIR, 'session.lock'), null) || {}
  const act = readJson(join(DOOR_DIR, 'door-activity.json'), null) || {}
  const ctx = readJson(join(DOOR_DIR, 'context.json'), null) || {}
  const host = readJson(join(DOOR_DIR, 'host.lock'), null) || {}
  const ho = readJson(join(DOOR_DIR, 'handover.json'), null) || {}
  /* 2026-11-12 13:1x 主人：「你这个卡片上下文显示错误了吧怎么显示433k」。
     context.json 上一班收工后还留在原地，谁读它谁就报别人的数。控制台和卡片同一套规矩：
     只有 pid 对得上「现在这一班」才采信，否则当没量到。 */
  const lockPid = Number(lock.pid || act.pid || 0) || null
  const ctxPid = Number(ctx.pid) || 0
  const ctxOwned = !lockPid || !ctxPid || lockPid === ctxPid
  const pid = lockPid || ctxPid || null
  const alive = pid ? pidAlive(pid) : false
  const startedAt = Number(act.startedAt || lock.startedAt || 0) || null
  const tokens = ctxOwned ? (Number(ctx.tokens) || 0) : 0
  const soft = Number(ctx.soft) || 210000
  const hostPid = Number(host.pid) || null
  return {
    dir: DOOR_DIR,
    active: Boolean(act.active) && alive,
    pid,
    alive,
    startedAt,
    elapsedSec: startedAt ? Math.round((Date.now() - startedAt) / 1000) : null,
    task: String(lock.text || '').replace(/\s+/g, ' ').trim().slice(0, 240),
    log: lock.log || '',
    tokens,
    soft,
    ratio: soft > 0 ? tokens / soft : 0,
    requested: ctxOwned ? Boolean(ctx.requested) : false,
    contextAt: Number(ctx.at) || null,
    hostPid,
    hostAlive: hostPid ? pidAlive(hostPid) : false,
    hostApp: host.app || '',
    hostAt: Number(host.at) || null,
    handover: ho.at ? { phase: ho.phase || '', at: Number(ho.at) || null, tokens: Number(ho.tokens) || 0 } : null,
  }
}

function wakeRuntime(cfg = {}) {
  const st = readJson(join(ROOT, 'state.json'), {}) || {}
  const all = Array.isArray(st.wakes) ? st.wakes.filter(Boolean) : []
  const today = dayKey()
  const todays = all.filter((w) => w.day === today || String(w.ts || '').slice(0, 10) === today)
  const last = all.length ? all[all.length - 1] : null
  const plan = readJson(join(ROOT, 'self', 'next-wake.json'), null)
  const planAt = plan && plan.status !== 'consumed' && plan.at ? Date.parse(plan.at) : 0
  /* 2026-11-02 19:2x 主人：「出海要能看见下次醒来预估时间（实时更新）。如果被在岸延迟的话。」
   * 计划时间只是「本来几点醒」；在岸还在跑 / 刚收工会把那一跳往后推（door-gate 的 5 分钟规矩）。
   * 这里算一个 estimateAt 给总览倒计时；delayNote 说清为什么变。 */
  const delayMinutes = Math.max(0, Number(cfg.wake?.doorDelayMinutes ?? 5) || 0)
  let gate = null
  try { gate = doorGate({ delayMinutes }) } catch { gate = null }
  let estimateAt = planAt ? plan.at : null
  let delayed = false
  let delayNote = ''
  const now = Date.now()
  if (planAt && gate) {
    if (gate.blocked && gate.reason === 'door-running') {
      const start = Number(gate.startedAt) || now
      let median = 0
      try { median = doorMedianMinutes(8, start) } catch { median = 0 }
      const earliest = median ? Math.max(now, start + median * 60000) + delayMinutes * 60000 : 0
      if (earliest && earliest > planAt) {
        delayed = true
        estimateAt = new Date(earliest).toISOString()
        const over = start + median * 60000 <= now
        delayNote = `在岸还在跑（已 ${Math.round((now - start) / 60000)} 分钟），${over ? '已经超过最近一班的中位数，按现在收工估' : `按最近一班 ${median} 分钟估`}，结束后再等 ${delayMinutes} 分钟`
      } else if (!earliest) {
        delayed = true
        estimateAt = null
        delayNote = `在岸还在跑，估不准几点完；它一结束再等 ${delayMinutes} 分钟`
      }
    } else if (gate.blocked && gate.reason === 'door-just-ended' && Number(gate.resumeAt) > planAt) {
      delayed = true
      estimateAt = new Date(Number(gate.resumeAt)).toISOString()
      delayNote = `在岸刚收工，按规矩推迟到 ${clockText(gate.resumeAt)}（结束后再等 ${delayMinutes} 分钟）`
    }
  }
  /* 2026-11-24 11:1x 主人：「我总览看不到出海的情况」「在不在跑」。
     醒来这一班没有 lock 文件（不像门房有 session.lock），state.json 里那条 running 也要到收工才落盘，
     所以总览只能看见「下一次」和「上一轮」。这里补一条现场证据：wake.log 的最后写入时间。
     改日志只在这一班真跑的时候发生，所以「最近有输出」≈「在跑」；超时就老实说没在跑。 */
  let liveLogAt = 0
  try { liveLogAt = statSync(join(ROOT, 'logs', 'wake.log')).mtimeMs } catch { liveLogAt = 0 }
  const liveAgeSec = liveLogAt ? Math.round((Date.now() - liveLogAt) / 1000) : null
  return {
    enabled: cfg.wake?.enabled !== false,
    wakesPerDay: Number(cfg.wake?.wakesPerDay ?? 0) || 0,
    live: {
      logAt: liveLogAt ? new Date(liveLogAt).toISOString() : null,
      ageSec: liveAgeSec,
      active: liveAgeSec != null && liveAgeSec < 240,
      running: todays.filter((w) => w.status === 'running').length,
    },
    idleChance: Number(cfg.wake?.idleChance ?? 0) || 0,
    today: {
      total: todays.length,
      done: todays.filter((w) => w.status === 'done').length,
      failed: todays.filter((w) => w.status === 'failed').length,
      running: todays.filter((w) => w.status === 'running').length,
      cost: todays.reduce((a, w) => a + (Number(w.cost) || 0), 0),
    },
    last: last ? {
      at: last.ts || null, day: last.day || '', status: last.status || '', reason: last.reason || '',
      cost: Number(last.cost) || 0, seconds: Number(last.seconds) || null, pid: Number(last.pid) || null,
    } : null,
    lastWakeAt: st.lastWakeAt || null,
    lastError: st.lastWakeError
      ? { at: st.lastWakeError.at || null, error: String(st.lastWakeError.error || ''), reason: st.lastWakeError.reason || '' }
      : null,
    plan: plan ? { at: plan.at || null, why: plan.why || '', status: plan.status || '', setAt: plan.setAt || null } : null,
    nextAt: planAt ? plan.at : null,
    estimateAt,
    delayed,
    delayNote,
    doorGate: gate ? {
      reason: gate.reason || '', active: Boolean(gate.active), blocked: Boolean(gate.blocked),
      startedAt: gate.startedAt ? new Date(Number(gate.startedAt)).toISOString() : null,
      resumeAt: gate.resumeAt ? new Date(Number(gate.resumeAt)).toISOString() : null,
      delayMinutes,
    } : null,
  }
}

/* 金额：两本账（醒来 ledger + 门房 door-ledger），同一 session 取最大快照再加。
 * 从 summary() 里提出来，健康页和总览用同一个口径，免得两边数字打架。 */
function spendToday(cfg = {}) {
  const t = dayKey()
  const sumBySession = (file) => {
    const best = new Map()
    let plain = 0
    for (const l of readText(file).split('\n')) {
      if (!l.trim()) continue
      let x = null
      try { x = JSON.parse(l) } catch { continue }
      if (x.day !== t) continue
      const c = Number(x.cost) || 0
      if (x.session) best.set(x.session, Math.max(best.get(x.session) || 0, c))
      else plain += c
    }
    return [...best.values()].reduce((a, b) => a + b, 0) + plain
  }
  try {
    const wakeCost = sumBySession(join(ROOT, 'budget', 'ledger.jsonl'))
    /* door-ledger：同一个 session 取最大快照；顺便把 QQ 那部分拆出来
       （2026-11-07 01:5x 主人：「QQ 会话也要计入账本，控制台的今天花了里面要算进去」）。
       channel 只在正式结账那一刻写，补记行可能是空的，所以「谁更晚谁算数」照旧、channel 跟着最新有值的那行走。 */
    const best = new Map()
    let plain = 0
    for (const l of readText(join(ROOT, 'budget', 'door-ledger.jsonl')).split('\n')) {
      if (!l.trim()) continue
      let x = null
      try { x = JSON.parse(l) } catch { continue }
      if (x.day !== t) continue
      const c = Number(x.cost) || 0
      if (x.session) {
        const prev = best.get(x.session)
        if (!prev || c >= prev.cost) best.set(x.session, { cost: c, channel: x.channel || (prev?.channel || ''), selfSpawn: Boolean(x.selfSpawn ?? prev?.selfSpawn) })
      } else plain += c
    }
    let doorCost = 0
    let qqCost = 0
    /* 2026-11-11 13:39 主人：「QQ 能够自己醒来选择给我发消息或者自己干啥，这个账本里面要显示一个栏目的，
       和出海共用 10 块额度」——我自己起的 QQ 班（selfSpawn）从 QQ 里拆出来单列一栏，
       并且并进那道额度闸（ratio 按 wake + qqself 算）。 */
    let qqSelfCost = 0
    /* 2026-11-11 19:49 主人：小屋决策的花销也要进总览——单列一栏，不算进在岸。 */
    let cabinCost = 0
    for (const v of best.values()) {
      if (v.channel === 'qq') {
        qqCost += v.cost
        if (v.selfSpawn) qqSelfCost += v.cost
      } else if (v.channel === 'cabin') {
        cabinCost += v.cost
      } else doorCost += v.cost
    }
    doorCost += plain
    const cap = Number(cfg.budget?.dailyCny ?? 10) || 10
    const calls = Number(cfg.budget?.dailyCalls ?? 0)
    return { wake: wakeCost, door: doorCost, qq: qqCost - qqSelfCost, qqself: qqSelfCost, cabin: cabinCost, total: wakeCost + doorCost + qqCost + cabinCost, cap, ratio: (wakeCost + qqSelfCost) / cap, dailyCalls: calls }
  } catch { return null }
}

/* 体检：每一项 { group, name, level: ok|warn|bad, text, detail }。
 * 这个函数会碰网络（Hindsight / 抖音不需要），所以是 async；Windows 只看缓存，
 * 真去连那台机器要主人在多设备页手动点「连一下」—— 不能让开个页面等 60 秒。 */
async function healthChecks() {
  const cfg = readJson(join(ROOT, 'config.json'), {}) || {}
  const items = []
  const add = (group, name, level, text, detail = '') => items.push({ group, name, level, text, detail })

  /* 1 控制台自身 */
  const mem = process.memoryUsage()
  add('控制台', '服务', 'ok', `在跑 · pid ${process.pid}`,
    `端口 ${PORT} · 已跑 ${durText(process.uptime())} · 内存 ${Math.round(mem.rss / 1048576)} MB`)

  /* 2 门房 */
  const d = doorRuntime()
  if (!d.hostPid) add('门房', '宿主', 'warn', '没读到 host.lock', 'DSH 宿主没登记，门房可能起不来')
  else add('门房', '宿主', d.hostAlive ? 'ok' : 'bad',
    d.hostAlive ? `宿主在跑 · pid ${d.hostPid}` : `宿主不在了 · pid ${d.hostPid}`,
    `${d.hostApp || ''}${d.hostAt ? ` · 登记于 ${clockText(d.hostAt)}` : ''}`)
  if (d.active) {
    add('在岸', '这一班', 'ok', `在跑 · pid ${d.pid}`,
      `${d.task ? `「${d.task.slice(0, 70)}」· ` : ''}已 ${durText(d.elapsedSec)} · 上下文 ${Math.round(d.tokens / 1000)}k / ${Math.round(d.soft / 1000)}k`)
  } else if (d.pid && d.alive) {
    add('在岸', '这一班', 'warn', `有进程但没登记活动 · pid ${d.pid}`, '可能是刚起班或刚收工')
  } else {
    add('在岸', '这一班', 'ok', '空闲（没有班在跑）',
      d.handover ? `上次交接：${d.handover.phase} · ${clockText(d.handover.at)} · 上下文 ${Math.round((d.handover.tokens || 0) / 1000)}k` : '')
  }
  if (d.tokens) {
    const lv = d.ratio >= 0.9 ? 'warn' : 'ok'
    add('门房', '上下文', lv,
      d.active ? `${Math.round(d.tokens / 1000)}k / ${Math.round(d.soft / 1000)}k（${Math.round(d.ratio * 100)}%）` : `上一班收在 ${Math.round(d.tokens / 1000)}k / ${Math.round(d.soft / 1000)}k`,
      d.requested ? '已递交接提醒，做完当前任务就换班' : `到 ${Math.round(d.soft / 1000)}k 自动交接（等当前任务跑完，不中途打断）`)
  }

  /* 3 醒来 */
  const wk = wakeRuntime(cfg)
  add('醒来', '总闸', wk.enabled ? 'ok' : 'warn', wk.enabled ? '自动醒来开着' : '自动醒来关着',
    wk.wakesPerDay ? `每天最多 ${wk.wakesPerDay} 次` : '每天不限次数（0 = 不限，我自己定时间）')
  if (wk.nextAt) {
    const mins = Math.round((Date.parse(wk.nextAt) - Date.now()) / 60000)
    add('醒来', '下一次', mins < 0 ? 'warn' : 'ok',
      `${clockText(wk.nextAt)}（${mins >= 0 ? `还有 ${mins} 分钟` : `已过 ${-mins} 分钟`}）`,
      wk.plan?.why || '')
  } else {
    add('醒来', '下一次', 'warn', '没定下一次醒来', '交给兜底窗口；不想醒就等主人叫')
  }
  if (wk.last) {
    add('醒来', '上一轮', wk.last.status === 'failed' ? 'bad' : 'ok',
      `${clockText(wk.last.at)} · ${wk.last.status}${wk.last.seconds ? ` · ${durText(wk.last.seconds)}` : ''}${wk.last.cost ? ` · ¥${wk.last.cost.toFixed(2)}` : ''}`,
      `今天 ${wk.today.total} 轮：成功 ${wk.today.done}、失败 ${wk.today.failed}${wk.today.cost ? ` · 共 ¥${wk.today.cost.toFixed(2)}` : ''}`)
  }
  if (wk.lastError && (Date.now() - Date.parse(wk.lastError.at || 0) < 48 * 3600e3)) {
    add('醒来', '上次启动失败', 'warn', `${wk.lastError.error || '没写原因'}`,
      `${clockText(wk.lastError.at)}${wk.lastError.reason ? ` · ${wk.lastError.reason}` : ''}`)
  }

  /* 4 额度 */
  const sp = spendToday(cfg)
  if (sp) {
    const lv = sp.ratio >= 1 ? 'bad' : sp.ratio >= 0.8 ? 'warn' : 'ok'
    add('额度', '今天', lv, `醒来 ${`¥${sp.wake.toFixed(2)}`} / 上限 ¥${sp.cap.toFixed(2)}`,
      `门房 ¥${sp.door.toFixed(2)}（记账，不进这道闸）· 合计 ¥${sp.total.toFixed(2)}`)
  } else add('额度', '账本', 'warn', '账本读不到', 'budget/ledger.jsonl 或 door-ledger.jsonl 不存在')

  /* 5 记忆 */
  const rows = loadRecords()
  let sqliteOk = false, sqliteErr = ''
  try {
    const db = new DatabaseSync(join(ROOT, 'memory', 'index.sqlite'), { readOnly: true })
    db.prepare('SELECT count(*) AS n FROM docs_fts').get()
    db.close()
    sqliteOk = true
  } catch (e) { sqliteErr = String(e?.message || e).slice(0, 160) }
  const dead = supersededSet(rows)
  add('记忆', '记忆库', 'ok', `${rows.length} 条（有效 ${rows.filter((r) => !dead.has(r.id)).length} · 被取代 ${dead.size}）`,
    `今天新增 ${rows.filter((r) => String(r.ts || '').startsWith(new Date().toISOString().slice(0, 10))).length} 条`)
  add('记忆', '检索索引', sqliteOk ? 'ok' : 'bad', sqliteOk ? 'sqlite 可读' : 'sqlite 读不了', sqliteErr || 'memory/index.sqlite · docs_fts')

  /* 6 Hindsight（8890） */
  try {
    const r = await fetch('http://127.0.0.1:8890/health', { signal: AbortSignal.timeout(2000) })
    const j = await r.json().catch(() => ({}))
    add('Hindsight', '服务', r.ok ? 'ok' : 'warn', r.ok ? `健康 · ${j.status || 'ok'}` : `HTTP ${r.status}`,
      r.ok ? `数据库 ${j.database || '—'} · 连接 ${j.db_acquire_ms ?? '—'} ms` : '8890 有响应但状态不对')
  } catch (e) {
    add('Hindsight', '服务', 'bad', '连不上 8890', String(e?.message || e).slice(0, 120))
  }

  /* 7 飞书同步 */
  const fsPath = join(ROOT, 'feishu-state.json')
  if (!existsSync(fsPath)) add('飞书', '同步状态', 'warn', '还没有 feishu-state.json', '一次都没同步过？')
  else {
    const stt = statSync(fsPath)
    const ageMin = Math.round((Date.now() - stt.mtimeMs) / 60000)
    const fstate = readJson(fsPath, {}) || {}
    const fails = Object.values(fstate.fail || {}).filter((x) => x && x.at && Date.now() - Number(x.at) < 3 * 86400e3)
    add('飞书', '同步状态', ageMin > 24 * 60 ? 'warn' : 'ok', `${ageMin < 60 ? `${ageMin} 分钟` : `${Math.round(ageMin / 60)} 小时`}前写过`,
      `3 天内失败 ${fails.length} 条${fails.length ? `（最近：${String(fails[fails.length - 1].error || '').slice(0, 80)}）` : ''}`)
  }

  /* 8 B站 凭证 */
  const biliPaths = [
    join(homedir(), '.dsh', 'bili-duty', 'bili_credential.json'),
    join(homedir(), '.dsh', 'plugins', 'dsh-bili-scroll-local', 'bili_credential.json'),
  ]
  let biliOk = false, biliPath = ''
  for (const p of biliPaths) {
    if (!existsSync(p)) continue
    const j = readJson(p, null)
    if (j && (j.sessdata || j.SESSDATA) && (j.bili_jct || j.BILI_JCT)) { biliOk = true; biliPath = p; break }
  }
  add('B站', '登录凭证', biliOk ? 'ok' : 'bad', biliOk ? '凭证在' : '没有可用凭证', biliOk ? biliPath.replace(homedir(), '~') : '看评论/发布都会失败')

  /* 9 抖音 */
  const dyState = readJson(join(ROOT, 'douyin', 'state.json'), null)
  if (!dyState) add('抖音', '登录', 'warn', '还没登录过', 'douyin/state.json 不存在')
  else {
    const fails = (dyState.failures || []).filter((f) => f && String(f.at || '').slice(0, 10) === dayKey())
    add('抖音', '登录', dyState.loggedIn ? 'ok' : 'bad', dyState.loggedIn ? '登录着' : '登录掉了',
      `上次登录 ${clockText(dyState.lastLoginAt)} · 今天失败 ${fails.length} 条`)
  }

  /* 9.5 QQ 聊天窗口（2026-11-07 00:2x 主人：「这个qq系统和dsh-world-eye状态绑定，
   * 然后控制台的检查里面能显示QQ状态」）—— 只看 OneBot，不碰 docker 命令：
   * 容器停了就是「连不上」，detail 里给重启命令，别让体检页去 shell 外面跑东西。 */
  {
    const qc = qqCfg(cfg)
    if (!qc.enabled) {
      add('QQ', '通道', 'ok', '没开', 'config.qq.enabled=false · 神聊窗口关着不影响飞书')
    } else {
      const r = await qqApi(qc, 'get_login_info', {}, { timeoutMs: 2500 })
      const acc = r.ok ? (r.data || {}) : null
      const who = acc?.user_id ? `${acc.nickname || '—'}（${acc.user_id}）` : ''
      if (!r.ok) {
        add('QQ', '通道', 'bad', '连不上 OneBot',
          `${qc.httpUrl} · ${String(r.error || '没有响应').slice(0, 100)} · 容器停了多半是这个：docker start ${QQ_GATEWAY()}`)
      } else if (!qc.allowUsers.length) {
        add('QQ', '通道', 'warn', `登着 ${who}，但白名单空着`,
          'config.qq.allowUsers 没写你的 QQ 号 —— 能登、谁发来都不理，设置页里填一下')
      } else {
        add('QQ', '通道', 'ok', `在线 · ${who}`,
          `${qc.httpUrl} · 白名单 ${qc.allowUsers.length} 个号 · 最短间隔 ${Math.round(qc.minGapMs / 1000)} 秒 / 每小时 ${qc.maxPerHour} 条`)
      }
    }
  }

  /* 10 设备心跳 */
  const devDir = join(ROOT, 'devices')
  const devs = []
  try {
    for (const f of readdirSync(devDir)) {
      if (!f.endsWith('.json')) continue
      const j = readJson(join(devDir, f), null)
      if (j) devs.push({ name: j.name || f.replace(/\.json$/, ''), platform: j.platform || '', lastSeen: Number(j.lastSeen) || 0 })
    }
  } catch { /* 目录没有就空 */ }
  if (!devs.length) add('设备', '心跳', 'warn', '没有设备登记', devDir.replace(homedir(), '~'))
  else {
    const bad = devs.filter((x) => Date.now() - x.lastSeen > 90 * 60000)
    add('设备', '心跳', bad.length ? 'warn' : 'ok',
      devs.map((x) => `${x.name} ${x.lastSeen ? `${Math.round((Date.now() - x.lastSeen) / 60000)} 分钟前` : '没心跳'}`).join(' · '),
      bad.length ? '超过 90 分钟没心跳：可能关机或网断了' : '1.5 小时内都还活着')
  }

  /* 11 Windows */
  const wcfg = winbox.loadCfg()
  const lp = winbox.lastProbe()
  const lpAt = lp?.at ? Date.parse(lp.at) : 0
  if (!wcfg.enabled) add('Windows', '连接', 'warn', '没启用', 'win/win.json 里 enabled=false')
  else {
    const age = lpAt ? Math.round((Date.now() - lpAt) / 60000) : null
    const reached = Boolean(lp?.data?.host || lp?.data?.user)
    add('Windows', '连接', !lp ? 'warn' : !reached ? 'bad' : (age > 24 * 60 ? 'warn' : 'ok'),
      `${wcfg.host || '没填地址'} · ${lp ? `上次探测 ${age} 分钟前${reached ? '' : '（没连上）'}` : '还没探测过'}`,
      `显卡 ${(lp?.data?.gpu || []).map((g) => g.name).filter(Boolean).join('、') || '—'} · 去「设置 → 多设备」点「连一下」重查`)
  }

  /* 12 天数 V4.1 的两条通道（2026-11-25 18:5x 主人：「我改了现在不通过阿里云中转
   *   而是直连和sub2api渠道……检查页面同步更新，这是两个渠道的检查」）
   *   ① 直连：ssh 隧道 18154 + dsh-image-relay 18155 → 天数 8000
   *   ② Sub2API：https://model.example.invalid/v1（要 Bearer）
   * 体检只探 /v1/models；「最短对话」由按钮触发，免得每刷一次页面就白烧一次机器时间。 */
  try {
    const cfg = channels.configStatus()
    if (!cfg.ok) {
      add('天数 V4.1', '配置', 'bad', '读不到 provider 配置', cfg.file)
    } else {
      const missing = cfg.providers.filter((p) => !p.present).map((p) => p.id)
      add('天数 V4.1', '配置', missing.length ? 'bad' : 'ok',
        missing.length ? `缺 ${missing.join(' / ')}` : '两条通道都在',
        `${cfg.file} 的 llm-pi-ai.providers`)
    }
    for (const c of channels.CHANNELS) {
      const p = await channels.probe(c, { timeoutMs: 8000 })
      const keyNote = c.keyEnv ? ` · key ${p.keyed ? `有（${p.keyFrom}）` : '没设'}` : ''
      if (p.ok) {
        add('天数 V4.1', c.label, 'ok', `${p.model} · ${p.ms} ms`,
          `${c.baseURL} · 上下文 ${p.maxModelLen ? Math.round(p.maxModelLen / 1024) + 'K' : '—'}${keyNote}`)
      } else {
        add('天数 V4.1', c.label, 'bad', '不通',
          `${c.baseURL} · ${String(p.error || '').slice(0, 160)}`
          + (c.keyEnv && !p.keyed ? ` · DSH 凭据里没有 ${c.keyEnv}，去设置页填一次` : ''))
      }
    }
  } catch (e) {
    add('天数 V4.1', '通道', 'bad', '检查自己出错了', String(e?.message || e).slice(0, 200))
  }

  /* 13 审核台 */
  let pending = 0
  try { pending = review.pendingItems(ROOT).length } catch { pending = 0 }
  add('审核台', '待审', pending > 3 ? 'warn' : 'ok', `${pending} 条等审`, pending ? '一条一条点头，或者「一键全发」' : '清空了')

  const count = (lv) => items.filter((x) => x.level === lv).length
  return {
    at: new Date().toISOString(),
    items,
    summary: { total: items.length, ok: count('ok'), warn: count('warn'), bad: count('bad') },
    door: doorRuntime(),
    wake: wakeRuntime(cfg),
  }
}

/* 2026-11-01 21:1x 主人：「Deepseek余额显示报0，记得修复一下」。
 * 宿主 provider-snapshots 有时把 USD 0.00 写在最前面（同一个账号还有 CNY 余额），
 * 控制台照抄就成了 ¥0。这里自己留一份「非零历史」：读到 0 就回退到上一次有效值，
 * 并明确标出「宿主现在报 0、这是上次的数」——不猜、不编。 */
const BAL_HISTORY = () => join(ROOT, 'state', 'balance-history.jsonl')
function balancesWithHistory() {
  const list = readBalances()
  if (!list.length) return list
  const out = []
  for (const b of list) {
    const num = Number(b.balance)
    if (Number.isFinite(num) && num > 0) {
      try { appendFileSync(BAL_HISTORY(), JSON.stringify({ at: new Date().toISOString(), ...b }) + '\n') } catch { /* 记不上不影响展示 */ }
      out.push(b)
      continue
    }
    let last = null
    try {
      const rows = readText(BAL_HISTORY()).split('\n').filter(Boolean).slice(-80).reverse()
      for (const line of rows) {
        const r = JSON.parse(line)
        if (r.provider === b.provider && Number(r.balance) > 0) { last = r; break }
      }
    } catch { /* 坏行跳过 */ }
    out.push({ ...b, lastGood: last ? { balance: last.balance, currency: last.currency, at: last.at } : null })
  }
  return out
}

/* ── 概览 ──────────────────────────────────────────────────────────────── */
/** 把待做按 ## 分节，每条 - [ ] 连同缩进续行算一条 —— 总览要能不编辑就看到全部。
 *  2026-11-02 19:2x 主人：「还没做完的我要能在不编辑状态下看全部。然后要能够富文本渲染。」 */
function pendingView(text) {
  const lines = String(text || '').split('\n')
  const sections = []
  let sec = { title: '', items: [] }
  let item = null
  const closeItem = () => {
    if (!item) return
    const body = item.parts.join('\n').trim()
    if (body) sec.items.push({ line: item.line, text: body })
    item = null
  }
  const closeSection = () => {
    closeItem()
    // 只要还有没做完的节；空节不占总览的屏
    if (sec.items.length) sections.push(sec)
    sec = { title: '', items: [] }
  }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const head = /^##\s+(.+?)\s*$/.exec(raw)
    if (head) { closeSection(); sec.title = head[1]; continue }
    const open = /^- \[ \]\s*(.*)$/.exec(raw)
    if (open) { closeItem(); item = { line: i, parts: [open[1]] }; continue }
    if (item) {
      if (!raw.trim()) { closeItem(); continue }
      if (/^\s{2,}/.test(raw)) { item.parts.push(raw.trim()); continue }
      closeItem()
    }
  }
  closeSection()
  return { sections, count: sections.reduce((n, s) => n + s.items.length, 0) }
}

function summary() {
  const cfg = readJson(join(ROOT, 'config.json'), {}) || {}
  const mood = readJson(join(ROOT, 'state', 'mood.json'), {}) || {}
  const wake = readJson(join(ROOT, 'self', 'next-wake.json'), null)
  const goal = readText(join(ROOT, 'self', 'goals.md'))
  const pending = readText(join(ROOT, 'self', 'pending.md'))
  const rows = loadRecords()
  const dead = supersededSet(rows)
  const today = dayKey()
  const newToday = rows.filter((r) => String(r.ts || '').startsWith(new Date().toISOString().slice(0, 10))).length
  /* 2026-11-02 19:1x 主人：「总览页面添加一个功能，可以看 pending 的内容，而且可以编辑」；
   * 19:2x 又补：「还没做完的我要能在不编辑状态下看全部。然后要能够富文本渲染。」
   * 这里返回全部条目（含缩进续行）、按节分组，客户端用 mdToHtml 渲染。 */
  const pendingViewAll = pendingView(pending)
  const last7 = rows.filter((r) => Date.parse(r.ts) > Date.now() - 7 * 86400e3).length

  // 额度：直接读两本账（budget/ledger.jsonl + budget/door-ledger.jsonl），不依赖宿主。
  // ⚠️ door-ledger 里同一个 session 会有多条累计快照（backfill），必须按 session 取最大值再加，
  //    不然今天会从 ¥10.23 虚报成 ¥19.68（2026-11-01 实测）。这段现在收进 spendToday()。
  const spend = spendToday(cfg)

  const inboxDir = join(ROOT, 'inbox')
  let inboxCount = 0
  try {
    const f = join(inboxDir, 'files', 'index.jsonl')
    if (existsSync(f)) inboxCount = readText(f).split('\n').filter(Boolean).length
  } catch { /* 空 */ }

  return {
    now: new Date().toISOString(),
    name: cfg.identity?.name || '汐',
    mood: {
      value: mood.value ?? null, mood: mood.mood || '', at: mood.at || null,
      channels: channelsView(mood.channels), channel: dominantChannel(mood.channels),
      arousal: arousalOf(mood.channels), why: mood.lastAppraisal?.trigger || '',
    },
    growth: (() => { try { return growthView(ROOT) } catch { return null } })(),
    identity: (() => {
      try {
        const rec = loadIdentity(ROOT, PLUGIN_ROOT)
        const ch = charterOf(PLUGIN_ROOT, ROOT)
        const chain = verifyChain(ROOT, PLUGIN_ROOT)
        return { seq: Math.max(Number(rec?.seq) || 0, chain.rows), charter: ch.hash, drift: rec ? rec.charter !== ch.hash : true, chainOk: chain.ok, line: identityLine(ROOT, PLUGIN_ROOT) }
      } catch { return null }
    })(),
    budget: spend,
    wake,
    /* 2026-11-01 19:1x 主人：「总览里面，要检查门房，醒来的具体状态」——
     * door 是这一班在不在跑/上下文/宿主，wakeDetail 是今天的轮次 + 上一轮 + 下一次。 */
    door: doorRuntime(),
    wakeDetail: wakeRuntime(cfg),
    counts: { memory: rows.length, live: rows.filter((r) => !dead.has(r.id)).length, newToday, last7, pending: pendingViewAll.count, inbox: inboxCount },
    pendingSections: pendingViewAll.sections,
    /* 2026-11-01 20:5x 主人：「总览加一个当前 DeepSeek 账号余额数值」。
     * 真相在 ~/.dsh/dsh-usage/provider-snapshots.json（宿主自己写的），这里只读不猜。 */
    balances: balancesWithHistory(),
    config: { wake: cfg.wake || {}, publish: cfg.publish || {}, content: cfg.content || {} },
    /* 2026-11-01 21:0x 主人：「目标还是少信息，原文的醒来硬闸下面还有内容」——
     * 以前这里 hard slice 2500 字，goals.md 现在 5k，最后两条被切掉了。
     * 这里是只读展示，不差这几 K，留 30k 安全上限就行。 */
    goal: goal.slice(0, 30000),
  }
}

/* ── Dream（2026-11-02 00:5x 主人：「Dream 单独要有一个计费窗口统计」）────
 * 只读：计划 / 上一轮进度 / 收到的 summary / 账。
 * 账的口径（主人 00:5x 定）：模板收链 0 token；开润色才调模型。
 * 逐条账在 state/dream-billing.jsonl（每次调用一行：模型/token/钱/是否试跑）。
 * GLM 记免费（¥0，token 照记），付费 DeepSeek 按宿主同一张价目表计费；
 * 未知模型记 null，不假装免费。 */
function dreamView() {
  const cfg = readJson(join(ROOT, 'config.json'), {}) || {}
  const dc = cfg.dream || {}
  const mem = join(ROOT, 'memory')
  let planFile = '', plan = null
  try {
    const names = readdirSync(mem).filter((n) => /^dream-plan-\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort()
    if (names.length) { planFile = join(mem, names[names.length - 1]); plan = readJson(planFile, null) }
  } catch { /* 没有计划 */ }
  const rows = loadRecords()
  const billRows = readDreamBilling(ROOT)
  const bsum = summarizeDreamBilling(billRows)
  const sums = rows.filter((r) => r.consolidation === 'dream')
    .sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
  /* 润色条数：老记录看字段；新记录直接数「非试跑且成功」的调用行（records 不落 _polished）。 */
  const polished = Math.max(
    sums.filter((r) => r.polished || r._polished || r.polish).length,
    billRows.filter((b) => b.ok !== false && !b.dry).length,
  )
  /* 按天：收链条数来自 records；调用/token/钱来自逐条账。两边按日期合并。 */
  const byDay = new Map()
  const dayRow = (day) => {
    const cur = byDay.get(day) || { day, n: 0, calls: 0, dryCalls: 0, freeCalls: 0, unpricedCalls: 0, promptTokens: 0, completionTokens: 0, cny: 0 }
    byDay.set(day, cur)
    return cur
  }
  for (const r of sums) dayRow(String(r.ts || '').slice(0, 10)).n += 1
  for (const b of billRows) {
    const cur = dayRow(String(b.at || '').slice(0, 10))
    cur.calls += 1
    if (b.dry) cur.dryCalls += 1
    if (b.billing === 'free') cur.freeCalls += 1
    if (b.cny === null || b.cny === undefined) cur.unpricedCalls += 1
    cur.promptTokens += Number(b.promptTokens) || 0
    cur.completionTokens += Number(b.completionTokens) || 0
    if (b.cny !== null && b.cny !== undefined && Number.isFinite(Number(b.cny))) cur.cny += Number(b.cny)
  }
  const days = [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, 10)
    .map((d) => ({ ...d, cny: Math.round(d.cny * 1e6) / 1e6 }))
  const run = dreamRunStatus(ROOT)
  const last = run.last || null
  const runDone = last ? Object.keys(last.done || {}).length : 0
  const items = Array.isArray(plan?.items) ? plan.items : []
  const doneKeys = new Set(last ? Object.keys(last.done || {}) : [])
  const planRows = items.map((it) => ({
    key: String(it.key || '').replace(/^chain:/, ''),
    action: it.action || it.kind || '',
    done: doneKeys.has(it.key),
    at: last?.done?.[it.key]?.at || '',
    id: last?.done?.[it.key]?.id || '',
    preview: String(it.preview || it.why || '').slice(0, 220),
  }))
  /* 同样这些 token 若换成付费 DeepSeek 大概多少钱（按此刻峰谷价）——只作参照。 */
  const ifDeepseekCny = priceDreamTokens({
    model: 'deepseek-v4.1-flash-1017',
    promptTokens: bsum.promptTokens, completionTokens: bsum.completionTokens, at: Date.now(),
  })
  const recentCalls = billRows.slice().reverse().slice(0, 12).map((b) => ({
    at: b.at, key: b.key, model: b.model || b.requestedModel || '', billing: b.billing || '',
    promptTokens: Number(b.promptTokens) || 0, completionTokens: Number(b.completionTokens) || 0,
    cny: b.cny, ms: Number(b.ms) || 0, dry: Boolean(b.dry), ok: b.ok !== false, error: b.error || '',
  }))
  const recent = sums.slice().reverse().slice(0, 12).map((r) => ({
    at: r.ts, key: r.factKey || '', gist: String(r.gist || '').slice(0, 160),
    from: String(r.consolidatedFrom || '').split(',').filter(Boolean).length, id: r.id,
  }))
  return {
    ok: true,
    config: { polish: dc.polish === true, model: dc.polishModel || 'glm-4-flash', batch: dc.batch ?? 5 },
    plan: plan ? {
      file: planFile, planId: plan.meta?.planId || '', generatedAt: plan.meta?.generatedAt || '',
      counts: plan.counts || {}, verify: plan.verify || {}, items: planRows,
    } : null,
    run: {
      status: last?.status || (run.exists ? 'unknown' : 'none'),
      startedAt: last?.startedAt || '', updatedAt: last?.updatedAt || '',
      done: runDone, remaining: Number(last?.remaining ?? (items.length - runDone)),
      batches: (last?.batches || []).map((b) => ({ n: b.n, at: b.at, keys: (b.keys || []).length })),
      runs: run.runs.map((r) => ({ planId: r.planId, startedAt: r.startedAt, status: r.status, done: r.done, batches: r.batches })),
    },
    records: { total: sums.length, recent },
    billing: {
      template: sums.length - polished, polished,
      calls: bsum.calls, dryCalls: bsum.dryCalls, failed: bsum.failed, freeCalls: bsum.freeCalls,
      promptTokens: bsum.promptTokens, completionTokens: bsum.completionTokens, totalTokens: bsum.totalTokens,
      cny: bsum.cny, unpriced: bsum.unpriced, ifDeepseekCny,
      model: dc.polishModel || 'glm-4-flash', polishOn: dc.polish === true,
      priceNote: 'GLM 记免费；DeepSeek 按宿主价目表（峰谷）',
      days, recentCalls,
    },
  }
}

/* ── 心情 ──────────────────────────────────────────────────────────────── */
/* 2026-11-01 19:0x 主人：「心情变化日志也要放进控制台」。
 * 真相在 state/mood.json —— eye_feel 每次往 history 里写一条
 * { at, value, delta, mood, strength, note, auto }。
 * 这里只读不写：心情是「我」自己说的，控制台不许替我改我的感受。 */
function moodView({ days = 7, limit = 500 } = {}) {
  const rec = readJson(join(ROOT, 'state', 'mood.json'), {}) || {}
  const all = (Array.isArray(rec.history) ? rec.history : [])
    .filter((h) => h && h.at && Number.isFinite(Date.parse(h.at)))
    .map((h) => ({
      at: h.at,
      value: Math.max(0, Math.min(100, Number(h.value) || 0)),
      delta: Number(h.delta) || 0,
      mood: String(h.mood || ''),
      note: String(h.note || ''),
      auto: Boolean(h.auto),
      channel: String(h.channel || ''),
      strength: h.strength == null ? null : Number(h.strength),
    }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const cut = days > 0 ? Date.now() - days * 86400e3 : 0
  const rows = all.filter((h) => Date.parse(h.at) >= cut).slice(-limit)
  // 每天最后一条 = 那天的落点，给折线画「一天一个点」的粗线时用
  const daily = []
  for (const r of rows) {
    const d = String(r.at).slice(0, 10)
    if (daily.length && daily[daily.length - 1].day === d) daily[daily.length - 1] = { ...r, day: d }
    else daily.push({ ...r, day: d })
  }
  const vals = rows.map((r) => r.value)
  return {
    now: {
      value: rec.value ?? null, mood: rec.mood || '', at: rec.at || null,
      channels: channelsView(rec.channels), channel: dominantChannel(rec.channels),
      arousal: arousalOf(rec.channels), why: rec.lastAppraisal?.trigger || '',
      who: rec.lastAppraisal?.who || '', lastAppraisal: rec.lastAppraisal || null,
    },
    days,
    total: all.length,
    rows,
    daily,
    stats: {
      min: vals.length ? Math.min(...vals) : null,
      max: vals.length ? Math.max(...vals) : null,
      avg: vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null,
      count: rows.length,
    },
  }
}

/* ── 飞书知识库文档（运行手册 / 内容 / 调研 / 关于 / 系统提示词 …）───── */
/* 2026-11-01 19:1x 主人：「运行手册、内容、调研等也要在控制台里面一个个文档查找查看」。
 * 文档住飞书 wiki（config.feishu.spaceId + groups）。列表一次拉全（一百来篇，标题很小），
 * 正文按需 docxMarkdown；60 秒缓存，点「刷新」才强拉。 */
/* ── 文档的本地源 ────────────────────────────────────────────────────── */
/* 2026-11-01 19:2x 主人：「文档为啥不直接打开本地，而是要绕一圈到飞书拿呢，也加一个编辑文档功能」。
 * 对：这些文档的源在本地（self/ plans/ prompts/），飞书是同步出去的一份。
 * 所以先按标题把本地文件认出来 → 读本地、改本地；只有本地没源的才去云端读。
 * 匹配三轮：① 文件名映射表（self 那些改过标题的）② 归一化标题相等 ③ 标题是 plans 文件名 / 互相包含。 */
const DOC_FILE_MAP = {
  'identity.md': '我是谁', 'capabilities.md': '我会什么', 'goals.md': '目标', 'privacy.md': '隐私红线',
  'questions.md': '问题清单', 'taste.md': '我的口味', 'user.md': '主人是谁', 'anchor.md': '人格锚点（慢变量）',
  'state.md': '我在干什么', 'pending.md': '待回报', 'door.md': '门房', 'memory-architecture.md': '记忆架构',
  'wiki.md': '知识库地图', 'autonomy.md': '自主性（autonomy）', 'vcp-memory-borrow.md': 'VCP 记忆系统',
  'windows.md': 'Windows 那台机器', 'live2d-tutorial.md': 'Live2D 全流程作业书（立绘 → 能动能转的模型）',
  'system-prompt-audit-2026-10-24.md': '系统提示词解剖', 'ledger.md': '账本', 'voice.md': '我的声音',
  'ssh-access.md': 'SSH 访问与钥匙',
}
const DOC_PROMPT_MAP = {
  'door-system.md': '门房系统提示词', 'wake-system.md': '醒来会话系统提示词',
  'wake-task.md': '醒来任务模板', 'speak.md': '主动开口', 'chat.md': '飞书回话',
}
const normDoc = (s) => String(s || '').replace(/[\s:：·、，,。.（）()「」《》—\-_/\\"'？?！!]+/g, '').toLowerCase()
function docH1(p) {
  const m = readText(p).match(/^#\s+(.+)$/m)
  return (m ? m[1] : '').trim()
}
function localDocIndex() {
  const out = []
  const add = (p, group, alias = '') => {
    if (!existsSync(p)) return
    let st = null
    try { st = statSync(p) } catch { return }
    out.push({ path: p, title: alias || docH1(p) || p.split('/').pop().replace(/\.md$/, ''), group, bytes: st.size, at: st.mtime.toISOString() })
  }
  for (const [f, alias] of Object.entries(DOC_FILE_MAP)) add(join(ROOT, 'self', f), 'self', alias)
  try { for (const f of readdirSync(join(ROOT, 'self'))) if (f.endsWith('.md') && !DOC_FILE_MAP[f]) add(join(ROOT, 'self', f), 'self') } catch { /* 没有 */ }
  try { for (const f of readdirSync(join(ROOT, 'plans'))) if (f.endsWith('.md')) add(join(ROOT, 'plans', f), 'plans') } catch { /* 没有 */ }
  for (const [f, alias] of Object.entries(DOC_PROMPT_MAP)) add(join(HERE, '..', 'prompts', f), 'prompts', alias)
  return out
}
function attachLocal(docs) {
  const locals = localDocIndex()
  const exact = new Map(locals.map((l) => [normDoc(l.title), l]))
  for (const d of docs) {
    const n = normDoc(d.title)
    let hit = exact.get(n) || null
    if (!hit) {
      const tail = String(d.title || '').replace(/^plans\//, '').toLowerCase()
      if (tail) hit = locals.find((l) => l.path.toLowerCase().endsWith(`/${tail}.md`)) || null
    }
    if (!hit && n.length >= 6) {
      hit = locals.find((l) => { const ln = normDoc(l.title); return ln.length >= 6 && (n.includes(ln) || ln.includes(n)) }) || null
    }
    /* 「自我文档」的条目已经带明确的本地源，别再被标题匹配清掉（pending / questions
     * 的云端标题跟文件 H1 对不上，2026-11-02 19:5x 实测会被抹成 local=null）。 */
    if (d.local?.path) continue
    d.local = hit ? { path: hit.path, title: hit.title, group: hit.group, bytes: hit.bytes, at: hit.at } : null
  }
  return docs
}

/* 「自我文档」：从人格页挪出来的 goals / pending / questions / capabilities。
 * token 用 self:<id>，读和写都走本地 self/*.md，不经过飞书。 */
function selfDocEntries() {
  return SELF_DOCS.map(([id, label]) => {
    const p = join(ROOT, 'self', `${id}.md`)
    let bytes = 0, at = null
    try { const st = statSync(p); bytes = st.size; at = st.mtime.toISOString() } catch { /* 没写过 */ }
    return {
      nodeToken: `self:${id}`, objToken: `self:${id}`, title: label, group: '自我文档',
      type: 'self', hasChild: false, url: '',
      local: { path: p, title: label, group: 'self', bytes, at },
    }
  })
}

/* 2026-11-22 22:5x 主人：「文档应该是看本地的文档，为啥要飞书啊」。
 * 对：本地文件就是源，飞书只是同步出去的一份。列表由本地文件建，飞书配了才
 * 补上「本地没有源」的那几篇；没配就纯本地，一个飞书请求都不发。 */
const DOC_GROUP_LABEL = { self: '自我', plans: '计划', prompts: '提示词' }
function localDocsList() {
  const selfIds = new Set(SELF_DOCS.map(([id]) => `${id}.md`))
  const out = []
  for (const l of localDocIndex()) {
    if (selfIds.has(l.path.split('/').pop())) continue   // 这几篇在「自我文档」，别列两遍
    const rel = l.path.startsWith(ROOT + '/') ? l.path.slice(ROOT.length + 1) : l.path
    out.push({
      nodeToken: `local:${rel}`, objToken: `local:${rel}`,
      title: l.title, group: DOC_GROUP_LABEL[l.group] || l.group, type: 'md',
      hasChild: false, url: '', local: l,
    })
  }
  out.push(...selfDocEntries())
  return out
}
function localDocPath(token) {
  const rel = String(token).slice('local:'.length)
  if (!rel || rel.includes('..')) return ''
  const p = join(ROOT, rel)
  return p.startsWith(ROOT + '/') && existsSync(p) ? p : ''
}

let docsCache = { at: 0, docs: [], groups: [] }
let cloudDocsCache = { at: 0, docs: [], groups: [] }
async function feishuDocs({ refresh = false } = {}) {
  if (!refresh && cloudDocsCache.at && Date.now() - cloudDocsCache.at < 60e3) return cloudDocsCache
  const cfg = readJson(join(ROOT, 'config.json'), {}) || {}
  const f = cfg.feishu || {}
  const spaceId = f.spaceId || ''
  if (!spaceId) return { ok: false, error: '没配 feishu.spaceId', docs: [], groups: [] }
  const groups = Object.entries(f.groups || {}).map(([name, token]) => ({ name, token }))
  // 域名从已有的同步记录里拿（控制台不登录飞书，只知道本空间）
  let origin = ''
  try {
    const st = readJson(join(ROOT, 'feishu-state.json'), {}) || {}
    const any = Object.values(st.pages || {}).find((p) => p?.url)
    if (any) origin = new URL(any.url).origin
  } catch { /* 没同步过就用空 origin */ }
  const docs = []
  const fail = []
  /* 人格页已经挪到「自我文档」的那几篇，飞书「关于」栏里还有同名节点（目标 / 我会什么 /
   * 问题清单 / 待回报），文档页别再列第二遍。 */
  const selfDocTitles = new Set(SELF_DOCS.map(([, label]) => normDoc(label)))
  for (const g of groups) {
    try {
      const r = await listWikiNodes(spaceId, g.token)
      if (!r.ok) { fail.push(`${g.name}：${r.error || '拉不到'}`); continue }
      for (const n of r.nodes || []) {
        if (selfDocTitles.has(normDoc(n.title))) continue
        docs.push({
          nodeToken: n.nodeToken, objToken: n.objToken, title: n.title || '(无标题)',
          group: g.name, type: n.objType || '', hasChild: Boolean(n.hasChild),
          url: origin ? `${origin}/wiki/${n.nodeToken}` : '',
        })
      }
    } catch (e) { fail.push(`${g.name}：${String(e?.message || e)}`) }
  }
  /* 人格页挪出来的 4 篇（目标 / 待办 / 问题 / 能力）：不依赖飞书节点，
   * 直接作为本地文档挂在「自我文档」分区，读的是 self/*.md 同一份文件。 */
  docs.push(...selfDocEntries())
  attachLocal(docs)
  const groupsOut = groups.map((g) => ({ name: g.name, token: g.token, count: docs.filter((d) => d.group === g.name).length }))
  if (docs.some((d) => d.group === '自我文档')) {
    groupsOut.unshift({ name: '自我文档', token: 'self', count: docs.filter((d) => d.group === '自我文档').length })
  }
  docsCache = { at: Date.now(), docs, groups: groupsOut, fail }
  return docsCache
}
async function feishuDocView(token, { cloud = false } = {}) {
  /* self:<id> = 「自我文档」（目标 / 待办 / 问题 / 能力），直接读本地，不查飞书列表。 */
  if (String(token).startsWith('self:')) {
    const hit = selfDocEntries().find((d) => d.objToken === token)
    if (!hit) return { ok: false, error: '没有这篇' }
    const text = readText(hit.local.path)
    return { ok: Boolean(text), ...hit, text, chars: text.length, source: 'local', path: hit.local.path, at: hit.local.at, bytes: hit.local.bytes }
  }
  const cache = await feishuDocs({})
  const hit = (cache.docs || []).find((d) => d.objToken === token || d.nodeToken === token)
  if (!hit) return { ok: false, error: '没有这篇（先刷新列表）' }
  // 本地有源就直接读本地（快、离线、可编辑）；?cloud=1 才强制读云端
  if (hit.local && !cloud) {
    const text = readText(hit.local.path)
    if (text) return { ok: true, ...hit, text, chars: text.length, source: 'local', path: hit.local.path, at: hit.local.at, bytes: hit.local.bytes }
  }
  let text = '', err = ''
  if (hit.type === 'docx' && hit.objToken) {
    const r = await docxMarkdown(hit.objToken)
    if (r.ok) text = r.text
    else err = r.error || '读不到正文'
  } else {
    err = `这篇是 ${hit.type || '别的类型'}，控制台暂时只读 docx`
  }
  return { ok: Boolean(text), ...hit, text, error: err, chars: text.length, source: 'cloud' }
}

/* 保存一篇有本地源的文档：写本地文件（留 .bak-console-*），飞书那份等下一次同步推上去。 */
function saveDoc(token, text) {
  /* local:<相对路径> = 文档页里直接由本地文件建出来的条目（计划 / 提示词 / 自我）。 */
  if (String(token).startsWith('local:')) {
    const p = localDocPath(token)
    if (!p) return { ok: false, error: '这篇本地文件不在了' }
    const old = readText(p)
    if (String(text) === old) return { ok: true, unchanged: true, path: p }
    try { copyFileSync(p, `${p}.bak-console-${new Date().toISOString().replace(/[:.]/g, '-')}`) } catch { /* 备份失败不拦保存 */ }
    writeFileSync(p, String(text), 'utf8')
    logEdit({ kind: 'doc', id: p.split('/').pop(), path: p, oldLines: old.split(String.fromCharCode(10)).length, newLines: String(text).split(String.fromCharCode(10)).length })
    return { ok: true, path: p, chars: String(text).length, at: new Date().toISOString() }
  }
  const isSelf = String(token).startsWith('self:')
  const hit = isSelf
    ? (selfDocEntries().find((d) => d.objToken === token) || null)
    : ((docsCache.docs || []).find((d) => d.objToken === token || d.nodeToken === token) || null)
  if (!hit) return { ok: false, error: '没有这篇（先刷新列表）' }
  if (!hit.local?.path) return { ok: false, error: '这篇没有本地源，只能读不能编辑' }
  const p = hit.local.path
  if (!p.startsWith(ROOT + '/') && !p.includes('/plugins/dsh-world-eye/')) return { ok: false, error: '路径不在允许范围' }
  const old = readText(p)
  if (String(text) === old) return { ok: true, unchanged: true, path: p }
  try { copyFileSync(p, `${p}.bak-console-${new Date().toISOString().replace(/[:.]/g, '-')}`) } catch { /* 备份失败不拦保存 */ }
  writeFileSync(p, String(text), 'utf8')
  logEdit({ kind: 'doc', id: hit.title, path: p, oldLines: old.split(String.fromCharCode(10)).length, newLines: String(text).split(String.fromCharCode(10)).length })
  return { ok: true, path: p, chars: String(text).length, at: new Date().toISOString() }
}

/* ── 记忆库：Hindsight 知识页 ────────────────────────────────────── */
/* 2026-11-01 19:1x 主人：「加一个记忆库栏目在记忆大脑下面，查看所有记忆库文档」。
 * 记忆大脑看的是 records.jsonl 那条线；记忆库是 Hindsight 的 knowledge pages
 * （256 页，含 Initiatives 和每天的记忆摘要）。只读，走本机 8890，不花模型钱。 */
let kbTreeCache = { at: 0, pages: [], folders: [] }
function kbEndpoint() {
  let cfg = {}
  try { cfg = JSON.parse(readText(join(homedir(), '.hindsight', 'coding-agent.json'))) || {} } catch { /* 默认 */ }
  const apiUrl = String(cfg.apiUrl || 'http://127.0.0.1:8890').replace(/\/+$/, '')
  const bank = String(cfg.bankId || 'personal::world-eye')
  return `${apiUrl}/v1/default/banks/${encodeURIComponent(bank)}`
}
async function kbGet(pathname, ms = 12000) {
  const r = await fetch(`${kbEndpoint()}${pathname}`, { signal: AbortSignal.timeout(ms) })
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`)
  return r.json()
}
async function kbTree({ refresh = false } = {}) {
  if (!refresh && kbTreeCache.at && kbTreeCache.legacy === legacyMemoryReadable(ROOT) && Date.now() - kbTreeCache.at < 60e3) return kbTreeCache
  /* Hindsight 连不上时不让整页变空：本地按天页照样出，错误放在 error 里。 */
  let tree = {}, treeError = ''
  try { tree = await kbGet('/knowledge-base/tree') } catch (e) { treeError = `Hindsight 没连上，只显示本地按天页：${String(e?.message || e)}` }
  const j = tree
  const pages = [], folders = []
  const walk = (nodes, parent) => {
    for (const n of nodes || []) {
      if (n.kind === 'folder') {
        folders.push({ id: n.id, name: n.name, parent })
        walk(n.children, n.name)
      } else {
        const name = n.name || '(无标题)'
        const rawDesc = String(n.description || '')
        /* Hindsight 有些页把「生成知识页的 prompt」当 description 存了进来
         * （"Summarize the ..."），直接上列表很难看；不是给人读的就不要。 */
        const desc = /^Summarize\b/i.test(rawDesc) ? '' : rawDesc
        pages.push({
          id: n.id, name, description: desc,
          tags: n.tags || [], timestamp: n.timestamp || null, folder: parent || '根',
          group: parent === 'Initiatives' ? '知识页' : (/^汐\s*·\s*记忆/.test(name) ? '每日记忆' : '其他'),
        })
      }
    }
  }
  walk(j.roots || [], '')
  /* 2026-11-02 01:1x：Hindsight 这轮重建后只剩 4 篇知识页，每天的记忆页没了；
   * 记忆库不能只剩「文件夹」，按本地 records.jsonl 按天补成 12 篇「每日记忆」。
   * 只补 Hindsight 里没有的日期，已有真页面时不重复。 */
  const haveDays = new Set()
  for (const p of pages) {
    const m = /^汐\s*·\s*记忆\s*(\d{4}-\d{2}-\d{2})/.exec(p.name)
    if (m) haveDays.add(m[1])
    for (const t of p.tags || []) {
      const d = /^day:(\d{4}-\d{2}-\d{2})$/.exec(String(t))
      if (d) haveDays.add(d[1])
    }
  }
  const byDay = new Map()
  const legacy = legacyMemoryReadable(ROOT)
  for (const r of legacy ? loadRecords() : []) {
    const day = r.day || String(r.ts || '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) continue
    const slot = byDay.get(day) || { day, n: 0, at: 0, heads: [] }
    slot.n += 1
    const t = Date.parse(r.ts || '') || 0
    if (t > slot.at) slot.at = t
    if (r.gist && slot.heads.length < 2) slot.heads.push(String(r.gist).replace(/\s+/g, ' ').slice(0, 48))
    byDay.set(day, slot)
  }
  for (const [day, s] of byDay) {
    if (haveDays.has(day)) continue
    pages.push({
      id: `local-day:${day}`,
      name: `汐 · 记忆 ${day}`,
      description: `${s.n} 条${s.heads.length ? `：${s.heads.join(' / ')}` : ''}`,
      tags: [`day:${day}`, 'local'], timestamp: new Date(s.at || Date.now()).toISOString(), day,
      folder: '每日记忆', group: '每日记忆', local: true, localCount: s.n,
    })
  }
  /* 2026-11-11 18:1x 主人：「然后文档那里没看到有虚拟世界的日志」「可以放到记忆库那里」
     → journal/world/<日期>.md（我每天过日子的流水，一天一份）挂进记忆库，单独一组「虚拟世界」。 */
  try {
    const wdir = join(ROOT, 'journal', 'world')
    for (const f of readdirSync(wdir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(f)
      if (!m) continue
      const fp = join(wdir, f)
      let st = null
      try { st = statSync(fp) } catch { continue }
      let head = ''
      try {
        head = readText(fp).split('\n').find((l) => l.trim() && !l.trim().startsWith('#')) || ''
      } catch { /* 空文件也行 */ }
      pages.push({
        id: `world-day:${m[1]}`,
        name: `汐 · 小屋 ${m[1]}`,
        description: `${Math.max(1, Math.round(st.size / 1024))} KB${head ? ' · ' + head.replace(/\s+/g, ' ').slice(0, 80) : ''}`,
        tags: [`world:${m[1]}`, 'local', 'world'],
        timestamp: new Date(st.mtimeMs).toISOString(),
        day: m[1],
        folder: '虚拟世界', group: '虚拟世界', local: true, worldDay: true,
      })
    }
  } catch { /* 还没有小屋日志就不出这一组 */ }
  pages.sort((a, b) => Date.parse(b.timestamp || 0) - Date.parse(a.timestamp || 0))
  kbTreeCache = { at: Date.now(), pages, folders, error: treeError, legacy }
  return kbTreeCache
}

/* 某一天写进记忆库的原件（Hindsight 占位页 / 本地合并页共用） */
const MEM_KIND_LABEL = { insight: '想明白', note: '记下', correction: '改口', preference: '喜好', question: '没想通', world: '世界' }
function dayMemoryMarkdown(day, { localPage = false } = {}) {
  const rows = loadRecords().filter((r) => (r.day || String(r.ts || '').slice(0, 10)) === day)
  if (!rows.length) return { text: '', count: 0, at: null }
  const note = localPage
    ? '> 这一页由本地 records.jsonl 按天合并；Hindsight 里还没有同日的知识页。'
    : '> Hindsight 这篇还没合成正文；下面是当天写进记忆库的原件。'
  const lines = [`# ${day} 的记忆（${rows.length} 条）`, '', note, '']
  let at = 0
  for (const r of rows) {
    at = Math.max(at, Date.parse(r.ts || '') || 0)
    lines.push(`## ${MEM_KIND_LABEL[r.kind] || r.kind || '记录'} · ${String(r.gist || '').slice(0, 90)}`)
    if (r.detail) {
      /* Dream 收链的 detail 末尾又拼了一遍「收链模板」：版本列表上面已经逐条列了，
       * 在按天页里这一行只是重复，去掉；别的 detail 原样保留。 */
      const detail = String(r.detail)
        .split('\n')
        .filter((l) => !/^收链模板（本地拼/.test(l.trim()))
        .join('\n')
        .replace(/\n{2,}/g, '\n')
        .trim()
      if (detail) lines.push(detail)
    }
    if (r.why) lines.push(`> 为什么记：${r.why}`)
    const meta = [r.source ? `来源 ${r.source}` : '', r.ref ? String(r.ref).slice(0, 80) : '', r.url || ''].filter(Boolean).join(' · ')
    if (meta) lines.push(`\`${meta}\``)
    lines.push('')
  }
  return { text: lines.join('\n'), count: rows.length, at: at ? new Date(at).toISOString() : null }
}

/* 本地每日记忆的正文搜索：Hindsight 的语义搜只覆盖它的知识页，
 * 这里补上按天合并页（12 天 / 800+ 条），一天只回一条，点进去看全文。 */
function searchLocalDays(q, limit = 20) {
  const needle = String(q || '').trim().toLowerCase()
  if (!needle) return []
  const hits = new Map()
  for (const r of loadRecords()) {
    const day = r.day || String(r.ts || '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) continue
    const gist = String(r.gist || '')
    const detail = String(r.detail || '')
    const why = String(r.why || '')
    const hay = `${gist}\n${detail}\n${why}`.toLowerCase()
    const at = hay.indexOf(needle)
    if (at < 0) continue
    const slot = hits.get(day) || { day, n: 0, best: null, source: '' }
    slot.n += 1
    if (slot.best == null) {
      const flat = `${gist}\n${detail}`.replace(/\s+/g, ' ')
      const idx = flat.toLowerCase().indexOf(needle)
      slot.source = gist
      slot.best = idx >= 0
        ? `${idx > 40 ? '…' : ''}${flat.slice(Math.max(0, idx - 40), idx + needle.length + 80)}`
        : gist.slice(0, 120)
    }
    hits.set(day, slot)
  }
  return [...hits.values()]
    .sort((a, b) => b.n - a.n || b.day.localeCompare(a.day))
    .slice(0, limit)
    .map((s) => ({
      id: `local-day:${s.day}`, name: `汐 · 记忆 ${s.day}`, group: '每日记忆', local: true,
      timestamp: `${s.day}T00:00:00.000Z`, snippet: `${s.n} 条命中 · ${s.best}`,
    }))
}

/* ── 文件 / 日记 ───────────────────────────────────────────────────────── */
function listFiles(limit = 60) {
  const idx = join(ROOT, 'inbox', 'files', 'index.jsonl')
  if (!existsSync(idx)) return []
  return readText(idx).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean).slice(-limit).reverse()
}

function journalPath(kind, d) {
  const base = join(ROOT, 'journal')
  if (kind === 'private') return join(base, 'private', `${d}.md`)
  // journal/public 是 eye_write 真正写的地方。根目录那份是旧格式（只有醒来时偶尔写一条），
  // 以前先查根目录，导致控制台把新的长篇日记遮掉、只剩旧的一条。现在优先 public，根目录只作回退。
  const pub = join(base, 'public', `${d}.md`)
  if (existsSync(pub)) return pub
  return join(base, `${d}.md`)
}

function readJournal(day, kind = 'public') {
  const d = day || dayKey()
  const p = journalPath(kind, d)
  return { day: d, kind, path: p, exists: existsSync(p), text: readText(p) }
}

/** 有哪几天的日记（公开 + 私人各一份清单，倒序） */
function journalDays(kind = 'public') {
  const base = join(ROOT, 'journal')
  const dirs = kind === 'private' ? [join(base, 'private')] : [base, join(base, 'public')]
  const seen = new Set()
  for (const dir of dirs) {
    try {
      for (const f of readdirSync(dir)) {
        const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(f)
        if (m) seen.add(m[1])
      }
    } catch { /* 没有这个目录 */ }
  }
  return [...seen].sort().reverse()
}

/* ── 核心人格文件（只读）──────────────────────────────────────────────── */
/* 2026-11-02 19:4x 主人：「人格栏目下面的文件只放和人格有关的核心文件就行，其他的可以去文档栏目去找」。
 * 控制台「人格」页只留「我是谁」这条线上的：身份 / 锚点 / 说话风格 / 语气样本 / 口味 / 隐私红线。
 * 目标、待办、问题、能力不是人格，搬到「文档」页的「自我文档」分区（同一份本地文件，可读可改）。 */
const SELF_CORE = [
  ['identity', '我是谁'], ['anchor', '人格锚点'], ['style', '说话风格'], ['voice', '语气样本'],
  ['taste', '口味'], ['privacy', '隐私红线'],
]
const SELF_DOCS = [
  ['goals', '目标'], ['pending', '待回报'], ['questions', '问题清单'], ['capabilities', '我会什么'],
]
const SELF_FILES = [...SELF_CORE, ...SELF_DOCS]
function selfList(list = SELF_CORE) {
  return list.map(([id, label]) => {
    const p = join(ROOT, 'self', `${id}.md`)
    let bytes = 0, at = null
    try { const st = statSync(p); bytes = st.size; at = st.mtime.toISOString() } catch { /* 没写过 */ }
    return { id, label, exists: existsSync(p), bytes, at }
  })
}
function saveSelf(id, text) {
  const hit = SELF_FILES.find(([x]) => x === id)
  if (!hit) return { ok: false, error: '没有这个文件' }
  const p = join(ROOT, 'self', `${id}.md`)
  const old = readText(p)
  if (old === text) return { ok: true, unchanged: true, file: readSelf(id) }
  try { copyFileSync(p, `${p}.bak-console-${new Date().toISOString().replace(/[:.]/g, '-')}`) } catch { /* 备份失败不拦保存 */ }
  writeFileSync(p, text, 'utf8')
  const a = old.split('\n'), b = String(text).split('\n')
  const changed = []
  for (let i = 0; i < Math.max(a.length, b.length) && changed.length < 4; i++) {
    if ((a[i] || '') !== (b[i] || '')) changed.push({ line: i + 1, from: (a[i] || '').slice(0, 120), to: (b[i] || '').slice(0, 120) })
  }
  logEdit({ kind: 'self', id, label: hit[1], oldLines: a.length, newLines: b.length, changed })
  return { ok: true, file: readSelf(id), change: { oldLines: a.length, newLines: b.length } }
}
function readSelf(id) {
  const hit = SELF_FILES.find(([x]) => x === id)
  if (!hit) return null
  const p = join(ROOT, 'self', `${id}.md`)
  return { id, label: hit[1], path: p, exists: existsSync(p), text: readText(p) }
}

/* ── 人格正文：汇报里的两个数，点开就能读 ───────────────────────────────
 * 2026-11-02 19:5x 主人：「核心人格的 7000 多字在哪里看……也要能看」。
 * 汇报只给数不给正文；这里按注入顺序把原件摊开，只读。
 * 三份 = identity + anchor + persona-core；字数和顶上汇报同一把尺（去空白）。 */
const PERSONA_FILES = [
  ['identity', '我是谁', 'self', '人格正文，可改的那一份'],
  ['anchor', '人格锚点', 'self', '慢变量，钉价值，不常动'],
  ['persona', '每轮人格卡', 'prompt', '每轮拼进在岸 / 出海提示词；改它等于同时改两边'],
]
function personaFull() {
  const count = (t) => [...String(t || '').replace(/\s/g, '')].length
  const parts = PERSONA_FILES.map(([id, label, where, note]) => {
    const p = where === 'prompt' ? join(PLUGIN_ROOT, 'prompts', 'persona-core.md') : join(ROOT, 'self', `${id}.md`)
    const text = readText(p)
    return { id, label, note, where, path: p, exists: existsSync(p), chars: count(text), raw: [...text].length, bytes: text.length, text }
  })
  const total = parts.reduce((s, x) => s + x.chars, 0)
  const totalRaw = parts.reduce((s, x) => s + x.raw, 0)
  return {
    ok: true,
    total,
    totalRaw,
    injected: parts.find((x) => x.id === 'persona')?.raw || 0,
    parts,
    at: new Date().toISOString(),
    note: '只读；字数按去空白口径，和人格系统汇报同一把尺。改正文去左边对应的那篇。',
  }
}

/* ── 每日简报 ──────────────────────────────────────────────────────────── */
function briefDays() {
  const dir = join(ROOT, 'briefs')
  const out = []
  try {
    for (const f of readdirSync(dir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(f)
      if (!m) continue
      const p = join(dir, f)
      const st = statSync(p)
      out.push({ day: m[1], bytes: st.size, mtime: st.mtime.toISOString() })
    }
  } catch { /* 没这个目录 */ }
  return out.sort((a, b) => (a.day < b.day ? 1 : -1))
}

function readBrief(day) {
  const d = day || briefDays()[0]?.day || dayKey()
  const p = join(ROOT, 'briefs', `${d}.md`)
  return { day: d, path: p, exists: existsSync(p), text: readText(p) }
}

/* ── 模型：读桌面模型页，写 config.model[kind] + 立刻重生成 overlay ──────── */

/* 2026-11-03 22:5x 主人：「主力没法改思考程度」。
 * 根因：模型页 YAML 里只有 pi-ai provider 手写了 reasoningEfforts；DeepSeek 官方那几支
 * 的档位是 adapter 自带的（off/low/high/max），YAML 里没有 → readModelPage 拿到空数组 →
 * 前端把下拉灰掉、保存也会拒（saveModelCandidates 里 !efforts.length 就 delete）。
 * index.js 那条路有 enrichModelOptions 去问 DSH 运行时，但 console 是独立进程，
 * 拿不到 llm 服务。这里按 provider 补一张兜底表，只补「已知 adapter 支持」的档位。
 * 回退：删掉这个函数和两处 effortsOf() 调用，恢复成 opt.efforts。 */
const EFFORT_FALLBACK = {
  'deepseek-official': ['off', 'low', 'high', 'max'],
}
function effortsOf(opt) {
  if (!opt) return []
  const listed = Array.isArray(opt.efforts) ? opt.efforts : []
  if (listed.length) return listed
  const p = String(opt.provider || '').toLowerCase()
  if (EFFORT_FALLBACK[p]) return EFFORT_FALLBACK[p]
  if (/iluvatar|dsv41/.test(p)) return ['off', 'low', 'medium', 'high', 'max']
  return []
}

function modelView() {
  const cfg = readJson(join(ROOT, 'config.json'), {}) || {}
  const page = readModelPage()
  let cursor = {}
  try { cursor = JSON.parse(readText(join(ROOT, 'state', 'model-cursor.json'))) || {} } catch { /* 没有游标 */ }
  const block = {}
  for (const k of MODEL_KINDS) {
    const sel = selectionFromConfig(cfg, k)
    const list = candidateSelections(cfg, k)
    // 2026-11-30 14:5x 主人：「控制台要显示当前每个渠道的模型指针指的是哪个模型」。
    // runIndex 只说明「第几个」，这里把那个候选本身也一起给出，前端直接写模型名。
    const pointerIndex = list.length ? Math.min(Math.max(0, Number(cursor[k]) || 0), list.length - 1) : 0
    const pointer = list[pointerIndex] || sel
    block[k] = {
      label: KIND_LABEL[k] || k,
      selection: sel,
      candidates: list,
      text: describeSelection(sel),
      runIndex: pointerIndex,
      pointer,
      pointerIndex,
      pointerText: describeSelection(pointer),
      primaryProbeAt: pointerIndex > 0 ? readModelProbe(ROOT, k).at : 0,
      overlay: sel ? join(ROOT, 'state', `model-overlay-${k}.yml`) : null,
    }
  }
  return {
    ok: true,
    source: page.file,
    sourceOk: page.ok,
    sourceError: page.error || '',
    default: page.default,
    maxCandidates: MAX_MODEL_CANDIDATES,
    options: (page.options || []).map((o) => ({
      provider: o.provider, providerLabel: o.providerLabel, model: o.model, modelLabel: o.modelLabel,
      label: o.label, efforts: effortsOf(o),
    })),
    ...block,
  }
}

function sameSel(a, b) {
  if (!a || !b) return false
  return a.provider === b.provider && a.model === b.model && (a.reasoningEffort || '') === (b.reasoningEffort || '')
}

/** 把指针挪到某个候选：index 或 selection（identity 优先，行被编辑/去重也不会指错）。
 *  2026-11-30 14:5x 主人：「切换指针回到主力或者指针切到备选…不是强制一直是那个模型，还是会报错顺延」。
 *  所以只写游标 + 清回探，不钉死；下一班起不来照样顺延。 */
function saveModelPointer(kind, body) {
  const list = candidateSelections(readJson(join(ROOT, 'config.json'), {}) || {}, kind)
  if (!list.length) return { ok: false, error: '这一类还没配候选模型，先保存一个主力' }
  let idx = -1
  if (body?.selection && typeof body.selection === 'object') {
    const s = normalizeSelection(body.selection)
    idx = list.findIndex((x) => sameSel(x, s))
  } else if (body?.index !== undefined) {
    idx = Math.floor(Number(body.index))
  }
  if (!(idx >= 0 && idx < list.length)) return { ok: false, error: '这个模型不在候选表里，先保存列表再转指针' }
  const r = setModelPointer(ROOT, kind, idx)
  if (!r.selection) return { ok: false, error: '指针没转成' }
  return { ok: true, pointer: describeSelection(r.selection), pointerIndex: r.index, ...modelView() }
}

/** 上移/下移一个候选（指数组顺序，主力恒在 [0]）。
 *  指针跟着「原来指着的那个模型」走，不跟格子号；移完清回探，别让旧排期把指针拽回主力。 */
function saveModelMove(kind, body) {
  const p = join(ROOT, 'config.json')
  const cfg = readJson(p, {}) || {}
  const list = candidateSelections(cfg, kind)
  if (list.length < 2) return { ok: false, error: '只有一个候选，没得移' }
  let from = -1
  if (body?.selection && typeof body.selection === 'object') {
    const s = normalizeSelection(body.selection)
    from = list.findIndex((x) => sameSel(x, s))
  } else if (body?.index !== undefined) {
    from = Math.floor(Number(body.index))
  }
  if (!(from >= 0 && from < list.length)) return { ok: false, error: '这一行不在候选表里' }
  const dir = Number(body?.dir) > 0 ? 1 : -1
  const to = from + dir
  if (to < 0 || to >= list.length) return { ok: false, error: dir > 0 ? '已经在最下面' : '已经是主力，不能再上移' }
  const prevPointer = list[Math.min(Math.max(0, readModelCursor(ROOT, kind)), list.length - 1)]
  const next = list.slice()
  ;[next[from], next[to]] = [next[to], next[from]]
  const cur = cfg.model || {}
  cfg.model = { ...cur, [kind]: next[0], [`${kind}Fallbacks`]: next.slice(1) }
  try { copyFileSync(p, `${p}.bak-console-${new Date().toISOString().replace(/[:.]/g, '-')}`) } catch { /* 备份失败不拦保存 */ }
  writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
  const idx = next.findIndex((s) => sameSel(s, prevPointer))
  const keep = idx >= 0 ? idx : 0
  writeModelCursor(ROOT, kind, keep)
  clearModelProbe(ROOT, kind)
  writeModelOverlay(ROOT, kind, next[keep])
  return { ok: true, ...modelView() }
}

function saveModel(body) {
  const kind = String(body?.kind || '')
  if (!MODEL_KINDS.includes(kind)) return { ok: false, error: `kind 只能是 ${MODEL_KINDS.join(' / ')}` }
  // 2026-11-30 14:5x：指针跳转 / 候选上下移（设置页模型那一栏要的三种动作）。
  if (body?.action === 'pointer') return saveModelPointer(kind, body)
  if (body?.action === 'move') return saveModelMove(kind, body)
  // 2026-11-03 22:4x 门房加：设置页现在能直接编辑整条降级链（1~3 个）。
  // 旧的一次一个的选择接口留着（eye_model 和老前端还在走它）。
  if (Array.isArray(body?.candidates)) return saveModelCandidates(kind, body.candidates)
  const p = join(ROOT, 'config.json')
  const cfg = readJson(p, {}) || {}
  const cur = cfg.model || {}
  if (body?.clear) {
    cfg.model = { ...cur, [kind]: null, [`${kind}Fallbacks`]: [] }
  } else {
    const sel = normalizeSelection(body)
    if (!sel) return { ok: false, error: '需要 provider + model' }
    const page = readModelPage()
    const opt = page.ok ? (page.options || []).find((o) => o.provider === sel.provider && o.model === sel.model) : null
    if (page.ok && (page.options || []).length && !opt) return { ok: false, error: `桌面模型页里没有 ${sel.provider} / ${sel.model}` }
    // 思考档位：模型页/运行时都没报档位的（如 deepseek-flash），别硬写一个上去。
    const efforts = effortsOf(opt)
    if (sel.reasoningEffort && efforts.length && !efforts.includes(sel.reasoningEffort)) {
      return { ok: false, error: `${sel.model} 只支持思考档位：${efforts.join(' / ')}` }
    }
    const prev = cur[kind]
    const samePick = prev && prev.provider === sel.provider && prev.model === sel.model
    if (!sel.reasoningEffort && samePick && prev.reasoningEffort && !efforts.length) sel.reasoningEffort = prev.reasoningEffort
    if (sel.reasoningEffort && !efforts.length) delete sel.reasoningEffort
    const fb = Array.isArray(cur[`${kind}Fallbacks`]) ? cur[`${kind}Fallbacks`] : []
    cfg.model = {
      ...cur,
      [kind]: sel,
      [`${kind}Fallbacks`]: fb.filter((x) => !(x?.provider === sel.provider && x?.model === sel.model)),
    }
  }
  try { copyFileSync(p, `${p}.bak-console-${new Date().toISOString().replace(/[:.]/g, '-')}`) } catch { /* 备份失败不拦保存 */ }
  writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
  const sel = cfg.model?.[kind] ? normalizeSelection(cfg.model[kind]) : null
  writeModelOverlay(ROOT, kind, sel)
  writeModelCursor(ROOT, kind, 0)
  return { ok: true, ...modelView() }
}

/** 整条候选表一起写：[0] 主力存 model.<kind>，后面几个存 model.<kind>Fallbacks。
 *  跟 index.js 里 eye_model 的那条保存路径同语义：先逐个验，再写，游标归零。 */
function saveModelCandidates(kind, rawList) {
  const p = join(ROOT, 'config.json')
  const cfg = readJson(p, {}) || {}
  const page = readModelPage()
  const list = []
  for (const raw of rawList) {
    const sel = normalizeSelection(raw)
    if (!sel) continue
    const opt = page.ok ? (page.options || []).find((o) => o.provider === sel.provider && o.model === sel.model) : null
    if (page.ok && (page.options || []).length && !opt) {
      return { ok: false, error: `桌面模型页里没有 ${sel.provider} / ${sel.model}` }
    }
    const efforts = effortsOf(opt)
    if (sel.reasoningEffort && efforts.length && !efforts.includes(sel.reasoningEffort)) {
      return { ok: false, error: `${sel.model} 只支持思考档位：${efforts.join(' / ')}` }
    }
    if (sel.reasoningEffort && !efforts.length) delete sel.reasoningEffort
    const k = `${sel.provider}/${sel.model}/${sel.reasoningEffort || ''}`
    if (list.some((x) => `${x.provider}/${x.model}/${x.reasoningEffort || ''}` === k)) continue
    list.push(sel)
  }
  if (!list.length) return { ok: false, error: '至少要留一个模型' }
  if (list.length > MAX_MODEL_CANDIDATES) return { ok: false, error: `最多放 ${MAX_MODEL_CANDIDATES} 个候选` }
  /* 2026-11-30 14:5x：保存不再把指针一巴掌拍回主力 —— 以前这里写死 writeModelCursor(0)，
   * 主人刚在页面上把指针拨到备选，改个思考档位一保存就被拽回主力，看着像「切了没生效」。
   * 现在按 **选了哪个模型** 记：同一个模型还在表里就保留它所在的格子；删掉了才回 0。 */
  const prevList = candidateSelections(cfg, kind)
  const prevIdx = prevList.length ? Math.min(Math.max(0, readModelCursor(ROOT, kind)), prevList.length - 1) : 0
  const prevSel = prevList[prevIdx] || null
  const cur = cfg.model || {}
  cfg.model = { ...cur, [kind]: list[0], [`${kind}Fallbacks`]: list.slice(1) }
  try { copyFileSync(p, `${p}.bak-console-${new Date().toISOString().replace(/[:.]/g, '-')}`) } catch { /* 备份失败不拦保存 */ }
  writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
  const keepFound = prevSel ? list.findIndex((s) => sameSel(s, prevSel)) : -1
  const keep = keepFound >= 0 ? keepFound : 0
  writeModelOverlay(ROOT, kind, list[keep])
  writeModelCursor(ROOT, kind, keep)
  clearModelProbe(ROOT, kind)
  return { ok: true, ...modelView() }
}

/* ── Hindsight：同步进度 + 手动同步一次（纯本地 HTTP，不花模型钱）──────── */
function hindsightStatus() {
  const cur = readJson(join(ROOT, '.hindsight-sync.json'), { records: 0, days: {} }) || {}
  let cfg = {}
  try { cfg = JSON.parse(readText(join(homedir(), '.hindsight', 'coding-agent.json'))) || {} } catch { /* 没配 */ }
  let last = null
  try { last = statSync(join(ROOT, '.hindsight-sync.json')).mtime.toISOString() } catch { /* 没同步过 */ }
  return {
    ok: true,
    records: Number(cur.records) || 0,
    localRecords: loadRecords().length,
    days: Object.keys(cur.days || {}).length,
    bank: cfg.bankId || 'personal::world-eye',
    apiUrl: cfg.apiUrl || 'http://127.0.0.1:8890',
    configFound: Object.keys(cfg).length > 0,
    lastSync: last,
  }
}

function runHindsightSync() {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(HERE, '..', 'scripts', 'hindsight-sync.mjs')], { cwd: ROOT, env: process.env })
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { out += d })
    const timer = setTimeout(() => { try { p.kill('SIGKILL') } catch { /* ignore */ } resolve({ code: -1, out: `${out}\n[25 秒没跑完，已掐断]` }) }, 25000)
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out }) })
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: String(e?.message || e) }) })
  })
}

/* ── 配置：只开白名单，其它 403 ─────────────────────────────────────────── */
const WRITABLE = new Set([
  // 醒来
  'wake.enabled', 'wake.wakesPerDay', 'wake.idleChance', 'wake.doorGate', 'wake.maxItems',
  'wake.windowEnabled', 'wake.windows', 'wake.alarmFallbackMinutes',
  // 发布
  'publish.review.enabled', 'publish.commentsPerDay', 'publish.repliesPerDay', 'publish.notifyOwner',
  'publish.redact', 'publish.comment', 'publish.video',
  // 记忆 / 心情 / 额度
  'memory.archiveDays', 'memory.autoArchive', 'mood.staleHours', 'mood.neutral',
  'budget.dailyCny', 'budget.warnRatio',
  // 门房交接线（2026-11-01 19:1x 主人：这类参数也搬进控制台）
  'door.handover.softTokens', 'door.handover.remindTokens',
  'door.relayOnly',
  // 看片（2026-11-01 合并：B站 / 抖音共用一套；旧的 douyin.watchSeconds 只能读，不再写）
  'watch.seconds', 'watch.frames', 'watch.whisperModel',
  // 抖音（B站 那条路不在这里）
  'douyin.enabled', 'douyin.headless',
  // QQ 聊天窗口（NapCat / OneBot；2026-11-07 00:2x 主人：「设置里面能配置相关信息」）
  'qq.enabled', 'qq.httpUrl', 'qq.token', 'qq.allowUsers',
  'qq.listenHost', 'qq.listenPort', 'qq.secret',
  'qq.minGapMs', 'qq.maxPerHour', 'qq.maxChars', 'qq.idleMinutes',
  'qq.tools',
  // 2026-11-07 01:4x 主人：「安静时段和冒泡概率的窗口设置是不是没用了，删掉」
  // 都不再有运行时代码读（qq.quietStart/quietEnd 是死配置，qq.group.* 群聊没接线），
  // 设置页已撤，写入口也一起关掉。
  'douyin.autoLike', 'douyin.autoComment', 'douyin.autoReply', 'douyin.autoShare', 'douyin.autoDm', 'douyin.sticker',
  'douyin.daily.watch', 'douyin.daily.like', 'douyin.daily.comment', 'douyin.daily.reply', 'douyin.daily.share', 'douyin.daily.dm',
  // 飞书
  'feishu.enabled', 'feishu.autoSync', 'feishu.thinkingCard', 'feishu.sweepMinutes', 'feishu.auditDaily', 'feishu.perDay', 'feishu.folderName',
  // IM

  // 2026-11-01 19:5x：细致参数（主人：「可变的参数和设置很多，不要少」）
  'wake.maxItems', 'wake.doorDelayMinutes', 'wake.alarmFallbackMinutes', 'standby',
  'publish.article', 'publish.ownVideoRepliesPerDay', 'publish.ownVideoRepliesPerUser', 'publish.dmPerDay',
  'publish.mentionName', 'publish.defaultVideoOfInterest', 'publish.review.notify',
  'publish.quietHours.start', 'publish.quietHours.end',
  'publish.fence.enabled', 'publish.fence.requireUploader', 'publish.fence.onePerRoot', 'publish.fence.maxAgeDays',
  'publish.fence.names', 'publish.fence.negations',
  'mood.floor', 'mood.driftHalfLifeHours', 'mood.eventHalfLifeHours', 'mood.eventCap',
  'budget.dailyCalls', 'budget.hardStop',
  'harvest.days', 'harvest.seenDays', 'harvest.maxItems',
  'speak.enabled', 'speak.slots', 'speak.channels', 'speak.windowMin', 'speak.quietMin',
  'sync.enabled', 'sync.auto',
  'douyin.mentionName', 'douyin.cdpUrl', 'douyin.pythonPath', 'douyin.msgAllowTo', 'douyin.keywords',
  'im.enabled', 'im.maxChars', 'im.targets', 'im.urgentTargets',
])
// 内容源是数组，按序号开白：sources.3.enabled / sources.3.limit
const WRITABLE_PATTERNS = [/^sources\.\d+\.(enabled|limit)$/]
const canWrite = (k) => WRITABLE.has(k) || WRITABLE_PATTERNS.some((re) => re.test(k))

function patchConfig(patch) {
  const p = join(ROOT, 'config.json')
  const cur = readJson(p, {}) || {}
  const bad = []
  const before = {}
  for (const k of Object.keys(patch || {})) before[k] = getDot(cur, k)
  for (const [k, v] of Object.entries(patch || {})) {
    if (!canWrite(k)) { bad.push(k); continue }
    if (typeof v === 'number' && !Number.isFinite(v)) { bad.push(`${k}（不是有效数字）`); continue }
    if (k === 'wake.windows') {
      const t = /^([01]\d|2[0-3]):[0-5]\d$/
      const ok = Array.isArray(v) && v.every((w) => w && t.test(w.start) && t.test(w.end) && w.start < w.end)
      if (!ok) { bad.push('wake.windows（时段格式不对，要 08:00-12:00 且开始早于结束）'); continue }
    }
    const parts = k.split('.')
    if (parts.some((x) => x === '__proto__' || x === 'constructor' || x === 'prototype')) { bad.push(k); continue }
    let o = cur
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i]
      if (o[key] == null || typeof o[key] !== 'object') o[key] = /^\d+$/.test(parts[i + 1]) ? [] : {}
      o = o[key]
    }
    o[parts[parts.length - 1]] = v
  }
  if (bad.length) return { ok: false, error: `这些字段不许从控制台改：${bad.join(', ')}` }
  // 改之前留一份，坏了能顺着退回去（控制台不是主人日常会开备份的地方）
  try {
    copyFileSync(p, `${p}.bak-console-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  } catch { /* 备份失败不拦保存 */ }
  writeFileSync(p, JSON.stringify(cur, null, 2) + '\n', 'utf8')
  /* 2026-12-25 04:0x：控制台改了「只走中继」→ 也推给中继 settings，
     别让手机「门房」面板显示旧值、下一次收消息又把它翻回去。 */
  if (Object.prototype.hasOwnProperty.call(patch || {}, 'door.relayOnly')) {
    try {
      const conf = readDoorRelayConfig(ROOT)
      if (conf) relaySetSettings(conf, { relayOnly: cur?.door?.relayOnly === true }).catch(() => {})
    } catch { /* 推不上去不影响本地保存 */ }
  }
  // 2026-11-01 20:0x 主人问「作息窗口是干啥的、生效了吗」—— 页面上的三段其实来自
  // wake.windowsSaved（旧值），清的只是 wake.windows，看着像没保存。保存时两边一起写，
  // 让「看到的就是生效的」；显不生效由 wake.windowEnabled 决定。
  if (Object.prototype.hasOwnProperty.call(patch || {}, 'wake.windows')) {
    cur.wake = cur.wake || {}
    cur.wake.windowsSaved = Array.isArray(cur.wake.windows) ? cur.wake.windows : []
  }
  const changes = []
  for (const k of Object.keys(patch || {})) {
    const after = getDot(cur, k)
    if (JSON.stringify(after) !== JSON.stringify(before[k])) changes.push({ k, from: briefVal(before[k]), to: briefVal(after) })
  }
  if (changes.length) logEdit({ kind: 'config', changes })
  return { ok: true, config: cur, changes }
}

/* ── HTTP ──────────────────────────────────────────────────────────────── */

/* sendJson / readBody 已搬去 console/http/router.mjs（R3，2026-11-23）：行为逐字不变。 */

/* ── 「刷过的视频」封面：只在页面要的时候现取，不落盘 ────────────────────────
 * 2026-11-01 20:14 主人：「刷过的视频要像刷B站插件一样看到封面（一页加载数量限制，
 * 翻页）（实时加载，不占存储，离开就没有）」。
 * 所以这里**不预抓、不写磁盘**：页面翻到哪一页，就把那一页的 ref 发上来，
 * 现取一遍 URL 回给浏览器；图片本体再走 /api/img 直通。内存里只留 2 分钟
 * （同一个页面 30 秒重绘一次时不至于把 B站 接口打爆），进程退出就没了。
 * refs 上限 40，够一页 24 条 + 余量；B站 并发 6 条去拿 view.pic。 */
const coverMemo = new Map() // key = `bilibili:${bvid}` → { at, url }
const COVER_TTL = 120_000
async function biliCoverOne(bvid) {
  const ck = `bilibili:${bvid}`
  const hit = coverMemo.get(ck)
  if (hit && Date.now() - hit.at < COVER_TTL) return hit.url
  try {
    const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000),
    })
    const j = await r.json()
    const pic = j?.code === 0 ? String(j.data?.pic || '').replace(/^http:/, 'https:') : ''
    coverMemo.set(ck, { at: Date.now(), url: pic })
    return pic
  } catch { coverMemo.set(ck, { at: Date.now(), url: '' }); return '' }
}
function douyinCoverMap() {
  /* 抖音没有「按 id 批量取封面」的便宜接口：作品快照里带的 cover 就是现成的，
   * 刷过的记录（seen.jsonl）里也可能有。拼一份 id→封面 的表，查不到就空着。 */
  const map = new Map()
  const snap = readJson(join(ROOT, 'douyin', 'my-posts.json'), null)
  for (const it of (snap?.items || [])) if (it.awemeId && it.cover) map.set(String(it.awemeId), it.cover)
  for (const line of readText(join(ROOT, 'douyin', 'seen.jsonl')).split('\n')) {
    if (!line.trim()) continue
    try {
      const j = JSON.parse(line)
      if (j?.ref && j?.cover) map.set(String(j.ref), String(j.cover))
    } catch { /* 坏行跳过 */ }
  }
  return map
}
async function watchCovers({ platform = 'bilibili', refs = [] } = {}) {
  const list = [...new Set(refs.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 40)
  const out = {}
  if (platform === 'douyin') {
    const map = douyinCoverMap()
    for (const ref of list) out[ref] = map.get(ref) || ''
    return out
  }
  for (let i = 0; i < list.length; i += 6) {
    const chunk = list.slice(i, i + 6)
    const got = await Promise.all(chunk.map((bv) => biliCoverOne(bv).catch(() => '')))
    chunk.forEach((bv, k) => { out[bv] = got[k] || '' })
  }
  return out
}

/* 抖音「刷过的」：dy-record 按天分组返回，这里摊平成 items（页面表格只吃平表） */
function dyWatchedFlat({ days = 90 } = {}) {
  const w = dyWatchedRecent({ days, platform: 'douyin', home: join(ROOT, 'douyin') })
  const items = (w.days || []).flatMap((d) => (d.items || []).map((x) => ({ ...x, day: d.day })))
  return { ...w, ok: w.ok !== false, platform: 'douyin', items, total: w.total ?? items.length }
}

/* ── 账号登录（2026-11-01 20:2x 主人：「抖音和B站在设置栏目登录账号那个别丢了」）──
 * 控制台设置页的「账号登录」栏：
 *   GET  /api/account/login            → 两边登录态 + 凭证位置
 *   POST /api/account/login {platform,action,…}
 *     bili   start → 出二维码（dataURL，不落盘）；poll → 查结果，成功就写 bili_credential.json
 *     douyin login → 起 Python 半边出二维码（PNG 落 douyin/login-qr.png）；login_poll → 查结果
 *   GET  /api/dy-qr → 抖音那张二维码 PNG（本地文件，不进 DOM 路径）
 * ⚠️ 抖音那条要起浏览器，第一次十几秒；页面会显示「正在起」。
 */
const BILI_HOME = join(homedir(), '.dsh', 'bili-duty')
const BILI_QR_GEN = 'https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header'
const BILI_QR_POLL = 'https://passport.bilibili.com/x/passport-login/web/qrcode/poll?source=main-fe-header&qrcode_key='
const UA_BILI = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
let _world = null
const wx = () => (_world || (_world = createWorld()))
function biliCredStatus() {
  const p = join(BILI_HOME, 'bili_credential.json')
  const j = readJson(p, null)
  if (!j) return { ok: false, loggedIn: false, path: p, hint: '还没有凭证文件；扫码登录一次就会写这里' }
  const sess = j.sessdata || j.SESSDATA || ''
  return { ok: Boolean(sess), loggedIn: Boolean(sess), uid: String(j.dedeuserid || j.DedeUserID || ''), path: p }
}
function douyinLoginStatus() {
  const st = readJson(join(ROOT, 'douyin', 'state.json'), {}) || {}
  const snap = readJson(join(ROOT, 'douyin', 'my-posts.json'), null)
  return {
    ok: true, loggedIn: Boolean(st.loggedIn || snap?.loggedIn),
    nickname: st.nickname || snap?.nickname || '', uid: st.uid || snap?.uid || '',
    qr: existsSync(join(ROOT, 'douyin', 'login-qr.png')),
  }
}
/* ── QQ 登录二维码（2026-11-07 11:58 主人：「控制台那里的QQ账号设置能不能加一个功能可以生成登录二维码」）──
 * 2026-11-07 16:2x 协议端从 NapCat 换成 SnowLuma（主人：「用 snowluma 项目调用 QQ 应用注入而不是 napcat」）。
 *   两种协议端的码来的地方不一样：
 *   · NapCat：容器里 /app/napcat/cache/qrcode.png，一个文件，直接 cat；
 *   · SnowLuma：码是容器里 Linux QQ 的登录窗画在 Xvfb :1 上的，没有文件 ——
 *     只能截 X11 屏再裁出中间那块。登录窗固定在 1920x1080 正中，所以裁 240x240 的固定位置；
 *     窗口要是哪天挪了位置，裁出来是白的，那就要改 SNOWLUMA_QR_CROP。
 *   换回 NapCat 只要设 WORLD_EYE_QQ_CONTAINER=napcat，走原来那条路。
 * OneBot 有响应（get_login_info 拿到 user_id）就说明已登录，不用出码。
 * 容器没挂到宿主，只能 docker exec；Docker Desktop 的 bin 不在 PATH 里，按候选路径找。 */
const DOCKER_BINS = [
  join(homedir(), '.docker', 'bin', 'docker'),
  '/Applications/Docker.app/Contents/Resources/bin/docker',
  '/usr/local/bin/docker',
  '/opt/homebrew/bin/docker',
]
function dockerBin() {
  for (const p of DOCKER_BINS) if (existsSync(p)) return p
  return 'docker'
}
const QQ_GATEWAY = () => process.env.WORLD_EYE_QQ_CONTAINER || 'snowluma'
/** SnowLuma 容器里 Xvfb 的分辨率和登录窗二维码的位置。
 *  ⚠️ 2026-12-19：QQ 客户端把登录窗换成了 680x440 @ +620+310 的新布局（原来按 320x460 的旧窗裁），
 *  二维码在窗内 x 474..605 / y 115..245 → 全屏 1094..1225 / 425..555；裁 164x164 留一圈白边才扫得着。
 *  换布局后再改这里（量法：DISPLAY=:1 ffmpeg 截一张 680x440 的窗，找 QR 黑点边界）。 */
const SNOWLUMA_DISPLAY = process.env.WORLD_EYE_QQ_DISPLAY || ':1'
const SNOWLUMA_QR_CROP = process.env.WORLD_EYE_QQ_QR_CROP || '164:164:1077:408'
function readNapcatQr() {
  const bin = dockerBin()
  const buf = execFileSync(bin, ['exec', 'napcat', 'cat', '/app/napcat/cache/qrcode.png'], { timeout: 8000, maxBuffer: 8 << 20 })
  let mtime = 0, size = buf.length
  try {
    const st = execFileSync(bin, ['exec', 'napcat', 'stat', '-c', '%Y %s', '/app/napcat/cache/qrcode.png'], { timeout: 8000, encoding: 'utf8' }).trim().split(/\s+/)
    mtime = Number(st[0] || 0) * 1000
    size = Number(st[1] || size)
  } catch { /* 没 stat 也能用，mtime 留 0 */ }
  return { buf, mtime, size }
}
/** 二维码换没换看内容、不看文件时间：截图每次都是新的，只有像素变了才是换了码。 */
let snowlumaQrSeen = { sha: '', at: 0 }
function readSnowlumaQr() {
  const bin = dockerBin()
  const c = QQ_GATEWAY()
  execFileSync(bin, ['exec', c, 'sh', '-c',
    `DISPLAY=${SNOWLUMA_DISPLAY} ffmpeg -y -loglevel error -f x11grab -video_size 1920x1080 -i ${SNOWLUMA_DISPLAY} -frames:v 1 -vf crop=${SNOWLUMA_QR_CROP},scale=480:480:flags=neighbor /tmp/qq-qr.png`],
  { timeout: 20_000 })
  const buf = execFileSync(bin, ['exec', c, 'cat', '/tmp/qq-qr.png'], { timeout: 8000, maxBuffer: 8 << 20 })
  const sha = createHash('sha1').update(buf).digest('hex')
  if (sha !== snowlumaQrSeen.sha) snowlumaQrSeen = { sha, at: Date.now() }
  return { buf, mtime: snowlumaQrSeen.at, size: buf.length }
}
/* ── 让容器里那块屏「点得动」（2026-11-08 13:37 主人：「那个控制台设置自动出码会被提示挡住扫不了」）──
 * 掉登录时 QQ 会弹一个「下线通知」模态框，正好压在二维码上：控制台截出来永远是弹窗，扫不了。
 * 码过期了也只有一个「刷新」按钮，同样得在屏幕上点。这两个点击以前只能人去 noVNC 里点。
 * 容器里没有 xdotool，但 libX11 / libXtst 都在，python3 ctypes 直接调 XTest 发鼠标事件就行。 */
const QQ_CLICK_PY = `import ctypes,time,sys
x11=ctypes.CDLL("libX11.so.6"); xt=ctypes.CDLL("libXtst.so.6")
x11.XOpenDisplay.restype=ctypes.c_void_p; x11.XOpenDisplay.argtypes=[ctypes.c_char_p]
x11.XFlush.argtypes=[ctypes.c_void_p]
xt.XTestFakeMotionEvent.argtypes=[ctypes.c_void_p,ctypes.c_int,ctypes.c_int,ctypes.c_int,ctypes.c_ulong]
xt.XTestFakeButtonEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_int,ctypes.c_ulong]
d=x11.XOpenDisplay(sys.argv[1].encode())
if not d: raise SystemExit("no display")
x,y=int(sys.argv[2]),int(sys.argv[3])
xt.XTestFakeMotionEvent(d,-1,x,y,0); x11.XFlush(d); time.sleep(0.12)
xt.XTestFakeButtonEvent(d,1,1,0); x11.XFlush(d); time.sleep(0.06)
xt.XTestFakeButtonEvent(d,1,0,0); x11.XFlush(d); time.sleep(0.12)
print("ok")`
function sleepSync(ms) {
  try { execFileSync('sleep', [String(Math.max(0, ms) / 1000)], { timeout: 8000 }) } catch { /* 睡不成也接着走 */ }
}
/** 登录窗在屏幕上的绝对位置：xwininfo 里那行 `0x800003 "QQ": ("qq" "QQ")  320x460+0+0  +800+300`。 */
function qqWinRect() {
  try {
    const out = execFileSync(dockerBin(), ['exec', '-e', `DISPLAY=${SNOWLUMA_DISPLAY}`, QQ_GATEWAY(), 'xwininfo', '-root', '-tree'],
      { timeout: 8000, encoding: 'utf8', maxBuffer: 4 << 20 })
    /* 登录态下还有好几个别的 "QQ" 窗（主面板 800x600 之类），只认登录窗那个 320x460 */
    const cands = out.split('\n').filter((l) => /"QQ": \("qq" "QQ"\)/.test(l))
    const line = cands.find((l) => /\s320x460\+/.test(l)) || cands[0]
    if (!line) return null
    const m = line.match(/(\d+)x(\d+)\+\d+\+\d+\s+\+(-?\d+)\+(-?\d+)/)
    return m ? { w: Number(m[1]), h: Number(m[2]), x: Number(m[3]), y: Number(m[4]) } : null
  } catch { return null }
}
function qqClickAt(x, y) {
  try {
    execFileSync(dockerBin(), ['exec', QQ_GATEWAY(), 'python3', '-c', QQ_CLICK_PY, SNOWLUMA_DISPLAY, String(Math.round(x)), String(Math.round(y))],
      { timeout: 10_000, encoding: 'utf8' })
    return true
  } catch { return false }
}
/* 两个按钮在登录窗里的相对位置：12-19 新布局 680x440 @ +620+310 上量的——
 *   码过期后的「刷新」≈ (539,192)（窗内，= 全屏 1159,502）；
 *   弹窗「确定」老坐标 (249,273) 是旧 320x460 窗的，新布局下落在密码框下沿，点它没有副作用，先留着。 */
const QQ_BTN_OK = [249, 273]
const QQ_BTN_REFRESH = [539, 192]
/** 这张图现在是什么状态：蓝按钮多=弹窗挡着；红字多=码过期。阈值是 13:38–13:39 三张真图量的
 *  （弹窗 1502 / 0，过期 0 / 447，正常码 0 / 178——企鹅身上的红远比过期红字少）。 */
function qqCropStats() {
  try {
    const raw = execFileSync(dockerBin(), ['exec', QQ_GATEWAY(), 'sh', '-c',
      'ffmpeg -loglevel error -i /tmp/qq-qr.png -f rawvideo -pix_fmt rgb24 -'],
    { timeout: 10_000, maxBuffer: 8 << 20 })
    let blue = 0, red = 0
    for (let i = 0; i + 2 < raw.length; i += 3) {
      const r = raw[i], g = raw[i + 1], b = raw[i + 2]
      if (b > 150 && b - r > 60 && g > 60) blue++
      else if (r > 170 && r - g > 70 && r - b > 40) red++
    }
    return { blue, red }
  } catch { return null }
}
let qqHealAt = 0
/** 自愈：弹窗挡着就点掉，码过期就点刷新。点完由调用方重截一张。 */
function snowlumaHeal(stats) {
  const rect = qqWinRect()
  if (!rect) return { ok: false, did: [], hint: '找不到 QQ 登录窗（qq 进程没起来？）' }
  const did = []
  let s = stats || qqCropStats() || { blue: 0, red: 0 }
  if (s.blue > 300) {
    if (qqClickAt(rect.x + QQ_BTN_OK[0], rect.y + QQ_BTN_OK[1])) did.push('点掉「下线通知」')
    sleepSync(500)
    s = qqCropStats() || s
  }
  if (s.red > 300) {
    if (qqClickAt(rect.x + QQ_BTN_REFRESH[0], rect.y + QQ_BTN_REFRESH[1])) did.push('点「刷新」换一张码')
    sleepSync(900)
  }
  return { ok: true, did, rect }
}

function readGatewayQr() {
  return QQ_GATEWAY() === 'napcat' ? readNapcatQr() : readSnowlumaQr()
}
async function qqQrState() {
  let loggedIn = false, userId = null, nickname = ''
  try {
    const r = await qqLoginInfo(qqCfg(readJson(join(ROOT, 'config.json'), {})))
    if (r?.ok && r.userId) { loggedIn = true; userId = r.userId; nickname = r.nickname || '' }
  } catch { /* OneBot 没监听 = 还没登录 */ }
  if (loggedIn) return { ok: true, loggedIn: true, userId, nickname, hint: '已登录，不用扫码。' }
  const gateway = QQ_GATEWAY()
  try {
    let shot = readGatewayQr()
    let healed = ''
    /* 截屏裁出来的码会被「下线通知」挡住、会因为过期变成灰的：能自己点就自己点（6 秒内不重复点）。 */
    if (gateway !== 'napcat' && Date.now() - qqHealAt > 6000) {
      const s = qqCropStats()
      if (s && (s.blue > 300 || s.red > 300)) {
        qqHealAt = Date.now()
        const h = snowlumaHeal(s)
        if (h.did.length) { healed = h.did.join('，'); shot = readGatewayQr() }
      }
    }
    const { buf, mtime, size } = shot
    const at = mtime ? new Date(mtime).toLocaleTimeString('zh-CN', { hour12: false }) : ''
    return {
      ok: true, loggedIn: false, size, mtime, gateway, healed,
      image: `data:image/png;base64,${buf.toString('base64')}`,
      hint: gateway === 'napcat'
        ? `${at ? `${at} 生成，` : ''}约 2 分钟一换。手机 QQ 扫这张，扫完点「继续登录」；这个页面每 5 秒自动换最新一张。`
        : `${healed ? `刚才我${healed}；` : ''}${at ? `${at} 换的，` : ''}SnowLuma 的登录窗画在容器里的虚拟屏上，这里截屏裁出来。挡着就自己点掉，码过期就自己刷新；扫完点「继续登录」。`,
    }
  } catch (e) {
    return {
      ok: false, loggedIn: false, gateway,
      error: `读不到 ${gateway} 的二维码：${String((e && e.message) || e).split('\n')[0]}`,
      hint: gateway === 'napcat'
        ? '先确认容器在跑（docker ps --filter name=napcat）；容器没起来时不会出码。'
        : '先确认容器在跑（docker ps --filter name=snowluma），再看 QQ 进程：docker exec snowluma supervisorctl status。',
    }
  }
}

/** 让协议端重新出一张码。
 *  · SnowLuma：码是容器里 QQ 客户端画的，重启 `qq` 这个 supervisord 程序就会重来一张
 *    （不重启容器、不动登录卷，进程几秒就回来）；
 *  · NapCat：只能重启容器。
 *  请求立刻返回，页面继续轮询 /api/qq/qr 取新图。 */
function qqQrRestart() {
  const gateway = QQ_GATEWAY()
  try {
    if (gateway === 'napcat') {
      execFileSync(dockerBin(), ['restart', 'napcat'], { timeout: 30_000, encoding: 'utf8' })
      return { ok: true, restarting: true, gateway, hint: 'NapCat 已重启，正在重新出码；页面每 5 秒取一次，通常 5–15 秒出新图。' }
    }
    execFileSync(dockerBin(), ['exec', gateway, 'supervisorctl', 'restart', 'qq'], { timeout: 30_000, encoding: 'utf8' })
    return { ok: true, restarting: true, gateway, hint: 'QQ 已重启，正在重新出码；页面每 5 秒取一次，通常 10–20 秒出新图。' }
  } catch (e) {
    return {
      ok: false, gateway,
      error: `重启 ${gateway} 失败：${String((e && e.message) || e).split('\n')[0]}`,
      hint: gateway === 'napcat'
        ? '看容器状态：docker ps -a --filter name=napcat'
        : '看容器和进程：docker ps --filter name=snowluma · docker exec snowluma supervisorctl status',
    }
  }
}

function pickBiliCookies(list) {
  const want = { SESSDATA: 'sessdata', bili_jct: 'bili_jct', DedeUserID: 'dedeuserid', buvid3: 'buvid3' }
  const jar = {}
  for (const raw of list || []) {
    const first = String(raw || '').split(';')[0] || ''
    const i = first.indexOf('=')
    if (i <= 0) continue
    const k = first.slice(0, i).trim(), v = first.slice(i + 1).trim()
    if (want[k]) jar[want[k]] = v
  }
  return jar
}
async function biliLoginStart() {
  const r = await fetch(BILI_QR_GEN, { headers: { 'user-agent': UA_BILI }, signal: AbortSignal.timeout(15_000) })
  const j = await r.json()
  const d = j?.data
  if (!d?.qrcode_key || !d?.url) throw new Error(`生成二维码失败：${j?.message || '返回里没有 qrcode_key'}`)
  const image = await QRCode.toDataURL(d.url, { margin: 1, width: 260, errorCorrectionLevel: 'M' })
  return { ok: true, key: d.qrcode_key, url: d.url, image, note: '手机 B站 → 我的 → 扫一扫；约 3 分钟有效' }
}
async function biliLoginPoll(key) {
  const r = await fetch(BILI_QR_POLL + encodeURIComponent(key), { headers: { 'user-agent': UA_BILI }, signal: AbortSignal.timeout(15_000) })
  const j = await r.json()
  const d = j?.data || {}
  const state = d.code === 0 ? 'ok' : d.code === 86090 ? 'scanned' : d.code === 86101 ? 'waiting' : d.code === 86038 ? 'expired' : 'unknown'
  if (state !== 'ok') return { ok: true, state, code: d.code, message: d.message || '' }
  const jar = pickBiliCookies(r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')])
  if (!jar.sessdata) return { ok: false, state: 'ok', error: '登录成功但没拿到 SESSDATA（响应里没有 Set-Cookie）' }
  mkdirSync(BILI_HOME, { recursive: true })
  const file = join(BILI_HOME, 'bili_credential.json')
  writeFileSync(file, JSON.stringify({ ...jar, savedAt: new Date().toISOString() }, null, 2) + '\n')
  return { ok: true, state: 'ok', file, uid: jar.dedeuserid || '' }
}

const { readingBooks, readingBook, readingSearch, saveReadingNote, sendReadingMedia } = createReadingApi({
  root: ROOT, readText, readJson, dayKey, logEdit, buildBookGraph: worldview.buildBookGraph,
})

/* 🧩 能力舱（2026-11-17 主人：「做一个类似控制台设置里面可以开关的」「平时你可以看到一个索引」）。
   读：登记表 + 开关状态 + 上次使用；写：只改 capabilities.<id>.enabled，白名单 id 由登记表管。
   写完是「下一班生效」——宿主进程启动时读，不用重启 DSH。
   R3 第四刀（2026-11-24）：逻辑逐字没改，只是从大 if 链搬成表里的 handler。 */
function apiCapsGet(req, res) {
  const all = caps.list(ROOT)
  return sendJson(res, 200, {
    ok: true,
    on: all.filter((x) => x.enabled).length,
    total: all.length,
    caps: all,
    note: '改完下一班生效（不用重启 DSH）；关着的能力不注册工具、不占上下文。',
    indexFile: join(ROOT, 'self', 'capabilities-index.md'),
  })
}

async function apiCapsPost(req, res) {
  const body = await readBody(req)
  const r = caps.setEnabled(String(body.id || ''), Boolean(body.enabled), ROOT)
  if (r.ok) {
    try { caps.writeIndex(ROOT) } catch { /* 索引刷不动不影响开关 */ }
  }
  return sendJson(res, r.ok ? 200 : 400, r)
}

/* 模型设置页（谁是醒来/门房/QQ 的模型）：读写都只是转给 modelView / saveModel。 */
async function apiModelsGet(req, res) {
  return sendJson(res, 200, modelView())
}

async function apiModelsPost(req, res) {
  let body = ''
  for await (const chunk of req) body += chunk
  return sendJson(res, 200, saveModel(JSON.parse(body || '{}')))
}

/* R3 先行路由表（2026-11-23）：先搬 health / summary。
 * 旧代码这两条都不看 method（GET/POST 都回 200），所以表里登记 '*'，错误码与回退不变。
 * R3 第四刀（2026-11-24）：能力舱 / 模型也上表；它们只认 GET/POST，就只登记这两个。 */
const EARLY_ROUTES = createRouteTable([
  { method: '*', path: '/api/device-settings', handler: localDeviceSettings({ root: ROOT, bind: HOST }) },
  { method: '*', path: '/api/local-task-agent', handler: localTaskAgent({ bind: HOST, agent: managedPairing?.taskAgent }) },
  { method: '*', path: '/api/local-pairing', handler: localPairing({
    root: ROOT, bind: HOST, manager: managedPairing, memoryAuthority: managedPairing?.memoryAuthority,
  }) },
  { method: '*', path: '/api/summary', handler: (req, res) => sendJson(res, 200, summary()) },
  { method: '*', path: '/api/health', handler: async (req, res) => sendJson(res, 200, await healthChecks()) },
  /* R3 第四刀（2026-11-24）：能力舱 / 模型这两组从大 if 链搬上表。
     旧代码只认 GET 和 POST，别的 method 落到静态那层 404 —— 表里也只登记这两个，语义不变。 */
  { method: 'GET', path: '/api/caps', handler: (req, res) => apiCapsGet(req, res) },
  { method: 'POST', path: '/api/caps', handler: (req, res) => apiCapsPost(req, res) },
  { method: 'GET', path: '/api/models', handler: (req, res) => apiModelsGet(req, res) },
  { method: 'POST', path: '/api/models', handler: (req, res) => apiModelsPost(req, res) },
  /* 我的设备（2026-11-25 22:3x 主人：「控制台还要能多设备管理」「网页管理页面要内化成我们自己的」）。
     页面 `pages/devices.js` + 这条路由是我们自己的一版，不嵌 ds-harness-remote 的 /app/remote。
     只读：心跳台账 / LAN 邻居 / 主机表 三路文件；租约不联网取（P1 再加 30 秒缓存）；
     `?redact=1` 供以后经服务器出口时抹掉地址（本机页面默认带地址，方便认机器）。 */
  /* 设备动作（P1，2026-11-25 23:5x）：探测 / 跑一句 / 改名。
     页面只传 key，地址和通道由服务端从同一份目录里取回来——接口不是任意地址探测器。
     探测和跑一句的结果只在响应/内存里，不落盘；只有改名写 state/devices-alias.json。 */
  /* 远程控制（2026-11-25 23:5x 主人：「看着画面、点着鼠标键盘、还能敲命令行」「优先同局域网」）：
     本机直接做、LAN 设备转发 /lan/v1/screen*；VPS 无桌面就明说。见 console/screen-proxy.mjs。 */
  ...deviceRoutes({
    root: ROOT, readBody, sendJson, buildDirectory, findDevice,
    probeDevice, startRun, getTask, listTasks, renameDevice,
    screenFrame, screenInput, screenExec,
  }),
  /* 审核状态、操作校验与发布批次状态在独立 HTTP 适配器中维护。 */
  ...createReviewRoutes({ root: ROOT, pluginRoot: PLUGIN_ROOT, readJson, logEdit }),
  ...createMemoryBrainRoutes({ root: ROOT, world: wx, galaxyData, buildGraph, logEdit, consoleMemory }),
  ...createHouseRoutes({ root: ROOT, runtime: houseRuntime, logEdit }),
])

const server = createServer(async (req, res) => {
  try {
    let u, path
    try { ({ url: u, path } = parseRequest(req)) } catch { return sendJson(res, 400, { ok: false, error: 'bad request URL' }) }
    /* 总闸放在最前：早期表、旧 if 链、静态文件全在它后面。配了 token 才生效。 */
    if (!authorize({ req, path, token: CONSOLE_TOKEN, query: u.searchParams })) {
      return sendJson(res, 401, { ok: false, error: 'unauthorized', needToken: true })
    }
    const cookie = queryCookieHeader({ token: CONSOLE_TOKEN, query: u.searchParams, secure: false })
    if (cookie) res.setHeader('set-cookie', cookie)
    const hit = EARLY_ROUTES.resolve(req.method, path)
    if (hit) return await hit.handler(req, res)
    /* ✈️ 飞书应用档案卷（2026-11-19 主人：「临时切换这个，在设置台里面可以随时切换」）
       读：有哪几档、现在生效哪个；写：switch / probe / add / rm。
       切换只改 ~/.config/feishu-docx/.env 里那四行——世界之眼和 dsh-feishu-docx 都读这一份，
       所以文档同步和机器人是一起换的，不会只换半边。 */
    if (path === '/api/feishu-app' && req.method === 'GET') {
      const cfg = readJson(join(ROOT, 'config.json'), {}) || {}
      return sendJson(res, 200, { ...feishuApps.appsView(), spaceId: cfg.feishu?.spaceId || '', chatId: cfg.feishu?.bot?.chatId || '' })
    }
    if (path === '/api/feishu-app' && req.method === 'POST') {
      const b = await readBody(req)
      const action = String(b.action || '')
      const cfgPath = join(ROOT, 'config.json')
      const cfg = readJson(cfgPath, {}) || {}
      const spaceId = String(b.spaceId || cfg.feishu?.spaceId || '')
      if (action === 'probe') {
        const store = feishuApps.loadApps()
        const entry = (store.apps || []).find((x) => x.key === String(b.key || '')) || {}
        return sendJson(res, 200, await feishuApps.probeApp({ appId: b.appId || entry.app?.id, appSecret: b.appSecret || entry.app?.secret }, { spaceId }))
      }
      if (action === 'switch') {
        /* 先探活再切：新钥匙打不开门就切过去，窗口会当场哑掉，那是最难救的状态。
           要硬切就传 force:true（比如明知道对方平台在维护）。 */
        const store0 = feishuApps.loadApps()
        const target = (store0.apps || []).find((x) => x.key === String(b.key || '')) || null
        if (!target) return sendJson(res, 400, { ok: false, error: `没有这一档：${b.key}` })
        const pre = await feishuApps.probeApp({ appId: target.app?.id, appSecret: target.app?.secret }, { spaceId: '' })
        if (!pre.ok && !b.force) return sendJson(res, 400, { ok: false, error: `这一档拿不到 token（${pre.error || '未知'}），没切`, probe: pre, needForce: true })
        const r = feishuApps.activateApp(String(b.key || ''))
        if (!r.ok) return sendJson(res, 400, r)
        /* chat_id / open_id 都是**按应用**发的：换了 app，旧窗口的 oc_… 在新 app 下不认。
           所以切完顺路探一次，看新 app 里有没有和主人的 p2p 会话；只有唯一一条才自动改，
           多条就只报给他选——不猜。 */
        const p = await feishuApps.probeApp({}, { spaceId })
        const p2p = (p.chats || []).filter((c) => c.mode === 'p2p')
        let chatUpdated = null
        if (p.ok && p2p.length === 1) {
          cfg.feishu = cfg.feishu || {}
          cfg.feishu.bot = cfg.feishu.bot || {}
          chatUpdated = { from: cfg.feishu.bot.chatId || '', to: p2p[0].chatId }
          cfg.feishu.bot.chatId = p2p[0].chatId
          cfg.feishu.bot.app = String(b.key ? (feishuApps.loadApps().apps.find((x) => x.key === b.key)?.app?.id || '') : '')
          try { writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8') } catch { /* 写不进配置也要把切换结果报出去 */ }
        }
        return sendJson(res, 200, { ok: true, switched: r, probe: p, chats: p.chats || [], chatUpdated, needChat: p.ok && !p2p.length })
      }
      if (action === 'edit') {
        /* 2026-11-19 主人：「云文档和聊天方面用的飞书应用凭证我也能编辑在控制台里面」。
           一档里两个凭证：app=云文档、bot=聊天。留空的字段保持原值，别一改就把另一把钥匙抹掉。 */
        const store0 = feishuApps.loadApps()
        const old = (store0.apps || []).find((x) => x.key === String(b.key || '')) || null
        if (!old) return sendJson(res, 404, { ok: false, error: `没有这一档：${b.key}` })
        const r = feishuApps.upsertApp({
          key: old.key,
          label: b.label || old.label,
          appId: String(b.appId || old.app?.id || '').trim(),
          appSecret: String(b.appSecret || old.app?.secret || '').trim(),
          botAppId: String(b.botAppId || old.bot?.id || '').trim(),
          botAppSecret: String(b.botAppSecret || old.bot?.secret || '').trim(),
          note: b.note !== undefined ? b.note : old.note,
        })
        /* 改的是正在生效的那档 → 把 .env 也刷一遍；不然控制台显示改了、外面还在用旧钥匙 */
        if (r.ok && store0.active === old.key) { try { feishuApps.activateApp(old.key) } catch { /* 写不进 .env 也要把结果报出去 */ } }
        return sendJson(res, r.ok ? 200 : 400, r)
      }
      if (action === 'add') {
        const r = feishuApps.upsertApp({ key: b.key, label: b.label, appId: b.appId, appSecret: b.appSecret, botAppId: b.botAppId, botAppSecret: b.botAppSecret })
        return sendJson(res, r.ok ? 200 : 400, r)
      }
      if (action === 'rm') {
        const r = feishuApps.removeApp(String(b.key || ''))
        return sendJson(res, r.ok ? 200 : 400, r)
      }
      return sendJson(res, 400, { ok: false, error: `不认识的 action：${action}` })
    }
    /* 🎛 飞书云文档同步总闸 + 思考卡开关（2026-11-19 主人：「这些云文档同步开关，思考卡片等等开关加到控制台里面」）
       光改 config 不够：launchd 那个常驻 watch 还在盯文件，所以开关要连带 load/unload。 */
    if (path === '/api/feishu-sync') {
      const cfgPath = join(ROOT, 'config.json')
      const plist = join(homedir(), 'Library/LaunchAgents/org.worldeye.world-eye-feishu-sync.plist')
      const agentState = () => {
        try {
          const out = execFileSync('launchctl', ['list'], { encoding: 'utf8' })
          const line = out.split('\n').find((l) => l.includes('org.worldeye.world-eye-feishu-sync'))
          if (!line) return { loaded: false, pid: 0 }
          return { loaded: true, pid: Number(line.trim().split(/\s+/)[0]) || 0 }
        } catch { return { loaded: false, pid: 0 } }
      }
      if (req.method === 'GET') {
        const c = readJson(cfgPath, {}) || {}
        return sendJson(res, 200, {
          ok: true,
          enabled: c.feishu?.enabled !== false,
          autoSync: c.feishu?.autoSync !== false,
          thinkingCard: c.feishu?.thinkingCard !== false,
          sweepMinutes: c.feishu?.sweepMinutes,
          agent: agentState(),
        })
      }
      const b = await readBody(req)
      const c = readJson(cfgPath, {}) || {}
      c.feishu = c.feishu || {}
      const touched = []
      if (typeof b.enabled === 'boolean') { c.feishu.enabled = b.enabled; touched.push('enabled') }
      if (typeof b.autoSync === 'boolean') { c.feishu.autoSync = b.autoSync; touched.push('autoSync') }
      // 2026-11-22 21:5x 主人：「思考卡开关点击没法开启」——前端发的是 {thinkingCard:true}，
      // 这里以前只认 enabled/autoSync，收下就丢，开关永远回到原值。补上这一条。
      if (typeof b.thinkingCard === 'boolean') { c.feishu.thinkingCard = b.thinkingCard; touched.push('thinkingCard') }
      try { copyFileSync(cfgPath, `${cfgPath}.bak-console-${new Date().toISOString().replace(/[:.]/g, '-')}`) } catch { /* 备份失败不拦 */ }
      writeFileSync(cfgPath, `${JSON.stringify(c, null, 2)}\n`, 'utf8')
      let agentErr = ''
      if (typeof b.enabled === 'boolean') {
        try { execFileSync('launchctl', [b.enabled ? 'load' : 'unload', '-w', plist], { stdio: 'ignore' }) }
        catch (e) { agentErr = String(e?.message || e).slice(0, 200) }
      }
      if (touched.length) logEdit({ kind: 'config', changes: touched.map((k) => ({ k: `feishu.${k}`, to: c.feishu[k] })) })
      return sendJson(res, 200, {
        ok: true,
        enabled: c.feishu.enabled !== false,
        autoSync: c.feishu.autoSync !== false,
        thinkingCard: c.feishu.thinkingCard !== false,
        agent: agentState(),
        agentErr,
      })
    }
    if (path === '/api/wake') return sendJson(res, 200, wakeRuntime(readJson(join(ROOT, 'config.json'), {}) || {}))
    if (path === '/api/dream') return sendJson(res, 200, dreamView())
    /* 2026-11-06 23:5x 主人：「实时在聊天时实时展示记忆信息激活传递信号的效果」——
       记忆激活账本（state/memory-activation.jsonl）的尾巴：这一两分钟里哪些记忆被想起、被读进上下文。
       星系图每 1.6 秒拉一次，拿到就把那颗球点亮、顺着它的联系把信号传出去。 */
    if (path === '/api/pulses') {
      const u = new URL(req.url, 'http://127.0.0.1')
      const since = Date.parse(u.searchParams.get('since') || '') || 0
      const limit = Math.max(1, Math.min(400, Number(u.searchParams.get('limit')) || 160))
      const rows = []
      try {
        const lines = readFileSync(join(ROOT, 'state', 'memory-activation.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-600)
        for (const line of lines) {
          let e
          try { e = JSON.parse(line) } catch { continue }
          const at = Date.parse(e?.at || '') || 0
          if (!e?.id || at <= since) continue
          rows.push({ at: e.at, id: e.id, session: e.session || '', src: e.src || '' })
        }
      } catch { /* 没有账本就等于没有激活 */ }
      return sendJson(res, 200, { ok: true, rows: rows.slice(-limit), now: new Date().toISOString() })
    }

    /* ── 手机（2026-11-05 21:0x 主人：「做一个管理手机页面在控制台……最多一起显示两个」）──
     * 读：/api/phone/list 设备注册表 + 实时状态（电量/WiFi/前台应用）；/api/phone/shot 截图（缩到 520 宽）。
     * 写：POST /api/phone/act —— connect / disconnect / tcpip，都是连接层的动作，不碰手机里的事。 */
    if (path === '/api/phone/list') {
      try {
        return sendJson(res, 200, await phone.snapshot({ withStatus: u.searchParams.get('status') !== '0' }))
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String((e && e.message) || e), phones: [] })
      }
    }
    if (path === '/api/phone/shot') {
      const r = await phone.resolveSerial(String(u.searchParams.get('device') || ''))
      if (!r.serial) { res.writeHead(404, { 'cache-control': 'no-store' }); return res.end('no-device') }
      const buf = await phone.screenshot(r.serial, Math.min(900, Number(u.searchParams.get('w')) || 520))
      if (!buf) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(r.state || 'no-frame')
      }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': buf.length })
      return res.end(buf)
    }
    if (path === '/api/phone/act' && req.method === 'POST') {
      const body = await readBody(req)
      const p = phone.phoneByAlias(String(body.device || ''))
      if (!p) return sendJson(res, 200, { ok: false, error: '注册表里没有这台' })
      const act = String(body.act || '')
      if (act === 'connect') return sendJson(res, 200, await phone.connectWifi(p))
      if (act === 'disconnect') return sendJson(res, 200, await phone.disconnectWifi(p))
      if (act === 'tcpip') return sendJson(res, 200, await phone.enableTcpip(p))
      if (act === 'wake') return sendJson(res, 200, await phone.wakeScreen(p))
      return sendJson(res, 200, { ok: false, error: `不认识的手机动作：${act}` })
    }

    /* 2026-11-01 19:2x 主人：「控制台要加B站和抖音栏目……实时监控账号状态」。
     * 30 秒刷一次；服务端自己还有 30 秒缓存（B站接口别打太狠）。
     * ?force=1 强制重拉（页面上的「刷新」按钮）。 */
    if (path === '/api/accounts') {
      return sendJson(res, 200, await accountsSnapshot({ force: u.searchParams.get('force') === '1' }))
    }
    /* 2026-11-01 19:5x 主人：「信息比较多，b站和抖音分开成两个栏目」——
     * 两个页面各拿一份自己的快照 + 「刷过的视频」；?force=1 立刻重拉，不走 60 秒缓存。 */
    if (path === '/api/account/bili') {
      const force = u.searchParams.get('force') === '1'
      const [bili] = await Promise.all([biliAccount({ force })])
      const watched = biliWatch.recent({ days: Number(u.searchParams.get('days') || 90), limit: Number(u.searchParams.get('limit') || 1000) })
      // 小本本（self/chargers.json）：历史累计记下的充电恩人，和这次接口口径分开显示。
      let chargerLedger = null
      try {
        const led = readJson(join(ROOT, 'self', 'chargers.json'), null)
        const ps = Object.values(led?.people || {})
        if (ps.length) chargerLedger = { people: ps.length, lastAt: ps.map((p) => p.lastSeen).filter(Boolean).sort().pop() || '' }
      } catch { /* 没有小本本就算了 */ }
      return sendJson(res, 200, { ok: true, at: new Date().toISOString(), bili, watched, chargerLedger })
    }
    if (path === '/api/account/douyin') {
      const force = u.searchParams.get('force') === '1'
      const douyin = await douyinAccount({ force })
      const watched = dyWatchedFlat({ days: Number(u.searchParams.get('days') || 90) })
      return sendJson(res, 200, { ok: true, at: new Date().toISOString(), douyin, watched })
    }
    /* ── 账号登录（2026-11-01 20:2x 主人：设置里的登录账号别丢）── */
    if (path === '/api/account/login') {
      if (req.method === 'GET') {
        return sendJson(res, 200, { ok: true, at: new Date().toISOString(), bili: biliCredStatus(), douyin: douyinLoginStatus() })
      }
      try {
        const body = await readBody(req)
        const platform = String(body.platform || '')
        const action = String(body.action || '')
        if (platform === 'bili') {
          if (action === 'start') return sendJson(res, 200, await biliLoginStart())
          if (action === 'poll') return sendJson(res, 200, await biliLoginPoll(String(body.key || '')))
        }
        if (platform === 'douyin') {
          if (action === 'login') {
            const r = await wx().douyinCall('login')
            return sendJson(res, 200, { ...r, qr: r?.png ? `/api/dy-qr?t=${Date.now()}` : '' })
          }
          if (action === 'login_poll') return sendJson(res, 200, await wx().douyinCall('loginPoll'))
          if (action === 'status') return sendJson(res, 200, { ok: true, ...douyinLoginStatus() })
        }
        return sendJson(res, 200, { ok: false, error: `不认识的账号动作：${platform}/${action}` })
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String((e && e.message) || e) })
      }
    }
    /* 手动按一下自愈：弹窗挡住/码过期，点掉再截一张（2026-11-08 13:37 主人报的「被提示挡住扫不了」）。
     * 平时轮询 /api/qq/qr 会自己处理，这个口子只给「我想马上再看一眼」用。 */
    if (path === '/api/qq/qr/heal') {
      if (req.method !== 'POST') return sendJson(res, 200, { ok: false, error: '用 POST' })
      const st = await qqQrState()
      if (st.loggedIn) return sendJson(res, 200, { ...st, hint: '已登录，不用管码。' })
      const h = snowlumaHeal(null)
      const st2 = await qqQrState()
      return sendJson(res, 200, {
        ...st2, healed: h.did.join('，'),
        hint: h.did.length ? `已${h.did.join('、')}，码在上面这张。` : (h.hint || '没发现遮挡也没过期——这张就是现在屏幕上的。'),
      })
    }
    /* QQ 登录二维码：NapCat 掉登录时，控制台设置页直接出最新一张（2026-11-07 11:58 主人要的）
     * POST = 重新出码（重启协议端的 QQ 进程），只在未登录时做；GET = 读当前那张。 */
    if (path === '/api/qq/qr') {
      if (req.method === 'POST') {
        const st = await qqQrState()
        if (st.loggedIn) return sendJson(res, 200, { ...st, hint: '已登录，不用重出码。' })
        return sendJson(res, 200, qqQrRestart())
      }
      return sendJson(res, 200, await qqQrState())
    }
    /* 抖音扫码登录的二维码：只读 world-eye 家目录下的 PNG，不把任意路径做成读文件口子 */
    if (path === '/api/dy-qr') {
      const file = join(ROOT, 'douyin', 'login-qr.png')
      if (!existsSync(file)) { res.writeHead(404); return res.end() }
      const buf = readFileSync(file)
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': buf.length })
      return res.end(buf)
    }
    if (path === '/api/watched') {
      const platform = String(u.searchParams.get('platform') || 'bilibili')
      const days = Number(u.searchParams.get('days') || 90)
      const limit = Number(u.searchParams.get('limit') || 1000)
      if (platform === 'douyin') return sendJson(res, 200, dyWatchedFlat({ days }))
      return sendJson(res, 200, biliWatch.recent({ days, limit }))
    }
    if (path === '/api/watch/covers') {
      const platform = String(u.searchParams.get('platform') || 'bilibili')
      const refs = String(u.searchParams.get('refs') || '').split(',').map((x) => x.trim()).filter(Boolean)
      return sendJson(res, 200, { ok: true, at: new Date().toISOString(), platform, covers: await watchCovers({ platform, refs }) })
    }
    if (path === '/api/dy-posts/refresh' && req.method === 'POST') {
      // 抖音作品快照要开浏览器，几十秒；起个后台脚本，页面稍后自己读到。
      const child = spawn(process.execPath, [join(HERE, '..', 'scripts', 'dy-posts.mjs')], {
        cwd: ROOT, detached: true, stdio: 'ignore', env: { ...process.env, WORLD_EYE_HOME: ROOT },
      })
      child.unref()
      return sendJson(res, 200, { ok: true, started: true, pid: child.pid, note: '在后台刷，约 20~60 秒；好了页面会自己读到' })
    }
    /* 封面图代理：B站/抖音的图床有防盗链，浏览器直连会 403。
     * 只放行图片域名，别把这里做成通用代理。 */
    if (path === '/api/img') {
      const raw = String(u.searchParams.get('u') || '')
      let ok = false
      try { const x = new URL(raw); ok = /(^|\.)(hdslb\.com|bilibili\.com|douyinpic\.com|douyincdn\.com|ibytedtos\.com)$/i.test(x.hostname) } catch { ok = false }
      if (!ok) return sendJson(res, 400, { ok: false, error: '只代理图床域名' })
      const r = await fetch(raw, { headers: { referer: 'https://www.bilibili.com/', 'user-agent': 'Mozilla/5.0' } })
      if (!r.ok) { res.writeHead(404); return res.end() }
      const buf = Buffer.from(await r.arrayBuffer())
      res.writeHead(200, { 'content-type': r.headers.get('content-type') || 'image/jpeg', 'cache-control': 'public, max-age=3600', 'content-length': buf.length })
      return res.end(buf)
    }

    /* 2026-11-01 20:xx 主人：「视频里面的动态神经元交互你看看怎么做」。
     * 工坊页只读这份状态：工人 / 工单 / 突触 / 事件。写口在命令行（scripts/workbench.mjs）。 */
    if (path === '/api/workbench') {
      quickIngest()
      const s = workbench.state(ROOT)
      /* 工人消耗记账（2026-11-03 01:4x 主人：「每个工人要记账消耗，每次运行都要」）：
       * 从宿主 usage 缓存按工人会话拆，每单挂 cost，另给今日按工人合计。 */
      try {
        const costs = workbenchCost.allWorkerCosts({ root: ROOT })
        const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)
        s.tasks = (s.tasks || []).map((t) => ({ ...t, cost: workbenchCost.costForTask(t, costs) }))
        s.costs = { today, workers: workbenchCost.workerTotals(today, costs), totalToday: Object.values(workbenchCost.workerTotals(today, costs)).reduce((a, x) => a + x.cost, 0), alert: workbenchCost.COST_ALERT }
      } catch { /* 记账读不到不挡看板 */ }
      s.tail = Object.fromEntries(s.workers.map((w) => [w.id, workbench.tailLog(w.id, { lines: 25, root: ROOT })]))
      s.alerts = workbench.alerts({ root: ROOT, limit: 12 })
      s.watchdog = { at: wdLastAt, last: lastWatchdog, intervalSec: 60 }
      /* 2026-11-03 02:3x 项目档：一次启用现配人/权限/工作区/公共区，收工清场。
       * 控制台只读这几样，别再让老板（主人）去命令行 project status 看。 */
      try {
        const p = workbenchProject.currentProject(ROOT)
        s.project = p ? {
          id: p.id,
          title: p.title || '',
          note: p.note || '',
          status: p.status,
          dir: p.dir,
          public: p.public,
          group: p.group || '',
          groupName: p.groupName || p.group || '',
          openedAt: p.at,
          members: (p.members || []).map((m) => ({
            worker: m.worker, name: m.name || m.worker, role: m.role,
            effort: m.effort, permission: m.permission, workspace: m.workspace, model: m.model || null,
          })),
        } : null
        const pr = p ? workbenchProject.listPermissionRequests({ project: p, root: ROOT }) : { requests: [] }
        s.perm = (pr.requests || []).map((r) => ({
          id: r.id, worker: r.worker, taskId: r.taskId || '', cmd: r.cmd || '',
          why: r.why || '', at: r.at, dangerous: Boolean(r.danger?.dangerous), hits: r.danger?.hits || [],
        }))
      } catch { s.project = null; s.perm = [] }
      return sendJson(res, 200, s)
    }
    /* 2026-11-03 00:2x 主人：「工人之间互相交流」「控制台直接在群聊/私信里发」。
     * 读：全量聊天（主人视角能看全部）；写：主人发的话以 owner 入账，老板·汐是 boss。 */
    if (path === '/api/workbench/chat') {
      quickIngest()
      if (req.method === 'POST') {
        const b = await readBody(req)
        const text = String(b.text || '').trim()
        const to = String(b.to || 'all')
        const from = b.from === 'boss' ? 'boss' : 'owner'
        if (!text) return sendJson(res, 400, { ok: false, error: '消息是空的' })
        if (text.length > 2000) return sendJson(res, 400, { ok: false, error: '太长了（≤2000 字）' })
        const ids = ['all', 'boss', 'owner', ...workbench.workers(ROOT).map((w) => w.id)]
        if (!ids.includes(to)) return sendJson(res, 400, { ok: false, error: `没有这个收件人：${to}` })
        const r = workbenchChat.sendChat({ from, to, text }, { root: ROOT })
        if (r.ok) logEdit({ kind: 'workbench-chat', from, to, chars: text.length })
        return sendJson(res, r.ok ? 200 : 500, r)
      }
      const limit = Math.min(200, Math.max(1, Number(u.searchParams.get('limit') || 80)))
      const r = workbenchChat.listChat({ limit, root: ROOT })
      return sendJson(res, 200, {
        ok: true,
        ...r,
        workers: (() => { const st = workbench.state(ROOT); return (st.workers || []).map((w) => ({ id: w.id, name: w.name, icon: w.icon, role: w.role, color: w.color, status: w.status || 'idle', active: w.active !== false })) })(),
        members: workbenchChat.membersOf(ROOT),
        announcement: workbenchChat.getAnnouncement(ROOT),
        groups: workbenchChat.listGroups(ROOT),
        crews: workbenchChat.listCrews(ROOT),
        /* 2026-11-03 02:2x 主人：「我给你发消息也可以显示我和你的信号动画」——
         * 门房把每次收到的原话落一行到 state/door-signals.jsonl，这里带最近 20 条给网络图放信号。 */
        doorSignals: (() => {
          try {
            const f = join(ROOT, 'state', 'door-signals.jsonl')
            if (!existsSync(f)) return []
            return readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-20).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
          } catch { return [] }
        })(),
      })
    }
    /* 群公告：root 才能改（控制台里主人就是 root）。 */
    if (path === '/api/workbench/chat/announce' && req.method === 'POST') {
      const b = await readBody(req)
      const r = workbenchChat.setAnnouncement({ text: b.text, by: 'owner', groupId: String(b.groupId || ''), root: ROOT })
      if (r.ok) logEdit({ kind: 'workbench-announce', groupId: String(b.groupId || ''), chars: String(b.text || '').length })
      return sendJson(res, r.ok ? 200 : 400, r)
    }
    /* 开机 / 关机：2026-11-03 00:5x 主人「激活的才显示在网格里面，不激活不显示」。
     * active 是持久状态（workers.json），网络图只画 active 的工人。 */
    if (path === '/api/workbench/worker' && req.method === 'POST') {
      const b = await readBody(req)
      const r = workbench.setWorkerActive({ id: b.id, active: b.active !== false, root: ROOT })
      if (r.ok) logEdit({ kind: 'workbench-worker-active', id: b.id, active: Boolean(b.active) })
      return sendJson(res, r.ok ? 200 : 400, r)
    }
    /* 拉群 / 改群：主人可以按主题拉小群、指定群管理员；群消息只有成员和 root/admin 看得到。 */
    if (path === '/api/workbench/chat/group' && req.method === 'POST') {
      const b = await readBody(req)
      const r = b.id
        ? workbenchChat.updateGroup({ id: b.id, name: b.name, members: b.members, admin: b.admin, by: 'owner', root: ROOT })
        : workbenchChat.createGroup({ name: b.name, members: Array.isArray(b.members) ? b.members : [], admin: b.admin || '', by: 'owner', root: ROOT })
      if (r.ok) logEdit({ kind: b.id ? 'workbench-group-edit' : 'workbench-group', name: b.name, members: (b.members || []).join(',') })
      return sendJson(res, r.ok ? 200 : 400, r)
    }
    if (path === '/api/workbench/chat/group-delete' && req.method === 'POST') {
      const b = await readBody(req)
      const r = workbenchChat.deleteGroup({ id: b.id, by: 'owner', root: ROOT })
      if (r.ok) logEdit({ kind: 'workbench-group-delete', id: b.id })
      return sendJson(res, r.ok ? 200 : 400, r)
    }
    /* 存班组：谁执行 / 谁复核 / 验收，下次一键拉群+开机。 */
    if (path === '/api/workbench/chat/crew' && req.method === 'POST') {
      const b = await readBody(req)
      const r = workbenchChat.addCrew({ name: b.name, members: Array.isArray(b.members) ? b.members : [], reviewer: b.reviewer || '', note: b.note || '', check: b.check || '', by: 'owner', root: ROOT })
      if (r.ok) logEdit({ kind: 'workbench-crew', name: b.name })
      return sendJson(res, r.ok ? 200 : 400, r)
    }
    /* 看工人的会话（思考 / 工具调用 / 输出），2026-11-03 01:3x 主人：
     * 「你要能看到每个工人具体工作的情况，就像我看会话一样」。控制台是老板，全看。 */
    if (path === '/api/workbench/session') {
      const id = String(u.searchParams.get('id') || '').trim()
      if (!id) return sendJson(res, 400, { ok: false, error: '要看哪个工人' })
      if (!workbenchSession.canViewSession('boss', id, { root: ROOT })) return sendJson(res, 403, { ok: false, error: '没有权限' })
      const tail = Math.min(300, Math.max(5, Number(u.searchParams.get('tail') || 80)))
      const r = workbenchSession.readSession(id, { root: ROOT, tail })
      return sendJson(res, r.ok ? 200 : 404, r)
    }
    /* 激活工人（手动开机）：起一个短会话，只让它看群消息/待命，不接新活。 */
    if (path === '/api/workbench/wake' && req.method === 'POST') {
      const b = await readBody(req)
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean)
      const known = workbench.workers(ROOT).map((w) => w.id)
      const bad = ids.filter((x) => !known.includes(x))
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '选至少一个工人' })
      if (bad.length) return sendJson(res, 400, { ok: false, error: `没有这个工人：${bad.join(',')}` })
      const script = join(HERE, '..', 'scripts', 'workbench.mjs')
      const task = '你是被老板手动开机的。开机第一件事：先跑 chat inbox --boot —— 这是你这次开机以来收到的全部消息（含已读；关机重开会清空重算），你在的班组群、@所有人、@你、私聊都在里面；只想看没读过的增量就用 chat inbox --new（省 token），自己选。有就回（chat send --to <对方|群id> --text "…"），有人给你派活先在群里应一声再接；回话默认发你在的班组群（--to <群id>），别随手发大群、也尽量别一对一发私聊——大群所有开机工人都看得到，会打扰别人。没事就收工，收工前再看一遍收件箱。不做别的、不接新活、不改别人的东西。收工用 report <taskId> --outcome ready --brief "开机待命：看了 N 条消息（群 x 条/私 y 条），回了 X 条"。预算 3 分钟 / 8 次工具调用。'
      const results = []
      /* 手动开机 = 激活：网络图里从此有这个工人（2026-11-03 00:5x 主人要求）。 */
      for (const id of ids) workbench.setWorkerActive({ id, active: true, root: ROOT })
      for (const to of ids) {
        const r = await new Promise((resolve) => {
          let text = ''
          const p = spawn(process.execPath, [script, 'run', to, '--title', '开机·看消息', '--task', task], { cwd: join(HERE, '..'), env: { ...process.env, WORLD_EYE_HOME: ROOT } })
          p.stdout.on('data', (d) => { text += d })
          p.stderr.on('data', (d) => { text += d })
          p.on('exit', (code) => resolve({ ok: code === 0, code, raw: text }))
          setTimeout(() => { try { p.kill() } catch { } resolve({ ok: false, error: '20 秒没返回' }) }, 20000)
        })
        let parsed = null
        try { parsed = JSON.parse(String(r.raw || '').trim()) } catch { const m = String(r.raw || '').match(/\{[\s\S]*\}\s*$/); if (m) { try { parsed = JSON.parse(m[0]) } catch { } } }
        results.push({ id: to, ok: r.ok && parsed?.ok !== false, taskId: parsed?.taskId, error: r.error || parsed?.error })
      }
      logEdit({ kind: 'workbench-wake', ids: ids.join(',') })
      return sendJson(res, 200, { ok: results.every((x) => x.ok), results })
    }
    /* 权限分配：root 改别人的 chat 角色（root / admin / worker）。 */
    if (path === '/api/workbench/chat/role' && req.method === 'POST') {
      const b = await readBody(req)
      const r = workbenchChat.setRole({ id: b.id, role: b.role, by: 'owner', root: ROOT })
      if (r.ok) logEdit({ kind: 'workbench-role', id: b.id, role: b.role })
      return sendJson(res, r.ok ? 200 : 400, r)
    }
    if (path === '/api/workbench/chat/profile') {
      const who = String(u.searchParams.get('id') || '')
      const r = workbenchChat.profileOf(who, ROOT)
      return sendJson(res, r.ok ? 200 : 404, r)
    }
    /* 2026-11-02 00:5x 主人：「控制台派单按钮」。写口只做一件事：起 scripts/workbench.mjs run，
     * 参数走数组不走 shell；工人必须在阵容里，标题/正文有长度上限。 */
    if (path === '/api/workbench/dispatch' && req.method === 'POST') {
      const b = await readBody(req)
      const to = String(b.to || '').trim()
      const title = String(b.title || '').trim() || '未命名的一单'
      const task = String(b.task || '').trim()
      const ids = workbench.workers(ROOT).map((w) => w.id)
      if (!ids.includes(to)) return sendJson(res, 400, { ok: false, error: `没有这个工人：${to}` })
      if (!task) return sendJson(res, 400, { ok: false, error: '要写清这单干什么（--task）' })
      if (title.length > 120) return sendJson(res, 400, { ok: false, error: '标题太长（≤120 字）' })
      if (task.length > 4000) return sendJson(res, 400, { ok: false, error: '任务太长（≤4000 字）' })
      const script = join(HERE, '..', 'scripts', 'workbench.mjs')
      const r = await new Promise((resolve) => {
        let text = ''
        let done = false
        const finish = (v) => { if (!done) { done = true; resolve(v) } }
        let p
        try {
          p = spawn(process.execPath, [script, 'run', to, '--title', title, '--task', task], {
            cwd: join(HERE, '..'), env: { ...process.env, WORLD_EYE_HOME: ROOT },
          })
        } catch (e) { return finish({ ok: false, error: String(e?.message || e) }) }
        p.stdout.on('data', (d) => { text += d })
        p.stderr.on('data', (d) => { text += d })
        p.on('error', (e) => finish({ ok: false, error: String(e?.message || e), raw: text }))
        p.on('exit', (code) => finish({ ok: code === 0, code, raw: text }))
        setTimeout(() => { try { p.kill() } catch { /* 已经退出 */ } finish({ ok: false, error: '20 秒没返回（正常应该 1–2 秒就退出）', raw: text }) }, 20000)
      })
      if (!r.ok) return sendJson(res, 500, { ok: false, error: r.error || `派单脚本退出 ${r.code}`, raw: String(r.raw || '').slice(-800) })
      let parsed = null
      try { parsed = JSON.parse(String(r.raw || '').trim()) } catch {
        const m = String(r.raw || '').match(/\{[\s\S]*\}\s*$/)
        if (m) { try { parsed = JSON.parse(m[0]) } catch { /* 解析不了就给原文 */ } }
      }
      logEdit({ kind: 'workbench-dispatch', to, title, taskId: parsed?.taskId || '' })
      return sendJson(res, 200, { ok: true, ...(parsed || {}), raw: parsed ? undefined : String(r.raw || '').slice(-800) })
    }
    if (path === '/api/workbench/watchdog') {
      if (req.method === 'POST') {
        let b = {}
        try { b = await readBody(req) } catch { b = {} }
        const doRescue = b.rescue === true
        const r = workbench.watchdogRun({ root: ROOT, noRescue: !doRescue, rescue: rescueWithModel })
        if (r.stuck) lastWatchdog = { ...r, at: new Date().toISOString() }
        return sendJson(res, 200, r)
      }
      return sendJson(res, 200, {
        ok: true,
        stuck: workbench.watchdogScan({ root: ROOT }),
        alerts: workbench.alerts({ root: ROOT, limit: 20 }),
        last: lastWatchdog,
      })
    }
    if (path === '/api/growth') {
      return sendJson(res, 200, growthView(ROOT))
    }
    if (path === '/api/identity') {
      const rec = loadIdentity(ROOT, PLUGIN_ROOT)
      const ch = charterOf(PLUGIN_ROOT, ROOT)
      const chain = verifyChain(ROOT, PLUGIN_ROOT)
      return sendJson(res, 200, {
        name: '汐', account: '吃白饭的鲸汐', born: '2026-10-24',
        seq: Math.max(Number(rec?.seq) || 0, chain.rows),
        charter: ch.hash, drift: rec ? rec.charter !== ch.hash : true,
        lastBoot: rec?.lastBoot || null,
        chain: { ok: chain.ok, rows: chain.rows, problems: chain.problems, latest: chain.last },
        line: identityLine(ROOT, PLUGIN_ROOT),
        ok: chain.ok && (!rec || rec.charter === ch.hash),
      })
    }
    if (path === '/api/mood') {
      const days = Math.max(0, Math.min(3650, Number(u.searchParams.get('days') ?? 7) || 0))
      const limit = Math.max(1, Math.min(2000, Number(u.searchParams.get('limit') || 500) || 500))
      return sendJson(res, 200, moodView({ days, limit }))
    }
    if (path === '/api/docs') {
      /* 2026-11-22 23:0x 主人：「文档应该是看本地的文档，为啥要飞书啊」。
         本地文件是源，飞书只是同步出去的一份：列表由本地建；飞书配了才补本地没有的那几篇，
         一个都没配上就纯本地，不发请求。 */
      const refresh = u.searchParams.get('refresh') === '1'
      const local = localDocsList()
      let cloud = null
      const spaceId = (readJson(join(ROOT, 'config.json'), {}).feishu || {}).spaceId
      if (spaceId) {
        try { cloud = await feishuDocs({ refresh }) } catch (e) { cloud = { ok: false, error: String(e?.message || e) } }
      }
      const seen = new Set(local.map((d) => normDoc(d.title)))
      const docs = [...local]
      const fail = []
      if (cloud && Array.isArray(cloud.docs)) {
        for (const d of cloud.docs) {
          if (d.group === '自我文档') continue
          const n = normDoc(d.title)
          if (seen.has(n)) continue
          seen.add(n)
          docs.push({ ...d, source: 'cloud' })
        }
        if (Array.isArray(cloud.fail)) fail.push(...cloud.fail)
      } else if (cloud?.error) fail.push(`飞书没拉：${cloud.error}`)
      const groupsOut = []
      for (const d of docs) if (!groupsOut.some((g) => g.name === d.group)) groupsOut.push({ name: d.group, count: docs.filter((x) => x.group === d.group).length })
      docsCache = { ok: true, at: Date.now(), docs, groups: groupsOut, fail, localCount: local.length, cloud: Boolean(spaceId) }
      return sendJson(res, 200, docsCache)
    }
    if (path === '/api/doc') {
      const token = u.searchParams.get('token') || ''
      if (token.startsWith('local:')) {
        const p = localDocPath(token)
        if (!p) return sendJson(res, 200, { ok: false, error: '这篇本地文件不在了' })
        const text = readText(p)
        let at = null, bytes = 0
        try { const st = statSync(p); at = st.mtime.toISOString(); bytes = st.size } catch { /* 读得到正文就够 */ }
        return sendJson(res, 200, { ok: Boolean(text), title: docH1(p) || p.split('/').pop(), text, chars: text.length, source: 'local', path: p, at, bytes })
      }
      try { return sendJson(res, 200, await feishuDocView(token, { cloud: u.searchParams.get('cloud') === '1' })) }
      catch (e) { return sendJson(res, 200, { ok: false, error: `读文档失败：${String(e?.message || e)}` }) }
    }
    if (path === '/api/doc/save' && req.method === 'POST') {
      try {
        const b = await readBody(req)
        return sendJson(res, 200, saveDoc(String(b.token || ''), String(b.text ?? '')))
      } catch (e) { return sendJson(res, 200, { ok: false, error: `保存文档失败：${String(e?.message || e)}` }) }
    }
    if (path === '/api/kb/tree') {
      try { return sendJson(res, 200, { ok: true, ...(await kbTree({ refresh: u.searchParams.get('refresh') === '1' })) }) }
      catch (e) { return sendJson(res, 200, { ok: false, error: `记忆库服务没连上（8890）：${String(e?.message || e)}`, pages: [], folders: [] }) }
    }
    if (path === '/api/kb/page') {
      try {
        const id = u.searchParams.get('id') || ''
        /* 本地按天合并页：id = local-day:YYYY-MM-DD，不走 Hindsight。 */
        if (id.startsWith('world-day:')) {
          const day = id.slice('world-day:'.length)
          const fp = join(ROOT, 'journal', 'world', `${day}.md`)
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !existsSync(fp)) return sendJson(res, 200, { ok: false, error: '这一天没有小屋日志' })
          const st = statSync(fp)
          return sendJson(res, 200, {
            ok: true, id, name: `汐 · 小屋 ${day}`, day, timestamp: st.mtime.toISOString(),
            markdown: readText(fp), local: true, worldDay: true,
          })
        }
        if (id.startsWith('local-day:')) {
          const day = id.slice('local-day:'.length)
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return sendJson(res, 200, { ok: false, error: '日期不对' })
          if (!legacyMemoryReadable(ROOT)) return sendJson(res, 200, { ok: false, error: '旧每日记忆页已停用。请到「记忆大脑」或「检索」看共享记忆。' })
          const local = dayMemoryMarkdown(day, { localPage: true })
          if (!local.text) return sendJson(res, 200, { ok: false, error: '这一天没有记录' })
          return sendJson(res, 200, {
            ok: true, id, name: `汐 · 记忆 ${day}`, day, timestamp: local.at || `${day}T00:00:00.000Z`,
            markdown: local.text, fallback: true, localCount: local.count, local: true,
          })
        }
        const j = await kbGet(`/knowledge-base/pages/${encodeURIComponent(id)}`, 20000)
        let markdown = j.markdown || j.body || ''
        /* 2026-11-01 19:3x：Hindsight 里「汐 · 记忆 YYYY-MM-DD」这 252 篇是占位页，
         * 正文还是「No content yet.」—— 直接给主人看等于一屋子空文件夹。
         * 按 tags 里的 day: 回本地 records.jsonl 取当天的原件，拼成一篇能读的。 */
        const bare = String(markdown).replace(/^---[\s\S]*?---/, '').trim()
        let fallback = false, localCount = 0
        if (!bare || /^No content yet\.?$/i.test(bare)) {
          const day = (j.tags || []).map((t) => /^day:(.+)$/.exec(String(t))).find(Boolean)?.[1]
            || (/20\d\d-\d\d-\d\d/.exec(String(j.name || '')) || [])[0]
          if (day) {
            const local = dayMemoryMarkdown(day)
            if (local.text) { markdown = local.text; fallback = true; localCount = local.count }
          }
        }
        return sendJson(res, 200, { ok: true, ...j, markdown, fallback, localCount })
      } catch (e) { return sendJson(res, 200, { ok: false, error: `读记忆页失败：${String(e?.message || e)}` }) }
    }
    if (path === '/api/kb/search') {
      const q = u.searchParams.get('q') || ''
      try {
        const j = await kbGet(`/knowledge-base/search?q=${encodeURIComponent(q)}&limit=40`, 20000)
        const local = searchLocalDays(q)
        const seen = new Set((j.results || []).map((x) => x.id))
        return sendJson(res, 200, { ok: true, ...j, results: [...(j.results || []), ...local.filter((x) => !seen.has(x.id))], localHits: local.length })
      } catch (e) {
        /* Hindsight 连不上也照样能搜本地按天页 */
        const local = searchLocalDays(q)
        return sendJson(res, 200, { ok: true, results: local, localHits: local.length, error: `Hindsight 没连上，只搜了本地：${String(e?.message || e)}` })
      }
    }
    /* 2026-11-02 19:3x 主人：「人格系统的汇报呢」——
     * 人格页顶上那块汇报：链 / 指纹 / 提示词体积 / 自我文件 / 心情 / 长势 / 自查线，全部现读，不手填。 */
    if (path === '/api/persona') {
      try {
        const rec = loadIdentity(ROOT, PLUGIN_ROOT)
        const ch = charterOf(PLUGIN_ROOT, ROOT)
        const chain = verifyChain(ROOT, PLUGIN_ROOT)
        const bud = charterBudget(ROOT, PLUGIN_ROOT)
        const mood = readJson(join(ROOT, 'state', 'mood.json'), {}) || {}
        const growth = (() => { try { return growthView(ROOT) } catch { return null } })()
        const chars = (p) => { try { return [...readText(p)].length } catch { return 0 } }
        const P = (f) => chars(join(PLUGIN_ROOT, 'prompts', f))
        const S = (f) => chars(join(ROOT, 'self', f))
        const prompts = {
          core: P('core.md'), door: P('door-system.md'), wake: P('wake-system.md'),
          style: P('style-rules.md'), persona: P('persona-core.md'),
        }
        prompts.doorTotal = prompts.core + prompts.door + prompts.style + prompts.persona
        prompts.wakeTotal = prompts.core + prompts.wake + prompts.persona
        const self = {
          identity: S('identity.md'), anchor: S('anchor.md'), voice: S('voice.md'),
          style: S('style.md'), goals: S('goals.md'), privacy: S('privacy.md'), pending: S('pending.md'),
        }
        return sendJson(res, 200, {
          ok: true,
          identity: {
            name: '汐', account: '吃白饭的鲸汐', seq: Math.max(Number(rec?.seq) || 0, chain.rows),
            charter: ch.hash, chainOk: chain.ok, chainRows: chain.rows,
            drift: rec ? rec.charter !== ch.hash : true, line: identityLine(ROOT, PLUGIN_ROOT),
            records: (rec?.records?.count ?? null), lastBoot: rec?.lastBoot || null,
          },
          budget: { core: bud.core, week: bud.week, guide: bud.guide, review: CHARTER_REVIEW, warn: bud.warn, over: bud.over },
          prompts, self,
          mood: { value: mood.value ?? null, mood: mood.mood || '', at: mood.at || null, channels: channelsView(mood.channels), arousal: arousalOf(mood.channels) },
          growth,
        })
      } catch (e) { return sendJson(res, 200, { ok: false, error: String(e?.message || e) }) }
    }
    if (path === '/api/persona/full') return sendJson(res, 200, personaFull())
    if (path === '/api/self') {
      if (req.method === 'GET') return sendJson(res, 200, { files: selfList(), file: readSelf(u.searchParams.get('file') || 'identity') })
      if (req.method === 'POST') {
        let body = ''
        for await (const chunk of req) body += chunk
        if (body.length > 400000) return sendJson(res, 413, { ok: false, error: '文件太大（>400KB）' })
        const b = JSON.parse(body || '{}')
        return sendJson(res, 200, saveSelf(String(b.file || ''), String(b.text ?? '')))
      }
    }
    if (path === '/api/edits') return sendJson(res, 200, { edits: readEdits(Number(u.searchParams.get('limit') || 30)) })
    if (path === '/api/briefs') return sendJson(res, 200, { days: briefDays() })
    if (path === '/api/brief') return sendJson(res, 200, readBrief(u.searchParams.get('day') || ''))
    if (path === '/api/hindsight') {
      if (req.method === 'GET') return sendJson(res, 200, hindsightStatus())
      if (req.method === 'POST') {
        const r = await runHindsightSync()
        return sendJson(res, 200, { ok: r.code === 0, code: r.code, out: String(r.out || '').slice(-2500), status: hindsightStatus() })
      }
    }
    if (path === '/api/search' || path.startsWith('/api/memory/')) {
      return await memoryLookup(req, res, { consoleMemory, searchLegacy: searchMemory,
        readLegacy: id => loadRecords().find(row => row.id === id) })
    }
    if (path === '/api/files') return sendJson(res, 200, { files: listFiles() })
    if (path === '/api/journal') {
      const kind = u.searchParams.get('kind') === 'private' ? 'private' : 'public'
      return sendJson(res, 200, readJournal(u.searchParams.get('day') || '', kind))
    }
    if (path === '/api/journal/days') {
      const kind = u.searchParams.get('kind') === 'private' ? 'private' : 'public'
      return sendJson(res, 200, { kind, days: journalDays(kind) })
    }
    /* 读书（2026-11-02 20:3x）：书架 / 一本 / 一篇笔记 / 书里的图。
     * 搜索（20:5x 主人加的）必须放在 /api/reading/<slug> 之前，否则 "search" 会被当成书名。 */
    if (path === '/api/reading') return sendJson(res, 200, { books: readingBooks() })
    if (path === '/api/reading/search') {
      return sendJson(res, 200, readingSearch(u.searchParams.get('q') || '', u.searchParams.get('book') || ''))
    }
    if (path.startsWith('/api/reading/')) {
      const seg = path.slice('/api/reading/'.length).split('/').filter(Boolean).map((x) => decodeURIComponent(x))
      const slug = seg[0] || ''
      if (seg[1] === 'media' && seg[2]) return sendReadingMedia(res, slug, seg.slice(2).join('/'))
      if (req.method === 'GET' && seg.length === 1) {
        const r = readingBook(slug)
        return r ? sendJson(res, 200, r) : sendJson(res, 404, { error: '没有这本书' })
      }
      if (req.method === 'POST' && seg[1] === 'note') {
        try { return sendJson(res, 200, saveReadingNote(slug, await readBody(req))) }
        catch (e) { return sendJson(res, 400, { ok: false, error: String(e.message || e) }) }
      }
    }
    /* 体检页（2026-11-01 19:1x 主人：「加一个检查页面，检查所有情况」）
     * /api/health 已搬进 EARLY_ROUTES（R3，2026-11-23）。 */

    /* 天数 V4.1 的两条新通道（2026-11-25 18:5x）：直连 + Sub2API，各自探活和最短对话。 */
    if (path === '/api/channels') {
      const cfg = channels.configStatus()
      const out = { ok: true, config: cfg, channels: [] }
      for (const c of channels.CHANNELS) out.channels.push({ id: c.id, label: c.label, baseURL: c.baseURL, ...(await channels.probe(c, { timeoutMs: 8000 })) })
      return sendJson(res, 200, out)
    }
    if (path === '/api/channels/test') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
      let body = {}
      try { body = await readBody(req) } catch { body = {} }
      const c = channels.byId(String(body.id || 'direct'))
      if (!c) return sendJson(res, 400, { ok: false, error: `没有这条通道：${body.id}` })
      const asked = Number(body.timeoutMs) || 0
      const cap = asked > 0 ? Math.max(5000, Math.min(180_000, asked)) : 120_000
      return sendJson(res, 200, await channels.testChat(c, { timeoutMs: cap }))
    }

    /* 天数 V4.1 通道（2026-11-23 03:05）：状态 / 最短对话 / 手动起停转发。
     * 只碰我们这条 ssh（签名 + PID 校验在 lib/dsv41.mjs），不会去杀别的进程。 */
    if (path === '/api/dsv41') {
      return sendJson(res, 200, await dsv41.status(ROOT, { models: true, deep: u.searchParams.get('deep') === '1' }))
    }
    if (path === '/api/dsv41/test') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
      let body = {}
      try { body = await readBody(req) } catch { body = {} }
      const asked = Number(body.timeoutMs) || 0
      const cap = asked > 0 ? Math.max(5000, Math.min(180_000, asked)) : 0
      return sendJson(res, 200, await dsv41.testChat(ROOT, { timeoutMs: cap }))
    }
    if (path === '/api/dsv41/forward') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
      let body = {}
      try { body = await readBody(req) } catch { body = {} }
      const action = String(body.action || 'start')
      const out = { ok: true, action }
      if (action === 'start' || action === 'ensure') {
        out.ensure = dsv41.ensureForward(ROOT, { reason: 'console' })
        out.wait = await dsv41.waitForward(ROOT, { ms: 8000 })
      } else if (action === 'stop') {
        out.stop = await dsv41.stopForward(ROOT, { force: true, why: 'console' })
      } else if (action === 'restart') {
        out.stop = await dsv41.stopForward(ROOT, { force: true, why: 'console-restart' })
        await new Promise((r) => setTimeout(r, 800))
        out.ensure = dsv41.ensureForward(ROOT, { reason: 'console-restart' })
        out.wait = await dsv41.waitForward(ROOT, { ms: 8000 })
      } else if (action === 'supervisor') {
        out.supervisor = dsv41.ensureSupervisor(ROOT, { reason: 'console' })
      } else {
        return sendJson(res, 400, { ok: false, error: `不认识的动作：${action}` })
      }
      out.status = await dsv41.status(ROOT, { models: true })
      out.ok = out.status.forward?.phase === 'managed' || out.status.forward?.phase === 'adopted'
      return sendJson(res, 200, out)
    }

    /* Windows 那台机器（2026-11-01 19:1x 主人：「多设备那里没有 windows 的配置设置」）。
     * 配置真相是 ~/.dsh/world-eye/win/win.json，读写都走 lib/winbox.mjs；
     * 这里只开白名单字段，keyPath 不进前端展示（只给「有没有这把钥匙」）。 */
    if (path === '/api/win') {
      if (req.method === 'GET') {
        const w = winbox.loadCfg()
        return sendJson(res, 200, {
          ...w,
          keyPath: String(w.keyPath || '').replace(homedir(), '~'),
          keyExists: Boolean(w.keyPath) && existsSync(w.keyPath),
          lastProbe: winbox.lastProbe(),
        })
      }
      if (req.method === 'POST') {
        let body = ''
        for await (const chunk of req) body += chunk
        let patch = null
        try { patch = JSON.parse(body || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'body 不是 JSON' }) }
        const ALLOW = ['enabled', 'label', 'host', 'port', 'user', 'keyPath', 'remoteRoot', 'comfyPort', 'comfyCmd', 'blenderExe', 'sshdReady']
        const clean = {}
        for (const k of ALLOW) if (Object.prototype.hasOwnProperty.call(patch, k)) clean[k] = patch[k]
        if (typeof clean.keyPath === 'string') clean.keyPath = clean.keyPath.replace(/^~(?=$|\/)/, homedir())
        if ('port' in clean) clean.port = Math.max(1, Math.min(65535, Number(clean.port) || 22))
        if ('comfyPort' in clean) clean.comfyPort = Math.max(1, Math.min(65535, Number(clean.comfyPort) || 8188))
        const next = winbox.saveCfg(clean)
        logEdit({ kind: 'win', changes: Object.keys(clean).map((k) => ({ k, to: String(clean[k]) })) })
        return sendJson(res, 200, { ok: true, win: { ...next, keyPath: String(next.keyPath || '').replace(homedir(), '~') } })
      }
    }
    if (path === '/api/win/status') {
      const force = u.searchParams.get('force') === '1'
      const cached = winbox.lastProbe()
      const cachedAt = cached?.at ? Date.parse(cached.at) : 0
      if (!force && cachedAt && Date.now() - cachedAt < 60e3) {
        return sendJson(res, 200, { ok: true, cached: true, at: cached.at, probe: cached.data })
      }
      const probe = await winbox.probe({ timeout: 45000 })
      return sendJson(res, 200, { ok: Boolean(probe?.ok), cached: false, at: new Date().toISOString(), probe })
    }
    /* 2026-11-12 13:2x 主人：「你专门在插件开一个游戏制作工具栏目，把这些有用的工具全部吸收成你自己的」。
     * 工具本体在 ~/.dsh/world-eye/game-tools/（不进本页面的静态目录），这里只给两条只读接口：
     *   /api/gametools        索引 + 每个工具的进度
     *   /api/gametools/img?f= 渲好的预览图（只认 previews/ 下的 png，别的路径一律拒）
     */
    if (path === '/api/gametools') {
      const dir = join(ROOT, 'game-tools')
      const idx = readJson(join(dir, 'index.json'), null)
      const prevDir = join(dir, 'previews')
      let files = []
      try { files = readdirSync(prevDir).filter((f) => f.endsWith('.png')) } catch { /* 没有预览就空 */ }
      return sendJson(res, 200, idx ? { ok: true, ...idx, has: files } : { ok: false, error: 'game-tools/index.json 不在' })
    }
    if (path === '/api/gametools/img') {
      const f = String(new URL(req.url, 'http://x').searchParams.get('f') || '')
      if (!/^[\w.-]+\.png$/.test(f)) return sendJson(res, 400, { ok: false, error: 'bad name' })
      const fp = join(ROOT, 'game-tools', 'previews', f)
      if (!existsSync(fp)) return sendJson(res, 404, { ok: false, error: 'not found' })
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-cache' })
      return res.end(readFileSync(fp))
    }
    if (path === '/api/config') {
      if (req.method === 'GET') return sendJson(res, 200, readJson(join(ROOT, 'config.json'), {}))
      if (req.method === 'POST') {
        let body = ''
        for await (const chunk of req) body += chunk
        return sendJson(res, 200, patchConfig(JSON.parse(body || '{}')))
      }
    }
    /* 静态（R3 第二刀 2026-11-24）：'/' → index.html、越权路径 404、__BUILD__ 指纹
       全搬去 console/http/static.mjs，这里只留一行调用。行为逐条不变。 */
    if (path === '/memory-neuron.html' && !legacyMemoryReadable(ROOT)) {
      res.writeHead(302, { location: '/galaxy?mode=facts', 'cache-control': 'no-store' })
      return res.end()
    }
    return serveStatic(res, path)
  } catch (e) {
    return sendJson(res, 500, { error: String(e?.message || e) })
  }
})

function announce(port) {
  console.log(`世界之眼控制台：http://${HOST}:${port}`)
  console.log(`数据目录：${ROOT}`)
}

server.on('error', (e) => {
  console.log(`控制台监听失败（端口 ${PORT}）：${e?.code || ''} ${e?.message || e}`)
  if (managedPairing) {
    process.exitCode = 1
    void managedPairing.close().catch(() => {})
  }
})

let lastWatchdog = null
/* 2026-11-03 01:2x 主人：「那值守是干啥的」——名册里那个值守没有独立进程，
 * 真正每 60 秒扫一遍的是这里。把「上次扫的时间 / 抓到几单」记下来，
 * 控制台那一行直接显示这只狗的真实状态，不再给一个假开关。 */
let wdLastAt = ''
/* 2026-11-03 01:5x 主人：「测试整个系统的协作效率并且优化」。
 * 实测瓶颈：工人把消息/报告落自己院子的 outbox，要等看门狗 60 秒一轮才收进公共流水，
 * 会话里就“说了话半天不出现”。这里加一个 2 秒节流的即时收账：谁在看页面，就顺手把院子收了。 */
let lastQuickIngestAt = 0
const quickIngest = () => {
  if (!ownsBackgroundWork) return
  const now = Date.now()
  if (now - lastQuickIngestAt < 2000) return
  lastQuickIngestAt = now
  try { workbench.ingestReports({ root: ROOT }) } catch { /* 收不到不影响读 */ }
  try { workbenchChat.ingestChat({ root: ROOT }) } catch { /* 收不到不影响读 */ }
}
server.listen(PORT, HOST, () => {
  managedPairing?.taskAgent.startSaved()
  announce(PORT)
  if (CONSOLE_TOKEN) console.log(`鉴权：已开（token 来自 ${process.env.WORLD_EYE_CONSOLE_TOKEN ? '环境变量' : 'state/console-token.txt'}；首次打开用 ?t=<token> 换 cookie）`)
})
if (managedPairing) {
  let closing = false
  const stop = async () => {
    if (closing) return
    closing = true
    server.close()
    server.closeIdleConnections()
    try { await managedPairing.close() } finally { process.exit(0) }
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

/* 2026-11-03 01:3x 主人：「值守不止是死代码，是一个真的监管者」。
 * 判定卡住之后，先读那个工人的会话尾巴（思考 / 工具调用 / 结果），把「死前在干什么」
 * 钉进 alerts；同一工人一小时内同一种死法 ≥2 次就判系统性，不再自动重派，直接私聊老板。 */
const wdForensic = (acted) => {
  const alertsFile = join(ROOT, 'workbench', 'alerts.jsonl')
  for (const s of acted || []) {
    if (!s?.to || !s?.id) continue
    /* 活着但卡住：先喊话问一句，再决定动不动手（2026-11-03 01:4x 主人：「真的监管者」）。 */
    if (s.probed) {
      try {
        workbenchChat.sendChat({ from: 'watchdog', to: s.to, text: `值守：看到你在「${s.title || s.id}」上 ${Math.round((s.ageMs || 0) / 60000)} 分钟没出新东西（${s.why}）。回一句现在到哪一步；15 分钟内没动静，下一轮就按卡死处理。` }, { root: ROOT })
      } catch { /* 喊不到也继续 */ }
      console.log(`[watchdog] 喊话 ${s.to}/${s.id}（${s.why}）`)
      continue
    }
    let sess = null
    try { sess = workbenchSession.readSession(s.to, { root: ROOT, tail: 12 }) } catch { /* 读不到照样告警 */ }
    const acts = (sess?.ok ? sess.timeline : []).slice(-6).map((e) => ({ kind: e.kind, name: e.name || '', text: String(e.text || '').replace(/\s+/g, ' ').slice(0, 160) }))
    const lastCall = [...acts].reverse().find((e) => e.kind === 'call' && e.name)
    let recent = []
    try {
      recent = readFileSync(alertsFile, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { /* 还没有告警文件 */ }
    const hourAgo = Date.now() - 3600e3
    const same = recent.filter((a) => a.to === s.to && a.why === 'process-gone' && Date.parse(a.at) > hourAgo)
    const systemic = same.length >= 2
    try {
      appendFileSync(alertsFile, JSON.stringify({
        at: new Date().toISOString(), id: s.id, to: s.to, why: s.why,
        forensic: { lastCall: lastCall?.name || '', lastActs: acts, sessionId: sess?.sessionId || '' },
        repeatInHour: same.length, systemic,
      }) + '\n')
    } catch { /* 写不进就靠聊天 */ }
    const text = systemic
      ? `⚠ 值守：${s.to} 一小时内第 ${same.length + 1} 次同一死法（${s.why}），最后一动是 ${lastCall?.name || '?'}。先不重派，等你定。`
      : `值守：${s.to} 的「${s.title || s.id}」被判 ${s.why}，最后一动：${lastCall?.name || '无工具调用'}；会话尾巴 ${acts.slice(-2).map((a) => a.kind + (a.name ? '(' + a.name + ')' : '')).join(' → ') || '无'}。`
    try { workbenchChat.sendChat({ from: 'watchdog', to: 'boss', text }, { root: ROOT }) } catch { /* 发不出去不炸 */ }
    console.log(`[watchdog] 取证 ${s.to}/${s.id}：lastCall=${lastCall?.name || '-'} systemic=${systemic}`)
  }
}

/* 💰 消耗提醒（2026-11-03 01:5x 主人：「工人如果要用超了，可以向你申请。不要定死上限导致任务失败」）。
 * 口径跟着主人这句改：越过 COST_ALERT 只是**给老板报一声**，不 kill、不判 failed、不打断工人；
 * 工人自己快到线时用 report --outcome waiting --question 来申请追加，老板点头再由下一条指令给额度。
 * 同一单 1 小时内只提醒一次，别刷屏。 */
const wdCostCheck = () => {
  const alertsFile = join(ROOT, 'workbench', 'alerts.jsonl')
  let recent = []
  try {
    recent = readFileSync(alertsFile, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { /* 还没有告警文件 */ }
  const hourAgo = Date.now() - 3600e3
  const costs = workbenchCost.allWorkerCosts({ root: ROOT })
  const tasks = workbench.state(ROOT).tasks || []
  for (const t of tasks) {
    if (t.status !== 'running') continue
    const c = workbenchCost.costForTask(t, costs)
    const over = workbenchCost.overBudget(c, t.budget)
    if (!over) continue
    if (recent.some((a) => a.id === t.id && a.why === 'cost' && Date.parse(a.at) > hourAgo)) continue
    try {
      appendFileSync(alertsFile, JSON.stringify({ at: new Date().toISOString(), id: t.id, to: t.to, why: 'cost', detail: over, cost: { cost: c.cost, calls: c.calls, cacheRead: c.cacheRead } }) + '\n')
    } catch { /* 写不进就靠聊天 */ }
    try {
      workbenchChat.sendChat({ from: 'watchdog', to: 'boss', text: `💰 消耗提醒（不掐单）：${t.to} 的「${t.title || t.id}」已越过这一单的额度线 —— ${over}（实际 ¥${Number(c.cost).toFixed(2)} / ${c.calls} 次 / 缓存 ${(c.cacheRead / 1e6).toFixed(1)}M；本单额度 ¥${Number(t.budget?.cny ?? 0)} / ${t.budget?.calls ?? '?'} 次 / ${t.budget?.minutes ?? '?'} 分钟）。工人该用 waiting 来申请追加，你决定给不给；别让它自己停成失败。` }, { root: ROOT })
    } catch { /* 发不出去不炸 */ }
    console.log(`[watchdog] 消耗提醒 ${t.to}/${t.id}：${over}`)
  }
}

/* 看门狗常驻（2026-11-02 00:5x）：每 60 秒纯本地看一遍，卡住才动；
 * 模型救援默认关（config.workbench.watchdogRescue=true 才起短会话），免得半夜自己烧钱。 */
const wdTick = () => {
  try {
    const cfgNow = readJson(join(ROOT, 'config.json'), {})
    const rescueOn = cfgNow?.workbench?.watchdogRescue === true
    try { workbenchChat.ingestChat({ root: ROOT }) } catch { /* 聊天收不到不该拖垮看门狗 */ }
    const r = workbench.watchdogRun({ root: ROOT, noRescue: !rescueOn, rescue: rescueWithModel })
    // 方案表推进：工人用 report→ingest 交报告，不经过 done；这里补一步，否则多步流程会停。
    for (const rep of r.ingested || []) {
      try {
        spawn(process.execPath, [join(HERE, '..', 'scripts', 'workbench.mjs'), 'plan-advance', '--task', rep.id, '--status', rep.status === 'failed' ? 'failed' : 'done'], { cwd: join(HERE, '..'), env: { ...process.env, WORLD_EYE_HOME: ROOT }, stdio: 'ignore', detached: true }).unref()
      } catch { /* 推不动就等下一轮人工 */ }
    }
    if (Array.isArray(r.acted) && r.acted.length) wdForensic(r.acted)
    try { wdCostCheck() } catch (e) { console.log(`[watchdog] 消耗检查失败：${e?.message || e}`) }
    if (r.stuck) {
      lastWatchdog = { ...r, at: new Date().toISOString() }
      console.log(`[watchdog] 抓到 ${r.stuck} 单，处理 ${r.acted.length}${r.rescued.length ? `，救援 ${r.rescued.length}` : ''}`)
    }
    wdLastAt = new Date().toISOString()
    lastWatchdog = { at: wdLastAt, stuck: Array.isArray(r.stuck) ? r.stuck.length : Number(r.stuck) || 0 }
  } catch (e) { console.log(`[watchdog] 这一轮失败：${e?.message || e}`) }
}
/* ⭐ 2026-11-06 01:3x：待审稿的卡片补发。
 * core.mjs 排稿时立刻发一张「评论台」橙卡，但 60 秒内连着排的会被合并窗挡下；
 * 这里每 60 秒兜一次——只要还有「没通知过的待审 id」，就把橙卡补出去，别让主人自己开控制台才发现。 */
const reviewNotifyTick = () => {
  try {
    const q = review.loadQueue(ROOT)
    const pending = (q.items || []).filter((x) => x.status === 'pending')
    if (!pending.length) return
    const notified = Array.isArray(q.lastNotifiedPendingIds) ? q.lastNotifiedPendingIds.map(String) : []
    if (!pending.some((x) => !notified.includes(String(x.id)))) return
    const last = Date.parse(q.lastNotifyAt || '') || 0
    if (Date.now() - last < 60_000) return
    const cfgNow = readJson(join(ROOT, 'config.json'), {})
    if (cfgNow?.publish?.review?.notify === false) return
    const b = cfgNow?.feishu?.bot || {}
    if (!b.enabled || !b.openId) return
    const items = pending.slice(-5).map((x) => ({
      id: x.id, platform: x.platform || 'bili', kind: x.kind, text: x.text, bvid: x.bvid,
      targetAuthor: x.targetAuthor, url: x.bvid ? `https://www.bilibili.com/video/${x.bvid}` : (x.url || ''),
    }))
    sendPublishCard(b.openId, items, { state: 'pending' }).then((sent) => {
      if (!sent?.ok) return
      const q2 = review.loadQueue(ROOT)
      q2.lastNotifyAt = new Date().toISOString()
      q2.lastNotifiedPendingIds = pending.map((x) => String(x.id))
      review.saveQueue(ROOT, q2)
      console.log(`[review] 补发待审卡片 ${pending.length} 条`)
    }).catch((e) => console.log(`[review] 补发卡片失败：${e?.message || e}`))
  } catch (e) { console.log(`[review] 待审通知检查失败：${e?.message || e}`) }
}
// The primary console owns these effects. A companion can share the same data
// directory, but opening its pairing page must not duplicate automatic work.
if (ownsBackgroundWork) {
  setTimeout(wdTick, 8000).unref?.()
  setInterval(wdTick, 60_000).unref?.()
  setTimeout(reviewNotifyTick, 12_000).unref?.()
  setInterval(reviewNotifyTick, 60_000).unref?.()
}

/* 端口被改了就自己搬过去；新端口占着就退回原来的，不把控制台弄没。 */
let rebinding = false
if (!managedPairing) setInterval(() => {
  if (rebinding) return
  const want = configuredPort()
  if (!want || want === PORT) return
  const from = PORT
  rebinding = true
  console.log(`配置里的端口 ${from} → ${want}，重绑…`)
  const done = (ok) => {
    rebinding = false
    if (ok) { PORT = want; console.log(`控制台已换到 ${want}`); announce(want) }
    else {
      console.log(`端口 ${want} 起不来，退回 ${from}`)
      server.listen(from, HOST, () => { PORT = from; announce(from) })
    }
  }
  server.close(() => {
    const s = server.listen(want, HOST, () => done(true))
    s.once('error', () => done(false))
  })
  try { server.closeAllConnections?.() } catch { /* 旧连接不强求 */ }
}, 5000)
