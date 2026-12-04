#!/usr/bin/env node
/**
 * door-thinking-card.mjs —— 门房干活时，把思维链直播到飞书一张卡片上
 * ============================================================================
 * 主人 2026-10-30 18:11：「门房能用飞书卡片展示思维链，和IM那个接口一样。
 *                          然后我插话也能继续看到思维链。」
 *
 * 做法（不碰宿主、不另开一套）：
 *   门房每一班的内核输出都写进 ~/.dsh/world-eye-door/logs/door-<ts>.log，
 *   里面的 `dsh: reasoning:` 段就是思维链（2026-10-30 实测，是边想边写的）。
 *   这个脚本跟着那个文件 tail：
 *     ① 开一张 interactive 卡片（在岸 · 正在想）；
 *     ② 每 2.5 秒看有没有新内容，有就把最新一段思考 PATCH 进同一张卡；
 *     ③ 门房进程没了 → 卡片改成「收工」，保留最后一段思考，然后退出。
 *
 * 插话：他发新话时，门房还是同一个会话（door-live 把话塞进当前步骤），
 * 日志继续长 —— 所以同一张卡会一直往下走，这就是「插话也能继续看到思维链」。
 *
 * 用法（door-attendant.mjs 在 spawn 门房后自己拉起来，一般不用手跑）：
 *   node scripts/door-thinking-card.mjs --log <door.log> --pid <门房 pid> --chat <oc_…>
 * ============================================================================
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { basename, join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { sendCard as sendExternalCard, updateCard as updateExternalCard, thinkingCard } from '../lib/feishu-bot.mjs'
import { tideRunMayContainNativeText } from '../lib/host/presence-mailbox.mjs'

const args = process.argv.slice(2)
const arg = (name, def = '') => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : def
}

const LOG = arg('log')
const PID = Number(arg('pid', '0'))
const CHAT = arg('chat')
const CONTEXT = arg('context', join(homedir(), '.dsh', 'world-eye-door', 'context.json'))
const INTERVAL = Math.max(1500, Number(arg('interval', '2500')))
const MAX_MIN = Math.max(1, Number(arg('max-minutes', '90')))
/* 🧭 2026-11-03 14:1x 主人：「如果出海接了主人的单，也要显示思考卡片」。
 *  那天 13:53 门房班已经收工，主人说「继续」，值守把话 steer 进了还在跑的出海会话 ——
 *  于是既没有在岸的卡，出海那边也没有任何卡，主人只看到一句推送，不知道我在想什么。
 *  出海那一轮的内核输出是**追加**到 logs/wake.log 的（alarm-guard 用 'a' 打开这个 fd），
 *  里面同样是 `dsh: reasoning:` 段。所以值守 steer 进去时记下当时 wake.log 的字节数，
 *  这里用 --from 只 tail 这一轮新增的部分；--kind away 把标题换成「潮信 · 出海」。 */
const FROM = Math.max(0, Number(arg('from', '0')) || 0)
const KIND = arg('kind', 'present') === 'away' ? 'away' : 'present'
const SIDE = KIND === 'away' ? '潮信 · 出海' : '潮信 · 在岸'
const TEMPLATE = KIND === 'away' ? 'orange' : 'purple'
const DRY = args.includes('--dry')          // 自测：只解析、打印，不发卡片
const cardWorld = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const cardHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const doorLogs = join(process.env.WORLD_EYE_DOOR || join(cardHome, 'world-eye-door'), 'logs')
const logName = basename(LOG)
const resumeAt = /^resume-present-(\d+)\.log$/.exec(logName)?.[1]
const isPresentRecovery = KIND === 'present' && resumeAt && args.includes('--resume') && Number(resumeAt) === Number(arg('since'))
const expectedDir = KIND === 'away' || isPresentRecovery ? join(cardWorld, 'logs') : doorLogs
const runAt = arg('run-at') ? Number(arg('run-at'))
  : Number(/^door-(\d+)\.log$/.exec(logName)?.[1] ?? (isPresentRecovery ? resumeAt : arg('since')))
