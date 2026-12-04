/**
 * lib/hosts.mjs —— R3 主机选择：会话跑在哪台
 * ============================================================================
 * 主人 2026-11-24 17:5x：「可以选择用谁的大脑…类似以谁为主机」。
 * 这里只做最小可验的一层：**设备表 + 选中哪台 + 从这台发一次会话过去**。
 * 表示法：
 *   · 选中的主机落在 `state/host.json`：{ id, name, kind, at }
 *   · 静态设备写在 `config.json` 的 `hosts`（对象或数组），这台机器永远叫 `local`
 *   · 同网段的 LAN peer 自动并进来，id 前缀 `lan:`（不跟 config 撞）
 * 传输有三种：
 *   · local —— 本机（会话由宿主自己起，这个模块不重复起）
 *   · lan   —— 同网段一台，走 `/lan/v1/session`（2026-11-24 19:5x 接上；对端在自己脑上跑）
 *   · ssh   —— 远端一台（最小版先用它验「选中 -> 在那台跑 -> 结果回来」）
 * ============================================================================
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, hostname } from 'node:os'
import { spawn } from 'node:child_process'
import { readPeers, requestSession } from './lan.mjs'

const readJson = (p, def) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return def } }
const expandHome = (p) => {
  const s = String(p || '')
  return s.startsWith('~/') ? join(homedir(), s.slice(2)) : s
}
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`

export const hostStatePath = (root) => join(root, 'state', 'host.json')

/** config.hosts 允许对象或数组，统一成 { id: host } */
function configuredHosts(root) {
  const c = readJson(join(root, 'config.json'), {}) || {}
  const h = c.hosts
  if (Array.isArray(h)) return Object.fromEntries(h.filter((x) => x && x.id).map((x) => [String(x.id), x]))
  if (h && typeof h === 'object') return h
  return {}
}

/** 只把能公开给卡片/UI 的字段拿出来，别把 token 之类顺手带出去 */
function safeHost(h) {
  const out = {}
  for (const k of ['id', 'name', 'kind', 'note', 'host', 'port', 'target', 'profile', 'cwd', 'online']) {
    if (h[k] !== undefined) out[k] = h[k]
  }
  return out
}

export function selectedHostId(root) {
  const s = readJson(hostStatePath(root), null)
  return s && s.id ? String(s.id) : 'local'
}

/** 设备表：本机 + config 静态 + 同网段 LAN peer（30 秒内有广播算在线） */
export function hostList(root) {
  const sel = selectedHostId(root)
  const out = [{
    id: 'local', name: hostname(), kind: 'local', online: true,
    selected: sel === 'local', note: '这台机器',
  }]
  for (const [id, raw] of Object.entries(configuredHosts(root))) {
    if (!id || id === 'local' || !raw || typeof raw !== 'object') continue
    const h = { ...raw, id, name: raw.name || id, kind: raw.kind || 'ssh' }
    out.push({ ...safeHost(h), online: h.kind === 'local' ? true : (h.online ?? null), selected: sel === id })
  }
  for (const p of Object.values(readPeers() || {})) {
    if (!p || !p.id) continue
    const id = `lan:${p.id}`
    out.push({
      id, name: p.name || p.id, kind: 'lan', online: Date.now() - (Number(p.lastSeen) || 0) < 30_000,
      selected: sel === id, host: p.host, port: p.port, peerId: p.id,
      note: '同网段直连',
    })
  }
  return out
}

/**
 * 取一台上游主机的原始配置（含 key/凭据路径）。
 * 只给插件内部的动作层用（设备页探测要拿 ssh -i 的那把钥匙）；
 * 对外投影一律走 safeHost/hostList，别把这张表塞进响应。
 */
export function hostRecord(root, id) {
  const want = String(id || '')
  if (!want) return null
  const raw = configuredHosts(root)[want]
  return raw && typeof raw === 'object' ? { ...raw, id: want } : null
}

export function currentHost(root) {
  const id = selectedHostId(root)
  const h = hostList(root).find((x) => x.id === id)
  return h || { id, missing: true, name: id, kind: 'unknown', online: false, selected: true }
}

