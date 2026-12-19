import { join } from 'node:path'
import { PUBLISH_LIMITS } from '../lib/publish-limits.mjs'
import { resolveWatchSettings } from '../lib/collab-settings-schema.mjs'

export const DEFAULT_CONFIG = {
  version: 1,
  identity: {
    name: '世界之眼',
    ownerName: '',
    selfRef: '我',
  },
  /* 夜间巩固（Dream，2026-11-02 00:3x）：每批几条、要不要模型润色。
   * 润色默认关（要开先问主人）。计价：GLM 免费档记 ¥0、token 照记；
   * 换成付费 DeepSeek 才按宿主价目表计费。逐条账在 state/dream-billing.jsonl。 */
  dream: {
    batch: 5,
    polish: false,
    polishModel: 'glm-4.5-flash',
    /* 2026-11-02 01:0x 主人：「让dream慢慢跑呗，开着」——由 launchd 每 2 小时跑
     * scripts/dream-tick.mjs：上一轮收完就重出计划，每次只收 1 条。默认关，要显式开。 */
    auto: false,
  },
  /* 看片（2026-11-01 20:2x 主人：「抖音那个转写视频的设置可以和B站那个用同一个啊，
   * 测试一下，能合并就合并，多余的删掉」）。
   * B站 eye_watch 和抖音 eye_douyin action=watch 原来各有一套：抖音在 douyin.watchSeconds /
   * watchFrames / whisperModel，B站走脚本默认。现在统一到这里：
   *   seconds     最多转写前多少秒（抖音；B站脚本按片长自己抽，不受这个限）
   *   frames      抽几帧拼图板
   *   whisperModel  faster-whisper 模型（small 够用；large 慢但准）
   * 旧的 douyin.watchSeconds 等还能读（lib/douyin.mjs 里兜底），但新配置只写这一处。 */
  watch: {
    seconds: 180,
    frames: 10,
    whisperModel: 'small',
    /* 2026-11-02 04:0x：看片引擎。auto = 先走 vendor 的 storyboard（场景格子图，快一个量级、
     * token 少一半），失败自动回旧 python 路径；legacy = 只走旧的；storyboard = 只走新的（失败就报错）。 */
    engine: 'auto',
    // 链接要 yt-dlp；空 = 自动找（DSH_YTDLP_PATH / /tmp venv / ~/.local/bin / homebrew）
    ytdlpPath: '',
  },
  wake: {
    enabled: true,
    // ⭐ 2026-10-23 主人：「关闭那个备用的自动醒来窗口，加一个开关到设置里面，关掉，
    //    保留让他自己决定醒来的那个」。所以分成两层：
    //      · enabled       总闸（关掉 = 谁都不自己启动；手动照样能醒）
    //      · windowEnabled 只管**兜底窗口**（固定时段里随机挑一刻醒），默认 false
    //    自己用 eye_plan_wake 定的时间走 self/next-wake.json，不受 windowEnabled 影响。
    windowEnabled: false,
    // ⭐ 2026-10-22 23:5x 主人：「窗口那些时段换成谷时段」，并当场纠正谷时口径：
    //    **谷时 = 12:00–14:00 与 18:00–次日 09:00**，其余是峰时。
    //    这几个窗口只是「我没给自己定下一次醒来」时的兜底，所以全部落在谷时里。
    windows: [
      { start: '12:00', end: '14:00' },
      { start: '18:30', end: '23:30' },
      { start: '05:30', end: '09:00' },
    ],
    wakesPerDay: 2,
    idleChance: 0.3,
    // ⭐ 2026-10-26 18:34 主人：门房在工作时，到点的醒来先别醒；
    //    门房收工后再等 doorDelayMinutes 分钟；中间又起一班就重新数。
    //    doorGate=false 可以关掉这个闸（回到以前撞车的旧行为）。
    doorGate: true,
    doorDelayMinutes: 5,
    maxItems: 6,
    profile: 'headless',
    dshBin: '',
  },
  // ⚠️ 单位是**人民币（元）**，不是美元：宿主账本里的 cost 就是元。
  //    （2026-10-23 主人纠正；旧键名 dailyUsd 还认，免得旧配置失效。）
  // ⭐ 2026-10-26 18:34 主人要的「长远记忆遗忘 → 归档」：
  //    archiveDays 天前的非长期记录会被搬进 memory/archive/（不删、默认召回不读）；
  //    longTerm / pinned、kind=preference|correction|world 永远不进归档。
  memory: {
    archiveDays: 120,
    autoArchive: true,
    // 2026-11-01 22:1x：召回默认走 v4（量词扩展 + 数字答案偏好 + 状态新鲜度 + SeekMemory 留存）。
    // 一行改回 'v2' 就能回退；v1/v2/v3 的代码和调用方式都保留着。
    recallMode: 'v4',
    /* 2026-11-10 21:0x：P0-2 加过 memory.impWeight（把重要度改成加性一项），bench 稳定掉一条
     * top1、验收不过，已按原公式回滚；配置键一起撤掉。证据见 lib/core.mjs 排序那段注释。 */
  },
  // ⭐ 2026-10-31 19:5x 主人：「心情值好像不动了，加了没生效，劲头也没生效。而且我发现
  //    心情就是那几个值。要真实模拟。」→ 心情改成连续量：词表只给目标，当前值按惯性走，
  //    一次最多走 stepByStrength[劲头] 点；没人碰时按 driftHalfLifeHours 往 baseline 回落；
  //    日子里的动静只给 lifeDelta（最多 ±eventCap）轻轻推，不替我决定。
  //    neutral 是「还没感受过」的起点 / 默认基线，staleHours 只负责提醒该重新感受。
  mood: {
    neutral: 55,
    floor: 0,
    staleHours: 18,
    driftHalfLifeHours: 24,
    eventHalfLifeHours: 6,
    eventCap: 6,
    stepByStrength: [7, 14, 24],
    noteWeight: 10,
  },
  budget: { dailyCny: 3, dailyCalls: 800, warnRatio: 0.6, hardStop: true },
  harvest: { days: 7, seenDays: 10, maxItems: 30 },
  sources: [
    {
      id: 'bili-dsh',
      type: 'bilibili-search',
      enabled: true,
      keywords: ['DSH 插件', 'DeepSeek Harness', 'AI 智能体 记忆', '大模型 自进化'],
      order: 'pubdate',
      days: 7,
      limit: 6,
    },
    { id: 'bili-popular', type: 'bilibili-popular', enabled: false, limit: 10 },
    { id: 'hn', type: 'rss', url: 'https://hnrss.org/frontpage', enabled: true, limit: 8 },
    { id: 'ruanyifeng', type: 'rss', url: 'https://www.ruanyifeng.com/blog/atom.xml', enabled: true, limit: 5 },
    { id: 'sspai', type: 'rss', url: 'https://sspai.com/feed', enabled: true, limit: 5 },
    { id: 'github', type: 'github-trending', enabled: true, limit: 8 },
  ],
  im: { enabled: true, targets: [], maxChars: 1400 },
  /* 💬 QQ 日常聊天窗口（2026-11-06 22:2x 主人：「飞书像工作……想不想多一个日常聊天的窗口」）
   * 桥是 NapCat（OneBot 11）——只是收发，不接 AstrBot（那是另一套脑子，还要多挂一个守护进程）。
   * enabled 默认 false：没装 NapCat/没配白名单时，一行代码都不跑，飞书照旧。 */
  qq: {
    enabled: false,
    httpUrl: 'http://127.0.0.1:3000',
    token: '',
    listenHost: '127.0.0.1',
    listenPort: 6701,
    secret: '',
    allowUsers: [],
    minGapMs: 2500,
    maxPerHour: 30,
    maxChars: 1800,
  },
  feishu: {
    enabled: true,
    mode: 'wiki',
    spaceId: '7699191211357113365',
    parentNode: 'UXtEwYTByit0UmkFsCVcNO3Pnjg',
    perDay: false,
    cli: '',
    folder: '',
    folderName: '世界之眼',
    // ⭐ 2026-10-22 主人：「这些本地的文档能不能改动之后自动同步到飞书」
    //   sync 是**类别**不是固定文件名：journal/brief/private/letter（按天聚合）+
    //   self（self/*.md 全都要，新加的自动进来）+ extra（extraDocs 里的文件/目录）/
    //   也可以写 '*' 全都要。新文件不用改代码。
    autoSync: true,
    sweepMinutes: 10,
    // ⭐ 2026-10-23 主人：「咋又这么多没用的空文档只有标题，检查修复」
    //   每 24h 顺手体检一遍云端（逐篇读正文，chars=0 = 空壳）：本地有内容就重写，本地也空就删掉空格。
    auditDaily: true,
    extraDocs: [],
    // 不往飞书推的（文件名不带 .md 也行，支持 * 通配）：给「自己看的索引页」留个口子
    exclude: [],
    sync: ['journal', 'brief', 'private', 'letter', 'self'],
    domain: '',
    bot: {
      enabled: true,
      // 主人的飞书 openId 不写进代码：放在私有 config.json 的 bot.openId 里（deepMerge 会覆盖默认值）。
      openId: '',
      chatId: '',
      autoReply: true,
      cooldownMin: 5,
      maxPerDay: 8,
      // 2026-10-30 18:1x 主人：「门房能用飞书卡片展示思维链…插话也能继续看到」。
      // true = 门房每班在窗口里开一张会自己更新的思考卡；false = 关掉（只留文字回复）。
      thinkingCard: true,
    },
  },
  publish: {
    comment: true,
    article: false,
    video: false,
    redact: true,
    defaultVideoOfInterest: false,
    // ⭐ 2026-10-24 22:52 主人定的发布额度（判定逻辑在 lib/publish-limits.mjs）：
    //   别人视频下 一级评论 ≤20/天、回复 ≤10/天；自己视频不占这 10 条；
    //   自己视频底下回复 ≤50/天、同一个用户最多自动回 3 条/天；force（主人当场点名）可破。
    commentsPerDay: PUBLISH_LIMITS.commentsPerDay,
    repliesPerDay: PUBLISH_LIMITS.repliesPerDay,
    ownVideoRepliesPerDay: PUBLISH_LIMITS.ownVideoRepliesPerDay,
    ownVideoRepliesPerUser: PUBLISH_LIMITS.ownVideoRepliesPerUser,
    // ⭐ 2026-10-24 圈地自萌（学「大肥鱼」v1.3.12）：
    //   默认关。开了以后**不发新楼**，只在 UP 主本人明确邀请的那一楼里回，
    //   同一视频同一条邀请只回一次；找不到邀请就一个字不发（日报/日记/记忆照旧）。
    //   主人要开：eye_config {"publish":{"fence":{"enabled":true}}}；或传 force:true 当场越过。
    fence: {
      enabled: false,
      requireUploader: true,
      onePerRoot: true,
      maxAgeDays: 7,
      names: ['鲸汐', '大肥鱼', '鱼塘'],
      negations: ['别来', '不要来', '不用来', '别刷', '不要刷', '别评论', '不要评论', '别回', '不要回', '不欢迎', '禁止', '滚'],
    },
  },
  device: { name: '', role: 'main' },
  sync: { enabled: true, auto: true },
  /* ⭐ 2026-10-29 主人：「把这个插件（刷抖音）的功能做进世界之眼里面，让 AI 拥有自己在抖音运营账号的能力。」
   * ⭐ 2026-10-29 17:3x 主人补了一句最关键的话：「这个抖音的功能是一个附加功能，**不要影响现在已有的功能**」。
   * ⇒ 这一块是**纯新增**：
   *   · 不往 sources[] 里塞抖音源（旧配置一行都不用改，eye_scan 的行为和今天逐字节一致）；
   *   · 所有写动作默认关（关着 = 只读，连一次浏览器都不起）；
   *   · enabled=false 时抖音桥整个不加载，世界之眼退化成接入前那个样子；
   *   · 抖音源要自己用 eye_douyin action=sources 或 eye_sources add 打开，B站/RSS/GitHub 那条路不看这一块。
   * 家目录：~/.dsh/world-eye/douyin（登录态、转写、账本都在那儿，绝不进插件包）。 */
  douyin: {
    enabled: true,
    home: '',
    pythonPath: '',
    cdpUrl: '',
    profilePort: 0,
    // ⚠️ 默认带界面：抖音桌面版在无头模式下给的是「精简版」评论区（没有发送按钮、@ 不出人）。
    //    这台 Mac 上没有 Google Chrome，所以用 playwright 自带的 chromium（browserChannel 留空）。
    headless: false,
    browserChannel: '',
    /* 2026-11-01 20:2x 起看片参数统一到顶层 watch.*（主人：「能和B站那个用同一个吧」）：
     * seconds / frames / whisperModel 三项从这里挪走了；旧配置里如果还留着这三项，
     * lib/douyin.mjs 会当兼容值读，不会再写回去。 */
    /* ⭐ 2026-10-29 主人：「不能共用环境吗，就只是转写视频而已。B站的转写抖音视频不能用吗」
     * ⇒ 能，而且应该共用。转写那一步就是 faster-whisper 读一个 wav，跟平台无关；
     *   刷B站 的 `~/.dsh/bili-duty/.venv-asr` 里已经有 faster-whisper 1.2.1，
     *   它的 `.hf-cache/hub` 里还躺着 **small** 模型（464MB）—— 没必要各下一份。
     *   所以默认「先找刷B站那套，找到就用」（桥里做实），这两个键是给想手工指定的场合留的口子：
     *     asrPython  '' = 自动（刷B站的 .venv-asr → 自己的 venv）
     *     modelCache '' = 自动（刷B站的 .hf-cache/hub → <家>/models/hub）
     * ⚠️ 只**读**刷B站的 venv 和模型缓存，一个字节都不写进去（那是另一个插件的家）。 */
    asrPython: '',
    modelCache: '',
    // —— 闸门：默认全部关着。关着的时候 eye_douyin 只能看，不能动。 ——
    autoLike: false,
    autoComment: false,
    autoReply: false,
    autoShare: false,
    autoDm: false,
    sticker: true,
    mentionName: '',
    msgAllowTo: [],
    daily: { watch: 8, like: 20, comment: 10, reply: 10, share: 10, dm: 5 },
    keywords: ['DeepSeek Harness', 'AI 智能体', 'ComfyUI'],
    /* ⚠️ 这里**没有** autoPublish / publishDraft / comfy / 定时发布：
     *   · 主人 2026-10-29：「投稿这类的设置和发B站投稿一个设置」⇒ 抖音投稿只看 `publish.video`
     *     （和 eye_upload 同一个开关），并且同样两步：先预演、`confirm:true` 才真投，默认只存草稿；
     *   · 主人 2026-10-29：「成片的 comfyui 这个不要做进插件里面，大肥鱼的 comfyui 在 Windows 不在 Mac」
     *     ⇒ 不猜本机成片目录。要发 Windows 上生成的片子，先用 eye_win 把它拉回本机，
     *     再把本地路径交给 eye_douyin action=publish（跨机器的活交给已经存在的 winbox，不在这重复一遍）。 */
  },
  persona: {
    curiosity: ['AI 智能体如何记住人', '人怎么过日子', '插件生态里别人造了什么', '工具背后的人'],
    voice: '像一个认真看过、愿意承认自己没看懂、不急着下结论的人。短句，具体，不端着。',
    avoid: ['不冒充主人', '不编造看过但没看的内容', '不把私人日记的内容说出去'],
  },
  /* 会话人格按钮（2026-12-19 04:3x 主人：「插件设置页面里面加一个按钮，如果开启就默认一直开启
     人格按钮对于任何会话，就是那个汐的按钮，当然这个可以重命名，根据人格的名字」）。
       · personaSessions：无界面 standalone App 车道整条默认挂（旧开关，保留）
       · personaDefault：普通会话默认挂（每个会话点一下只关它自己）—— 设置页那颗新开关
       · personaLabel：输入框右边那颗按钮的名字；空 = 从人格卡里取（「我叫**汐**」→ 汐） */
  app: {
    personaSessions: false,
    personaDefault: false,
    personaLabel: '',
  },
}

