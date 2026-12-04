/**
 * lib/capabilities.mjs —— 「能力舱」的登记表（唯一真相）+ 开关 + 索引
 * ============================================================================
 * 主人 2026-11-17 13:2x（QQ 窗口原话）：
 *   「我想让我们的插件包罗万象」「但是这些都是可选项，比如可以开启或者关闭的功能」
 *   「但是日常有些不常用的工具可以不启用」「做一个类似控制台设置里面可以开关的」
 *   「平时你可以看到一个索引」「未开启的工具就是一个简单索引」「开启的工具才是详细信息」
 *
 * 为什么这么做：工具一多，模型每轮都要多答一道「该用哪个」，还白占上下文。
 *   workbench 把 15 个并成 12 个就是怕我挑错。能力舱反过来：**没开的能力根本不注册**，
 *   开的才注入完整说明。常驻核心控制在 12 个以内，其余默认关。
 *
 * 三样东西：
 *   1. `REGISTRY`（这份文件）—— 每条：id / 名字 / 一句话 / 默认开还是关 / 成本 / 状态 / 出处。
 *   2. `~/.dsh/world-eye/config.json` 的 `capabilities.<id>.enabled` —— 唯一真相；
 *      没写的走 REGISTRY 的默认。下一班更新工具清单；受注册闸门管理的工具在执行前重查开关。
 *   3. `self/capabilities-index.md` —— 自动生成的索引（控制台和提示词都读这一份的口径）。
 *
 * 提示词里只注入**两行**（promptIndex）：开着的名单 + 总条数。关着的名字不列全，
 * 要查走 `eye_cap`。把整份目录塞进提示词，等于自己造 AI 味（HANDOFF 第五节）。
 * ============================================================================
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOME = (h) => h || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const cfgFile = (h) => join(HOME(h), 'config.json')
const usageFile = (h) => join(HOME(h), 'state', 'capability-usage.json')
const indexFile = (h) => join(HOME(h), 'self', 'capabilities-index.md')

/** 状态：active（能用）/ planned（登记了还没做）/ rejected（试过、判死，别重复做） */
export const REGISTRY = [
  {
    id: 'voice-bibo', name: '哔哔啵啵说话声',
    desc: '一句话 → 「哔哔啵啵」的小人说话声，同句同声线永远同一声；零依赖、纯 CPU、不联网。',
    defaultEnabled: true, cost: { model: false, ms: '20–70ms/句；缓存命中 0 计算' },
    since: '2026-11-17', status: 'active', source: 'BV1UMsK6bE1a · hakihakii/bibibobo (MIT)',
    how: 'node scripts/voice-bibo.mjs "一句话" [out.wav] [--voice fish|lumo]；lib/voice-bibo.mjs 的 speak()',
  },
  {
    id: 'degrade-search', name: '搜索降级',
    desc: '搜索/回忆 0 条时，从尾部砍掉虚词再搜一次，并报告砍掉了什么；正常命中时一点不碰。',
    defaultEnabled: true, cost: { model: false, ms: '只在 miss 时跑，≤800ms 硬预算' },
    since: '2026-11-17', status: 'active', source: 'BV1a3sA6fEyp · comfyui-workbench 0.7.0',
    how: 'lib/degrade-search.mjs 的 degrade(query, searchFn)；已挂 eye_recall / eye_bili search / eye_douyin search 的 miss 分支',
  },
  {
    id: 'ai-tone', name: 'AI 腔自检',
    desc: '准备发出去的文本过一遍 AI 写作特征（解释性冒号/破折号/顿号三连/同构句/起手式/翻译腔/套话 + 硬事实 + lieflat 实测的提示语冒号/当…时/前置壳/句首连接词/过长定语/拟人喻体/同义词轮换），只报告、不改文。',
    defaultEnabled: true, cost: { model: false, ms: '10–40ms/千字' },
    since: '2026-11-17', status: 'active', source: 'BV1rHW36cE56 (CC BY-NC，只借鉴规则) + BV1ty4j6hEr1 Nature 报道 + larashero3-dotcom/lieflat-less-ai-tone (MIT，7 条实测规则并入 2026-11-18)',
    how: 'node scripts/ai-tone.mjs --file x.md / --text "…"；scripts/ai-tone.mjs 的 detect(text)',
  },
  {
    id: 'precheck', name: '大动作前置查证',
    desc: '改 >200 行的文件 / 跑 >5 分钟的命令 / 发公开内容之前，先查一次记忆和社区；一次任务最多查一次，查不到也放行但记日志。',
    defaultEnabled: true, cost: { model: true, ms: '一次查证（几秒到十几秒），每任务最多一次' },
    since: '2026-11-17', status: 'active', source: 'github.com/wonderandyou/dsh-research（轻量版）',
    how: 'lib/precheck.mjs 的 shouldGate / claimCheck；闸在流程里，不是每个工具调用都拦',
  },
  {
    id: 'streamvision-diff', name: '相邻帧差分',
    desc: '看片抽帧时加一档「相邻帧差分找变化点」，看变化不只看单帧；不引入常驻截屏。',
    defaultEnabled: false, cost: { model: false, ms: '抽帧时多一道，秒级' },
    since: '2026-11-17', status: 'planned', source: 'BV1iksH6nEWk dsh-streamvision（借概念，不装）',
    how: '还没接线：等 eye_watch 的抽帧路径需要时再接',
  },
  {
    id: 'blender-skills', name: 'Blender 技能包',
    desc: '94 个 Blender 建模/材质/骨骼技能按阶段拆的组织方式；我们走 ComfyUI 路线，等真要建 3D 模型再开。',
    defaultEnabled: false, cost: { model: false, ms: '—' },
    since: '2026-11-17', status: 'planned', source: 'BV1MqWU61EmP',
    how: '要开时把技能落在 ~/.dsh/skills/ 再按名字加载',
  },
  {
    id: 'game-art-2d3d', name: '二维转三维游戏美术',
    desc: '2D→3D 游戏美术参考；小屋已经在跑，方向重叠，优先级低于「小屋活起来」。',
    defaultEnabled: false, cost: { model: false, ms: '—' },
    since: '2026-11-17', status: 'planned', source: 'BV1zHnR6uErv',
    how: '不动小屋 Godot；要开也只收素材',
  },
  {
    id: 'worldx', name: 'WorldX 自主世界',
    desc: '一句话生成 AI 自主世界（1632 星）。小屋是自研轻量方案，移植成本远超收益。',
    defaultEnabled: false, cost: { model: true, ms: '重（一整套运行时）' },
    since: '2026-11-17', status: 'rejected', source: 'github.com/YGYOOO/WorldX',
    how: '看，不做',
  },
  {
    id: 'photo-geolocation', name: '照片定位',
    desc: '图寻类几何反算（桥墩/铁路方向线/山脊轮廓），有地标 2–3 米、无特征城区常常进不了前 30。只对公开发出去的图用。',
    defaultEnabled: false, cost: { model: false, ms: '秒级' },
    since: '2026-11-17', status: 'planned', source: 'BV1PoJX6CEvw',
    how: '不做能力，只收两条教训（见 HANDOFF）',
  },
  {
    id: 'animation-guide', name: 'AI 动画指南',
    desc: '出片前检查表：钩子/节奏/字幕安全区（方法论，不装它的整套）。',
    defaultEnabled: false, cost: { model: false, ms: '—' },
    since: '2026-11-17', status: 'planned', source: 'BV1f94c6uEr3',
    how: '要用了当检查表读，不进提示词',
  },
  {
    id: 'frontend-motion', name: '前端电影级动画',
    desc: '我们用 Canvas/HTML 出特效时当参考；不引入它的运行时。',
    defaultEnabled: false, cost: { model: false, ms: '—' },
    since: '2026-11-17', status: 'planned', source: 'BV1qdVt61EUD',
    how: '要用了当参考读',
  },
  {
    id: 'xerj-index', name: 'XERJ 本地索引',
    desc: '一句命令建本地索引省 token —— 2026-11-12 试过，主人 15:00 判「没啥用」，进程已停。标死，别再重复做。',
    defaultEnabled: false, cost: { model: false, ms: '—' },
    since: '2026-11-12', status: 'rejected', source: 'BV1Y1JR6fE8r',
    how: '别再提；要翻旧账看 self/pending 的 11-12 记录',
  },
]

