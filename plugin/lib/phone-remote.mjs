/**
 * lib/phone-remote.mjs —— 手机不在同一条网里时的控制通道（ntfy）
 * ============================================================================
 * 手机只开移动数据（或者不在同一个 WiFi）时，adb 够不着它：
 * 运营商 NAT 后面没有可连的端口。所以反过来——手机自己上网收指令。
 *
 * 手机端跑 autox/phone-agent.js（AutoX.js，无障碍，不需要 root）；
 * 本机发一条 JSON 到 ntfy 收件箱，手机执行完把结果发回发件箱，这里轮询取回。
 *
 * 主题名是随机的、只在 state/secrets.json 里：ntfy.sh 是公共服务器，
 * 主题等于口令，别写进记忆/日记/公开文档。
 * ============================================================================
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')

export function remoteConf(alias = 'fish') {
  try {
    const s = JSON.parse(readFileSync(join(ROOT, 'state', 'secrets.json'), 'utf8'))
    const r = s?.phones?.[alias]?.remote
    if (!r?.inbox || !r?.outbox) return null
    return { server: r.server || 'https://ntfy.sh', inbox: r.inbox, outbox: r.outbox }
  } catch { return null }
}

const clean = (v) => String(v || '').replace(/[^a-z0-9-]/gi, '')

async function getJson(url, timeout = 9000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeout) })
  const text = await r.text()
  return { status: r.status, text }
}

export async function send(conf, cmd) {
  const r = await fetch(`${conf.server}/${clean(conf.inbox)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(cmd),
    signal: AbortSignal.timeout(10000),
  })
  return { ok: r.ok, status: r.status }
}

/* 发一条命令，等手机把同 id 的结果发回来 */
export async function call(conf, cmd, { timeout = 15000, pollMs = 700 } = {}) {
  const id = cmd.id || `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const sentAt = Math.floor(Date.now() / 1000)
  const s = await send(conf, { ...cmd, id })
  if (!s.ok) return { ok: false, error: `发不进去（ntfy ${s.status}）`, id }
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs))
    let r
    try {
      r = await getJson(`${conf.server}/${clean(conf.outbox)}/json?poll=1&since=all`)
    } catch { continue }
    if (r.status !== 200) continue
    for (const line of String(r.text).split('\n')) {
      const t = line.trim()
      if (!t) continue
      let m
      try { m = JSON.parse(t) } catch { continue }
      if (m.event !== 'message') continue
      if ((m.time || 0) < sentAt - 3) continue
      let body
      try { body = JSON.parse(m.message) } catch { continue }
      if (body.id !== id) continue
      return { ...body, id, waited: Date.now() - (deadline - timeout) }
    }
  }
  return { ok: false, error: '手机没回话（可能脚本没在跑 / 断网 / 主题不对）', id }
}

export function newTopic(prefix = 'fish') {
  const rnd = () => Math.random().toString(36).slice(2, 10)
  return `${prefix}-${rnd()}`
}