const stopForTide = () => {
  if (DRY || !LOG || !CHAT) return
  const native = () => tideRunMayContainNativeText(cardWorld, { kind: KIND, at: runAt })
  if (process.env.WORLD_EYE_TIDE_ATTEMPT || native() ||
      resolve(LOG) !== resolve(expectedDir, logName) ||
      (KIND === 'away' ? logName !== 'wake.log' : !isPresentRecovery && !/^door-\d+\.log$/.test(logName))) process.exit(0)
  try { if (realpathSync(LOG) !== join(realpathSync(expectedDir), logName)) process.exit(0) }
  catch (error) { if (error.code !== 'ENOENT') process.exit(0) }
  // An older native wake could have written into the former shared log.
  // Guard its actual registered process even if a legacy caller omits --run-at.
  try {
    const live = JSON.parse(readFileSync(join(cardWorld, 'state', 'live-session.json'), 'utf8'))
    if (live.pid === PID && live.tideRunAt &&
        tideRunMayContainNativeText(cardWorld, { kind: live.kind, at: live.tideRunAt })) process.exit(0)
  } catch { /* no active legacy-format registration */ }
}
const sendCard = (...args) => { stopForTide(); return sendExternalCard(...args) }
const updateCard = (...args) => { stopForTide(); return updateExternalCard(...args) }
stopForTide()
/* 🧭 2026-11-07 19:4x 主人：「思考卡片卡住了，没看结束也没看到新卡片啊」。
 *  出海这一轮以前只在主人插话时才开卡，自己醒的那轮全程没卡。现在醒来一启动就开一张，
 *  --auto 表示「没人说话、自己醒的」，首帧文案别写成「接住了你的话」。 */
const AUTO = args.includes('--auto')
const RESUME = args.includes('--resume')
const SINCE = Number(arg('since', '0'))

/* 🧭 2026-11-07 20:5x 主人：「我还以为他没结束」「下次在岸别出这个问题」。
   发卡时登记一张 state/cards/<messageId>.json，收到收尾回执才删；
   launchd 的 cards-sweep 每 5 分钟扫一遍：pid 不在了、卡还挂着 → 补「收工了」。
   这样就算本进程被 SIGKILL / 飞书接口抽风，卡也不会永远停在「正在想」。 */
const WORLD = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const CARDS_DIR = join(WORLD, 'state', 'cards')
/* 🧭 2026-11-26 12:1x 主人：「你现在的思考卡片怎么没了」。
 *  卡没死（接口里 12:08 还在更新），是它被压在聊天记录上方：他每说一句，值守先发一张
 *  「收到你…这句了」，我再回一张，两张一叠，旧卡永远停在原位置，越推越远。
 *  改法：他说新话 = 换一张卡贴到最底下（旧卡标灰「换班了」），值守那张回执撤掉。
 *  值守写 state/card-roll.json {at, side}，这里每轮看一眼，比自己猜「什么时候有新话」准。 */
const ROLL_FILE = join(WORLD, 'state', 'card-roll.json')
const registerCard = (id) => {
  if (!id) return
  try {
    mkdirSync(CARDS_DIR, { recursive: true })
    const p = join(CARDS_DIR, `${id}.json`)
    /* 2026-11-13 20:4x：巡检要能分辨「卡活着」和「卡冻住」，靠这里每画一次写 beat；
       重拉时要原样接上同一份日志起点和会话 pid，所以 from/chat 也登记。
       relaunchTries 保留旧值 —— 否则每次重拉都清零，冻住-重拉会无限循环。 */
    let old = {}
    try { old = JSON.parse(readFileSync(p, 'utf8')) || {} } catch { /* 第一次登记 */ }
    writeFileSync(p, JSON.stringify({
      cardId: id, pid: PID, side: SIDE, at: old.at || Date.now(), log: LOG,
      from: FROM, chat: CHAT, context: CONTEXT, resume: RESUME, since: SINCE,
      beat: Date.now(), relaunchTries: Number(old.relaunchTries) || 0,
    }), 'utf8')
  } catch { /* 登记不上不影响卡片本身 */ }
}
const touchCard = (id) => {
  if (!id) return
  try {
    const p = join(CARDS_DIR, `${id}.json`)
    const rec = JSON.parse(readFileSync(p, 'utf8'))
    rec.beat = Date.now()
    writeFileSync(p, JSON.stringify(rec), 'utf8')
  } catch { /* 丢了不要紧，巡检最坏多重拉一次 */ }
}
const unregisterCard = (id) => { try { if (id) unlinkSync(join(CARDS_DIR, `${id}.json`)) } catch { /* ignore */ } }
const DRY_TICKS = Math.max(1, Number(arg('dry-ticks', '3')) || 3)

