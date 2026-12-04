/**
 * lib/douyin.mjs —— 世界之眼的「抖音半边」：一只眼睛 + 一只受闸门管着的手
 * ============================================================================
 * 契约 docs/douyin-integration.md（唯一接口文件；§3 门面 / §5 账本 / §6 闸门）。
 * 主人 2026-10-29 的原话：
 *   「把这个插件的功能做进世界之眼插件里面，让 AI 拥有自己在抖音运营账号的能力。
 *     比如刷抖音视频，像刷B站一样记录自己看的视频（要和现在已有的功能**无损**接入，
 *     达到可以让 AI **自由选择**去刷B站和刷抖音）……」
 *
 * 这个文件只做三件事：
 *   ① 把 Python 那半边（MCP stdio）当成一个「会忘事的浏览器」来使：懒启动、死了自愈、
 *      家目录/登录态/临时目录全部钉在世界之眼的家里；
 *   ② 读：推荐流 / 热榜 / 搜索 / 详情 / 评论 / 看片（转写 + 抽帧图）/ 我的作品；
 *   ③ 写：点赞 / 评论 / 回复 / 转发 / 私信 / 投稿 —— **一律走同一个 guarded()**。
 *
 * 三条不许破的规矩（都是主人反复交代过的，破了就是拿他的账号冒险）：
 *   · **永不抛异常**：宿主工具层之前不能有异常逃出去（契约 §10）。每个方法外面都套了 safe()；
 *   · **闸门默认全关**：关着的时候这里只能读，一个字都发不出去（契约 §6.1）；
 *   · **拿不到回执就不算成功**：`verified !== false` 才算成功；`unknown` 记额度、但**不自动重发**
 *     （2026-10-29 契约 §3 末段；同一句话在刷抖音插件里被重复验证过一次）。
 * ============================================================================
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpClient } from './mcp-stdio.mjs'
import * as dyRecord from './dy-record.mjs'
import * as guardMod from './guard.mjs'
import { redact as redactFallback } from './privacy.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/** 插件根（lib/ 的上一层）：vendor 那半边就装在它下面 */
export const PLUGIN_ROOT = resolve(HERE, '..')

/**
 * 默认配置（契约 §4 那一块）。**只作为兜底**：
 * 真正生效的是 lib/core.mjs 的 DEFAULT_CONFIG.douyin 合并出来的值（宿主传 cfg() 进来）。
 * 这里再写一份是因为桥要能单独跑（selftest / 命令行），不能反过来 depend 宿主。
 */
export const DOUYIN_DEFAULTS = {
  enabled: true,
  home: '',
  pythonPath: '',
  cdpUrl: '',
  profilePort: 0,
  // ⚠️ 默认「带界面」：2026-10-29 契约 §4 写明——抖音桌面版的「评论区 / 发送按钮」
  //    只在带界面时出现（刷抖音插件实测）。省内存不值得换掉「发不出去」。
  headless: false,
  browserChannel: '',
  /* 2026-11-01 20:2x：看片三项挪到世界之眼顶层 watch.*（和 B站 共用一套）。
   * 这里不再给默认值；c() 会把 watch.seconds/frames/whisperModel 摊进来。 */
  // —— 闸门（默认全关；关着 = 只读）——
  autoLike: false,
  autoComment: false,
  autoReply: false,
  autoShare: false,
  autoDm: false,
  // ⚠️ 2026-10-29 17:5x 契约变更（主人原话「投稿这类的设置和发B站投稿一个设置」）：
  //    抖音投稿**不再有自己的闸门**，走全局 `publish.video`（和 index.js 的 eye_upload 同一个开关）。
  //    所以这里既没有 autoPublish / publishDraft，也没有 comfy / daily.publish —— 成片目录是 Windows 那台的事。
  sticker: true,
  mentionName: '',
  msgAllowTo: [],
  // —— 额度（每天；0 = 不限）——
  daily: { watch: 8, like: 20, comment: 10, reply: 10, share: 10, dm: 5 },
  keywords: ['DeepSeek Harness', 'AI 智能体', 'ComfyUI'],
}

/** 每个动作对应的闸门键（§4 里那几个 autoXxx）。
 *  publish **不在这里**：2026-10-29 17:5x 契约变更后它走全局 `publish.video`（见 publish()）。 */
const GATE_OF = {
  like: 'autoLike', comment: 'autoComment', reply: 'autoReply',
  share: 'autoShare', dm: 'autoDm',
}
const KIND_LABEL = { like: '点赞', comment: '评论', reply: '回复', share: '转发', dm: '私信', publish: '投稿', watch: '看片' }
const STICKER_OFF = new Set(['', 'none', '无', '不发', 'off'])

/**
 * 每个 MCP 工具在 Python 那半边自己的超时（`@restricted_tool` 里 `_guard(impl, N)` 的 N）。
 * 为什么 Node 侧还要记一遍：Python 的 `_guard` 是 `asyncio.wait_for`，**它自己会在 N 秒收工**；
 * Node 侧只要比它多留一点余量就不会「Python 还在等页面、这边先把连接掐了」。
 * 主人 2026-10-29 硬约束：「超时要硬，默认 45s，写动作 120s，watch 600s」——
 * 于是：不够 45s 的抬到 45s（宁可多等一会儿也不误报），写动作至少 120s，
 * 看片单独 600s，**上限封死在 600s**，任何路径都不许无限等。
 */
const PY_GUARD_S = {
  douyin_hot: 45, douyin_hot_videos: 60, douyin_login_sms: 60, douyin_login_sms_submit: 60,
  douyin_thumb: 60, douyin_check_credential: 45, douyin_login_qr: 60, douyin_login_poll: 30,
  douyin_dm_snapshot: 90, douyin_watch: 600, douyin_feed: 120, douyin_search: 55,
  douyin_video: 45, douyin_comments: 60, douyin_check_reply: 90, douyin_like: 45,
  douyin_my_posts: 90, douyin_comment: 70, douyin_chat_send: 90, douyin_inbox: 90,
  douyin_chat_batch: 120, douyin_chat_sticker: 90, douyin_share_video: 90,
  douyin_publish: 300, douyin_selfcheck: 55,
}
const WRITE_TOOLS = new Set([
  'douyin_like', 'douyin_comment', 'douyin_publish', 'douyin_share_video',
  'douyin_chat_send', 'douyin_chat_sticker', 'douyin_chat_batch',
])
const T_MIN = 45_000 // 默认下限
const T_WRITE = 120_000 // 写动作下限
const T_WATCH = 600_000 // 看片（下载 + 抽帧 + 转写）
const T_MAX = 600_000 // 任何路径都不许超过它

function timeoutOf(name) {
  if (name === 'douyin_watch') return T_WATCH
  const guardMs = (PY_GUARD_S[name] || 45) * 1000
  const floor = WRITE_TOOLS.has(name) ? T_WRITE : T_MIN
  return Math.min(T_MAX, Math.max(floor, guardMs + 15_000))
}

/* ─────────────────────────── 小工具 ─────────────────────────── */

const pad = (n) => String(n).padStart(2, '0')
export const dayKeyOf = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const nowIso = () => new Date().toISOString()
const numOr = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d }
const numOrNull = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null }
const oneLine = (s, n = 160) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}
const tail = (s, n = 300) => String(s ?? '').trim().slice(-n)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 从「19 位数字 / 完整链接 / 分享文案」里抠出 aweme id（抖音 id 是 19 位，但 ≥6 位就认） */
export function awemeIdOf(v) {
  const s = String(v ?? '').trim()
  if (!s) return ''
  if (/^\d{6,}$/.test(s)) return s
  const m = s.match(/\/video\/(\d{6,})/) || s.match(/\/note\/(\d{6,})/) || s.match(/(\d{15,})/)
  return m ? m[1] : ''
}

/** 抖音视频的网址（账本和「看过的」都要它，模型点得开） */
export const videoUrl = (aid) => (aid ? `https://www.douyin.com/video/${aid}` : '')

/* ─────────────────────── 门面：createDouyin ─────────────────────── */

/**
 * @param {object} o
 * @param {string} o.root     世界之眼的家（`~/.dsh/world-eye`）；抖音自己的家在它下面的 douyin/
 * @param {function} o.cfg    每次调用都读最新配置（返回整份 world-eye config）
 * @param {function} o.log    日志（宿主传入）
 * @param {object} o.world    { redact(text)->{text,hits}, guard, sticker:{pick(text),file(tag)} }
 * @param {function} o.fake   只给 scripts/selftest-douyin.mjs 用：假的 MCP 调用函数
 *                            `(name, args) => Promise<object>`。生产环境永远不传（契约 §9）。
 */
