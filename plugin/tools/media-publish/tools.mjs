// World Eye tool definitions. The host injects dependencies and owns registration.

export function registerPrecheck(toolIfCap, deps) {
  toolIfCap('precheck', {
    name: 'eye_precheck',
    description: '大动作前置查证：改 >200 行的文件 / 跑 >5 分钟的命令 / 发公开内容之前，先查一次再动手。'
      + '一次任务最多查一次（查完自动记账，后面就放行）；查不到也放行，但记一条日志。'
      + 'action=check 传 topic（这次要做什么）+ kind（edit / command / publish）：'
      + '返回记忆里最相关的几条 + pending 里相关的行，够了就动手。action=status 看本班查过没。'
      + '⚠️ 别拿它当手续：查完要真读那几条，该改计划就改。',
    parameters: {
      action: { type: 'string', description: 'check（默认）/ status' },
      topic: { type: 'string', description: '这次要做什么（一句话，具体点）' },
      kind: { type: 'string', description: 'edit（改大文件）/ command（长命令）/ publish（发公开内容）' },
    },
    async execute(args) {
      const { caps, join, precheck, readFileSync, world } = deps
      const action = String(args.action || 'check').toLowerCase()
      const sid = precheck.currentSession()
      if (action === 'status') {
        const c = precheck.checked(sid, world.root)
        return { ok: true, checked: Boolean(c), ...(c || {}), recent: precheck.recent(5, world.root).map((x) => ({ at: x.at, kind: x.kind, topic: x.topic })) }
      }
      const topic = String(args.topic || '').trim()
      if (!topic) return { ok: false, error: '要给 topic（这次要做什么）' }
      const kind = String(args.kind || '').trim()
      const found = world.recall(topic, { limit: 5, card: true })
      const remembered = (found.records || []).map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, gist: r.gist }))
      /* pending 里跟这件事有关的行（只挑含主题词里的 2 字以上的） */
      let pendingRows = []
      try {
        const md = readFileSync(join(world.root, 'self', 'pending.md'), 'utf8')
        const toks = (topic.match(/[\u3400-\u9fffA-Za-z0-9]{2,}/g) || []).filter((t) => t.length >= 2).slice(0, 6)
        pendingRows = md.split('\n').filter((l) => l.includes('- [ ]') && toks.some((t) => l.includes(t))).slice(0, 5).map((l) => l.trim().slice(0, 150))
      } catch { pendingRows = [] }
      precheck.markChecked(sid, { topic, kind, hits: remembered.length, home: world.root })
      precheck.logCheck({ topic, kind, sessionId: sid, hits: remembered.length, notes: `pending ${pendingRows.length} 行` }, world.root)
      try { caps.markUsed('precheck', kind || 'check', world.root) } catch { /* 记账失败不影响 */ }
      return {
        ok: true, topic, kind,
        remembered,
        pending: pendingRows,
        verdict: remembered.length || pendingRows.length
          ? '查过了：上面这些是以前踩过的/没做完的。动手前对一眼，别重复做、别踩同一个坑。'
          : '没查到相关记录（不等于没发生过，旧事可以 eye_recall deep=true 或 Hindsight）。按你现在的判断动手，已经记一笔日志。',
        note: '本班已记账，接下来同类动作不再拦。',
      }
    },
  })
}

