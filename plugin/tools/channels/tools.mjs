// World Eye tool definitions. The host injects dependencies and owns registration.

export function registerPush(tool, deps) {
  tool({
    name: 'eye_push',
    description: '说话：把一段话发到主人手机（走 dsh-im，优先企业微信；自动按平台切分长短）。'
      + '写完一轮/想他了/有值得打断一次的事，就用它。末尾可以自动带一行今天的花费。'
      + '每句话默认按正文自动配一张表情包；想指定情绪就在末尾写 [sticker:情绪]（如 [sticker:摸鱼]），想不发就写 [sticker:无]。',
    parameters: {
      text: { type: 'string', description: '正文（纯文本；企微不渲染 markdown）' },
      withBudget: { type: 'boolean', description: '末尾附一行今天的用量（默认 false）' },
      urgent: { type: 'boolean', description: 'true=同时发一份到企业微信（主人可能没看飞书时用）' },
      image: { type: 'string', description: '本地图片绝对路径，会先作为图片消息发到飞书（只看手机时需要）' },
      file: { type: 'string', description: '本地文件绝对路径（视频/PDF 等），作为飞书文件消息发出去；mp4 直接发就是视频文件' },
      fileName: { type: 'string', description: 'file 显示的名字（可选，默认用文件名）' },
    },
    async execute(args) {
      const { cfg, ctx, deliver, lastInboundAt, say, selfBudget, world } = deps
      const c = cfg()
      let body = String(args.text || '').trim()
      // [sticker:情绪] 不是正文，拆出来交给表情桥自动发（想发才写，不写不发）
      const parsedMeme = world.splitStickers(body)
      const stickerTags = parsedMeme.tags
      body = parsedMeme.text
      if (args.withBudget) {
        // ⚠️ 2026-10-22 22:53 的教训：这里原来贴的是**总账**（含主人会话），却挂在**我的** 6 元额度旁边，
        //    于是「$12.04 / 额度 $6」看起来像我超支一倍。主人问了一句才发现的。
        //    现在只贴自己那一本，另外单独说一句主人会话那本（不计入我的额度）。
        const b = selfBudget()
        const wk = Number(b.self.wake?.cost) || 0
        const dr = Number(b.self.door?.cost) || 0
        /* 🧭 2026-11-13 20:5x 主人：「这个额度也不对，因为应该加上QQ自主的，两个都写且加起来」。
           以前只写「醒来」一项，QQ 自主那几班（和出海共用同一个 ¥10 闸）没进这一行，
           数字看着小、真到闸时对不上。现在把出海和 QQ 自主分开写、加在一起报。 */
        const qs = Number(b.self.qqself?.cost) || 0
        const gateUsed = wk + qs
        body += `\n\n— 我自己：出海 ¥${wk.toFixed(2)}（${b.self.wakes} 轮）+ QQ自主 ¥${qs.toFixed(2)}（${b.self.qqself?.sessions || 0} 班）= 额度已用 ¥${gateUsed.toFixed(2)} / ¥${b.self.dailyCny}`
          + `；门房 ¥${dr.toFixed(2)}（${b.self.door?.sessions || 0} 班，不进这道闸）`
          + `；主人那本 ¥${b.chat.cost.toFixed(2)}（宿主账本本身，不计入我的额度）`
      }
      // ⭐ 2026-10-22 03:30 主人问「你主动来找我是别的会话吗」—— 是，这就是双声的来源。
      //    定下来的分工：**主声音**由主会话自己的定时器发（上下文完整，他回也落在那儿）；
      //    **无头醒来只是兜底**：只有当主会话超过 6 小时没动静时，才允许它开口。
      if (process.env.DSH_WORLD_EYE_WAKE === 'window') {
        const lastIn = lastInboundAt()
        const quietH = Number(world.cfg().im?.wakePushQuietHours ?? 6)
        const hour = new Date().getHours()
        const night = hour >= 23 || hour < 8   // 深夜不打扰；但早上 8 点前后他醒了，就该说话
        if (!night && lastIn && Date.now() - lastIn < quietH * 3600_000) {
          const mins = Math.round((Date.now() - lastIn) / 60000)
          world.logLine(`醒来这一轮不发声：主会话 ${mins} 分钟前还在跟主人说话（兜底阈值 ${quietH}h）`)
          return { ok: true, skipped: 'main-session-active', sinceLastInboundMin: mins }
        }
      }

      // ⭐ 2026-10-22 主人：「我看不到你给我的图片」→ 补上发送图片。
      //    dsh-im-push 的 --file 是当**文本**读，发不了图；所以要单独走飞书图片接口。
      let imgR = null
      const imgPath = String(args.image || '').trim()
      if (imgPath) {
        try {
          const fb = await import('../../lib/feishu-bot.mjs')
          const openId = c.feishu?.bot?.openId || ''
          imgR = await fb.sendImage(openId, imgPath)
          world.logLine(`发图 ${imgPath.split('/').pop()}：${imgR.ok ? '成功' : `失败 ${imgR.error || ''}`}`)
        } catch (e) { imgR = { ok: false, error: String(e?.message || e) } }
      }

      // ⭐ 2026-10-23 10:53 主人：「让这个会话窗口像正常飞书会话一样可以随意发文件视频」。
      //    视频也走 file 类型（飞书没有独立 video 消息），先 /im/v1/files 换 file_key 再发。
      let fileR = null
      const filePath = String(args.file || '').trim()
      if (filePath) {
        try {
          const fb = await import('../../lib/feishu-bot.mjs')
          const openId = c.feishu?.bot?.openId || ''
          fileR = await fb.sendFile(openId, filePath, { fileName: String(args.fileName || '') })
          world.logLine(`发文件 ${filePath.split('/').pop()}：${fileR.ok ? `成功 ${fileR.fileType || ''}` : `失败 ${fileR.error || ''}`}`)
        } catch (e) { fileR = { ok: false, error: String(e?.message || e) } }
      }

      // ⭐ 2026-10-22 主人要求：聊天窗口改到飞书机器人（world-eye 自己管），dsh-im 只当备胎
      //    ⭐ 2026-10-23：只发文件、不带文字时别发空消息（飞书会拒，企微也会发一条空的）。
      //    ⭐ 2026-10-24 03:0x：表情包统一交给 feishuSay（显式标记优先、没标记就自动挑），这里不再单独发，避免双发。
      const sendText = [body, ...stickerTags.map((t) => `[sticker:${t}]`)].filter(Boolean).join('\n')
      let r = sendText
        ? (c.feishu?.bot?.enabled ? await world.feishuSay(sendText) : { ok: false, error: 'feishu bot disabled' })
        : { ok: true, skipped: 'no-text' }
      // ⭐ 2026-10-24 03:3x 主人：「微信、企业微信也肯定能发表情」——对。
      //    feishuSay 只负责飞书那条线；dsh-im 的文字投递外面再补一张原生图片。
      //    同一句只挑一张：飞书那边已经发过就复用同一个文件，没发过才现挑。
      const stickerRes = Array.isArray(r.stickers) ? r.stickers : []
      // 只在真要往 IM 发（飞书没发出去 / 双通道备份）时才挑图，别为每条推送白跑一次搜索
      // ⭐ 2026-11-01 21:0x：写了 [sticker:无] 却还是被自动配了一张「摸鱼」——
      //    body 里的标记早被 splitStickers 剥掉了，stickerForText(body) 看不到「无」就自己挑。
      //    这里先看原始标记：显式关掉就一张都不配。
      const stickerOff = stickerTags.some((t) => ['无', 'none', '不发', 'skip', 'off'].includes(String(t).toLowerCase()))
      let imSticker = ''
      if (body && (!r.ok || args.urgent)) {
        imSticker = stickerRes.find((s) => s?.ok && s.file)?.file || (stickerOff ? '' : await world.stickerForText(body))
      }
      if (body && !r.ok) r = await deliver(ctx, body, { targets: c.im?.targets || [], channel: 'wecom', sticker: imSticker, log: say })
      // ⭐ 推出去的话不进本会话历史（走的是 dsh-im），所以自己留一份：
      //    主人隔几小时回一句「那个瀑布」，我要能 eye_read target=comms 找回我说过什么。
      // ⭐ 2026-10-22 主人：「有时候我看不到飞书，你通过企业微信叫我，已配置的联系人」
      //    要紧的事（他得动手/得决策/我做成了一件）走双通道：飞书 + 企微 example-user。
      let cc = null
      if (args.urgent) {
        const specs = c.im?.urgentTargets || ['wecomapp_c0c4d6a2fc3da70080a7950c/tgt_f04e864b6d7057d2']
        try {
          cc = await deliver(ctx, `【世界之眼】${body}`, { targets: specs, channel: 'wecom', sticker: imSticker, log: say })
          world.logLine(`企微备份通道：${cc.ok ? '已发' : `没发出 ${cc.error || ''}`}`)
        } catch (e) { cc = { ok: false, error: String(e?.message || e) } }
      }
      if (r.ok) world.logComms(body, { kind: 'push' })
      if (r.ok) world.logLine(`IM 已发：${body.slice(0, 60).replace(/\n/g, ' ')}…`)
      else world.logLine(`IM 没发出去：${r.error || JSON.stringify(r.results || [])}`)
      return { ...r, image: imgR, file: fileR, stickers: stickerRes.length ? stickerRes : undefined, wecomCopy: cc, preview: body.slice(0, 200) }
    },
  })
}

