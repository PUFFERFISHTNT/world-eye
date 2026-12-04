/**
 * pose-lib.mjs · 姿势 / 衣装 / 脸 三份索引的本地检索 + 按需取图
 *
 * 2026-11-20 16:1x 主人：「你把他内化到我们的插件里面」「别装进DSH」「内化进去」。
 * 融合范围：只吸收**索引**（`data/pose/{catalog,costumes,faces}.json`，来自澜姿 Lanpose
 * 对 ai-pose-gallery-zh / COSTUME-DB-01 / AI 模型脸数据库 的整理），图片按需从原始公开图床取，
 * 不搬文件、不引它的运行时、不装它的 DSH 插件。
 *
 * 版权口径（写进片子规矩）：姿势线稿与衣装图著作权归 ギア，上游明确**不得用于商业用途**；
 * 脸部参考是 CC0。所以可以借来做二创，接广告/带货的片子不用这套素材。
 */
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const HOME = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const DIR = join(HOME, 'data', 'pose')

const ORIGINS = {
  pose: 'https://ai-pose-gallery.anhao.app',
  costume: 'https://ai-costume-gallery.pages.dev',
  face: 'https://ai-portrait-gallery.pages.dev',
}

let cache = {}
function load(kind) {
  if (cache[kind]) return cache[kind]
  const file = join(DIR, `${kind === 'pose' ? 'catalog' : kind === 'costume' ? 'costumes' : 'faces'}.json`)
  if (!existsSync(file)) return null
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    cache[kind] = j
    return j
  } catch { return null }
}

const norm = (s) => String(s || '').toLowerCase()

/* 衣装索引的关键词是英文，中文查不到（2026-11-20 实测「帽」返回 0 条）。
   这里只做常用词的小映射，不做翻译器：查不到就退回英文关键词。 */
const ZH_ALIAS = {
  帽: 'hat', 帽子: 'hat', 围裙: 'apron', 裙: 'skirt', 短裙: 'mini skirt', 长裙: 'long skirt',
  风衣: 'coat', 外套: 'coat', 大衣: 'coat', 毛衣: 'sweater', 针织: 'knit', 衬衫: 'shirt',
  女仆: 'maid', 泳装: 'swimsuit', 内衣: 'lingerie', 和服: 'kimono', 汉服: 'hanfu',
  校服: 'uniform', 运动: 'sport', 睡衣: 'pajama', 鞋: 'shoes', 靴: 'boots', 袜: 'socks',
  蓝: 'blue', 白: 'white', 黑: 'black', 红: 'red', 粉: 'pink', 绿: 'green', 黄: 'yellow',
  春: 'spring', 夏: 'summer', 秋: 'autumn', 冬: 'winter',
}
function expandQuery(query) {
  const parts = String(query || '').split(/\s+/).filter(Boolean)
  const out = new Set()
  for (const p of parts) {
    const low = p.toLowerCase()
    if (ZH_ALIAS[low]) { out.add(ZH_ALIAS[low]); continue }
    if (/[\u3400-\u9fff]/.test(p)) {
      const subs = []
      for (const [zh, en] of Object.entries(ZH_ALIAS)) if (p.includes(zh)) subs.push(en)
      if (subs.length) { subs.forEach((x) => out.add(x)); continue }
    }
    out.add(low)
  }
  return [...out]
}

