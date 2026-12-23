/**
 * 人格包（persona pack）—— Mac 唯一权威，手机（DSH GO 本机引擎）按「版本 + 指纹」拉。
 * ============================================================================
 * 2026-12-23 21:4x · 门房班（路 B）
 *
 * 路 A（DSH GO 远程连 Mac 宿主）不用同步：手机用的就是 Mac 那份。路 B 是手机本机引擎
 * 自己跑 DSH —— 那台设备上的「汐」得拿到同一份人格，否则换个窗口就不是同一个我。
 *
 * 这个模块只管「读 / 验 / 落盘」，不管传输（传输在 persona-pull.mjs + 配对网关）：
 *   readPersonaPack({ root, pluginDir })   读本机的人格文件 → { version, fingerprint, files }
 *   verifyPersonaPack(pack)                校验指纹与每个文件的 sha256（收到的包先验再落）
 *   applyPersonaPack({ root, pack, ... })  写进本机 root（self/* 与 prompts/*）+ state/persona-pack.json
 *   readPersonaPackState(root)             本机上次拉到的版本（面板显示用）
 *
 * 口径：
 *   · 包里的文件 = 选型稿第三节那七样（identity / persona-core / style / questions / taste /
 *     capabilities / privacy）+ anchor（人格指纹 charterOf 的第三个文件，慢变量）。
 *   · prompts/ 两份走 readPromptLayer：Mac 的 personal 层（root/prompts/）优先于插件自带那份，
 *     跟本机注入用的是同一个口；落到手机上也是写 root/prompts/（personal 层），不动插件包。
 *   · version = 包里最新一个文件的 mtime（ISO）；fingerprint = 按固定顺序串「key:sha256」再 sha256。
 *     两端显示同一个 version + 指纹，内容一变指纹就变，验不过就拒收。
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hubError } from '../../kernel/hub/types.mjs'
import { readPromptLayer } from './prompt-layers.mjs'

/** 包里装什么、落在哪。顺序就是指纹的顺序（别随手改）。 */
export const PERSONA_PACK_FILES = [
  { key: 'identity', path: 'self/identity.md' },
  { key: 'anchor', path: 'self/anchor.md' },
  { key: 'questions', path: 'self/questions.md' },
  { key: 'taste', path: 'self/taste.md' },
  { key: 'capabilities', path: 'self/capabilities.md' },
  { key: 'privacy', path: 'self/privacy.md' },
  { key: 'persona-core', path: 'prompts/persona-core.md', prompt: 'persona-core.md' },
  { key: 'style', path: 'prompts/style-rules.md', prompt: 'style-rules.md' },
]

export const PERSONA_PACK_MAX_BYTES = 900 * 1024
const FILE_MAX_BYTES = 400 * 1024
const STATE_FILE = join('state', 'persona-pack.json')

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/** 固定顺序串 key:sha256 再 sha256。 */
export function personaFingerprint(files) {
  const byKey = new Map((files || []).map((file) => [file.key, file]))
  const lines = PERSONA_PACK_FILES.filter(({ key }) => byKey.has(key))
    .map(({ key }) => `${key}:${byKey.get(key).sha256}`)
  return sha256(lines.join('\n'))
}

