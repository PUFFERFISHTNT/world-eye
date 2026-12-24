import { writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { startSteerSocket } from '../steer-socket.mjs'
import { formatTideMessage } from './presence-attendant.mjs'

/** 2026-12-25 04:0x：手机 DSH GO「门房」面板（VPS 中继）递进来的插话要标来源 ——
 *  值守在 req.via 里带 'relay'；不标的话它跟飞书窗口的插话长得一模一样。 */
export function steerWithVia(text, req) {
  return req?.via === 'relay'
    ? `（手机 DSH GO「门房」面板 · VPS 中继；不是飞书窗口）\n${text}`
    : text
}

/* ── 插话通道（2026-11-02 02:1x，门房/醒来合并 P2）────────────────────
 * 2026-10-30 23:2x 主人：「不要掐了…DSH 能在一个会话里面插话的？」
 * 门房/醒来跑的都是 headless 单轮，外面调不到 agent.steer()；插件本体就活在这个进程里，
 * 这里开一条 Unix socket，值守把新话写进来 → 直接 agent.steer(消息)，下一个 step 进上下文。
 *
 * 以前只开在门房班（isDoorRound），所以醒来跑着时主人说话只能另起一个门房 —— 两个我同时跑。
 * 现在两种轮次都开：门房仍留门房会话区那条老 socket（值守已认），两边共用一个
 * ~/.dsh/world-eye/state/steer.sock；「谁在跑」记在 lib/live-session.mjs 的登记簿里。 */
export function startSteer(ctx, { say, sockets = [], standby = null, tide = null, tideOnly = false }) {
  /* 💬 2026-11-07 01:3x 主人：「让 QQ 会话一直在」「处于特殊的待机状态，等待用户消息，上下文一直保留」。
     待机时这个会话不结束（`eye_standby` 那一格在等），值守递进来的话先交给它；
     没人在待机才走原来的 agent.steer（插进正在跑的那一步）。 */
  const takeStandby = (text, req) => {
    const w = standby?.waiter
    if (!w) return null
    standby.waiter = null
    try { clearTimeout(w.timer) } catch { /* ignore */ }
    const out = req?.standdown
      ? { ok: true, reason: 'standdown' }
      : (req?.rotate
          ? { ok: true, reason: 'rotate' }
          : { ok: true, reason: 'message', text: String(text || ''), quotes: Array.isArray(req?.quotes) ? req.quotes : [], at: Date.now() })
    try { w.resolve(out) } catch { /* ignore */ }
    return out
  }
  /* QQ 线的会话寿命按「最后一句他跟我说的话」算（2026-11-07 02:19 主人：「聊天续命，
     除非没有聊天信息 24 小时才换」）。这里就是所有 QQ 话的入口，记一笔。 */
  const qqLastFile = join(process.env.WORLD_EYE_HOME || join(process.env.HOME || '', '.dsh', 'world-eye'), 'state', 'qq-last-message.json')
  const markQqMessage = (text) => {
    try { writeFileSync(qqLastFile, JSON.stringify({ at: Date.now(), chars: String(text || '').length }), 'utf8') } catch { /* 记不下就退回按起班算 */ }
  }
  const steerOne = async (text, req) => {
    if (req?.tide) {
      const message = tide?.read(req.tide)
      if (!message) return { ok: false, tide: true, error: 'tide_wrong_run' }
      const result = await deliver(formatTideMessage(message), {})
      return { ok: result.ok === true, tide: true, ...(result.ok ? {} : {
        error: result.error === 'no-running-agent' ? 'tide_no_running_agent' : 'tide_receipt_unknown',
      }) }
    }
    if (tideOnly) return { ok: false, error: 'tide_claim_required' }
    return deliver(text, req)
  }
  const deliver = async (text, req) => {
    text = steerWithVia(text, req)
    /* standdown / rotate 只给待机中的会话：没人在待机就回一个 fail，别把它当普通用户消息塞进去。 */
    if ((req?.standdown || req?.rotate) && !standby?.waiter) return { ok: false, error: 'not-waiting' }
    /* 先问待机格：它才是这颗心的下一句话。待机中的 agent 可能不在 'running' 状态
       （工具调用里），别因为查不到 running 就把话退回去。 */
    const viaStandby = takeStandby(text, req || {})
    if (viaStandby) return { ok: true, mode: 'standby' }
    return await new Promise((resolve) => {
      let expired = false
      const timer = setTimeout(() => {
        expired = true
        resolve({ ok: false, error: 'agents-service-timeout' })
      }, 2500)
      try {
        ctx.inject(['agents'], (acx) => {
          if (expired) return
          try {
            const list = (typeof acx.agents?.roots === 'function' ? acx.agents.roots() : null) || acx.agents?.list?.() || []
            const all = list.length ? list : (acx.agents?.list?.() || [])
            // 2026-11-02 21:40：只往**正在跑**的会话里插。以前没有 running 就退回 all[0]，
            // 那个会话可能已经收尾——steer 进去没人答，值守却回了「收到」，话就丢了。
            // 返回 ok:false 让值守走去起新在岸，至少有人接。
            const agent = all.find((a) => a?.status === 'running')
            if (!agent) { clearTimeout(timer); resolve({ ok: false, error: 'no-running-agent' }); return }
            // 形状同 dsh-llm 的 createUserMessage：id / role / content / source
            agent.steer({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
            clearTimeout(timer)
            resolve({ ok: true, agent: String(agent.id || '') })
          } catch (e) { clearTimeout(timer); resolve({ ok: false, error: String(e?.message || e) }) }
        })
      } catch (e) { clearTimeout(timer); resolve({ ok: false, error: String(e?.message || e) }) }
    })
  }
  const handles = []
  for (const sock of [...new Set(sockets)].filter(Boolean)) {
    const qq = basename(sock) === 'qq-steer.sock'
    try {
      handles.push(startSteerSocket({
        socketPath: sock,
        allowStandbyControl: qq && !tideOnly,
        logFile: join(dirname(sock), 'steer.log'),
        onText: qq ? (text, req) => { if (!req?.standdown && !req?.rotate && text) markQqMessage(text); return steerOne(text, req) } : steerOne,
        log: (e) => {
          if (e?.event === 'listen') say(`插话通道在听：${e.socketPath}`)
          else if (e?.event === 'already-listening') say(`插话通道已被占用（不抢）：${e.socketPath}`)
          else if (e?.event === 'server-error') say(`插话通道报错：${e.error}（${e.socketPath}）`)
          else if (e?.ok === false) say(`插话没进：${e.error || ''}`)
        },
      }))
    } catch (e) { say(`插话通道起不来（不影响会话）：${e?.message || e}`) }
  }
  ctx.effect(() => () => { for (const h of handles) { try { h.close() } catch { /* ignore */ } } }, 'world-eye:steerSockets')
}
