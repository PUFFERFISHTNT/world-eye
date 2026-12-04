/**
 * lib/door-nudge.mjs —— 门房班中「值守提示」：把审核台的状态变化塞进跑着的那一班
 * ============================================================================
 * 主人 2026-11-03 03:0x：「过审塞队列可以开」。
 *
 * 病根：主人在控制台点「通过 / 驳回 / 发送」时，正在跑的那一班门房不会自己知道 ——
 * 事件只落 review/events.jsonl 和记忆投影，得等下一班开局才看见，于是它可能拿
 * 「待审」当现在、或者白等。这里把事件写成一条 **system 消息** 进 live.jsonl，
 * 那一班下一次 door-live 就取到；door-live 会用「【值守】」标出来，并且**不发回执**
 * （这不是主人说的话，不该回「收到你 03:0x 这句」）。
 *
 * 只在有门房班真跑着的时候写（session.lock 的 pid 活着）；没班在跑就不写 ——
 * 下一班开局的记忆投影已经带着这条事件，塞进空队列反而会被 resetLive 清掉。
 * ============================================================================
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function doorDir() {
  return process.env.WORLD_EYE_DOOR || join(homedir(), '.dsh', 'world-eye-door')
}

/** 现在有没有门房班在跑（lock 里的 pid 还活着）。 */
export function doorShiftAlive() {
  try {
    const lock = JSON.parse(readFileSync(join(doorDir(), 'session.lock'), 'utf8'))
    const pid = Number(lock?.pid)
    if (!pid) return false
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * 给跑着的门房班递一条值守提示。
 * @param {string} text —— 一句人话，写清「谁刚做了什么、要去核实什么」
 * @param {object} extra —— 调试用（kind / id 等），会一起进 jsonl
 * @returns {{ok:boolean, skipped?:string, error?:string}}
 */
export function nudgeDoor(text, extra = {}) {
  const body = String(text || '').trim()
  if (!body) return { ok: false, skipped: 'empty' }
  if (!doorShiftAlive()) return { ok: false, skipped: 'no-shift' }
  try {
    const live = join(doorDir(), 'live.jsonl')
    appendFileSync(live, `${JSON.stringify({ ts: new Date().toISOString(), text: body, system: true, ...extra })}\n`, 'utf8')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}
