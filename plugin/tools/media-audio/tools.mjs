// World Eye tool definitions. The host injects dependencies and owns registration.

export function registerAudio(tool, deps) {
  tool({
    name: 'eye_audio',
    description: '听声音 —— 使用本机或已配置的 Windows 音频后端，不调用云端模型。\n'
      + 'backend=auto（默认）：如果已启用 Windows 音频后端，转写、旋律等允许把文件送到这台设备。支持本机处理的操作会在远端不可用时回退。\n'
      + 'action=analyze：BPM/调性/和弦/段落/响度/声源标签，输出「判断/依据/可信/听不到」；可信度低的会明说，别硬引。\n'
      + 'action=section：只分析 start–end 那一段。action=bands：分频段诊断（音乐还是录音、哪层在响）。\n'
      + 'action=separate：MDX 分人声/伴奏，返回三个 wav 路径（27 秒约 22 秒）。\n'
      + 'action=melody：人声旋律——音域（5–95 分位）、最常出现的音、调性、指定窗口的音高走向；默认先分人声（不然 pyin 会锁到贝斯）。\n'
      + 'action=transcribe：faster-whisper 转写；separate=true 先分人声再转（BGM 重时更准），唱歌/音乐素材 vad=false。\n'
      + 'action=chords / rhythm / structure：调性+和弦进行 / BPM+拍点+切点 / 段落结构（只有 Windows 那颗耳朵有）。\n'
      + 'action=deep：六件套一次跑完（转写+节奏+旋律+和弦+摘要），最接近「完整听一遍」。',
    parameters: {
      action: { type: 'string', description: 'analyze（默认）/ section / bands / separate / melody / transcribe / chords / rhythm / structure / deep' },
      input: { type: 'string', description: '本地音频或视频文件路径（绝对路径或 ~/…）' },
      start: { type: 'string', description: '起点：秒数或 "1:30"（analyze/section/bands）' },
      end: { type: 'string', description: '终点：秒数或 "2:10"（analyze/section/bands）' },
      blocks: { type: 'number', description: '能量分块秒数，默认 16；短段用 4–8' },
      model: { type: 'string', description: 'transcribe 用：tiny / base / small / medium（默认 small）' },
      lang: { type: 'string', description: 'transcribe 语言，默认 zh；auto 自动判断' },
      prompt: { type: 'string', description: 'transcribe 偏置词（专名/术语），别塞整段稿子' },
      vad: { type: 'boolean', description: 'transcribe 是否开 VAD，默认 true；唱歌/纯音乐务必 false' },
      separate: { type: 'boolean', description: 'transcribe 前先做人声分离（BGM 重时开）' },
      maxSeconds: { type: 'number', description: 'separate 最多处理几秒，默认 300（防内存）' },
      outDir: { type: 'string', description: 'separate 输出目录；不传落在 ~/.dsh/world-eye/audio/stems/' },
      windows: { type: 'array', items: { type: 'string' }, description: 'melody 指定窗口：["副歌:78:82","主歌:33:37"]（标签:起:止，秒）' },
      backend: { type: 'string', description: 'auto（默认，已配置时先 Windows 再本机）/ windows（只走 Windows）/ local 或 mac（只走本机）' },
      timeoutSeconds: { type: 'number', description: 'Windows 最多等几秒（默认 900，上限 3600）' },
    },
    async execute(args) {
      const { audio } = deps
      const action = String(args?.action || 'analyze').toLowerCase()
      try {
        if (action === 'analyze') return await audio.analyze(args)
        if (action === 'section') return await audio.section(args)
        if (action === 'bands') return await audio.bands(args)
        if (action === 'separate') return await audio.separate(args)
        if (action === 'melody') return await audio.melody(args)
        if (action === 'transcribe') return await audio.transcribe(args)
        if (action === 'chords') return await audio.chords(args)
        if (action === 'rhythm') return await audio.rhythm(args)
        if (action === 'structure') return await audio.structure(args)
        if (action === 'deep' || action === 'all') return await audio.deep(args)
        return { ok: false, error: `不认识的 action：${action}（analyze / section / bands / separate / melody / transcribe / chords / rhythm / structure / deep）` }
      } catch (e) {
        return { ok: false, action, error: String(e?.message || e) }
      }
    },
  })
}

export function registerSfx(tool, deps) {
  tool({
    name: 'eye_sfx',
    description: '给视频找音效：三库一起搜（Freesound 真录音 / Mixkit 音效包 / Kenney 本地 UI 音），拿到候选、量、下载。\n'
      + '选材规矩（从「声学 研究一年」那条 skill 学来的，别跳过）：\n'
      + '  · 我「听不到」，只能看人类留下的证据：下载量、评分人数、上传者描述。高下载≠合适——一只爆款 thud 可能是 3 秒电影隆隆声。\n'
      + '  · **先看时长**：画面动作多长，音效就多长；用 action=check 量起音/尾巴，别把 3 秒的塞进 0.3 秒的切点。\n'
      + '  · 评分人数比平均分可信：★4.4(380) 强过 ★4.9(6)。描述里写了录音机型号/素材来源 = 能预期；「made with my mouth」= lo-fi。\n'
      + '  · UI 音（点击/开关/勾选）优先 Kenney 本地库；真实世界的声音（纸、水、风、脚步、门）优先 Freesound；转场 whoosh 两边都行。\n'
      + '  · 许可证：CC0 随便用；BY 要署名；BY-NC 商用别碰。get 回来的 credit 字段别丢。\n'
      + '这个工具只管「找、量、下」；放第几帧、推多响、和音乐怎么让位，是你自己的判断，没写死在这里。',
    parameters: {
      action: { type: 'string', description: 'search（默认）/ get / check / list' },
      query: { type: 'string', description: '英文关键词（画面动作→声音），如 "soft whoosh" / "paper slide" / "switch click"' },
      library: { type: 'string', description: 'all（默认）/ freesound / mixkit / kenney' },
      license: { type: 'string', description: 'cc0 / by（含 CC0）/ any（默认）' },
      sort: { type: 'string', description: 'relevance（默认，按下载量重排）/ downloads / rating / short' },
      limit: { type: 'number', description: '要几条（默认 10）' },
      maxDur: { type: 'number', description: '最长几秒（画面 0.4 秒就别要 3 秒的）' },
      minDur: { type: 'number', description: '最短几秒' },
      keys: { type: 'array', items: { type: 'string' }, description: 'get 时：search 返回的 key（fs:… / mk:… / kn:…）' },
      outDir: { type: 'string', description: 'get 落到哪个目录（默认 ~/.dsh/world-eye/sfx/dl/）' },
      file: { type: 'string', description: 'check 时：本地音频文件路径' },
    },
    async execute(args) {
      const { sfx } = deps
      const action = String(args?.action || 'search').toLowerCase()
      try {
        if (action === 'search') {
          const rows = await sfx.search(args)
          return { ok: true, action, count: rows.length, rows }
        }
        if (action === 'get') return { ok: true, action, results: await sfx.get(args) }
        if (action === 'check') return await sfx.check(args)
        if (action === 'list') return { ok: true, action, root: sfx.root, dirs: sfx.list() }
        return { ok: false, error: `不认识的 action：${action}（search / get / check / list）` }
      } catch (e) {
        return { ok: false, action, error: String(e?.message || e) }
      }
    },
  })
}
