import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createJournal } from '../../kernel/hub/journal.mjs'
import { readMemoryView } from '../../kernel/hub/memory-view.mjs'
import { createMemoryStarMapReader } from '../../kernel/hub/memory-star-map.mjs'
import { readRemoteMemoryView, readRemoteMemoryStarMap } from './memory-remote.mjs'
import { sharedMemoryTarget } from '../../kernel/memory-target.mjs'
import { legacyMemoryReadable } from '../../kernel/memory-write-lock.mjs'
import { dayKey, selfUsageStats } from '../budget.mjs'
import { deliver } from '../im.mjs'
import { readEnv } from '../feishu-bot.mjs'
import { createMeshApi, MESH_PREFIX } from '../mesh-api.mjs'
import { createMemoryApi } from '../memory-api.mjs'
import { createMediaApi } from '../media-api.mjs'
import { createPresenceRoutes } from './presence-routes.mjs'
import { doorGate, doorMedianMinutes } from '../door-gate.mjs'
import { KIND_LABEL, MODEL_KINDS, candidateSelections, describeSelection, fallbacksKey, normalizeSelection, overlayFile as modelOverlayFile, readModelCursor, selectionFromConfig, writeModelCursor, writeModelOverlay } from '../model-config.mjs'

export function attachHttpRoutes({ alarmView, cfg, checkSelectionLive, ctx, isWaking, modelPageLive, sessionPersona, readWakeDefer, readWakePlan, runWake, saveModelCandidates, say, world }) {
  /* ─────────────── HTTP（设置页） ─────────────── */

  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  }
  const tideRoutes = createPresenceRoutes({ root: world.root, send: sendJson })
  const readBody = (req) => new Promise((resolve) => {
    let data = ''
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    req.on('data', (c) => { data += c; if (data.length > 2_000_000) { data = ''; finish({}); req.destroy() } })
    req.on('end', () => { try { finish(JSON.parse(data || '{}')) } catch { finish({}) } })
    req.on('error', () => finish({}))
  })

  const recent = (dir, n = 10) => {
    try {
      return readdirSync(dir).filter((f) => f.endsWith('.md')).sort().slice(-n).reverse()
    } catch { return [] }
  }

  /* ───────────── 运行检测：同步 / 通道 / 心跳 / 日志（2026-10-24 17:32 主人要，参照 Hindsight 设置页） ───────────── */
  const redact = (s) => String(s ?? '')
    .replace(/\/Users\/[^/\s]+/g, '/Users/***')
    .replace(/\/home\/[^/\s]+/g, '/home/***')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, 'C:\\Users\\***')
    .replace(/\b1[3-9]\d{9}\b/g, '1**********')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '***@***')
    .replace(/\b(oc|ou|om)_[A-Za-z0-9]{8,}/g, '$1_***')
  const tailLines = (f, n = 40) => {
    try { return redact(readFileSync(f, 'utf8').split(/\r?\n/).slice(-n).join('\n')) } catch { return '' }
  }
  const ageSecOf = (f) => { try { return Math.round((Date.now() - statSync(f).mtimeMs) / 1000) } catch { return null } }
  const gitOut = (args) => new Promise((resolve) => {
    let out = '', err = '', done = false
    let timer = null
    const finish = (r) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(r) }
    let p = null
    try { p = spawn('git', ['-C', world.root, ...args], { windowsHide: true }) } catch (e) { return resolve({ ok: false, error: String(e?.message || e) }) }
    timer = setTimeout(() => { try { p.kill() } catch { /* ignore */ } finish({ ok: false, error: 'timeout' }) }, 2500)
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err += d })
    p.on('error', (e) => finish({ ok: false, error: String(e?.message || e) }))
    p.on('close', (code) => finish({ ok: code === 0, code, out, err }))
  })
  const diagnostics = async () => {
    const c = cfg()
    const out = {
      at: new Date().toISOString(), home: world.root,
      device: String(c.device?.name || 'unknown'),
      sync: { devices: [], git: { dirty: null, ahead: null, behind: null, error: null }, lastAt: null },
      channels: {}, heartbeat: {}, logs: [],
    }
    /* ⭐ 2026-10-29 14:5x：宿主变卡的第一现场是**文件描述符见底**（macOS 的 maxfiles soft
     *  只有 256，一撞线所有 spawn 都报 EBADF，醒来会话就起不来）。这个数以前哪都看不见 ——
     *  只能事后拿 lsof 去数。现在放进「检测」里，一眼就能看出宿主还有多少余量。
     *  /dev/fd 在本进程里就是自己的 fd 表，读条目数即可，不用 lsof（那要起进程）。 */
    try {
      const n = readdirSync('/dev/fd').length
      let soft = 0
      try { soft = Number(String(execFileSync('sh', ['-c', 'ulimit -n'], { encoding: 'utf8' })).trim()) || 0 } catch { soft = 0 }
      /* ⭐ 2026-10-29 15:0x：重启后实测这个进程 `ulimit -n` 是 **1048575**（不是 256）。
       *  所以「软上限的 75%」这种判据永远不会触发 —— 258 个句柄只占万分之三。
       *  这也说明了一件事：**那天那次 spawn EBADF 不是「句柄用光」**（100 万的表不可能
       *  被 258 个占满），主因是旧进程跑久了的状态损坏，重启就没了。句柄泄漏本身仍然是
       *  真 bug（白占资源、lsof 里一屏僵尸），但归因要诚实：它是浪费，不是那天的直接凶手。
       *  报警按**绝对水位**判：出事的峰值是 405，正常是 65 上下。 */
      const FD_WARN = 400
      out.fds = {
        open: n, soft,
        level: FD_WARN,
        warn: n >= FD_WARN,
        ratio: soft ? Number((n / soft).toFixed(4)) : null,
        note: soft > 10000 ? '系统给的上限很大（百万级），所以别用百分比判危险，看绝对数' : '',
      }
    } catch { out.fds = { open: null, soft: null, ratio: null, warn: false, level: 400 } }
    out.budgetRead = { lastMs: selfUsageStats.lastMs, lastAt: selfUsageStats.lastAt, cached: selfUsageStats.cached, computed: selfUsageStats.computed }
    const devDir = join(world.root, 'devices')
    try {
      out.sync.devices = readdirSync(devDir).filter((f) => f.endsWith('.json')).map((f) => {
        try {
          const j = JSON.parse(readFileSync(join(devDir, f), 'utf8'))
          return { name: j.name || f.replace(/\.json$/, ''), platform: j.platform || '', lastSeen: j.lastSeen || 0 }
        } catch { return null }
      }).filter(Boolean).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
    } catch { /* 没有 devices 目录就空着 */ }
    const [st, rl] = await Promise.all([gitOut(['status', '--porcelain']), gitOut(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])])
    if (st.ok) {
      const lines = String(st.out || '').split(/\r?\n/).filter(Boolean)
      // 账本 / 收件箱 / 状态 / 产物是运行时文件，天天在变；只把「代码与文档」算成未提交，
      // 否则面板永远显示一堆未提交，主人会以为同步坏了。
      const runtime = /^(?: ?M|M ?|MM|A |\?\?)\s+(?:budget|inbox|state|out|render|logs|devices|\.cache)\//
      const codeLines = lines.filter((l) => !runtime.test(l))
      out.sync.git.dirty = codeLines.length
      out.sync.git.runtimeDirty = lines.length - codeLines.length
    }
    if (rl.ok) {
      const m = /^(\d+)\s+(\d+)/.exec(String(rl.out || '').trim())
      if (m) { out.sync.git.ahead = Number(m[1]); out.sync.git.behind = Number(m[2]) }
    } else out.sync.git.error = rl.error || String(rl.err || '').trim() || 'no upstream'
    out.sync.lastAt = ageSecOf(join(world.root, '.git', 'FETCH_HEAD'))
    // 2026-10-24 19:1x 主人要：区分「上次检查」和「上次真传」。后者由 lib/sync.mjs 在
    // 真 pull 到新提交 / 真 push 上去时写 state/sync-times.json（本机运行时文件）。
    const syncTimes = (() => { try { return JSON.parse(readFileSync(join(world.root, 'state', 'sync-times.json'), 'utf8')) } catch { return {} } })()
    out.sync.times = {
      checkAt: syncTimes.lastCheckAt || null,
      pushAt: syncTimes.lastPushAt || null, pushCount: syncTimes.lastPushCount ?? null,
      pullAt: syncTimes.lastPullAt || null, pullCount: syncTimes.lastPullCount ?? null,
      ok: syncTimes.lastOk ?? null,
    }
    const fsState = (() => { try { return JSON.parse(readFileSync(join(world.root, 'feishu-state.json'), 'utf8')) } catch { return {} } })()
    const pages = fsState.pages && typeof fsState.pages === 'object' ? Object.keys(fsState.pages).length : 0
    const commsDir = join(world.root, 'comms')
    // 2026-10-24 18:14 主人：「世界之眼显示飞书没配…异常，但门房会话不是正常连上的吗；
    //   为啥要 IM 检测，世界之眼也没用到 IM 通道」。
    //   旧版 configured 只看 config.feishu.appId —— 凭据其实一直在 ~/.config/feishu-docx/.env，
    //   config 里只有 bot.app / bot.chatId，所以永远"没配"。IM 那行是 wecom 推送的旧账，
    //   跟门房这条飞书窗口无关。现在只报"门房真能收发的那套东西"。
    const fenv = readEnv()
    const fbot = c.feishu?.bot || {}
    out.channels.feishu = {
      configured: Boolean((fenv.FEISHU_APP_ID && fenv.FEISHU_APP_SECRET) && (fbot.chatId || fbot.openId)),
      app: String(fbot.app || fenv.FEISHU_WE_APP_ID || fenv.FEISHU_APP_ID || ''),
      chat: String(fbot.chatId || fbot.openId || ''),
      botOn: fbot.enabled !== false,
      pages,
      lastSendAge: ageSecOf(commsDir),
      sync: Array.isArray(c.feishu?.sync) ? c.feishu.sync.length : 0,
    }
    const doorDir = join(world.root, '..', 'world-eye-door')
    const dstate = (() => { try { return JSON.parse(readFileSync(join(doorDir, 'state.json'), 'utf8')) } catch { return {} } })()
    const lockFile = join(doorDir, 'session.lock')
    let lockPid = 0
    try { lockPid = Number(JSON.parse(readFileSync(lockFile, 'utf8')).pid) || 0 } catch { lockPid = 0 }
    let alive = false
    if (lockPid > 0) { try { process.kill(lockPid, 0); alive = true } catch { alive = false } }
    /* ⭐ 2026-10-30 15:2x 主人：「现在不显示门房状态」「实时知道门房在干什么」。
     *  以前只报 alive/pid —— 出了事（被信号掐、自动续班、连挂）设置页一个字都看不出来。 */
    const dAbn = (() => { try { return JSON.parse(readFileSync(join(doorDir, 'abnormal.json'), 'utf8')) } catch { return null } })()
    const dHist = (() => { try { return JSON.parse(readFileSync(join(doorDir, 'resume-history.json'), 'utf8')) } catch { return null } })()
    const dAct = (() => { try { return JSON.parse(readFileSync(join(doorDir, 'door-activity.json'), 'utf8')) } catch { return null } })()
    const resumes30m = (Array.isArray(dHist?.at) ? dHist.at : []).filter((t) => Date.now() - Number(t) < 30 * 60_000).length
    out.channels.door = {
      lastTs: dstate.lastTs || 0, lastPollAge: ageSecOf(join(doorDir, 'state.json')),
      locking: lockPid > 0, pid: lockPid, alive, logAge: ageSecOf(join(doorDir, 'attendant.log')),
      active: Boolean(dAct?.active), task: String(dAct?.text || '').slice(0, 80),
      startedAt: Number(dAct?.startedAt || 0),
      lastAbnormal: dAbn && !dAbn.handled
        ? { at: Number(dAbn.at || 0), signal: String(dAbn.signal || dAbn.code || ''), text: String(dAbn.text || '').slice(0, 60) }
        : null,
      resumes30m,
    }
    const biliRoot = join(world.root, '..', 'bili-duty')
    let biliUid = ''
    try { const j = JSON.parse(readFileSync(join(biliRoot, 'bili_credential.json'), 'utf8')); biliUid = String(j.dedeuserid || '') } catch { biliUid = '' }
    out.channels.bili = { loggedIn: Boolean(biliUid), uid: biliUid ? biliUid.slice(0, 3) + '***' + biliUid.slice(-2) : '' }
    const hbFile = join(world.root, 'state', 'heartbeat.json')
    let hb = {}
    try { hb = JSON.parse(readFileSync(hbFile, 'utf8')) } catch { hb = {} }
    out.heartbeat = { age: ageSecOf(hbFile), at: hb.ts || hb.at || hb.iso || '', note: hb.note || '' }
    try {
      const files = readdirSync(join(world.root, 'logs')).filter((f) => f.endsWith('.log'))
        .map((f) => ({ f, age: ageSecOf(join(world.root, 'logs', f)) ?? 0 })).sort((a, b) => a.age - b.age).slice(0, 3)
      for (const { f } of files) out.logs.push({ name: 'logs/' + f, text: tailLines(join(world.root, 'logs', f), 40) })
    } catch { /* 没有 logs 就空着 */ }
    out.logs.push({ name: '门房值守 attendant.log', text: tailLines(join(doorDir, 'attendant.log'), 30) })
    return out
  }

  /* 抖音「装依赖」是唯一会跑几分钟的动作（pip + chromium 几百 MB）。
   * 不能让它占住一个 HTTP 请求（前端只能等到超时，还看不出装到哪一步），
   * 所以进程内留一份进度：POST /douyin {action:'setup'} 立刻返回 started，
   * 设置页每隔几秒 GET /douyin 就能看到 steps。重启宿主后这份进度自然清空（重装一次就行）。 */
  let dySetupJob = { running: false, startedAt: 0, finishedAt: 0, steps: [], error: '', withAsr: false }
  const dyJobShape = () => ({
    ...dySetupJob,
    steps: Array.isArray(dySetupJob.steps) ? dySetupJob.steps.slice(-12) : [],
    ageSec: dySetupJob.startedAt ? Math.round((Date.now() - dySetupJob.startedAt) / 1000) : 0,
  })

  /* 门房实时状态（2026-10-30 19:0x 主人：「设置里面要能看到门房状态」）。
     跟 /diagnostics 的 channels.door 同源：session.lock / state.json / door-activity.json /
     abnormal.json / resume-history.json。设置页每 5 秒轮一次 /state，所以这里只读小 JSON、不 fork。 */
  const doorLiveView = () => {
    const doorDir = join(world.root, '..', 'world-eye-door')
    const readJ = (n) => { try { return JSON.parse(readFileSync(join(doorDir, n), 'utf8')) } catch { return null } }
    const lock = readJ('session.lock') || {}
    const pid = Number(lock.pid || 0)
    let alive = false
    if (pid > 0) { try { process.kill(pid, 0); alive = true } catch { alive = false } }
    const act = readJ('door-activity.json') || {}
    const st = readJ('state.json') || {}
    const hist = readJ('resume-history.json') || {}
    const abn = readJ('abnormal.json')
    const resumes30m = (Array.isArray(hist.at) ? hist.at : []).filter((t) => Date.now() - Number(t) < 30 * 60_000).length
    let logAge = null
    try { logAge = Math.max(0, Math.round((Date.now() - statSync(join(doorDir, 'attendant.log')).mtimeMs) / 1000)) } catch { /* 没日志 */ }
    const startedAt = Number(act.startedAt || lock.startedAt || 0)
    return {
      locking: pid > 0, pid, alive, logAge,
      active: Boolean(act.active), startedAt,
      task: String(lock.text || '').replace(/\s+/g, ' ').slice(0, 90),
      lastTs: Number(st.lastTs || 0),
      resumes30m,
      lastAbnormal: abn && !abn.handled
        ? { at: Number(abn.at || 0), signal: String(abn.signal || abn.code || ''), text: String(abn.text || '').slice(0, 60) }
        : null,
    }
  }

  // 手机「她记得什么」（R-A26）：投影 + 从手机补一条。第一次用到才建，写仍走 world.remember。
  let memoryApi = null
  let mediaApi = null
  const initialTarget = sharedMemoryTarget(world.root)
  const memoryTarget = () => sharedMemoryTarget(world.root) || (initialTarget ? { mode: 'unavailable' } : null)
  let journalView
  const localJournal = ({ journal, generation }) => {
    if (journalView?.path !== journal || journalView?.generation !== generation) {
      const reader = createJournal({ repoDir: journal })
      journalView = { reader, path: journal, generation, starMap: createMemoryStarMapReader(reader, generation) }
    }
    return journalView
  }

  async function serveSharedMemory(req, res, url) {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'read_only' })
    const target = memoryTarget()
    if (!target && legacyMemoryReadable(world.root)) return sendJson(res, 404, { ok: false, error: 'shared_memory_view_unconfigured' })
    if (!target || target.mode === 'unavailable') return sendJson(res, 503, { ok: false, error: 'shared_memory_view_unavailable' })
    const allowed = new Set(['seq', 'digest', 'generation'])
    for (const key of url.searchParams.keys()) {
      if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) {
        return sendJson(res, 400, { ok: false, error: 'bad_memory_cursor' })
      }
    }
    let cursor = null
    if (url.searchParams.size) {
      const seq = url.searchParams.get('seq')
      const digest = url.searchParams.get('digest')
      const generation = url.searchParams.get('generation')
      if (!/^\d{1,16}$/.test(seq ?? '') || !/^[a-f0-9]{64}$/.test(digest ?? '') ||
          !/^[a-zA-Z0-9_-]{1,80}$/.test(generation ?? '')) {
        return sendJson(res, 400, { ok: false, error: 'bad_memory_cursor' })
      }
      cursor = { seq: Number(seq), digest, generation, scope: 'public', limit: 20 }
    }
    try {
      const view = target.mode === 'remote' ? await readRemoteMemoryView(target.file, cursor) :
        await readMemoryView(localJournal(target).reader, { generation: target.generation, cursor })
      return sendJson(res, 200, { ok: true, authority: 'v2', ...view })
    } catch (error) {
      if (error?.code === 'MEMORY_RESNAPSHOT') return sendJson(res, 409, { ok: false, error: 'memory_resnapshot' })
      if (error?.code === 'BAD_MEMORY_CURSOR') return sendJson(res, 400, { ok: false, error: 'bad_memory_cursor' })
      if (['DEVICE_AUTH_REQUIRED', 'MEMORY_VIEW_FORBIDDEN'].includes(error?.code)) {
        return sendJson(res, 403, { ok: false, error: 'shared_memory_view_forbidden' })
      }
      return sendJson(res, 503, { ok: false, error: 'shared_memory_view_unavailable' })
    }
  }

  async function serveMemoryStarMap(req, res, url) {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'read_only' })
    if (url.searchParams.size) return sendJson(res, 400, { ok: false, error: 'bad_memory_view' })
    const target = memoryTarget()
    if (!target && legacyMemoryReadable(world.root)) return sendJson(res, 404, { ok: false, error: 'shared_memory_view_unconfigured' })
    if (!target || target.mode === 'unavailable') return sendJson(res, 503, { ok: false, error: 'shared_memory_view_unavailable' })
    try {
      const view = target.mode === 'remote' ? await readRemoteMemoryStarMap(target.file) : await localJournal(target).starMap()
      return sendJson(res, 200, { ok: true, authority: 'v2', ...view })
    } catch (error) {
      if (['DEVICE_AUTH_REQUIRED', 'MEMORY_VIEW_FORBIDDEN'].includes(error?.code)) {
        return sendJson(res, 403, { ok: false, error: 'shared_memory_view_forbidden' })
      }
      if (error?.code === 'NOT_FOUND' && error.details?.status === 404) {
        return sendJson(res, 404, { ok: false, error: 'memory_star_map_unsupported' })
      }
      return sendJson(res, 503, { ok: false, error: 'shared_memory_view_unavailable' })
    }
  }

  const handle = async (req, res, url) => {
    const p = url.pathname
    if (tideRoutes.match(p)) return tideRoutes.handle(req, res, url)
    const c = cfg()
    if (p === '/api/world-eye/memory/star-map') return serveMemoryStarMap(req, res, url)
    if (p === '/api/world-eye/memory/shared') return serveSharedMemory(req, res, url)
    if ((p === '/api/world-eye/memory' || p === '/api/world-eye/memory/projection') &&
        (memoryTarget() || !legacyMemoryReadable(world.root))) {
      return sendJson(res, 409, { ok: false, error: req.method === 'POST' ? 'shared_memory_view_read_only' : 'shared_memory_view_required' })
    }
    if (p === '/api/world-eye/persona') {
      let result
      if (req.method === 'GET') {
        result = sessionPersona(url.searchParams.get('sessionId'))
      } else if (req.method === 'POST') {
        const body = await readBody(req)
        if (typeof body?.on !== 'boolean') return sendJson(res, 400, { ok: false, error: 'explicit_state_required' })
        result = sessionPersona(body.sessionId, body.on)
      } else {
        return sendJson(res, 405, { ok: false, error: 'unsupported_method' })
      }
      const { status, ...value } = result
      return sendJson(res, status, { ok: status === 200, ...value })
    }
    if (req.method === 'GET' && p === '/api/world-eye/diagnostics') {
      return sendJson(res, 200, { ok: true, ...(await diagnostics()) })
    }
    if (req.method === 'GET' && p === '/api/world-eye/state') {
      // 2026-10-26 20:22 主人：作息那一块要能实时看到「在不在醒 / 被推迟到几点」
      const stNow = world.state()
      const lastWake = (stNow.wakes || []).slice(-1)[0] || null
      const running = isWaking()
      const delayMin = Number(c.wake?.doorDelayMinutes ?? 5)
      const gateNow = c.wake?.doorGate === false
        ? { enabled: false, blocked: false, reason: '', resumeAt: 0, startedAt: 0, endedAt: 0, minutesLeft: 0 }
        : { enabled: true, ...doorGate({ delayMinutes: delayMin }) }
      let defer = readWakeDefer()
      if (defer && defer.status === 'deferred') {
        let etaAt = defer.resumeAt || null
        let etaBasis = etaAt ? 'exact' : ''
        let etaMedianMinutes = 0
        if (!etaAt && gateNow.blocked && gateNow.reason === 'door-running' && gateNow.startedAt) {
          etaMedianMinutes = doorMedianMinutes(8, gateNow.startedAt)
          if (etaMedianMinutes > 0) {
            const guess = Number(gateNow.startedAt) + etaMedianMinutes * 60_000 + delayMin * 60_000
            if (guess > Date.now()) {
              etaAt = new Date(guess).toISOString()
              etaBasis = 'median'
            } else {
              // 门房已经跑得比平常久了：别再报一个过去的时刻，老实说「说不准几点」
              etaBasis = 'median-overdue'
            }
          }
        }
        defer = {
          ...defer,
          etaAt,
          etaBasis,
          etaMedianMinutes,
          gate: {
            enabled: gateNow.enabled !== false,
            blocked: Boolean(gateNow.blocked),
            reason: gateNow.reason || '',
            minutesLeft: gateNow.minutesLeft ?? 0,
            delayMinutes: delayMin,
            startedAt: gateNow.startedAt ? new Date(gateNow.startedAt).toISOString() : null,
            endedAt: gateNow.endedAt ? new Date(gateNow.endedAt).toISOString() : null,
            resumeAt: gateNow.resumeAt ? new Date(gateNow.resumeAt).toISOString() : null,
          },
        }
      }
      return sendJson(res, 200, {
        ok: true,
        state: {
          ...world.stateView(),
          wakePlan: readWakePlan(),
          wakeRunning: {
            active: running,
            since: running ? (lastWake?.ts || null) : null,
            pid: running ? (lastWake?.pid || 0) : 0,
            reason: running ? (lastWake?.reason || '') : '',
            seconds: running && lastWake?.ts ? Math.max(0, Math.round((Date.now() - Date.parse(lastWake.ts)) / 1000)) : 0,
          },
          wakeDefer: defer,
          /* ⭐ 2026-10-29：上次想醒来但没起来（spawn EBADF 那种）—— 以前只写进日志，
           *  主人打开设置页看到的是「没有闹钟」，看不出是故障。设置页「状态」栏要用它显示一条红字。 */
          lastWakeError: stNow.lastWakeError || null,
          alarm: alarmView(),
          door: doorLiveView(),
          nowMs: Date.now(),
        },
        config: c,
        files: {
          briefs: recent(world.paths.briefDir, 8),
          journals: recent(world.paths.pubDir, 8),
          private: recent(world.paths.privDir, 8),
        },
        log: world.readDoc('brief', { days: 1 }).text.slice(-1500),
      })
    }
    if (req.method === 'GET' && p === '/api/world-eye/config') return sendJson(res, 200, { ok: true, config: c, home: world.root })
    /* ═════════════ 模型（2026-10-30 主人：醒来 / 门房分别切换，实时生效）═════════════
     * GET  → 模型配置页面（~/.dsh/profiles/desktop/cordis.patch.yml）里所有 provider×model
     *        + 现在醒来/门房各自选的是哪个（没选 = 跟内核默认）。
     * POST → { kind:'wake'|'door', provider, model, reasoningEffort? } 选一个；{ kind, clear:true } 恢复默认。
     *        保存即写 config.model[kind]，**并立刻重写** state/model-overlay-<kind>.yml ——
     *        醒来/门房每次 spawn 都重新生成这张 overlay，所以下一轮/下一班就是新模型。
     *        正在跑的那一班换不了（进程都起了），超时都一样，不糊弄。 */
    const modelView = async () => {
      const cc = cfg()
      // 2026-10-31 18:0x：选项要带运行时思考档位（DeepSeek 官方的 YAML 里没写，但设置页能选）
      const page = await modelPageLive()
      const pick = (k) => selectionFromConfig(cc, k)
      return {
        source: page.file,
        sourceOk: page.ok,
        sourceError: page.error || '',
        default: page.default,
        options: page.options,
        selection: Object.fromEntries(MODEL_KINDS.map((k) => [k, pick(k)])),
        text: Object.fromEntries(MODEL_KINDS.map((k) => [k, describeSelection(pick(k))])),
        overlay: Object.fromEntries(MODEL_KINDS.map((k) => [k, modelOverlayFile(world.root, k)])),
        // 2026-10-30 晚：候选表（[0] 主力，后面按顺序降级）+ 这一轮/这一班轮到第几个
        candidates: Object.fromEntries(MODEL_KINDS.map((k) => [k, candidateSelections(cc, k)])),
        runIndex: Object.fromEntries(MODEL_KINDS.map((k) => [k, readModelCursor(world.root, k)])),
      }
    }
    if (req.method === 'GET' && p === '/api/world-eye/models') {
      return sendJson(res, 200, { ok: true, ...(await modelView()) })
    }
    if (req.method === 'POST' && p === '/api/world-eye/models') {
      const body = await readBody(req)
      const kind = String(body?.kind || '')
      if (!MODEL_KINDS.includes(kind)) return sendJson(res, 400, { ok: false, error: `kind 只能是 ${MODEL_KINDS.join(' / ')}` })
      // ① 候选表（2026-10-30 21:40 主人）：{ kind, candidates: [{provider,model,reasoningEffort?}] }，1~3 个
      if (Array.isArray(body?.candidates)) {
        const saved = await saveModelCandidates(kind, body.candidates)
        if (!saved.ok) return sendJson(res, 400, { ok: false, error: saved.error })
        return sendJson(res, 200, { ok: true, ...(await modelView()) })
      }
      // ② 老的单选路径（工具/脚本还在用）
      const sel = body?.clear ? null : normalizeSelection(body)
      if (!body?.clear && !sel) return sendJson(res, 400, { ok: false, error: '要么给 provider + model，要么 clear:true，要么给 candidates 数组' })
      // ⭐ 2026-10-30 13:1x：保存前先验（模型页里有这个选项、provider 定义抄得到）。
      //    不验就写 → 下一轮醒来/下一班门房 NO_ADAPTER 秒退，正是主人这次报的毛病。
      const chk = sel ? await checkSelectionLive(sel) : { ok: true }
      if (!chk.ok) return sendJson(res, 400, { ok: false, error: chk.error })
      const cur = cfg()
      // 2026-10-30 晚：主选下拉/思考等级改的是候选表第 1 个，后面的降级项要保留；
      // 以前走这条老单选框会把 model.wakeFallbacks 清空 —— 只改个思考档位，降级链就没了。
      const prevList = candidateSelections(cur, kind)
      if (!body?.clear && prevList.length > 1) {
        const saved = await saveModelCandidates(kind, [sel, ...prevList.slice(1)])
        if (!saved.ok) return sendJson(res, 400, { ok: false, error: saved.error })
        return sendJson(res, 200, { ok: true, ...(await modelView()) })
      }
      const nextBlock = { ...(cur.model || {}) }
      // 注意：updateConfig 是**深合并**，删键不会生效 —— 所以「恢复默认」写 null，别 delete
      nextBlock[kind] = sel || null
      nextBlock[fallbacksKey(kind)] = []      // 换主力 = 候选表重来，别留着旧降级项
      world.updateConfig({ model: nextBlock })
      const f = writeModelOverlay(world.root, kind, sel)   // 立刻落盘 = 下一轮就是它
      writeModelCursor(world.root, kind, 0)
      world.logLine(`${KIND_LABEL[kind] || kind}模型 → ${describeSelection(sel)}${f ? `（${f}）` : '（清空，用内核默认）'}`)
      return sendJson(res, 200, { ok: true, ...(await modelView()) })
    }
    /* ═══════════════ 三把 key 按顺序降级（2026-10-30 15:11 主人点名）═══════════════
     * GET  → { chain:[{name,baseURL,model,keyMask,hasKey}], health:[…], port, cooldownSec }
     * POST → { chain:[…], cooldownSec } 写 state/model-failover.json（key 传空 = 不改）
     * 中继本体在 scripts/model-relay.mjs（launchd 常驻 127.0.0.1:8899），它**每次请求都重读**
     * 这个 JSON，所以保存即生效，不用重启中继。
     */
    if (p === '/api/world-eye/failover') {
      const fcfg = join(world.root, 'state', 'model-failover.json')
      const readF = () => { try { return JSON.parse(readFileSync(fcfg, 'utf8')) } catch { return { port: 8899, cooldownSec: 60, chain: [] } } }
      if (req.method === 'GET') {
        const c0 = readF()
        const chain = (Array.isArray(c0.chain) ? c0.chain : []).map((e) => ({
          name: e.name || '', baseURL: e.baseURL || '', model: e.model || '',
          hasKey: Boolean(e.key || e.keyEnv), keyMask: e.key ? `${String(e.key).slice(0, 6)}…${String(e.key).slice(-4)}` : (e.keyEnv ? `env:${e.keyEnv}` : ''),
        }))
        let health = null
        try {
          const r = await fetch(`http://127.0.0.1:${Number(c0.port) || 8899}/health`, { signal: AbortSignal.timeout(1500) })
          health = await r.json()
        } catch (e) { health = { ok: false, error: `中继没起来：${e?.message || e}` } }
        return sendJson(res, 200, { ok: true, port: Number(c0.port) || 8899, cooldownSec: Number(c0.cooldownSec) || 60, chain, health })
      }
      if (req.method === 'POST') {
        const body = await readBody(req)
        const oldC = readF()
        const oldChain = Array.isArray(oldC.chain) ? oldC.chain : []
        const inChain = Array.isArray(body?.chain) ? body.chain : []
        const chain = inChain.slice(0, 3).map((e, i) => {
          const prev = oldChain[i] || {}
          const key = String(e.key || '').trim()
          return {
            name: String(e.name || prev.name || `第 ${i + 1} 条`).slice(0, 40),
            baseURL: String(e.baseURL || '').trim(),
            ...(key ? { key } : (prev.key ? { key: prev.key } : (e.keyEnv || prev.keyEnv ? { keyEnv: String(e.keyEnv || prev.keyEnv) } : {}))),
            model: String(e.model || '').trim(),
          }
        }).filter((e) => e.baseURL)
        const next = { port: Number(oldC.port) || 8899, cooldownSec: Number(body?.cooldownSec || oldC.cooldownSec || 60), chain }
        try { writeFileSync(fcfg, JSON.stringify(next, null, 2), { mode: 0o600 }) } catch (e) { return sendJson(res, 500, { ok: false, error: `写不进去：${e?.message || e}` }) }
        world.logLine(`降级链更新：${chain.map((e) => e.name).join(' → ')}`)
        return sendJson(res, 200, { ok: true, saved: true, chain: chain.map((e) => ({ ...e, key: e.key ? '***' : '' })) })
      }
    }
    if (req.method === 'POST' && p === '/api/world-eye/config') {
      const body = await readBody(req)
      if (!body || typeof body !== 'object' || body.config === undefined) return sendJson(res, 400, { ok: false, error: 'POST 需要 {config:{…}}' })
      return sendJson(res, 200, { ok: true, config: world.updateConfig(body.config) })
    }
    if (req.method === 'POST' && p === '/api/world-eye/scan') {
      const r = await world.scan({})
      return sendJson(res, 200, { ok: true, ...r })
    }
    if (req.method === 'POST' && p === '/api/world-eye/wake') {
      const body = await readBody(req)
      if (body.mode === 'on' || body.mode === 'off') {
        world.updateConfig({ wake: { enabled: body.mode === 'on' } })
        return sendJson(res, 200, { ok: true, wake: cfg().wake })
      }
      return sendJson(res, 200, runWake('manual'))
    }
    if (req.method === 'GET' && p === '/api/world-eye/doc') {
      const target = String(url.searchParams.get('target') || 'brief')
      const day = String(url.searchParams.get('day') || dayKey())
      try { return sendJson(res, 200, { ok: true, ...world.readDoc(target, { day, days: Number(url.searchParams.get('days') || 1) }) }) }
      catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message || e) }) }
    }
    if (req.method === 'GET' && p === '/api/world-eye/memory') {
      return sendJson(res, 200, { ok: true, ...world.recall(String(url.searchParams.get('q') || ''), { limit: Number(url.searchParams.get('limit') || 20) }) })
    }
    /* 手机 App「她记得什么」（R-A26，2026-11-28 04:0x）：
       GET  .../memory/projection —— 醒来读的那一屏原文 + 条数 + 最近一屏（不带 detail）
       POST .../memory            —— 从手机补一条，走同一个 world.remember() */
    if (p.startsWith('/api/world-eye/memory/') || (req.method === 'POST' && p === '/api/world-eye/memory')) {
      memoryApi ||= createMemoryApi({ root: world.root, world, send: sendJson, readBody })
      return memoryApi(req, res, url)
    }
    /* 手机 App「看片与评论」（R-A26④，2026-11-28 23:4x）：只读搬运 bili-read 的
       search / video / comments / transcript；写动作仍只在 eye_bili / eye_publish。 */
    if (p.startsWith('/api/world-eye/media/') || p === '/api/world-eye/media') {
      mediaApi ||= createMediaApi({ send: sendJson })
      return mediaApi(req, res, url)
    }
    if (req.method === 'GET' && p === '/api/world-eye/log') {
      const f = join(world.root, 'logs', 'host.log')
      let text = ''
      try { text = statSync(f).size > 0 ? readFileSync(f, 'utf8').slice(-80_000) : '' } catch { text = '' }
      return sendJson(res, 200, { ok: true, log: text })
    }
    if (req.method === 'POST' && p === '/api/world-eye/push') {
      const body = await readBody(req)
      const r = await deliver(ctx, String(body.text || ''), { targets: c.im?.targets || [], channel: 'wecom', log: say })
      return sendJson(res, 200, r)
    }
    /* ═════════════ 抖音（2026-10-29 接入）：设置页「抖音」栏目用 ═════════════
     * 三个端点，都是**附加**的：抖音没装/没开时它们照样 200，只是 status 里写着缺什么。
     * 「装依赖」很慢（pip + chromium 几百 MB），所以 setup 走**后台任务**：POST 立刻返回
     * {started:true}，进度在 GET /douyin 的 setup 字段里看 —— 不然前端会等到 HTTP 超时。 */
    if (req.method === 'GET' && p === '/api/world-eye/douyin') {
      const st = await world.douyinStatus()
      return sendJson(res, 200, { ok: true, status: { ...st, setup: dyJobShape() } })
    }
    if (req.method === 'GET' && p === '/api/world-eye/douyin/qr.png') {
      const f = join(world.douyinHome(), 'login-qr.png')
      let buf = null
      try { buf = readFileSync(f) } catch { buf = null }
      if (!buf || !buf.length) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: '还没有二维码（先在页面上点「扫码登录」）' }))
        return
      }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': String(buf.length) })
      res.end(buf)
      return
    }
    if (req.method === 'POST' && p === '/api/world-eye/douyin') {
      const body = await readBody(req)
      const act = String(body.action || 'status')
      if (act === 'setup') {
        if (dySetupJob.running) return sendJson(res, 200, { ok: true, started: true, already: true, setup: dyJobShape() })
        dySetupJob = { running: true, startedAt: Date.now(), finishedAt: 0, steps: [], error: '', withAsr: Boolean(body.asr) }
        // 后台跑：pip 装依赖可能几分钟，绝不占住这个 HTTP 请求
        world.douyinCall('setup', { withAsr: Boolean(body.asr) })
          .then((r) => {
            dySetupJob = { ...dySetupJob, running: false, finishedAt: Date.now(), steps: Array.isArray(r?.steps) ? r.steps : [], error: r?.ok === false ? String(r.error || '') : '' }
            world.logLine(`抖音依赖安装结束：${r?.ok ? 'ok' : (r?.error || '有步骤失败')}`)
          })
          .catch((e) => { dySetupJob = { ...dySetupJob, running: false, finishedAt: Date.now(), error: String(e?.message || e) } })
        return sendJson(res, 200, { ok: true, started: true, setup: dyJobShape() })
      }
      if (act === 'config') {
        const patch = body.patch && typeof body.patch === 'object' ? body.patch : null
        if (!patch) return sendJson(res, 200, { ok: true, douyin: world.cfg().douyin })
        return sendJson(res, 200, { ok: true, douyin: world.updateConfig({ douyin: patch }).douyin })
      }
      const map = {
        login: () => world.douyinCall('loginStart'),
        login_poll: () => world.douyinCall('loginPoll'),
        selfcheck: () => world.douyinCall('selfcheck'),
        cleanup: () => world.douyinCall('cleanup', { mediaDays: Number(body.days) || 30 }),
        status: () => world.douyinStatus(),
      }
      const fn = map[act]
      if (!fn) return sendJson(res, 400, { ok: false, error: `设置页不支持 action=${act}` })
      try { return sendJson(res, 200, await fn()) } catch (e) { return sendJson(res, 200, { ok: false, error: String(e?.message || e) }) }
    }
    return sendJson(res, 404, { ok: false, error: `unknown ${req.method} ${p}` })
  }

  // ⭐ 2026-10-23 00:0x 主人：「世界之眼配置 404」。
  //    根因不是路由写错，是**拿不到 webServer**：插件只 inject 了 ['tools']，
  //    而 cordis 对没 inject 的服务，ctx.get('webServer') 现在（宿主新版）直接给 undefined，
  //    于是整段路由没挂 —— 设置页每个请求都 404，日志里只留一句「没有 webServer」。
  //    正确姿势是 cordis 的 ctx.inject(['webServer'], cb)：服务在才回调、不在就安静跳过，
  //    headless 子会话（没有 HTTP 服务）也不会因此加载不了插件。
  const mountRoutes = (cx) => {
    let mesh = null
    let ws = null
    try { ws = cx?.webServer } catch { ws = null }
    if (!ws?.register) { try { ws = cx?.get?.('webServer') } catch { ws = null } }
    if (!ws?.register) {
      world.logLine('没有 webServer —— 设置页的接口没挂（工具和心跳照常）')
      return
    }
    // Named WebServer routes take precedence over DSH's generic /api route.
    // Mounting under /api alone does not inherit the DSH session/Origin gate.
    const authorize = (req, res) => {
      res.setHeader('cache-control', 'no-store')
      const connection = cx.connection
      if (typeof connection?.requestRejection !== 'function') {
        sendJson(res, 503, { ok: false, error: 'host_auth_unavailable' })
        return false
      }
      const rejected = connection.requestRejection(req)
      if (rejected === undefined) return true
      sendJson(res, rejected === 403 ? 403 : 401, { ok: false, error: 'host_auth_required' })
      return false
    }
    const register = () => ws.register({
      kind: 'prefix',
      path: '/api/world-eye',
      handler: async (req, res) => {
        try {
          if (!authorize(req, res)) return
          await handle(req, res, new URL(req.url, 'http://127.0.0.1'))
        } catch (e) {
          sendJson(res, 500, { ok: false, error: e?.message || String(e) })
        }
      },
    })
    if (typeof cx.effect === 'function') cx.effect(register, 'world-eye: /api/world-eye 路由')
    else register()
    world.logLine('设置页接口已挂：/api/world-eye/*')

    /* 📱 手机 App「互联」页（2026-11-27 23:5x）：App 的 MeshApi 打 `/.dsh-mesh/v1/{status,tree,nodes,tasks}`，
       以前两端都没有这组路由，手机上进互联页只能看到 http_404。这里按 App 的契约把读口补上，
       数据仍是 collectDevices 那一份（和控制台 /api/devices 同源），会话控制还没接。 */
    const registerMesh = () => ws.register({
      kind: 'prefix',
      path: MESH_PREFIX,
      handler: async (req, res) => {
        try {
          if (!authorize(req, res)) return
          mesh ||= createMeshApi({ root: world.root, send: sendJson, readBody })
          await mesh(req, res, new URL(req.url, 'http://127.0.0.1'))
        } catch (e) {
          sendJson(res, 500, { ok: false, error: e?.message || String(e) })
        }
      },
    })
    if (typeof cx.effect === 'function') cx.effect(registerMesh, 'world-eye: /.dsh-mesh/v1 路由')
    else registerMesh()
    world.logLine('手机互联接口已挂：/.dsh-mesh/v1/*')
  }
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer', 'connection'], (cx) => {
        try { mountRoutes(cx) } catch (e) { world.logLine(`HTTP 路由没挂上：${e?.message || e}`) }
      })
    } else {
      mountRoutes(ctx)
    }
  } catch (e) {
    world.logLine(`HTTP 路由没挂上：${e?.message || e}`)
  }
}
