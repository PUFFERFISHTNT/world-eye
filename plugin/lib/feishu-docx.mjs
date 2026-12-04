/**
 * 飞书云文档（docx）内化层 —— world-eye 自己的云文档手脚。
 *
 * 2026-11-20 主人定：
 *   「外面的那个飞书云文档插件是连着一个我的github仓库的。做成依赖的形式」
 *   「内化到world eye插件」「然后就可以把这个插件在dsh里面关闭了」
 *   「飞书云文档插件里面有攻略等等，要一起放进来，写飞书云文档之前要看」
 *
 * 所以：
 *   · 代码源仍是 github.com/PUFFERFISHTNT/dsh-feishu-docx，但只作为 **world-eye 的依赖**（library）加载，
 *     不再由 DSH 单独注册插件（profile 里已移除 bundle）；
 *   · 攻略（README §5 / NOTE_WORKFLOW_PROMPT / WORKFLOW_LESSONS）搬进 docs/feishu-docx/，
 *     `eye_feishu action=guides` 会给出路径和检查单 —— 写文档之前先读；
 *   · 建文档默认落「我的空间/世界之眼」文件夹，**只有显式给 group/parent 才进 wiki**；
 *   · 建完默认邀请主人主账号为管理员（full_access + 转移所有者），结果如实返回。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HOME = () => process.env.HOME || homedir()
// 插件根目录跟着模块自己走（Windows/别的安装路径也不会指错）
const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const PLUGINS_DIR = dirname(PLUGIN_DIR)

/** 攻略目录（写文档前必读这几份） */
export const guideDir = () => join(PLUGIN_DIR, 'docs', 'feishu-docx')

/** 给 eye_feishu 的「写之前先看」检查单 */
export function guides() {
  const dir = guideDir()
  const mustRead = [
    { file: join(dir, '00-先读这个.md'), why: '两条硬规矩：主账号必须是管理；新文档默认进我的空间，不进 wiki' },
    { file: join(dir, 'NOTE_WORKFLOW_PROMPT.md'), why: '五步工作流 + 每步检查项（写笔记/长文档必看）' },
    { file: join(dir, 'README.md'), why: '富文本全部规则在 §5：单 $ 公式、表格竖线、色块、目录块、图片排版' },
    { file: join(dir, 'WORKFLOW_LESSONS.md'), why: '踩坑清单（20+ 条），写之前扫一眼' },
  ]
  return {
    dir,
    mustRead,
    checklist: [
      '攻略三份读了吗（00-先读这个 / NOTE_WORKFLOW_PROMPT / WORKFLOW_LESSONS）？',
      '公式是不是只用单 $...$，没有 $$？',
      '标题/目录块/表格竖线/色块是否按 README §5 写？',
      '这篇是不是默认落在「我的空间」？只有显式给 group/parent 才进 wiki。',
      '建完是否确认主人主账号被邀请成管理员（full_access + 转移所有者）并如实报结果？',
    ],
    sourceRepo: 'github.com/PUFFERFISHTNT/dsh-feishu-docx',
  }
}

/* ── 加载依赖（library 形态）────────────────────────────────────────────
   顺序：world-eye 自己的 node_modules（package.json 依赖）→ 插件目录源码
   → profile node_modules → 老 vendor 副本（归档前兼容）。
   绝不 import 到一半就执行 CLI：feishu_docx.mjs 的 main 只在「直接运行」时才跑。 */
