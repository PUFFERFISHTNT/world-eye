// World Eye tool definitions. The host injects dependencies and owns registration.
import { queueSignals } from '../../lib/growth.mjs'

export function registerArchive(tool, deps) {
  tool({
    name: 'eye_archive',
    description: '记忆归档（主人 2026-10-26 要的「长远记忆遗忘」）：太久、又不算长期事实的记录会被搬进 memory/archive/，'
      + '默认召回不再读它（不占上下文），但一条都没删，eye_recall(deep=true) 或 restore 还能找回来。\n'
      + '2026-11-10 起「谁不沉底」按**状态**判，不看排序分：长期事实 / 钉住 / 已压进粗条 / 最近一个窗口内被回捞过；'
      + '结果里报 keptWarm（带 reason）。\n'
      + 'action：status（热/归档各多少）/ scan（先看这次会搬哪些，不动手）/ run（真的搬）/ restore（按 id 搬回热的）。',
    parameters: {
      action: { type: 'string', description: 'status / scan / run / restore' },
      days: { type: 'number', description: '超过多少天算旧（默认读配置 memory.archiveDays，通常 120）' },
      id: { type: 'string', description: 'restore 时：要搬回热文件的那条 id' },
      limit: { type: 'number', description: 'run 时最多搬几条（默认不限）' },
    },
    async execute(args) {
      const { cfg, world } = deps
      const action = String(args.action || 'status')
      if (action === 'restore') return world.restoreMemory(String(args.id || ''))
      const days = Number(args.days) || Number(cfg().memory?.archiveDays ?? 120)
      if (action === 'scan') return world.archiveMemory({ days, dryRun: true })
      if (action === 'run') return world.archiveMemory({ days, limit: Number(args.limit) || 0 })
      return { ok: true, ...world.memoryArchiveStatus() }
    },
  })
}

export function registerWrite(tool, deps) {
  tool({
    name: 'eye_write',
    description: '写东西。target：brief（今天的简报）/ journal（给主人看的公开日记）/ private（只给自己的私人日记）/ '
      + 'letter（信）/ identity（我是谁）/ questions（没想通的问题）/ taste（我的口味）/ capabilities（我会什么）/ '
      + 'goals（主人给的目标 + 我的进度，跨醒来延续的就是这个文件）/ privacy（隐私红线）。\n'
      + '简报和日记默认追加（一天可以写几次），identity/privacy 默认覆盖，goals/capabilities/questions 追加。\n'
      + '可选 signal：写日记/简报时顺手留一句自评（如 self_judged:verbosity_down），先入长势队列，'
      + '下一次自动长势记轮时带走；只认 self_judged / outcome / owner_explicit，夸奖批评会被忽略。',
    parameters: {
      target: { type: 'string', description: 'brief / journal / private / letter / identity / questions / taste / capabilities / goals / privacy' },
      content: { type: 'string', description: '正文（markdown 可以）' },
      append: { type: 'boolean', description: 'true=追加 false=覆盖（留空按 target 的默认）' },
      day: { type: 'string', description: '写哪一天（YYYY-MM-DD，默认今天）' },
      signal: { type: 'string', description: '可选：自评信号，逗号分隔（self_judged:verbosity_down / outcome:fail / owner_explicit:short）；只认这三类' },
    },
    async execute(args) {
      const { cfg, dayKey, world } = deps
      const target = String(args.target || '')
      const day = String(args.day || dayKey())
      const r = world.writeDoc(target, args.content, {
        append: typeof args.append === 'boolean' ? args.append : null,
        day,
      })
      // ⭐ 2026-10-22 主人：「这些本地的文档能不能改动之后自动同步到飞书」
      //   feishu.sync 列了哪些本（现在含 identity/capabilities 这些自我文档），写完就推；
      //   autoSync=false 时不动（手动 eye_feishu sync 仍然能用）。
      let cloud = null
      const fc = cfg().feishu || {}
      if (fc.enabled && fc.autoSync !== false) {
        try { cloud = await world.feishuSync(target, day) } catch (e) { cloud = { ok: false, error: String(e?.message || e) } }
      }
      let signals = null
      if (args.signal) {
        try { signals = queueSignals(world.root, String(args.signal), { src: 'eye_write' }) } catch { /* 队列写不了不影响写文档 */ }
      }
      return { ...r, feishu: cloud, ...(signals ? { signals } : {}) }
    },
  })
}