export function selectHost(root, id) {
  const want = String(id || '').trim()
  if (!want) throw new Error('要选哪台？先 eye_host action=list')
  const hit = hostList(root).find((x) => x.id === want)
  if (!hit) throw new Error(`没有这台主机：${want}（可选：${hostList(root).map((x) => x.id).join(', ')}）`)
  mkdirSync(join(root, 'state'), { recursive: true })
  const rec = { id: hit.id, name: hit.name, kind: hit.kind, at: Date.now() }
  writeFileSync(hostStatePath(root), JSON.stringify(rec, null, 2), 'utf8')
  return { ...hit, selected: true }
}

/** 从选中的主机跑一次最小会话（目前只有 ssh 传输真的能跑） */
export function runOnHost(root, prompt, { timeoutSec = 180, hostId = '' } = {}) {
  const text = String(prompt || '').trim()
  if (!text) throw new Error('要给 prompt：从那台主机跑一句什么')
  if (text.length > 4000) throw new Error('prompt 太长（>4000 字），这不是派长文的地方')
  const host = hostId ? (hostList(root).find((x) => x.id === hostId) || { id: hostId, kind: 'unknown', missing: true }) : currentHost(root)
  if (host.kind === 'local') {
    return Promise.resolve({ ok: false, host: safeHost(host), error: 'local：会话由这台宿主自己起；选远端主机才走这个通道' })
  }
  if (host.kind === 'lan') {
    const peerId = String(host.peerId || host.id.replace(/^lan:/, ''))
    const peer = Object.values(readPeers() || {}).find((p) => p && p.id === peerId)
    if (!peer) {
      return Promise.resolve({ ok: false, host: safeHost(host), error: `没发现 LAN 设备 ${peerId}（4 秒一次广播；先 eye_mesh devices）` })
    }
    return requestSession(peer, text, { profile: host.profile, timeoutSec }).then((r) => ({
      ok: r.ok,
      host: safeHost(host),
      peer: { id: peer.id, host: peer.host, port: peer.port },
      profile: r.profile,
      ms: r.ms,
      code: r.code,
      output: r.output,
      error: r.ok ? undefined : (r.error || `http ${r.http || '?'}`),
    }))
  }
  if (host.kind !== 'ssh') {
    return Promise.resolve({ ok: false, host: safeHost(host), error: `还没接 ${host.kind} 传输` })
  }
  if (!host.target) return Promise.resolve({ ok: false, host: safeHost(host), error: 'ssh 主机缺 target（如 root@1.2.3.4）' })

  const port = Number(host.port) || 22
  const key = expandHome(host.key || '~/.ssh/id_ed25519')
  const profile = String(host.profile || 'we-smoke')
  const nodePath = String(host.nodePath || '/opt/node24/bin')
  const cwd = String(host.cwd || '$HOME/.dsh/world-eye')
  const limit = Math.max(20, Math.min(600, Number(timeoutSec) || 180))
  const remote = [
    `export PATH=${shq(nodePath)}:$PATH`,
    `cd ${cwd.startsWith('$') || cwd.startsWith('/') ? cwd : shq(cwd)}`,
    `WORLD_EYE_APP=1 timeout ${Math.max(10, limit - 10)} dsh --profile ${shq(profile)} ${shq(text)}`,
    'echo "__WE_EXIT=$?"',
  ].join('; ')
  const args = [
    '-p', String(port), '-i', key,
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15',
    host.target, remote,
  ]
  const t0 = Date.now()
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const finish = (extra) => {
      if (done) return
      done = true
      resolve({ ok: extra.ok, host: safeHost(host), ms: Date.now() - t0, output: out.slice(-6000), ...extra })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish({ ok: false, error: `超时 ${limit}s（远端进程可能还在跑，timeout 会收它）`, timeout: true })
    }, limit * 1000)
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { out += d.toString() })
    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: String(e?.message || e) }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const m = out.match(/__WE_EXIT=(\d+)/)
      const remoteCode = m ? Number(m[1]) : null
      finish({ ok: code === 0 && (remoteCode === 0 || remoteCode === null), code, remoteCode })
    })
  })
}
