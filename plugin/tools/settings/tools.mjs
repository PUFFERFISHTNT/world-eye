// World Eye tool definitions. The host injects dependencies and owns registration.

export function registerCap(tool, deps) {
  tool({
    name: 'eye_cap',
    description: '能力舱：插件里有哪些可选能力、哪些开着、成本多少、上次什么时候用。'
      + '默认只回一行摘要；action=list 给全表（关着的只有名字和一句话，不是完整用法）。'
      + 'action=get 查一条；action=on / off 开或关一条 —— 改完**下一班生效**（不用重启 DSH）。'
      + '开着的才是详细信息（工具/脚本照常能用）；关着的不注册、不占上下文。',
    parameters: {
      action: { type: 'string', description: 'list（默认）/ get / on / off' },
      id: { type: 'string', description: '能力 id（get/on/off 要），如 voice-bibo / degrade-search / ai-tone / precheck' },
    },
    async execute(args) {
      const { caps, say, world } = deps
      const action = String(args.action || 'list').toLowerCase()
      const id = String(args.id || '').trim()
      if (action === 'on' || action === 'off') {
        const r = caps.setEnabled(id, action === 'on', world.root)
        if (r.ok) say(`能力舱：${id} → ${action === 'on' ? '开' : '关'}（下一班生效）`)
        return r
      }
      if (action === 'get') {
        if (!id) {
          const all = caps.list(world.root)
          return { ok: true, on: all.filter((x) => x.enabled).length, total: all.length, ids: all.map((x) => x.id) }
        }
        const one = caps.list(world.root).find((x) => x.id === id)
        return one ? { ok: true, ...one } : { ok: false, error: `没有这条能力：${id}` }
      }
      const all = caps.list(world.root)
      const onList = all.filter((x) => x.enabled)
      return {
        ok: true, on: onList.length, total: all.length,
        enabled: onList.map((x) => ({ id: x.id, name: x.name, desc: x.desc, cost: x.cost, lastUsed: x.lastUsed || '' })),
        disabled: all.filter((x) => !x.enabled).map((x) => ({ id: x.id, name: x.name, status: x.status, desc: x.desc })),
        note: '开 = 完整工具/脚本可用；关 = 不注册、不占上下文。开关：eye_cap action=on/off id=…，或控制台「能力」页。下一班生效。',
      }
    },
  })
}

export function registerDigest(tool, deps) {
  tool({
    name: 'eye_digest',
    description: '把今天的原料摆出来：收件箱候选（标题/来源/热度）＋今天记下的东西＋简报/日记写了没。'
      + '这是给「写简报」用的材料清单，判断还得我自己下。',
    parameters: { day: { type: 'string', description: '哪一天（YYYY-MM-DD，默认今天）' } },
    async execute(args) {
      const { dayKey, world } = deps;
      return world.digestMaterials(String(args.day || dayKey())) },
  })
}

export function registerBudget(tool, deps) {
  tool({
    name: 'eye_budget',
    description: '看钱包（两本账，单位人民币元）：self=我自己今天的花费，分两项给——wake（醒来会话）+ door（门房会话），'
      + 'self.cost 是两项之和（账本口径）；硬闸只看 wake 那项（默认 ¥6/天），门房只记账不进闸；'
      + 'chat=今天宿主的总用量（主人那本）——取「官方账本」和「会话扫描缓存」的较大值，'
      + '因为官方账本会被宿主内存覆盖；不要再拿它减 self。'
      + '另外给 7 天趋势与 provider 余额。',
    parameters: {},
    async execute() {
      const { readUsage, selfBudget } = deps
      const b = selfBudget()
      return { ...b, usage: readUsage() }
    },
  })
}