export const BY_ID = new Map(REGISTRY.map((c) => [c.id, c]))

/** 读 config.json（只读 capabilities 那一块；坏了就当空） */
export function readCfg(home) {
  try { return JSON.parse(readFileSync(cfgFile(home), 'utf8')) } catch { return {} }
}

/** 某条能力此刻算不算开着（config 优先，没写走默认） */
export function on(id, home, { failClosed = false } = {}) {
  const cap = BY_ID.get(String(id))
  if (!cap) return false
  if (cap.status === 'rejected') return false
  let config
  if (!failClosed) config = readCfg(home)
  else {
    try {
      config = JSON.parse(readFileSync(cfgFile(home), 'utf8'))
      if (!config || typeof config !== 'object' || Array.isArray(config)) return false
    } catch (error) { if (error.code !== 'ENOENT') return false }
  }
  if (failClosed && Object.hasOwn(config ?? {}, 'capabilities') &&
      (!config.capabilities || typeof config.capabilities !== 'object' || Array.isArray(config.capabilities))) return false
  const c = config?.capabilities?.[cap.id]
  if (failClosed && c !== undefined && (!c || typeof c !== 'object' || Array.isArray(c) ||
      (Object.hasOwn(c, 'enabled') && typeof c.enabled !== 'boolean'))) return false
  if (c && typeof c.enabled === 'boolean') return c.enabled
  return Boolean(cap.defaultEnabled)
}