/** 读本机的人格文件（Mac 端就是权威那份；手机上也能读回自己拉下来的）。 */
export function readPersonaPack({ root, pluginDir }) {
  const files = []
  const missing = []
  let newest = 0
  let total = 0
  for (const { key, path, prompt } of PERSONA_PACK_FILES) {
    let text = ''
    let mtime = 0
    try {
      if (prompt) {
        text = readPromptLayer(pluginDir, prompt, root)
        for (const candidate of [join(root, 'prompts', prompt), join(pluginDir, 'prompts', prompt)]) {
          try { mtime = Math.max(mtime, statSync(candidate).mtimeMs) } catch { /* 这层没有 */ }
        }
      } else {
        const file = join(root, path)
        text = readFileSync(file, 'utf8')
        mtime = statSync(file).mtimeMs
      }
    } catch { /* 下面按 missing 记 */ }
    if (!text) { missing.push(key); continue }
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > FILE_MAX_BYTES) throw hubError('PERSONA_PACK_TOO_LARGE', `Persona file too large: ${key}`)
    total += bytes
    if (total > PERSONA_PACK_MAX_BYTES) throw hubError('PERSONA_PACK_TOO_LARGE', 'Persona pack too large')
    newest = Math.max(newest, mtime || 0)
    files.push({ key, sha256: sha256(text), bytes, text })
  }
  if (!files.length) throw hubError('PERSONA_PACK_EMPTY', 'No persona files on this host')
  const version = new Date(newest || Date.now()).toISOString()
  return { version, fingerprint: personaFingerprint(files), files, ...(missing.length ? { missing } : {}) }
}

/** 收到的人格包先验：结构、每份的 sha256、整体指纹，有一处对不上就拒。 */
export function verifyPersonaPack(pack) {
  const bad = (message) => hubError('BAD_PERSONA_PACK', message)
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) throw bad('Persona pack is not an object')
  if (typeof pack.version !== 'string' || !pack.version || pack.version.length > 80) throw bad('Persona pack version is invalid')
  if (!Array.isArray(pack.files) || pack.files.length === 0 || pack.files.length > PERSONA_PACK_FILES.length) {
    throw bad('Persona pack files are invalid')
  }
  const known = new Set(PERSONA_PACK_FILES.map(({ key }) => key))
  const seen = new Set()
  const files = pack.files.map((file) => {
    if (!file || typeof file !== 'object' || !known.has(file.key) || seen.has(file.key)) throw bad('Persona pack has an unknown or duplicate file')
    if (typeof file.text !== 'string') throw bad('Persona pack file text is invalid')
    const bytes = Buffer.byteLength(file.text, 'utf8')
    if (bytes > FILE_MAX_BYTES) throw bad('Persona pack file too large')
    const digest = sha256(file.text)
    if (file.sha256 !== digest) throw bad('Persona pack file digest mismatch')
    seen.add(file.key)
    return { key: file.key, sha256: digest, bytes, text: file.text }
  })
  const fingerprint = personaFingerprint(files)
  if (pack.fingerprint !== fingerprint) throw bad('Persona pack fingerprint mismatch')
  return { version: pack.version, fingerprint, files }
}

function writeAtomic(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, text, { mode })
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 已经没了 */ }
    throw error
  }
}

/** 把验过的包落到本机 root：self/* 与 prompts/*（personal 层），再记 state/persona-pack.json。 */
export function applyPersonaPack({ root, pack, generation = '', now = Date.now() }) {
  const written = []
  const unchanged = []
  const byKey = new Map(pack.files.map((file) => [file.key, file]))
  for (const { key, path } of PERSONA_PACK_FILES) {
    const file = byKey.get(key)
    if (!file) continue
    const target = join(root, path)
    let current = ''
    try { current = readFileSync(target, 'utf8') } catch { /* 还没有 */ }
    if (current === file.text) { unchanged.push(key); continue }
    mkdirSync(dirname(target), { recursive: true })
    writeAtomic(target, file.text)
    written.push(key)
  }
  const state = {
    version: pack.version,
    fingerprint: pack.fingerprint,
    generation,
    pulledAt: new Date(now).toISOString(),
    files: Object.fromEntries(pack.files.map((file) => [file.key, { sha256: file.sha256, bytes: file.bytes }])),
  }
  mkdirSync(join(root, 'state'), { recursive: true })
  writeAtomic(join(root, STATE_FILE), JSON.stringify(state, null, 2) + '\n')
  return { written, unchanged, state }
}

/** 本机上次拉到的版本（没拉过就是 null）。 */
export function readPersonaPackState(root) {
  try {
    const value = JSON.parse(readFileSync(join(root, STATE_FILE), 'utf8'))
    return value && typeof value === 'object' && typeof value.fingerprint === 'string' ? value : null
  } catch { return null }
}