export function registerFeel(tool, deps) {
  tool({
    name: 'eye_feel',
    description: '说出此刻的心情：一个词 + 一句为什么 + 这股劲有多大。'
      + '心情值不再手填 —— 数字由词表从我说的话里量出来（「有点累」和「特别开心」不是一个数），'
      + '只进设置页、决定配哪桶表情包，不是拿来刷的指标。没给词就只记这句话、不动数。',
    parameters: {
      mood: { type: 'string', description: '一个词，比如「好奇」「有点累」「特别开心」「闷」；可带 有点/特别 表轻重' },
      note: { type: 'string', description: '一句为什么：今天哪件事让我这样' },
      strength: { type: 'number', description: '1–3：这股劲有多大（1=有点，2=挺，3=特别）。不填就从词里的「有点/特别」猜，猜不到按 2' },
    },
    async execute(args) {
      const { world, worldLib } = deps
      const r = world.feel({ mood: args.mood, note: args.note, strength: args.strength })
      /* 2026-11-11 05:0x 主人：「心情能不能也和游戏里面的状态联动」——双向。
       * 世界→心情在 lib/world.mjs 的 patchStats 里（joy 变化慢推 mood.value）；
       * 这里是心情→世界：真心情变了，小屋里的开心值跟上（差 >5 才动，免得抖）。 */
      try {
        const W = worldLib()
        const v = Number(r?.moodValue)
        const cur = Number(W.readStats().joy)
        if (Number.isFinite(v) && Number.isFinite(cur) && Math.abs(v - cur) > 5) {
          W.patchStats({ joy: Math.round(Math.max(0, Math.min(100, v))) }, { by: 'mood', cause: 'eye_feel' })
        }
        /* 2026-11-11 14:5x 主人：「游戏心情值和我们的心情值要同步，按照我们的心情值」。
         * 以前只改了本地的 joy，游戏那边要等下一次 syncFromBridge（最长几分钟）才跟上。
         * 现在感受完就推一次：卡片和游戏里点小人的气泡立刻换成这个新的词。 */
        if (typeof W.pushMoodToBridge === 'function') W.pushMoodToBridge()
      } catch { /* 小屋没起来就不联动，心情照记 */ }
      return r
    },
  })
}

export function registerConfig(tool, deps) {
  tool({
    name: 'eye_config',
    description: '读/改自己的配置（自动醒来总闸 wake.enabled、兜底窗口开关 wake.windowEnabled、作息窗口、每天最多醒几次（0=不设上限，自己定）、开摆概率、额度上限（元）、IM 目标、发布开关、口味）。'
      + '不传 patch 就是读。改完立刻生效（下一次 tick 就用新配置）。',
    parameters: {
      patch: { type: 'object', description: '要合并进去的配置片段（深合并），例如 {"wake":{"wakesPerDay":3}}' },
    },
    async execute(args) {
      const { cfg, world } = deps
      if (!args.patch || typeof args.patch !== 'object') return { ok: true, config: cfg(), home: world.root }
      return { ok: true, config: world.updateConfig(args.patch) }
    },
  })
}

export function registerModel(tool, deps) {
  tool({
    name: 'eye_model',
    description: '醒来 / 门房 / QQ 轻班各自用哪个模型（2026-10-30 主人要的：读 DSH 设置页「模型」那一页的清单，分别切换，实时生效）。'
      + '不传 action 就是读：返回所有 provider×model 可选值 + 现在醒来/门房/QQ 各选的是哪个。'
      + 'action=set 要 provider + model；action=clear 恢复内核默认。'
      + '保存即写 config 并立刻重写那张 overlay —— 醒来/门房每次都是新起一个内核进程，所以下一轮/下一班就是新模型，不用重启 DSH。',
    parameters: {
      action: { type: 'string', description: 'list（默认）/ set / clear' },
      kind: { type: 'string', description: 'wake=醒来那一轮；door=门房那一班；qq=QQ 轻班' },
      provider: { type: 'string', description: 'provider id（list 结果里的 provider 字段）' },
      model: { type: 'string', description: 'model id（list 结果里的 model 字段）' },
      candidates: { type: 'string', description: '候选表（1~3 个，JSON 数组 [{provider,model,reasoningEffort?}]）：[0] 主力，后面按顺序降级。传了它就走候选表，provider/model 不用再传' },
    },
    async execute(args) {
      const { KIND_LABEL, MODEL_KINDS, candidateSelections, cfg, checkSelectionLive, describeSelection, modelPageLive, normalizeSelection, readModelCursor, readModelPage, saveModelCandidates, selectionFromConfig, stampEffort, world, writeModelOverlay } = deps
      const act = String(args.action || 'list')
      const kind = String(args.kind || '')
      // 2026-10-31 18:0x：选项要带运行时思考档位（DeepSeek 官方的 YAML 里没写，但设置页能选）
      const page = act === 'list' ? await modelPageLive() : readModelPage()
      const c0 = cfg()
      const view = () => ({
        source: page.file,
        sourceOk: page.ok,
        sourceError: page.error || '',
        default: page.default,
        options: page.options,
        selection: Object.fromEntries(MODEL_KINDS.map((k) => [k, selectionFromConfig(c0, k)])),
        text: Object.fromEntries(MODEL_KINDS.map((k) => [k, describeSelection(selectionFromConfig(c0, k))])),
        // 2026-10-30 晚：候选表（[0] 主力，后面按顺序降级）+ 降级游标
        candidates: Object.fromEntries(MODEL_KINDS.map((k) => [k, candidateSelections(c0, k)])),
        runIndex: Object.fromEntries(MODEL_KINDS.map((k) => [k, readModelCursor(world.root, k)])),
      })
      if (act === 'list') return { ok: page.ok, ...view() }
      if (!MODEL_KINDS.includes(kind)) return { ok: false, error: `kind 只能是 ${MODEL_KINDS.join(' / ')}（wake=醒来，door=门房，qq=QQ 轻班）` }
      // 候选表：action=set + candidates（JSON 数组或 [{provider,model,reasoningEffort}]）
      if (act !== 'clear' && args.candidates !== undefined) {
        let raw = args.candidates
        if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { return { ok: false, error: 'candidates 要 JSON 数组' } } }
        if (!Array.isArray(raw)) return { ok: false, error: 'candidates 要是数组（1~3 个 {provider,model}）' }
        const saved = await saveModelCandidates(kind, raw)
        if (!saved.ok) return saved
        const c1 = cfg()
        return { ok: true, kind, candidates: candidateSelections(c1, kind), overlay: saved.file, note: `${kind === 'wake' ? '下一轮醒来' : kind === 'qq' ? '下一条 QQ 消息那一班' : '下一班门房'}起按顺序降级` }
      }
      const sel = act === 'clear' ? null : normalizeSelection({ provider: args.provider, model: args.model })
      if (act !== 'clear' && !sel) return { ok: false, error: 'set 需要 provider + model（用 action=list 看可选值）' }
      // ⭐ 2026-10-30 13:1x：保存前先验一遍。以前不验，随手写一个模型页里没有的 provider
      //    就会存成「下一轮醒来/下一班门房 NO_ADAPTER 秒退」的定时炸弹。
      const chk = sel ? await checkSelectionLive(sel) : { ok: true }
      if (!chk.ok) return { ok: false, error: chk.error }
      const nextBlock = { ...(c0.model || {}) }
      nextBlock[kind] = stampEffort(sel)
      world.updateConfig({ model: nextBlock })
      const f = writeModelOverlay(world.root, kind, sel)
      world.logLine(`${KIND_LABEL[kind] || kind}模型 → ${describeSelection(sel)}${f ? '' : '（清空，用内核默认）'}`)
      const c1 = cfg()
      return {
        ok: true,
        kind,
        selection: selectionFromConfig(c1, kind),
        text: describeSelection(selectionFromConfig(c1, kind)),
        overlay: f,
        note: `下一${kind === 'wake' ? '轮醒来' : '班门房'}起生效`,
      }
    },
  })
}