if (!LOG || (!CHAT && !DRY)) {
  console.error('用法：door-thinking-card.mjs --log <door.log> --chat <oc_…> [--pid N] [--from 字节] [--kind present|away] [--dry]')
  process.exit(2)
}

const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 读日志：拆出「最近一段思考」和「第几步」───────────────────────────── */
const MARK = /^dsh: reasoning:[ \t]*$/m

/** 去掉密钥形状的东西 —— 思维链理论上不该有，但直播出去前再抹一遍 */
const scrub = (s) => String(s || '')
  .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
  .replace(/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{10,}/g, '***token***')
  .replace(/Bearer\s+[A-Za-z0-9._-]{10,}/g, 'Bearer ***')

function parseLog(text) {
  const parts = text.split(MARK)
  // parts[0] 是第一条 reasoning 之前的东西（一般是空）
  const blocks = parts.slice(1).map((b) => b.replace(/^\n+/, ''))
  const cur = blocks.length ? blocks[blocks.length - 1] : ''
  return {
    step: Math.max(1, blocks.length),
    cur: scrub(cur),
    allSteps: blocks.length,
    answer: scrub(parts[0]).trim(),
  }
}

/** 取最后 n 个字符，尽量从行首开始（别把一句话切一半） */
function tailText(s, n = 2400) {
  const t = String(s || '').trim()
  if (t.length <= n) return t
  const cut = t.slice(-n)
  const i = cut.indexOf('\n')
  return `…${i >= 0 && i < cut.length - 1 ? cut.slice(i + 1) : cut}`
}

function alive(pid) {
  if (!pid) return true
  try { process.kill(pid, 0); return true } catch { return false }
}

/* 🧭 2026-11-24 19:1x 事故：门房 18:58 已经 turn/end 并 self-release，但插件里的 LAN 监听
 *  没 unref，进程退不掉；卡片原来的收尾判据只有「pid 没了」，于是冻在「正在想」快 50 分钟，
 *  door-next 也一直等它退出。根因已在 index.js 修（unref），这里再加一道独立判据：
 *  值守的 door-activity.json 写了本 pid active:false、reason:self-release → 这班已经交卷，
 *  不再等进程死亡。只对「在岸」卡生效；出海卡没有这份 activity。 */
function doorReleased() {
  if (KIND !== 'present') return false
  try {
    const a = JSON.parse(readFileSync(join(dirname(CONTEXT), 'door-activity.json'), 'utf8'))
    return Boolean(a && Number(a.pid) === PID && a.active === false)
  } catch { return false }
}

/* 🧭 2026-11-01 主人：「卡片里面加一下当前上下文值」。
 * 值守每 20 秒把这一班的上下文（input + cacheRead + cacheWrite）写进 context.json，
 * 卡片只读这一个小文件；没有就少显示一段，不影响思维链。
 * ⭐ 2026-11-12 13:1x 主人：「你这个卡片上下文显示错误了吧怎么显示433k」「出海在岸都修复一下」。
 *   context.json 只有一份、谁先起谁后写都会覆盖它 —— 上一班还没退，卡片刚起来就读到了上一班的
 *   450k，还被当成「这一班现在」发出去。所以数字只认**自己这一班写的**（pid 对得上）；
 *   对不上的一律不用，宁可显示「量取中」，也不能把别人的数当现在。 */
function readContext() {
  try {
    const c = JSON.parse(readFileSync(CONTEXT, 'utf8'))
    if (!c) return null
    if (PID && c.pid && Number(c.pid) !== PID) return { soft: c.soft, foreignPid: Number(c.pid) }
    return c
  } catch { return null }
}
const fmtK = (n) => `${Math.round((Number(n) || 0) / 1000)}k`
/* 2026-11-12 01:1x 主人：「那个上下文以后新的思考卡片都要有」。
   值守的 context.json 有时会缺席（一次性 CLI 起班、出海那一侧根本没有）——
   那就用卡片自己已经读的那份会话文件里的 usage 兜底，保证每张新卡都有数字。 */
