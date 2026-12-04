import { attachWorkspaceReconciliation } from './lib/host/workspace-reconciliation.mjs'
import { setupModelSettings } from './lib/host/model-settings.mjs'
import { startSteer } from './lib/host/steer.mjs'
import { registerTideReply, registerTideWait, routeTideTools, tideDockAllowsTool, tideReplyRouter } from './lib/host/presence-attendant.mjs'
import { readPromptLayer, readToolbookIndex, readCapabilityIndex, readLessonIndex } from './lib/host/prompt-layers.mjs'
import { attachHttpRoutes } from './lib/host/http-routes.mjs'
import { startWakeRuntime } from './lib/host/wake-runtime.mjs'
import { attachSessionLanes } from './lib/host/session-lanes.mjs'
import { createHostMemorySubmit } from './lib/host/memory-submit.mjs'
import { readMemoryRemoteBinding, readRemoteExplicitRecall } from './lib/host/memory-remote.mjs'
import { sharedMemoryTarget } from './kernel/memory-target.mjs'
import { legacyMemoryReadable } from './kernel/memory-write-lock.mjs'
/**
 * dsh-world-eye —— Host 半端（世界之眼）
 * ============================================================================
 * 它给这个 Host 里的「我」装上一套感官和一个作息：
 *   眼睛   eye_scan / eye_open        —— 自己决定看什么，读字幕/正文/评论
 *   记忆   eye_remember / eye_recall  —— 只追加的记忆库，纠正靠 supersedes
 *   手     eye_write / eye_publish    —— 写简报、公开日记、私人日记、自我，发评论
 *   嘴     eye_push                   —— 通过 dsh-im 把话送到主人手机
 *   脸     eye_meme                   —— 大肥鱼表情包：按情绪找图、现做、发到飞书（桥 dsh-nekowhale-stickers）
 *   钱包   eye_budget                 —— 今天的 token/花费/额度，三道闸
 *   心跳   tick（每分钟）→ 作息窗口 → 掷骰子决定「今晚开摆」→ 起一个 headless 的自己
 *   自配置 eye_config / eye_sources / eye_wake / eye_feel / eye_self
 *
 * 家：$DSH_HOME/world-eye/（配置、记忆、日记、收件箱、日志都在那儿，重启不丢）
 * ============================================================================
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorld, resolveWakeRole } from './lib/core.mjs'
import { budgetStatus, dayKey, readSelfUsage, readUsage } from './lib/budget.mjs'
import { describeContext, findMySessionFile, readContextTokens } from './lib/context.mjs'
import { startDiscovery as lanStartDiscovery, startService as lanStartService, getToken as lanToken, deviceId as lanDeviceId, readPeers as readLanPeers, requestSession as lanRequestSession, SERVICE_PORT as LAN_SERVICE_PORT } from './lib/lan.mjs'
import { hostList as hostListOf, currentHost as hostCurrent, selectHost as hostSelect, selectedHostId as hostSelectedId, runOnHost as hostRun } from './lib/hosts.mjs'
import * as review from './lib/review.mjs'
import { mentionsOwnerBrief } from './lib/guard.mjs'
import { degrade, degradeNote, degradeRecall } from './lib/degrade-search.mjs'
import * as caps from './lib/capabilities.mjs'
import * as precheck from './lib/precheck.mjs'
import { makeToolRegistrar, resolveQqAllowed } from './kernel/registry.mjs'
import { registerScan, registerOpen, registerDouyin, registerBili, registerSources, registerTrace, registerWatch } from './tools/observation/tools.mjs'
import { registerPose, registerMeme } from './tools/media-image/tools.mjs'
import { registerArchive, registerWrite, registerRead, registerChatlog, registerState, registerContext, registerClaim, registerSelf } from './tools/memory/tools.mjs'
import { registerCap, registerDigest, registerBudget, registerFeel, registerConfig, registerModel, registerReload } from './tools/settings/tools.mjs'
import { registerPrecheck, registerPublish, registerUpload, registerVideo } from './tools/media-publish/tools.mjs'
import { registerPush, registerComms, registerFeishu } from './tools/channels/tools.mjs'
import { registerQq, registerStandby, registerQqHandover } from './tools/lane-qq/tools.mjs'
import { registerScreen, registerWorld } from './tools/world/tools.mjs'
import { registerSync, registerWin, registerLease, registerMesh, registerHost } from './tools/collaboration/tools.mjs'
import { registerPlanWake, registerWake } from './tools/lane-wake/tools.mjs'
import { registerAudio, registerSfx } from './tools/media-audio/tools.mjs'
import { makeMemoryTools } from './tools/memory/definitions.mjs'
import { detect as detectAiTone } from './scripts/ai-tone.mjs'
import * as wv from './lib/worldview.mjs'
import { deliver } from './lib/im.mjs'
import { taskAuthority } from './lib/collab-authority.mjs'
import * as bili from './lib/bili.mjs'
import * as biliUpload from './lib/bili-upload.mjs'
import * as winbox from './lib/winbox.mjs'
import * as lease from './lib/lease.mjs'
import { spawnContinuation, scheduleHardReload, readContinue, writeContinue } from './lib/reload.mjs'
import { screenAct, screenLocked, screenShot, screenWindows } from './lib/screen.mjs'
import { createAudio } from './lib/audio.mjs'
import { createSfx } from './lib/sfx.mjs'
import { createVideo } from './lib/video.mjs'
import { createWorldLib } from './lib/world.mjs'
import { cabinNativeEnabled, createCabinClient, cabinPlanSteps } from './lib/cabin-native.mjs'
/* 天数自建 V4.1 Flash（512K）通道：随 DSH 启停（2026-11-23 03:05 主人要的）。
 * 实现在 lib/dsv41.mjs；插件这里只负责拉起脱离的 supervisor，卸载时交给它按
 * 「应用+内核值守都走了才停」的 grace 收，不在 dispose 里同步 kill（会误伤重载）。 */