const candidates = () => [
  join(PLUGIN_DIR, 'node_modules', 'dsh-feishu-docx', 'feishu_docx.mjs'),
  join(PLUGINS_DIR, 'dsh-feishu-docx', 'feishu_docx.mjs'),
  join(HOME(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-feishu-docx', 'feishu_docx.mjs'),
  join(HOME(), '.dsh', 'profiles', 'desktop', '.vendor-plugins', 'dsh-feishu-docx', 'feishu_docx.mjs'),
]

let _mod = null
let _path = ''

/** 每次用之前把 ~/.config/feishu-docx/.env 重读进 process.env。
 *  原因（2026-11-20）：`feishu-app.mjs use alt2` 只改文件；本进程的 process.env 是启动时读的旧值，
 *  不重读就会出现「切过去了，但建文档还在用主档凭证 / 邀的还是主档 openid」。 */
export function refreshEnv() {
  try {
    const file = join(HOME(), '.config', 'feishu-docx', '.env')
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const s = line.trim()
      if (!s || s.startsWith('#') || !s.includes('=')) continue
      const i = s.indexOf('=')
      const k = s.slice(0, i).trim()
      if (k) process.env[k] = s.slice(i + 1).trim()
    }
    return true
  } catch { return false }
}
/** 懒加载 dsh-feishu-docx 模块；找不到就抛一条能看懂的话 */
export async function docx() {
  refreshEnv()
  if (_mod) return _mod
  const tried = []
  for (const p of candidates()) {
    if (!existsSync(p)) { tried.push(`${p}（不存在）`); continue }
    try {
      _mod = await import(pathToFileURL(p).href)
      _path = p
      return _mod
    } catch (e) {
      tried.push(`${p}（${String(e?.message || e).slice(0, 120)}）`)
    }
  }
  throw new Error(`找不到 dsh-feishu-docx 模块。先看 docs/feishu-docx/00-先读这个.md 的安装节；试过：\n${tried.join('\n')}`)
}

export const modulePath = () => _path

/* ── 建文档（默认我的空间，不进 wiki）────────────────────────────────── */
/**
 * @param {object} p
 * @param {string} p.title 标题（必填）
 * @param {string} [p.folder] 文件夹 token；不给就落在「我的空间」
 * @returns {Promise<{ok:boolean, documentId?:string, url?:string, title?:string, grant?:object, error?:string}>}
 */
export async function createDoc({ title = '', folder = '', grant = true } = {}) {
  const t = String(title || '').trim()
  if (!t) return { ok: false, error: '给个标题' }
  let m
  try { m = await docx() } catch (e) { return { ok: false, error: String(e?.message || e) } }
  try {
    // grant=true 时依赖库会在建完后自动「邀请主账号为管理 + 转移所有者」，
    // 并把逐人结果放在 doc.grant —— 上层用这份结果如实报，别再重复邀一遍（重复会回 1063003/1063002）。
    const doc = await m.createDocument(t, folder || undefined, { grant: grant !== false })
    const id = doc?.document_id || doc?.id || doc?.token || ''
    if (!id) return { ok: false, error: `建了但没拿到 document_id：${JSON.stringify(doc).slice(0, 300)}` }
    return { ok: true, documentId: id, title: t, url: m.docUrl?.(id) || '', grant: doc?.grant || null, raw: doc }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/* ── 写正文（markdown → 富文本；图片/表格/目录块都认）────────────────── */
/** 追加写入；返回 {ok, wrote}（wrote=0 视为失败，别当同步成功） */
export async function writeMarkdown(docId, md) {
  if (!docId) return { ok: false, error: '缺 documentId' }
  if (!String(md || '').trim()) return { ok: false, error: '正文是空的，不写' }
  let m
  try { m = await docx() } catch (e) { return { ok: false, error: String(e?.message || e) } }
  try {
    const wrote = await m.appendMarkdown(docId, String(md))
    const n = typeof wrote === 'number' ? wrote : null
    return { ok: n !== 0, wrote: n, error: n === 0 ? '写入 0 个文本块' : '' }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 读文档信息（标题/版本等） */
export async function docInfo(docId) {
  let m
  try { m = await docx() } catch (e) { return { ok: false, error: String(e?.message || e) } }
  try { return { ok: true, ...(await m.docInfo(docId)) } } catch (e) { return { ok: false, error: String(e?.message || e) } }
}
