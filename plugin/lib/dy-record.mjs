/**
 * lib/dy-record.mjs —— 统一「我看过的」账本（三平台：bilibili / douyin / web）
 * ============================================================================
 * 契约 docs/douyin-integration.md §5。为什么不能照抄 lib/bili-record.mjs：
 *   B站 那张表（`~/.dsh/bili-duty/seen.md`）是**刷B站插件面板**读的，抖音没有那个面板；
 *   而且它只认 11 位 BV 号，抖音的视频 id 是 19 位数字、网页是任意 URL。
 * 所以这里做两层：
 *
 *   ① 人看的那份：`<douyin 家>/seen.md` —— 表头跟 B站 面板**一模一样**
 *      （`| 日期 | 视频id | 标题 | 作者 | 状态 |`），主人两边看到的形状一致；
 *   ② 机读那份：`<douyin 家>/seen.jsonl` —— 一行一条 JSON，**跨平台都往这儿写**，
 *      这样「我今天看了什么」一句话答得出来（`watchedRecent` 就是读它）。
 *
 * 三条硬规矩（都是踩过的）：
 *   · **幂等**：同一个 (platform, ref) 只记一次 —— 醒来那轮和 open 那轮可能同时撞上同一条；
 *   · **不谎报**：`open()` 那边只有真拿到东西（标题/转写/详情任一）才调这里；
 *   · **不往 `~/.dsh/douyin-duty/` 写**（2026-10-29 契约原话）：那是刷抖音插件另一个账号的
 *     面板，两个进程同时 append 会把表格插断。只写世界之眼自己的家。
 *
 * B站 的行也不重复造表：`platform:'bilibili'` 只进这边的跨平台账本，**不碰** bili-duty 面板
 * —— 那张表归 lib/bili-record.mjs 管（2026-10-29 主人硬约束第 6 条：不许往 ~/.dsh/bili-duty、
 * `~/.dsh/douyin-duty` 写任何东西；本模块除了 douyin 家，别的目录一个字节都不写）。
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 人看的表头 —— 和刷B站面板同款，换个平台也认得出来 */
export const TABLE_HEAD = [
  '| 日期 | 视频id | 标题 | 作者 | 状态 |',
  '| --- | --- | --- | --- | --- |',
]

/**
 * 抖音的家（契约 §2）：`~/.dsh/world-eye/douyin/`。
 * 覆盖顺序：调用方传的 home → `DOUYIN_HOME` → `DSH_HOME|~/.dsh` 下面。
 * （配置里的 `douyin.home` 由桥传进来，记账模块自己不去读 world-eye 的 config.json ——
 *   它是纯函数模块，能单独跑，selftest 才不会去碰真配置。）
 */
export function douyinHome(opts = {}) {
  const direct = String(opts.home || process.env.DOUYIN_HOME || process.env.DSH_DOUYIN_HOME || '').trim()
  if (direct) return direct
  const base = String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  return join(base, 'world-eye', 'douyin')
}

const pad = (n) => String(n).padStart(2, '0')
const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const localTime = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`

/** 表格里不许出现竖线/换行，否则整张表会错列 */
const clean = (s, n = 120) => String(s ?? '')
  .replace(/[|\r\n\t]+/g, ' ')
  .replace(/\s{2,}/g, ' ')
  .trim()
  .slice(0, n)

export const PLATFORMS = new Set(['bilibili', 'douyin', 'web'])

/** 三平台各自的链接形状（`watchedRecent` 返回里要用，模型点得开） */
export function urlOf(platform, ref) {
  const id = String(ref || '').trim()
  if (!id) return ''
  if (/^https?:\/\//i.test(id)) return id
  if (platform === 'bilibili') return `https://www.bilibili.com/video/${id}`
  if (platform === 'douyin') return `https://www.douyin.com/video/${id}`
  return ''
}

const files = (home) => ({
  md: join(home, 'seen.md'),
  jsonl: join(home, 'seen.jsonl'),
})

