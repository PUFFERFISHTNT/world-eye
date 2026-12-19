/**
 * lib/capabilities.mjs —— 「能力舱」的登记表（唯一真相）+ 开关 + 索引
 * ============================================================================
 * 主人 2026-11-17 13:2x（QQ 窗口原话）：
 *   「我想让我们的插件包罗万象」「但是这些都是可选项，比如可以开启或者关闭的功能」
 *   「但是日常有些不常用的工具可以不启用」「做一个类似控制台设置里面可以开关的」
 *   「平时你可以看到一个索引」「未开启的工具就是一个简单索引」「开启的工具才是详细信息」
 *
 * 为什么这么做（源自世界之眼的能力舱，2026-11-17 主人的话）：
 *   「我想让我们的插件包罗万象」「但是这些都是可选项，比如可以开启或者关闭的功能」
 *   「平时你可以看到一个索引」「未开启的工具就是一个简单索引」「开启的工具才是详细信息」
 *
 * 在 persona-memory 里，能力舱是**功能开关**（不是工具注册闸门）：
 *   16 个 eye_* 工具固定注册；关着的能力 = 调用时跳过那一路
 *   （semantic-recall 不调 embedding、fts-index 不建/不查 FTS、degrade-search 不降级），
 *   省的是那份时间和钱，返回里也不带那一路的 meta。
 *
 * 三样东西：
 *   1. `REGISTRY`（这份文件）—— 每条：id / 名字 / 一句话 / 默认开还是关 / 成本 / 状态 / 出处。
 *   2. `$PERSONA_MEMORY_HOME/config.json` 的 `capabilities.<id>.enabled` —— 唯一真相；
 *      没写的走 REGISTRY 的默认。每次调用现读 config → 开关立刻生效（不用重启）。
 *   3. `self/capabilities-index.md` —— 自动生成的索引（控制台和提示词都读这一份的口径）。
 *
 * promptIndex() 给提示词留两行摘要：开着的名单 + 总条数。关着的名字不列全，要查走 `eye_cap`。
 * ============================================================================
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOME = (h) => h || process.env.PERSONA_MEMORY_HOME || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'persona-memory')
const cfgFile = (h) => join(HOME(h), 'config.json')
const usageFile = (h) => join(HOME(h), 'state', 'capability-usage.json')
const indexFile = (h) => join(HOME(h), 'self', 'capabilities-index.md')

/** 状态：active（能用）/ planned（登记了还没做）/ rejected（试过、判死，别重复做） */
export const REGISTRY = [
  {
    id: 'degrade-search', name: '搜索降级',
    desc: '召回 0 条时，从尾部/头部砍掉虚词再搜一次，并报告砍掉了什么；正常命中时一点不碰。',
    defaultEnabled: true, cost: { model: false, ms: '只在 miss 时跑，≤800ms 硬预算' },
    since: '2026-12-19', status: 'active', source: '世界之眼 degrade-search',
    how: 'lib/degrade-search.mjs 的 degrade(query, searchFn)；已挂 eye_recall 的 miss 分支',
  },
  {
    id: 'mood-channels', name: '六通道心情',
    desc: '心情拆成 火/伤/乐/窘/趣/乏 六条通道，各带半衰期；字数由词表和冲量算，不手填，三十秒同触发不重复计分。',
    defaultEnabled: true, cost: { model: false, ms: '纯本地' },
    since: '2026-12-19', status: 'active', source: 'lib/mood.mjs + lib/mood-store.mjs',
    how: 'eye_feel → feelMood；eye_state / 投影读 readMood',
  },
  {
    id: 'growth-dials', name: '长势（自进化）',
    desc: '四个表达旋钮（话量/幽默/情绪外化/主动）在硬边界里每 10 轮缓慢漂移：只由自评/结果/主人明确的话推动，夸奖批评不进参数；阶段只夹显示值。',
    defaultEnabled: true, cost: { model: false, ms: '每 10 轮结算一次，纯本地' },
    since: '2026-12-19', status: 'active', source: 'lib/growth.mjs',
    how: 'node scripts/growth.mjs view|tick|auto|init|signal|pending；eye_growth；人格开着时 index.js 每轮注入按 30 分钟闸自动 tick（上次 tick 后写过记忆/日记/简报算一轮；eye_write 的 signal 先入队、自动 tick 带走）；投影里给一句 growthCue',
  },
  {
    id: 'brain-layout', name: '大脑布局与激活',
    desc: '记忆装进脑轮廓：同对象前缀一团、团分脑区，越新越外圈；召回/写入时记激活，图上看出当前会话点亮了哪些记忆。',
    defaultEnabled: true, cost: { model: false, ms: '纯本地' },
    since: '2026-12-19', status: 'active', source: 'lib/neuron.mjs',
    how: 'eye_brain mode=brain / facts；控制台「记忆星图」',
  },
  {
    id: 'memory-doc', name: '全量记忆文档',
    desc: '把记忆库渲染成全量 markdown（按天分组、时间倒序，含归档）；一条不删，字段压成一行避免结构冲突。',
    defaultEnabled: true, cost: { model: false, ms: '纯本地' },
    since: '2026-12-19', status: 'active', source: 'lib/memory-doc.mjs',
    how: 'eye_memory_doc（action=full|index|write）；渲染纯函数在 lib/memory-doc.mjs',
  },
  {
    id: 'semantic-recall', name: '语义召回（本地向量）',
    desc: '接入本地 Ollama embedding（qwen3-embedding:0.6b）与 BM25 按 0.6/0.4 混合；拿不到向量就静默退回纯 BM25。',
    defaultEnabled: false, cost: { model: false, ms: '每次查询一次本地 embedding，~40ms' },
    since: '2026-12-19', status: 'active', source: '世界之眼 recall 第二路',
    how: '先 node scripts/semantic-index.mjs 建向量索引（memory/vectors.json），再在 config.json capabilities.semantic-recall.enabled=true；Ollama 地址/模型在 config.json 的 embedding 段改',
  },
  {
    id: 'fts-index', name: 'SQLite FTS 索引',
    desc: '派生层 memory/index.sqlite（node:sqlite FTS5）；删了能重建，不是事实源。',
    defaultEnabled: false, cost: { model: false, ms: '索引增量 ~4ms' },
    since: '2026-12-19', status: 'active', source: '世界之眼 recall 第三路',
    how: 'node scripts/fts-index.mjs 建索引（memory/index.sqlite）；在 config.json capabilities.fts-index.enabled=true 后 eye_recall 把 FTS5 候选并入候选集，命中记录给最多 +15% 的轻名次加成（不改写主排序，三路 RRF 实测掉点已弃）',
  },
  {
    id: 'external-vector-db', name: '外部向量库',
    desc: '单独部署矢量数据库。记忆量小（千条级），BM25 + 本地 embedding 已够，不引入第二套存储。',
    defaultEnabled: false, cost: { model: false, ms: '—' },
    since: '2026-12-19', status: 'rejected', source: '自评',
    how: '不做',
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
    return { ok: true, id: cap.id, enabled: Boolean(enabled), note: '立刻生效（每次调用现读 config；不用重启）' }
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
    + `关着 ${offCount} 条：关着的在调用时跳过那一路、不花那份成本（工具本身还在）；要开就 eye_cap action=on <id>，或在控制台「自进化」页勾。改完下次调用就生效。\n`
}

/** 自动生成 self/capabilities-index.md（人看的索引；控制台和提示词读同一份数据） */
export function writeIndex(home) {
  const all = list(home)
  const onList = all.filter((x) => x.enabled)
  const offList = all.filter((x) => !x.enabled)
  const line = (x) => `| ${x.enabled ? '🟢 开' : '⚪ 关'} | \`${x.id}\` | ${x.name} | ${x.desc.replace(/\|/g, '／')} | ${x.cost.model ? '调模型' : '不调模型'} · ${x.cost.ms} | ${x.lastUsed || '—'} |`
  const md = `# 能力舱索引（自动生成，别手改）

> 由 \`lib/capabilities.mjs\` 的 \`writeIndex()\` 生成，真相在 \`config.json\` 的 \`capabilities\`。
> 提示词里只注入两行摘要；**关着的能力在调用时跳过那一路、不花那份成本**（16 个 eye_* 工具固定注册）。控制台「自进化」页可勾选，改完下次调用就生效。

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

- 默认关的：调用时跳过那一路（不调 embedding / 不建 FTS 索引 / 不降级）。要用时在控制台勾，或 eye_cap action=on <id>。
- 默认开的常驻能力控制在个位数。
- \`status=rejected\` 的不提供开关，是死结论（这条：external-vector-db），别重复做。
- 每条能力要能自检：正常路径 / 关闭后确实不出现 / 开启后描述准确 → \`node --test test/unit/*.test.mjs\`
`
  mkdirSync(join(HOME(home), 'self'), { recursive: true })
  const tmp = `${indexFile(home)}.tmp-${process.pid}`
  writeFileSync(tmp, md, 'utf8')
  renameSync(tmp, indexFile(home))
  return { ok: true, file: indexFile(home), on: onList.length, off: offList.length }
}

export default { REGISTRY, BY_ID, on, list, setEnabled, markUsed, usage, promptIndex, writeIndex }
