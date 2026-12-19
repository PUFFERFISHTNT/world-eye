// lib/context.mjs —— 开局注入：稳定前缀（人格卡）+ 按需披露（记忆投影）
//
// 学 DSH-soul 3.0 的「前缀冻结 + 按需披露」：
//   · 每轮注入的文本拆两段：第一段是人格卡（只在人格文件改动时变，字节稳定 → prompt cache 命中），
//     第二段是记忆投影的短快照（按预算裁，细节一律走 eye_recall，不整库进上下文）；
//   · 返回 prefixHash（人格卡 sha1），control 台/eye_state 能看到前缀有没有变；
//   · 人格系统没启动（state/persona.json enabled=false）就一个字都不注入。
import { createHash } from 'node:crypto'
import { readProjection } from './project.mjs'
import { personaCard, personaState } from './persona.mjs'

export const DEFAULT_PROJECTION_BUDGET = 1200

const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex').slice(0, 12)

/** 按字符预算裁投影：优先保留标题和前面的段落，超了在行边界截断并说明。 */
export function clipProjection(md, maxChars = DEFAULT_PROJECTION_BUDGET) {
  const text = String(md || '').trim()
  if (!text) return ''
  const chars = [...text]
  if (chars.length <= maxChars) return text
  const cut = chars.slice(0, Math.max(0, maxChars - 24)).join('')
  const at = cut.lastIndexOf('\n')
  return `${(at > maxChars * 0.5 ? cut.slice(0, at) : cut).trimEnd()}\n> …（投影超预算已截断，细节用 eye_recall）`
}

export function buildContextSection({ home, pluginDir, projectionBudget = DEFAULT_PROJECTION_BUDGET, pressureNote = '' } = {}) {
  const enabled = !!personaState(home).enabled
  const card = enabled ? personaCard({ home, pluginDir }) : ''
  const rawProjection = enabled ? readProjection(home) : ''
  const projection = clipProjection(rawProjection, projectionBudget)
  const body = !enabled
    ? ''
    : [card, projection ? `\n\n## 记忆投影（快照；细节用 eye_recall）\n${projection}` : ''].join('').trim()
  const note = enabled && pressureNote ? String(pressureNote).trim() : ''
  const text = !enabled ? '' : [body, note].filter(Boolean).join('\n\n')
  const prefixHash = card ? sha1(card) : ''
  return {
    enabled,
    text,
    prefixHash,
    prefixChars: [...card].length,
    projectionChars: [...projection].length,
    projectionTruncated: [...rawProjection].length > [...projection].length,
    pressureChars: [...note].length,
    textChars: [...text].length,
    estTokens: Math.ceil([...text].length * 0.7),
  }
}