export function registerRead(tool, deps) {
  tool({
    name: 'eye_read',
    description: '读自己写过的东西：最近的简报 / 公开日记 / 私人日记 / 自我认知。days>1 会读最近几天。',
    parameters: {
      target: { type: 'string', description: 'brief / journal / private / identity / questions / taste / capabilities / goals / privacy' },
      day: { type: 'string', description: '哪一天（默认今天）' },
      days: { type: 'number', description: '读最近几天（默认 1）' },
    },
    async execute(args) {
      const { dayKey, world } = deps
      return world.readDoc(String(args.target || 'brief'), { day: String(args.day || dayKey()), days: Number(args.days) || 1 })
    },
  })
}

export function registerChatlog(tool, deps) {
  tool({
    name: 'eye_chatlog',
    description: '翻所有平台的聊天原话（飞书门房 / 出海 / QQ），统一一个口子查。'
      + 'QQ 上被问到「飞书上聊过的那个事」、或者拿不准自己说过什么时，用这个查，别凭印象、也别说不记得。'
      + 'query 给关键词；不给就返回最近几天的尾巴。返回带 platform（feishu/wake/qq）和时间。',
    parameters: {
      query: { type: 'string', description: '关键词（人名/数字/词组）；留空=最近几天的尾巴' },
      days: { type: 'number', description: '翻最近几天（默认 7，最多 30）' },
      n: { type: 'number', description: '最多回多少条（默认 60，最多 200）' },
      platform: { type: 'string', description: '只看某个平台：feishu / wake / qq（留空=全部）' },
    },
    async execute(args) {
      const { existsSync, join, readFileSync, world } = deps
      const days = Math.min(30, Math.max(1, Number(args.days) || 7))
      const limit = Math.min(200, Math.max(5, Number(args.n) || 60))
      const q = String(args.query || '').trim()
      const only = String(args.platform || '').trim().toLowerCase()
      const home = world.root
      const hits = []
      const dayKeys = []
      for (let i = 0; i < days; i += 1) {
        const d = new Date(Date.now() - i * 86400_000)
        dayKeys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`)
      }
      /* ① 飞书 / 出海：journal/transcripts/<day>.md（门房与醒来，原话+思考） */
      if (!only || only === 'feishu' || only === 'wake') {
        for (const key of dayKeys) {
          const f = join(home, 'journal', 'transcripts', `${key}.md`)
          if (!existsSync(f)) continue
          let lines = []
          try { lines = readFileSync(f, 'utf8').split('\n') } catch { continue }
          let section = ''
          for (let idx = 0; idx < lines.length; idx += 1) {
            const line = lines[idx]
            const m = line.match(/^====\s*(\d{2}:\d{2})\s*·\s*(.+?)\s*====/)
            if (m) { section = m[2]; continue }
            const plat = /出海|醒来/.test(section) ? 'wake' : 'feishu'
            if (only && only !== plat) continue
            if (!q) continue
            if (!line.includes(q)) continue
            const ctx = lines.slice(Math.max(0, idx - 1), Math.min(lines.length, idx + 2))
              .map((x) => String(x).trim()).filter(Boolean).join(' / ')
            hits.push({ day: key, platform: plat, text: ctx.slice(0, 600) })
          }
        }
      }
      /* ② QQ：comms/qq/<day>.jsonl（收/发都记） */
      if (!only || only === 'qq') {
        for (const key of dayKeys) {
          const f = join(home, 'comms', 'qq', `${key}.jsonl`)
          if (!existsSync(f)) continue
          let lines = []
          try { lines = readFileSync(f, 'utf8').split('\n') } catch { continue }
          for (const line of lines) {
            if (!line.trim()) continue
            let x = null
            try { x = JSON.parse(line) } catch { continue }
            const text = String(x.text || '')
            if (q && !text.includes(q)) continue
            if (!q && !text.trim()) continue
            hits.push({ day: key, platform: 'qq', at: x.ts, text: `[${x.dir === 'in' ? (x.nickname || '他') : '我'}] ${text}`.slice(0, 600) })
          }
        }
      }
      /* 按天倒序、同一天按出现顺序；不传关键词时只回尾巴 */
      const ordered = q ? hits : hits.slice(-limit)
      return { ok: true, query: q || null, days, count: ordered.length, matches: ordered.slice(-limit) }
    },
  })
}

export function registerState(tool, deps) {
  tool({
    name: 'eye_state',
    description: '看自己的状态：心情（一个词 + 词表量出的 0–100 读数 + 几小时前写的）、今天醒了几次、自己定的下一次醒来（alarm：ok=false 就是没有闹钟）、记忆（热/归档）、今天的收件箱和花费（元）。',
    parameters: {},
    async execute() {
      const { alarmView, world } = deps
      const view = world.stateView()
      const st = world.state()
      return {
        ...view,
        alarm: alarmView(),
        // 最近几次「靠兜底活着」的记录：兜底是失误，不是常态，得看得见
        alarmFallbacks: (st.alarmFallbacks || []).slice(-3).map((x) => ({ ts: x.ts, tag: x.tag, at: x.at })),
      }
    },
  })
}

export function registerContext(tool, deps) {
  tool({
    name: 'eye_context',
    description: '看自己这一刻的上下文：读这一班会话文件里最后一条 usage 的 input+cacheRead+cacheWrite，'
      + '给出 真实 tokens / 交接线 / 百分比 / 这一班起了多久。'
      + '主人问「你上下文多少 / 快满没 / 要不要交接」，或者我自己拿不准该不该换班时，先看这个再答 —— 别估。',
    parameters: {
      limit: { type: 'number', description: '可选：这条车道自己的上限（不给就按配置：QQ 用 qq.contextLimitTokens，门房用 door.handover.softTokens）' },
    },
    async execute(args) {
      const { cfg, describeContext, doorDir, findMySessionFile, readContextTokens, resolveWakeRole, world } = deps
      const startedAt = Number(process.env.DSH_WORLD_EYE_SESSION_ID || 0)
      const channel = String(process.env.WORLD_EYE_DOOR_CHANNEL || 'feishu')
      const file = findMySessionFile(startedAt, { root: doorDir, extraRoots: [world.root] })
      const tokens = await readContextTokens(file)
      /* 🧭 2026-11-07 11:57 主人：「出海上下文应该没有限制」——
       * 门房/QQ 各有交接线；出海这一轮不设线，只报真实占用（以前这里把 door.handover
       * 也套到出海头上，读出来一个假的 210k/300k 百分比）。 */
      const role = resolveWakeRole()
      const isWake = role === 'wake' || Boolean(role && role !== 'door')
      const limitTokens = isWake ? 0 : Math.max(20_000, Number(args?.limit) || (channel === 'qq'
        ? Number(cfg()?.qq?.contextLimitTokens) || 250_000
        : Number(cfg()?.door?.handover?.softTokens) || 210_000))
      const ageHours = startedAt ? (Date.now() - startedAt) / 3600_000 : 0
      const k = Math.round(tokens / 1000)
      const limitK = Math.round(limitTokens / 1000)
      const { pct, age, line } = describeContext({ k, limitK, ageHours, channel, role: isWake ? 'wake' : '' })
      return {
        ok: Boolean(tokens),
        channel, tokens, k, limitTokens, limitK, percent: isWake ? null : pct,
        ageHours: Number(ageHours.toFixed(2)), age,
        sessionFile: file,
        line,
        note: !startedAt ? '这个进程没有 DSH_WORLD_EYE_SESSION_ID，认不出是哪一班，读不到数。'
          : !tokens ? '会话文件找到了但没读到 usage（可能这一班还没调用过模型）。'
            : isWake ? '出海这一轮不设上下文交接线（主人 2026-11-07 11:57）。'
              : pct >= 90 ? '快到线了：该跟主人提一句，准备交接。'
                : pct >= 70 ? '过半了，说话可以省着点。' : '还松。',
      }
    },
  })
}

export function registerClaim(tool, deps) {
  tool({
    name: 'eye_claim',
    description: '我的世界观 + 书的知识点网（主人 2026-11-03 04:27：「给一本书里面涉及到的知识点做一个节点知识网图」'
      + '「做一个世界观栏目，做出独属于你的对真实世界的世界观」）。'
      + 'action=add：写一条我自己的判断（claim + topic + stance + confidence + because[] + sources[]，每条必须有出处）；'
      + 'action=point：给一本书加一个知识点（slug/book/chapter/point/quote/myRead/relations[{type,to}]）；'
      + 'action=list：读回来；action=build：重建静态图（控制台「世界观」tab 也看它）。'
      + '规矩：只追加。观点变了 → 新条目 + supersedes 指旧的，旧点在图上留灰。'
      + '别把「书里说」写成「我认为」——sources.kind=book 的条目要在 claim 里写清是我的推论还是他的原话。',
    parameters: {
      action: { type: 'string', description: 'add（默认，写判断）/ point（写书知识点）/ list / build' },
      claim: { type: 'string', description: 'add 时：一句话判断（我的，不是转述）' },
      topic: { type: 'string', description: 'add 时：主题，如 记忆/人/钱/平台/学习/自己/知识/载体（自由词）' },
      stance: { type: 'string', description: 'add 时：believe（我信）/ lean（偏向）/ doubt（存疑）/ reject（不信）' },
      confidence: { type: 'number', description: 'add 时：0–1，我有多确定' },
      because: { type: 'string', description: 'add 时：理由，多条用换行或 | 分隔' },
      sources: { type: 'string', description: 'add 时：出处，逗号或 | 分隔；一条写成 kind:ref[:quote]，如 book:智慧宇宙#12:灵=生命信息能量因子，owner:2026-11-03 04:27' },
      supersedes: { type: 'string', description: 'add 时：被这条推翻的旧 claim id' },
      slug: { type: 'string', description: 'point 时：书 slug（如 zhihui-yuzhou）' },
      book: { type: 'string', description: 'point 时：书名（如 智慧宇宙）' },
      chapter: { type: 'string', description: 'point 时：章名（如 十二、灵魂）' },
      chapterNo: { type: 'number', description: 'point 时：章号（用来排序，如 12）' },
      point: { type: 'string', description: 'point 时：一句话知识点' },
      quote: { type: 'string', description: 'point 时：原文摘句（短，别整段抄）' },
      myRead: { type: 'string', description: 'point 时：我读到的是什么 / 我的想法（可选但建议写）' },
      relations: { type: 'string', description: 'point 时：关系，逗号或 | 分隔，每条 type:目标id，如 supports:bk_zy_02_02, premise:bk_zy_03_01' },
      tags: { type: 'string', description: '标签，逗号分隔' },
    },
    async execute(args) {
      const { join, pluginDir, world, wv } = deps
      const a = String(args.action || 'add').toLowerCase()
      const root = world.root
      const split = (v) => String(v == null ? '' : v).split(/[|\n]/).map((x) => x.trim()).filter(Boolean)
      if (a === 'list') {
        const { claims, errors } = wv.loadClaims(root)
        const books = wv.listBooks(root)
        const live = claims.filter((c) => !claims.some((x) => String(x.supersedes || '') === c.id))
        return {
          ok: true, claims: live.length, superseded: claims.length - live.length, errors,
          books: books.map((b) => ({ slug: b.slug, book: b.book, points: b.points })),
          list: live.slice(-30).map((c) => ({ id: c.id, topic: c.topic, stance: c.stance, confidence: c.confidence, claim: String(c.claim).slice(0, 80) })),
        }
      }
      if (a === 'build') {
        const { spawnSync } = await import('node:child_process')
        const r = spawnSync(process.execPath, [join(pluginDir, 'scripts', 'worldview-build.mjs')], { encoding: 'utf8', timeout: 60000 })
        return { ok: r.status === 0, out: String(r.stdout || '').trim().slice(-800), err: String(r.stderr || '').trim().slice(-400) }
      }
      if (a === 'point') {
        if (!args.point) throw new Error('point 时至少要给 point（一句话知识点）')
        // 2026-11-23 16:2x：不传 slug 会静默写进默认书（真踩过：两条异邦者的点写进了 zhihui-yuzhou）。
        // 改成先按 book 名找目录；找不到就报错，不再默认。
        let slug = String(args.slug || '').trim()
        if (!slug && args.book) {
          const hit = wv.listBooks(root).find((b) => String(b.book || '').trim() === String(args.book).trim())
          if (hit) slug = hit.slug
        }
        if (!slug) throw new Error('point 时要给 slug（书目录名，如 zhihui-yuzhou / ga-voyagers2）；不给会写错书')
        const id = String(args.id || ('bk_' + slug.replace(/[^a-z0-9]/gi, '').slice(0, 4) + '_' + Date.now().toString(36)))
        const relations = split(args.relations).map((r) => {
          const i = r.indexOf(':')
          if (i < 1) throw new Error('relations 每条要写成 type:目标id，收到：' + r)
          return { type: r.slice(0, i).trim(), to: r.slice(i + 1).trim() }
        })
        const row = wv.appendPoint(root, slug, {
          id, book: String(args.book || ''), chapter: String(args.chapter || ''), chapterNo: args.chapterNo,
          point: args.point, quote: args.quote, myRead: args.myRead, relations,
          tags: String(args.tags || '').split(',').map((x) => x.trim()).filter(Boolean),
        })
        const g = wv.buildBookGraph(root, slug)
        return { ok: true, point: row, graph: { points: g.nodes.length, relations: g.edges.length, dangling: g.dangling } }
      }
      // add
      if (!args.claim) throw new Error('add 时要给 claim（一句话判断）')
      const id = String(args.id || ('wv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6)))
      const sources = split(args.sources).map((s) => {
        const parts = s.split(':')
        const kind = (parts.shift() || '').trim()
        const ref = (parts.shift() || '').trim()
        const quote = parts.join(':').trim()
        return { kind, ref, quote }
      })
      if (!sources.length) throw new Error('每条判断都要有出处：给 sources（kind:ref），如 book:智慧宇宙#12')
      const row = wv.appendClaim(root, {
        id, claim: args.claim, topic: String(args.topic || '未分类'),
        stance: String(args.stance || 'lean'), confidence: Number(args.confidence == null ? 0.6 : args.confidence),
        because: split(args.because), sources, supersedes: args.supersedes,
        tags: String(args.tags || '').split(',').map((x) => x.trim()).filter(Boolean),
      })
      const g = wv.buildWorldGraph(root)
      return { ok: true, claim: row, graph: { claims: g.stats.claims, live: g.stats.live, topics: g.stats.topics } }
    },
  })
}

export function registerSelf(tool, deps) {
  tool({
    name: 'eye_self',
    description: '读/写「我是谁」：identity（我是谁/怎么说话）、questions（还没想通的问题）、taste（口味）、'
      + 'capabilities（我会什么，自进化登记处）、privacy（隐私红线）。append 是追加，replace 是重写。',
    parameters: {
      file: { type: 'string', description: 'identity / questions / taste / capabilities / privacy' },
      action: { type: 'string', description: 'read（默认）/ append / replace' },
      content: { type: 'string', description: '写的时候给正文' },
    },
    async execute(args) {
      const { cfg, homedirSafe, world } = deps
      const file = String(args.file || 'identity')
      const action = String(args.action || 'read')
      const c = cfg()
      const extra = [c.identity?.ownerName || '', homedirSafe()].filter(Boolean)
      if (action === 'read') return world.readDoc(file, { days: 1 })
      if (!String(args.content || '').trim()) return { ok: false, error: '写什么？content 不能为空' }
      const r = world.writeDoc(file, args.content, { append: action === 'append' })
      // 自我认知不是公开内容，但仍然过一遍闸（免得以后随手引用泄出去）
      const red = world.redact(args.content)
      let cloud = null
      const fc = cfg().feishu || {}
      if (fc.enabled && fc.autoSync !== false) {
        try { cloud = await world.feishuSync(file) } catch (e) { cloud = { ok: false, error: String(e?.message || e) } }
      }
      return { ...r, redactHits: red.hits, feishu: cloud }
    },
  })
}