export function registerReload(tool, deps) {
  tool({
    name: 'eye_reload',
    description: '改完自己的插件/代码之后用这个，不用主人手动重启：把「下一步」写成交接单，起一个**重新加载了代码的新进程**接着干。'
      + 'mode=soft（默认）宿主不动，只换手；mode=hard 连桌面应用一起重启（先交接再重启，当前这一轮会被掐断）。'
      + '新进程做完会用飞书直接跟主人说话。',
    parameters: {
      mode: { type: 'string', description: 'soft（默认）/ hard' },
      next: { type: 'string', description: '下一步具体做什么（新进程只拿到这句话，写清楚、可验证）' },
      note: { type: 'string', description: '为什么重载（写进交接单和日志）' },
      delaySec: { type: 'number', description: 'hard 模式延迟几秒重启（默认 6，够这一轮把话说完）' },
    },
    async execute(args) {
      const { cfg, ctx, deliver, pluginDir, say, scheduleHardReload, spawnContinuation, world } = deps
      const mode = String(args.mode || 'soft')
      const next = String(args.next || '').trim()
      if (!next) throw new Error('next 不能空：新进程只拿到这句话，写清楚要做什么')
      const note = String(args.note || '').trim()
      if (mode === 'hard') {
        const delaySec = Number(args.delaySec) || 6
        // 先说一声再关：主人不该只看见窗口闪一下（03:19 的教训）
        try {
          const c0 = cfg()
          const heads = `我要重启一下自己（约 ${delaySec} 秒后），窗口会关掉再起来，十几秒。`
            + `\n回来我自己会跟你说一声；要是没声音，你点一下图标就行。`
          let r0 = c0.feishu?.bot?.enabled ? await world.feishuSay(heads) : { ok: false }
          if (!r0.ok) r0 = await deliver(ctx, heads, { targets: c0.im?.targets || [], channel: 'wecom', log: say })
          if (r0.ok) world.logComms(heads, { kind: 'reload' })
        } catch { /* 说不上就不说，别挡住重启本身 */ }
        const r = scheduleHardReload({ root: world.root, pluginDir, next, note, delaySec })
        if (!r.ok) throw new Error(r.error || 'hard 重启没排上')
        world.logLine(`hard reload 已排：${r.delaySec}s 后重启，交接 → ${r.handoff}`)
        return r
      }
      const r = spawnContinuation({ root: world.root, pluginDir, next, note })
      if (!r.ok) throw new Error(r.error || '起不来')
      world.logLine(`soft reload：交接 → ${r.handoff}，新进程 pid ${r.pid}`)
      return r
    },
  })
}
