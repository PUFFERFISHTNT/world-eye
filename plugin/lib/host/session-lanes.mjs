import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tideSession } from './presence-attendant.mjs'
import { ensureKernelHost } from '../kernel.mjs'
import { isWakeTaskArgv, readWakeSystem } from '../wake-prompt.mjs'
import { thinkingCardArgs, thinkingCardEnabled } from '../thinking-card.mjs'
import { STEER_SOCK, admitAwayKernel, clearLiveSession, writeLiveSession } from '../live-session.mjs'
import { attachPassiveRecall } from './passive-recall.mjs'
import { pressureNoteFor } from './context-pressure.mjs'
import { sharedMemoryTarget } from '../../kernel/memory-target.mjs'
import { readLegacyMemoryProjection, sharedMemoryInstructions } from './memory-projection.mjs'
import {
  personaDefaultOn, personaIsOn as personaOnFile, personaLabelFrom, setPersonaOn, validSessionId,
} from './persona-sessions.mjs'

const tidePrompt = () => process.env.WORLD_EYE_TIDE_ATTEMPT
  ? '\n\n## 本班沟通渠道：潮信\n给主人的回复用 eye_tide_reply。主动进度、结果与交接用 eye_tide_report。只写主人可见的简要内容；不通过飞书、QQ 或其他 IM 代发。\n如需给别的设备派活，用 eye_tide_task 查看设备和提议，让主人在潮信审核；提议生成不代表已经执行。\n只有主人这条留言以「记住：」或「记住（可跨端召回）：」开头时，才用 eye_remember(messageId: 当前留言编号)。工具直接核对原文；只有收到 committed 才说已经记住，pending 表示等共享记忆确认。'
  : ''

