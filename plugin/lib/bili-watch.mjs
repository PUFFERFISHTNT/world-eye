/**
 * lib/bili-watch.mjs —— 「我刷过 / 看过的 B站视频」账本（世界之眼自己的，不再依赖刷B站插件）
 * ============================================================================
 * 2026-10-29 18:13 主人：「把B站的工具接口功能全部迁移到世界之眼插件里面，然后加一个栏目
 * 可以看抖音和B站你刷过的视频记录。全量替代原来的刷B站插件。做完就可以把刷B站插件关掉了。」
 * 2026-11-01 19:43 又提了一次。
 *
 * 为什么不能继续只写 `~/.dsh/bili-duty/seen.md`：
 *   那张表是**刷B站插件面板**读的，插件一关，那个目录可能就没了/不再更新；
 *   而「我刷过什么」是主人要看的记录，不能挂在别人的插件的寿命上。
 * 所以这里有两层（和 lib/dy-record.mjs 同一个思路）：
 *   ① 机读账本 `~/.dsh/world-eye/bili/seen.jsonl` —— 世界之眼自己写、自己读；
 *   ② 老表 `~/.dsh/bili-duty/seen.md` —— **只读**，有就并进来（历史 500 条不能丢）。
 * 两边按 BV 去重：自己账本优先（有 marks/note），老表补它没有的历史。
 *
 * 三条硬规矩：
 *   · 幂等：同一个 BV 只记一次；重复调用返回 skipped；
 *   · 不抛异常：记账永远不能拖累一次看片；
 *   · 不写别人的目录：老表只在 `lib/bili-record.mjs` 那段兼容逻辑里写（插件还在时给它看），
 *     这个模块不碰 bili-duty / douyin-duty。
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const dutyHome = () => process.env.BILI_DUTY_HOME || join(homedir(), '.dsh', 'bili-duty')
export const watchHome = (opts = {}) => String(
  opts.home || process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye'),
) + '/bili'

const pad = (n) => String(n).padStart(2, '0')
const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const clean = (s, n = 160) => String(s ?? '').replace(/[|\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, n)

const fileOf = (home) => join(home, 'seen.jsonl')

export function readOwn(opts = {}) {
  const file = fileOf(watchHome(opts))
  if (!existsSync(file)) return []
  const out = []
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const j = JSON.parse(t)
        if (j && j.ref) out.push(j)
      } catch { /* 半行/手工改坏的跳过 */ }
    }
  } catch { /* 读不到就当空 */ }
  return out
}

/** 记一条：{ ref|bvid, title, author, note, status, at, marks } */
export function recordWatched(o = {}) {
  try {
    const ref = String(o.ref || o.bvid || '').trim()
    if (!/^BV[0-9A-Za-z]{10}$/.test(ref)) return { ok: false, why: '不是合法的 BV 号：' + ref }
    const home = watchHome(o)
    mkdirSync(home, { recursive: true })
    const existed = readOwn(o).some((r) => String(r.ref) === ref)
    if (existed) return { ok: true, skipped: '已有', file: fileOf(home) }
    const when = o.at ? new Date(o.at) : new Date()
    const at = Number.isNaN(when.getTime()) ? new Date() : when
    const rec = {
      platform: 'bilibili',
      ref,
      title: clean(o.title),
      author: clean(o.author, 60),
      note: clean(o.note, 80),
      status: clean(o.status || '看过', 40),
      at: at.toISOString(),
      day: localDay(at),
      url: `https://www.bilibili.com/video/${ref}`,
      ...(o.marks && typeof o.marks === 'object' ? { marks: o.marks } : {}),
      ...(o.source ? { source: String(o.source) } : {}),
    }
    appendFileSync(fileOf(home), JSON.stringify(rec) + '\n', 'utf8')
    return { ok: true, added: ref, file: fileOf(home) }
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e) }
  }
}

/* ── 老表（刷B站插件的 seen.md）只读解析 ─────────────────────────────────
 * 两张表都认：
 *   `## 看过的视频`               | 日期 | BV | 标题 | UP | 状态 |      （插件每轮写：挑中/跳过…）
 *   `## 汐自己看过的（世界之眼）` | 日期 | BV | 标题 | UP | 状态 |      （eye_open 写：汐看过…）
 * 解析只认表格行，不认围栏/说明文字。
 */
export function readDutyTable(opts = {}) {
  const file = join(dutyHome(), 'seen.md')
  if (!existsSync(file)) return []
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  let section = ''
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (/^##\s+/.test(line)) { section = line.replace(/^##\s+/, ''); continue }
    if (!/^\|/.test(line)) continue
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim())
    if (cells.length < 4) continue
    if (/^日期$/.test(cells[0]) || /^-+$/.test(cells[0])) continue
    const [stamp, ref, title, author, status] = cells
    const bv = /BV[0-9A-Za-z]{10}/.exec(ref || '')?.[0]
    if (!bv) continue
    const d = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/.exec(stamp || '')
    const at = d ? new Date(`${d[1]}T${d[2] || '00:00'}:00`) : null
    out.push({
      platform: 'bilibili', ref: bv, title: clean(title), author: clean(author, 60),
      status: clean(status || '看过', 40), at: at ? at.toISOString() : '',
      day: d ? d[1] : '', url: `https://www.bilibili.com/video/${bv}`,
      section, legacy: true,
    })
  }
  return out
}

/**
 * 最近刷过/看过的（自己账本 + 老表合并，按 BV 去重）。
 * @param {{days?:number, limit?:number, home?:string}} o  days=0 表示全部
 */
export function recent(o = {}) {
  try {
    const days = Math.max(0, Math.min(Number(o.days ?? 30) || 0, 3650))
    const limit = Math.max(1, Math.min(Number(o.limit) || 300, 2000))
    const own = readOwn(o)
    const map = new Map()
    for (const r of readDutyTable(o)) map.set(String(r.ref), { ...r })
    for (const r of own) {
      const k = String(r.ref)
      const prev = map.get(k) || {}
      map.set(k, { ...prev, ...r, status: r.status || prev.status || '看过', legacy: false })
    }
    let items = [...map.values()]
    if (days > 0) {
      const from = Date.now() - days * 86400_000
      items = items.filter((x) => {
        const t = x.at ? Date.parse(x.at) : 0
        return !t || t >= from
      })
    }
    items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || String(b.ref).localeCompare(String(a.ref)))
    const total = items.length
    items = items.slice(0, limit)
    const byDay = new Map()
    for (const it of items) {
      const d = String(it.day || (it.at ? it.at.slice(0, 10) : ''))
      if (!byDay.has(d)) byDay.set(d, [])
      byDay.get(d).push(it)
    }
    return {
      ok: true, platform: 'bilibili', total,
      watched: own.length,
      legacy: items.filter((x) => x.legacy).length,
      days: [...byDay.entries()].map(([day, list]) => ({ day, items: list })),
      items,
      file: fileOf(watchHome(o)),
      legacyFile: join(dutyHome(), 'seen.md'),
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), items: [], days: [], total: 0 }
  }
}

export function stats(o = {}) {
  const own = readOwn(o)
  const legacy = readDutyTable(o)
  return { own: own.length, legacy: legacy.length, file: fileOf(watchHome(o)) }
}