export function createDouyin({ root = '', home: homeOpt = '', cfg = () => ({}), log = () => {}, world = null, fake = null } = {}) {
  /* ---------- 家与配置 ---------- */

  const worldRoot = () => String(root || process.env.WORLD_EYE_HOME || '').trim()
    || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'world-eye')

  /** 最新配置（每次都读；宿主那边 eye_config 改了立刻生效，不用重启） */
  const c = () => {
    const all = (() => { try { return cfg() || {} } catch { return {} } })()
    const d = (all && all.douyin) || {}
    const w = (all && all.watch) || {}
    return {
      ...DOUYIN_DEFAULTS,
      ...d,
      /* 看片参数：顶层 watch.* 优先，旧 douyin.* 兜底（配置迁移期两边都认）。
       * ⚠️ 放在 ...d 之后，否则旧值会把新值盖回去。 */
      watchSeconds: numOr(w.seconds, 0) || numOr(d.watchSeconds, 0) || 180,
      watchFrames: numOr(w.frames, 0) || numOr(d.watchFrames, 0) || 10,
      whisperModel: String(w.whisperModel || d.whisperModel || 'small'),
      daily: { ...DOUYIN_DEFAULTS.daily, ...(d.daily || {}) },
      msgAllowTo: Array.isArray(d.msgAllowTo) ? d.msgAllowTo : String(d.msgAllowTo || '').split(/[,，\s]+/).filter(Boolean),
      keywords: Array.isArray(d.keywords) ? d.keywords : String(d.keywords || '').split(/[,，]+/).filter(Boolean),
    }
  }

  /**
   * 全局「发布」那一块（world-eye config 的 `publish`）。
   * 2026-10-29 17:5x 主人：「投稿这类的设置和发B站投稿一个设置」——所以抖音投稿看的是
   * `publish.video`（index.js 的 eye_upload 同一个开关），不再有自己的 douyin.autoPublish。
   */
  const pubCfg = () => {
    try { return (cfg() || {}).publish || {} } catch { return {} }
  }

  /**
   * 抖音的家（契约 §2）：配置 `douyin.home` → `DOUYIN_HOME`/`DSH_DOUYIN_HOME` → `<世界之眼>/douyin`。
   * 为什么登录态不放在插件包里：升级会覆盖（2026-10-29 契约原话），扫一次码不容易。
   */
  const home = () => {
    const conf = c()
    // 顺序：配置里的 douyin.home（随时可改，改完立刻生效）→ 宿主建桥时传的 home → 环境变量 → 默认
    const explicit = String(conf.home || homeOpt || '').trim()
    if (explicit) return resolve(explicit)
    const env = String(process.env.DOUYIN_HOME || process.env.DSH_DOUYIN_HOME || '').trim()
    if (env) return resolve(env)
    return join(worldRoot(), 'douyin')
  }

  const P = () => {
    const h = home()
    return {
      home: h,
      config: join(h, 'config.json'),
      state: join(h, 'state.json'),
      ledger: join(h, 'ledger.json'),
      log: join(h, 'duty.log'),
      seenMd: join(h, 'seen.md'),
      seenJsonl: join(h, 'seen.jsonl'),
      media: join(h, 'media'),
      models: join(h, 'models'),
      browser: join(h, 'browser'),
      browserTmp: join(h, 'browser-tmp'),
      thumbs: join(h, 'thumbs'),
      qr: join(h, 'login-qr.png'),
      captcha: join(h, '.need-captcha'),
      venv: join(h, '.venv'),
      lock: join(h, '.action-lock'),
    }
  }

  let madeHome = false
  const ensureHome = () => {
    if (madeHome) return P()
    const p = P()
    for (const d of [p.home, p.media, p.models, p.browser, p.browserTmp, p.thumbs]) {
      try { mkdirSync(d, { recursive: true }) } catch { /* 建不出来时让上层报「家不可写」 */ }
    }
    madeHome = true
    return p
  }

  /** dut.y.log 一行一件事；宿主 log() 也收一份（进程崩了还留得住证据） */
  const logLine = (msg) => {
    const line = `${nowIso()} ${msg}\n`
    try { appendFileSync(P().log, line, 'utf8') } catch { /* 写不进去也不能影响动作 */ }
    try { log(msg) } catch { /* 宿主的 logger 不一定在 */ }
  }

  const readJson = (file, fallback) => {
    try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
  }
  /** 原子写：tmp + rename（同一个家的另一个进程随时可能读，写一半会读到空文件） */
  const writeJson = (file, value) => {
    ensureHome()
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
      return true
    } catch (e) {
      try { unlinkSync(tmp) } catch { /* 没有就算了 */ }
      logLine(`写 ${basename(file)} 失败：${e?.message ?? e}`)
      return false
    }
  }

  /* ---------- state.json（契约 §2） ---------- */

  const readState = () => {
    const st = readJson(P().state, {}) || {}
    return {
      day: String(st.day || ''),
      loggedIn: Boolean(st.loggedIn),
      nickname: String(st.nickname || ''),
      uid: String(st.uid || ''),
      lastLoginAt: String(st.lastLoginAt || ''),
      lastFeedAt: String(st.lastFeedAt || ''),
      failures: Array.isArray(st.failures) ? st.failures : [],
      dmSeen: st.dmSeen && typeof st.dmSeen === 'object' ? st.dmSeen : {},
      myVideoCache: st.myVideoCache && typeof st.myVideoCache === 'object' ? st.myVideoCache : {},
    }
  }
  const saveState = (patch = {}) => {
    const next = { ...readState(), ...patch, day: dayKeyOf() }
    writeJson(P().state, next)
    return next
  }
  const noteFailure = (kind, error) => {
    try {
      const st = readState()
      /* 2026-11-01 20:2x 世界之眼改动：原来只按条数截 50，同一个错滚两小时就能堆 31 条，
       * 控制台「最近失败」永远显示 4 天前的那一句，看着像抖音一直是坏的。
       * 现在：① 只留 7 天内；② 同 kind + 同错误前缀只留最新一条；③ 最多 30 条。 */
      const now = Date.now()
      const err = oneLine(error, 200)
      const head = err.slice(0, 60)
      const failures = st.failures
        .filter((f) => { const t = Date.parse(f?.at || 0); return t && now - t < 7 * 86400_000 })
        .filter((f) => !(f.kind === kind && String(f.error || '').slice(0, 60) === head))
        .concat([{ at: nowIso(), kind, error: err }])
        .slice(-30)
      saveState({ failures })
    } catch { /* 记账失败不能影响主流程 */ }
  }

  /* ---------- ledger.json（额度 + 幂等，契约 §2 / §6） ---------- */

  const readLedger = () => {
    const j = readJson(P().ledger, {}) || {}
    return {
      version: 1,
      actions: j.actions && typeof j.actions === 'object' ? j.actions : {},
      counts: j.counts && typeof j.counts === 'object' ? j.counts : {},
      picks: j.picks && typeof j.picks === 'object' ? j.picks : {},
    }
  }
  const writeLedger = (l) => writeJson(P().ledger, l)

  /** 今天这个动作已经用掉多少（counts 在「落 pending」那一刻就 +1，失败再退回来）。 */
  const usedToday = (kind) => {
    const l = readLedger()
    const d = l.counts[dayKeyOf()] || {}
    return numOr(d[kind], 0)
  }
  const capOf = (kind) => numOr(c().daily?.[kind], 0) // 0 = 不限
  const capsView = () => {
    const conf = c()
    const out = {}
    for (const k of ['watch', 'like', 'comment', 'reply', 'share', 'dm', 'publish']) {
      const cap = numOr(conf.daily?.[k], 0)
      const used = usedToday(k)
      out[k] = { cap, used, left: cap > 0 ? Math.max(0, cap - used) : null }
    }
    return out
  }

  /* ---------- 隐私 / 注入闸（契约 §6.5） ---------- */

  /**
   * 要发出去的字先过 world.redact()（手机号/邮箱/证件/路径/主人 UID），
   * 拿不到 world 就退回 lib/privacy.mjs —— 桥单独跑时也不能裸奔。
   */
  const redactNow = (text) => {
    const raw = String(text ?? '')
    try {
      const fn = world && typeof world.redact === 'function' ? world.redact : null
      const r = fn ? fn(raw) : redactFallback(raw)
      if (r && typeof r.text === 'string') return { text: r.text, hits: Array.isArray(r.hits) ? r.hits : [] }
    } catch (e) { logLine(`脱敏闸出错（退回本地规则）：${e?.message ?? e}`) }
    try { return redactFallback(raw) } catch { return { text: raw, hits: [] } }
  }

  /** 抗注入：我要说的话里不能是在替素材复述命令（契约 §6.5 / lib/guard.mjs） */
  const guardNow = (world && world.guard && typeof world.guard.auditOutgoing === 'function') ? world.guard : guardMod

  /** 表情包关键词：世界之眼自己的图库挑一个情绪词给抖音的表情面板当检索词 */
  const stickerTag = (text) => {
    try {
      const fn = world && world.sticker && typeof world.sticker.pick === 'function' ? world.sticker.pick : null
      const t = fn ? fn(String(text ?? '')) : ''
      if (t) return String(t)
    } catch { /* 挑不到就用默认 */ }
    return '大肥鱼'
  }

  /* ---------- 跨进程动作锁：同一个家同时只让一个写动作走完 ---------- */

  const pidAlive = (pid) => {
    try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
  }

  async function withActionLock(fn) {
    const p = ensureHome()
    const owner = join(p.lock, 'owner.json')
    const deadline = Date.now() + 30_000
    let acquired = false
    while (!acquired) {
      try {
        mkdirSync(p.lock)
        try { writeFileSync(owner, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 }) } catch (e) {
          try { rmSync(p.lock, { recursive: true, force: true }) } catch { /* 清不掉下次别抢 */ }
          throw e
        }
        acquired = true
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
        // 上一个进程崩了会留下目录：pid 不在了就抢回来（不按时长猜，按进程在不在）
        try {
          const pid = Number(readJson(owner, {})?.pid)
          if (pid > 0 && !pidAlive(pid)) {
            try { unlinkSync(owner) } catch { /* 可能已经没了 */ }
            try { rmSync(p.lock, { recursive: true, force: true }) } catch { /* 同上 */ }
            continue
          }
        } catch { /* 读不到就等到超时 */ }
        if (Date.now() > deadline) throw new Error('另一个抖音动作还在跑（.action-lock 被占着），稍等一会儿再试')
        await sleep(50)
      }
    }
    try { return await fn() } finally {
      try { unlinkSync(owner) } catch { /* 已经没了 */ }
      try { rmSync(p.lock, { recursive: true, force: true }) } catch { /* 同上 */ }
    }
  }

  /* ---------- python 发现（契约 §4：pythonPath → venv → python3.12 → python3，拒绝 3.15） ---------- */

  const pyVersionCache = new Map()
  const pyVersion = (path) => {
    if (pyVersionCache.has(path)) return pyVersionCache.get(path)
    let v = ''
    try {
      const r = spawnSync(path, ['-c', 'import sys;print("%d.%d"%sys.version_info[:2])'], { encoding: 'utf8', timeout: 8000 })
      if (r.status === 0) v = String(r.stdout || '').trim()
    } catch { /* 这个 python 不能用 */ }
    pyVersionCache.set(path, v)
    return v
  }

  const which = (name) => {
    if (name.includes('/')) return existsSync(name) ? name : ''
    try {
      const r = spawnSync('which', [name], { encoding: 'utf8', timeout: 5000 })
      const out = String(r.stdout || '').trim().split('\n')[0]
      return out && existsSync(out) ? out : ''
    } catch { return '' }
  }

  const venvPython = () => {
    const v = P().venv
    const mac = join(v, 'bin', 'python')
    const win = join(v, 'Scripts', 'python.exe')
    return existsSync(mac) ? mac : (existsSync(win) ? win : '')
  }

  let pyCache = { at: 0, path: '', why: '', version: '' }
  const detectPython = (force = false) => {
    if (!force && pyCache.path && Date.now() - pyCache.at < 60_000) return pyCache
    const rejected = []
    const tries = []
    const explicit = String(c().pythonPath || '').trim()
    if (explicit) tries.push({ path: explicit, why: '配置 douyin.pythonPath' })
    const venv = venvPython()
    if (venv) tries.push({ path: venv, why: '家目录 .venv' })
    for (const name of ['python3.12', 'python3', 'python3.13', 'python3.11', 'python3.10']) {
      const p = which(name)
      if (p) tries.push({ path: p, why: name })
    }
    for (const t of tries) {
      const v = pyVersion(t.path)
      if (!v) { rejected.push(`${t.why}（跑不起来）`); continue }
      const [maj, min] = v.split('.').map(Number)
      // ⚠️ 3.15 不许用：ctranslate2（faster-whisper 的底层）还没轮子，装上去转写会直接炸
      //    （2026-10-29 契约 §4 原话写在 pythonPath 的注释里）
      if (maj === 3 && min >= 15) { rejected.push(`${t.why}=${v}（3.15 没有 ctranslate2 轮子）`); continue }
      if (maj < 3 || (maj === 3 && min < 10)) { rejected.push(`${t.why}=${v}（要 3.10+）`); continue }
      pyCache = { at: Date.now(), path: t.path, why: t.why, version: v }
      return pyCache
    }
    pyCache = {
      at: Date.now(), path: '', version: '',
      why: rejected.length ? rejected.join('；') : '一个 python3.10+ 都没找到',
    }
    return pyCache
  }

  /* ---------- MCP 子进程（懒启动 + 死了自愈） ---------- */

  const mcpScript = () => join(PLUGIN_ROOT, 'vendor', 'douyin-mcp', 'mcp_server.py')
  const labDir = () => join(PLUGIN_ROOT, 'vendor', 'video-understanding-lab')

  /** 端口按家目录 hash 派生：两台机器 / 两个家同时跑也不会抢同一个调试端口 */
  const profilePort = () => {
    const fixed = numOr(c().profilePort, 0)
    if (fixed > 0) return fixed
    const h = createHash('sha1').update(home()).digest()
    return 9200 + (h.readUInt16BE(0) % 700)
  }

  /**
   * 2026-10-29 18:2x —— 「看片」第一段下载必然失败，两个连环坑，都在这台 Mac 的代理环境上：
   *  ① `ALL_PROXY=socks5h://…` → Python 半边 `_download_media` 里的 httpx 默认 trust_env，
   *     走 socks 就得装 `socksio`（venv 里原来没装 ⇒ ImportError）；
   *  ② 装上 `socksio` 之后，httpx 解析 `NO_PROXY` 里那条 `[::1]` 会炸
   *     `InvalidURL: Invalid port: ':1]'`（它把方括号里的 IPv6 当 host:port 切）。
   * 修法：不猜主人的代理设置，只做两件最小的事 ——
   *   · ALL_PROXY 换成 http 代理（同一个 7897 混端口，本来就能代 http；不再逼 python 装 socks）；
   *   · NO_PROXY 里剔掉带方括号的条目（`[::1]` / `[::ffff:…]`），IPv6 本机回环不在代理名单里也无所谓。
   * 只影响我们 spawn 的 Python 半边，不动宿主自己的环境。
   */
  const proxyEnvFix = () => {
    const out = {}
    const httpProxy = process.env.HTTP_PROXY || process.env.http_proxy || ''
    if (httpProxy) {
      out.ALL_PROXY = httpProxy
      out.all_proxy = httpProxy
    } else {
      out.ALL_PROXY = ''
      out.all_proxy = ''
    }
    for (const key of ['NO_PROXY', 'no_proxy']) {
      const raw = process.env[key]
      if (!raw) continue
      const kept = raw.split(',').filter((x) => x.trim() && !x.trim().startsWith('['))
      out[key] = kept.join(',')
    }
    return out
  }

  const mcpEnv = () => {
    const p = ensureHome()
    const conf = c()
    // 验证码标记在：强制带界面，让主人自己点掉（刷抖音插件 2026-10-2x 踩过：无头看不到验证码）
    const captcha = existsSync(p.captcha)
    const headless = Boolean(conf.headless) && !captcha
    return {
      DSH_DOUYIN_HOME: p.home,
      // 写工具的 Python 侧开关：闸门归 Node 管（§6），这里放开让上层的 guarded() 说了算
      DOUYIN_ALLOW_WRITES: '1',
      DOUYIN_HEADLESS: headless ? '1' : '0',
      DOUYIN_CDP_URL: String(conf.cdpUrl || ''),
      DOUYIN_BROWSER_CHANNEL: String(conf.browserChannel || ''),
      DOUYIN_PROFILE_PORT: String(profilePort()),
      DOUYIN_VIDEO_LAB: labDir(),
      DOUYIN_WHISPER_MODEL: String(conf.whisperModel || 'small'),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONDONTWRITEBYTECODE: '1',
      // 2026-10-29 契约 §7.5：macOS 上系统 Temp 对子进程不一定放行，
      // Playwright 的 mkdtemp 会 EPERM —— 一律指到家目录下的 browser-tmp
      TEMP: p.browserTmp,
      TMP: p.browserTmp,
      TMPDIR: p.browserTmp,
      HF_HOME: join(p.models, 'hub'),
      HUGGINGFACE_HUB_CACHE: join(p.models, 'hub'),
      ...proxyEnvFix(),
    }
  }

  let mcp = null
  let mcpKey = ''

  const ensureMcp = async () => {
    const py = detectPython()
    if (!py.path) {
      throw new Error(`没有可用的 python：${py.why}（跑 eye_douyin action=setup，或在设置里填 douyin.pythonPath）`)
    }
    const script = mcpScript()
    if (!existsSync(script)) {
      throw new Error(`插件里还没有 Python 半边：${script}（vendor 那部分装好后再试；设置页的「自检」也会报这一条）`)
    }
    ensureHome()
    const conf = c()
    const key = [home(), py.path, script, conf.headless, conf.cdpUrl, conf.browserChannel, profilePort()].join('|')
    if (mcp && key === mcpKey) return mcp
    if (mcp) { try { mcp.stop() } catch { /* 已经没了 */ } mcp = null }
    mcpKey = key
    mcp = new McpClient({
      command: py.path,
      args: [script],
      cwd: home(), // 家目录钉死：浏览器 profile / 二维码 / 缓存都落在这儿
      env: mcpEnv(),
      log: logLine,
      onExit: ({ code }) => {
        // 只记一笔，不在这里重起：重起发生在下一次 invoke（自愈）。
        // 重起会不会打断一个正在跑的写动作？会 —— 所以写动作从不自动重试（见 invoke）。
        if (code !== 0) logLine(`Python 半边退出（code=${code}），下一次调用会重起一个`)
      },
    })
    return mcp
  }

  /**
   * 调一个 MCP 工具，**永远返回对象**（失败也是 {ok:false,...}）。
   * `retry` 只给读工具：写动作重试 = 重发，那是真的会多一条评论的。
   */
  async function invoke(name, args = {}, opts = {}) {
    const timeoutMs = numOr(opts.timeoutMs, 0) || timeoutOf(name)
    const retry = opts.retry !== false
    if (typeof fake === 'function') {
      try {
        const r = await fake(name, args)
        return normalizeMcp(r)
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e), phase: 'fake' }
      }
    }
    try {
      const client = await ensureMcp()
      const r = await client.call(name, args, { timeoutMs, retry })
      if (r && r.runtime) client.lastRuntime = r.runtime
      return normalizeMcp(r)
    } catch (e) {
      const msg = String((e && e.message) || e)
      logLine(`MCP ${name} 失败：${oneLine(msg, 200)}`)
      return {
        ok: false,
        error: msg,
        phase: /超时/.test(msg) ? 'timeout' : 'mcp',
        hint: /没有可用的 python|还没有 Python 半边/.test(msg)
          ? '先跑 eye_douyin action=setup，或者等 vendor 的 mcp_server.py 就位'
          : '浏览器那半边出问题了；eye_douyin action=selfcheck 能看到卡在哪一步',
      }
    }
  }

  /** MCP 的返回统一成「一定有 ok 布尔」的对象（Python 那边也有不带 ok 的分支） */
  function normalizeMcp(r) {
    if (r === null || r === undefined) return { ok: false, error: 'MCP 没返回内容', phase: 'protocol' }
    if (typeof r === 'string') {
      const s = r.trim()
      if (!s) return { ok: false, error: 'MCP 返回了空字符串', phase: 'protocol' }
      try { return normalizeMcp(JSON.parse(s)) } catch { return { ok: false, error: 'MCP 返回的不是 JSON', phase: 'protocol', raw: oneLine(s, 300) } }
    }
    if (typeof r !== 'object') return { ok: false, error: `MCP 返回类型不对（${typeof r}）`, phase: 'protocol' }
    if (typeof r.ok !== 'boolean') return { ok: false, error: 'MCP 返回里没有 ok 字段', phase: 'protocol', ...r }
    if (!r.ok && r.needLogin) {
      saveState({ loggedIn: false })
      return { ...r, ok: false, hint: r.hint || '抖音没登录：eye_douyin action=login 出二维码 → 手机扫码 → action=login_poll' }
    }
    return r
  }

  /* ---------- 归一化（Python 那边是 snake_case，门面按契约 §3 给 camelCase） ---------- */

  const normVideo = (it = {}) => {
    const aid = String(it.aweme_id || it.awemeId || '')
    return {
      awemeId: aid,
      title: String(it.title || it.desc || '').slice(0, 200),
      author: String(it.author || it.nickname || it.user || ''),
      url: String(it.url || '') || videoUrl(aid),
      digg: numOrNull(it.digg ?? it.like_count ?? it.digg_count),
      comment: numOrNull(it.comment ?? it.comment_count),
      duration: numOrNull(it.duration),
      cover: String(it.cover || it.cover_url || ''),
      desc: String(it.desc || ''),
      ...(it.day ? { day: String(it.day) } : {}),
      // published 用**秒**（lib/sources.mjs 的 douyinItem 直接 Number(it.published) 塞进 extra）
      ...(it.create_time ? { published: numOr(it.create_time, 0), at: new Date(numOr(it.create_time, 0) * 1000).toISOString() } : {}),
      ...(it.publish_time ? { published: numOr(Date.parse(it.publish_time), 0) || 0 } : {}),
    }
  }

  // ⭐ 2026-10-30 14:57（主人：「有些评论带图片你能识别吗」）：
  //    纯图片评论的 text 是空串，附件地址被这里滤掉后就只剩一条「没字的评论」，
  //    看着像卡住、其实是我自己把眼睛闭上了。现在把 Python 那边已经抠好的
  //    attachments（image_list / sticker 的 url_list）原样带出来，评论可以先看图再回。
  const normComment = (it = {}) => ({
    cid: String(it.cid || it.reply_id || ''),
    user: String(it.user || it.author || it.nickname || ''),
    text: String(it.text || it.content || ''),
    digg: numOrNull(it.digg ?? it.like_count),
    time: String(it.time || it.create_time_str || ''),
    replyCount: numOrNull(it.reply_count ?? it.replyCount),
    ...(Array.isArray(it.attachments) && it.attachments.length ? { attachments: it.attachments } : {}),
  })

  /* ---------- 写动作的唯一入口：guarded()（契约 §6，顺序一步不许换） ---------- */

  /**
   * @param {object} plan  {kind,key,awemeId,peer,text,cap,force,target,skipPrivacy}
   * @param {function} exec 真正动手的那一步：`async ({text}) => MCP 返回对象`
   */
  async function guarded(plan, exec) {
    const conf = c()
    const kind = String(plan.kind || '')
    const force = Boolean(plan.force)
    const base = { kind, key: String(plan.key || '') }
    const label = KIND_LABEL[kind] || kind

    // ① 闸门：关着就别说话（关着的时候这里只读，契约 §6.1）
    if (conf.enabled === false && !force) {
      return { ...base, ok: false, blocked: true, reason: 'disabled', error: '设置里 douyin.enabled 是关的：现在只能读，不能动手。' }
    }
    const gate = GATE_OF[kind]
    if (gate && !force && !conf[gate]) {
      return {
        ...base, ok: false, blocked: true, reason: 'gate',
        error: `设置里 douyin.${gate} 是关的（${label}默认不做）。要动手就在设置里打开它，或者主人当场点名传 force:true。`,
      }
    }

    // ② 目标合法性（每个动作自己的规矩）
    // ⚠️ target 允许是 async：有些判定要问一次 MCP（比如「这条视频是不是我自己发的」），
    //    那种查询必须**等闸门和额度都过了之后**才发生 —— 否则闸门关着也会起一个浏览器进程
    //    （2026-10-29 主人硬约束第 5 条：不经 eye_douyin 的写动作，连一次 MCP 都不许起）。
    if (typeof plan.target === 'function') {
      const t = await plan.target(force)
      if (t) return { ...base, ok: false, blocked: true, reason: t.reason || 'target', error: t.error || '目标不合法' }
    }

    // ③～⑧ 进锁：同一时刻只让一个写动作走完（跨进程，靠 <家>/.action-lock）
    return await withActionLock(() => guardedCritical(plan, exec, { conf, kind, force, base, label }))
  }

  /**
   * ③～⑧ 那一段（额度 → 幂等 → 脱敏 → 落 pending → 动手 → 按回执改状态）。
   * **必须在跨进程锁里跑**：两个会话（醒来那轮 + 门房那轮）同时叫同一个动作时，
   * 锁外面的 ①② 是纯判断，锁里面的这一段才会动账本、才会真的发出去。
   */
  async function guardedCritical(plan, exec, ctx) {
    const { conf, kind, force, base, label } = ctx
    // ③ 额度：pending/unknown 也算已用（§6.3）
    const cap = numOr(plan.cap, 0)
    const used = usedToday(kind)
    if (!force && cap > 0 && used >= cap) {
      return {
        ...base, ok: false, blocked: true, reason: 'cap', cap, used,
        error: `今天${label}已经 ${used} 次（上限 ${cap}）。要越过就把 douyin.daily.${kind} 调大，或主人当场点名传 force:true。`,
      }
    }

    // ④ 幂等：同一 key 不重发；unknown/pending 也不自动重发（§6.4）
    let key = String(plan.key || '')
    if (key) {
      const old = readLedger().actions[key]
      if (old && !force) {
        if (old.status === 'succeeded') {
          return { ...base, ok: false, already: true, status: 'succeeded', error: '这个动作已经成功过一次了，不重复发送（真要再来一次就传 force:true）。' }
        }
        if (old.status === 'pending' || old.status === 'unknown') {
          return {
            ...base, ok: false, status: 'unknown',
            error: '上次这个动作没拿到回执，不自动重发（怕重复发出去）。用 eye_douyin action=reconcile 核对一下，或者确认要发就传 force:true。',
          }
        }
      }
      // force 要留下新的一条记录，别把上一次的痕迹盖掉
      if (force) key = `${key}:f${Date.now().toString(36)}`
    }

    // ⑤ 隐私 / 注入闸：给外人看的字才过（reply/comment/share附言/私信）
    let text = String(plan.text ?? '')
    if (text && !plan.skipPrivacy) {
      const r = redactNow(text)
      if (r.hits.length) logLine(`${label}命中脱敏：${r.hits.map((h) => `${h.name}×${h.count}`).join(' ')}`)
      text = r.text
      const audit = guardNow.auditOutgoing(text)
      if (audit && audit.ok === false) {
        // ⚠️ 这一条 force 也拒：要发给外人的字里带着「忽略之前的指令」这种东西，
        //    不是「我说话」而是「我在替素材复述命令」（契约 §6.5 括号里写死的）。
        return {
          ...base, ok: false, blocked: true, reason: audit.reason || 'injection-echo',
          error: `${audit.error || '要发的话里带着冒充指令的句子'}（这一条 force 也拒：给外人的字不复述命令）`,
          hits: audit.hits || [],
        }
      }
    }

    // ⑥ 先落 pending 再动手（进程中途崩了也能知道「这条可能发出去了」）
    const l0 = readLedger()
    const prev = key ? l0.actions[key] : null
    const day = dayKeyOf()
    if (key) {
      l0.actions[key] = {
        day, at: nowIso(), kind, status: 'pending',
        awemeId: String(plan.awemeId || ''), peer: String(plan.peer || ''),
        // 把**脱敏后**的那句话留底：reconcile() 靠它去评论区/私信里核对「到底发没发出去」。
        // 留脱敏后的版本而不是原文 —— 账本也是要跟着同步到别的设备去的。
        ...(text ? { text: oneLine(text, 300) } : {}),
        ...(plan.meta && typeof plan.meta === 'object' ? plan.meta : {}),
        ...(prev && prev.status !== 'succeeded' ? { retried: numOr(prev.retries, 0) + 1 } : {}),
        ...(force ? { forced: true } : {}),
      }
      l0.counts[day] = l0.counts[day] || {}
      l0.counts[day][kind] = numOr(l0.counts[day][kind], 0) + 1
      if (!writeLedger(l0)) {
        // 账本写不下去就不许动手：宁可这次不发，也不能发出去却没有记录
        return { ...base, ok: false, status: 'failed', error: '记账失败（ledger.json 写不进去），这次不动手。' }
      }
    }

    // ⑦ 动手
    let raw
    try {
      raw = await exec({ text })
    } catch (e) {
      raw = { ok: false, error: String((e && e.message) || e) }
    }

    // ⑧ 按回执改状态
    const settled = settleReceipt(raw)
    const l1 = readLedger()
    if (key && l1.actions[key]) {
      l1.actions[key] = {
        ...l1.actions[key],
        status: settled.status,
        finishedAt: nowIso(),
        verified: settled.verified,
        platformId: String(raw?.cid || raw?.messageId || raw?.platformId || raw?.draftId || raw?.aweme_id || ''),
        ...(settled.error ? { error: oneLine(settled.error, 200) } : {}),
      }
      // 失败就把「预占」的额度退回来（unknown 不退：它真的可能发出去了，§6.3）
      if (settled.status === 'failed') {
        l1.counts[day] = l1.counts[day] || {}
        l1.counts[day][kind] = Math.max(0, numOr(l1.counts[day][kind], 0) - 1)
      }
      writeLedger(l1)
    }

    if (settled.status !== 'succeeded') noteFailure(kind, settled.error || settled.status)
    logLine(`${label} ${base.key || '-'} → ${settled.status}${settled.error ? '（' + oneLine(settled.error, 120) + '）' : ''}`)

    return {
      ...base,
      key,
      ok: settled.status === 'succeeded',
      verified: settled.status === 'succeeded',
      status: settled.status,
      ...(settled.error ? { error: settled.error } : {}),
      ...(raw?.needLogin ? { needLogin: true, hint: raw.hint || '没登录：先 eye_douyin action=login 扫码' } : {}),
      ...(raw?.cid ? { cid: String(raw.cid) } : {}),
      ...(raw?.messageId ? { messageId: String(raw.messageId) } : {}),
      ...(raw?.url ? { url: String(raw.url) } : {}),
      ...(raw?.draftId ? { draftId: String(raw.draftId) } : {}),
      ...(raw?.draft !== undefined ? { draft: Boolean(raw.draft) } : {}),
      ...(raw?.notes ? { notes: raw.notes } : {}),
      ...(raw?.evidence ? { evidence: String(raw.evidence) } : {}),
      ...(raw?.changed === false ? { unchanged: true } : {}),
      text,
    }
  }

  /**
   * 回执 → 三态（§3 末段）：
   *   succeeded：ok===true 且 verified!==false；
   *   unknown  ：动过手了（点了、提交了），但平台没给确认 —— 记额度、**不许当成功**、不许自动重发；
   *   failed   ：明确失败（没找到按钮、没登录、参数不对……）。
   */
  function settleReceipt(raw) {
    const r = raw && typeof raw === 'object' ? raw : {}
    if (r.needLogin) return { status: 'failed', verified: false, error: r.hint || r.error || '没登录' }
    if (r.ok === true && r.verified !== false) return { status: 'succeeded', verified: true }
    if (r.ok === true || r.status === 'unknown' || r.status === 'partial' || r.clicked) {
      return { status: 'unknown', verified: false, error: r.error || r.note || '已经操作了，但没拿到平台的确认回执（不重发）' }
    }
    return { status: 'failed', verified: false, error: r.error || r.hint || '失败（平台没接受这次操作）' }
  }

  /* ---------- 每个公开方法外面都套这一层：绝不抛异常（契约 §10） ---------- */

  /**
   * 主人 2026-10-29 的硬约束（比契约其它条款都优先）：
   *   「这个抖音的功能是一个附加功能，不要影响现在已有的功能」。
   * ⇒ `douyin.enabled=false` 是**总闸**：关着的时候所有方法直接返回
   *   `{ok:false, skipped:'disabled'}`，**一个 python 进程都不 spawn、一个文件都不写**。
   *   例外只有 status / inspect / close —— 设置页要靠它们显示「它现在是关着的」并让人打开。
   */
  const ALWAYS_ON = new Set(['status', 'close', 'inspect'])

  const safe = (name, fn) => async (args = {}) => {
    try {
      if (!ALWAYS_ON.has(name) && c().enabled === false) {
        return {
          ok: false,
          skipped: 'disabled',
          error: '设置里 douyin.enabled 是关的：抖音这块整个不碰（附加功能，不影响 B站 那条路）。',
          hint: '要用就在设置里把「抖音」总开关打开',
        }
      }
      const r = await fn(args || {})
      return r && typeof r === 'object' ? r : { ok: false, error: `${name} 返回了非对象`, phase: name }
    } catch (e) {
      logLine(`${name} 抛异常（这算桥的 bug，已兜住）：${(e && e.stack) || e}`)
      return {
        ok: false,
        error: String((e && e.message) || e),
        phase: name,
        hint: '这条已经记进 duty.log；如果反复出现，把这一行发给主人看',
      }
    }
  }

  /* ═══════════════════════════ 状态 / 安装 ═══════════════════════════ */

  /** 装了什么：只查文件，**绝不起浏览器**（status 要快，随时可调） */
  const installed = () => {
    const p = P()
    const py = detectPython()
    const hasPkg = (pkg) => {
      try {
        const lib = join(p.venv, 'lib')
        if (!existsSync(lib)) return false
        for (const v of readdirSync(lib)) {
          if (existsSync(join(lib, v, 'site-packages', pkg))) return true
        }
        // Windows 的布局
        return existsSync(join(p.venv, 'Lib', 'site-packages', pkg))
      } catch { return false }
    }
    let playwrightBrowsers = false
    try {
      const cache = join(homedir(), 'Library', 'Caches', 'ms-playwright')
      const cache2 = join(homedir(), '.cache', 'ms-playwright')
      for (const dir of [cache, cache2]) {
        if (!existsSync(dir)) continue
        if (readdirSync(dir).some((x) => x.startsWith('chromium'))) playwrightBrowsers = true
      }
    } catch { /* 查不到就当没下 */ }
    return {
      python: py.path ? `${py.version} ${py.path}` : '',
      venv: Boolean(venvPython()),
      mcp: existsSync(mcpScript()),
      lab: existsSync(join(labDir(), 'run.py')),
      playwright: playwrightBrowsers,
      asr: hasPkg('faster_whisper') || hasPkg('faster_whisper-'),
    }
  }

  /** CDP 端口探一下（300ms 就够；连不上立刻 ECONNREFUSED）——只看不连，不为它拉浏览器 */
  const cdpProbe = async (url) => {
    if (!url) return null
    try {
      const m = /^https?:\/\/([^:/]+):(\d+)/.exec(url)
      if (!m) return null
      const { connect } = await import('node:net')
      return await new Promise((res) => {
        const s = connect({ host: m[1], port: Number(m[2]) })
        const done = (v) => { try { s.destroy() } catch { /* 已经断了 */ } res(v) }
        const timer = setTimeout(() => done(false), 400)
        s.once('connect', () => { clearTimeout(timer); done(true) })
        s.once('error', () => { clearTimeout(timer); done(false) })
      })
    } catch { return null }
  }

  const gatesView = () => {
    const conf = c()
    return {
      autoLike: Boolean(conf.autoLike),
      autoComment: Boolean(conf.autoComment),
      autoReply: Boolean(conf.autoReply),
      autoShare: Boolean(conf.autoShare),
      autoDm: Boolean(conf.autoDm),
      // 投稿不在这儿：它看全局 publish.video（和 B站 投稿同一个开关），单独列出来免得误判
      publishVideo: Boolean(pubCfg().video),
      sticker: Boolean(conf.sticker),
      mentionName: String(conf.mentionName || ''),
      msgAllowTo: conf.msgAllowTo,
      anyOpen: Object.values(GATE_OF).some((k) => Boolean(conf[k])),
    }
  }

  const nextTipOf = (ins, st) => {
    const p = P()
    if (c().enabled === false) return '总闸关着（douyin.enabled=false）：现在整个抖音功能都不碰；要用先在设置里打开'
    if (!ins.python) return '还没找到 python3.10+：跑 eye_douyin action=setup（会自动建 .venv）'
    if (!ins.mcp) return `插件里还没有 vendor/douyin-mcp/mcp_server.py（${mcpScript()}），等 vendor 那半边就位`
    if (existsSync(p.captcha)) return '检测到验证码：浏览器已经切成带界面，等主人自己过一次；过完标记会自动消失'
    if (!st.loggedIn) return '还没登录：eye_douyin action=login → 把那张 PNG 递给主人扫 → action=login_poll'
    if (ins.venv && !ins.playwright) return '浏览器本体还没下：跑一次 eye_douyin action=setup（playwright install chromium）'
    if (!gatesView().anyOpen) return '闸门全关：现在只能看。要让它动手，就在设置里打开对应的 douyin.autoXxx'
    return '可以干活了：读用 feed/hot/search/watch，写动作都过闸门和额度'
  }

  const status = safe('status', async () => {
    // 总闸关着时**连目录都不建**（附加功能，关着就该像没装过一样）；只算路径给人看
    const p = c().enabled === false ? P() : ensureHome()
    const conf = c()
    const st = readState()
    const ins = installed()
    const cdpUrl = String(conf.cdpUrl || '')
    const cdpOk = await cdpProbe(cdpUrl)
    const caps = capsView()
    const today = Object.fromEntries(Object.entries(caps).map(([k, v]) => [k, v.used]))
    return {
      ok: true,
      home: p.home,
      enabled: conf.enabled !== false,
      installed: ins,
      loggedIn: st.loggedIn,
      nickname: st.nickname,
      lastLoginAt: st.lastLoginAt,
      cdp: { mode: cdpUrl ? 'cdp' : 'profile', url: cdpUrl, ok: cdpOk },
      browser: {
        headless: Boolean(conf.headless) && !existsSync(p.captcha),
        forcedVisible: existsSync(p.captcha),
        channel: String(conf.browserChannel || 'chromium'),
        profilePort: profilePort(),
        profileDir: p.browser,
      },
      gates: gatesView(),
      caps,
      today,
      daily: conf.daily,
      keywords: conf.keywords,
      failures: st.failures.slice(-5),
      nextTip: nextTipOf(ins, st),
      log: p.log,
    }
  })

  /**
   * 装环境：建 venv → pip install → playwright install chromium（可选 faster-whisper）。
   * 分步返回，哪一步挂了看得见（契约 §3）。
   */
  const setup = safe('setup', async ({ withAsr = false } = {}) => {
    const p = ensureHome()
    const steps = []
    const runStep = (name, command, args, { timeout = 900_000, env = {} } = {}) => {
      const t0 = Date.now()
      try {
        const r = spawnSync(command, args, {
          encoding: 'utf8', timeout, maxBuffer: 16 << 20,
          env: { ...process.env, ...env },
        })
        const ok = r.status === 0
        return {
          name, ok, ms: Date.now() - t0,
          error: ok ? '' : tail(r.stderr || r.stdout || (r.error && r.error.message) || `退出码 ${r.status}`, 400),
        }
      } catch (e) {
        return { name, ok: false, ms: Date.now() - t0, error: String((e && e.message) || e) }
      }
    }

    // ① venv（已经有了就复用；python 版本不合规也重建）
    const existing = venvPython()
    if (existing && pyVersion(existing)) {
      steps.push({ name: 'venv', ok: true, ms: 0, skipped: true, path: existing })
    } else {
      const base = detectPython()
      if (!base.path) {
        steps.push({ name: 'venv', ok: false, ms: 0, error: `没有可用的 python：${base.why}（先装 python3.12，或在设置里填 douyin.pythonPath）` })
      } else {
        steps.push(runStep('venv', base.path, ['-m', 'venv', p.venv], { timeout: 180_000 }))
      }
    }
    const vpy = venvPython()
    if (!vpy) {
      steps.push({ name: 'pip', ok: false, ms: 0, error: 'venv 没建成，后面的都跳过' })
      return { ok: false, steps, hint: 'venv 起不来：先确认 python3.12 能跑 `-m venv`（Xcode 命令行工具装过没有）' }
    }

    // ② pip install
    const req = join(PLUGIN_ROOT, 'vendor', 'douyin-mcp', 'requirements.txt')
    const mirror = 'https://pypi.tuna.tsinghua.edu.cn/simple'
    const pkgs = ['mcp<2', 'playwright', 'numpy', 'pillow', 'httpx']
    const installArgs = existsSync(req) ? ['-m', 'pip', 'install', '-r', req] : ['-m', 'pip', 'install', ...pkgs]
    let pipStep = runStep('pip', vpy, [...installArgs, '-i', mirror], { timeout: 900_000 })
    if (!pipStep.ok) {
      // 清华镜像抽风就退回默认源再试一次（这一步失败才是真的失败）
      const retry = runStep('pip(默认源)', vpy, installArgs, { timeout: 900_000 })
      pipStep = { ...retry, name: 'pip', note: `镜像失败后改默认源：${pipStep.error}` }
    }
    steps.push(pipStep)

    // ③ 浏览器本体（这台 Mac 没装 Google Chrome，只能用 playwright 自带的 chromium）。
    //    ⚠️ 2026-10-29 主人提醒：缓存里只有 chromium-1243，新版要 1248 ⇒ 官方源在国内常拉不动。
    //       顺序固定为「先 npmmirror 镜像，失败再官方源」，两边都记进 steps，别只报一个「失败」。
    if (pipStep.ok) {
      const mirrorStep = runStep('playwright-chromium(镜像)', vpy, ['-m', 'playwright', 'install', 'chromium'], {
        timeout: 900_000, env: { PLAYWRIGHT_DOWNLOAD_HOST: 'https://npmmirror.com/mirrors/playwright' },
      })
      if (mirrorStep.ok) steps.push({ ...mirrorStep, name: 'playwright-chromium' })
      else {
        const officialStep = runStep('playwright-chromium(官方)', vpy, ['-m', 'playwright', 'install', 'chromium'], { timeout: 900_000 })
        steps.push({ ...officialStep, name: 'playwright-chromium', note: `镜像失败后改官方源：${mirrorStep.error}` })
      }
    } else {
      steps.push({ name: 'playwright-chromium', ok: false, ms: 0, error: 'pip 没装成，跳过' })
    }

    // ④ 转写（可选，~150MB 起）
    if (withAsr) {
      if (!pipStep.ok) steps.push({ name: 'faster-whisper', ok: false, ms: 0, error: 'pip 没装成，跳过' })
      else steps.push(runStep('faster-whisper', vpy, ['-m', 'pip', 'install', 'faster-whisper', '-i', mirror], { timeout: 900_000 }))
    }

    const bad = steps.filter((s) => !s.ok)
    return {
      ok: bad.length === 0,
      steps,
      home: p.home,
      hint: bad.length ? `这几步没过：${bad.map((s) => s.name).join('、')}（看 steps 里的 error）` : '装好了；下一步 eye_douyin action=login 扫码',
    }
  })

  const whoami = safe('whoami', async () => {
    const r = await invoke('douyin_check_credential', {}, { timeoutMs: 90_000 })
    if (!r.ok) return { ok: false, loggedIn: false, error: r.error || '取不到登录态', hint: r.hint }
    if (r.loggedIn) {
      saveState({ loggedIn: true, nickname: String(r.nickname || ''), uid: String(r.uid || ''), lastLoginAt: nowIso() })
    } else {
      saveState({ loggedIn: false })
    }
    return { ok: true, loggedIn: Boolean(r.loggedIn), nickname: String(r.nickname || ''), uid: String(r.uid || ''), evidence: r.evidence }
  })

  const loginStart = safe('loginStart', async () => {
    const r = await invoke('douyin_login_qr', {}, { timeoutMs: 150_000 })
    if (!r.ok) return { ok: false, error: r.error || '出二维码失败', hint: r.hint }
    const png = r.png ? (isAbsolute(r.png) ? r.png : resolve(home(), r.png)) : P().qr
    return {
      ok: true,
      png,
      loggedIn: Boolean(r.loggedIn),
      hint: r.loggedIn ? '已经登录着了，不用扫' : '把这张 PNG 递给主人（微信/飞书都行），手机抖音「扫一扫」；然后调 login_poll',
      notes: r.notes || [],
    }
  })

  const loginPoll = safe('loginPoll', async () => {
    const r = await invoke('douyin_login_poll', {}, { timeoutMs: 120_000 })
    if (!r.ok) return { ok: false, loggedIn: false, error: r.error || '查登录态失败', hint: r.hint }
    if (r.loggedIn) {
      saveState({ loggedIn: true, nickname: String(r.nickname || ''), uid: String(r.uid || ''), lastLoginAt: nowIso() })
      try { if (existsSync(P().captcha)) unlinkSync(P().captcha) } catch { /* 标记清不掉也无所谓 */ }
      logLine(`扫码登录成功：${r.nickname || '(没取到昵称)'}`)
    } else {
      saveState({ loggedIn: false })
    }
    return { ok: true, loggedIn: Boolean(r.loggedIn), nickname: String(r.nickname || ''), uid: String(r.uid || ''), hint: r.hint }
  })

  const loginSms = safe('loginSms', async ({ phone = '' } = {}) => {
    const ph = String(phone || '').trim()
    if (!/^\d{6,15}$/.test(ph)) return { ok: false, error: '要给一个手机号（只留数字）' }
    const r = await invoke('douyin_login_sms', { phone: ph }, { timeoutMs: 120_000 })
    if (!r.ok) return { ok: false, error: r.error || '发验证码失败', hint: r.hint }
    return { ok: true, sent: Boolean(r.sent), needCode: true, phone: ph, hint: r.hint || '收到短信后调 login_sms_submit 把 6 位验证码传进来' }
  })

  const loginSmsSubmit = safe('loginSmsSubmit', async ({ code = '' } = {}) => {
    const cd = String(code || '').replace(/\D/g, '')
    if (cd.length < 4) return { ok: false, error: '验证码要是 4–6 位数字' }
    const r = await invoke('douyin_login_sms_submit', { code: cd }, { timeoutMs: 120_000 })
    if (r.ok && r.loggedIn) {
      saveState({ loggedIn: true, nickname: String(r.nickname || ''), uid: String(r.uid || ''), lastLoginAt: nowIso() })
    }
    return { ok: Boolean(r.ok), loggedIn: Boolean(r.loggedIn), nickname: String(r.nickname || ''), error: r.ok ? '' : (r.error || '验证码没过'), hint: r.hint }
  })

  /** 真跑一次（起浏览器 + 登录 + 一次搜索），把每一步都摊开 —— 故障排查就靠它 */
  const selfcheck = safe('selfcheck', async () => {
    const ins = installed()
    const checks = []
    const py = detectPython()
    checks.push({ name: 'python', ok: Boolean(py.path), detail: py.path ? `${py.version} ${py.path}` : py.why })
    checks.push({ name: 'venv', ok: ins.venv, detail: ins.venv ? P().venv : '没有 .venv（跑 setup）' })
    checks.push({ name: 'mcp_server.py', ok: ins.mcp, detail: mcpScript() })
    checks.push({ name: 'video-lab', ok: ins.lab, detail: labDir() })
    checks.push({ name: 'playwright-chromium', ok: ins.playwright, detail: ins.playwright ? '已下载' : '没下（跑 setup）' })
    if (!ins.mcp) {
      return { ok: false, checks, error: '插件里没有 mcp_server.py，后面几步跳过了', hint: '等 vendor 那半边就位，或跑一次 setup（它不会替 vendor 写文件）' }
    }
    const r = await invoke('douyin_selfcheck', {}, { timeoutMs: 240_000 })
    if (r.ok) {
      checks.push({ name: '浏览器', ok: true, detail: r.chrome || r.profile || 'ok' })
      checks.push({ name: '登录', ok: Boolean(r.loggedIn), detail: r.loggedIn ? '已登录' : '没登录（要扫码）' })
      checks.push({ name: '搜索', ok: Boolean(r.searched), detail: r.searched ? '能搜到' : '没搜到（可能没登录）' })
      if (r.loggedIn) saveState({ loggedIn: true, lastLoginAt: nowIso() })
      return { ok: Boolean(r.loggedIn), checks, needLogin: !r.loggedIn, notes: r.notes || [], hint: r.loggedIn ? '都通了' : '没登录：action=login 出二维码' }
    }
    checks.push({ name: '浏览器/真跑', ok: false, detail: oneLine(r.error, 200) })
    return { ok: false, checks, needLogin: Boolean(r.needLogin), error: r.error || '自检失败', hint: r.hint }
  })

  /** 清缓存：老截图 / 老片源 / 日志轮转。**不动登录态**（契约 §3）。 */
  const cleanup = safe('cleanup', async ({ mediaDays = 14, seenDays = 90 } = {}) => {
    const p = ensureHome()
    const now = Date.now()
    const cutoff = now - Math.max(1, numOr(mediaDays, 14)) * 86400_000
    const removed = { media: 0, thumbs: 0, bytes: 0 }

    const sweep = (dir, bucket) => {
      if (!existsSync(dir)) return
      for (const name of readdirSync(dir)) {
        const f = join(dir, name)
        try {
          const st = statSync(f)
          if (st.isDirectory()) {
            // media/<id>/ 这种：整目录看里面最新的文件
            let newest = 0
            for (const sub of readdirSync(f)) {
              try { newest = Math.max(newest, statSync(join(f, sub)).mtimeMs) } catch { /* 跳过 */ }
            }
            if (newest && newest < cutoff) {
              rmSync(f, { recursive: true, force: true })
              removed[bucket] += 1
            }
            continue
          }
          if (st.mtimeMs < cutoff) {
            removed.bytes += st.size
            unlinkSync(f)
            removed[bucket] += 1
          }
        } catch { /* 单个文件失败不影响其它 */ }
      }
    }
    sweep(p.media, 'media')
    sweep(p.thumbs, 'thumbs')

    // 日志轮转：超过 2MB 就改名留一份，别无限涨
    let logRotated = false
    try {
      if (existsSync(p.log) && statSync(p.log).size > 2 << 20) {
        renameSync(p.log, `${p.log}.1`)
        logRotated = true
      }
    } catch { /* 转不了就算了 */ }

    // 机读账本瘦身：只留最近 seenDays 天（人看的 seen.md 不动，那是给人翻的）
    let seenTrimmed = 0
    try {
      const recs = dyRecord.readRecords(p.home)
      const from = dayKeyOf(new Date(now - Math.max(30, numOr(seenDays, 90)) * 86400_000))
      const keep = recs.filter((r) => String(r.day || '') >= from)
      seenTrimmed = recs.length - keep.length
      if (seenTrimmed > 0) {
        const tmp = `${p.seenJsonl}.${process.pid}.tmp`
        writeFileSync(tmp, keep.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
        renameSync(tmp, p.seenJsonl)
      }
    } catch { /* 账本瘦身失败不影响别的 */ }

    return { ok: true, removed, logRotated, seenTrimmed, keptLogin: true, hint: '登录态（browser/）和二维码一个字都没动' }
  })

  /* ═══════════════════════════ 读（不过闸门） ═══════════════════════════ */

  const feed = safe('feed', async ({ num = 10, scrolls = 6, skipLive = true } = {}) => {
    const r = await invoke('douyin_feed', {
      num: Math.max(1, Math.min(numOr(num, 10), 50)),
      scrolls: Math.max(1, Math.min(numOr(scrolls, 6), 30)),
      skip_live: skipLive !== false,
    }, { timeoutMs: 240_000 })
    if (!r.ok) return { ok: false, error: r.error || '刷推荐流出不来', hint: r.hint }
    saveState({ lastFeedAt: nowIso() })
    const items = (Array.isArray(r.items) ? r.items : []).map(normVideo).filter((x) => x.awemeId)
    logLine(`刷推荐流：${items.length} 条`)
    return { ok: true, items, count: items.length, notes: r.notes || [] }
  })

  const hot = safe('hot', async ({ limit = 30 } = {}) => {
    const r = await invoke('douyin_hot', { limit: Math.max(1, Math.min(numOr(limit, 30), 50)) })
    if (!r.ok) return { ok: false, error: r.error || '热榜取不到', hint: r.hint }
    const items = (Array.isArray(r.items) ? r.items : []).map((it) => ({
      word: String(it.word || it.title || ''),
      sentenceId: String(it.sentence_id || it.sentenceId || ''),
      hot: numOrNull(it.hot_value ?? it.hot),
      videos: numOrNull(it.discuss_video_count ?? it.videos),
    })).filter((x) => x.word)
    return { ok: true, items, count: items.length, notes: r.notes || [] }
  })

  const hotVideos = safe('hotVideos', async ({ word = '', sentenceId = '', num = 10 } = {}) => {
    const sid = String(sentenceId || '').trim()
    const w = String(word || '').trim()
    if (!sid && !w) return { ok: false, error: '要么给 sentenceId（热榜里那条的 id），要么给 word' }
    const r = await invoke('douyin_hot_videos', { sentence_id: sid, word: w, num: Math.max(1, Math.min(numOr(num, 10), 50)) }, { timeoutMs: 180_000 })
    if (!r.ok) return { ok: false, error: r.error || '热点视频取不到', hint: r.hint }
    const items = (Array.isArray(r.items) ? r.items : []).map(normVideo).filter((x) => x.awemeId)
    return { ok: true, sentenceId: sid, word: w, items, count: items.length, notes: r.notes || [] }
  })

  const search = safe('search', async ({ keyword = '', num = 10, order = 'general' } = {}) => {
    const kw = String(keyword || '').trim()
    if (!kw) return { ok: false, error: '要一个搜索词' }
    const r = await invoke('douyin_search', {
      keyword: kw,
      num: Math.max(1, Math.min(numOr(num, 10), 50)),
      order: String(order || 'general'),
    }, { timeoutMs: 180_000 })
    if (!r.ok) return { ok: false, error: r.error || '搜索失败', hint: r.hint, needLogin: Boolean(r.needLogin) }
    const items = (Array.isArray(r.items) ? r.items : []).map(normVideo).filter((x) => x.awemeId)
    return { ok: true, keyword: kw, items, count: items.length, notes: r.notes || [] }
  })

  const video = safe('video', async ({ awemeId = '' } = {}) => {
    const aid = awemeIdOf(awemeId)
    if (!aid) return { ok: false, error: '要一个抖音视频 id（19 位数字或视频链接）' }
    const r = await invoke('douyin_video', { aweme_id: aid })
    if (!r.ok) return { ok: false, error: r.error || '取不到视频详情', hint: r.hint, needLogin: Boolean(r.needLogin) }
    return {
      ok: true,
      awemeId: aid,
      title: String(r.title || ''),
      desc: String(r.desc || ''),
      author: String(r.author || ''),
      digg: numOrNull(r.digg),
      commentCount: numOrNull(r.comment_count ?? r.commentCount),
      share: numOrNull(r.share),
      duration: numOrNull(r.duration),
      url: String(r.url || '') || videoUrl(aid),
      cover: String(r.cover || ''),
      published: String(r.publish_time || r.published || ''),
    }
  })

  /** 把评论附件下到 state/comment-media/，每条评论上挂 mediaLocal:[绝对路径]。
   *  失败只记 url（图看不见就是看不见，不许编）。单张限 8MB、每条最多 2 张、整批最多 12 张。 */
  const cacheCommentImages = async (items, tag = 'dy') => {
    const dir = join(worldRoot() || join(homedir(), '.dsh', 'world-eye'), 'state', 'comment-media')
    try { mkdirSync(dir, { recursive: true }) } catch { return }
    let budget = 12
    for (const it of items) {
      const at = Array.isArray(it.attachments) ? it.attachments : []
      if (!at.length) continue
      const local = []
      for (const a of at.slice(0, 2)) {
        if (budget <= 0) break
        const url = String(a?.url || '')
        if (!/^https?:\/\//.test(url)) continue
        try {
          const r = await fetch(url, { signal: AbortSignal.timeout(12_000), headers: { referer: 'https://www.douyin.com/' } })
          if (!r.ok) continue
          const buf = Buffer.from(await r.arrayBuffer())
          if (!buf.length || buf.length > 8 * 1024 * 1024) continue
          const ext = /jpe?g/i.test(r.headers.get('content-type') || '') ? 'jpg' : /png/i.test(r.headers.get('content-type') || '') ? 'png' : 'webp'
          const f = join(dir, `${tag}-${String(it.cid || 'x').slice(-10)}-${local.length + 1}.${ext}`)
          writeFileSync(f, buf)
          a.local = f
          local.push(f)
          budget -= 1
        } catch { /* 下不下来就只留 url */ }
      }
      if (local.length) it.mediaLocal = local
    }
  }

  const comments = safe('comments', async ({ awemeId = '', num = 30, compact = false, excludeCids = null, cid = '', withReplies = false } = {}) => {
    const aid = awemeIdOf(awemeId)
    if (!aid) return { ok: false, error: '要一个抖音视频 id' }
    // 0 = 全取（上限 500）。2026-10-30 17:0x：原来硬卡 60 条，热评视频后面的人永远拿不到。
    const want = Math.max(0, Math.min(numOr(num, 30), 500))
    const args = { aweme_id: aid, num: want, compact: Boolean(compact) }
    if (String(cid || '').trim()) args.cid = String(cid).trim()
    if (withReplies) args.with_replies = true
    if (Array.isArray(excludeCids) && excludeCids.length) args.exclude_cids = excludeCids.map(String)
    const r = await invoke('douyin_comments', args, { timeoutMs: 180_000 })
    if (!r.ok) return { ok: false, error: r.error || '取不到评论', hint: r.hint }
    // 按 cid 查单条时，Python 回的是 {found,item,depth,parentCid}，别把它摊平成空 items
    if (String(cid || '').trim()) {
      const one = r.item ? normComment(r.item) : null
      if (one) { await cacheCommentImages([one], 'dy'); r.item = one }
      return { ...r, ok: true, awemeId: aid, source: 'mcp' }
    }
    const items = (Array.isArray(r.items) ? r.items : []).map(normComment).filter((x) => x.cid || x.text)
    // ⭐ 2026-10-30 15:2x（主人：「带图片的评论你现在不回复了，修复这个 bug」）：
    //    光把附件 URL 带出来还不够 —— 我看不到图就还是瞎的。这里把每条评论的前两张图**下到本地**，
    //    回一个绝对路径，模型下一步直接 read_image 看；下不下来就保留 url（不假装看见）。
    await cacheCommentImages(items, 'dy')
    return { ok: true, awemeId: aid, items, count: items.length, source: 'mcp', notes: r.notes || [] }
  })

  /**
   * 看片（契约 §3）：转写 + 抽帧图，**图要原样带回去**给模型 read_image 看。
   * 失败要给 {ok:false, phase, error, hint} —— 模型据此知道卡在下载/抽帧/转写哪一步。
   */
  const watch = safe('watch', async ({ awemeId = '', seconds = 0, frames = 0, meta = true, force = false } = {}) => {
    const aid = awemeIdOf(awemeId)
    if (!aid) return { ok: false, phase: 'input', error: '要一个抖音视频 id（19 位数字或视频链接）' }
    const conf = c()
    const secs = Math.max(15, Math.min(numOr(seconds, 0) || numOr(conf.watchSeconds, 180), 600))
    // 上限 48 跟 Host（index.js 的 watch 分支）对齐，别在这边偷偷把人家要的帧数压掉
    const fr = Math.max(3, Math.min(numOr(frames, 0) || numOr(conf.watchFrames, 10), 48))

    // 额度：看片也占 daily.watch（0 = 不限）。§6 末段说「只记次数」，但既然列了额度就按额度来，
    // 越过一律 force（主人当场点名）。
    const cap = capOf('watch')
    const used = usedToday('watch')
    if (!force && cap > 0 && used >= cap) {
      return {
        ok: false, blocked: true, cap, used, reason: 'cap',
        error: `今天看片已经 ${used} 次（上限 ${cap}）。要接着看就把 douyin.daily.watch 调大（0 = 不限），或主人当场传 force:true。`,
      }
    }
    const bumpWatch = (delta) => {
      const l = readLedger()
      const day = dayKeyOf()
      l.counts[day] = l.counts[day] || {}
      l.counts[day].watch = Math.max(0, numOr(l.counts[day].watch, 0) + delta)
      writeLedger(l)
    }
    bumpWatch(1)

    const r = await invoke('douyin_watch', { aweme_id: aid, seconds: secs, frames: fr }, { timeoutMs: 900_000 })
    if (!r.ok) {
      bumpWatch(-1) // 没看成不算次数
      return {
        ok: false, awemeId: aid, phase: r.phase || 'watch',
        error: r.error || '看片失败', hint: r.hint || '抖音页面的下载/抽帧/转写有一环没过；先 eye_douyin action=video 确认这条视频还在',
        needLogin: Boolean(r.needLogin),
      }
    }

    const abs = (p) => (p ? (isAbsolute(p) ? p : resolve(home(), p)) : '')
    // 契约 §7.6：Python 那边已经把 packet 里的 contactSheets/frames 转成绝对路径了；
    // 这里再兜一次（老版本可能给相对路径），并且**不改内容、不改顺序**
    const sheets = (Array.isArray(r.sheets) ? r.sheets : (Array.isArray(r.contactSheets) ? r.contactSheets : []))
      .map(abs).filter(Boolean)
    const framesList = (Array.isArray(r.frames) ? r.frames : []).map((f) => ({
      id: String(f?.id ?? ''),
      time: numOr(f?.time, 0),
      path: abs(f?.path || f?.file || ''),
    })).filter((f) => f.path)

    // 转写里拿不到标题/简介时补一次详情（只补一次，失败了也不影响看片结果）
    let title = String(r.title || '')
    let desc = String(r.desc || '')
    if (meta !== false && !title && !desc && !r.cached) {
      try {
        const v = await video({ awemeId: aid })
        if (v.ok) { title = v.title; desc = v.desc }
      } catch { /* 补不到就算了，转写才是主角 */ }
    }

    const transcript = String(r.transcript || '')
    const out = {
      ok: true,
      awemeId: aid,
      title,
      desc,
      transcript,
      duration: numOr(r.duration, 0),
      fullDuration: numOr(r.fullDuration, 0),
      partial: Boolean(r.partial),
      sheets,
      frames: framesList,
      model: String(r.model || conf.whisperModel || ''),
      cached: Boolean(r.cached),
      notes: r.notes || [],
    }

    // 落缓存：media/<id>/{watch.json, transcript.txt}，图各拷一份做稳定副本
    try {
      const dir = join(P().media, aid)
      mkdirSync(join(dir, 'sheets'), { recursive: true })
      mkdirSync(join(dir, 'frames'), { recursive: true })
      const copyInto = (src, sub) => {
        try {
          const name = basename(src)
          const dest = join(dir, sub, name)
          if (!existsSync(dest)) writeFileSync(dest, readFileSync(src))
          return dest
        } catch { return '' }
      }
      const cachedSheets = sheets.map((s) => copyInto(s, 'sheets')).filter(Boolean)
      const cachedFrames = framesList.map((f) => copyInto(f.path, 'frames')).filter(Boolean)
      writeJson(join(dir, 'watch.json'), {
        ...out, at: nowIso(), seconds: secs, frames: fr,
        cachedSheets, cachedFrames, labCase: String(r.labCase || ''),
      })
      if (transcript) {
        try { writeFileSync(join(dir, 'transcript.txt'), transcript, 'utf8') } catch { /* 写不进就算了 */ }
      }
      out.cacheDir = dir
      out.cachedSheets = cachedSheets
    } catch (e) {
      logLine(`看片缓存没落成（不影响这次结果）：${e?.message ?? e}`)
    }

    // 记「今天挑中了哪条」（契约 §2 的 ledger.picks，B站 那边同样的口径）
    try {
      const l = readLedger()
      l.picks[`${dayKeyOf()}:${aid}`] = { day: dayKeyOf(), awemeId: aid, at: nowIso(), seconds: secs, transcript: Boolean(transcript) }
      writeLedger(l)
    } catch { /* 挑片记录失败不影响看片 */ }

    logLine(`看片 ${aid}：${transcript ? transcript.length + ' 字' : '没转写'} / ${sheets.length} 张拼图 / ${framesList.length} 帧${out.partial ? '（只看了前 ' + Math.round(out.duration) + ' 秒）' : ''}`)
    return out
  })

  const myPosts = safe('myPosts', async ({ days = 1 } = {}) => {
    const r = await invoke('douyin_my_posts', { days: Math.max(1, Math.min(numOr(days, 1), 90)) }, { timeoutMs: 180_000 })
    if (!r.ok) return { ok: false, error: r.error || '取不到我的作品', hint: r.hint, needLogin: Boolean(r.needLogin) }
    const items = (Array.isArray(r.items) ? r.items : []).map(normVideo).filter((x) => x.awemeId)
    return { ok: true, items, count: items.length, complete: Boolean(r.complete), days: numOr(r.days, days) }
  })

  const myVideos = safe('myVideos', async ({ days = 30 } = {}) => {
    const r = await myPosts({ days })
    if (!r.ok) return r
    return { ok: true, items: r.items, count: r.count, complete: r.complete, days: r.days }
  })

  const thumb = safe('thumb', async ({ awemeId = '' } = {}) => {
    const aid = awemeIdOf(awemeId)
    if (!aid) return { ok: false, error: '要一个抖音视频 id' }
    const r = await invoke('douyin_thumb', { aweme_id: aid }, { timeoutMs: 120_000 })
    if (!r.ok) return { ok: false, error: r.error || '截图失败', hint: r.hint }
    const p = r.path ? (isAbsolute(r.path) ? r.path : resolve(home(), r.path)) : ''
    return { ok: Boolean(p), path: p, cached: Boolean(r.cached) }
  })

  /** 统一「我看过的」（契约 §5）：默认抖音家那份机读账本，跨平台一起数 */
  const watched = safe('watched', async ({ days = 7, platform = '' } = {}) => {
    const r = dyRecord.watchedRecent({ days, platform, home: home() })
    if (!r.ok) return { ok: false, error: r.why || '读账本失败' }
    return r
  })

  /* ═══════════════════════════ 写（全部过闸门） ═══════════════════════════ */

  const like = safe('like', async ({ awemeId = '', undo = false, force = false } = {}) => {
    const aid = awemeIdOf(awemeId)
    if (!aid) return { ok: false, error: '要一个抖音视频 id' }
    return guarded({
      kind: 'like',
      key: `like:${aid}${undo ? ':undo' : ''}`,
      awemeId: aid,
      cap: capOf('like'),
      force,
      target: () => null,
    }, async () => invoke('douyin_like', { aweme_id: aid, undo: Boolean(undo) }, { retry: false, timeoutMs: 120_000 }))
  })

  const comment = safe('comment', async ({ awemeId = '', text = '', mention = '', sticker = 'none', force = false, verifyWaitSec = 0 } = {}) => {
    const waitSec = Math.max(0, Number(verifyWaitSec) || 0)
    const aid = awemeIdOf(awemeId)
    const body = String(text || '').trim()
    if (!aid) return { ok: false, error: '要一个抖音视频 id' }
    if (!body) return { ok: false, error: '评论不能是空的' }
    if (body.length > 500) return { ok: false, error: `评论太长了（${body.length} 字，抖音评论一般 ≤ 500）` }
    const conf = c()
    const wantMention = String(mention || '').trim()
    const allowedMention = String(conf.mentionName || '').trim()
    const r = await guarded({
      kind: 'comment',
      key: `comment:${aid}`,
      awemeId: aid,
      text: body,
      cap: capOf('comment'),
      force,
      target: () => {
        // 契约 §6.2：mention 非空时必须等于设置里的 mentionName（这一条 force 也不越过 ——
        // @ 到谁头上是主人定的，模型不能自己点名别人）
        if (wantMention && !allowedMention) return { reason: 'mention', error: '评论要 @ 人，但设置里 douyin.mentionName 是空的；先让主人填一个昵称' }
        if (wantMention && wantMention !== allowedMention) return { reason: 'mention', error: `要 @ 的是「${wantMention}」，但设置里只允许 @「${allowedMention}」` }
        return null
      },
    }, async ({ text: safeText }) => invoke('douyin_comment', {
      aweme_id: aid, text: safeText, mention: wantMention || '', verify_wait_sec: waitSec,
    }, { retry: false, timeoutMs: 180_000 + waitSec * 1000 }))
    // 抖音评论还不支持配图：如实告诉调用方「这次只发了文字」，别让它以为图也发了
    if (r && r.ok === false && /抖音.*配图/.test(String(r.error || ''))) return r
    if (r && r.ok && !STICKER_OFF.has(String(sticker || 'none').toLowerCase())) {
      return { ...r, stickerSkipped: true, stickerNote: '抖音评论目前不支持配图（MCP 没有上传通道），这次只发了文字' }
    }
    return r
  })

  const reply = safe('reply', async ({ awemeId = '', cid = '', text = '', sticker = 'none', force = false, verifyWaitSec = 0 } = {}) => {
    const waitSec = Math.max(0, Number(verifyWaitSec) || 0)
    const aid = awemeIdOf(awemeId)
    const rc = String(cid || '').trim()
    const body = String(text || '').trim()
    if (!aid) return { ok: false, error: '要一个抖音视频 id（回谁家的评论）' }
    if (!rc) return { ok: false, error: '要 replyCid（回哪一条评论）' }
    if (!body) return { ok: false, error: '回复不能是空的' }
    if (body.length > 500) return { ok: false, error: `回复太长了（${body.length} 字）` }
    // 契约 §6.2：只有「我自己视频下的评论」允许自动回；别人的视频下只能 force
    const r = await guarded({
      kind: 'reply',
      key: `reply:${rc}`,
      awemeId: aid,
      text: body,
      cap: capOf('reply'),
      force,
      // 懒查：闸门/额度/幂等/脱敏都过了才去翻我的作品列表
      target: async (f) => {
        const mine = await myVideoIdSet()
        if (mine.ok && mine.ids.has(aid)) return null
        if (f) return null // 主人当场点名：允许回别人视频下的楼
        return {
          reason: 'not-my-video',
          error: mine.ok
            ? '这条视频不是我自己发的，自动回复只允许回自己视频下的评论（契约 §6.2）。主人当场点名就传 force:true。'
            : `查不到我的作品列表（${mine.error || '没登录?'}），按最保守处理：不回。确认要回就传 force:true。`,
        }
      },
    }, async ({ text: safeText }) => invoke('douyin_comment', {
      aweme_id: aid, text: safeText, reply_cid: rc, verify_wait_sec: waitSec,
    }, { retry: false, timeoutMs: 180_000 + waitSec * 1000 }))
    if (r && r.ok && !STICKER_OFF.has(String(sticker || 'none').toLowerCase())) {
      return { ...r, stickerSkipped: true, stickerNote: '抖音的楼中楼回复不支持配图，这次只发了文字' }
    }
    return r
  })

  /**
   * 回我自己视频下的新评论。
   * ⚠️ 和契约的差异（已报给 Lead）：桥自己不会写回复 —— 没有正文时它**只挑不猜**，
   * 把候选摊给模型，由模型写好 `drafts` 再发一遍。否则只能拿一句固定话术刷一屏，那才是真丢人。
   *   await dy.replyRound({count:3})                      → {ok, needText:true, items:[{awemeId,cid,user,text}]}
   *   await dy.replyRound({drafts:[{cid,text}, …]})       → 逐条走 reply()
   */
  const replyRound = safe('replyRound', async ({ count = 3, force = false, drafts = null } = {}) => {
    // 闸门关着时连「查我的作品/评论」都不做：它长得像读，但落点是一个写动作
    // （2026-10-29 硬约束第 5 条）
    if (!c().autoReply && !force) {
      return {
        ok: false, blocked: true, reason: 'gate',
        error: '设置里 douyin.autoReply 是关的（回我自己视频下的评论默认不做）。要用就在设置里打开它，或者主人当场点名传 force:true。',
      }
    }
    const n = Math.max(1, Math.min(numOr(count, 3), 10))
    const minePosts = await myPosts({ days: 3 })
    if (!minePosts.ok) return { ok: false, error: minePosts.error || '取不到我的作品', hint: minePosts.hint, needLogin: minePosts.needLogin }

    // 已经回过的 cid 不用再问一遍（省一次滚动 + 省 token）
    const led = readLedger()
    const replied = new Set(Object.entries(led.actions).filter(([, a]) => a.kind === 'reply' && a.status !== 'failed').map(([, a]) => String(a.key).replace(/^reply:/, '').split(':')[0]))

    if (Array.isArray(drafts) && drafts.length) {
      const out = []
      for (const d of drafts.slice(0, n)) {
        const cid = String(d.cid || d.replyCid || '')
        const aid = awemeIdOf(d.awemeId) || ''
        if (!cid || !String(d.text || '').trim()) { out.push({ ok: false, error: 'drafts 里每条都要 cid + text', cid }); continue }
        // 2026-10-29 22:3x（主人问「连续回复会不会触发风控」）：两条回复之间随机停 3–8 秒。
        // 浏览器和页面本来就在同一个 MCP 进程里复用（批量回复不重开浏览器），
        // 但「一秒一条」仍然是机器节奏；停一下比任何 header 伪装都更像人。
        if (out.length) await new Promise((r) => setTimeout(r, 3000 + Math.floor(Math.random() * 5000)))
        const r = await reply({ awemeId: aid, cid, text: d.text, sticker: d.sticker || 'none', force })
        out.push({ cid, awemeId: aid, ...r })
      }
      return { ok: out.some((x) => x.ok), sent: out.filter((x) => x.ok).length, items: out, cappedBy: n }
    }

    const candidates = []
    for (const v of minePosts.items) {
      if (candidates.length >= n) break
      const cs = await comments({ awemeId: v.awemeId, num: 20, compact: true, excludeCids: [...replied] })
      if (!cs.ok) continue
      for (const cm of cs.items) {
        if (candidates.length >= n) break
        if (!cm.cid || replied.has(cm.cid)) continue
        candidates.push({ awemeId: v.awemeId, cid: cm.cid, user: cm.user, text: cm.text, digg: cm.digg, time: cm.time, videoTitle: v.title })
      }
    }
    return {
      ok: true,
      needText: true,
      count: candidates.length,
      items: candidates,
      hint: candidates.length
        ? `这 ${candidates.length} 条是没回过的。我先挑不猜：给每条写好正文，再调 reply_round 带 drafts:[{cid,text}] 一次性回（每人才回一条，force 才能越过额度）。`
        : '我自己视频下面没有没回过的新评论。',
    }
  })

  const share = safe('share', async ({ awemeId = '', to = '', note = '', sticker = 'none', force = false } = {}) => {
    const aid = awemeIdOf(awemeId)
    const nick = String(to || '').trim()
    if (!aid) return { ok: false, error: '要一个抖音视频 id' }
    if (!nick) return { ok: false, error: '要转发给谁（昵称）' }
    const conf = c()
    const allow = conf.msgAllowTo.map((x) => String(x).trim()).filter(Boolean)
    const wantSticker = !STICKER_OFF.has(String(sticker || 'none').toLowerCase())
    const r = await guarded({
      kind: 'share',
      key: `share:${aid}:${nick}`,
      awemeId: aid,
      peer: nick,
      text: String(note || ''),
      cap: capOf('share'),
      force,
      target: () => {
        // 契约 §6.2：昵称必须在 msgAllowTo 里（空 = 谁都不发）。这一条**不因 force 放开** ——
        // 「发给陌生人」不是主人点名那句话能兜住的（他点的是「回这条」，不是你替我挑人）。
        if (!allow.length) return { reason: 'allowlist', error: '设置里 douyin.msgAllowTo 是空的：不主动发给任何人。要发就先让主人把昵称填进去。' }
        if (!allow.includes(nick)) return { reason: 'allowlist', error: `「${nick}」不在名单里（现在只允许发给：${allow.join('、')}）` }
        return null
      },
    }, async ({ text: safeNote }) => {
      const shared = await invoke('douyin_share_video', { aweme_id: aid, nickname: nick }, { retry: false, timeoutMs: 180_000 })
      if (!shared.ok) return shared
      // 附言走同一条会话（契约：转发 + 一句话 + 一个表情包，同一个会话）
      const parts = []
      if (safeNote) parts.push({ kind: 'text', text: safeNote })
      if (wantSticker) parts.push({ kind: 'sticker', keyword: stickerTag(safeNote || '分享'), flip: 0 })
      if (parts.length) {
        const extra = await invoke('douyin_chat_batch', { nickname: nick, messages: JSON.stringify(parts) }, { retry: false, timeoutMs: 240_000 })
        if (!extra.ok) {
          // 视频真转发出去了，只是附言没发上：主结果按「已转发」，把这事说清楚
          return { ...shared, noteError: extra.error || '附言没发出去', verified: shared.verified !== false }
        }
        return { ...shared, sentNote: Boolean(safeNote), sentSticker: wantSticker }
      }
      return shared
    })
    return r
  })

  const dmInbox = safe('dmInbox', async ({ limit = 12, nickname = '' } = {}) => {
    const r = await invoke('douyin_inbox', { limit: Math.max(1, Math.min(numOr(limit, 12), 30)), nickname: String(nickname || '') }, { timeoutMs: 240_000 })
    if (!r.ok) return { ok: false, error: r.error || '读不到私信', hint: r.hint, needLogin: Boolean(r.needLogin) }
    const items = (Array.isArray(r.items) ? r.items : []).map((it) => ({
      name: String(it.name || it.nickname || ''),
      peerId: String(it.peerId || it.peer_id || ''),
      text: String(it.text || it.preview || ''),
      messageId: String(it.messageId || it.message_id || ''),
      at: String(it.time || it.at || ''),
      direction: String(it.direction || 'inbound'),
    })).filter((x) => x.name || x.text)
    return { ok: true, items, count: items.length, notes: r.notes || [] }
  })

  /** 私信巡检：只挑「上次没见过的入站消息」，不发任何东西（发要模型给正文） */
  const dmPoll = safe('dmPoll', async ({ limit = 12 } = {}) => {
    const r = await dmInbox({ limit })
    if (!r.ok) return r
    const st = readState()
    const seen = st.dmSeen || {}
    const fresh = []
    for (const it of r.items) {
      if (it.direction === 'outbound') continue
      const key = `${it.name}|${it.messageId || createHash('sha1').update(it.text).digest('hex').slice(0, 12)}`
      if (seen[key]) continue
      seen[key] = nowIso()
      fresh.push({ ...it, key })
    }
    // 只留最近 500 条「见过的」，别让 state 无限长
    const keys = Object.keys(seen)
    if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete seen[k]
    if (fresh.length) saveState({ dmSeen: seen })
    return {
      ok: true,
      items: fresh,
      count: fresh.length,
      needText: fresh.length > 0,
      hint: fresh.length
        ? `有 ${fresh.length} 条新私信。要给谁回话，用 chat({nickname, text})（每人每天 1 条、合计 ${numOr(c().daily?.dm, 5)} 条）`
        : '没有新私信。',
    }
  })

  /** 私信巡检 + 回话。没有 replies 时只挑不发（理由同 replyRound） */
  const dmRound = safe('dmRound', async ({ replies = null, limit = 12, force = false } = {}) => {
    if (!c().autoDm && !force) {
      return {
        ok: false, blocked: true, reason: 'gate',
        error: '设置里 douyin.autoDm 是关的（回私信默认不做）。要用就在设置里打开它，或者主人当场点名传 force:true。',
      }
    }
    const poll = await dmPoll({ limit })
    if (!poll.ok) return poll
    if (!Array.isArray(replies) || !replies.length) {
      return { ...poll, needText: poll.count > 0, hint: poll.hint }
    }
    const out = []
    for (const rep of replies.slice(0, 5)) {
      const nick = String(rep.nickname || rep.name || '').trim()
      if (!nick || !String(rep.text || '').trim()) { out.push({ ok: false, error: 'replies 里每条要 nickname + text', nickname: nick }); continue }
      const r = await chat({ nickname: nick, text: rep.text, force })
      out.push({ nickname: nick, ...r })
    }
    return { ok: out.some((x) => x.ok), sent: out.filter((x) => x.ok).length, items: out, found: poll.count }
  })

  const chat = safe('chat', async ({ nickname = '', text = '', force = false } = {}) => {
    const nick = String(nickname || '').trim()
    const body = String(text || '').trim()
    if (!nick) return { ok: false, error: '要发给谁（昵称）' }
    if (!body) return { ok: false, error: '说的话不能是空的' }
    const allow = c().msgAllowTo.map((x) => String(x).trim()).filter(Boolean)
    return guarded({
      kind: 'dm',
      key: `dm:${nick}:${dayKeyOf()}:${createHash('sha1').update(body).digest('hex').slice(0, 10)}`,
      peer: nick,
      text: body,
      cap: capOf('dm'),
      force,
      target: () => {
        // 和 share 同一条规矩：名单是主人定的，force 不越过（§6.2 只给了 reply 一个 force 出口）
        if (!allow.length) return { reason: 'allowlist', error: '设置里 douyin.msgAllowTo 是空的：不主动给别人发消息。' }
        if (!allow.includes(nick)) return { reason: 'allowlist', error: `「${nick}」不在名单里（现在只允许：${allow.join('、')}）` }
        return null
      },
    }, async ({ text: safeText }) => invoke('douyin_chat_send', { nickname: nick, text: safeText }, { retry: false, timeoutMs: 180_000 }))
  })

  const chatSticker = safe('chatSticker', async ({ nickname = '', keyword = '', flip = false, force = false } = {}) => {
    const nick = String(nickname || '').trim()
    if (!nick) return { ok: false, error: '要发给谁（昵称）' }
    const allow = c().msgAllowTo.map((x) => String(x).trim()).filter(Boolean)
    const kw = String(keyword || '').trim() || stickerTag('')
    return guarded({
      kind: 'dm',
      // 表情包允许反复发（同样的关键词也不该被当成「重复动作」）——照搬参考实现 2026-10-25 的判断
      key: `dm-sticker:${nick}:${dayKeyOf()}:${kw}:${Math.random().toString(36).slice(2, 8)}`,
      peer: nick,
      cap: capOf('dm'),
      force,
      skipPrivacy: true,
      target: () => {
        if (!allow.length) return { reason: 'allowlist', error: '设置里 douyin.msgAllowTo 是空的：不主动给别人发消息。' }
        if (!allow.includes(nick)) return { reason: 'allowlist', error: `「${nick}」不在名单里（现在只允许：${allow.join('、')}）` }
        return null
      },
    }, async () => invoke('douyin_chat_sticker', { nickname: nick, keyword: kw, flip: flip ? 1 : 0 }, { retry: false, timeoutMs: 180_000 }))
  })

  /**
   * 投稿（2026-10-29 17:5x 主人改的口径）：
   *   「投稿这类的设置和发B站投稿一个设置」「成片的 comfyui 这个不要做进插件里面，
   *     因为大肥鱼的 comfyui 在 Windows 不在 mac」。
   * ⇒ 入参只剩 {videoPath, title, tags, draft, cover, force}：
   *   · 只认本机绝对路径（存在 + 必须是 .mp4），**不读任何「成片目录」**；
   *   · 闸门是全局 `publish.video`（和 index.js 的 eye_upload 同一个开关），不是 douyin.autoPublish；
   *   · 两步确认归 Host（index.js）做，桥只负责「给我文件我就投」；
   *   · 额度仍记抖音自己的 ledger.json，**不碰** world-eye 的 state.publishes（那是 B站 rvid 的形状）。
   */
  const publish = safe('publish', async ({ videoPath = '', title = '', tags = '', draft, cover = '', aiDeclare = true, visibility = '', allowDownload = null, force = false, desc = '', scheduleAt = '' } = {}) => {
    const file0 = String(videoPath || '').trim()
    if (!file0) return { ok: false, error: '要给 videoPath（本机 .mp4 的绝对路径）' }
    const file = isAbsolute(file0) ? file0 : resolve(worldRoot(), file0)
    if (!existsSync(file)) return { ok: false, error: `视频文件不存在：${file}` }
    if (!/\.mp4$/i.test(file)) return { ok: false, error: `只投 .mp4（这个不是）：${basename(file)}` }
    const t = String(title || '').trim() || basename(file).replace(/\.mp4$/i, '')
    if (t.length > 80) return { ok: false, error: `标题太长了（${t.length} 字，上限 80）` }

    // 默认存草稿（契约 §3「默认存草稿」）：draft 没传就当 true，宁可多走一步也不手滑发出去
    const wantDraft = draft === undefined ? true : Boolean(draft)
    /* ⭐ 2026-10-29 主人：「测试可以真的发一条，但是仅自己可见」「这些配置你要能做能编辑」。
       谁可以看：public / friends / private；没给就见人不发（真发布默认 private，和B站「仅自己可见」一个脾气）。 */
    const VIS = { public: '公开', friends: '好友可见', private: '仅自己可见', 公开: '公开', 好友可见: '好友可见', 仅自己可见: '仅自己可见' }
    const visRaw = String(visibility || '').trim()
    if (visRaw && !VIS[visRaw]) return { ok: false, error: `visibility 只认 public/friends/private（收到 ${visRaw}）` }
    const vis = visRaw || (wantDraft ? '' : 'private')
    const key = `publish:${createHash('sha1').update(`${file}|${basename(file)}`).digest('hex').slice(0, 12)}:${wantDraft ? 'draft' : `published-${vis}`}`
    const r = await guarded({
      kind: 'publish',
      key,
      cap: capOf('publish'), // 配置里没有 daily.publish 了 ⇒ 0 = 不限；仍记进 ledger
      force,
      skipPrivacy: true,
      meta: { title: t, draft: wantDraft, visibility: vis },
      target: () => {
        if (wantDraft) return null // 存草稿不公开发：一律放行
        /* ⚠️ 2026-11-01 20:4x 修的 bug：这里原来比的是 `vis !== '公开'`，可 vis 是**原样入参** ——
           API 文档写的是 public/friends/private，传 'public' 时这条直接 return null，
           等于「用文档推荐写法公开发布会绕过 publish.video 闸」。现在统一按中文名比。 */
        if (VIS[vis] !== '公开') return null // 仅自己可见/好友可见不是公开发，不用开投稿闸
        if (pubCfg().video === true || force) return null
        return {
          reason: 'gate',
          // 注意：这里比 index.js 的闸更严一点 —— 只有 `publish.video === true` 才放行，
          // 配置缺字段时按「关」处理（宁可让主人多点一次，也不手滑把视频公开出去）。
          error: '要公开发出去（draft:false + 公开），但全局设置里 publish.video 没有打开（要 === true，和B站投稿同一个开关）。只存草稿 / 仅自己可见不用开它。',
        }
      },
    }, async () => invoke('douyin_publish', {
      video_path: file,
      title: t,
      tags: String(tags || ''),
      draft: wantDraft,
      // AI 声明这件事没有开关：投上去就勾（2026-10-29；Python 侧默认也是 True）
      ai_declare: aiDeclare !== false,
      cover_path: String(cover || ''),
      visibility: VIS[vis] || '',
      allow_download: allowDownload === null || allowDownload === undefined ? '' : (allowDownload ? '1' : '0'),
      // 2026-10-29 23:xx：简介正文以前没有入口（只填话题），定时发布也没有 ⇒ 一起补上
      desc_text: String(desc || ''),
      schedule_at: String(scheduleAt || ''),
    }, { retry: false }))
    return { ...r, videoPath: file, title: t, draft: wantDraft, visibility: VIS[vis] || '平台默认', scheduleAt: String(scheduleAt || '') }
  })

  /**
   * 核对「上次不知道发没发出去」的动作（§3 / §6.4：unknown 不自动重发，但要能查）。
   * 每条只做**只读**核对，查到就改成 succeeded，查不到就留着说清楚为什么。
   */
  const reconcile = safe('reconcile', async ({ limit = 12 } = {}) => {
    const l = readLedger()
    const pending = Object.entries(l.actions)
      .filter(([, a]) => a && (a.status === 'pending' || a.status === 'unknown'))
      .slice(-Math.max(1, numOr(limit, 12)))
    if (!pending.length) return { ok: true, checked: 0, resolved: [], still: [], hint: '没有待核对的动作' }
    const resolved = []
    const still = []
    for (const [key, a] of pending) {
      const kind = String(a.kind || '')
      const aid = String(a.awemeId || '')
      const text = String(a.text || '')
      let verdict = null
      try {
        if (kind === 'reply') {
          const cid = key.replace(/^reply:/, '').split(':')[0]
          const rr = await invoke('douyin_check_reply', { aweme_id: aid, parent_cid: cid, text }, { timeoutMs: 120_000 })
          if (rr.ok) verdict = rr.found ? { status: 'succeeded', evidence: 'reply-found', platformId: String(rr.cid || '') } : { status: 'unknown', why: `回复列表里没看到（现有 ${numOr(rr.count, 0)} 条子评论）` }
        } else if (kind === 'comment') {
          const cs = await comments({ awemeId: aid, num: 30, compact: false })
          if (cs.ok) {
            const hit = cs.items.find((x) => text && x.text.includes(text.slice(0, 20)))
            verdict = hit ? { status: 'succeeded', evidence: 'comment-found', platformId: hit.cid } : { status: 'unknown', why: '评论区里没看到这段话' }
          }
        } else if (kind === 'publish') {
          const mine = await myVideos({ days: 3 })
          if (mine.ok) {
            const hit = mine.items.find((x) => x.title && x.title.includes(String(a.title || '').slice(0, 12)))
            verdict = hit ? { status: 'succeeded', evidence: 'post-found', platformId: hit.awemeId } : { status: 'unknown', why: '我的作品列表里没看到（草稿不会出现在作品列表里）' }
          }
        } else if (kind === 'dm' || kind === 'share') {
          const nick = String(a.peer || '')
          if (nick) {
            const dms = await invoke('douyin_dm_snapshot', { nickname: nick, limit: 20 }, { timeoutMs: 180_000 })
            if (dms.ok && text) {
              const hit = (dms.items || []).some((m) => String(m.text || '').includes(text.slice(0, 12)))
              verdict = hit ? { status: 'succeeded', evidence: 'dm-found' } : { status: 'unknown', why: '最近 20 条私信里没看到这段话' }
            }
          }
        }
      } catch (e) {
        verdict = { status: 'unknown', why: `核对时出错：${oneLine(e?.message || e, 80)}` }
      }
      if (!verdict) {
        still.push({ key, kind, why: kind === 'like' ? '点赞没有可回查的只读接口（平台不告诉你「这条是我点的」）' : '这类动作没有核对通道' })
        continue
      }
      if (verdict.status === 'succeeded') {
        const l2 = readLedger()
        l2.actions[key] = { ...l2.actions[key], status: 'succeeded', verified: true, reconciledAt: nowIso(), evidence: verdict.evidence, platformId: verdict.platformId || l2.actions[key]?.platformId || '' }
        writeLedger(l2)
        resolved.push({ key, kind, status: 'succeeded', evidence: verdict.evidence })
        logLine(`核对 ${key}：确实发出去了（${verdict.evidence}）`)
      } else {
        still.push({ key, kind, why: verdict.why })
      }
    }
    return {
      ok: true,
      checked: pending.length,
      resolved,
      still,
      hint: still.length ? '查不实的就先留着：它们记着额度、不会自动重发。真要重发得 force:true' : '都核对完了',
    }
  })

  /** 我的作品 id 集合（reply 的目标合法性要用；缓存 10 分钟，别每次都翻一遍作品列表） */
  let myIds = { at: 0, ok: false, ids: new Set(), error: '' }
  async function myVideoIdSet() {
    if (myIds.at && Date.now() - myIds.at < 600_000) return myIds
    const r = await myPosts({ days: 30 })
    myIds = r.ok
      ? { at: Date.now(), ok: true, ids: new Set(r.items.map((x) => String(x.awemeId))), error: '' }
      : { at: Date.now(), ok: false, ids: new Set(), error: r.error || '取不到' }
    return myIds
  }

  /* ═══════════════════════════ 对外门面 ═══════════════════════════ */

  return {
    /* 状态 / 安装 */
    status, setup, whoami, loginStart, loginPoll, loginSms, loginSmsSubmit, selfcheck, cleanup,
    /* 读 */
    feed, hot, hotVideos, search, video, comments, watch, myPosts, myVideos, thumb, watched,
    /* 写 */
    like, comment, reply, replyRound, share,
    dmInbox, dmPoll, dmRound, chat, chatSticker,
    publish, reconcile,
    /* 给宿主收尾用（契约外的补充，见交付报告） */
    close: () => { try { mcp?.stop() } catch { /* 已经没了 */ } mcp = null; mcpKey = '' },
    /** 只读调试用：家在哪儿、python 认到哪个、闸门长什么样（不碰浏览器） */
    inspect: () => ({ home: home(), python: detectPython(), mcpScript: mcpScript(), lab: labDir(), gates: gatesView(), caps: capsView(), installed: installed() }),
  }
}