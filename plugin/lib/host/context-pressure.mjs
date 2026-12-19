/**
 * lib/host/context-pressure.mjs —— 会话 pre-step：读这一会话最后一条 usage，
 * 过阈值就把「上下文压力」提示记到 map 里，下次拼 systemPrompt 时附在注入末尾。
 *
 * 从 persona-memory 0.5.0 镜像过来（2026-12-20）：主插件不装那个子插件，
 * 门房 / QQ / 出海 / 普通会话自己带这一条。
 * 用法：index.js 里 attachContextPressure(ctx, { cfg, say }) 挂 pre-step；
 *       session-lanes.mjs 里各段的 text 函数末尾接 pressureNoteFor(agent)。
 */
import { statSync } from 'node:fs'
import {
  detectLane, pressureNote, pressureSettings, readContextTokens, resolveLimitTokens, sessionFileFor,
} from '../context-pressure.mjs'

const notes = new Map() // sessionId -> note
const MAX = 200
const tokenCache = new Map() // file -> { mt, size, tokens }（文件没变不重读，省一次 zstd -dc）

function tokensFor(file) {
  let st
  try { st = statSync(file) } catch { return Promise.resolve(0) }
  const hit = tokenCache.get(file)
  if (hit && hit.mt === st.mtimeMs && hit.size === st.size) return Promise.resolve(hit.tokens)
  return readContextTokens(file).then((tokens) => {
    tokenCache.set(file, { mt: st.mtimeMs, size: st.size, tokens })
    return tokens
  })
}

/** 记下某会话的提示（空串 = 删掉）。 */
export function rememberPressure(sessionId, note) {
  if (sessionId === undefined || sessionId === null) return
  const sid = String(sessionId)
  if (note) notes.set(sid, note)
  else notes.delete(sid)
  while (notes.size > MAX) notes.delete(notes.keys().next().value)
}

/** 这个 agent 的会话现在该附的那句提示；没有就空串。 */
export function pressureNoteFor(agent) {
  const sid = agent?.session?.id ?? agent?.id
  if (sid === undefined || sid === null) return ''
  return notes.get(String(sid)) || ''
}

/** 挂 agent/pre-step：fire-and-forget 读会话 usage，不阻塞这一步；下一轮注入带上提示。 */
export function attachContextPressure(ctx, { cfg, say = () => {} } = {}) {
  if (typeof ctx?.inject !== 'function') return false
  try {
    ctx.inject(['systemPrompt'], (sctx) => {
      if (typeof sctx?.effect !== 'function' || typeof sctx?.on !== 'function') return
      sctx.effect(() => {
        const off = sctx.on('agent/pre-step', async (evt, next) => {
          try {
            const sid = evt?.agent?.session?.id ?? evt?.agent?.id
            const c = (typeof cfg === 'function' ? cfg() : cfg) || {}
            const p = pressureSettings(c)
            if (sid !== undefined && sid !== null && p.enabled) {
              const file = sessionFileFor(sid, { root: process.cwd() })
              if (file) {
                tokensFor(file).then((tokens) => {
                  const lane = detectLane()
                  const limitTokens = resolveLimitTokens(c, { lane })
                  rememberPressure(sid, pressureNote({ tokens, limitTokens, warnAt: p.warnAt, criticalAt: p.criticalAt }))
                }).catch(() => {})
              }
            }
          } catch { /* 压力读不出来不影响这一步继续 */ }
          return typeof next === 'function' ? next() : undefined
        })
        return () => { try { off?.() } catch { /* 卸不掉也不影响别的 */ } }
      }, 'world-eye.contextPressure')
    })
    return true
  } catch (e) {
    say(`上下文压力钩子没挂上：${e?.message || e}`)
    return false
  }
}