/** 三份索引里按关键词搜；成人向默认不返回 */
export function searchPose({ kind = 'pose', query = '', limit = 12, includeAdult = false } = {}) {
  const q = expandQuery(query)
  const hit = (row, fields) => {
    if (!q.length) return true
    const hay = fields.map((f) => norm(row[f])).join(' ')
    return q.every((t) => hay.includes(t))
  }
  if (kind === 'costume') {
    const j = load('costume')
    if (!j) return { ok: false, error: '衣装索引没同步（data/pose/costumes.json 不在）' }
    let rows = (j.costumes || []).filter((c) => (includeAdult || !c.adult) && hit(c, ['id', 'category', 'label', 'keywords']))
    /* 分类词（春装/女仆…）在索引里叫法不同，英文关键词也未必写全：
       关键词一条都没命中时，退回按「分类名/标签」原文匹配。 */
    if (!rows.length && String(query).trim()) {
      const raw = String(query).trim()
      rows = (j.costumes || []).filter((c) => (includeAdult || !c.adult)
        && [c.category, c.label, c.id, c.keywords].some((v) => String(v || '').toLowerCase().includes(raw.toLowerCase())))
    }
    return {
      ok: true, kind, total: j.total, matched: rows.length,
      rows: rows.slice(0, limit).map((c) => ({ id: c.id, category: c.label || c.category, keywords: c.keywords, thumb: c.thumb })),
      attribution: j.attribution,
    }
  }
  if (kind === 'face') {
    const j = load('face')
    if (!j) return { ok: false, error: '脸部索引没同步（data/pose/faces.json 不在）' }
    const rows = (j.faces || []).filter((f) => hit(f, ['id', 'section', 'hair', 'label', 'keywords']))
    return {
      ok: true, kind, total: j.total, matched: rows.length,
      rows: rows.slice(0, limit).map((f) => ({ id: f.id, section: f.section, hair: f.hair, thumb: f.thumb })),
      attribution: j.attribution,
    }
  }
  const j = load('pose')
  if (!j) return { ok: false, error: '姿势索引没同步（data/pose/catalog.json 不在）' }
  const rows = (j.poses || []).filter((p) => (includeAdult || !p.adult) && hit(p, ['id', 'code', 'category', 'name', 'system']))
  return {
    ok: true, kind: 'pose', total: j.poseCount, views: j.viewCount, matched: rows.length,
    rows: rows.slice(0, limit).map((p) => ({
      id: p.id, name: p.name, category: p.category, system: p.system, people: p.people,
      views: (p.views || []).map((v) => `${v.angleId}:${v.id}`).slice(0, 6),
    })),
    attribution: j.attribution,
  }
}

/** 把某一张参考图落到本地，返回绝对路径（给 read_image / ComfyUI 用） */
export async function fetchRef({ kind = 'pose', id = '', size = 'thumb' } = {}) {
  const rel = resolveRelPath(kind, id, size)
  if (!rel) return { ok: false, error: `找不到这一项：${kind}/${id}` }
  const url = `${ORIGINS[kind]}/${rel}`
  const outDir = join(HOME, 'data', 'pose', 'refs')
  const ext = rel.split('.').pop()
  const out = join(outDir, `${kind}-${String(id).replace(/[^\w.-]/g, '_')}.${ext}`)
  try {
    mkdirSync(outDir, { recursive: true })
    if (!existsSync(out)) {
      const r = await fetch(url, { signal: AbortSignal.timeout(25000) })
      if (!r.ok) return { ok: false, error: `图床返回 ${r.status}（${url}）` }
      const buf = Buffer.from(await r.arrayBuffer())
      if (buf.byteLength < 64) return { ok: false, error: '图太小，可能不是图' }
      writeFileSync(out, buf)
    }
    return { ok: true, path: out, url, bytes: existsSync(out) ? readFileSync(out).byteLength : 0, note: '用 read_image 看它；ComfyUI 的 LoadImage 也可以直接读这个路径' }
  } catch (e) {
    return { ok: false, error: `取图失败：${e?.message || e}`, url }
  }
}

function resolveRelPath(kind, id, size) {
  if (kind === 'costume') {
    const j = load('costume'); if (!j) return ''
    const c = (j.costumes || []).find((x) => x.id === id)
    if (!c) return ''
    return size === 'full' ? (c.full || c.preview) : size === 'preview' ? (c.preview || c.thumb) : (c.thumb || c.preview)
  }
  if (kind === 'face') {
    const j = load('face'); if (!j) return ''
    const f = (j.faces || []).find((x) => x.id === id)
    if (!f) return ''
    return size === 'full' ? (f.full || f.thumb) : f.thumb
  }
  const j = load('pose'); if (!j) return ''
  // id 可以是整组（full_single_P001）也可以是某个视角（full_single_P001_front）
  for (const p of j.poses || []) {
    const v = (p.views || []).find((x) => x.id === id)
    if (v) return size === 'full' ? v.full : v.thumb
    if (p.id === id && (p.views || [])[0]) return size === 'full' ? p.views[0].full : p.views[0].thumb
  }
  return ''
}

/** 索引概况（工具里报一句就够） */
export function poseIndexStatus() {
  const out = {}
  for (const k of ['pose', 'costume', 'face']) {
    const j = load(k)
    out[k] = j ? { ok: true, total: j.poseCount || j.total || (j.faces || []).length } : { ok: false }
  }
  return out
}
