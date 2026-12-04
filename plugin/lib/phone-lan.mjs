/**
 * lib/phone-lan.mjs —— 同 WiFi 直连手机上的 AutoX agent（TCP 一问一答）
 * ============================================================================
 * 手机跑 autox/phone-agent.js，会在 8765 开一个 TCP 服务；
 * 这里连上去发一行 JSON、读回一行 JSON。几十毫秒，不经过任何中转。
 * 手机 IP 从 state/phones.json 的 transports.wifi 取；连不上就在网段里扫一遍。
 * ============================================================================
 */
import net from 'node:net'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')

export function lanConf(alias = 'fish') {
  try {
    const s = JSON.parse(readFileSync(join(ROOT, 'state', 'secrets.json'), 'utf8'))
    const phone = s?.phones?.[alias]
    if (!phone?.lan?.token) return null
    let host = ''
    try {
      const reg = JSON.parse(readFileSync(join(ROOT, 'state', 'phones.json'), 'utf8'))
      const list = reg?.phones
      const phone = Array.isArray(list) ? list.find((p) => p.alias === alias) : list?.[alias]
      const wifi = phone?.transports?.wifi || ''
      host = String(wifi).split(':')[0]
    } catch { /* 注册表没有就靠扫 */ }
    return { host, port: Number(phone.lan.port) || 8765, token: phone.lan.token }
  } catch { return null }
}

function once(host, port, payload, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port })
    let buf = ''
    const done = (err, val) => {
      try { sock.destroy() } catch { /* ignore */ }
      err ? reject(err) : resolve(val)
    }
    sock.setTimeout(timeout)
    sock.on('connect', () => sock.write(JSON.stringify(payload) + '\n'))
    sock.on('data', (d) => {
      buf += d.toString('utf8')
      const i = buf.indexOf('\n')
      if (i >= 0) {
        try { done(null, JSON.parse(buf.slice(0, i))) } catch (e) { done(e) }
      }
    })
    sock.on('timeout', () => done(new Error('timeout')))
    sock.on('error', (e) => done(e))
    sock.on('close', () => { if (buf && !buf.includes('\n')) done(new Error('closed')) })
  })
}

export async function call(conf, cmd, { host, timeout = 4000 } = {}) {
  const payload = { ...cmd, token: conf.token }
  if (!payload.id) payload.id = 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const h = host || conf.host
  if (!h) throw new Error('没有手机 IP（state/phones.json 里没有 wifi 地址）')
  return once(h, conf.port, payload, timeout)
}

/* 扫一个网段找 agent（只认 ping 成功的） */
export async function discover(conf, subnet = '192.168.110', { timeout = 350 } = {}) {
  const hosts = []
  for (let i = 1; i <= 254; i++) hosts.push(`${subnet}.${i}`)
  const tries = hosts.map((h) => call({ ...conf, host: h }, { cmd: 'ping' }, { host: h, timeout })
    .then((r) => (r?.ok ? h : null)).catch(() => null))
  const hits = (await Promise.all(tries)).filter(Boolean)
  return hits
}