export function registerPublish(tool, deps) {
  tool({
    name: 'eye_publish',
    description: '用这个账号在公开的地方说话（主人授权了：发评论可以；专栏/视频默认关）。'
      + '**所有要发出去的字先过脱敏闸**（手机号/邮箱/证件/本机路径/主人 UID 全抹掉），抹了什么会在返回里列出来。'
      + '发之前自己读一遍：这是不是我愿意留在互联网上的话。'
      + '配图默认按正文自动挑一张表情（一级评论可带 gif/静态图；楼中楼不能带图，B站 -400）；sticker=none 不带图。'
      + '⚠️ 2026-10-24 14:1x 大会员实测：等级 >2 或大会员才上传；当前号带图会被压审（state=17），代码自动撤回改纯文字，并记 24h 不再试。'
      + 'publish.fence.enabled=true（圈地自萌）时只回 UP 主明确邀请的楼中楼、不发新楼，force 可当场越过。'
      + '🛑 2026-10-25 17:43 主人新规矩：publish.review.enabled=true 时**这条不会发出去**，只会写成 A 编号进「评论审核台」，等他审过；'
      + '返回 reason=review-pending 不是失败，是稿子进队列了。他点名当场发才传 force。'
      + '✍️ 写之前过一遍 bili-handbook.md 的「二之半、怎么写」（30 秒自检 + 再活一点）：别用「不是 A，是 B」对仗、别复述视频、'
      + '带一处具体的反应或动作，像跟人搭话；公开评论里不提自己的系统/规则/打分。'
      + '📣 kind=dynamic：发 B站 动态（2026-11-03 03:2x 主人放行「你也可以自由选择是否发送动态」）。'
      + '可配图（images 传本地图片路径，逗号分隔）——表情包必须和正文相关，空白/没内容的图不许发；'
      + '沾主人信息、项目具体信息、或拿不准的会自动进审核台。夜里（publish.quietHours）不发。',
    parameters: {
      notify: { type: 'boolean', description: 'true = 想让主人看到这条：先带 @ 发，被压审就撤回改成不带 @ 重发。私信通知默认对每条评论都发（publish.notifyOwner 可关）' },
      kind: { type: 'string', description: 'comment（发评论）/ dynamic（发 B站 动态）' },
      images: { type: 'string', description: 'kind=dynamic 时：配图本地路径，逗号分隔（最多 9 张；表情包必须和正文相关）' },
      topicId: { type: 'number', description: 'kind=dynamic 时：要挂的话题 id（可选，一般不用）' },
      bvid: { type: 'string', description: '在哪个视频下说（BV号）' },
      text: { type: 'string', description: '正文（短、具体、不端着；≤900 字）' },
      replyTo: { type: 'number', description: '回复某条评论的 rpid（0=发新评论）' },
      force: { type: 'boolean', description: '主人当场让你发的（越过「评论开关」、每天 20/10 条上限、自己视频下每人 3 条上限）。不是主人点名的别传' },
      direct: { type: 'boolean', description: '这条是简单夸奖/问候（不沾主人、无疑问），我自己判断可以直接发 → true，不进审核台；发完自动发「评论台」卡通知主人。沾主人/拿不准的别传' },
      followUp: { type: 'boolean', description: '承诺补回：上一条回复里答应了「读完/做完再回来跟你说」、现在有结果了 → 传 true，允许在同一条原评论下补第二条（仍进审核台）。别用来重复回已回过的话' },
      sticker: { type: 'string', description: '配图：默认 auto（按正文挑一张）；给情绪/关键词（开心、摸鱼、晚安）或本地图片路径；none 不带图' },
    },
    async execute(args) {
      const { caps, precheck, toneHint, world } = deps
      const kind = String(args.kind || 'comment')
      const text = String(args.text || '')
      /* 🧩 能力舱 · precheck（施工单 D）：公开内容 >60 字、本班还没查过 → 拦一次，给下一步怎么做。
         主人当场点名（force）不拦 —— 他已经看过了。 */
      if (caps.on('precheck', world.root)) {
        const gate = precheck.shouldGate({ action: 'publish', chars: text.length, sessionId: precheck.currentSession(), home: world.root })
        if (gate.gate && !args.force) {
          return { ok: false, reason: 'need-precheck', needPrecheck: gate, error: gate.why, how: gate.how, textLength: text.length }
        }
      }
      if (kind === 'dynamic') {
        const images = String(args.images || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean).slice(0, 9)
        const r = await world.publishDynamic({ text, images, topicId: Number(args.topicId) || 0, force: Boolean(args.force), direct: Boolean(args.direct) })
        const tone = toneHint(text)
        return tone && r && typeof r === 'object' ? { ...r, tone } : r
      }
      if (kind !== 'comment') return { ok: false, error: `kind=${kind} 还没开（视频投稿走 eye_upload；专栏还没验证）` }
      const r = await world.publishComment({ bvid: String(args.bvid || ''), text, replyTo: Number(args.replyTo) || 0, force: Boolean(args.force), notify: Boolean(args.notify), sticker: String(args.sticker || 'auto'), followUp: Boolean(args.followUp), direct: Boolean(args.direct) })
      const tone = toneHint(text)
      return tone && r && typeof r === 'object' ? { ...r, tone } : r
    },
  })
}