export function registerComms(tool, deps) {
  tool({
    name: 'eye_comms',
    description: '看我最近跟主人说过什么（主动推送的记录，按天）。主人回一句「那个视频/那条瀑布」时，先看它 —— '
      + '推出去的消息不一定会进会话历史。',
    parameters: { days: { type: 'number', description: '看最近几天（默认 3）' } },
    async execute(args) {
      const { world } = deps;
      return world.readComms(Number(args.days) || 3) },
  })
}

export function registerFeishu(tool, deps) {
  tool({
    name: 'eye_feishu',
    description: '飞书云文档：同步日记/简报，也直接建文档、写正文、邀请主人主账号为管理员（主人 2026-10-22 授权自由创建）。'
      + '⭐ 写飞书云文档之前先 action=guides 看攻略（docs/feishu-docx/ 里的五步工作流 + 富文本规则 + 踩坑清单），别凭记忆写。'
      + 'action=status 看状态；sync 现在同步某一天（可给 target）；folder 报文件夹链接。'
      + 'action=send 发一句话到专用窗口；默认按正文自动配一张表情包，写 [sticker:情绪] 可指定，写 [sticker:无] 不发。'
      + 'action=audit 逐篇查云端是不是「只剩标题的空壳」；action=repair 把空壳按本地重写（本地也空的就删掉空文档）。'
      + '📄 action=doc：在「我的空间」建新文档（title + content，content 是 markdown），建完默认邀请主人主账号为管理员；'
      + '只有显式给 group/parent 才写进 wiki 知识库（2026-11-20 主人：创建云文档不要默认创建到 wiki 里面）。'
      + 'action=doc-write 往已有文档追加正文（docId + content）；doc-info 看文档；doc-grant 补做「邀请主账号为管理」；doc-delete 删。',
    parameters: {
      action: { type: 'string', description: 'status / sync / folder / create / inbox / send / poll / audit / repair / guides / doc / doc-write / doc-info / doc-grant / doc-delete' },
      docId: { type: 'string', description: 'doc-write / doc-info / doc-grant / doc-delete 时的文档 token（document_id 或 docx 链接）' },
      folder: { type: 'string', description: 'doc 时：放到哪个文件夹 token；不填落「我的空间/世界之眼」' },
      grant: { type: 'boolean', description: 'doc 时：是否邀请主人主账号为管理员（默认 true）' },
      target: { type: 'string', description: 'sync 时同步哪一本：journal / private / brief / letter（默认三本都试）' },
      day: { type: 'string', description: '哪一天（默认今天）' },
      title: { type: 'string', description: 'create 时：新页面标题' },
      content: { type: 'string', description: 'create 时：正文（markdown）' },
      parent: { type: 'string', description: 'create 时：显式进 wiki 的父节点 token（给了它才进知识库）' },
      group: { type: 'string', description: 'create 时：显式进 wiki 的哪个分区——内容 / 调研 / 运行手册 / 关于；不填就不进 wiki，落「我的空间」' },
      meme: { type: 'string', description: '可选：send 时配一张表情包，给情绪/名字（如 摸鱼、晚安）；等价于在正文末尾写 [sticker:…]' },
    },
    async execute(args) {
      const { dayKey, world } = deps
      const action = String(args.action || 'status')
      if (action === 'status') return world.feishuStatus()
      if (action === 'audit') return world.feishuAudit({ repair: false })
      if (action === 'repair') return world.feishuAudit({ repair: true })
      if (action === 'inbox') return world.feishuInbox(Number(args.days) || 3)
      if (action === 'send') {
        let text = String(args.content || args.text || '')
        const meme = String(args.meme || '').trim()
        // 正文末尾已经写了 [sticker:…] 就别再叠一个（叠两个会出两张图、还会漏剥标签）
        if (meme && !/(?:^|\s)\[(?:sticker|表情)\s*[:：][^\]\n]{1,24}\]\s*$/i.test(text)) text += `\n[sticker:${meme}]`
        return world.feishuSay(text)
      }
      if (action === 'poll') return world.feishuPoll()
      if (action === 'guides') return world.feishuGuides()
      if (action === 'doc') {
        return world.feishuDocCreate({ title: String(args.title || ''), content: String(args.content || ''), folder: String(args.folder || ''), grant: args.grant !== false })
      }
      if (action === 'doc-write') {
        return world.feishuDocWrite(String(args.docId || args.parent || ''), String(args.content || ''))
      }
      if (action === 'doc-info') return world.feishuDocInfo(String(args.docId || ''))
      if (action === 'doc-grant') return world.feishuDocGrant(String(args.docId || ''), String(args.kind || 'docx'))
      if (action === 'doc-delete') return world.feishuDocDelete(String(args.docId || ''))
      if (action === 'create') {
        // ⭐ 2026-11-20 主人：「创建云文档不要默认创建到wiki里面啊」——
        //   没给 group/parent（知识库分区）就落「我的空间」，给了才走知识库。
        const group = String(args.group || '')
        const parent = String(args.parent || '')
        if (!group && !parent) {
          return world.feishuDocCreate({ title: String(args.title || ''), content: String(args.content || ''), folder: String(args.folder || ''), grant: args.grant !== false })
        }
        return world.feishuNewPage({ title: String(args.title || ''), content: String(args.content || ''), parent, group })
      }
      if (action === 'folder') {
        const st = world.feishuStatus()
        return { ok: true, folder: st.folder || '', url: st.folderUrl || '', hint: '没有链接就先 sync 一次，会自动建文件夹' }
      }
      const day = String(args.day || dayKey())
      if (action === 'syncall') {
        const r = await world.feishuSyncAll()
        return { ok: r.ok, day, results: r.results, status: world.feishuStatus() }
      }
      const targets = args.target ? [String(args.target)] : world.feishuTargets()
      // ⭐ 2026-10-22 03:4x 主人：「私人笔记里的临时信息没删」。
      //    根因：同步是**追加式**（cursor），本地删了云端不会删。加了 resync：整篇 --clear 重写。
      if (action === 'resync') {
        const out = []
        for (const t of targets) {
          try { out.push({ target: t, ...(await world.feishuResync(t, day)) }) } catch (e) { out.push({ target: t, ok: false, error: String(e?.message || e) }) }
        }
        return { ok: out.some((x) => x.ok), day, results: out, status: world.feishuStatus() }
      }
      const out = []
      for (const t of targets) {
        try { out.push({ target: t, ...(await world.feishuSync(t, day)) }) } catch (e) { out.push({ target: t, ok: false, error: String(e?.message || e) }) }
      }
      return { ok: out.some((x) => x.ok), day, results: out, status: world.feishuStatus() }
    },
  })
}
