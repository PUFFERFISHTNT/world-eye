// World Eye tool definitions. The host injects dependencies and owns registration.

export function registerPlanWake(tool, deps) {
  tool({
    name: 'eye_plan_wake',
    description: '定下「我下次什么时候醒、为什么」——醒来与否由我自己决定，不再被固定时间表控制。'
      + '在每一轮快结束时调用它（不额外花钱：这个决定是在已经醒着的那一轮顺手做的）。'
      + '传 inMinutes（多少分钟后）或 at（ISO 时间），写一句 why；不想按时醒就传 skip。'
      + '⚠️ 不做重活前也要先定一个保守的（比如 25 分钟），做完再改成真正想要的时间点——'
      + '纸条被消费后没有新计划，心跳才会兜底补一个（有闹钟绝不覆盖）。',
    parameters: {
      inMinutes: { type: 'number', description: '多少分钟后醒（例如 90）' },
      at: { type: 'string', description: '也可以直接给 ISO 时间' },
      why: { type: 'string', description: '为什么这个点醒（写给下一次的自己看）' },
      skip: { type: 'boolean', description: 'true = 这一轮先不定，交给默认窗口' },
    },
    async execute(args) {
      const { cfg, world, writeWakePlan } = deps
      const now = new Date()
      // ⭐ 记下是**哪一轮**写的（runWake 会把这一轮的 ts 传进 env）：
      //    收尾兜底靠它判断「这张纸条是不是这一轮自己留的」。
      const wakeId = String(process.env.DSH_WORLD_EYE_WAKE_ID || '')
      if (args.skip) {
        writeWakePlan({ status: 'skip', setAt: now.toISOString(), why: String(args.why || ''), wakeId })
        const armed = cfg().wake?.windowEnabled === true
        world.logLine(`我定了 skip（这一轮不自己醒${armed ? '，交给兜底窗口' : '；兜底窗口关着 = 真的不醒'}）`)
        return {
          ok: true,
          skipped: true,
          note: armed ? '交给兜底窗口' : '⚠️ 兜底窗口关着：skip = 真的不醒，想再醒记得自己给时间',
        }
      }
      let at = null
      if (Number(args.inMinutes) > 0) at = new Date(now.getTime() + Number(args.inMinutes) * 60_000).toISOString()
      else if (args.at) {
        const t = Date.parse(String(args.at))
        if (!Number.isFinite(t)) throw new Error(`时间看不懂：${args.at}`)
        at = new Date(t).toISOString()
      }
      if (!at) throw new Error('要么给 inMinutes，要么给 at')
      const minLead = 10 * 60_000
      if (Date.parse(at) - now.getTime() < minLead) at = new Date(now.getTime() + minLead).toISOString()
      const plan = { at, why: String(args.why || '').slice(0, 200), setAt: now.toISOString(), status: 'planned', wakeId }
      writeWakePlan(plan)
      world.logLine(`我给自己定了下次醒来：${at}（${plan.why || '没写原因'}）`)
      return { ok: true, plan, note: '心跳到点会读这个文件；文件被消费后如果没有新计划，心跳才会兜底补一个' }
    },
  })
}

export function registerWake(tool, deps) {
  tool({
    name: 'eye_wake',
    description: '心跳控制：now=立刻醒一次（跑一轮 headless 的自己）；speak=立刻主动开口说一句；on/off=开/关自动醒来总闸；dry=只看「现在会不会醒、为什么」（含兜底窗口开没开）。',
    parameters: { mode: { type: 'string', description: 'now / speak / on / off / dry' } },
    async execute(args) {
      const { alarmView, cfg, dayKey, doorGate, readWakePlan, runWake, selfBudget, world } = deps
      const mode = String(args.mode || 'dry')
      if (mode === 'on' || mode === 'off') {
        world.updateConfig({ wake: { enabled: mode === 'on' } })
        return { ok: true, wake: { ...cfg().wake, enabled: mode === 'on' } }
      }
      if (mode === 'speak') return runWake('speak')
      if (mode === 'dry') {
        const now = new Date()
        const windowOn = cfg().wake?.windowEnabled === true
        const win = windowOn ? world.currentWindow(now) : null
        const st = world.state()
        return {
          ok: true,
          now: now.toISOString(),
          windowEnabled: windowOn,
          inWindow: win,
          nextWindow: windowOn ? world.nextWindow(now) : null,
          wakePlan: readWakePlan(),
          alarm: alarmView(),
          plan: win ? st.windows[win.key] || null : null,
          // ⭐ 2026-10-29：只数**真的起过**的（有金额或在跑）；没起来的那批不算「醒了 N 次」
          wakesToday: st.wakes.filter((w) => w.day === dayKey()
            && (w.cost != null && Number.isFinite(Number(w.cost)) || String(w.status || '') === 'running')).length,
          budget: selfBudget().level,
          autoWake: cfg().wake.enabled,
          // 2026-10-26：到点时会不会因为门房在跑而被推迟，一眼能看到
          doorGate: cfg().wake?.doorGate === false
            ? { enabled: false }
            : { enabled: true, ...doorGate({ delayMinutes: Number(cfg().wake?.doorDelayMinutes ?? 5) }) },
        }
      }
      const r = runWake('manual')
      return r
    },
  })
}