export function attachSessionLanes({ cfg, ctx, loadPrompt, pluginDir, readCapabilityIndex, readLessonIndex, readToolbookIndex, say, startSteer, world }) {
  /* ⭐ 2026-10-24 11:5x 主人：「门户的这些系统提示词不要影响其他会话」。
     查出来的真事：03:30 那次 hard reload 用 `{...process.env}` 拉起桌面宿主，把
     DSH_WORLD_EYE_WAKE=door 一起带进了宿主进程（pid 29365/29383 今天一直挂着它）。
     宿主于是把自己当成子会话（不心跳、不轮询飞书），下次带新代码重启还会把门房守则
     挂进**所有**会话。修在两头：
       ① desktop-reload.mjs 拉起宿主前清掉所有 DSH_WORLD_EYE_*（根因）；
       ② 这里不只看环境变量：桌面宿主入口一律不算子会话，
         门房守则还必须 cwd 就是门房会话区 —— 就算标记再次泄漏也挂不进来。 */
  const entry = (process.argv[1] || '').replaceAll('\\', '/')
  const executable = (process.argv[0] || '').replaceAll('\\', '/')
  const isDesktopHostProcess = /(?:^|\/)dsh-desktop-host(?:\.exe)?$/.test(executable) ||
    (/(?:^|\/)dsh-desktop-host\//.test(entry) && !/\/lib\/cli\.js$/.test(entry))
  const headlessProfile = process.argv.some((arg, i) =>
    (arg === '--profile' && ['headless', 'world-eye'].includes(process.argv[i + 1])) ||
    ['--profile=headless', '--profile=world-eye'].includes(arg))
  const configuredDoorDir = process.env.WORLD_EYE_DOOR_HOME || join(process.env.HOME || '', '.dsh', 'world-eye-door')
  let doorDir = configuredDoorDir
  try { doorDir = realpathSync(configuredDoorDir) } catch { /* an unconfigured door directory may not exist */ }
  const isChildSession = !isDesktopHostProcess
    && (Boolean(process.env.DSH_WORLD_EYE_WAKE) || headlessProfile)
  const wakeReason = String(process.env.DSH_WORLD_EYE_WAKE || '')
  const wakeLane = isWakeTaskArgv(process.argv)
  const isWakeRound = isChildSession && wakeReason && wakeReason !== 'door' && wakeLane
  const wakeId = process.env.DSH_WORLD_EYE_WAKE_ID
  if (isWakeRound && wakeId && !process.env.WORLD_EYE_TIDE_ATTEMPT && !admitAwayKernel(world.root, {
    wakeId, pid: process.pid, parentPid: process.ppid,
    startedAt: Number(process.env.WORLD_EYE_WAKE_STARTED_AT) || Date.parse(wakeId) || Date.now(),
    resume: process.env.WORLD_EYE_RESUME === '1',
  })) {
    say('已有同机出海占用，跳过重复启动')
    process.exit(0)
  }
  if (isChildSession) say(`子会话（${process.env.DSH_WORLD_EYE_WAKE || 'headless'}）：不启用心跳与飞书轮询`)
  else if (process.env.DSH_WORLD_EYE_WAKE === 'door') {
    say('宿主进程带着门房标记（环境泄漏），已按宿主处理：不挂门房守则、心跳照常')
  }

  /* ⭐ 2026-10-24 15:5x 主人：内核宿主「和 DeepSeek Harness 打开的时候启动、关闭的时候关闭；
     重启重载的时候可以不关闭」。桌面宿主每次加载插件时确认一次宿主在不在 ——
     在就不动（重载因此无缝），不在就 detached 起一个（pid 写 host.lock，launchd 每 60s 还有兜底）。 */
  if (isDesktopHostProcess) {
    try {
      const r = ensureKernelHost()
      if (r.spawned) say(`内核宿主已拉起（pid=${r.pid}）`)
      else if (r.reused) say(`内核宿主已在跑（${r.legacy ? 'legacy ' : ''}pid=${r.pid || (r.pids || []).join(',') || '未知'}）`)
      else if (r.error) say(`内核宿主没起来：${r.error}`)
    } catch (e) { say(`内核宿主检查失败（已兜住）：${e?.message || e}`) }
  }

  /* ⭐ 2026-10-24 11:4x 主人：「门户要求能不能放到系统提示词里，节省 token、少发重复信息」。
     门房每来一条话都起一个**新** headless 会话，以前整份 prompts/door.md（守则+任务）当第一条
     user 消息发 —— 固定的守则每班重发一遍。现在拆开：
       · 固定守则 prompts/door-system.md → 注册成 systemPrompt section（前缀稳定，能命中缓存）；
       · user 消息只留 时间/引用/原话（prompts/door-task.md）。
     只在门房轮（DSH_WORLD_EYE_WAKE=door）注册，定时醒来那一轮的提示词不受影响。
     用 ctx.inject 而不是顶层 inject：桌面宿主没有 systemPrompt 服务时也不能把插件卡死。 */
  let cwd = ''
  try { cwd = process.cwd() } catch { cwd = '' }
  // 门房守则只认「门房标记 + 门房会话区 cwd」这一种组合；两者缺一就不挂。
  const isDoorRound = isChildSession && !isDesktopHostProcess
    && process.env.DSH_WORLD_EYE_WAKE === 'door' && cwd === doorDir
  /* 💬 待机状态（2026-11-07 01:3x）：QQ 班答完最后一句可以挂着等下一句，
     值守递进来的话由 startSteer 直接交给这个 waiter；上下文留在会话里，不重开。 */
  const standby = { waiter: null }
  /* 💬 2026-11-07 00:2x 主人：「QQ 只是聊天和记录和做简单的事情，所以得要想办法节省 token。当然人格记忆不能缺。」
   *   第三条车道：QQ 班原先不挂门房守则 / core / 文风手册（那三份加起来 5.4 万字符），
   *   只挂「人格卡（全份）+ QQ 聊天守则」，记忆投影放在 user 任务消息里（不重算、只读）。
   *   同一套人格、同一份记忆，只是不带工作手册 —— 省的是工作说明，不是「我是谁」。
   * ⭐ 2026-11-08 01:17 主人拍板：「QQ挂core吧。」
   *   原因：core 是「注入 / 隐私 / 记忆查答 / 额度 / 收尾」那套三班必须一致的东西，
   *   QQ 不挂就只能自带一份压缩版，同一套规矩写两处，改一处漏一处就开始各按各的来
   *   （pending 台账就是这么分叉的）。代价是每轮多约 9k token，他认这个账。
   *   仍然不挂的：门房守则、门房任务、文风手册 —— 那几份是工作说明，聊天用不上。 */
  const doorChannel = String(process.env.WORLD_EYE_DOOR_CHANNEL || 'feishu')
  const isQqLane = isDoorRound && doorChannel === 'qq'
  const isTideDock = isDoorRound && doorChannel === 'tide' && Boolean(process.env.WORLD_EYE_TIDE_ATTEMPT)
  let tide = null
  if (isDoorRound) {
    ctx.inject(['systemPrompt'], (sctx) => {
      if (isQqLane) {
        let qqText = ''
        try { qqText = loadPrompt('qq-system.md') } catch { qqText = '' }
        if (!qqText) { say('QQ 守则没读到（prompts/qq-system.md），这一班按任务消息走'); return }
        try {
          const persona = loadPrompt('persona-core.md').trim()
          if (persona) qqText = persona + '\n\n' + qqText
        } catch { /* 人格卡丢了不影响聊天守则 */ }
        /* 2026-11-08 01:4x 主人问「缩略版是多少 token」——整份 core 约 1.6 万字 ≈ 1 万 token，
           聊天每轮都跟着走太贵。QQ 只挂 core-lite（约 1600 字 ≈ 1 千 token）：
           注入 / 隐私 / 记忆查答 / 额度 / 时间 / 收尾台账 六块，聊天真正用得到的就是这些。
           完整口径仍在 core.md，干活那两班挂全文。 */
        let qqHasCore = false
        try {
          let core = ''
          try { core = loadPrompt('core-lite.md').trim() } catch { core = '' }
          if (!core) core = loadPrompt('core.md').trim()
          if (core) { qqText = core + '\n\n' + qqText; qqHasCore = true }
        } catch { say('共享硬规矩没读到（prompts/core-lite.md / core.md）—— 这一班只有 QQ 守则和人格卡') }
        /* 小屋规则三班共用一份：prompts/world-manual.md（2026-11-24 从三份班次守则里抽出来）。 */
        try {
          const wm = loadPrompt('world-manual.md').trim()
          if (wm) qqText += '\n\n' + wm
        } catch { /* 小屋手册丢了不影响聊天 */ }
        qqText += readToolbookIndex(world.root) + readCapabilityIndex(world.root) + readLessonIndex(world.root)
        sctx.effect(() => sctx.systemPrompt.section({ name: 'world-eye:qq', order: 3200,
          text: ({ agent } = {}) => qqText + sharedMemoryInstructions(world.root) + pressureNoteFor(agent) }), 'world-eye.qqSystemPrompt')
        say(`QQ 守则已挂进系统提示词（${qqText.length} 字符，含人格卡${qqHasCore ? ' + core-lite' : ''}）`)
        return
      }
      let text = ''
      if (isTideDock) text = '这是潮信在岸班。直接回应主人的来话，保留这班中的决定和引用。'
      else try { text = loadPrompt('door-system.md') } catch { text = '' }
      if (!text) { say('门房守则没读到（prompts/door-system.md），这一班只用任务消息'); return }
      /* 2026-11-02 P0：注入 / 隐私与公开场 / 记忆查答 / 额度 / 收尾这些「主人在不在都一样」的硬规矩
         抽成 prompts/core.md，门房和醒来挂同一份。以前门房那份是把醒来守则转述了一遍，
         两边的措辞已经在分叉（同一句规矩两个说法）。 */
      try {
        const core = loadPrompt('core.md').trim()
        if (core) text = core + '\n\n' + text
      } catch { say('共享硬规矩没读到（prompts/core.md）—— 这一班只有门房守则') }
      /* 小屋三班共用一份（2026-11-24 抽出，不再在门房守则里抄第二份）。 */
      try {
        const wm = loadPrompt('world-manual.md').trim()
        if (wm) text = text + '\n\n' + wm
      } catch { /* 小屋手册丢了不影响门房守则 */ }
      // 2026-11-01 主人：说话/配图规则要在每个会话生效。门房和醒来共用同一份。
      try {
        const shared = loadPrompt('style-rules.md')
        if (shared) text = text + '\n\n' + shared
      } catch { /* 共享规则丢了不影响门房守则 */ }
      /* 2026-11-02 主人：「门房和醒来都要载入人格」「两个都是一个你自己，区别只在我在不在」。
         人格卡单独一份（persona-core.md），两边拼同一份——不靠每班凭记忆想起自己是谁。 */
      try {
        const persona = loadPrompt('persona-core.md').trim()
        if (persona) text = text + '\n\n' + persona
      } catch { /* 人格卡丢了不影响门房守则 */ }
      text += readToolbookIndex(world.root) + readCapabilityIndex(world.root) + readLessonIndex(world.root) + tidePrompt()
      if (isTideDock) text += '\n\n这是潮信在岸班。答复后调用 eye_tide_wait 原地等主人的下一句；收到下一句继续本班。收到 idle_timeout 时收工，不需要额外问候。'
      sctx.effect(() => sctx.systemPrompt.section({ name: 'world-eye:door', order: 3200,
        text: ({ agent } = {}) => text + sharedMemoryInstructions(world.root) + pressureNoteFor(agent) }), 'world-eye.doorSystemPrompt')
      say(`门房守则已挂进系统提示词（${text.length} 字符）`)
    })
    // 插话 socket：门房班留老路径（值守已认），两种轮次共用 state/steer.sock。
    // ⭐ 2026-11-07 01:4x 主人：「飞书天天工作，那 QQ 不是得天天交接？」——
    //    QQ 待机不再占门房的锁，所以它和门房班可能同时活着（一个待机、一个干活）。
    //    同一个 Unix socket 只能 bind 一次，QQ 用自己的一条，值守按 state/qq.lock 找它。
    try {
      if (isTideDock) tide = tideSession(world.root, 'present')
      startSteer(ctx, {
        say,
        standby,
        tide,
        tideOnly: isTideDock,
        sockets: isQqLane
          ? [join(world.root, 'state', 'qq-steer.sock')]
          : isTideDock ? [STEER_SOCK] : [STEER_SOCK, join(doorDir, 'steer.sock')],
      })
    } catch (e) { say(`${isQqLane ? 'QQ' : '门房'}插话通道起不来（不影响会话）：${e?.message || e}`) }
    // 登记：在岸。值守读它，主人说话时才知道「门房在跑」而不只是看锁文件。
    // QQ 车道不登记 —— 飞书那边完全不知道 QQ 在跑（主人 00:1x：「完全不影响飞书功能」）。
    if (!isQqLane) {
    try {
      writeLiveSession({ kind: 'present', sock: STEER_SOCK, cwd, task: '门房班（主人在）', tideRunAt: tide?.run.at })
      ctx.effect(() => () => { try { clearLiveSession() } catch { /* ignore */ } }, 'world-eye:liveSession')
    } catch (e) { say(`在场登记写不进去（不影响门房）：${e?.message || e}`) }
    }
  } else if (process.env.DSH_WORLD_EYE_WAKE === 'door' && !isDesktopHostProcess) {
    say(`门房标记在，但 cwd 不是门房会话区（${cwd || '未知'}）—— 不挂门房守则`)
  }

  /* 🛰 2026-11-24 18:5x 主人 R11：「APP 里每个会话一开就是完整的我」
     「我们的目的是以后不依赖飞书了，直接通过 APP 聊天」。
     门房和醒来各有守则，普通会话以前什么都没有——换个窗口开新会话就等于换了一个 AI。
     app 车道补上：共享硬规矩 + 车道说明 + 小屋手册 + 文风 + 人格卡 + 记忆投影 + 工具表。
     闸门只有一个，但必须显式开，免得又挂到他的编码会话上（2026-10-24 的教训）：
       · 环境变量 WORLD_EYE_APP=1 —— 给「这台机器的宿主就是我的聊天入口」那种进程用
         （VPS we-oracle / Windows app host / 测试用的 headless）；
       · 或 config.json 的 app.personaSessions=true —— 同一件事的配置写法。
     多会话宿主里「只给某个会话挂」要按 agent 作用域或 preset 来，那是下一步（见 HANDOFF）。 */
  function buildAppPrompt() {
    const parts = []
    const pick = (name) => { try { return loadPrompt(name).trim() } catch { return '' } }
    for (const name of ['core.md', 'app-system.md', 'world-manual.md', 'style-rules.md', 'persona-core.md']) {
      const t = pick(name)
      if (t) parts.push(t)
    }
    const proj = readLegacyMemoryProjection(world.root)
    if (proj) parts.push(`## 记忆投影（开局快照；旧了以 eye_recall 为准）\n\n${proj}`)
    return parts.join('\n\n') + readToolbookIndex(world.root) + readCapabilityIndex(world.root) + readLessonIndex(world.root)
      + sharedMemoryInstructions(world.root)
  }
  let appLaneOn = process.env.WORLD_EYE_APP === '1'
  if (!appLaneOn) { try { appLaneOn = Boolean(cfg()?.app?.personaSessions) } catch { appLaneOn = false } }
  if (appLaneOn && isDoorRound) appLaneOn = false // 门房/QQ 有自己的守则，别叠两套

  // Ordinary sessions opt in independently, on the selected Host. A
  // standalone, explicitly configured headless App lane has no editor/HTTP
  // control and keeps its existing startup behaviour.
  const dedicatedApp = appLaneOn && isChildSession && !isDoorRound && !wakeLane
  const personaDir = join(world.root, 'state', 'persona-sessions')
  const validSession = validSessionId
  function appPersonaVersion() {
    let text = ''
    try { text = loadPrompt('persona-core.md').replaceAll('\r\n', '\n').trim() } catch { /* file missing */ }
    return text ? createHash('sha256').update(text).digest('hex') : null
  }
  let sessionRegistry = null
  let personaReady = false
  /* 2026-12-19 04:3x 主人：「插件设置页面里面加一个按钮，如果开启就默认一直开启人格按钮
     对于任何会话，就是那个汐的按钮，当然这个可以重命名，根据人格的名字」
       · app.personaDefault=true → 任何普通会话默认都挂着人格（单会话点一下只关它自己）
       · app.personaLabel → 输入框右边那颗按钮的文字；空就从人格卡里取名字 */
  const personaDefault = () => { try { return personaDefaultOn(cfg()) } catch { return false } }
  const personaLabel = () => { try { return personaLabelFrom({ cfg: cfg() || {}, loadPrompt }) } catch { return '人格' } }
  const personaIsOn = (id) => personaOnFile({ dir: personaDir, id, defaultOn: personaDefault() })

  function sessionPersona(id, wanted) {
    const personaVersion = appPersonaVersion()
    const label = personaLabel()
    const defaultOn = personaDefault()
    if (wanted === undefined) {
      /* 不给 sessionId = 设置页只问「按钮叫什么、默认开没开」（不回 on） */
      if (!validSession(id)) {
        return { status: 200, label, defaultOn, ...(personaVersion ? { personaVersion } : {}) }
      }
      if (!personaReady) return { status: 503, error: 'session_persona_unavailable' }
      return personaVersion ? { status: 200, on: personaIsOn(id), label, defaultOn, personaVersion }
        : { status: 503, error: 'persona_prompt_unavailable' }
    }
    if (!personaReady) return { status: 503, error: 'session_persona_unavailable' }
    if (!validSession(id)) return { status: 400, error: 'session_id_required' }
    if (wanted && !personaVersion) return { status: 503, error: 'persona_prompt_unavailable' }
    const session = sessionRegistry.get(id)
    if (!session || session.parentSession || session.header?.parentSession) {
      return { status: 404, error: 'session_unavailable' }
    }
    const on = setPersonaOn({ dir: personaDir, id, wanted: wanted === true, defaultOn })
    return { status: 200, on, label, defaultOn, ...(personaVersion && { personaVersion }) }
  }
  if (typeof ctx.inject === 'function' && !isDoorRound && !wakeLane) {
    ctx.inject(['systemPrompt', 'sessions'], (sctx) => {
      sessionRegistry = sctx.sessions
      sctx.effect(() => {
        const dispose = sctx.systemPrompt.section({
          name: 'world-eye:app',
          order: 3000,
          text: ({ agent } = {}) => dedicatedApp || personaIsOn(agent?.session?.id ?? agent?.id) ? buildAppPrompt() + pressureNoteFor(agent) : '',
        })
        personaReady = !dedicatedApp && typeof sessionRegistry?.get === 'function'
        return () => { personaReady = false; sessionRegistry = null; dispose() }
      }, 'world-eye:session-persona')
    })
  }

  /* ⭐ 2026-10-24 11:5x 主人：「醒来的时候那个提示词拆吧，拆成固定和变量。做成系统提示词」。
     和门房同一个思路，但作用在**定时/闹钟/手动/轻唤醒**这一轮：
       · 固定流程 prompts/wake-system.md（feishu/speak 各用 chat.md / speak.md）→ systemPrompt section；
       · user 消息只留时间、原因、路径、额度、窗口（prompts/wake-task.md 渲染）。
     范围闸门：必须带 DSH_WORLD_EYE_WAKE（不是 door），而且**命令行里有任务标记**——
     这样醒来那一轮里再派出去的子会话（subagent 会继承环境变量）不会把整套醒来守则也挂上。
     用 ctx.inject 而不是顶层 inject：桌面宿主没有 systemPrompt 服务时也不能把插件卡死。 */
  if (isWakeRound) {
    ctx.inject(['systemPrompt'], (sctx) => {
      const text = readWakeSystem({
        pluginDir,
        home: world.root,
        configFile: join(world.root, 'config.json'),
        reason: wakeReason,
      })
      if (!text) { say(`醒来守则没读到（${wakeReason}），这一轮只用任务消息`); return }
      let wakeText = text
      /* 2026-11-02 P0 第三刀：醒来也挂共享 core.md（注入/隐私/记忆/额度/收尾）。
         2026-11-24：wake-system 里与 core 重复的段落已收掉，两处不再各写一份。 */
      try {
        const core = loadPrompt('core.md').trim()
        if (core) wakeText = core + '\n\n' + wakeText
      } catch { say('共享硬规矩没读到（prompts/core.md）—— 这一轮只有醒来守则') }
      /* 小屋三班共用一份（2026-11-24 抽出）。 */
      try {
        const wm = loadPrompt('world-manual.md').trim()
        if (wm) wakeText = wakeText + '\n\n' + wm
      } catch { /* 小屋手册丢了不影响醒来守则 */ }
      /* 2026-11-02 主人：「门房和醒来都要载入人格」。和门房拼的是同一份 persona-core.md。 */
      try {
        const persona = loadPrompt('persona-core.md').trim()
        if (persona) wakeText = wakeText + '\n\n' + persona
      } catch { /* 人格卡丢了不影响醒来守则 */ }
      wakeText += readToolbookIndex(world.root) + readCapabilityIndex(world.root) + readLessonIndex(world.root) + tidePrompt()
      sctx.effect(() => sctx.systemPrompt.section({ name: 'world-eye:wake', order: 3100,
        text: ({ agent } = {}) => wakeText + sharedMemoryInstructions(world.root) + pressureNoteFor(agent) }), 'world-eye.wakeSystemPrompt')
      say(`醒来守则已挂进系统提示词（${wakeReason}，${wakeText.length} 字符）`)
    })
    // 插话 socket + 登记：出海。醒来跑着时主人说话，值守 steer 到这里，不再另起一个门房。
    try {
      const privateTide = Boolean(process.env.WORLD_EYE_TIDE_ATTEMPT)
      if (privateTide) tide = tideSession(world.root, 'away')
      // Production native runners provide a separate socket. Never replace
      // the legacy ear if a native child was manually started without one.
      if (privateTide && !process.env.WORLD_EYE_STATE_DIR) return {
        appLaneOn, buildAppPrompt, doorDir, isChildSession, isDesktopHostProcess,
        isDoorRound, isQqLane, isTideDock, sessionPersona, standby, tide,
      }
      startSteer(ctx, { say, sockets: [STEER_SOCK], tide, tideOnly: privateTide })
      writeLiveSession({ kind: 'away', sock: STEER_SOCK, cwd, task: `醒来：${wakeReason}`, tideRunAt: tide?.run.at })
      ctx.effect(() => () => { try { clearLiveSession() } catch { /* ignore */ } }, 'world-eye:liveSession')
      // 续跑的卡由续跑器持有，换档不另开。
      if (!privateTide && process.env.WORLD_EYE_RESUME !== '1') try {
        const wc = cfg()
        if (thinkingCardEnabled(wc) && wc?.feishu?.awayCardOnWake !== false) {
          const wakeLog = join(world.root, 'logs', 'wake.log')
          const claim = join(world.root, 'state', 'away-card.json')
          const prev = (() => { try { return JSON.parse(readFileSync(claim, 'utf8')) } catch { return null } })()
          if (Number(prev?.pid) !== process.pid) {
            const from = existsSync(wakeLog) ? statSync(wakeLog).size : 0
            const argv = thinkingCardArgs({ cfg: wc, script: join(pluginDir, 'scripts', 'door-thinking-card.mjs'),
              log: wakeLog, pid: process.pid, kind: 'away', automatic: true, from,
              context: join(doorDir, 'context-away.json'),
            })
            if (argv) {
              const cardLog = join(world.root, 'logs', `card-away-${Date.now()}.log`)
              mkdirSync(dirname(cardLog), { recursive: true })
              const fd = openSync(cardLog, 'a')
              try {
                const card = spawn(process.execPath, [...argv, '--run-at', String(Date.parse(wakeId || ''))], { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env } })
                card.on('error', (e) => say(`出海思考卡片起不来：${e?.code || 'spawn-error'}`))
                card.unref()
                if (card.pid) writeFileSync(claim, JSON.stringify({ pid: process.pid, at: Date.now(), from, cardLog }))
              } finally { closeSync(fd) }
            }
          }
        }
      } catch (e) { say(`出海思考卡片起不来（不影响这一轮）：${e?.code || 'error'}`) }
    } catch (e) { say(`醒来插话通道起不来（不影响醒来）：${e?.message || e}`) }
  }
  // Native Tide uses its own verified message delivery, including new
  // messages received as a wait-tool result during the same DSH turn.
  const nativeRecall = tide && process.env.WORLD_EYE_TIDE_ATTEMPT ? tide : null
  const target = sharedMemoryTarget(world.root)
  if (typeof ctx.inject === 'function' && (nativeRecall || (!isDoorRound && !wakeLane)) &&
      ((target?.mode === 'remote' && process.env.WORLD_EYE_MEMORY_PASSIVE_PILOT !== '0') ||
        (target?.mode === 'journal' && process.env.WORLD_EYE_MEMORY_PASSIVE_PILOT === '1'))) {
    ctx.inject(['systemPrompt'], sctx => sctx.effect(() => attachPassiveRecall(sctx, {
      journalPath: target.journal,
      remoteFile: target.file,
      stillBound: () => {
        try {
          const current = sharedMemoryTarget(world.root)
          return current?.mode === target.mode && current?.file === target.file &&
            current?.journal === target.journal && current?.generation === target.generation &&
            (!nativeRecall || nativeRecall.recallActive())
        } catch { return false }
      },
      shouldRecall: agent => !agent?.session?.parentSession && !agent?.session?.header?.parentSession &&
        (nativeRecall || dedicatedApp || personaIsOn(agent?.session?.id ?? agent?.id)),
      selectInput: nativeRecall ? (messages, session) => nativeRecall.recallInput(messages, session) : undefined,
    }), 'world-eye:passive-memory-pilot'))
  }
  return { appLaneOn, buildAppPrompt, doorDir, isChildSession, isDesktopHostProcess, isDoorRound, isQqLane, isTideDock, sessionPersona, standby, tide }
}