/** 读使用时间（控制台「最近一次使用」） */
export function usage(home) {
  try { return JSON.parse(readFileSync(usageFile(home), 'utf8')) || {} } catch { return {} }
}

/** 记一笔「这条能力刚被用了」（纯本地小文件，别为它多花一次模型调用） */
export function markUsed(id, note = '', home) {
  if (!BY_ID.has(String(id))) return false
  const u = usage(home)
  const prev = u[id] || {}
  u[id] = { last: new Date().toISOString(), n: (Number(prev.n) || 0) + 1, ...(note ? { note: String(note).slice(0, 120) } : {}) }
  try {
    mkdirSync(join(HOME(home), 'state'), { recursive: true })
    writeFileSync(usageFile(home), JSON.stringify(u, null, 2), 'utf8')
    return true
  } catch { return false }
}

/** 合并视图：登记表 + config 开关 + 上次使用 */
export function list(home) {
  const c = readCfg(home)?.capabilities || {}
  const u = usage(home)
  return REGISTRY.map((cap) => {
    const cfgEntry = c[cap.id] || {}
    const enabled = cap.status === 'rejected' ? false
      : (typeof cfgEntry.enabled === 'boolean' ? cfgEntry.enabled : Boolean(cap.defaultEnabled))
    return {
      ...cap,
      enabled,
      configured: typeof cfgEntry.enabled === 'boolean',
      lastUsed: u[cap.id]?.last || '',
      useCount: Number(u[cap.id]?.n) || 0,
      ...(cfgEntry.note ? { cfgNote: String(cfgEntry.note) } : {}),
    }
  })
}