let ctxFallback = null
function contextText(ctx) {
  const softHint = ctx?.soft
  const fresh = (t) => t && t.tokens && t.at && Date.now() - Number(t.at) <= 120000
  if (!fresh(ctx)) {
    /* 2026-11-12 13:1x：以前这里过期了还留着旧对象往下走，于是卡片把上一班的数加一句
       「⚠️ N 分钟没更新」照发 —— 主人第一眼看到的就是那个 433k。过期就换兜底，兜底也没有就
       说「量取中」，绝不把停住的旧数字报成现在。 */
    ctx = fresh(ctxFallback) ? { tokens: ctxFallback.tokens, at: ctxFallback.at, soft: softHint } : null
  }
  if (!ctx || !ctx.tokens) return softHint ? ` · 上下文 量取中 / ${fmtK(softHint)}` : ' · 上下文 量取中'
  const ageMin = ctx.at ? Math.floor((Date.now() - Number(ctx.at)) / 60000) : 0
  const stale = ageMin >= 2 ? ` · ⚠️ 这数字 ${ageMin} 分钟没更新` : ''
  const line = ` · 上下文 ${fmtK(ctx.tokens)}${ctx.soft ? ` / ${fmtK(ctx.soft)}` : ''}${stale}`
  if (ctx.overrun) return `${line} · 主人放行，不交接`
  return ctx.requested ? `${line} · 到交接线，做完这件换班` : line
}

/* 🧭 2026-11-03 23:1x 主人：「对了你两种思考的卡片，能不能加上token速度参数」。
 * 两种卡（在岸紫 / 出海橙）都读的是 DSH 会话 jsonl：
 *   step/start 的 time → assistant/message 的 time 就是这一次模型调用的墙钟，
 *   同一行的 usage.outputTokens 是吐出来的 token 数，相除就是这一步的 tok/s（含预填充，不是纯 decode）。
 * 值守已经每 20 秒读一遍这个文件算上下文，这里自己再读一遍只为速度 —— 不依赖值守传值，
 * 出海那一侧没有 context.json 也能显示。每 20 秒一次，够看，不抢磁盘。 */
const SESS_ROOT = join(homedir(), '.dsh', 'sessions')
const sessDirName = (p) => `--${p.replace(/^\/+|\/+$/g, '').replace(/\//g, '-')}--`
/* 2026-11-12 13:1x 主人：「出海在岸都修复一下卡片上下文是显示」。
 * 门房和出海其实常跑在同一个 cwd（~/.dsh/world-eye-door），会话落在同一个 sessions 目录里；
 * 另一个（world-eye）也留着，因为有时以那边为 cwd 起班。两个都看。 */
const SESSION_DIRS = [
  join(SESS_ROOT, sessDirName(join(homedir(), '.dsh', 'world-eye-door'))),
  join(SESS_ROOT, sessDirName(join(homedir(), '.dsh', 'world-eye'))),
]
const SPEED_EVERY = Math.max(5000, Number(arg('speed-every', '20000')) || 20000)

/** 这个 pid 是什么时候起来的 —— 用它认「哪份会话是这一班的」。
 *  同一目录里并排躺着别的班的会话，按 mtime 谁在写就取谁，必然读到隔壁的数（450k 那次）。 */
function procStartMs(pid) {
  if (!pid) return 0
  try {
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 })
    const t = Date.parse(String(r?.stdout || '').trim())
    return Number.isFinite(t) ? t : 0
  } catch { return 0 }
}
const PROC_START = procStartMs(PID)

/** 这一班正在写的会话文件：创建时间跟「进程起来的时间」对得上的那一份。 */
function newestSessionFile(dirs) {
  let best = ''
  let bestM = 0
  let looseBest = ''
  let looseM = 0
  for (const dir of dirs) {
    let names = []
    try { names = readdirSync(dir) } catch { continue }
    for (const name of names) {
      const d = join(dir, name)
      const f = join(d, 'session.v4.jsonl.zstd')
      let st = null
      try { st = statSync(f) } catch { continue }
      let born = 0
      try { born = statSync(d).birthtimeMs } catch { born = 0 }
      if (st.mtimeMs > looseM) { looseM = st.mtimeMs; looseBest = f }
      if (PROC_START && born && Math.abs(born - PROC_START) > 180000) continue
      if (st.mtimeMs > bestM) { bestM = st.mtimeMs; best = f }
    }
  }
  /* 对不上就退回「最近还在写的」——速度将就着显示，但上下文不能用它（exact=false）。 */
  return { file: best || looseBest, exact: Boolean(best) }
}