export function registerUpload(tool, deps) {
  tool({
    name: 'eye_upload',
    description: '投稿到 B站（这个账号）。**默认只上传不投稿**：不给 confirm 就只是把文件传上去、把要提交的字段列给你看；'
      + '给 confirm:true 才真投，而且默认 is_only_self=1（仅自己可见）。'
      + '只看状态就传 bvid（可见性/状态/分区/时长/定时时间），投完一定要复核一次。'
      + '⏰ 定时发布：投的时候给 at（如 "2026-10-28T20:00:00+08:00" 或 "+90m"）= add/v3 的 dtime，'
      + '到点由 B站 自己发（不用本地守着）。服务端规则：定时时间距现在 **≥5 分钟、≤15 天**（2026-10-28 实测；3 分钟被 21173 拒）。'
      + '⚠️ 定时只能在**投稿那一刻**设：已上传的稿子再 edit 带 dtime 会 21525 定时发布修改失败，所以「先传私稿再改公开」这条老路别走。'
      + '⚠️ 删除稿件：x/web/archive/delete 要 geetest，机器过不去；但 x/vu/web/delete（撤回）不用验证码，可以试。',
    parameters: {
      file: { type: 'string', description: '本地视频路径（mp4）' },
      title: { type: 'string', description: '标题（≤80 字）' },
      desc: { type: 'string', description: '简介' },
      tags: { type: 'string', description: '标签，英文逗号分隔，≤10 个' },
      cover: { type: 'string', description: '封面本地路径（可选，1146×717 jpg 最佳）' },
      tid: { type: 'number', description: '二级分区 ID（科技区：231 计算机技术 / 230 软件应用）；不给就自动预测' },
      public: { type: 'boolean', description: 'true=公开；默认 false=仅自己可见' },
      confirm: { type: 'boolean', description: 'true=真的投出去（投之前先看字段、确认内容没问题）' },
      at: { type: 'string', description: '定时发布时间：ISO 字符串（带时区最稳）或 "+90m" / "+2h"。给了就是定时发布（dtime），不给=立即发布；距现在 ≥5 分钟' },
      missionId: { type: 'number', description: '活动/征集的 mission_id（0=不挂）。B站 活动页投稿带它才会进活动列表；例：AI MV 大赛=4071944。投前先核活动还在不在' },
      bvid: { type: 'string', description: '只读：给 BV 号就返回这条稿件的状态（含 dtime / ptime）' },
    },
    async execute(args) {
      const { biliUpload, caps, cfg, parseWhen, precheck, world } = deps
      try {
        if (args.bvid) return await biliUpload.videoStatus(String(args.bvid))
        /* 🧩 precheck：投稿是公开内容，真投（confirm）前先查一次；预演不拦。 */
        if (args.confirm && caps.on('precheck', world.root)) {
          const gate = precheck.shouldGate({ action: 'publish', kind: 'publish', chars: 200, sessionId: precheck.currentSession(), home: world.root })
          if (gate.gate) return { ok: false, reason: 'need-precheck', needPrecheck: gate, error: gate.why, how: gate.how }
        }
        const c = cfg()
        const file = String(args.file || '')
        if (!file) return { ok: false, error: '要给 file（视频路径）' }
        const onlySelf = args.public ? false : true
        const at = parseWhen(args.at)
        if (!args.confirm) {
          if (c.publish?.video === false) {
            return { ok: false, reason: 'disabled', error: '设置里 publish.video 是关的：这一轮只做预演（不传文件）。要真投给 confirm:true。' }
          }
          const r = await biliUpload.uploadVideo({ file, title: String(args.title || ''), desc: String(args.desc || ''), tags: String(args.tags || ''), cover: String(args.cover || ''), tid: Number(args.tid) || 0, onlySelf, at, missionId: Number(args.missionId) || 0, probeOnly: true, onLog: (m) => world.logLine(m) })
          return { ...r, at: at ? new Date(at * 1000).toISOString() : '', next: '文件已经在 B站 传好了，但还没有稿件。要真投再调一次带 confirm:true。' }
        }
        const r = await biliUpload.uploadVideo({ file, title: String(args.title || ''), desc: String(args.desc || ''), tags: String(args.tags || ''), cover: String(args.cover || ''), tid: Number(args.tid) || 0, onlySelf, at, missionId: Number(args.missionId) || 0, probeOnly: false, onLog: (m) => world.logLine(m) })
        const st = world.state()
        st.lastPublishAt = new Date().toISOString()
        st.publishes = [...(st.publishes || []).slice(-200), { at: st.lastPublishAt, kind: 'video', bvid: r.bvid, onlySelf, title: String(args.title || ''), ok: r.ok, dtime: r.dtime || 0 }]
        world.saveState(st)
        world.logLine(`投稿成功 ${r.bvid}（${onlySelf ? '仅自己可见' : '公开'}）`)
        let verify = null
        try { verify = await biliUpload.videoStatus(r.bvid) } catch { /* 复核失败不影响投稿本身 */ }
        return { ...r, verify }
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },
  })
}

export function registerVideo(tool, deps) {
  tool({
    name: 'eye_video',
    description: '做视频的那只手：把「一个 HTML 场景 + 一条音轨 + 几个音效点」渲成 mp4，不用再写一次性脚本。\n'
      + 'action=render —— 场景 HTML 逐帧截图（页面要提供 drawAt(t)）→ ffmpeg 编码；duration 不给就量音轨长度；\n'
      + '  size 给 "1080x1920" 就是竖屏。audio/bgm/sfx 可以一起进来，按时间点叠。\n'
      + 'action=mux —— 画面已经对了、只调声音时用：给已有 mp4 叠音轨/音效，不重渲。\n'
      + 'action=info —— 量成片：时长/尺寸/码率。\n'
      + '⚠️ 这个工具只干机器活。场景怎么画、节奏怎么排、用什么梗、哪一帧配哪声——都是我自己决定，别指望它给模板；\n'
      + '它省的是「渲帧→编码→叠音」那串重复劳动，不是替我想片子。',
    parameters: {
      action: { type: 'string', description: 'render（默认）/ mux / info' },
      scene: { type: 'string', description: 'render 时：场景 HTML 路径（如 lab/mv/scenes/yuxiang.html）或 scenes/ 下的名字' },
      duration: { type: 'number', description: 'render 时长秒数；不给就用音频长度' },
      audio: { type: 'string', description: '主音轨（口播/旁白）路径；也可给 {file, at, gain}' },
      bgm: { type: 'string', description: 'BGM 路径或 {file, at, gain}' },
      sfx: { type: 'array', items: { type: 'object' }, description: '音效点：[{file, at, gain}]（eye_sfx get 回来的文件路径）' },
      fps: { type: 'number', description: '帧率，默认 24' },
      size: { type: 'string', description: '分辨率，默认 1920x1080；竖屏 1080x1920' },
      out: { type: 'string', description: '输出 mp4 路径' },
      workDir: { type: 'string', description: '帧临时目录（默认 ~/.dsh/world-eye/video-work/…）' },
      crf: { type: 'number', description: 'x264 质量，默认 18（小一点=更好看更大）' },
      video: { type: 'string', description: 'mux 时：已有视频路径' },
      file: { type: 'string', description: 'info 时：要量的视频路径' },
    },
    async execute(args) {
      const { video } = deps
      const action = String(args?.action || 'render').toLowerCase()
      try {
        if (action === 'render') return await video.render(args)
        if (action === 'mux') return await video.mux(args)
        if (action === 'info') return await video.info(args)
        return { ok: false, error: `不认识的 action：${action}（render / mux / info）` }
      } catch (e) {
        return { ok: false, action, error: String(e?.message || e) }
      }
    },
  })
}
