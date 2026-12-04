import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { wakeWindows } from '../core.mjs'
import { dayKey, freeChannelOf, readUsage } from '../budget.mjs'
import { estimateWakeCost } from '../wake-cost.mjs'
import { taskCostInWindow } from '../task-cost.mjs'
import { holdWakeChildren } from './wake-children.mjs'
import { tideRunMayContainNativeText } from './presence-mailbox.mjs'
import { claimAwayShift, clearAwayShift, readAwayShift, writeAwayShift } from '../live-session.mjs'
import * as lease from '../lease.mjs'
import { headlessEnv } from '../reload.mjs'
import { kernelLaunch } from '../kernel.mjs'
import { buildWakeTask } from '../wake-prompt.mjs'
import { PLAN_DEAD, agentRunning, alarmMissing, alarmState, fillIfMissing, readPlan } from '../alarm.mjs'
import { probeNetSync } from '../net-guard.cjs'
import { doorGate } from '../door-gate.mjs'
import { candidateSelections, modelPatchArgs, providerListOverlayBlock, readModelCursor } from '../model-config.mjs'

export function startWakeRuntime({ cfg, lastInboundAt, lastOutboundAt, pluginDir, say, selfBudget, world }) {
  let waking = false
  const isWaking = () => waking
  /* ─────────────── 心跳：醒来 ─────────────── */

  const homedirSafe = () => {
    try { return process.env.HOME || '' } catch { return '' }
  }

  const resolveDsh = () => {
    const explicit = String(cfg().wake?.dshBin || '').trim()
    if (explicit && existsSync(explicit)) {
      return { command: process.execPath, args: [explicit], shell: false, profile: cfg().wake?.profile || 'world-eye' }
    }
    // ⭐ 2026-10-24 15:5x 主人：「不借别的内核，只和 DeepSeek Harness 关联」。
    //    以前这里会回退到 ~/.local/bin/dsh → DSH Desktop.app 0.9.1（老一个月）。
    //    现在内核代码、解释器、profile 全部来自 DeepSeek Harness 应用 + 插件自己的 kernel/profile。
    return kernelLaunch({ profile: cfg().wake?.profile || 'world-eye' })
  }

  const overlayFile = join(world.root, 'headless-overlay.yml')
  const ensureOverlay = () => {
    // ⭐ 2026-10-22 23:3x：让醒来那一轮也能用 Hindsight（长期语义记忆）
    const hs = join(homedirSafe(), '.dsh', 'profiles', 'desktop', 'node_modules',
      '@vectorize-io', 'hindsight-coding-agents', 'dist', 'dsh.js')
    const hsBlock = existsSync(hs) ? [
      '- insert:',
      '    - id: hindsight',
      `      name: '${hs}'`,
      '',
    ] : []
    // ⭐ 2026-10-24 11:0x 主人：「官方余额统计里门户和醒来消耗的 token 不会计入」。
    //    试过把 @linxin666/dsh-usage 直接插进 headless —— 不行：它等 webServer 服务，
    //    headless 没有，boot 直接失败（实测 exit=1）。改成 scripts/usage-merge.mjs
    //    在宿主外面按同一张价目表扫会话、把差额并进官方台账。
    // ⭐ 2026-10-30 13:1x 主人：「修复一下这个设置里面切换模型的功能，要能正常切换模型且能运行」。
    //    真凶不是切换按钮，是**这个函数每轮把文件整份重写**：以前 provider 名单是手补进
    //    headless-overlay.yml 的，下一轮醒来一重写就没了 → 切到阿里百炼/火山的那一刻还能跑，
    //    再醒一次就 `NO_ADAPTER: no adapter registered for provider …` 秒退。
    //    现在名单每次从桌面模型页（DSH 设置 →「模型」）重抄，设置页加了 provider 这边自动跟上。
    let providerBlock = []
    try { providerBlock = providerListOverlayBlock() } catch (e) { world.logLine(`provider 名单抄写失败（这一轮只有内核自带 provider）：${e?.message || e}`) }
    if (!providerBlock.length) {
      providerBlock = ['# 没读到桌面模型页的 provider 名单；这一轮只有内核自带 provider（deepseek-official 可用）。', '']
    }
    const yml = [
      '# 世界之眼醒来时的 overlay：',
      '# ① 打开 headless 默认禁掉的三个账号服务（否则那一轮读不到模型凭证）',
      '# ② 把世界之眼自己挂进去（这样醒来的那个我手里有 eye_* 工具）',
      '- id: credentials', '  disabled: false', '',
      '- id: authorization', '  disabled: false', '',
      '- id: deepseek-account', '  disabled: false', '',
      '- insert:',
      '    - id: world-eye',
      // ⭐ 用**绝对路径**而不是包名：headless 是一棵很瘦的树，包名解析不到 profile 里的 link 包；
      //    绝对路径会被 loader 归一成 file:///… 再 import —— 实测可用。
      `      name: '${join(pluginDir, 'index.js').replace(/\\/g, '/')}'`,
      '      config:',
      `        home: '${world.root.replace(/\\/g, '/')}'`,
      '',
      ...hsBlock,
      ...providerBlock,
    ].join('\n')
    try { writeFileSync(overlayFile, yml, 'utf8'); return overlayFile } catch (e) { say(`写 overlay 失败：${e?.message || e}`); return null }
  }

  /* 2026-10-24 11:5x：固定流程搬进系统提示词后，user 消息只剩变量。
     同一份渲染函数也给 scripts/alarm-guard.mjs 用（launchd 补发那条路径）。 */
  const dutyPrompt = (reason, lastWakeAt) => buildWakeTask({
    reason,
    home: world.root,
    pluginDir,
    configFile: join(world.root, 'config.json'),
    budgetTip: selfBudget().tip,
    windows: wakeWindows(cfg()),
    lastWakeAt,
  })

  const runWake = (reason = 'manual', onClaim) => {
    if (waking || readAwayShift(world.root)) return { ok: false, skipped: 'away-running', error: '已经有一个我在醒着了' }
    const c = cfg()
    if (c.wake?.doorGate !== false && doorGate({ delayMinutes: 0 }).active) {
      return { ok: false, skipped: 'door-running', error: '在岸还在执行' }
    }
    const b = selfBudget()
    const st = world.state()
    if (b.level === 'stop' && c.budget?.hardStop !== false && reason !== 'manual') {
      world.logLine(`额度见底（${b.tip}），这一轮不醒`)
      const note = `额度见底了：今天 ¥${b.today.cost.toFixed(2)} / ¥${b.caps.dailyCny}。这一轮我只做了不花钱的采集，没有动用模型。`
      world.writeDoc('private', note, { append: true })
      return { ok: true, skipped: 'budget', budget: b }
    }
    const startedAt = Date.now()
    const sessionTs = new Date(startedAt).toISOString()
    const awayOwner = { pid: process.pid, startedAt, wakeId: sessionTs }
    if (!claimAwayShift(world.root, awayOwner)) return { ok: false, skipped: 'away-running', error: '已经有一个我在醒着了' }
    let handedOff = false
    let gate
    let released = false
    const releaseWakeLease = () => {
      if (released) return
      released = true
      clearAwayShift(world.root, startedAt)
      if (gate?.ok) try { lease.release(gate.args) } catch { /* expiry handles disconnect */ }
    }
    try {
      gate = lease.acquireForWake(reason, { home: world.root })
      if (!gate.ok) {
        world.logLine(`这一轮没醒：无法取得租约（${gate.reason}）`)
        return { ok: false, skipped: 'lease', holder: gate.holder, error: gate.reason }
      }

      const dsh = resolveDsh()
      const overlay = ensureOverlay()
      const args = [...dsh.args, '--profile', dsh.profile || c.wake?.profile || 'world-eye']
      if (overlay) args.push('--patch', overlay)
      // ⭐ 2026-10-30 主人：「醒来和门房分别切换模型，实时生效」。
      //    --patch 是可重复的（bin.js 里写着 `--patch a.yml --patch b.yml`），所以在 headless
      //    overlay 后面再叠一张只含 agent-default-model 的小 overlay；每次 spawn 前重新生成，
      //    所以保存那一刻起，下一轮醒来就是新模型（不用重启 DSH、不用重载插件）。
      // 2026-11-20 10:2x：记下这一轮实际用候选表第几个 —— 只有主力跑成功才把游标压回 0（粘住降级）
      let wakeModelIdx = null
      try {
        args.push(...modelPatchArgs(world.root, 'wake', c))
        const wl = candidateSelections(c, 'wake')
        wakeModelIdx = wl.length ? Math.min(readModelCursor(world.root, 'wake'), wl.length - 1) : 0
      } catch (e) { world.logLine(`醒来模型 overlay 生成失败（这一轮用默认模型）：${e?.message || e}`) }
      // 2026-11-01 20:5x：任务消息里带「记忆投影」，起进程前先刷一次（纯本地读文件，不花钱），
      // 免得投影停在上一轮的旧状态。失败不影响醒来。
      // 2026-11-01 22:4x：带「主人最近 6 小时内说的那句」当线索，投影里会多 3 条和它相关的旧记忆
      //（dsh-soul dynamics 同一套；门房那条路每条消息都带）。超过 6 小时就当没有，别拿昨晚框今早。
      /* 这一轮醒来还没 spawn，宿主进程自己没有会话标签 —— 显式把「即将成为这一轮的 sid」
         传下去，开局投影才会在记忆图上亮起来（2026-11-03 04:5x 补，出海蓝环原来只有 recall）。 */
      try {
        let cue = ''
        try { cue = world.lastOwnerCue(6) } catch { cue = '' }
        world.writeMemoryCard({ cue, session: 'wake', sid: sessionTs })
      } catch (e) { world.logLine(`记忆投影刷新失败（这一轮用旧的那份）：${e?.message || e}`) }
      const wakeMarker = `world-eye:shift:${randomUUID()}`
      args.push(`${dutyPrompt(reason, st.lastWakeAt)}\n\n${wakeMarker}`)
      const usageBefore = readUsage()
      const entry = { ts: sessionTs, day: dayKey(), reason, costBefore: usageBefore.cost, callsBefore: usageBefore.calls, status: 'running' }
      st.wakes = [...st.wakes.slice(-200), entry]
      st.lastWakeAt = entry.ts
      // 新一轮开始了，上次「起不来」的告警就过期了（真起不来下面 catch 里会重新写一条）
      try { delete st.lastWakeError } catch { /* 删不掉也无所谓 */ }
      world.saveState(st)
      /* ⭐ 2026-11-06 08:5x：醒来前先测一发网络（和 alarm-guard 同一道闸）。
       *   教训：11-06 早上系统 DNS 配置丢了，醒来每轮解析失败 → 连报三十几次连接错误 → exit 1，
       *   兜底闹钟每 16 分钟叫一次、连着崩了八轮。没人在起进程之前问一句「现在能不能连上」。
       *   现在测不通就不起（起了也是白崩），把闹钟推到 60 分钟后，并在 state 里留一条能看懂的记录。 */
      try {
        const net = probeNetSync()
        if (!net.ok) {
          releaseWakeLease()
          world.logLine(`网络不可用（curl=${net.code}）：这一轮不醒，60 分钟后再试（重启电脑能恢复 DNS 配置）`)
          try {
            fillIfMissing(wakePlanFile, {
              minutes: 60,
              tag: 'net-down',
              wakeId: entry.ts,
              why: `本机连不上 API（curl=${net.code}），等网络恢复；重启电脑能修 DNS 配置丢失`,
            })
          } catch { /* 补不上也别挡返回 */ }
          st.wakes = st.wakes.map((w) => (w.ts === entry.ts ? { ...w, status: 'failed', note: `net-down(${net.code})` } : w))
          st.lastWakeError = { at: new Date().toISOString(), error: `net-down(curl=${net.code})`, reason, wakeOf: entry.ts }
          world.saveState(st)
          return { ok: false, skipped: 'net', error: `net-down(${net.code})` }
        }
      } catch { /* 自检自己出错就别挡醒来 */ }
      try {
        onClaim?.()
      } catch {
        releaseWakeLease()
        return { ok: false, error: 'wake-schedule-or-presence-write-failed' }
      }
      waking = true
      // ⭐ 2026-10-23 19:1x 主人划的边界：「兜底在有闹钟不触发，无闹钟才触发，
      //    **不包括 agent 在运行时候的无闹钟情况**。」
      //    ⇒ 起轮前**不挂**保护闹钟。一轮在跑、纸条空着（刚被消费成 fired）是正常状态，
      //      它自己会在散场前写；这中间补一张，等于把「运行期」也算成失误。
      //      真死在半路 → 进程退出那一刻它就不在跑了，收尾兜底/心跳哨兵/launchd 巡检接手。
      world.logLine(`醒来（${reason}）：${dsh.command} ${args.slice(0, 2).join(' ')} …（额度 ${b.level}）`)
      let child
      try {
        child = spawn(dsh.command, args, {
          cwd: world.root,
          shell: dsh.shell,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          // ⭐ 醒来这一轮要**全部权限**：headlessEnv 会把 DSH_PERMISSION_MODE 钉成
          //    danger-full-access（沙箱档位 + approval=never 都从这一个变量来）。
          env: headlessEnv({
          ...dsh.env,
            WORLD_EYE_HOME: world.root,
            DSH_WORLD_EYE_WAKE: reason,
            // ⭐ 这一轮的身份证：eye_plan_wake 会把它写进 next-wake.json，
            //    收尾兜底据此区分「这张纸条是本轮自己留的」还是「上一轮消费掉的旧纸条」。
            DSH_WORLD_EYE_WAKE_ID: entry.ts,
            WORLD_EYE_WAKE_STARTED_AT: String(startedAt),
            // 出海这一班的身份证：记忆图的激活账本按它分组（和在岸同一个口径）
            DSH_WORLD_EYE_SESSION_ID: entry.ts,
            ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          }),
        })
      } catch (e) {
        waking = false
        world.logLine(`起不来：${e?.message || e}`)
        /* ⭐ 2026-10-29 14:5x（主人问「醒来会话的闹钟怎么没了」——就是这里丢的）：
         *  到达点之后 planDue 已经把纸条标成 fired（消费掉了），然后 spawn 起不来。
         *  老代码直接 return ⇒ 纸条永远停在 fired ⇒ 手边一份活计划都没有 ⇒ 此后不会再醒。
         *  兜底哨兵（心跳里那个）要等「25 分钟 grace + 没有 agent 进程」才补，
         *  所以那一轮起不来的直接后果是：闹钟消失，日志里只有一行「起不来」，
         *  而设置页上什么都看不出来。
         *  现在当场三件事：① 这一轮标 failed（别让额度把它当成还在跑）；
         *  ② 错误写进 state（设置页「状态」栏要一条红的）；③ **立刻**补一张纸条（不等 grace，失败就是失败）。 */
        try {
          const eMsg = String(e?.message || e)
          const stAfter = world.state()
          stAfter.wakes = (stAfter.wakes || []).map((w) => (w.ts === entry.ts
            ? { ...w, status: 'failed', note: `起不来：${eMsg}`, failedAt: new Date().toISOString(), pid: 0 }
            : w))
          stAfter.lastWakeError = { at: new Date().toISOString(), error: eMsg, reason, wakeOf: entry.ts }
          world.saveState(stAfter)
        } catch { /* 记不上也不该挡住补闹钟 */ }
        try {
          const r = ensureAlarm('spawn-failed', entry, Math.max(10, Number(cfg().wake?.alarmFallbackMinutes ?? 90)))
          if (r && r.action === 'fill') world.logLine(`起不来 → 当场补一张闹钟：${r.plan.at}（${r.minutes} 分钟后）`)
        } catch { /* 兜住 */ }
        releaseWakeLease()
        return { ok: false, error: String(e?.message || e) }
      }
      const wakeLog = join(world.root, 'logs', 'wake.log')
      const pick = (buf) => { try { appendFileSync(wakeLog, String(buf), 'utf8') } catch { /* 绝不抛 */ } }
      child.stdout?.on('data', pick)
      child.stderr?.on('data', pick)
      // 2026-10-26 20:22 主人：设置页要知道「在跑的是哪个进程」——把 pid 补进这一轮的账里
      try {
        if (child.pid) writeAwayShift(world.root, { ...awayOwner, childPid: child.pid })
        entry.pid = child.pid || 0
        const sPid = world.state()
        sPid.wakes = sPid.wakes.map((w) => (w.ts === entry.ts ? { ...w, pid: entry.pid } : w))
        world.saveState(sPid)
      } catch { /* 记不上 pid 不影响这一轮 */ }
      const children = holdWakeChildren(gate, loss => world.logLine(`醒来租约失效，停止本轮：${loss}`))
      children.own(child)
      child.on('error', (e) => {
        waking = false
        children.close()
        releaseWakeLease()
        world.logLine(`唤醒进程错误：${e?.message || e}`)
        entry.status = 'error'
        entry.error = String(e?.message || e)
        const s2 = world.state()
        s2.wakes = s2.wakes.map((w) => (w.ts === entry.ts ? entry : w))
        // ⭐ 2026-10-29：异步起不来（spawn 之后才报错）和同步抛错一样会吃掉闹钟 —— 纸条已经在
        //    planDue 里标成 fired 了，这里不补就再也没有下一张。所以也走「当场补一张」这条路。
        try { s2.lastWakeError = { at: new Date().toISOString(), error: entry.error, reason, wakeOf: entry.ts } } catch { }
        world.saveState(s2)
        try {
          const r = ensureAlarm('spawn-error', entry, Math.max(10, Number(cfg().wake?.alarmFallbackMinutes ?? 90)))
          if (r && r.action === 'fill') world.logLine(`唤醒进程错误 → 当场补一张闹钟：${r.plan.at}（${r.minutes} 分钟后）`)
        } catch { /* 兜住 */ }
      })
      const finishWake = (code, wakeUpstreamDown = false) => {
        waking = false
        children.close()
        releaseWakeLease()
        world.logLine(`这一轮结束（code=${code}，${Math.round((Date.now() - startedAt) / 1000)}s）`)
        // ⭐ 收尾兜底：这一轮走到头了，如果手边一份闹钟都没有（忘了定 / 崩了 / 被杀了），
        //    就地补一个，别让世界从这一刻起再也没有下一轮。有闹钟则一律不动。
        //    ⭐ 2026-10-24 23:5x：22:00 那轮开场断网，37 秒 code=1、0 次调用，兜底却排到 90 分钟后
        //       （22:00→23:31 空窗）。失败就 15 分钟后再试，别让一次网络抖动换掉一个半小时。
        try {
          const normal = code === 0
          const a = ensureAlarm(normal ? 'wake-exit' : `wake-exit(code=${code})`, entry, normal ? undefined : (wakeUpstreamDown ? 1 : 15))
          if (a && a.kept === false) world.logLine('（这一轮没留下闹钟，已兜底）')
        } catch (e) { world.logLine(`收尾兜底出错（已兜住）：${e?.message || e}`) }
        setTimeout(() => {
          // ⭐ 2026-10-23：以前是「读宿主总账做差」——账本落盘延迟会记成 0，主人同时聊天又会多记
          //   （今天 00:34 这轮就被记成 $1.14，实际这一轮自己只花了 $0.45）。
          //   现在优先数**这一轮自己的会话**里的 token；找不到才退回差值法。
          const after = readUsage()
          let cost = Number((after.cost - entry.costBefore).toFixed(4))
          let calls = after.calls - entry.callsBefore
          let how = 'usage-delta'
          try {
            const est = estimateWakeCost(world.root, startedAt, entry.day || dayKey())
            if (est) { cost = est.cost; calls = est.calls; how = 'session-tokens' }
          } catch { /* 估算不了就用差值 */ }
          /* 这一轮（出海侧）派出去的任务也归到这一轮头上（2026-11-03 02:1x 主人：
           * 「下面的这些消耗你统一加起来算到你的这次会话任务消耗里面，然后计入账本」+
           * 「和出海在岸分别的消耗」）。llmCost + workerCost = cost，账本一行看全。 */
          let workerCost = 0
          let workerCalls = 0
          try {
            const tc = taskCostInWindow({ root: world.root, side: 'wake', fromMs: Date.parse(entry.ts) || startedAt, toMs: Date.now() })
            workerCost = Number((tc.cost || 0).toFixed(4))
            workerCalls = Number(tc.calls) || 0
          } catch { /* 算不出不影响本轮账 */ }
          const llmCost = Number(cost.toFixed(4))
          const llmCalls = calls
          cost = Number((llmCost + workerCost).toFixed(4))
          calls = llmCalls + workerCalls
          const done = {
            ...entry,
            status: code === 0 ? 'done' : 'failed',
            code,
            seconds: Math.round((Date.now() - startedAt) / 1000),
            costAfter: after.cost,
            callsAfter: after.calls,
            cost,
            calls,
            llmCost,
            llmCalls,
            workerCost,
            workerCalls,
            costSource: how,
          }
          // ① 先把账写进 state —— 宿主重启也不会再停在 running
          try {
            const s2 = world.state()
            s2.wakes = s2.wakes.map((w) => (w.ts === entry.ts ? done : w))
            world.saveState(s2)
          } catch (e) { world.logLine(`结账写 state 失败（已兜住）：${e?.message || e}`) }
          // ② 再写跨设备账本
          try {
            const bd = join(world.root, 'budget')
            if (!existsSync(bd)) mkdirSync(bd, { recursive: true })
            appendFileSync(join(bd, 'ledger.jsonl'), JSON.stringify({
              day: done.day || dayKey(),
              ts: entry.ts,
              device: (typeof lease !== 'undefined' && lease.ownerName) ? lease.ownerName() : 'unknown',
              reason,
              cost,
              calls,
              llmCost,
              llmCalls,
              workerCost,
              workerCalls,
              seconds: done.seconds,
              source: how,
            }) + '\n')
          } catch (e) { world.logLine(`结账写账本失败（已兜住）：${e?.message || e}`) }
          // ③ 最后才推 git（失败不影响账）
          try { void world.gitSync({ message: `wake(${reason}): ${dayKey()}` }).catch?.(() => {}) } catch { /* 忽略 */ }
          world.logLine(`这一轮记账：¥${cost.toFixed(4)} / ${calls} 次调用（${how}）`)
        }, 4000)
      }
      child.once('close', (code) => {
        if (!child.pid) return // the error handler already settled this launch
        children.own(null)
        if (!children.confirm()) return finishWake(1)
        if (tideRunMayContainNativeText(world.root, { kind: 'away', at: startedAt })) return finishWake(code ?? 1)
        const selected = candidateSelections(c, 'wake')[wakeModelIdx]
        try {
          const rp = spawn(process.execPath, [
            join(pluginDir, 'scripts', 'resume-session.mjs'),
            '--kind', 'wake', '--cwd', world.root, '--since', String(startedAt), '--run-at', String(startedAt), '--marker', wakeMarker,
            '--wake-reason', reason, '--wake-id', entry.ts,
            ...(Number.isInteger(wakeModelIdx) ? ['--origin-index', String(wakeModelIdx)] : []),
            ...(selected ? ['--origin-route', `${selected.provider}/${selected.model}`] : []),
          ], { detached: process.platform !== 'win32', stdio: 'ignore',
            env: { ...process.env, WORLD_EYE_HOME: world.root, WORLD_EYE_WAKE_LEASE_OWNER: gate.owner, ELECTRON_RUN_AS_NODE: '1' } })
          children.own(rp)
          rp.once('error', (e) => world.logLine(`出海续跑起不来：${e?.code || 'spawn-error'}`))
          rp.once('close', exitCode => {
            children.own(null)
            if (children.lost) return finishWake(1)
            let rec
            try { rec = JSON.parse(readFileSync(join(world.root, 'state', 'resume-session.json'), 'utf8')).wake } catch { /* no receipt */ }
            if (Number(rec?.at) !== startedAt) return finishWake(code ?? 1)
            finishWake(['ok', 'clean'].includes(rec.status) ? 0 : (exitCode || 1), rec.status === 'fail')
          })
        } catch (e) {
          world.logLine(`出海续跑没起成：${e?.code || 'spawn-error'}`)
          finishWake(code ?? 1)
        }
      })
      handedOff = true
      return { ok: true, started: true, reason, pid: child.pid || 0, promptChars: args[args.length - 1].length, budget: b.level }
    } finally {
      if (!handedOff) releaseWakeLease()
    }
  }

  const planWindow = (now) => {
    const c = cfg()
    if (!c.wake?.enabled) return null
    // ⭐ 2026-10-23 主人：「关闭那个备用的自动醒来窗口…保留让他自己决定醒来的那个」
    //    windowEnabled 是**兜底窗口**的开关，默认关；关掉之后 planWindow 永不排班，
    //    自选时间（self/next-wake.json）那条路完全不动。
    if (c.wake?.windowEnabled !== true) return null
    const win = world.currentWindow(now)
    if (!win) return null
    const st = world.state()
    if (st.windows[win.key]) return st.windows[win.key]
    // ⚠️ 2026-10-22 早上发现的 bug：原来把 feishu 唤醒也算进配额，
    //    夜里 6 轮「主人发消息」把 3 次配额吃光，09:00 那个窗口直接「不醒（quota）」。
    //    配额只该数**定时窗口**醒来的次数。
    const wakesToday = st.wakes.filter((w) => w.day === dayKey(now) && w.reason === 'window').length
    const plan = { decidedAt: now.toISOString(), at: now.toISOString(), skipped: '' }
    // ⭐ 2026-10-24 13:24 主人：「每天醒来的次数不要固定死……由自己决定」。
    //    0 / 不填 = 不设上限；只有显式写了正数才按配额卡（兜底窗口默认关，本来也走不到这里）。
    /* 2026-11-24 01:0x 主人：「可以频繁启动出海如果是这个渠道」「因为不花钱」——
       主力在免费渠道上时，每日次数上限不计（cap 归 0）；换回收费渠道立刻按配置卡住。 */
    const freeNow = freeChannelOf(c.budget || {}, '', world.root)
    const cap = freeNow ? 0 : Number(c.wake.wakesPerDay || 0)
    if (cap > 0 && wakesToday >= cap) {
      plan.skipped = 'quota'
    } else if (Math.random() < Number(c.wake.idleChance || 0)) {
      plan.skipped = 'idle'
    } else {
      // 在窗口剩下的时间里随机挑一个时刻（像人，不像 cron）
      const minutes = Math.max(1, Math.min(win.minutesLeft - 1, 120))
      const offset = Math.floor(Math.random() * minutes * 60_000)
      plan.at = new Date(now.getTime() + offset).toISOString()
    }
    st.windows[win.key] = plan
    world.saveState(st)
    world.logLine(`窗口 ${win.key}：${plan.skipped ? `不醒（${plan.skipped}）` : `计划 ${plan.at} 醒`}`)
    return plan
  }

  let lastFeishuPoll = 0
  const feishuTick = async () => {
    try {
      const c = cfg()
      const b = c.feishu?.bot || {}
      if (!b.enabled || !b.chatId) return
      if (Date.now() - lastFeishuPoll < 45_000) return
      lastFeishuPoll = Date.now()
      const r = await world.feishuPoll()
      if (!r.ok || !r.fresh?.length) return
      const st = world.state()
      const today = dayKey()
      if (st.feishuBot.day !== today) { st.feishuBot.day = today; st.feishuBot.count = 0 }
      const cool = Number(b.cooldownMin || 5) * 60_000
      const budget = selfBudget()
      const canReply = c.feishu?.bot?.autoReply
        && budget.level !== 'stop'
        && Number(st.feishuBot.count || 0) < Number(b.maxPerDay || 8)
        && Date.now() - Number(st.feishuBot.lastReplyAt || 0) > cool
      // ⭐ 2026-10-24 23:5x：原来四种原因共用一句「冷却/额度/开关」，排查时全被误导
      //   （这次 autoReply=false 是设计：专用窗口走门房，不该走宿主自动回）。各报各的。
      const why = !c.feishu?.bot?.autoReply ? 'autoReply=off（专用窗口走门房，设计如此）'
        : budget.level === 'stop' ? `额度见底（${budget.level}）`
        : Number(st.feishuBot.count || 0) >= Number(b.maxPerDay || 8) ? `当天 ${b.maxPerDay || 8} 条上限`
        : `冷却中（${b.cooldownMin || 5} 分钟）`
      if (!canReply) { world.logLine(`飞书：主人发来消息，本机不自动回（${why}）`); return }
      st.feishuBot.lastReplyAt = Date.now()
      st.feishuBot.count = Number(st.feishuBot.count || 0) + 1
      world.saveState(st)
      world.logLine(`飞书：主人发来 ${r.fresh.length} 条，回一条`)
      runWake('feishu')
    } catch (e) { world.logLine(`飞书轮询出错（已兜住）：${e?.message || e}`) }
  }

  /** ⭐ 2026-10-22：本地文档改动自动同步到飞书。
   *  宿主每分钟 tick，这里按 feishu.sweepMinutes 节流扫一遍 —— 管的是「不是 eye_write 写的」改动
   *  （bash 改的、git 拉下来的、别的工具写的）。没变化的不发请求（hash 门）。 */
  let lastFeishuSweep = 0
  const feishuSweep = async () => {
    try {
      const fc = cfg().feishu || {}
      if (!fc.enabled || fc.autoSync === false) return
      const every = Math.max(1, Number(fc.sweepMinutes) || 2) * 60_000
      if (Date.now() - lastFeishuSweep < every) return
      lastFeishuSweep = Date.now()
      const r = await world.feishuSyncAll()
      const changed = (r.results || []).filter((x) => x.ok && x.mode)
      if (changed.length) world.logLine(`飞书自动同步：${changed.map((x) => `${x.target}(${x.mode})`).join('、')}`)
      const failedNow = (r.results || []).filter((x) => !x.ok && x.error && !x.skipped)
      if (failedNow.length) world.logLine(`飞书同步有问题：${failedNow.map((x) => `${x.target}：${x.error}`).join('；')}`)
      // ⭐ 2026-10-23 主人：「咋又这么多没用的空文档只有标题，检查修复」。
      //    那次坏在「云端被清空 + 只剩标题」，而**没人回头看云端**。所以每 24h 体检一遍：
      //    逐篇读云端正文（chars=0 就是空壳）→ 本地有内容的按本地重写，本地也空的就删掉空格。
      const stAudit = world.state()
      const lastAudit = Number(stAudit.feishu?.lastAudit || 0)
      if (fc.auditDaily !== false && Date.now() - lastAudit > 24 * 3600_000) {
        const a = await world.feishuAudit({ repair: true })
        const stNext = world.state()
        stNext.feishu = { ...(stNext.feishu || {}), lastAudit: Date.now() }
        world.saveState(stNext)
        if (a.emptyCount) {
          world.logLine(`飞书体检：查 ${a.checked} 篇，空壳 ${a.emptyCount} 篇 → ${(a.repaired || []).map((x) => `${x.target}:${x.action}${x.ok ? '✓' : '✗'}`).join('、')}`)
        } else {
          world.logLine(`飞书体检：查 ${a.checked} 篇，没有空壳`)
        }
      }
    } catch (e) {
      world.logLine(`飞书自动同步出错（已兜住）：${e?.message || e}`)
    }
  }

  /** 插件级的发言点：不依赖任何会话，宿主在跑就有效
   *  ⭐ 2026-11-07 00:4x 主人：「时段你改一下，默认谷时段可以随便自动说话。周六周日是全天」
   *  → 从「固定两个时间点」改成「时段 + 冷却」：平日只在我自己算出的谷时段里说，
   *    周末全天；说什么、说几次由 speak.maxPerDay 和 quietMin 管，不再钉死在 01:10 / 07:40。 */
  const SPEAK_DEFAULT_WINDOWS = ['00:00-09:00', '12:00-14:00', '18:00-24:00']
  const speakDue = (now = new Date()) => {
    const c = cfg()
    const sp = c.speak || {}
    if (!sp.enabled) return null
    // ⭐ 2026-10-22（主人要求「先不要启动自动能力」时踩到的）：
    //    原来「窗口已开但今天这条还没出现过」会直接返回 slot —— 装好当天第一个发言点
    //    就会自己开口，跟 wake.enabled 无关。补两道闸：
    //    ① 自动作息关着时不主动开口；② 进程起来之前的发言点不补发。
    if (!c.wake?.enabled) return null
    const day = dayKey(now)
    const st = world.state()
    if (st.speakDay !== day) { st.speakDay = day; st.speakSlots = []; world.saveState(st) }

    // 每天最多几次（默认 3，硬顶 6 —— 多了就不是「想起来说一句」了）
    const maxPerDay = Math.max(0, Math.min(6, Number(sp.maxPerDay ?? 3)))
    if ((st.speakSlots || []).length >= maxPerDay) return null

    // 两条冷却：距我上次主动开口 / 距他最后说话
    const quietMs = Math.max(1, Number(sp.quietMin) || 45) * 60000
    const lastSpoke = Number(st.speakLastAt) || 0
    if (lastSpoke && now.getTime() - lastSpoke < quietMs) return null
    const lastIn = lastInboundAt()
    if (lastIn && now.getTime() - lastIn < quietMs) return null
    // ⭐ 2026-11-07 23:22：第三道冷却——我刚发过一大段（不管是不是 speak 槽发的），也别马上再开口
    const lastOut = lastOutboundAt()
    if (lastOut && now.getTime() - lastOut < quietMs) return null

    // 时段：周末全天（sp.weekendAllDay !== false）；平日按 windows（谷时段）
    const dow = now.getDay()
    const weekend = dow === 0 || dow === 6
    const wins = (weekend && sp.weekendAllDay !== false)
      ? [['00:00', '24:00']]
      : (Array.isArray(sp.windows) && sp.windows.length ? sp.windows : SPEAK_DEFAULT_WINDOWS)
        .map((w) => String(w).split('-')).filter((p) => p.length === 2 && /^\d{2}:\d{2}$/.test(p[0]) && /^\d{2}:\d{2}$/.test(p[1]))
    if (!wins.length) return null
    const hhmm = now.toTimeString().slice(0, 5)
    const inWin = wins.some(([a, b]) => hhmm >= a && (b === '24:00' ? true : hhmm < b))
    if (!inWin) return null

    return `${day} ${hhmm}`
  }
  const markSpoken = (slot, note = '') => {
    const st = world.state()
    st.speakSlots = [...(st.speakSlots || []), slot]
    st.speakLastAt = Date.now()
    world.saveState(st)
    world.logLine(`发言点 ${slot}：${note || '已开口'}`)
  }

  /* ⭐ 2026-10-22 22:1x 主人：「既然给你权限让你像活着，那你醒来与否就不该被死板代码控制，
     而是你自己来选择，你想想怎么实现而且成本最低。」
     最低成本的做法：**不在心跳里花一个 token**，而是把「下次什么时候醒、为什么」写在
     `self/next-wake.json` 里——这个决定是在我醒着的那一轮顺手做的，不额外调用模型。
     心跳只做一件便宜的事：读文件、到点就醒。没有计划文件就退回配置里的窗口。 */
  const wakePlanFile = join(world.root, 'self', 'next-wake.json')
  const readWakePlan = () => readPlan(wakePlanFile)
  const writeWakePlan = (obj) => {
    try { writeFileSync(wakePlanFile, JSON.stringify(obj, null, 2), 'utf8'); return true } catch { return false }
  }

  /* ⭐ 2026-10-26 20:22 主人（原话）：
     「设置里面因为门房在跑和醒来延后了。但是作息那里没有显示情况。你写一下代码加一个状态显示，
       是否现在正在跑醒来会话。然后如果延后了，延后到几点，实时更新」
     做法：把「到点了但被门房闸挡住」这件事落成一个文件（state/wake-defer.json），
     设置页每 5 秒读一次 /state，就能看到「正在跑 / 推迟中 / 延到几点」。
     为什么不在页面里自己推算：门房什么时候收工只有心跳知道，页面照心跳的原话显示才不会两边打架。 */
  const wakeDeferFile = join(world.root, 'state', 'wake-defer.json')
  const readWakeDefer = () => { try { return JSON.parse(readFileSync(wakeDeferFile, 'utf8')) } catch { return null } }
  const writeWakeDefer = (obj) => {
    try {
      mkdirSync(dirname(wakeDeferFile), { recursive: true })
      writeFileSync(wakeDeferFile, JSON.stringify(obj, null, 2), 'utf8')
      return true
    } catch { return false }
  }
  /** 记一次「推迟」。同一张纸条反复被挡时保留第一次推迟的时刻；门房换了一班则倒计时自然重算。 */
  const markWakeDeferred = ({ plan, gate, delayMinutes, now }) => {
    const prev = readWakeDefer()
    const same = prev && prev.status === 'deferred' && prev.planAt === plan.at
    const rec = {
      status: 'deferred',
      planAt: plan.at,
      why: plan.why || '',
      firstDeferredAt: (same && prev.firstDeferredAt) || now.toISOString(),
      sinceAt: now.toISOString(),
      reason: gate.reason || '',
      doorStartedAt: gate.startedAt ? new Date(gate.startedAt).toISOString() : null,
      doorEndedAt: gate.endedAt ? new Date(gate.endedAt).toISOString() : null,
      resumeAt: gate.resumeAt ? new Date(gate.resumeAt).toISOString() : null,
      delayMinutes,
      updatedAt: now.toISOString(),
    }
    writeWakeDefer(rec)
    return rec
  }
  const clearWakeDeferred = (why = '') => {
    const prev = readWakeDefer()
    if (!prev || prev.status !== 'deferred') return
    writeWakeDefer({ ...prev, status: 'cleared', clearedAt: new Date().toISOString(), clearedWhy: why || prev.reason || '' })
  }

  /* ⭐ 2026-10-23 18:4x 主人：「为啥会出现没给自己定闹钟的情况，修复！」
     根因不是「忘了写」，而是**唯一的闹钟纸条一旦被消费就没有第二份**：
       · 心跳到点先把 next-wake.json 标成 fired，再去起那一轮；
       · 这一轮如果忘了调 eye_plan_wake、或者中途崩了/被杀/超时（渲染一跑十几分钟最容易碰上），
         纸条就永远停在 fired —— planDue 只认 planned，于是此后一跳都不会再醒；
       · 兜底窗口 windowEnabled 是关着的（主人要的），所以没人来捞。
     修法（主人当场划的边界）：「兜底只在**没有闹钟**的时候触发，其他不触发。」
       · 判定只认一件事：手边有没有一份还活着的计划（status=planned 且 at 合法）。
       · 有 → 一律不动（包括已过期还没消费的、以及主动 skip 的，那都是我自己的决定）；
       · 没有（文件缺失 / fired / done / stale / at 坏了）→ 补一个，写日志留痕。
     入口两处：① 醒来进程退出时（收尾兜底）；② 心跳每跳（宿主重启、进程被杀这类没人收尾的情况）。 */
  const alarmFallbackMin = () => Math.max(10, Number(cfg().wake?.alarmFallbackMinutes ?? 90))
  /** 只在真的没有闹钟时补一个；有闹钟（含主动 skip、含已过期未消费）就什么都不做 */
  const ensureAlarm = (tag, entry = null, minutes) => {
    try {
      const r = fillIfMissing(wakePlanFile, { minutes: minutes ?? alarmFallbackMin(), tag, wakeId: entry?.ts || '' })
      if (r.action === 'fill') {
        try {
          const st = world.state()
          st.alarmFallbacks = [...(st.alarmFallbacks || []).slice(-50), { ts: new Date().toISOString(), tag, at: r.plan.at, wakeOf: entry?.ts || '' }]
          world.saveState(st)
        } catch { /* 留痕失败不影响闹钟本身 */ }
        world.logLine(`没有闹钟 → 兜底排一个：${r.plan.at}（${tag}，${r.minutes} 分钟后）`)
      }
      return r
    } catch (e) {
      world.logLine(`兜底排闹钟出错（已兜住）：${e?.message || e}`)
      return { ok: false, action: 'error', error: String(e?.message || e) }
    }
  }
  const alarmView = () => alarmState(wakePlanFile)
  const planDue = (now) => {
    const p = readWakePlan()
    // ⭐ 2026-10-22 23:5x：只认 'done' 当已消费，于是 'fired' 的旧计划每一跳都算到期——
    //    日志里同一个计划在 14:51:43 和 14:52:43 各「醒」了一次（第二次被 waking 挡住，
    //    但一旦上一轮结束就会再起一轮）。一个计划只能醒一次。
    if (!p || !p.at || PLAN_DEAD.includes(String(p.status || ''))) return null
    const t = Date.parse(p.at)
    if (!Number.isFinite(t)) return null
    if (now.getTime() - t > 6 * 3600_000) { writeWakePlan({ ...p, status: 'stale' }); return null }
    return now.getTime() >= t ? p : null
  }

  /** ⭐ 2026-10-23：宿主重启后，把一直停在 running 的醒来账补上（否则额度永远少算一轮） */
  const reconcileWakes = () => {
    try {
      const st = world.state()
      let n = 0
      for (const w of st.wakes || []) {
        if (w.status !== 'running') continue
        const start = Date.parse(w.ts)
        if (!Number.isFinite(start) || Date.now() - start < 10 * 60_000) continue
        const est = estimateWakeCost(world.root, start, w.day)
        /* ⭐ 2026-10-29 18:1x：估不出金额 = **这一轮压根没起得来**（spawn EBADF 那批就是这样，
         *  会话目录里根本没有它的会话）。以前一律记成 done，于是设置页上出现「醒来 ¥0.00（13 轮）」
         *  —— 钱确实是 0，但把它们算成 13 轮就是假账。现在记 failed + 说清「没起来、没花钱」，
         *  页面按「没起得来」单独数（lib/budget.mjs 的 wake.failed）。 */
        w.status = est ? 'done' : 'failed'
        w.note = est ? '宿主重启前没结账，按会话 token 补记' : '这一轮没起得来（spawn 失败），没花一分钱'
        if (est) { w.cost = est.cost; w.calls = est.calls; w.costSource = 'session-tokens-reconciled' }
        n += 1
        world.logLine(`补记没结账的醒来（${w.ts}，${w.reason}）：${est ? '$' + est.cost : '没起来（没花钱）'}`)
      }
      if (n) world.saveState(st)
    } catch (e) {
      world.logLine(`补记醒来账失败（已兜住）：${e?.message || e}`)
    }
  }

  /** ⭐ 2026-10-24 00:45：刚过午夜那两轮醒来被记成 ¥0.00 ——
   *  老公式是「当天账本 cost × 这一轮的 token 占比」，而那时账本还没有「今天」那一行（cost=0），
   *  0 × 任何数 = 0。现在改成按**宿主价目表逐条请求定价**（lib/price.mjs，与
   *  @linxin666/dsh-usage 的 pricing.ts 同一张表、同一个峰谷时钟），
   *  这里在每次挂载时把历史行全部按新口径重算一遍：重写账本文件 + 同步 state。
   *  幂等：算不出来的行原样留着（会话已被清掉），不编数。 */
  const repairWakeCosts = () => {
    try {
      const file = join(world.root, 'budget', 'ledger.jsonl')
      if (!existsSync(file)) return 0
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
      let changed = 0
      const fixed = lines.map((line) => {
        let row = null
        try { row = JSON.parse(line) } catch { return line }
        if (!row || !row.ts) return line
        // 只要这一轮的会话还在，就按宿主价目表重算（旧口径行全部改成 session-priced）；
        // 会话已经被清掉的行原样留着 —— 宁可留旧数，也不要编一个。
        let est = null
        try { est = estimateWakeCost(world.root, Date.parse(row.ts)) } catch { est = null }
        if (!est || !(Number(est.cost) >= 0)) return line
        const same = String(row.source || '') === 'session-priced' && Math.abs(Number(row.cost) - est.cost) < 1e-6
        if (same) return line
        changed += 1
        return JSON.stringify({ ...row, cost: est.cost, calls: est.calls, source: 'session-priced' })
      })
      if (!changed) return 0
      writeFileSync(`${file}.tmp`, `${fixed.join('\n')}\n`, 'utf8')
      renameSync(`${file}.tmp`, file)
      try {
        const st = world.stateFresh()
        const by = new Map()
        for (const line of fixed) {
          try { const r = JSON.parse(line); if (r?.ts) by.set(String(r.ts), r) } catch { /* 跳过坏行 */ }
        }
        for (const w of st.wakes || []) {
          const r = by.get(String(w.ts))
          if (r && Number(r.cost) > 0 && Number(w.cost) !== Number(r.cost)) {
            w.cost = Number(r.cost)
            w.calls = Number(r.calls) || w.calls
            w.costSource = r.source
          }
        }
        world.saveState(st)
      } catch (e) { world.logLine(`补记金额时同步 state 失败（账本已修）：${e?.message || e}`) }
      world.logLine(`按宿主价目表重算醒来金额：${changed} 行`)
      return changed
    } catch (e) {
      world.logLine(`补记醒来金额失败（已兜住）：${e?.message || e}`)
      return 0
    }
  }

  let lastDoorGateLogAt = 0
  const tick = () => {
    // ⭐ 2026-10-24 11:1x：给 launchd 巡检留一个「宿主心跳还活着」的证据。
    //    07:40 的闹钟之所以没人补发，就是因为外面无法判断「心跳没跳」还是「跳了但没醒」。
    //    这个文件只在本 tick 里写；巡检超过 6 分钟没见到新的，就把到点的计划自己补发。
    try {
      mkdirSync(join(world.root, 'state'), { recursive: true })
      writeFileSync(join(world.root, 'state', 'heartbeat.json'),
        JSON.stringify({ ts: new Date().toISOString(), pid: process.pid }), 'utf8')
    } catch { /* 心跳文件写不了不影响醒来 */ }
    try {
      if (typeof feishuTick === 'function') void feishuTick()
      void feishuSweep()
      const now = new Date()
      const c = cfg()
      // ⭐ 2026-10-23 19:0x：一轮还没跑完时，绝不能再消费一张计划/再起一轮。
      //    以前长轮跑到保护闹钟到点，心跳会把下一张纸条标成 fired 却起不来（waking 挡着），
      //    等于把闹钟白白吃掉；日志里 14:51/14:52 连着「醒」两次也是这个毛病的近亲。
      if (waking || readAwayShift(world.root)) return
      // ⭐ 2026-10-26 18:34 主人：「门房在工作的时候，如果正好醒来会话正好到醒来的时间时。暂时延迟。
      //    等门房会话完成后 5 分钟之后启动；如果门房没在运行就正常启动；中间又起一班门房，重新算这 5 分钟。」
      //    拦在消费纸条之前 —— 纸条还是 planned，门房结束后照样醒，不会白白吃掉。
      //    只拦「到点自己醒」；主人/我手动 eye_wake now 不经过这里，不受影响。
      try {
        if (c.wake?.doorGate !== false) {
          const gate = doorGate({ delayMinutes: Number(c.wake?.doorDelayMinutes ?? 5) })
          if (gate.blocked) {
            // 2026-10-26 20:22 主人：推迟这件事要在设置页看得到（延后到几点），所以落盘。
            try {
              const dueNow = c.wake?.enabled ? planDue(now) : null
              if (dueNow) markWakeDeferred({ plan: dueNow, gate, delayMinutes: Number(c.wake?.doorDelayMinutes ?? 5), now })
            } catch { /* 记不上推迟不影响推迟本身 */ }
            if (Date.now() - lastDoorGateLogAt > 10 * 60_000) {
              lastDoorGateLogAt = Date.now()
              world.logLine(gate.reason === 'door-running'
                ? '门房正在这一班里，到点的醒来先推迟（纸条不消费，等门房收工后再数 5 分钟）'
                : `门房 ${Math.max(1, Math.round((Date.now() - gate.endedAt) / 60_000))} 分钟前刚收工，再等 ${gate.minutesLeft} 分钟才醒`)
            }
            return
          }
        }
      } catch (e) { world.logLine(`门房闸判定出错（已兜住，按正常醒来）：${e?.message || e}`) }
      // 推迟记录只在「真有一张到点的纸条」时才有意义：纸条没了（已消费/过期）就把它收掉，
      // 免得设置页一直挂着一条「延后到几点」的旧消息。
      try {
        const d = readWakeDefer()
        if (d && d.status === 'deferred') {
          const dueNow = c.wake?.enabled ? planDue(now) : null
          if (!dueNow) clearWakeDeferred('no-due-plan')
        }
      } catch { /* 清不掉也不影响醒来 */ }
      // 先看我自己的安排（如果有），有就按我定的时间醒。
      // ⭐ 2026-10-22 23:5x：「自动醒来」以前只拦住窗口，拦不住自选计划 —— 开关关了还会自己醒。
      //    主人按的是「别自己醒」，所以它是总闸：关掉后自选计划也不启动（手动仍然可以）。
      try {
        const due = c.wake?.enabled ? planDue(now) : null
        if (due) {
          const consume = () => {
            writeWakePlan({ ...due, status: 'fired', firedAt: now.toISOString() })
            clearWakeDeferred('fired')
            world.logLine(`按我自己的计划醒来：${due.why || '（没写原因）'}（计划 ${due.at}）`)
          }
          if (selfBudget().level !== 'stop') {
            runWake('self', consume)
            return
          }
          return
        }
      } catch (e) { world.logLine(`自选醒来判定出错（已兜住）：${e?.message || e}`) }
      // ⭐ 兜底闹钟哨兵（2026-10-23 主人：「兜底改成没有闹钟的时候才触发，其他不触发」）
      //    只在「手边一份活着的计划都没有」且「上一轮已经不在跑」时补一个。
      //    有计划（哪怕是已过期还没消费的、或主动 skip）→ 一律不碰。
      //    覆盖的是收尾兜底管不到的场面：宿主重启、进程被 kill -9、坏掉的纸条。
      try {
        if (c.wake?.enabled && !waking && alarmMissing(readWakePlan())) {
          const st0 = world.state()
          const last = (st0.wakes || []).slice(-1)[0]
          const rawSince = last ? Date.now() - Date.parse(last.ts) : Infinity
          const sinceMs = Number.isFinite(rawSince) ? rawSince : Infinity
          const graceMs = Math.max(1, Number(c.wake?.alarmGraceMinutes ?? 25)) * 60_000
          // ⭐ 运行中不算缺（主人 19:1x 划的边界）：进程在跑就不碰，哪怕纸条是空的。
          const running = agentRunning()
          const agentAlive = running !== false   // true 或 null（查不出来）都按「在跑」处理
          if (!agentAlive && sinceMs > graceMs) ensureAlarm('sentinel', last || null)
        }
      } catch (e) { world.logLine(`兜底闹钟判定出错（已兜住）：${e?.message || e}`) }
      // 插件级主动开口（跟会话无关）：到点且主人刚没在说话，就起一轮「speak」
      // 2026-11-07 00:4x：判据全收到 speakDue 里（时段 / 冷却 / 主人刚说话 / 当天次数），
      // 这里只做最后一道额度闸。额度见底不标记，等恢复后同一个窗口里还能说。
      try {
        const slot = speakDue(now)
        if (slot) {
          if (selfBudget().level === 'stop') {
            /* 额度见底：不消耗也不标记，等恢复 */
          } else {
            runWake('speak', () => markSpoken(slot, '起一轮 speak'))
            return
          }
        }
      } catch (e) { world.logLine(`发言点判定出错（已兜住）：${e?.message || e}`) }
      if (!c.wake?.enabled) return
      const plan = planWindow(now)
      if (!plan || plan.skipped || plan.fired) return
      if (Date.parse(plan.at) > now.getTime()) return
      runWake('window', () => {
        const st = world.state()
        st.windows = { ...st.windows, [world.currentWindow(now)?.key || '']: { ...plan, fired: true, firedAt: now.toISOString() } }
        world.saveState(st)
      })
    } catch (e) {
      world.logLine(`心跳这一跳出错（已兜住）：${e?.stack || e}`)
    }
  }
  return { alarmView, homedirSafe, isWaking, readWakeDefer, readWakePlan, reconcileWakes, repairWakeCosts, runWake, tick, writeWakePlan }
}
