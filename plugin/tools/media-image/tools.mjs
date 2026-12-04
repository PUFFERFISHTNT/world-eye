// World Eye tool definitions. The host injects dependencies and owns registration.

export function registerPose(tool, deps) {
  tool({
    name: 'eye_pose',
    description: '姿势/衣装/脸部参考库（内化了社区项目澜姿 Lanpose 的索引，不装它的插件）。'
      + 'action=status 看三份索引在不在；action=search 按词搜（kind=pose|costume|face）；action=ref 把某一张图落到本地，返回绝对路径。'
      + '成人向默认不返回，要就给 includeAdult=true。'
      + '⚠️ 版权：姿势线稿与衣装图著作权归 ギア，上游明确不得用于商业用途——二创可以借，接广告/带货的片子别用。',
    parameters: {
      action: { type: 'string', description: 'status / search / ref（默认 search）' },
      kind: { type: 'string', description: 'pose（姿势线稿）/ costume（衣装）/ face（脸部参考），默认 pose' },
      query: { type: 'string', description: 'search 时：关键词，中文或英文都行（如「坐姿」「春装 帽」「back」）' },
      id: { type: 'string', description: 'ref 时：条目 id（姿势如 full_single_P001_front，衣装如 SPR-0001，脸如 f71f980dde3）' },
      size: { type: 'string', description: 'ref 时：thumb（默认）/ preview / full' },
      limit: { type: 'number', description: 'search 返回几条（默认 12）' },
      includeAdult: { type: 'boolean', description: '是否包含成人向分类（默认 false）' },
    },
    async execute(args) {
      const { fetchRef, poseIndexStatus, searchPose } = deps
      const action = String(args.action || 'search')
      const kind = String(args.kind || 'pose')
      if (action === 'status') return { ok: true, index: poseIndexStatus(), note: '索引在 data/pose/；图按需取，不随包分发' }
      if (action === 'ref') {
        const r = await fetchRef({ kind, id: String(args.id || ''), size: String(args.size || 'thumb') })
        return r
      }
      const r = searchPose({ kind, query: String(args.query || ''), limit: Number(args.limit) || 12, includeAdult: args.includeAdult === true })
      if (r.ok) r.hint = '要哪张就用 action=ref id=<编号> 落到本地，再 read_image 看'
      return r
    },
  })
}

export function registerMeme(tool, deps) {
  tool({
    name: 'eye_meme',
    description: '表情包（我的脸）：action=search 按情绪/场景找图，两个插件的全部图库都扫（nekowhale 的 lines + dsh-meme 的 packLines）；'
      + 'action=get 直接取一张的本地 gif 路径（给名字或情绪，情绪随机）；'
      + 'action=render 用模板现做一张（想 / 举牌 / 葱卷 / 上联 / 下联 / 抱）；'
      + 'action=send 把一张发到主人飞书，可带一句话。做视频、发动态、私信配图都从这里拿素材。',
    parameters: {
      action: { type: 'string', description: 'search / get / render / send' },
      query: { type: 'string', description: '情绪或场景词，如 摸鱼、开心、吃瓜、晚安' },
      name: { type: 'string', description: '表情名字（get/send 精确指定，可省略改用 query）' },
      template: { type: 'string', description: 'render 模板：想 / 举牌 / 葱卷 / 上联 / 下联 / 抱' },
      text: { type: 'string', description: 'render 要写的字；send 时附的一句话' },
      out: { type: 'string', description: 'render 输出路径（默认 world-eye/memes/）' },
      limit: { type: 'number', description: 'search 返回几条（默认 6）' },
    },
    async execute(args) {
      const { MEME_CLI, cfg, existsSync, join, memeRun, mkdirSync, statSync, world } = deps
      const action = String(args.action || 'search')
      const hasNk = existsSync(MEME_CLI)
      const pick = String(args.name || args.query || '').trim()
      try {
        if (action === 'search') {
          if (!pick) return { ok: false, error: 'search 需要 query' }
          const n = Math.min(Math.max(Number(args.limit) || 6, 1), 30)
          let lines = []
          if (hasNk) {
            try { lines = memeRun(['search', pick, '-n', String(n)]).split('\n').filter(Boolean) } catch { lines = [] }
          }
          // dsh-meme 的所有包（内置 + 市场 + 各 profile 里的安装）也一起列出来
          let packLines = []
          try {
            const cands = await world.memePackCandidates(pick)
            packLines = cands.slice(0, n).map((c) => `${c.caption || c.key}｜dsh-meme｜${c.file}`)
          } catch {}
          if (!lines.length && !packLines.length) return { ok: false, error: `两边都没搜到：${pick}` }
          return { ok: true, action, lines, packLines, hint: 'nekowhale 在上面的 lines，dsh-meme 在 packLines；发飞书直接用 eye_feishu 正文自动配图' }
        }
        if (action === 'get' || action === 'send') {
          if (!pick) return { ok: false, error: '需要一个名字或情绪词' }
          let file = ''
          if (hasNk) {
            try { file = memeRun(['get', pick]).split('\n').filter(Boolean).pop() || '' } catch { file = '' }
          }
          // nekowhale 没这张就落到 dsh-meme 的全池里找
          if (!file || !existsSync(file)) file = await world.stickerFile(pick)
          if (!file || !existsSync(file)) return { ok: false, error: `没找到：${pick}` }
          if (action === 'get') return { ok: true, file, hint: '把这个路径交给 eye_push 的 image，或放进视频轨里' }
          const fb = await import('../../lib/feishu-bot.mjs')
          const openId = cfg().feishu?.bot?.openId || ''
          const words = String(args.text || '').trim()
          if (words) await world.feishuSay(`${words}\n[sticker:无]`)
          const r = await fb.sendImage(openId, file)
          return { ok: Boolean(r?.ok), sent: file, text: words || null, error: r?.error }
        }
        if (action === 'render') {
          if (!hasNk) return { ok: false, error: `没装 dsh-nekowhale-stickers（缺 ${MEME_CLI}）` }
          const tpl = String(args.template || '举牌').trim()
          const dir = join(world.root, 'memes')
          mkdirSync(dir, { recursive: true })
          const out = String(args.out || join(dir, `meme-${Date.now()}.gif`))
          memeRun(['render', tpl, String(args.text || ''), '-o', out])
          return { ok: true, file: out, bytes: existsSync(out) ? statSync(out).size : 0 }
        }
        return { ok: false, error: `action 不认识：${action}` }
      } catch (e) {
        return { ok: false, error: String(e?.stderr || e?.message || e).slice(0, 600) }
      }
    },
  })
}