/** 改开关：写回 config.json（临时文件 + rename，控制台和命令同时点也不会写坏） */
export function setEnabled(id, enabled, home) {
  const cap = BY_ID.get(String(id))
  if (!cap) return { ok: false, error: `没有这条能力：${id}` }
  if (cap.status === 'rejected') return { ok: false, error: '这条已经判死（rejected），不提供开关', id: cap.id }
  const h = HOME(home)
  const cfg = readCfg(h) || {}
  cfg.capabilities = { ...(cfg.capabilities || {}) }
  cfg.capabilities[cap.id] = { ...(cfg.capabilities[cap.id] || {}), enabled: Boolean(enabled), updatedAt: new Date().toISOString() }
  try {
    mkdirSync(h, { recursive: true })
    const tmp = `${cfgFile(h)}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8')
    renameSync(tmp, cfgFile(h))
    // 写完顺手刷索引（下一班读到的就是新的）
    try { writeIndex(h) } catch { /* 索引刷不动不影响开关本身 */ }
    return { ok: true, id: cap.id, enabled: Boolean(enabled), note: '下一班生效（进程启动时读；不用重启 DSH）' }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 每班起手注入的两行（≤2 行，不许把整份目录塞进提示词） */
export function promptIndex(home) {
  const all = list(home)
  const onList = all.filter((x) => x.enabled)
  const offCount = all.filter((x) => !x.enabled).length
  if (!all.length) return ''
  return '\n\n## 🧩 能力舱（插件能力开关；详细说明用 eye_cap 查）\n\n'
    + `能力：开 ${onList.length} / 共 ${all.length}（${onList.map((x) => x.id).join(', ') || '一个没开'}）\n`
    + `关着 ${offCount} 条：没开的能力不注册成工具、不占上下文；要开就说一声「开 <id>」，或在控制台「能力」页勾。改完下一班生效。\n`
}

/** 自动生成 self/capabilities-index.md（人看的索引；控制台和提示词读同一份数据） */
export function writeIndex(home) {
  const all = list(home)
  const onList = all.filter((x) => x.enabled)
  const offList = all.filter((x) => !x.enabled)
  const line = (x) => `| ${x.enabled ? '🟢 开' : '⚪ 关'} | \`${x.id}\` | ${x.name} | ${x.desc.replace(/\|/g, '／')} | ${x.cost.model ? '调模型' : '不调模型'} · ${x.cost.ms} | ${x.lastUsed || '—'} |`
  const md = `# 能力舱索引（自动生成，别手改）

> 由 \`lib/capabilities.mjs\` 的 \`writeIndex()\` 生成，真相在 \`config.json\` 的 \`capabilities\`。
> 每班提示词里只注入两行摘要；**关着的能力不注册、不占上下文**。控制台「能力」页可勾选，改完下一班生效。

生成时间：${new Date().toISOString()}

## 现在开着（${onList.length} / ${all.length}）

| 开关 | id | 名字 | 一句话 | 成本 | 最近使用 |
|---|---|---|---|---|---|
${onList.map(line).join('\n') || '| — | — | — | — | — | — |'}

## 关着（${offList.length}）

| 开关 | id | 名字 | 一句话 | 成本 | 最近使用 |
|---|---|---|---|---|---|
${offList.map(line).join('\n') || '| — | — | — | — | — | — |'}

## 规矩

- 默认关的：不注册工具、不进提示词、不 import。要用时在控制台勾，或在会话里说「开 <id>」。
- 默认开的常驻能力控制在个位数；「12 个核心工具」是上限，别再往常驻里塞。
- \`status=rejected\` 的不提供开关，是死结论（XERJ、WorldX），别重复做。
- 每条能力自带三条自检：正常路径 / 关闭后确实不出现 / 开启后描述准确 → \`node scripts/selftest-capabilities.mjs\`
`
  mkdirSync(join(HOME(home), 'self'), { recursive: true })
  const tmp = `${indexFile(home)}.tmp-${process.pid}`
  writeFileSync(tmp, md, 'utf8')
  renameSync(tmp, indexFile(home))
  return { ok: true, file: indexFile(home), on: onList.length, off: offList.length }
}

export default { REGISTRY, BY_ID, on, list, setEnabled, markUsed, usage, promptIndex, writeIndex }
