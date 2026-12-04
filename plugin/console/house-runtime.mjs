import { execFile } from 'node:child_process'
import { existsSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { cabinDesktopRequested, cabinNativeEnabled, createCabinClient } from '../lib/cabin-native.mjs'

const exec = promisify(execFile)
const WALL = 'org.worldeye.world-eye-wall'
const GAME = 'org.worldeye.world-eye-cabin-game'
const BRIDGE = 'org.worldeye.cabin-bridge'
const PROXY = 'org.worldeye.cabin-ws-proxy'
const GUARD = 'org.worldeye.world-eye-stack-guard'
const PLASH = '/Applications/Plash.app/Contents/MacOS/Plash'
const wallOrigin = 'http://127.0.0.1:53022'

export function createHouseRuntime(root, log) {
  const offFile = join(root, 'state', 'game-off.json')
  const domain = `gui/${process.getuid?.() ?? 501}`
  const cabinSource = join(root, 'projects', 'pixel-house', 'cabin-src')
  const nodeEntries = [join(root, 'scripts', 'cabin-decide-loop.mjs'), join(cabinSource, 'bridge', 'bridge.mjs'),
    join(root, 'scripts', 'cabin-ws-proxy.mjs'), join(root, 'scripts', 'room-wall.mjs')]
  const bridge = createCabinClient(root)
  let changing = false
  const run = async (bin, args, timeout = 3000) => {
    try { return { ok: true, detail: (await exec(bin, args, { timeout })).stdout.trim() } }
    catch (e) { return { ok: false, detail: String(e.stderr || e.message).trim().slice(0, 240) } }
  }
  const launch = (...args) => run('/bin/launchctl', args)
  const installed = label => launch('print', `${domain}/${label}`)
  const missing = r => /no such|not found|could not find|not bootstrapped/i.test(r.detail)
  const jobsFor = native => [native ? GAME : PROXY, BRIDGE, WALL]
  const stopped = () => existsSync(offFile)

  async function runningProcesses(withPlash) {
    const ps = await run('/bin/ps', ['-axww', '-o', 'pid=,args='])
    if (!ps.ok) throw Error('无法检查小屋后台进程')
    return ps.detail.split('\n').flatMap(line => {
      const match = /^\s*(\d+)\s+(\S+)(.*)$/.exec(line)
      if (!match) return []
      const [, pid, executable, args] = match
      const index = nodeEntries.findIndex(entry => args.includes(` ${entry} `) || args.endsWith(` ${entry}`))
      if (/(^|\/)node$/.test(executable) && index >= 0) return [{ pid: Number(pid), executor: index === 0 }]
      if (/(^|\/)Godot$/.test(executable) && args.includes(`--path ${join(cabinSource, 'game')} `)) return [{ pid: Number(pid) }]
      return withPlash && executable === PLASH ? [{ pid: Number(pid), plash: true }] : []
    })
  }
  const requestWall = (path, options) => fetch(wallOrigin + path, {
    ...options, signal: AbortSignal.timeout(1100), redirect: 'error',
  })

  async function status() {
    const native = cabinNativeEnabled(root)
    const base = { running: false, state: 'unavailable', native }
    if (stopped()) {
      if (changing) return { ...base, state: 'stopping' }
      try {
        const [procs, ...agents] = await Promise.all([runningProcesses(!cabinDesktopRequested(root)), ...jobsFor(native).map(installed)])
        if (!procs.length && agents.every(r => !r.ok && missing(r))) return { ...base, state: 'off' }
      } catch { /* Cannot confirm an actual stop. */ }
      return { ...base, state: 'stop-incomplete' }
    }
    try {
      const [r, health] = await Promise.all([requestWall(native ? '/game-stream.json' : '/view.json'),
        native ? bridge.request('/v1/health', undefined, { timeout: 1000 }) : null])
      if (r.ok && !native) return { running: true, state: 'running', native }
      if (r.ok && health?.game === true) {
        const frame = await r.json()
        if (Number.isFinite(frame.runnerAgeMs) && frame.runnerAgeMs < 4000) {
          return { running: true, state: 'running', native, profile: frame.profile, desktop: frame.desktop || null }
        }
      }
    } catch { /* Supervised jobs may still be starting. */ }
    return base
  }

  async function setGame(on) {
    if (changing) return { code: 409, body: { ok: false, error: '游戏开关正在处理中' } }
    if (process.platform !== 'darwin') return { code: 501, body: { ok: false, error: '当前平台没有安装控制台所用的游戏服务' } }
    changing = true
    const failures = []
    const kind = on ? 'game-start' : 'game-stop'
    const native = cabinNativeEnabled(root)
    try {
      if (on) {
        try { unlinkSync(offFile) } catch (e) { if (e.code !== 'ENOENT') throw e }
        for (const label of jobsFor(native).reverse()) {
          const check = await installed(label)
          if (!check.ok) {
            const result = await launch('bootstrap', domain, join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`))
            if (!result.ok && !(await installed(label)).ok) failures.push(`${label}: ${result.detail}`)
          } else if (!/^\s*state = running\s*$/m.test(check.detail)) {
            await launch('kickstart', `${domain}/${label}`)
          }
        }
        if (!cabinDesktopRequested(root)) await run('/usr/bin/open', ['-a', 'Plash'])
        await launch('kickstart', `${domain}/${GUARD}`)
      } else {
        const withPlash = !cabinDesktopRequested(root) || (await status()).desktop?.state === 'failed'
        writeFileSync(`${offFile}.tmp`, JSON.stringify({ at: new Date().toISOString(), by: 'console' }) + '\n')
        renameSync(`${offFile}.tmp`, offFile)
        const signal = p => { try { process.kill(p.pid, 'SIGTERM') } catch (e) { if (e.code !== 'ESRCH') failures.push(e.message) } }
        for (const p of await runningProcesses(withPlash)) if (p.executor) signal(p)
        if (withPlash && (await runningProcesses(true)).some(p => p.plash)) {
          await run('/usr/bin/osascript', ['-e', 'quit app "Plash"'])
        }
        for (const label of jobsFor(native)) {
          const result = await launch('bootout', `${domain}/${label}`)
          if (!result.ok && !missing(result)) failures.push(`${label}: ${result.detail}`)
        }
        for (const p of await runningProcesses(withPlash)) signal(p)
        const until = Date.now() + 4000
        while ((await runningProcesses(withPlash)).length && Date.now() < until) await delay(200)
        if ((await runningProcesses(withPlash)).length) failures.push('仍有小屋进程未退出')
      }
      if (on) {
        const until = Date.now() + (native ? 11000 : 4000)
        let live = await status()
        while (!live.running && Date.now() < until) { await delay(300); live = await status() }
        if (cabinDesktopRequested(root) && live.desktop?.state === 'failed') await run('/usr/bin/open', ['-a', 'Plash'])
      }
    } catch (e) { failures.push(String(e.message || e)) }
    finally { changing = false }
    const live = await status()
    const ok = on ? live.running : live.state === 'off' && !failures.includes('仍有小屋进程未退出')
    const error = on ? '游戏启动后还没有收到在线回执' : '未能确认游戏和后台已完全停止'
    const detail = failures.join('；').slice(0, 500)
    log({ kind, note: detail || (ok ? live.state : error) })
    return { code: ok ? 200 : 503, body: { ok, ...live, ...(ok ? {} : { error }), detail } }
  }

  async function wallpaper(show) {
    try {
      if (show !== undefined && (changing || stopped())) throw Error('请先打开游戏，再切换桌面壁纸')
      const response = await requestWall('/world/wall', show === undefined ? undefined : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ show, by: 'console' }),
      })
      const row = await response.json()
      if (!response.ok || row.ok === false) throw Error(row.error || '壁纸服务未确认切换')
      if (typeof row.show !== 'boolean' || (show !== undefined && row.show !== show)) throw Error('壁纸服务未确认切换')
      return { code: 200, body: { ok: true, ...row } }
    } catch (e) {
      return { code: 503, body: { ok: false, error: show === undefined ? '壁纸服务暂不可用' : e.message } }
    }
  }
  return { stopped, status, setGame, wallpaper }
}
