/* 标签归一（2026-10-24，主人点头「先 tag 归一」）
 *
 * 病根：94 条记录用了 247 个 tag，172 个只出现一次；同一个东西有七八种写法
 * （记忆/记忆库/记忆系统/记忆架构…），eye_recall 按 tag 过滤和联想时全是哑的。
 *
 * 做法分两层，**旧记录一条不改**：
 *   ① 写入侧：落盘前把明确的漂移组收成一个写法；大小写/空格/连字符不敏感，
 *      同一写法按历史里出现最多的那个拼写走（windows → Windows）。
 *   ② 查询侧：eye_recall({tag}) 对旧 tag 做归一 + 前后缀（差 ≤2 字）匹配，
 *      所以查「记忆」能把 记忆库/记忆系统/会话记忆 一起捞出来。
 *
 * 为什么不做通用子串合并：`记忆之问`会被吞成`记忆`、`dsh-im`会被吞成`DSH`。
 * 专名和泛称混在一起，越归越糊。只收确定是同一个东西的漂移组。
 *
 * 回滚：remember() 里换回原来的 split + Set 即可；本文件不碰任何历史数据。
 */

const key = (t) => String(t ?? '').trim().toLowerCase().replace(/[\s_\-]+/g, '')

/** 明确的漂移组：左边归一到右边。键会过 key()（小写、去空格/下划线/连字符）。 */
const SYNONYMS = new Map(Object.entries({
  // 记忆一系（同一条记忆的几种叫法）
  记忆库: '记忆', 记忆系统: '记忆', 记忆架构: '记忆', 记忆断层: '记忆',
  会话记忆: '记忆', 被动记忆: '记忆',
  // 评论一系
  评论区: '评论', 写评论: '评论', 图片评论: '评论', 评论配图: '评论',
  // 其余确定的同义
  看视频: '视频',
  素材库: '素材',
  主人交代: '主人', 主人指令: '主人',
  插件安全: '安全',
  bilibili: 'B站',
  feishu: '飞书',
  github: 'GitHub',
}).map(([k, v]) => [key(k), v]))

/** 专名固定大小写（历史里可能只写过小写，写回时仍用正式拼写）。 */
const DISPLAY = new Map(Object.entries({
  windows: 'Windows', ssh: 'SSH', dsh: 'DSH', ai: 'AI', api: 'API',
  comfyui: 'ComfyUI', hindsight: 'Hindsight', macos: 'macOS', github: 'GitHub',
}).map(([k, v]) => [key(k), v]))

/** 从历史记录建索引：归一 key → { count, spellings: Map<原写法, 次数> }。 */
export function buildTagIndex(records = []) {
  const byKey = new Map()
  for (const r of records) {
    for (const raw of r.tags || []) {
      const t = String(raw || '').trim()
      if (!t) continue
      const k = key(t)
      const e = byKey.get(k) || { count: 0, spellings: new Map() }
      e.count++
      e.spellings.set(t, (e.spellings.get(t) || 0) + 1)
      byKey.set(k, e)
    }
  }
  return byKey
}

/** 同频时优先带大写的拼写（Windows / SSH / DSH），否则用出现最多的。 */
function pickSpelling(spellings) {
  let best = ''
  let bestN = -1
  let bestUpper = false
  for (const [sp, n] of spellings) {
    const upper = /[A-Z]/.test(sp)
    if (n > bestN || (n === bestN && upper && !bestUpper)) {
      best = sp
      bestN = n
      bestUpper = upper
    }
  }
  return best
}

export function normalizeTag(tag, index = null) {
  const raw = String(tag ?? '').trim()
  if (!raw) return ''
  const syn = SYNONYMS.get(key(raw))
  const base = syn
    ? (index?.get(key(syn)) ? pickSpelling(index.get(key(syn)).spellings) : syn)
    : (index?.get(key(raw)) ? pickSpelling(index.get(key(raw)).spellings) : raw)
  return DISPLAY.get(key(base)) || base
}

/** 归一 + 去重 + 最多 8 个；index 用 buildTagIndex(memoryRecords()) 建一次。 */
export function normalizeTags(tags, index = null) {
  const arr = Array.isArray(tags) ? tags : String(tags || '').split(/[,，\s]+/)
  const out = []
  for (const t of arr) {
    const n = normalizeTag(t, index)
    if (n && !out.includes(n)) out.push(n)
  }
  return out.slice(0, 8)
}

/** 给返回值看的「替掉了什么」，只报真的变了的。 */
export function tagNotes(tags, index = null) {
  const arr = Array.isArray(tags) ? tags : String(tags || '').split(/[,，\s]+/)
  const notes = []
  for (const t of arr) {
    const raw = String(t ?? '').trim()
    if (!raw) continue
    const n = normalizeTag(raw, index)
    if (n && n !== raw) notes.push(`${raw}→${n}`)
  }
  return [...new Set(notes)]
}

/** 给查询侧用：只做大小写/空格/连字符归一，不查同义词表。 */
export { key as tagKey }
