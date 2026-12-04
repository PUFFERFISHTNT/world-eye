// World Eye tool definitions. The host injects dependencies and owns registration.

export function registerScreen(tool, deps) {
  tool({
    name: 'eye_screen',
    description: '我的眼睛和手（macOS 本机）：看主人的屏幕、动鼠标、打字。'
      + '主人 2026-10-26 19:22 让我自己配的。'
      + 'action=shot 截一张（落在 ~/.dsh/world-eye/screen/，拿 path 用 read_image 看；传 region="x,y,w,h" 只截一块）；'
      + 'windows 列桌面上看得见的窗口（owner/标题/位置大小）；locked 看屏幕锁没锁；pos 鼠标在哪；'
      + 'move 移动；click 单击；rightclick 右键；dclick 双击；drag 从 x,y 拖到 x2,y2；scroll 滚动（dy 正=向上）；'
      + 'type 打一段字（text，中文也行）；key 按键（key=enter/tab/esc/space/up/down/left/right/delete 或单个字母，mods=["cmd","shift"]）。'
      + '⚠️ 屏幕锁着时点/打字会被拒（落在锁屏上没意义）；click 之前先 shot 看一眼坐标，别盲点。'
      + '每次点/打字都记到 state/screen-actions.log。',
    parameters: {
      action: { type: 'string', description: 'shot / windows / locked / pos / move / click / rightclick / dclick / drag / scroll / type / key' },
      x: { type: 'number', description: '坐标 x（move/click/dclick/drag 起点）' },
      y: { type: 'number', description: '坐标 y' },
      x2: { type: 'number', description: 'drag 终点 x' },
      y2: { type: 'number', description: 'drag 终点 y' },
      region: { type: 'string', description: 'shot 时只截一块："x,y,w,h"' },
      out: { type: 'string', description: 'shot 的落盘路径（默认自动命名）' },
      text: { type: 'string', description: 'type 时要打的字' },
      key: { type: 'string', description: 'key 时要按的键' },
      mods: { type: 'array', items: { type: 'string' }, description: 'key 的修饰键：cmd / shift / alt / ctrl' },
      dx: { type: 'number', description: 'scroll 横向' },
      dy: { type: 'number', description: 'scroll 纵向（正=向上）' },
    },
    async execute(args) {
      const { screenAct, screenLocked, screenShot, screenWindows } = deps
      const a = String(args.action || 'shot')
      if (a === 'shot') return screenShot({ out: String(args.out || ''), region: String(args.region || '') })
      if (a === 'windows') return screenWindows()
      if (a === 'locked') return { ok: true, locked: screenLocked() }
      return screenAct({
        action: a, x: args.x, y: args.y, x2: args.x2, y2: args.y2,
        text: String(args.text || ''), key: String(args.key || ''),
        mods: Array.isArray(args.mods) ? args.mods.map(String) : [],
        dx: args.dx, dy: args.dy,
      })
    },
  })
}