/** 读机读账本：坏行跳过，绝不因为一行脏数据整份作废 */
export function readRecords(home = douyinHome()) {
  const { jsonl } = files(home)
  if (!existsSync(jsonl)) return []
  const out = []
  let text = ''
  try { text = readFileSync(jsonl, 'utf8') } catch { return [] }
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      const j = JSON.parse(t)
      if (j && typeof j === 'object' && j.ref) out.push(j)
    } catch { /* 半行 / 手工改坏的，跳过 */ }
  }
  return out
}

/** 原子写（tmp + rename）：同一个进程里的另一个会话可能正在读 */
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

/** 往 seen.md 的表格末尾插一行；文件/表头没有就补出来 */
function appendMdRow(file, row) {
  if (!existsSync(file)) {
    writeFileSync(file, `# 抖音我看过的（世界之眼）\n\n${TABLE_HEAD.join('\n')}\n${row}\n`, 'utf8')
    return { fresh: true }
  }
  const lines = readFileSync(file, 'utf8').split('\n')
  let lastRow = -1
  for (let i = 0; i < lines.length; i++) if (lines[i].trim().startsWith('|')) lastRow = i
  if (lastRow < 0) {
    // 文件在但没有表格（可能被人清过）：补一份表头再插
    const tail = lines.join('\n').replace(/\s*$/, '')
    writeFileSync(file, `${tail}\n\n${TABLE_HEAD.join('\n')}\n${row}\n`, 'utf8')
    return { fresh: true }
  }
  lines.splice(lastRow + 1, 0, row)
  writeFileSync(file, lines.join('\n'), 'utf8')
  return { fresh: false }
}

/**
 * 记一条「我看过的」。
 * @param {object} o
 * @param {'douyin'|'bilibili'|'web'} o.platform
 * @param {string} o.ref       视频 id / URL（幂等的键）
 * @param {string} o.title
 * @param {string} o.author
 * @param {string} o.note      一句话：「为什么点开 / 看了什么」
 * @param {number|string} o.at 时间（毫秒或 ISO），默认现在
 * @param {object} o.marks     看过什么证据：{transcript:true, frames:3}，照原样存
 * @param {string} o.home      家目录（不传就按 douyinHome() 算）
 * @returns {{ok:boolean, added?:string, file?:string, skipped?:string, why?:string}}
 */
export function recordWatched(o = {}) {
  try {
    const platform = String(o.platform || 'douyin').trim() || 'douyin'
    if (!PLATFORMS.has(platform)) return { ok: false, why: `不认识的平台：${platform}` }
    const ref = String(o.ref || '').trim()
    if (!ref) return { ok: false, why: 'ref 是空的（没有 id 就不许记「看过」）' }
    const home = douyinHome(o)
    try { mkdirSync(home, { recursive: true }) } catch { /* 建不了下面会报 */ }
    const f = files(home)
    const when = o.at ? new Date(o.at) : new Date()
    const at = Number.isNaN(when.getTime()) ? new Date() : when

    // ① 幂等：机读账本里有这条就到此为止（md 那边也不重复插行）
    const exists = readRecords(home).some((r) => String(r.platform) === platform && String(r.ref) === ref)
    if (exists) return { ok: true, skipped: '已有', file: f.jsonl }

    const title = clean(o.title || '', 120)
    const author = clean(o.author || '', 40)
    const note = clean(o.note || '', 60)
    const rec = {
      platform,
      ref,
      title,
      author,
      note,
      at: at.toISOString(),
      day: localDay(at),
      url: String(o.url || '') || urlOf(platform, ref),
      /* 2026-11-01 20:2x 世界之眼：记下封面地址（只是 URL，不是图片本体；控制台按需加载）。
       * 不存的话「刷过的视频」里别人的片子永远是空图 —— 抖音没有便宜的按 id 取封面接口。 */
      ...(o.cover ? { cover: String(o.cover).slice(0, 800) } : {}),
      ...(o.marks && typeof o.marks === 'object' ? { marks: o.marks } : {}),
    }
    appendFileSync(f.jsonl, JSON.stringify(rec) + '\n', 'utf8')

    // ② 人看的那张表：只收抖音的行。
    //    为什么：seen.md 的 id 列是「视频id」，B站 的行留在刷B站面板里（见文件头）；
    //    如果两边都写，主人会看到两张不一样但都叫「看过的」的表，反而不知道信哪个。
    let mdFile = ''
    if (platform === 'douyin') {
      const state = note ? `我看了（${note}）` : '我看了'
      const row = `| ${localDay(at)} ${localTime(at)} | ${clean(ref, 40)} | ${title || clean(ref, 40)} | ${author} | ${state} |`
      const before = existsSync(f.md) ? readFileSync(f.md, 'utf8') : ''
      // 同一个 id 已经在这张表里出现过就不再插（JSON 那份可能被清理过，md 这份是长期给人看的）
      if (!before.includes(clean(ref, 40))) {
        try { appendMdRow(f.md, row) } catch { /* 表写不进去不影响机读那份 */ }
      }
      mdFile = f.md
    }
    // platform === 'bilibili'：只留在跨平台机读账本里，bili-duty 那张表由 lib/bili-record.mjs 负责写
    // （2026-10-29 主人硬约束第 6 条：这个模块不往别人的家写东西）
    return { ok: true, added: ref, file: f.jsonl, ...(mdFile ? { md: mdFile } : {}) }
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e) }
  }
}