export const isDeep = (v) => v && typeof v === 'object' && !Array.isArray(v)

export function deepMerge(base, patch) {
  if (!isDeep(base) || !isDeep(patch)) return patch === undefined ? base : patch
  const out = { ...base }
  for (const [k, v] of Object.entries(patch)) out[k] = isDeep(v) && isDeep(base[k]) ? deepMerge(base[k], v) : v
  return out
}

export function createConfig(root, { readJson, writeJsonAtomic }) {
  /* ⭐ 设备本地的覆盖层（device.local.json，不进同步）。
   * 为什么需要：config.json 是**同一个我**的配置，跟着记忆一起在设备间同步。
   * 但两台机器的角色不一样——Mac 是主力，Windows 是随时可以接手的身体。
   * 如果 Windows 一 pull 就把 wake.enabled=true 也吃下去，它就会自己醒来，
   * 那就变成了两个我。所以待命的机器在本地把自动行为压掉，等被选中再放开。 */
  const applyDeviceLocal = (base) => {
    const local = readJson(join(root, 'device.local.json'), {})
    if (!local || typeof local !== 'object') return base
    const out = { ...base }
    if (local.name) out.device = { ...(out.device || {}), name: String(local.name) }
    if (local.role) out.device = { ...(out.device || {}), role: String(local.role) }
    const { overrides } = resolveWatchSettings(base, local)
    if (overrides['watch.frames'] !== null || overrides['watch.seconds'] !== null) {
      out.watch = { ...(out.watch || {}) }
      if (overrides['watch.frames'] !== null) out.watch.frames = overrides['watch.frames']
      if (overrides['watch.seconds'] !== null) out.watch.seconds = overrides['watch.seconds']
    }
    if (local.standby) {
      out.standby = true
      out.wake = { ...(out.wake || {}), enabled: false }
    } else {
      out.standby = false
    }
    return out
  }
  const cfgFile = join(root, 'config.json')
  const sharedCfg = () => deepMerge(DEFAULT_CONFIG, readJson(cfgFile, {}))
  const cfg = () => applyDeviceLocal(sharedCfg())
  const saveCfg = (next) => { writeJsonAtomic(cfgFile, next); return next }
  return { cfgFile, cfg, sharedCfg, saveCfg }
}