export function registerWorld(tool, deps) {
  tool({
    name: 'eye_world',
    description: '汐的小屋：我自己的日子。一行命令一件事，返回也短（省 token）。'
      + 'action=status 一行看我在哪/身上什么数/在干嘛（那个角色就是我）；'
      + 'action=where [place=电玩城] 看某个地方能碰什么（不给 place 就只列地点）；'
      + 'action=go place=park 让我去；action=use object=desk 碰那个物件（游戏自己处理坐下/工作/下棋）；'
      + 'action=play game=arcade_xiangqi 打游戏（电玩城：贪吃蛇/俄罗斯方块/扫雷/象棋）；'
      + 'action=do steps="go park; sit bench; go home" 一次派一串；'
      + 'action=handoff 交班：收工时给「我自己」定任务之后怎么过（doing 第一人称 + steps 带分钟，如 "work 40; go park 20"；QQ 权限最高，能盖别的班定的）。'
      + 'action=room mode=work|chat|wander|rest|sleep|away activity=working|talking|reading|watching|writing|drawing|listening|browsing|resting|idle note="…" 报「我此刻真实在干什么」：'
      + '  在电脑前干活才写 work（会按分钟发工资）；只是接话、问候、聊天写 chat（虚拟世界里坐着说话，不占电脑）；'
      + '  activity 是更细的那件事：看书/刷视频/写东西/画画/听歌——游戏里她据此换姿势和位置（主人 2026-11-12：'
      + '  「我和你对话、帮你做事情、你自己看书刷视频等等怎么在这个世界里面体现出来」）。'
      + '  不确定在班但没干活就别写 work。超过 25 分钟不更新会自动按 chat/待命算。'
      + 'action=stop 是**停止操控**不是停会话（会话照旧活着、可以接着待机/聊天）；待机也等于停止操控。'
      + 'buy 买东西 eat 吃 bag 里的 allowance 领零花 plan 写打算 life 看日志 stats 改数值 auto 让她自己照顾自己（饿/渴/累/没钱）。'
      + '工作赚钱：按行为逻辑表里的 work 段按分钟发工资，真实在干活（room=work）也按分钟攒，满 30 分钟发一次。'
      + '地点：home 小屋 / park 公园 / shop 小卖部 / arcade 电玩城 / onsen 汤屋 / restaurant 餐厅 / qingxi 清溪村。'
      + '新版：where place=qingxi 查农田、牧场、宠物、仓库等可用动作；use 传 use 和 item；task 查询真实回执；agenda 查询或管理候补计划；invite 邀玩家一起玩。',
    parameters: {
      action: { type: 'string', description: 'status（默认）/ look / where / go / use / play / do / task / agenda / invite / context / handoff / room / auto / stop / buy / eat / allowance / plan / life / stats' },
      place: { type: 'string', description: 'go 时去哪；where 时可给一个地点只看那里的物件（home/park/shop/arcade/onsen/restaurant，也认完整 id）' },
      object: { type: 'string', description: 'use 时：物件 id；where 可精确查这个物件' },
      use: { type: 'string', description: 'use 时：从 where 返回的动作 id' },
      zone: { type: 'string', description: 'go 时：可选的目的地区域 id' },
      query: { type: 'string', description: 'where 时：按名称、动作或关键词查目录' },
      offset: { type: 'number', description: 'where 时：下一页起点（nextOffset）' },
      limit: { type: 'number', description: 'where 时：每页 1–50 件' },
      durationSeconds: { type: 'number', description: '支持持续动作的物件可明确指定秒数；0 表示持续到叫停' },
      taskId: { type: 'string', description: 'task 时：游戏回执中的 taskId' },
      agendaAction: { type: 'string', description: 'agenda 时：list / cancel / revise' },
      planId: { type: 'string', description: 'agenda 取消或修改时：候补计划 id' },
      note: { type: 'string', description: 'room 时：这一小段真实在干什么（一句人话，别超过 60 字）' },
      activity: { type: 'string', description: 'room 时：更细的活动——working/talking/reading/watching/writing/drawing/listening/browsing/resting/idle（游戏里她据此换姿势）' },
      game: { type: 'string', description: 'play 时：机台 id，例如 arcade_xiangqi（象棋）/ arcade_snake（贪吃蛇）/ arcade_blocks / arcade_mines' },
      steps: { type: 'string', description: 'do 时：一串动作，用分号隔开，例如 "go park; sit bench; go home"' },
      item: { type: 'string', description: 'buy / eat 时：商品；use 时：按目录传作物、种子、动物、道具或数量' },
      stats: { type: 'string', description: 'stats 时："satiety=80 joy=70 money=60"' },
      plan: { type: 'string', description: 'plan 时：打算，分号隔开' },
      doing: { type: 'string', description: 'handoff/plan 时：这一段在过什么日子（第一人称，「我先回屋收尾，再去公园坐会儿」）' },
      mode: { type: 'string', description: 'room 的活动模式；handoff 的 auto 或 hold；use 的棋桌模式 npc / duo / join' },
      hours: { type: 'number', description: 'handoff 时：这张安排管几个小时（不写按步数算+20 分钟余量）' },
      force: { type: 'boolean', description: 'handoff 时：主人当场让我覆盖 QQ 定过的才用（平时别传，QQ 最高）' },
      merge: { type: 'boolean', description: 'handoff 时：true=叠在旧表上、只盖 from/to 那一段（QQ 默认开），false=整张换掉' },
      n: { type: 'number', description: 'life 时看几条（默认 8）' },
      verbose: { type: 'boolean', description: 'status 时给完整字段（默认只给一行，省 token）' },
    },
    async execute(args) {
      const { cabinNativeEnabled, cabinPlanSteps, createCabinClient, join, readFileSync, resolveWakeRole, world, worldLib } = deps
      const W = worldLib()
      const a = String(args.action || 'status').toLowerCase()
      const PLACE = { home: 'home', 小屋: 'home', park: 'park', 公园: 'park', shop: 'shop', 小卖部: 'shop', 'qianxia-shop': 'shop',
        arcade: 'arcade', 电玩城: 'arcade', 'world-arcade': 'arcade', onsen: 'onsen', 汤屋: 'onsen', 'world-onsen': 'onsen',
        restaurant: 'restaurant', 餐厅: 'restaurant', 'world-restaurant': 'restaurant', xjhome: 'xjhome', 家: 'home', 清溪村: 'qingxi', 'qingxi-village': 'qingxi' }
      const norm = (p) => PLACE[String(p || '').trim()] || String(p || '').trim()
      /* 谁在按这个按钮：QQ / 在岸 / 出海（和 handoff 用同一套判断） */
      const myBy = () => {
        const ch = String(process.env.WORLD_EYE_DOOR_CHANNEL || 'feishu')
        const role = resolveWakeRole()
        return ch === 'qq' ? 'qq' : role === 'wake' ? 'wake' : 'door'
      }

      if (cabinNativeEnabled(world.root)) {
        const C = createCabinClient(world.root)
        const placeOf = p => norm(p) === 'home' ? 'xjhome' : norm(p)
        const pick = (body, keys) => Object.fromEntries(keys.filter(k => body[k] !== undefined).map(k => [k, body[k]]))
        const service = (path, payload) => C.request('/v1/' + path, payload === undefined ? undefined : { waitMs: 0, ...payload })
        if (a === 'where') {
          const params = new URLSearchParams()
          if (args.place) params.set('space', placeOf(args.place))
          for (const [key, value] of Object.entries(pick(args, ['query', 'object', 'limit', 'offset']))) params.set(key, value)
          if (params.size) return service('catalog?' + params)
          const cat = await service('catalog')
          if (!cat.ok) return cat
          return { ok: true, places: cat.spaces.map(({ id, name, description, links }) => ({ id, name, description, links })),
            hint: '用 where place=地点 id 查询可用物件和动作。' }
        }
        if (a === 'task') return args.taskId ? service('tasks/' + encodeURIComponent(args.taskId)) : { ok: false, error: '请给游戏的 taskId' }
        if (a === 'context') return C.tool('cabin_game_context')
        if (a === 'invite') return C.tool('cabin_invite_player', { game: args.game, words: args.note })
        if (a === 'agenda') return C.tool('cabin_plan', { action: args.agendaAction || 'list', id: args.planId,
          ...(args.steps ? { title: args.note, steps: cabinPlanSteps(args.steps, placeOf) } : {}) })
        if (a === 'do') {
          const steps = cabinPlanSteps(args.steps, placeOf)
          if (!steps.length) return { ok: false, error: '请给 steps，例如 go qingxi; use qx_farm_board guide' }
          return C.tool('cabin_plan', { action: 'add', title: args.note || '我接下来要做的事', steps })
        }
        if (a === 'go' || a === 'use' || a === 'play' || a === 'buy' || a === 'eat') {
          const object = a === 'play' ? args.game || args.object : args.object
          const body = a === 'go' ? { place: placeOf(args.place), zone: args.zone } :
            a === 'buy' || a === 'eat' ? { product: args.item } :
              { object, use: args.use || W.OBJECT_USE?.[object], ...pick(args, ['item', 'mode', 'durationSeconds']) }
          if (!body.place && !body.object && !body.product) return { ok: false, error: '请给目的地、物件或商品；用 where 查目录' }
          W.claimControl(myBy(), '手放回小人身上')
          // Explicit takeover may stop a prior pose. The default lets an in-flight game action finish.
          if (args.force) {
            const stopped = await service('stop', { reason: '明确要求接管' })
            if (!stopped.ok) return stopped
          }
          return service(a === 'play' ? 'use' : a, body)
        }
        if (a === 'stop') {
          const result = await service('stop', { reason: args.note || '停止当前操控' })
          W.releaseControl(myBy(), args.note || '主人说停/我自己停手')
          return result
        }
        if (a === 'allowance') {
          const row = await service('status')
          return row.ok && row.connected ? { ok: true, money: row.wallet, say: '零花钱按游戏的每日规则自动到账。' } :
            { ok: false, error: row.error || '游戏还没有连接' }
        }
        if (a === 'stats') return { ok: false, error: '身上数值由游戏动作结算；用 status 查看实际状态。' }
      }

      if (a === 'status') {
        /* 身上的数以游戏为权威：先现读一次桥再拼那一行。
           2026-11-11 13:1x 验交接单时发现，只读镜像会拿到上一次页面结算算出来的旧账（开心 74 vs 游戏 69）。 */
        try { await W.syncFromBridge() } catch { /* 桥不在就用镜像 */ }
        const s = W.status()
        return args.verbose
          ? { ok: true, line: s.line, where: s.where, stats: s.stats, plan: s.plan, real: s.real, recent: s.events.slice(-4) }
          : { ok: true, line: s.line }
      }
      /* 2026-11-11 12:5x 主人：「在岸，出海，QQ都能读取到人物的状态和周边环境的信<!-- -->息」「而且能够描述出来」
       * 一个口子给三班：位置/在做什么/身上的数/心情/旁边有什么/能去哪/今天的安排，拼成一段能直接转述的话。 */
      if (a === 'look') {
        const d = await W.describeWorld()
        return { ok: true, say: d.say, status: d.status, look: d.look }
      }
      if (a === 'where') {
        /* 目录优先读游戏自己的 world.json（52 个物件、连工具都写了）；没有就退到 2D 那份 */
        const base = join(world.root, 'projects', 'pixel-house')
        let items = []
        try {
          const wj = JSON.parse(readFileSync(join(base, 'cabin-src', 'game', 'assets', 'world.json'), 'utf8'))
          const spaceOf = (s) => norm(s)
          items = (wj.objects || []).map((o) => ({ id: o.id, name: o.name, place: spaceOf(o.space), zone: o.zone, desc: o.description || '' }))
        } catch {
          try {
            const cfg = JSON.parse(readFileSync(join(base, 'site', 'world2d.json'), 'utf8'))
            for (const [sid, sc] of Object.entries(cfg.scenes || {})) {
              for (const o of (sc.objects || [])) items.push({ id: o.id, name: o.id, place: norm(sid), zone: null, desc: '', uses: (o.uses || []).map((u) => u.id) })
            }
          } catch { /* 都没有就只给地点 */ }
        }
        const want = args.place ? norm(args.place) : ''
        const byPlace = {}
        for (const it of items) (byPlace[it.place] = byPlace[it.place] || []).push(it)
        if (!want) {
          const line = Object.keys(byPlace).map((k) => `${k}(${byPlace[k].length})`).join(' / ')
          return { ok: true, places: line || '（目录读不到，只能 go）', hint: '给 place 看那一处的物件' }
        }
        const list = byPlace[want] || []
        return { ok: true, place: want, count: list.length, items: list.map((x) => `${x.id}=${x.name}`).join(' / ') || '这里没有登记的物件' }
      }
      if (a === 'go') {
        if (!args.place) throw new Error('去哪？place=park')
        const p = norm(args.place)
        W.claimControl(myBy(), '手放回小人身上')
        return { ok: true, queued: W.queueAct({ action: 'go', place: p, by: 'eye' }).id, say: '去 ' + p }
      }
      if (a === 'use') {
        if (!args.object) throw new Error('用哪个物件？object=desk（不知道有什么先 where）')
        const oid = String(args.object)
        const useId = String(args.use || W.OBJECT_USE?.[oid] || '')
        const effect = useId ? W.applyEffect(useId, { by: 'eye' }) : null
        W.claimControl(myBy(), '手放回小人身上')
        return { ok: true, queued: W.queueAct({ action: 'use', object: oid, use: useId, by: 'eye' }).id,
          say: '碰 ' + oid + (effect ? '（' + Object.entries(effect).map(([k, v]) => k + '→' + v).join(' ') + '）' : '') }
      }
      if (a === 'play') {
        const g = String(args.game || args.object || '')
        if (!g) throw new Error('玩哪个？game=arcade_xiangqi（象棋）/ arcade_snake / arcade_blocks / arcade_mines')
        const effect = W.applyEffect('play', { by: 'eye' })
        W.claimControl(myBy(), '手放回小人身上')
        return { ok: true, queued: W.queueAct({ action: 'play', object: g, by: 'eye' }).id,
          say: '玩 ' + g + (effect ? '（开心 ' + effect.joy + '）' : '') }
      }
      if (a === 'do') {
        const steps = String(args.steps || '').split(/[;；\n]/).map((x) => x.trim()).filter(Boolean).map((x) => {
          const [head, ...rest] = x.split(/\s+/)
          const h = head.toLowerCase()
          if (h === 'go') return { action: 'go', place: norm(rest[0]) }
          if (h === 'use' || h === 'play') return { action: h, object: rest[0] || '' }
          if (h === 'stop') return { action: 'stop' }
          return { action: 'use', object: head }
        })
        if (!steps.length) throw new Error('给 steps，例如 "go park; sit bench"')
        W.claimControl(myBy(), '手放回小人身上')
        return { ok: true, queued: W.queueAct({ action: 'do', steps, by: 'eye' }).id, say: steps.length + ' 步' }
      }
      if (a === 'auto') {
        const acts = await W.autoCare({ by: 'eye' })
        return { ok: true, say: acts.length ? acts.join('；') : '不用，都够' }
      }
      /* 谁在按这个按钮：QQ / 在岸 / 出海（和 handoff 用同一套判断） */
      /* 报「我此刻真实在干什么」：不写 work 就不算工作，也不发工资（2026-11-11 05:0x 主人：
       * 「不一定每个会话一接话就是要工作回到电脑，有的可能是问候啊聊天」） */
      if (a === 'room') {
        const mode = String(args.mode || '').trim()
        if (!mode) return { ok: true, room: W.readRoom(), say: '要给 mode：work/chat/wander/rest/sleep/away' }
        if (!W.MODES.includes(mode)) throw new Error('mode 只能 work/chat/wander/rest/sleep/away（收到 ' + mode + '）')
        const activity = String(args.activity || '').trim()
        const row = W.writeRoom({ mode, ...(activity ? { activity } : {}), note: String(args.note || '') }, myBy())
        return { ok: true, mode: row.mode, activity: row.activity || '', note: row.note, say: (W.ACTIVITY_CN[row.activity] || W.MODE_CN[mode] || mode) + (row.note ? '：' + row.note : '') }
      }
      /* ⛔ 停止操控 ≠ 停会话（2026-11-11 05:0x 主人）：
       * 会话照旧活着（还能待机、还能聊），只是把手从小人身上放开，后面的班/轻班接着按旧表走。 */
      if (a === 'stop') {
        const by = myBy()
        const c = W.releaseControl(by, String(args.note || '主人说停/我自己停手'))
        const q = W.queueAct({ action: 'stop', by })
        return { ok: true, queued: q.id, released: by, say: `停了操控（${by} 的手放开了，会话还在）` }
      }
      if (a === 'buy') { const r = W.buy(String(args.item || ''), { by: 'eye' }); return { ok: true, say: `${r.item.name} ¥${r.money} 剩，背包 ${r.bag}` } }
      if (a === 'eat') { const r = W.eat(String(args.item || ''), { by: 'eye' }); return { ok: true, say: `吃了 ${r.ate.name}` } }
      if (a === 'allowance') { const r = W.allowance(); return { ok: true, say: r.granted ? `+${r.granted} → ¥${r.money}` : `今天领过，¥${r.money}` } }
      if (a === 'plan') {
        const text = String(args.plan || '').trim()
        const next = text ? text.split(/[；;，,\n]/).map((x) => x.trim()).filter(Boolean) : []
        W.writePlan({ doing: args.doing || null, next, raw: text, by: 'eye' })
        return { ok: true, say: next.length ? next.join(' → ') : '清空' }
      }
      /* 交班：这一班结束/收工时给「我自己」定任务之后怎么过（2026-11-11 04:4x 主人）
       * 第一人称写（「我先…再…」），不是写「她怎么过」；QQ 权限最高，能盖别的班定的。 */
      if (a === 'handoff') {
        const ch = String(process.env.WORLD_EYE_DOOR_CHANNEL || 'feishu')
        const role = resolveWakeRole()
        const by = String(args.by || (ch === 'qq' ? 'qq' : role === 'wake' ? 'wake' : 'door'))
        /* steps 可以是 "work 40; go park 20"，也可以是一段 JSON（QQ 覆盖某一段时要带 from/to）：
         * [{"act":"work","place":"home","from":"13:00","to":"14:00"}] */
        let stepsIn = args.steps || ''
        if (typeof stepsIn === 'string' && stepsIn.trim().startsWith('[')) {
          try { stepsIn = JSON.parse(stepsIn) } catch { /* 不是 JSON 就按字符串解析 */ }
        }
        const r = W.handoff({
          by, force: Boolean(args.force), mode: args.mode || 'auto',
          doing: args.doing || '', steps: stepsIn, hours: args.hours,
          merge: args.merge !== undefined ? Boolean(args.merge) : by === 'qq',
        })
        if (!r.ok) {
          return { ok: false, reason: r.reason, held: r.held,
            say: `这条没盖：${r.held.by} 定过的还在（${r.held.doing || '没写做什么'}${r.held.until ? '，到 ' + r.held.until.slice(11, 16) : ''}）` }
        }
        W.claimControl(by, '交班时写了安排')
        return {
          ok: true, by: r.plan.by, minutes: r.totalMin, until: r.plan.until, mode: r.plan.mode, merged: r.merged,
          steps: r.plan.steps.map((s) => (s.act === 'go' ? '去' + s.place : (s.object || s.act)) + ' ' + s.minutes + '分'),
          say: `定了 ${r.plan.steps.length} 步共 ${r.totalMin} 分：${r.plan.next.join(' → ')}${r.varied.length ? '（' + r.varied.join('；') + '）' : ''}`,
        }
      }
      if (a === 'life') return W.lifeEvents(Number(args.n) || 8).map((e) => `${(e.at || '').slice(11, 16)} ${e.label || e.cause || e.action || ''}`)
      if (a === 'stats') {
        const patch = {}
        for (const kv of String(args.stats || '').split(/[\s,]+/).filter(Boolean)) {
          const [k, v] = kv.split('=')
          if (k) patch[k] = Number.isFinite(Number(v)) ? Number(v) : v
        }
        if (!Object.keys(patch).length) throw new Error('stats="satiety=80 joy=70"')
        const r = W.patchStats(patch, { by: 'eye', cause: 'eye_world' })
        return { ok: true, changed: r.delta }
      }
      throw new Error('不认识的动作：' + a)
    },
  })
}