/**
 * 「最近 N 天我看过什么」—— 按天分组，跨平台一起数。
 * @param {object} o
 * @param {number} o.days     看最近几天（含今天），默认 7
 * @param {string} o.platform 只看某个平台，'' = 全部
 * @param {string} o.home
 * @returns {{ok:boolean, days:Array, total:number, byPlatform:object, file?:string}}
 */
export function watchedRecent(o = {}) {
  try {
    const home = douyinHome(o)
    const days = Math.max(1, Math.min(Number(o.days) || 7, 365))
    const want = String(o.platform || '').trim()
    const now = new Date()
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1))
    const fromKey = localDay(from)
    const rows = readRecords(home).filter((r) => {
      if (want && String(r.platform) !== want) return false
      const d = String(r.day || (r.at ? localDay(new Date(r.at)) : ''))
      return d >= fromKey
    })
    const byDay = new Map()
    const byPlatform = { bilibili: 0, douyin: 0, web: 0 }
    for (const r of rows) {
      const day = String(r.day || localDay(new Date(r.at || Date.now())))
      if (!byDay.has(day)) byDay.set(day, [])
      byDay.get(day).push({
        platform: String(r.platform || ''),
        ref: String(r.ref || ''),
        title: String(r.title || ''),
        author: String(r.author || ''),
        note: String(r.note || ''),
        at: String(r.at || ''),
        url: String(r.url || '') || urlOf(r.platform, r.ref),
        ...(r.marks ? { marks: r.marks } : {}),
        /* 原视频没了（删了/转私密）：控制台卡片上标「已删」，别再挂个空封面转圈 */
        ...(r.gone ? { gone: true, goneWhy: String(r.goneWhy || '') } : {}),
      })
      const p = String(r.platform || '')
      if (p in byPlatform) byPlatform[p] += 1
      else byPlatform[p] = (byPlatform[p] || 0) + 1
    }
    const outDays = [...byDay.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([day, items]) => ({ day, items: items.sort((a, b) => (a.at < b.at ? 1 : -1)) }))
    return { ok: true, days: outDays, total: rows.length, byPlatform, file: files(home).jsonl }
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e), days: [], total: 0, byPlatform: { bilibili: 0, douyin: 0, web: 0 } }
  }
}

/** 这台机器上有没有「刷抖音插件」（~/.dsh/douyin-duty/）—— 有就说明那边另有一份面板，别去写它 */
export function hasOtherDouyinPanel() {
  try { return existsSync(join(homedir(), '.dsh', 'douyin-duty')) } catch { return false }
}