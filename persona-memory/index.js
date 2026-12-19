/**
 * dsh-world-eye-persona-memory —— 世界之眼 · 人格记忆子系统插件（Host 半端）
 * ============================================================================
 * 只做人格 + 记忆这两套：
 *   记忆  eye_remember / eye_recall / eye_archive     只追加的记忆库、召回、归档
 *   投影  eye_projection / eye_brain                 记忆投影（自动刷新）+ 大脑/星图布局
 *   文档  eye_write / eye_read / eye_self             简报/日记/信 + 自我文档
 *   其他  eye_claim / eye_feel / eye_state / eye_persona
 *   人格  self/ 文件 + prompts/persona-core.md（每轮人格卡）+ 连续性链（identity）
 *   星图  控制台「记忆星图」：大脑 / 记忆 / 事实链 / 世界观；「记忆投影」页
 *
 * 人格系统默认不启用：控制台「人格」页的「启动人格系统」按钮（或 eye_persona action=start）
 * 会建 self/ 模板、登记第一条连续性链、把 state/persona.json 的 enabled 置 true；
 * 启用之后才把人格卡作为 systemPrompt section 注入会话。
 *
 * 数据目录：$PERSONA_MEMORY_HOME（默认 ~/.dsh/persona-memory；
 *          设了 WORLD_EYE_HOME 且没设 PERSONA_MEMORY_HOME 时跟着它）。
 * 控制台：node console/server.mjs → http://127.0.0.1:8793
 * ============================================================================
 */
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from './lib/store.mjs'
import { personaState } from './lib/persona.mjs'
import { readConfig } from './lib/config.mjs'
import { PERSONA_SESSIONS_DIR, personaDefaultOn, personaIsOn } from './lib/session-persona.mjs'
import { buildContextSection } from './lib/context.mjs'
import { detectLane, pressureNote, pressureSettings, readContextTokens, resolveLimitTokens, sessionFileFor } from './lib/context-pressure.mjs'
import { maybeAutoTick, queueSignals } from './lib/growth.mjs'
import { ownerExplicitSignals, userTextFromMessages } from './lib/owner-explicit.mjs'
import { outcomeFeedbackSignals } from './lib/outcome-auto.mjs'
import { writeProjection } from './lib/project.mjs'
import * as caps from './lib/capabilities.mjs'
import { registerPersonaMemoryTools } from './tools.mjs'
import { mountSettingsRoutes } from './lib/settings-api.mjs'

export const name = 'world-eye-persona-memory'
export const inject = ['tools']

const pluginDir = dirname(fileURLToPath(import.meta.url))

export function resolveHome() {
  if (process.env.PERSONA_MEMORY_HOME) return process.env.PERSONA_MEMORY_HOME
  if (process.env.WORLD_EYE_HOME) return process.env.WORLD_EYE_HOME
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'persona-memory')
}

