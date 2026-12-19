/**
 * lib/host/owner-explicit.mjs —— 会话 pre-step：主人当场说的话 → owner_explicit / outcome 信号入队
 *
 * 从 persona-memory 0.3.7/0.3.8 镜像过来的那一条（两边同步）。
 * 2026-12-19 起也认 outcome：主人当场退回/返工（「不对」「还是没修好」）→ outcome:fail，
 * 当场确认干成（「好了」「可以了」）→ outcome:clean（lib/outcome-auto.mjs）。
 * 宿主里的「user 消息」有三种，不能一视同仁：
 *   · 门房 / QQ 班：整份任务模板（prompts/door-task.md / qq-task.md），主人的原话夹在 --- 之间；
 *     模板里还带着记忆投影（会引用旧话）——只认原话那一段，别去扫整份；
 *   · 桌面主会话：主人直接说的话，整条就是原话；
 *   · 醒来轮：wake-task 模板（world-eye:wake-task:v1），没有主人的话，跳过。
 * 认出后 queueSignals 进 state/growth-signals.jsonl，下一次自动长势（identity.mjs boot / grow tick）带走。
 */
import { ownerExplicitSignals, userTextFromMessages } from '../owner-explicit.mjs'
import { outcomeFeedbackSignals } from '../outcome-auto.mjs'
import { queueSignals } from '../growth.mjs'

/** 从一条 user 消息的正文里抠出「主人本人说的原话」；抠不出（模板/太长）就不认。 */
export function ownerWordsFromTaskText(text) {
  const t = String(text || '').trim()
  if (!t) return ''
  const door = t.match(/他说的原话：\s*\n?-{3,}\s*\n([\s\S]*?)\n-{3,}/)
  if (door) return door[1].trim()
  const qq = t.match(/##\s*他这句话\s*\n-{3,}\s*\n([\s\S]*?)\n-{3,}/)
  if (qq) return qq[1].trim()
  if (/world-eye:(door|qq|wake)-task:v1/.test(t)) return ''
  if (/^#\s*潮信/.test(t)) return ''
  return t.length > 2000 ? '' : t
}

/** 挂 agent/pre-step：只认最新一条 direct user 消息里的主人原话；同一段话不重复入队。 */
export function attachOwnerExplicit(ctx, { root, say = () => {} } = {}) {
  if (typeof ctx?.inject !== 'function') return false
  try {
    ctx.inject(['systemPrompt'], (sctx) => {
      if (typeof sctx?.effect !== 'function' || typeof sctx?.on !== 'function') return
      sctx.effect(() => {
        let lastKey = ''
        const off = sctx.on('agent/pre-step', async (evt, next) => {
          try {
            const raw = userTextFromMessages(evt?.messages)
            const text = ownerWordsFromTaskText(raw)
            if (text) {
              const key = text.slice(0, 200)
              if (key !== lastKey) {
                lastKey = key
                const sigs = ownerExplicitSignals(text)
                const outs = outcomeFeedbackSignals(text)
                if (sigs.length || outs.length) {
                  queueSignals(root, [...sigs, ...outs], { src: 'agent/pre-step' })
                  say(`会话信号入队：${[...sigs, ...outs].join(', ')}`)
                }
              }
            }
          } catch { /* 认信号出错不影响这一步继续 */ }
          return typeof next === 'function' ? next() : undefined
        })
        return () => { try { off?.() } catch { /* 卸不掉也不影响别的 */ } }
      }, 'world-eye.ownerExplicit')
    })
    return true
  } catch (e) {
    say(`owner_explicit 钩子没挂上：${e?.message || e}`)
    return false
  }
}