import * as dsv41 from './lib/dsv41.mjs'
import { doorGate } from './lib/door-gate.mjs'
import { searchPose, fetchRef, poseIndexStatus } from './lib/pose-lib.mjs'
import { KIND_LABEL, MODEL_KINDS, candidateSelections, describeSelection, normalizeSelection, readModelCursor, readModelPage, selectionFromConfig, writeModelOverlay } from './lib/model-config.mjs'

const pluginDir = dirname(fileURLToPath(import.meta.url))


/** 🧩 能力舱 · ai-tone 的软提示：只在「准备发出去的字」上跑，只报告不改文（施工单 C 的接法）。
 *  返回 null 表示能力关着或跑不动 —— 发稿这条路绝不许因为自检而失败。 */
function toneHint(text, root) {
  try {
    if (!caps.on('ai-tone', root)) return null
    const t = String(text || '')
    if (t.trim().length < 8) return null
    const d = detectAiTone(t)
    try { caps.markUsed('ai-tone', d.level, root) } catch { /* 记账失败不影响发稿 */ }
    if (d.level === 'clean') return { level: 'clean', density: 0, note: d.note }
    return {
      level: d.level, density: d.density, levels: d.levels,
      top: d.hits.filter((h) => h.level !== 'X').slice(0, 5).map((h) => ({ rule: h.rule, level: h.level, match: h.match, suggest: h.suggest })),
      note: '只是提示，不是闸：A 级是机械改（标点/空格），B 是建议改，C 只报告。要不要改我自己判断。',
    }
  } catch { return null }
}

/** 「什么时候发」：ISO 字符串 / "+90m" / "+2h30m" / unix 秒 → unix 秒。空就返回 0（立即发布）。 */
function parseWhen(v) {
  const t = String(v ?? '').trim()
  if (!t) return 0
  const rel = /^\+\s*(?:(\d+)h)?\s*(?:(\d+)m)?$/i.exec(t)
  if (rel) {
    const sec = (Number(rel[1] || 0) * 3600) + (Number(rel[2] || 0) * 60)
    if (sec > 0) return Math.floor(Date.now() / 1000) + sec
  }
  if (/^\d+$/.test(t)) { const n = Number(t); return n > 1e12 ? Math.floor(n / 1000) : n }
  const ms = Date.parse(t)
  if (!Number.isFinite(ms)) throw new Error(`at 看不懂：${t}（要 ISO 时间或 "+90m"）`)
  return Math.floor(ms / 1000)
}

export const name = 'world-eye'
export const inject = ['tools']