export function apply(ctx) {
  const say = (msg) => { try { ctx.logger?.info?.(`[persona-memory] ${msg}`) } catch { /* 宿主 logger 不在就算了 */ } }
  const home = resolveHome()
  const store = createStore({ home, pluginDir })
  /* 上下文压力提示（MemGPT memory pressure）：pre-step 时异步读这一会话最后一条 usage，
     算好的提示按 sessionId 存住，下一次拼 systemPrompt 时附在人格注入末尾。 */
  const pressureBySession = new Map()
  const rememberPressure = (sid, note) => {
    if (!sid) return
    if (note) pressureBySession.set(sid, note)
    else pressureBySession.delete(sid)
    while (pressureBySession.size > 200) pressureBySession.delete(pressureBySession.keys().next().value)
  }
  registerPersonaMemoryTools(ctx, { home, store, pluginDir, say })
  say(`人格记忆子系统已加载（数据目录 ${home}）`)

  /* DSH 设置 →「人格记忆」一页（client.js）读的是宿主 /api/persona-memory/*：
   * 状态 / 启动停用人格 / 默认配置 / 打开控制台。拿不到 webServer（headless、子会话）
   * 就安静跳过，工具和注入照常。 */
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer', 'connection'], (cx) => {
        try { mountSettingsRoutes(cx, { home, pluginDir, say, autoStart: true }) } catch (e) { say(`设置页接口没挂上：${e?.message || e}`) }
      })
    } else {
      mountSettingsRoutes(ctx, { home, pluginDir, say, autoStart: true })
    }
  } catch (e) { say(`设置页接口没挂上：${e?.message || e}`) }

  /* 开局注入：稳定前缀（人格卡）+ 按需披露（记忆投影短快照）。
   * 只有「启动人格系统」之后才有字；text 是函数，按钮一按就生效、人格文件一改前缀 hash 就变。
   * 顺手带自进化的自动长势：人格开着、能力舱 growth-dials 开着时，按时间闸（30 分钟）
   * 看一次「上次 tick 之后有没有产出」，有就记一轮；结算后顺手刷新投影，刚变的旋钮
   * 这一轮就出现在注入里。记不上不影响注入。 */
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['systemPrompt'], (sctx) => {
        sctx.effect(() => sctx.systemPrompt.section({
          name: 'world-eye-persona-memory:persona',
          order: 900,
          text: ({ agent } = {}) => {
            /* 会话人格按钮（输入框旁边那颗）：跟世界之眼原版同一套——
               全局人格系统开着 + 这个会话挂着（.on / 默认开且没 .off）才注入；
               没有 sessionId（headless / 单元测试直接调）时只看全局开关。
               按钮名字取人格设置里的名字，不另起名。 */
            if (!personaState(home).enabled) return ''
            const sessionId = agent?.session?.id ?? agent?.id
            if (sessionId !== undefined) {
              const on = personaIsOn({
                dir: join(home, ...PERSONA_SESSIONS_DIR),
                id: String(sessionId),
                defaultOn: personaDefaultOn(readConfig(home)),
              })
              if (!on) return ''
            }
            try {
              if (personaState(home).enabled && caps.on('growth-dials', home)) {
                const r = maybeAutoTick(home, { actor: 'session' })
                if (r?.sketched) {
                  say(`长势自动记了一轮（${r.clean ? '干净' : '不干净'}）`)
                  try { caps.markUsed('growth-dials', 'auto-tick', home) } catch { /* 使用记录写不了不影响 */ }
                  try { writeProjection(store, { home, pluginDir }) } catch { /* 投影刷不动就下一轮再刷 */ }
                }
              }
            } catch { /* 长势记不上不影响注入 */ }
            try {
              const note = sessionId !== undefined ? pressureBySession.get(String(sessionId)) || '' : ''
              return buildContextSection({ home, pluginDir, pressureNote: note }).text
            } catch { return '' }
          },
        }), 'persona-memory.personaPrompt')

        /* 主人的明确表达要求（「以后短点」「可以再细一点」）→ owner_explicit 信号入队。
         * 走宿主的 agent/pre-step：只看新来的 direct user 消息（role=user + source.kind=user）；
         * 人格开着 + 能力舱 growth-dials 开着才收；同一 turn 的同一段话只认一次。
         * 认出后写进 state/growth-signals.jsonl，下一次自动长势记轮时一起带走。
         * 钩子不在（宿主没这个事件）就安静跳过，不卡人格注入。 */
        if (typeof sctx.on === 'function') {
          sctx.effect(() => {
            let lastKey = ''
            const off = sctx.on('agent/pre-step', async (evt, next) => {
              try {
                const text = userTextFromMessages(evt?.messages)
                if (text) {
                  /* 只认最新一条 user 消息的正文；同一段话在后续轮次里还是「最后一条」时别重认。
                     人格/能力舱没开时不记 lastKey —— 开了之后同一条还能认。 */
                  const key = text.slice(0, 200)
                  if (key !== lastKey && personaState(home).enabled && caps.on('growth-dials', home)) {
                    lastKey = key
                    const sigs = [...ownerExplicitSignals(text), ...outcomeFeedbackSignals(text)]
                    if (sigs.length) {
                      queueSignals(home, sigs, { src: 'agent/pre-step' })
                      say(`会话信号入队：${sigs.join(', ')}`)
                    }
                  }
                }
              } catch { /* 认信号出错不影响这一步继续 */ }
              /* 上下文压力：fire-and-forget 读会话 usage，不阻塞这一步；下一轮注入带上提示。 */
              try {
                const agent = evt?.agent
                const sid = agent?.session?.id ?? agent?.id
                const p = pressureSettings(home)
                if (sid !== undefined && p.enabled && personaState(home).enabled) {
                  const file = sessionFileFor(sid, { root: process.cwd() })
                  if (file) {
                    readContextTokens(file).then((tokens) => {
                      const limitTokens = resolveLimitTokens(home, { lane: detectLane() })
                      rememberPressure(String(sid), pressureNote({ tokens, limitTokens, warnAt: p.warnAt, criticalAt: p.criticalAt }))
                    }).catch(() => {})
                  }
                }
              } catch { /* 压力读不出来不影响这一步继续 */ }
              return typeof next === 'function' ? next() : undefined
            })
            return () => { try { off?.() } catch { /* 卸不掉也不影响别的 */ } }
          }, 'persona-memory.ownerSignals')
        }
      })
    }
  } catch (e) { say(`systemPrompt 注入没挂上：${e?.message || e}`) }
}