/** 流式解压会话，只留最后一次调用的耗时和输出 token → {tps, outTokens, stepMs, tokens} */
function readSessionSpeed(file) {
  return new Promise((resolve) => {
    const out = { tps: 0, outTokens: 0, stepMs: 0, tokens: 0 }
    let stepStart = 0
    let stepKey = ''
    let buf = ''
    let done = false
    let p = null
    const finish = () => {
      if (done) return
      done = true
      try { p?.kill('SIGKILL') } catch { /* ignore */ }
      resolve(out)
    }
    try {
      p = spawn(process.env.ZSTD_BIN || '/opt/homebrew/bin/zstd', ['-dc', file], { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch { resolve(out); return }
    p.stdout.setEncoding('utf8')
    p.stdout.on('data', (d) => {
      buf += d
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (line.length < 40) continue
        if (line.includes('"step/start"')) {
          try {
            const e = JSON.parse(line)
            if (e?.type === 'step/start') {
              stepStart = Number(e.time) || 0
              stepKey = `${e.data?.turn}:${e.data?.step}`
            }
          } catch { /* 坏行跳过 */ }
          continue
        }
        if (!line.includes('"usage"')) continue
        try {
          const e = JSON.parse(line)
          const u = e?.data?.usage
          if (!u) continue
          const n = (Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheWriteTokens) || 0)
          if (n) out.tokens = n
          const o = Number(u.outputTokens) || 0
          const end = Number(e.time) || 0
          if (o) out.outTokens = o
          if (stepStart && end > stepStart && o && `${e.data?.turn}:${e.data?.step}` === stepKey) {
            const ms = end - stepStart
            const tps = o / (ms / 1000)
            if (Number.isFinite(tps) && tps > 0) {
              out.stepMs = ms
              out.tps = Math.round(tps * 10) / 10
            }
          }
        } catch { /* 单行坏了跳过 */ }
      }
      if (buf.length > 8 * 1024 * 1024) buf = ''
    })
    p.on('close', finish)
    p.on('error', finish)
    const t = setTimeout(finish, 25000)
    if (t.unref) t.unref()
  })
}

let startedAt = Date.now()          // 2026-10-31 23:40：原来是 const，90 分钟换卡时赋值直接抛错，新卡刚发就断更
const sessionStart = startedAt       // 这一班的总起点，永远不重置
let cardStartedAt = startedAt        // 这张卡自己的秒表（换卡后从 0 开始）
let cardId = ''
let lastSent = ''
let lastSentAt = 0
let lastChangeAt = 0
let done = false
/* tok/s：最近一次完成的模型调用。没读到就空着，不硬编一个数。 */
const speed = { tps: 0, outTokens: 0, stepMs: 0 }
let speedAt = 0
let speedBusy = false
const speedText = () => (speed.tps > 0 ? ` · ${speed.tps} tok/s` : '')

;(async () => {
  // 等日志出现（spawn 后一般马上有，但别赌）
  for (let i = 0; i < 20 && !existsSync(LOG); i++) await sleep(300)
  if (!existsSync(LOG)) { log(`日志一直没出现：${LOG}`); process.exit(0) }

  const first = thinkingCard({
    title: `${SIDE} · 正在想`,
    template: TEMPLATE,
    body: RESUME
      ? '**正在接回原会话。**\n\n换 API 期间会继续在这张卡上更新。'
      : KIND === 'away'
      ? (AUTO
        ? '**出海这一轮自己醒了。**\n\n思考实时写在这张卡上；你插话也不断。'
        : '**出海这边接住了你的话，刚开始。**\n\n这是出海这一轮的思考，实时写在这张卡上。')
      : '**接住了，刚开始。**\n\n思考过程会实时写在这张卡上；你插话也不断。',
    footer: `开始 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
  })
  /* 2026-11-13 19:2x：接一张**已经在屏上的**卡继续播（--card <messageId>）。
     用途：卡片进程自己挂了（比如 fetch failed 抛穿），门房还在跑、卡停在最后一格——
     重启时不发新卡，直接认领旧的原地 PATCH，主人不会看到第二张。 */
  const ADOPT = arg('card', '')
  if (ADOPT) {
    cardId = ADOPT
    registerCard(cardId)
    log(`接上已有卡片：${cardId}`)
    lastSent = JSON.stringify(first)
  } else if (DRY) {
    log(`[dry] 首帧 ${SIDE} / ${first.header.title.content}${RESUME ? ' / 接回原会话' : ''}`)
    lastSent = JSON.stringify(first)
  } else {
    const sent = await sendCard(CHAT, first)
    if (!sent.ok) { log(`卡片发不出去：${sent.error || sent.code || '未知'}`); process.exit(0) }
    cardId = sent.messageId
    registerCard(cardId)
    log(`卡片已发：${cardId}`)
    lastSent = JSON.stringify(first)
  }

  let offset = FROM
  let text = ''
  let pending = Buffer.alloc(0)
  let ticks = 0

  /* 增量读：只接 offset 之后新增的字节，不再每次整文件重读。
     （出海那份 wake.log 是所有轮次追着写的，几十 MB；每 2.5 秒读全文太亏。
      `--from` 只影响起点，第一次可能从一行的中间开始 —— 下面 parse 只看行首标记，不影响。） */
  const readNew = () => {
    let st = null
    try { st = statSync(LOG) } catch { return false }
    if (!st || st.size <= offset) return false
    let fd = -1
    try {
      fd = openSync(LOG, 'r')
      const b = Buffer.alloc(st.size - offset)
      const n = readSync(fd, b, 0, b.length, offset)
      offset += n
      pending = Buffer.concat([pending, b.subarray(0, n)])
    } catch { return false } finally { if (fd >= 0) try { closeSync(fd) } catch { /* ignore */ } }
    text = pending.toString('utf8')
    return true
  }
  let step = 1
  let allSteps = 0
  let cur = ''
  lastChangeAt = startedAt

  const hhmmss = (ms) => {
    const s = Math.floor(ms / 1000)
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  }
  let failStreak = 0
  /* 2026-10-31 17:5x 主人：「卡片停更要发新卡片，如果有任务在跑」。
     同一张卡 PATCH 不动了（被删/权限变了/太久没动），就别死磕，发一张新的接着播。 */
  const rollover = async (why) => {
    const now = Date.now()
    const ctx = readContext()
    const card = thinkingCard({
      title: ctx?.requested ? `${SIDE} · 收尾换班（第 ${step} 步）` : `${SIDE} · 还在跑（第 ${step} 步）`,
      template: TEMPLATE,
      body: `**⏱ 00:00 · 第 ${step} 步${contextText(ctx)}${speedText()}**\n\n${tailText(cur, 2300) || '（这班还没写思维链）'}\n\n_（${why}）_`,
      footer: `续卡 ${new Date(now).toLocaleTimeString('zh-CN', { hour12: false })} · 本班已 ${hhmmss(now - sessionStart)} · ${allSteps} 段思考`,
    })
    if (DRY) { log(`[dry] 续卡 ${card.header.title.content}`); return true }
    const s = await sendCard(CHAT, card)
    if (!s.ok) { log(`续卡发不出去：${s.error || s.code || '未知'}`); return false }
    const prevId = cardId
    cardId = s.messageId
    registerCard(cardId)
    cardStartedAt = now
    lastSent = JSON.stringify(card)
    lastSentAt = now
    log(`已换新卡：${cardId}（${why}）`)
    /* 老卡不关也会永远停在「还在跑」——换卡时顺手把它收掉，别留第二张假进度条。 */
    if (prevId && prevId !== cardId) {
      try {
        const closed = thinkingCard({
          title: `${SIDE} · 换班了`,
          template: 'grey',
          body: `**${why}。**\n\n后面的思考看新卡，别按这张判断有没有收工。`,
          footer: `换卡 ${new Date(now).toLocaleTimeString('zh-CN', { hour12: false })}`,
        })
        const u = await updateCard(prevId, closed)
        if (u && u.ok) unregisterCard(prevId)
      } catch { /* 老卡收不掉也不影响新卡 */ }
    }
    return true
  }
  const paint = async (kind) => {
    const idle = Math.floor((Date.now() - lastChangeAt) / 1000)
    const ctx = readContext()
    const status = kind === 'beat'
      ? (idle >= 45 ? ` · 有点久，还在跑（${idle}s 没新字）` : ' · 正在想…')
      : ''
    const card = thinkingCard({
      title: ctx?.requested ? `${SIDE} · 收尾换班（第 ${step} 步）` : `${SIDE} · 正在想（第 ${step} 步）`,
      template: TEMPLATE,
      body: `**⏱ ${hhmmss(Date.now() - cardStartedAt)} · 第 ${step} 步${contextText(ctx)}${speedText()}${status}**\n\n${tailText(cur, 2300) || '（这班还没写思维链）'}`,
      footer: `本卡 ${new Date(cardStartedAt).toLocaleTimeString('zh-CN', { hour12: false })} 起 · 本班 ${hhmmss(Date.now() - sessionStart)} · ${allSteps} 段思考 · 每 6 秒动一次`,
    })
    if (DRY) {
      log(`[dry] ${card.header.title.content}${contextText(ctx)}${speedText()} :: ${String(cur).replace(/\s+/g, ' ').slice(0, 100)}`)
      return
    }
    const sig = JSON.stringify(card)
    if (sig === lastSent) return
    if (Date.now() - lastSentAt < 1200) return
    /* 2026-11-13 18:57 事故：updateCard 抛 TypeError: fetch failed（网络抖一下），
       这个 throw 从心跳那条路（paint('beat')）冒出去没人接，整个卡片进程当场死掉，
       而门房还在跑 —— 主人看到的就是「思考卡片内容不更新了」。
       更新卡片是**附属品**，任何网络异常都不该杀死这个进程。 */
    let u
    try { u = await updateCard(cardId, card) } catch (e) { u = { ok: false, error: String(e?.message || e) } }
    if (!u.ok) {
      failStreak++
      log(`更新失败（第 ${failStreak} 次，继续跑，不影响门房）：${u.error || u.code}`)
      if (failStreak >= 3 && alive(PID)) {
        if (await rollover('上一张卡更新不动了，换这张接着看')) failStreak = 0
      }
    } else { lastSent = sig; lastSentAt = Date.now(); failStreak = 0; touchCard(cardId) }
  }

  const refreshSpeed = () => {
    if (speedBusy || Date.now() - speedAt < SPEED_EVERY) return
    speedAt = Date.now()
    /* 值守写的 context.json 里带 file（它正在读的那份会话）—— 有就用它，比按目录猜准。 */
    const c = readContext()
    const pick = (c && c.file && !c.foreignPid && existsSync(c.file))
      ? { file: c.file, exact: true }
      : newestSessionFile(SESSION_DIRS)
    if (!pick.file) return
    speedBusy = true
    readSessionSpeed(pick.file).then((s) => {
      /* 兜底的数也要对得上这一班：会话对不上（选到了隔壁那个班的）就不采信，
       * 不然又绕回「卡片显示 450k」那个坑。 */
      if (s && s.tokens && pick.exact) ctxFallback = { tokens: s.tokens, at: Date.now() }
      if (s && s.tps > 0) { speed.tps = s.tps; speed.outTokens = s.outTokens; speed.stepMs = s.stepMs }
    }).catch(() => { /* 读不到就保持上一次的数 */ }).finally(() => { speedBusy = false })
  }

  while (true) {
    if (DRY && ticks++ >= DRY_TICKS) { log('[dry] 够了，退出'); break }
    if (Date.now() - startedAt > MAX_MIN * 60_000) {
      // 2026-11-26 12:4x 主人：「一般不换卡片，除非会话结束」。
      // 以前到点就换一张；现在只要卡还改得动就一直用同一张（换卡只留给真改不动的情况）。
      // 这个分支只防「门房早没了、卡还在跑」的极少数情况。
      if (!alive(PID)) { log('过了上限且门房已不在，收手'); break }
    }

    refreshSpeed()
    if (readNew()) {
      try {
        const p = parseLog(text)
        step = p.step
        allSteps = p.allSteps
        cur = p.cur
        lastChangeAt = Date.now()
        await paint('text')
      } catch (e) { log(`读日志出错：${e?.message || e}`) }
    } else if (Date.now() - lastSentAt >= 6000) {
      // 心跳：文字没变也让秒表走，主人一眼能看出这班还活着（2026-10-30 19:0x 主人：
      //「我咋没看到动静变化了…如果卡片结束不更新了，要发新的卡片过来」）
      await paint('beat')
    }

    if (!alive(PID) || doorReleased()) {
      await sleep(600)   // 让最后几行落盘
      /* ⭐ 2026-11-07 20:4x 主人：「在岸在跑任务」——查完是他看到的那张卡停在
         「还在跑」。根因就在这一段：收尾的 updateCard 失败被 catch 吞了，
         日志照样写「卡片收尾」。从此收尾必须验回执，失败重试三次并留下痕迹。 */
      let closed = false
      try {
        for (let i = 0; i < 20 && readNew(); i++) await sleep(150)
        const p = parseLog(text)
        const ctx = readContext()
        /* 2026-11-09 00:2x 主人：「有的卡片没结束显示结束了」。
         * 换班时旧会话进程也会退出，卡片却按「进程没了」写「收工了」——看上去像活干完了。
         * 判据：锁里的 pid 已经换成别人、而且活着 → 这是换班，接班的在跑，不是收工。 */
        let nextPid = 0
        let blocked = false
        try {
          const path = KIND === 'away' ? join(WORLD, 'state', 'wake-active.json') : join(dirname(CONTEXT), 'session.lock')
          const lock = JSON.parse(readFileSync(path, 'utf8'))
          nextPid = Number(lock?.pid) || 0
        } catch { /* ignore */ }
        if (RESUME && SINCE) try {
          const rec = JSON.parse(readFileSync(join(WORLD, 'state', 'resume-session.json'), 'utf8'))[KIND === 'away' ? 'wake' : 'door']
          blocked = rec?.at === SINCE && rec.status === 'fail'
        } catch { /* ignore */ }
        const handedOver = Boolean(nextPid && nextPid !== PID && alive(nextPid))
        const card = handedOver ? thinkingCard({
          title: `${SIDE} · 换班了`,
          template: 'blue',
          body: `**这张到线了${contextText(ctx)}，接班的已经起来了。**\n\n活没断，只是换个人接着做；后面的思考看新卡，别按这张判断有没有收工。`,
          footer: `换班 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} · 这班不是收工`,
        }) : blocked ? thinkingCard({
          title: `${SIDE} · API 暂未恢复`,
          template: 'grey',
          body: '**已经试过备用 API，会话仍中断。**\n\n原会话和上下文已保留。',
          footer: `暂停 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
        }) : thinkingCard({
          title: `${SIDE} · 收工了`,
          template: 'green',
          body: `**最后一步${contextText(ctx)}${speedText()}**（共 ${p.allSteps} 段思考）\n\n${tailText(p.cur, 2200) || '（没有留下思考）'}`,
          footer: `这班结束 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
        })
        if (DRY) { closed = true } else {
          for (let i = 0; i < 3 && !closed; i++) {
            const u = await updateCard(cardId, card)
            closed = Boolean(u && u.ok)
            if (!closed) {
              log(`收尾更新失败（第 ${i + 1} 次）：${u?.error || u?.code || 'unknown'}`)
              await sleep(1200)
            }
          }
        }
      } catch (e) { log(`收尾出错：${e?.message || e}`) }
      done = closed
      if (closed) unregisterCard(cardId)
      log(closed ? `${alive(PID) ? '门房已放锁' : '会话进程没了'}，卡片收尾` : `${alive(PID) ? '门房已放锁' : '会话进程没了'}，但收尾没发出去——卡片会停在最后一格`)
      break
    }
    await sleep(INTERVAL)
  }
  if (!done) log('退出（未收尾）')
  process.exit(0)
})().catch((e) => { log(`脚本挂了：${e?.stack || e}`); process.exit(0) })