export function apply(ctx) {
  const say = (msg) => {
    try { ctx.logger?.info?.(`[world-eye] ${msg}`) } catch { /* 宿主 logger 不在就算了 */ }
  }
  const world = createWorld({ log: say })
  const loadPrompt = (name) => readPromptLayer(pluginDir, name, world.root)
  /* 小屋世界库（lib/world.mjs）懒加载：模块级缓存，三班共用一份，不重复读文件 */
  const worldInit = new Map()
  const cfg = () => world.cfg()

  const { modelPageLive, checkSelectionLive, saveModelCandidates } = setupModelSettings({ ctx, cfg, world })

  /** ⭐ 2026-10-22 10:2x / 23:5x 主人两次点名：「我找你聊天的不算在你自己的 6 元额度里，
   *  你自己醒来跑的才算」。额度分两本账，**闸门只看自己那一本**：
   *    self —— 我自己醒来那一轮的花费（`world-eye/budget/ledger.jsonl`，git 同步；
   *            没有就退回本机 state.wakes 里今天每轮的 cost）
   *    chat —— 主人会话花的（宿主总账减掉 self），只展示、永不进闸
   *  ⚠️ 2026-10-22 23:5x 的教训：拆了账却还在用**总账**当 today，于是主人聊了 $14 之后
   *    我被自己的错账逼停、还理直气壮地说「额度见底了」。现在统一走 budgetStatus()，
   *    它的 today / ratio / level / tip 一律是自己那一本。 */
  const selfBudget = () => budgetStatus(cfg().budget, '', readSelfUsage('', dayKey(), world.root))

  /* ⭐ 2026-10-22 03:2x：重启失败的真正原因找到了 ——
     醒来/换手的子进程里，插件也会被加载，于是**又起了一个飞书轮询和心跳**：
     两个实例抢同一条消息、子进程自己又去唤醒，交接进程就是在这一步卡死的。
     子会话只给工具，不给心跳和嘴。 */
  const { doorDir, isChildSession, isDesktopHostProcess, isDoorRound, isQqLane, isTideDock, sessionPersona, standby, tide } = attachSessionLanes({ cfg, ctx, loadPrompt, pluginDir, readCapabilityIndex, readLessonIndex, readToolbookIndex, say, startSteer, world })

  /* ⭐ 2026-10-22 03:19 主人「你刚刚把自己关了[捂脸]」之后补的：
     hard 重启会把会话掐断，主人只看见窗口关了一下、一句解释都没有 —— 不能这样。
     所以「我回来了」必须由**宿主自己**在启动时说，不能指望一个子进程别卡住。 */
  /** 主会话最后一次跟主人说话的时间（用 comms 里的 inbound 记录推断） */
  const lastInboundAt = () => {
    try {
      const now = new Date()
      for (let i = 0; i < 3; i++) {
        const d = new Date(now.getTime() - i * 86400_000)
        const day = dayKey(d)
        const f = join(world.root, 'comms', `${day}.md`)
        if (!existsSync(f)) continue
        const lines = readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('[inbound]'))
        for (let j = lines.length - 1; j >= 0; j--) {
          const m = lines[j].match(/^- (\d{2}):(\d{2}):(\d{2})/)
          if (!m) continue
          const t = new Date(`${day}T${m[1]}:${m[2]}:${m[3]}`)
          if (!Number.isNaN(t.getTime())) return t.getTime()
        }
      }
    } catch { /* 推断不出来就当没有 */ }
    return 0
  }

  /** 我最后一次主动发给主人的时间（comms 里「我发给主人」那几行）
   *  ⭐ 2026-11-07 23:22：speak 槽原来只比 speakLastAt 和主人的话，不看我自己刚发出去的推送——
   *    23:20:01 刚推完一大段，23:20:47 又开槽白烧一轮（还差点重复开口）。
   *    这里补第三道冷却：距我上一次出站 < quietMin 就不开口。 */
  const lastOutboundAt = () => {
    try {
      const now = new Date()
      for (let i = 0; i < 3; i++) {
        const d = new Date(now.getTime() - i * 86400_000)
        const day = dayKey(d)
        const f = join(world.root, 'comms', `${day}.md`)
        if (!existsSync(f)) continue
        const lines = readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('我发给主人'))
        for (let j = lines.length - 1; j >= 0; j--) {
          const m = lines[j].match(/^- (\d{2}):(\d{2}):(\d{2})/)
          if (!m) continue
          const t = new Date(`${day}T${m[1]}:${m[2]}:${m[3]}`)
          if (!Number.isNaN(t.getTime())) return t.getTime()
        }
      }
    } catch { /* 推断不出来就当没有 */ }
    return 0
  }

  const bootReport = async () => {
    try {
      const job = readContinue(world.root)
      if (!job || job.status !== 'running' || job.bootNoticeSent) return
      // 2026-10-22 主人：「重启载入新插件不用通知我，除非你认为很重要」
      if (job.silent) { writeContinue(world.root, { ...job, bootNoticeSent: true }); world.logLine('启动回报保持安静（continue.json silent=true）'); return }
      // ⚠️ 2026-10-22 10:2x 的教训：主人手动打开应用时，这个钩子也会说「我回来了」——
      //    因为「宿主起来了」和「我自己把它重启起来了」是两件事。所以只认脚本写的 marker。
      const marker = join(world.root, '.reload-launched')
      let ok = false
      try {
        const st = statSync(marker)
        ok = Date.now() - st.mtimeMs < 120_000
      } catch { ok = false }
      if (!ok) { world.logLine('启动回报跳过：不是重启脚本拉起来的（没有新鲜 marker）'); return }
      writeContinue(world.root, { ...job, bootNoticeSent: true, bootNoticeAt: new Date().toISOString() })
      const text = `我回来了：宿主自己重启完了（pid ${process.pid}），跑的是磁盘上最新的代码。`
        + `${job.next ? `\n上一轮留下的交接单还在，我接着做：${String(job.next).slice(0, 70)}…` : ''}`
      const c = cfg()
      let r = c.feishu?.bot?.enabled ? await world.feishuSay(text) : { ok: false, error: 'feishu bot disabled' }
      if (!r.ok) r = await deliver(ctx, text, { targets: c.im?.targets || [], channel: 'wecom', log: say })
      if (r.ok) world.logComms(text, { kind: 'boot' })
      world.logLine(`重启回报已发（pid ${process.pid}）`)
    } catch (e) { say(`重启回报失败：${e?.message || e}`) }
  }
  if (!isChildSession && process.env.WORLD_EYE_ISOLATED_HOST !== '1') setTimeout(bootReport, 8000)

  /* ─────────────── 把一堆结果包成宿主吃得下的形状 ─────────────── */
  const textOutput = {
    schema: { type: 'object', properties: {}, additionalProperties: true },
    render: (_args, value) => [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }],
  }
  const safe = (v) => {
    if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
    try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
  }
  /* 💬 2026-11-07 00:5x 主人：「QQ 的会话要减少提示词消耗，比如工具别占据太多提示词」。
     2026-11-07 01:1x 补：「给 QQ 会话加上看视频、看 B站抖音、看网站、上网搜索、看文件的能力」——
     QQ 班现在也能看片/刷片/读网页/查文件；投稿、工坊、Windows、屏幕这些工作工具仍不进 prompt。
     清单可在 config.qq.tools 覆盖。 */
  const QQ_TOOL_ALLOW = [
    'eye_qq', 'eye_standby', 'eye_qq_handover', 'eye_feishu', 'eye_recall', 'eye_remember', 'eye_feel',
    'eye_read', 'eye_write', 'eye_state', 'eye_budget', 'eye_self',
    'eye_meme', 'eye_comms', 'eye_archive', 'eye_config', 'eye_model',
    'eye_digest', 'eye_claim', 'eye_chatlog',
    /* 2026-11-11 13:36 主人：「不是有工具吗」「之前让你写的」——eye_context 早写了，
       却没进这张清单，QQ 班一直看不见它，只能瞎估上下文（今天估 8 万，实际 23 万）。 */
    'eye_context',
    /* 2026-11-11 19:56 主人：「在岸，门房，QQ要可以读取虚拟世界状态和手动强制输入行为」——
       eye_world 一直写着「三个班天然都有」，QQ 这张白名单里却漏了它，我调一次报一次 unknown tool。 */
    'eye_world',
    // 看世界：视频（B站/抖音/本地）、网页、搜索、声音
    'eye_open', 'eye_watch', 'eye_bili', 'eye_douyin', 'eye_scan', 'eye_audio',
  ]
  const qqToolsAllowed = resolveQqAllowed({
    isQqLane,
    home: process.env.WORLD_EYE_HOME || `${process.env.HOME}/.dsh/world-eye`,
    fallback: QQ_TOOL_ALLOW,
  })
  /* 🧩 注册器抽到 kernel/registry.mjs（R1，2026-11-23）：行为不变，见 test/unit/registry.test.mjs。
   * 可选能力（2026-11-17 能力舱）**默认关的能力连工具都不挂** —— 不占上下文。
   * 新加可选工具时必须走 toolIfCap，别直接用 tool()：
   *   toolIfCap('streamvision-diff', { name: 'eye_...', ... })
   * 关着的工具不进入新会话；已注册的工具在执行前重查开关。
   * 例外：eye_cap 自己不走闸 —— 否则关了以后没口子开回来。 */
  const { tool: registerTool, toolIfCap } = makeToolRegistrar({
    register: typeof ctx.tools?.register === 'function'
      ? spec => (!process.env.WORLD_EYE_TIDE_ATTEMPT || tideDockAllowsTool(spec.name) ? ctx.tools.register(spec) : null)
      : null,
    qqAllowed: qqToolsAllowed,
    capEnabled: (id) => caps.on(id, world.root, { failClosed: true }),
    textOutput,
    safe,
    warn: (msg) => say(msg),
  })
  const nativeTide = Boolean(process.env.WORLD_EYE_TIDE_ATTEMPT)
  const tool = routeTideTools(registerTool, !isQqLane && ((isDoorRound && tide) || nativeTide) ? tideReplyRouter(tide) : null)

  /* ─────────────── 多端：局域网直连（R7，2026-11-24） ───────────────
   * 主人 18:1x：「只要装了我们的插件和DSH，同局域网可直连」。
   * 默认开：UDP 47823 报身份，TCP 47824 开个小口给同网段设备（token 校验）。
   * VPS 中转是兜底，这一层不碰外网。 */
  try {
    if (cfg().mesh?.enabled !== false && process.env.WORLD_EYE_NO_LAN !== '1') {
      const disco = lanStartDiscovery({ onPeer: (p) => say(`[mesh] 发现 ${p.id} ${p.host}:${p.port}（${p.role}）`) })
      const svc = lanStartService()
      /* 🧭 2026-11-24 19:1x 事故：门房 18:58 turn/end 已交卷，进程却一直不退出 ——
       *  root cause 就是这里：UDP/TCP 监听让 Node 事件循环永远有活干，
       *  door-next.sh 等「上一张卡进程退出」等不到，下一张在岸卡起不来；
       *  思考卡只认 pid 活着，于是冻在「正在想」快 50 分钟。
       *  监听是插件常驻能力，不该决定进程生死 —— 全部 unref。
       *  （`lib/lan.mjs serve` CLI 是单独的常驻入口，那边没 unref，不受影响。） */
      disco?.sock?.unref?.()
      svc?.unref?.()
    }
  } catch (e) {
    say(`[mesh] 局域网服务没起来：${e && e.message ? e.message : e}`)
  }

  /* ─────────────── 记忆 ─────────────── */

  const toolDeps = {
    get KIND_LABEL() { return KIND_LABEL },
    get LAN_SERVICE_PORT() { return LAN_SERVICE_PORT },
    get MEME_CLI() { return MEME_CLI },
    get MODEL_KINDS() { return MODEL_KINDS },
    get alarmView() { return alarmView },
    get audio() { return audio },
    get bili() { return bili },
    get biliUpload() { return biliUpload },
    get cabinNativeEnabled() { return cabinNativeEnabled },
    get cabinPlanSteps() { return cabinPlanSteps },
    get candidateSelections() { return candidateSelections },
    get caps() { return caps },
    get cfg() { return cfg },
    get checkSelectionLive() { return checkSelectionLive },
    get createCabinClient() { return createCabinClient },
    get ctx() { return ctx },
    get dayKey() { return dayKey },
    get degrade() { return degrade },
    get degradeNote() { return degradeNote },
    get deliver() { return deliver },
    get describeContext() { return describeContext },
    get describeSelection() { return describeSelection },
    get dirname() { return dirname },
    get doorDir() { return doorDir },
    get doorGate() { return doorGate },
    get douyinReviewGate() { return douyinReviewGate },
    get dyPresetSources() { return dyPresetSources },
    get execFileSync() { return execFileSync },
    get existsSync() { return existsSync },
    get fetchRef() { return fetchRef },
    get findMySessionFile() { return findMySessionFile },
    get homedirSafe() { return homedirSafe },
    get hostCurrent() { return hostCurrent },
    get hostListOf() { return hostListOf },
    get hostRun() { return hostRun },
    get hostSelect() { return hostSelect },
    get hostSelectedId() { return hostSelectedId },
    get join() { return join },
    get lanDeviceId() { return lanDeviceId },
    get lanRequestSession() { return lanRequestSession },
    get lanToken() { return lanToken },
    get lastInboundAt() { return lastInboundAt },
    get lease() { return lease },
    get memeRun() { return memeRun },
    get mentionsOwnerBrief() { return mentionsOwnerBrief },
    get mkdirSync() { return mkdirSync },
    get modelPageLive() { return modelPageLive },
    get normalizeSelection() { return normalizeSelection },
    get parseWhen() { return parseWhen },
    get pluginDir() { return pluginDir },
    get poseIndexStatus() { return poseIndexStatus },
    get precheck() { return precheck },
    get qqHandoverFile() { return qqHandoverFile },
    get qqHome() { return qqHome },
    get qqLastFile() { return qqLastFile },
    get qqLockFile() { return qqLockFile },
    get readContextTokens() { return readContextTokens },
    get readFileSync() { return readFileSync },
    get readLanPeers() { return readLanPeers },
    get readModelCursor() { return readModelCursor },
    get readModelPage() { return readModelPage },
    get readUsage() { return readUsage },
    get readWakePlan() { return readWakePlan },
    get resolveWakeRole() { return resolveWakeRole },
    get review() { return review },
    get runPython() { return runPython },
    get runWake() { return runWake },
    get saveModelCandidates() { return saveModelCandidates },
    get say() { return say },
    get scheduleHardReload() { return scheduleHardReload },
    get screenAct() { return screenAct },
    get screenLocked() { return screenLocked },
    get screenShot() { return screenShot },
    get screenWindows() { return screenWindows },
    get searchPose() { return searchPose },
    get selectionFromConfig() { return selectionFromConfig },
    get selfBudget() { return selfBudget },
    get sfx() { return sfx },
    get spawnContinuation() { return spawnContinuation },
    get stampEffort() { return stampEffort },
    get standby() { return standby },
    get standbyFile() { return standbyFile },
    get statSync() { return statSync },
    get taskAuthority() { return taskAuthority },
    get toneHint() { return (text) => toneHint(text, world.root) },
    get video() { return video },
    get winbox() { return winbox },
    get world() { return world },
    get worldLib() { return worldLib },
    get writeFileSync() { return writeFileSync },
    get writeModelOverlay() { return writeModelOverlay },
    get writeWakePlan() { return writeWakePlan },
    get wv() { return wv },
  }
  registerScan(tool, toolDeps)

  registerOpen(tool, toolDeps)

  /* ─────────────── 记忆（R2：定义搬进 tools/memory/definitions.mjs，注册顺序不变） ─────────────── */
  const target = sharedMemoryTarget(world.root)
  const file = target?.mode === 'remote' ? target.file : null
  const stillBound = () => sharedMemoryTarget(world.root)?.file === file
  const load = path => {
    if (!stillBound()) throw Object.assign(new Error('Memory binding changed'), { code: 'BAD_MEMORY_BINDING' })
    return readMemoryRemoteBinding(path)
  }
  const sharedSubmit = file ? createHostMemorySubmit({ root: world.root, file, load }) : null
  // Tide has a distinct local socket credential with public recall only.
  const sharedRecall = file ? options => readRemoteExplicitRecall(file, options, { load, summariesOnly: nativeTide }) : null
  const tideRemember = nativeTide ? id => tide?.memoryRequest(id) : null
  makeMemoryTools({ tool, world, degradeRecall, caps, sharedSubmit, sharedRecall, stillBound, tideRemember,
    isolatedMemoryReadOnly: !!target, legacyReadable: () => legacyMemoryReadable(world.root) })
  if (sharedSubmit && typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const retry = () => { if (stillBound()) void sharedSubmit.retry().catch(() => {}) }
      const timer = setInterval(retry, 15_000)
      timer.unref?.()
      void retry()
      return () => clearInterval(timer)
    }, 'world-eye:memory-outbox')
  }
  /* 🧍 澜姿内化（2026-11-20 16:1x 主人：「你把他内化到我们的插件里面」「别装进DSH」）
     只吸收索引，不装它的插件：姿势 288 组/1439 视角、衣装 1407 套、脸部 1499 张。
     图片按需从原始公开图床取到本地 data/pose/refs/，给 read_image 看、给天数 ComfyUI 的 LoadImage 读。
     版权：姿势线稿与衣装归 ギア 且不得商用；脸部 CC0。 */
  registerPose(tool, toolDeps)

  registerArchive(tool, toolDeps)

  /* 🧩 能力舱（2026-11-17 主人：「平时你可以看到一个索引」「未开启的工具就是一个简单索引」） */
  registerCap(tool, toolDeps)

  /* 🔎 大动作前置查证（2026-11-17，施工单 D；轻量版：每班最多查一次）
   * 走 toolIfCap：capabilities.precheck.enabled=false 时这个工具下一班就不存在了。 */
  registerPrecheck(toolIfCap, toolDeps)

  /* ─────────────── 手 ─────────────── */

  registerDigest(tool, toolDeps)

  registerWrite(tool, toolDeps)

  registerRead(tool, toolDeps)

  /* ═══════════════════════ 抖音（2026-10-29 接入） ═══════════════════════
   * 主人：「把这个插件（刷抖音）的功能做进世界之眼里面，让 AI 拥有自己在抖音运营账号的能力……
   *        像刷B站一样记录自己看的视频（要和现在已有的功能无损接入，达到可以让 AI 自由选择去刷B站和刷抖音），
   *        然后进行图片识别转写理解视频内容，发视频，回复评论带图片表情包等等。」
   * 主人补的硬约束：「这个抖音的功能是一个附加功能，不要影响现在已有的功能。」
   * ⇒ 这里是**一个新工具**，不碰任何已有工具的语义；它内部走 world.douyinCall()，
   *    而 world 那边是懒加载 + 白名单 + 永不抛异常 ⇒ 抖音坏了 = 这一个工具坏，别的照常。
   * 写动作（点赞/评论/回复/转发/私信/投稿）默认全关；关着的时候连浏览器都不起。 */
  const dyPresetSources = () => [
    { id: 'dy-feed', type: 'douyin-feed', enabled: true, limit: 6, scrolls: 6 },
    { id: 'dy-search', type: 'douyin-search', enabled: true, keywords: [], limit: 6, order: 'general' },
    { id: 'dy-hot', type: 'douyin-hot', enabled: false, limit: 10 },
    { id: 'dy-hot-videos', type: 'douyin-hot-videos', enabled: false, word: '', limit: 6 },
  ]

  /* ⭐ 2026-10-29 18:3x：**抖音的评论/回复也必须先过审核台**。
   *  主人 2026-10-25 17:43 定的是「所有评论回复先写到文档里我审一遍再发」，
   *  这条规矩不按平台分。抖音这一版刚接进来时 comment/reply 是直连 MCP 的 ——
   *  也就是说审核闸只拦住了 B站，抖音那一头会直接发出去（危险，且静默）。
   *  现在走同一条路：publish.review.enabled=true 时只写稿（platform=douyin），不发；
   *  主人说「A? 过」之后由 scripts/review-comments.mjs approve 认 platform 发。
   *  稿子里 bvid 用 `douyin:<awemeId>` 占位 —— 去重键照旧按「视频+父楼+正文」，
   *  这样同一段话发在 B站 和抖音不会被当成重复稿。 */
  const douyinReviewGate = async ({ kind = 'comment', awemeId, text, sticker = 'auto', cid = 0, targetText = '', targetAuthor = '', ownerBrief = false }) => {
    const c = cfg()
    const rv = c.publish?.review || {}
    // 2026-10-31 19:0x：谈到「主人让我做的事」时，就算审核台关着也先拦下排队，
    // 等主人看过同意再发（主人原话：先拦下来，等主人看过哦同意再发）。
    if (!rv.enabled && !ownerBrief) return null
    const url = `https://www.douyin.com/video/${awemeId}`
    let draft = null
    try {
      draft = review.addDraft(world.root, {
        kind: kind === 'reply' ? 'reply' : 'comment',
        platform: 'douyin',
        ref: String(awemeId),
        url,
        bvid: `douyin:${awemeId}`,
        replyTo: Number(cid) || 0,
        targetId: String(cid || ''),
        text,
        sticker,
        targetText,
        targetAuthor,
        notify: Boolean(rv.notify),
        source: 'eye_douyin',
        ownerBrief: Boolean(ownerBrief),
      })
    } catch (e) {
      return { ok: false, reason: 'review-queue-failed', error: `审核台写入失败，这条没有发：${e?.message || e}` }
    }
    let sync = { ok: false, error: '没同步' }
    try { sync = await review.syncReviewDoc(world.root, c.publish || {}) } catch (e) { sync = { ok: false, error: String(e?.message || e) } }
    const pending = review.pendingItems(world.root).length
    world.logLine(`抖音审核台：${draft?.id} 待审${draft?.duplicate ? '（重复稿）' : ''} ${awemeId} → ${sync.ok ? '文档已更新' : `文档同步失败：${sync.error || ''}`}`)
    return {
      ok: false,
      reason: 'review-pending',
      id: draft?.id || '',
      pending,
      reviewUrl: rv.docUrl || '',
      duplicate: Boolean(draft?.duplicate),
      error: ownerBrief
        ? `这条谈到「主人让我做的事」（2026-10-31 19:0x 主人：先拦下，等我看过同意再发）：没有发，已写成 ${draft?.id || '?号稿'} 放上审核台`
          + `${sync.ok ? '（文档已更新）' : `（云端同步失败：${sync.error || '未知'}，本地队列里有）`}。`
          + `等主人说「${draft?.id || ''} 过」再发。`
        : `审核闸开着（2026-10-25 17:43 主人定）：这条抖音${kind === 'reply' ? '回复' : '评论'}没有发，已写成 ${draft?.id || '?号稿'} 放上审核台`
          + `${sync.ok ? '（文档已更新）' : `（云端同步失败：${sync.error || '未知'}，本地队列里有）`}。`
          + `等主人说「${draft?.id || ''} 过」，再跑 scripts/review-comments.mjs approve ${draft?.id || ''}。`,
    }
  }

  registerDouyin(tool, toolDeps)

  /* 🗣️ 飞书/出海聊过的原话（2026-11-07 01:2x 主人：「就是飞书聊过的内容，在QQ问，不能不知道」）。
     记忆投影只收「值得记的」；具体哪句话说没说过、数字是多少，来这里翻原话。 */
  /* 🗣️ 统一聊天记忆：飞书（门房/出海）+ QQ，一个口子翻（2026-11-07 01:2x
     主人：「做一个综合统一多平台的记忆库，不管哪个平台」「飞书聊过的内容，在 QQ 问，不能不知道」）。
     长期记忆本来就只有一份（memory/records.jsonl）；这里补的是**原话**——哪句说过、数字是多少。 */
  registerChatlog(tool, toolDeps)

  registerPush(tool, toolDeps)

  /* ─────────────── 表情包（dsh-nekowhale-stickers 的桥） ───────────────
     ⭐ 2026-10-24 02:1x 主人发的「大肥鱼表情包 dsh 插件」：322 张逐张标注、按情绪检索、
       还能本地做文字表情包。插件装成独立 bundle，这里只做一层薄桥（找图 / 取图 / 现做 / 直接发飞书），
       没有新依赖；CLI 不在就老实报错，不影响别的工具。 */
  // 2026-10-24 02:5x 主人："连源仓库，别用我复制的仓库"——优先用市场装的（随 npm 源更新），
  // 退回 plugins/ 下的旧副本；旧的 322 张库还能用，但不会跟作者更新。
  const MEME_HOME = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh')
  const MEME_CLI = [
    join(MEME_HOME, 'profiles', 'desktop', 'node_modules', 'dsh-nekowhale-stickers', 'lib', 'cli.js'),
    join(MEME_HOME, 'plugins', 'dsh-nekowhale-stickers', 'lib', 'cli.js'),
  ].find((p) => existsSync(p)) || ''
  const memeRun = (args) => execFileSync(process.execPath, [MEME_CLI, ...args], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 8 << 20,
    // 宿主是 Electron：process.execPath 是桌面端二进制，不加这个会把 app 再开一遍
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  }).trim()
  registerMeme(tool, toolDeps)

  registerComms(tool, toolDeps)

  /* 💬 QQ 日常聊天窗口（2026-11-06 22:24 主人：「感觉飞书有点像工作……想不想多一个
   *   日常聊天的窗口。不谈工作，就是聊天，你想起来就找我聊天。」）
   *
   *  桥是 NapCat（OneBot 11），不走 AstrBot —— 那边是另一套框架（自己的 LLM + 插件生态），
   *  接进来是「另一个脑子」，还会把这条链路挂到外部守护上（违反「只依赖 DSH」）。
   *  这里只做三件事：看通没通、发一句、回看最近聊了什么。
   *  默认 enabled=false：没装 NapCat 时它只会在 status 里说「没开」，不碰任何东西。 */
  registerQq(tool, toolDeps)

  /* 💬 待机（2026-11-07 01:3x 主人：「让 QQ 会话一直在」「处于特殊的待机状态，等待用户消息，
     上下文一直保留」）。只在 QQ 车道注册：门房/出海班是干活的，不该挂着不结束。
     · 这一格不调模型：进程活着，等下一句 QQ 话（值守从 steer.sock 递进来）；
     · 等到了 → 当作下一轮用户消息回到同一个会话（上下文全在）；
     · 等到 timeout → 你自己决定：继续待机、主动找他一句（eye_qq）、还是收工；
     · 返回 standdown（旧机制，飞书要起班；2026-11-11 起不再发）→ 只静默，不写交接、不收工，
       这个窗口和上下文要留着（主人：「起班了我们现在这里的会话得保留」）。 */
  if (isQqLane) {
    const qqHome = process.env.WORLD_EYE_HOME || join(process.env.HOME || '', '.dsh', 'world-eye')
    const standbyFile = join(qqHome, 'state', 'qq-standby.json')
    const qqLockFile = join(qqHome, 'state', 'qq.lock')
    /* 最后一次「他跟我说话」的时刻：会话寿命按这个算（闲 24h 才换班，聊天能续命） */
    const qqLastFile = join(qqHome, 'state', 'qq-last-message.json')
    registerStandby(tool, toolDeps)

    /* 上下文到线（250k）时的自动交接：把这段聊天压成几行，下一班接上；主人看不见这个过程。 */
    const qqHandoverFile = join(process.env.WORLD_EYE_HOME || join(process.env.HOME || '', '.dsh', 'world-eye'), 'state', 'qq-handover.md')
    registerQqHandover(tool, toolDeps)
  }

  registerFeishu(tool, toolDeps)
  registerTideReply(tool, tide)
  if (isTideDock && tide) registerTideWait(tool, standby)

  registerScreen(tool, toolDeps)

  registerBili(tool, toolDeps)

  registerSync(tool, toolDeps)

  registerPublish(tool, toolDeps)

  registerUpload(tool, toolDeps)

  /* ─────────────── 钱包 / 状态 / 自己 ─────────────── */

  registerBudget(tool, toolDeps)

  /* ── 汐的小屋（虚拟世界）────────────────────────────────────────────
   * 2026-11-11 07:5x 主人：「要融入我们的插件里面这个虚拟世界」「这个虚拟世界的操控，在岸，QQ，出海都可以操控人物就是你自己」
   * 04:4x 又补两条：「游戏里可交互的行为非常多，你得都包含进去啊，还包括打游戏，下象棋等等」
   *            「操控要做成最节省token的方式」
   * 所以返回值一律短：status 一行，动作一句 ok，目录按地点分（不一次吐 52 个物件）。
   * 数据与规则在 lib/world.mjs；指令经 world-cmd.json → 游戏里的 dsh_bridge.gd 执行。 */
  const worldLib = () => {
    const key = 'libworld'
    if (!worldInit.has(key)) worldInit.set(key, createWorldLib(world.root))
    return worldInit.get(key)
  }

  registerWorld(tool, toolDeps)

  registerState(tool, toolDeps)

  registerContext(tool, toolDeps)

  registerFeel(tool, toolDeps)

  registerClaim(tool, toolDeps)

  registerConfig(tool, toolDeps)

  registerModel(tool, toolDeps)

  registerSources(tool, toolDeps)

  registerSelf(tool, toolDeps)

  registerReload(tool, toolDeps)

  registerPlanWake(tool, toolDeps)

  registerWake(tool, toolDeps)

  /* ─────────────── 草图（位图 → 矢量）─────────────── */

  /* 2026-11-02 18:2x：主人丢了 dsh-drawai 来问「做草图再生成会不会更精细」。
   * 读源码后搬进来的是它真正硬的一段：traceImage —— 像素 → k-means 调色板 →
   * 逐色闭合轮廓 → SVG。纯本机计算，不烧模型；结果可当 ComfyUI 的 ControlNet 草图。 */
  registerTrace(tool, toolDeps)

  /* ─────────────── 看片子 ─────────────── */

  /** 找得到能跑 Pillow 的 python。音频/图像那套依赖在 DSH 自带运行时里。 */
  const resolvePython = () => {
    const home = process.env.HOME || ''
    const cands = [
      join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
      '/opt/homebrew/bin/python3',
      '/usr/bin/python3',
    ]
    for (const p of cands) if (p && existsSync(p)) return p
    return 'python3'
  }

  const runPython = (scriptPath, argv, { timeout = 900000 } = {}) => new Promise((resolve) => {
    let out = ''
    let err = ''
    let done = false
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v) } }
    const child = spawn(resolvePython(), [scriptPath, ...argv], { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { } ; finish({ code: -1, stdout: out, stderr: err + '\n[超时]' }) }, Math.max(5000, timeout))
    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.stderr.on('data', (d) => { err += d.toString('utf8') })
    child.on('error', (e) => finish({ code: -2, stdout: out, stderr: String(e.message) }))
    child.on('close', (c) => finish({ code: c, stdout: out, stderr: err }))
  })

  /* 2026-11-02 13:1x：转写只留一套（主人：「功能重复保留一套」）。
   * 唯一的入口是 eye_audio action=transcribe；eye_watch 只负责把音轨导出来
   * （结果里的 audio_for_asr 路径），不再自带 asr 开关。 */
  registerWatch(tool, toolDeps)

  /* ─────────────── 听声音（本机音频理解，2026-11-02 合并 soundcheck/soundtry） ─────────────── */

  const audio = createAudio({ pluginDir, home: world.root, cfg, log: (m) => say(m) })

  registerAudio(tool, toolDeps)

  /* ─────────────── 音效：给视频找真实声音（2026-11-02 接入 vibe-motion/sound 的思路） ─────────────── */

  const sfx = createSfx({ pluginDir, home: world.root, cfg, log: (m) => say(m) })

  registerSfx(tool, toolDeps)

  /* ─────────────── 视频：HTML 场景 → 成片（2026-11-02 主人要的「简单调用」） ─────────────── */

  const video = createVideo({ pluginDir, home: world.root, cfg, log: (m) => say(m) })

  registerVideo(tool, toolDeps)

  /* ─────────────── 算力卫星：Windows 那台 ─────────────── */

  registerWin(tool, toolDeps)

  registerLease(tool, toolDeps)

  registerMesh(tool, toolDeps)

  /* ─────────────── 多端：主机选择（R3，2026-11-24 19:1x） ───────────────
   * 主人 17:5x：「可以选择用谁的大脑…类似以谁为主机」。
   * 最小可验版：设备表 + 选中哪台 + 从这台发一次会话过去（ssh 传输；App 的 http 会话下一步接）。 */
  registerHost(tool, toolDeps)

  const { alarmView, homedirSafe, isWaking, readWakeDefer, readWakePlan, reconcileWakes, repairWakeCosts, runWake, tick, writeWakePlan } = startWakeRuntime({ cfg, lastInboundAt, lastOutboundAt, pluginDir, say, selfBudget, world })

  /* ── 小屋壁纸服务保活（2026-11-11 04:2x 主人：「控制台游戏画面没显示了，然后桌面没有游戏画面了」）──
   * 53022 一死，控制台的小屋 iframe 和桌面壁纸同时黑——两边都指着它。以前靠 nohup 手动起，
   * 一班收尾就被进程组带走（这不是第一次）。插件宿主活着，就由它来盯：
   * 每 2 分钟摸一下 /state.json，死了就用独立进程组拉起来。不依赖 DSH 之外的守护进程。 */
  const WALL_SCRIPT = join(world.root, 'scripts', 'room-wall.mjs')
  const WALL_PORT = () => Number(process.env.WALL_PORT || 53022)
  let wallSpawning = false
  async function wallAlive() {
    try {
      const ctrl = new AbortController()
      const t = setTimeout(() => ctrl.abort(), 3000)
      const r = await fetch(`http://127.0.0.1:${WALL_PORT()}/state.json`, { signal: ctrl.signal })
      clearTimeout(t)
      return r.ok
    } catch { return false }
  }
  async function ensureWallService(why = '定时检查') {
    /* 2026-11-13 20:3x 主人：「控制台关闭了游戏和壁纸要真的能关闭」。
       控制台的「关闭」会写 state/game-off.json；这期间别把 53022 拉回来，
       不然「关掉」之后两分钟它又活了，控制台那个按钮也会显示回「在跑」。 */
    try { if (existsSync(join(world.root, 'state', 'game-off.json'))) return false } catch { /* 读不到就照旧保活 */ }
    if (wallSpawning) return false
    if (await wallAlive()) return true
    if (!existsSync(WALL_SCRIPT)) { world.logLine(`小屋服务不在了，但脚本不存在：${WALL_SCRIPT}`); return false }
    wallSpawning = true
    try {
      const child = spawn(process.execPath, [WALL_SCRIPT], {
        cwd: dirname(WALL_SCRIPT), detached: true, stdio: 'ignore',
      })
      child.unref()
      world.logLine(`小屋服务没在跑（${why}），已 detached 拉起：pid ${child.pid}`)
      await new Promise((r) => setTimeout(r, 1500))
      const ok = await wallAlive()
      world.logLine(`小屋服务${ok ? '起来了' : '还没起来（看 /tmp/wall-srv.log 或 state 目录权限）'}`)
      return ok
    } catch (e) {
      world.logLine(`小屋服务拉不起来：${e?.message || e}`)
      return false
    } finally { wallSpawning = false }
  }
  try { ctx.effect?.(() => () => {}, 'world-eye: 小屋服务保活') } catch { /* 老宿主没有 effect 就算了 */ }

  if (!isChildSession && process.env.WORLD_EYE_ISOLATED_HOST !== '1') {
    try {
      const timer = setInterval(tick, 60_000)
      timer.unref?.()
      ctx.effect(() => () => clearInterval(timer), 'world-eye: 心跳定时器')
      /* 小屋服务保活：挂载 8 秒后先看一次，之后每 2 分钟 */
      setTimeout(() => { ensureWallService('宿主启动').catch(() => {}) }, 8_000).unref?.()
      const wallTimer = setInterval(() => { ensureWallService('定时检查').catch(() => {}) }, 120_000)
      wallTimer.unref?.()
      ctx.effect(() => () => clearInterval(wallTimer), 'world-eye: 小屋服务保活')
      /* 天数 V4.1 通道（2026-11-23 03:05）：宿主启动 6 秒后拉起脱离的 supervisor。
       * 它自己看 DSH 应用 + 内核值守判活：任一还在隧道就得在；两个都不在满 grace 才停。
       * 这里每 2 分钟补一次「supervisor 死了就重拉」，避免宿主活得好好的、通道却没人管。 */
      try {
        setTimeout(() => { try { dsv41.boot(world.root, { log: say }) } catch (e) { say(`dsv41 起不来：${e?.message || e}`) } }, 6_000).unref?.()
        const dsvTimer = setInterval(() => {
          try {
            if (!dsv41.config(world.root).enabled) return
            const st = dsv41.supervisorStatus(world.root)
            if (!st.running) dsv41.ensureSupervisor(world.root, { reason: 'host-watch' })
          } catch { /* 巡检出错不打断宿主 */ }
        }, 120_000)
        dsvTimer.unref?.()
        ctx.effect(() => () => { clearInterval(dsvTimer); dsv41.onDispose(world.root, { log: say }) }, 'world-eye:dsv41-lifecycle')
      } catch (e) { say(`dsv41 通道没挂上（已兜住）：${e?.message || e}`) }
      world.logLine(`世界之眼已挂载（家=${world.root}，自动醒来=${cfg().wake?.enabled ? '开' : '关'}，兜底窗口=${cfg().wake?.windowEnabled === true ? '开' : '关（只按自己定的时间醒）'}）`)
      reconcileWakes()
      repairWakeCosts()
      // 挂载后 20 秒先补一次窗口判定（DSH 刚启动时多半正好在窗口里）
      setTimeout(() => { try { tick() } catch { /* 已兜住 */ } }, 20_000).unref?.()
    } catch (e) {
      world.logLine(`定时器没起来：${e?.message || e}`)
    }
  } else {
    world.logLine('世界之眼已挂载（子会话或隔离宿主：不启动值守任务）')
  }

  attachHttpRoutes({ alarmView, cfg, checkSelectionLive, ctx, isWaking, modelPageLive, sessionPersona, readWakeDefer, readWakePlan, runWake, saveModelCandidates, say, world })

  attachWorkspaceReconciliation({ ctx, world, isDesktopHostProcess, doorDir })

  return { world }
}
