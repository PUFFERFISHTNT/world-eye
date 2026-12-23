#!/usr/bin/env node
/** Start an isolated DSH Web host and publish its address for /lan/v1/host. */
import { spawn } from 'node:child_process'
import { randomUUID, X509Certificate } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { isIPv4 } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { acquireDshWebSupervisor, dshWebStatePath, parseLaunchLine, pidAlive, readDshWeb, readDshWebSupervisor, writeDshWeb } from '../lib/dsh-web.mjs'
import { keepDshWebLoginAlive } from '../lib/dsh-web-keepalive.mjs'

const script = fileURLToPath(import.meta.url)
const stopPath = (id) => join(dirname(dshWebStatePath()), 'dsh-web-stop-' + id)
const privateIp = (ip) => isIPv4(ip) && /^(127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)

function settings(argv) {
  const { values } = parseArgs({ args: argv, options: {
    host: { type: 'string' }, port: { type: 'string', default: '47825' },
    profile: { type: 'string' }, patch: { type: 'string', multiple: true },
    'dsh-home': { type: 'string' }, 'node-entry': { type: 'string' }, 'dsh-path': { type: 'string' },
    'tls-cert': { type: 'string' }, 'tls-key': { type: 'string' },
  } })
  const host = values.host || Object.values(networkInterfaces()).flat().find((item) => item && !item.internal && privateIp(item.address))?.address
  const port = Number(values.port)
  if (!privateIp(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('指定本机私网 IPv4 及有效端口')
  }
  const certPath = values['tls-cert']
  const keyPath = values['tls-key']
  if (Boolean(certPath) !== Boolean(keyPath) || (!host.startsWith('127.') && !certPath)) {
    throw new Error('私网会话必须同时指定 --tls-cert 与 --tls-key；明文只允许在回环地址启动')
  }
  const certificate = certPath ? readFileSync(realpathSync(certPath)) : null
  const leaf = certificate && new X509Certificate(certificate)
  if (leaf && !leaf.checkIP(host)) throw new Error('证书的 IP SAN 必须包含指定的监听地址')
  const baseUrl = new URL(`${certificate ? 'https' : 'http'}://${host}:${port}`).origin
  const home = values['dsh-home']
  if (!home) throw new Error('请用 --dsh-home 指定隔离的 DSH 数据目录')
  const dshHome = realpathSync(resolve(home))
  const defaults = [join(homedir(), '.dsh'), process.env.DSH_HOME].filter(Boolean)
  if (defaults.some((candidate) => {
    const p = existsSync(candidate) ? realpathSync(candidate) : resolve(candidate)
    return dshHome === p || dshHome.startsWith(p + sep) || p.startsWith(dshHome + sep)
  })) throw new Error('隔离目录不能与现役 DSH_HOME 重叠')
  const nodeEntry = values['node-entry'] ? realpathSync(resolve(values['node-entry'])) : null
  if (nodeEntry && values['dsh-path']) throw new Error('只指定一种 DSH 入口')
  const bin = nodeEntry ? process.execPath : values['dsh-path'] || process.env.WE_LAN_DSH || (process.platform === 'win32' ? 'dsh.cmd' : 'dsh')
  if (/\.(?:cmd|bat)$/i.test(bin)) throw new Error('Windows 需指定 --node-entry <DSH 的 Node CLI 文件> 或配置原生 DSH 程序')
  if (values.patch?.length && !process.env.WORLD_EYE_HOME) {
    throw new Error('叠加插件前须显式设置隔离的 WORLD_EYE_HOME')
  }
  const patches = (values.patch || []).flatMap((p) => ['--patch', realpathSync(resolve(p))])
  const profile = values.profile || 'web'
  if (!/^[a-zA-Z0-9_-]+$/.test(profile)) throw new Error('profile 名称无效')
  return { host, port, baseUrl, certificate, dshHome, profile, bin, args: [
    ...(nodeEntry ? [nodeEntry] : []), '--profile', profile, ...patches,
    '--host', host, '--port', String(port), '--no-open',
    ...(certificate ? ['--tls-cert', realpathSync(certPath), '--tls-key', realpathSync(keyPath), '--trusted-host', new URL(baseUrl).host] : []),
  ] }
}

// A login probe that carries the cookie from an earlier exchange renews that
// login; a bare launch token mints a fresh credential fingerprint every time,
// and DSH's login journal would keep every one of them alive for its max age.
function loginCookieSet(headers) {
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : Array.isArray(headers['set-cookie']) ? headers['set-cookie'] : []
  const value = values.find((item) => item.startsWith('dsh-auth-'))
  return value === undefined ? undefined : value.split(';', 1)[0]
}

async function verifyLogin(address, certificate, previousCookie) {
  const url = new URL('/', address.baseUrl)
  url.searchParams.set('token', address.token)
  const timeout = AbortSignal.timeout(5000)
  const headers = previousCookie === undefined ? undefined : { cookie: previousCookie }
  if (!certificate) {
    const response = await fetch(url, { redirect: 'manual', signal: timeout, ...(headers ? { headers } : {}) })
    const granted = loginCookieSet(response.headers)
    await response.body?.cancel()
    return { ok: [302, 303].includes(response.status) && Boolean(granted), cookie: granted ?? previousCookie }
  }
  return new Promise((resolve, reject) => {
    // The explicitly supplied certificate is the trust root for this probe.
    // Standard TLS validation runs before sending the launch token.
    const req = httpsRequest(url, { ca: certificate, signal: timeout, agent: false, ...(headers ? { headers } : {}) }, (response) => {
      const granted = loginCookieSet(response.headers)
      response.resume()
      resolve({ ok: [302, 303].includes(response.statusCode) && Boolean(granted), cookie: granted ?? previousCookie })
    })
    req.once('error', reject)
    req.end()
  })
}

function supervise(argv, { attached = false } = {}) {
  if (attached && !process.connected) throw new Error('附属宿主只允许由世界之眼启动器打开')
  const config = settings(argv)
  // A new paired conversation opens the workspace browser here. Keep the
  // default directory separate from DSH_HOME's credentials and profile files.
  const workspace = attached ? join(config.dshHome, 'workspace') : null
  if (workspace) {
    try { mkdirSync(workspace, { mode: 0o700 }) } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    const stat = lstatSync(workspace)
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (stat.mode & 0o077))) {
      throw new Error('配对宿主的默认工作区必须是本机用户的私有目录')
    }
  }
  const id = randomUUID()
  const release = acquireDshWebSupervisor({ id })
  let child
  try {
    child = spawn(config.bin, config.args, {
      ...(attached ? { cwd: workspace } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        DSH_HOME: config.dshHome,
        WORLD_EYE_ISOLATED_HOST: '1',
        WORLD_EYE_NO_LAN: '1',
      },
    })
  } catch {
    release()
    throw new Error('不能启动 DSH Web 程序')
  }
  const relay = (message) => {
    if (process.connected) process.send(message, () => {})
  }
  let ready = false
  let stopping = false
  let killTimer
  let stopKeepalive = () => {}
  const stop = () => {
    if (stopping) return
    stopping = true
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), 5000)
  }
  const startup = setTimeout(stop, 85000)
  const poll = setInterval(() => { if (existsSync(stopPath(id))) stop() }, 250)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  if (attached) process.once('disconnect', stop)

  // Child output may contain its launch token, a model key, or user data.
  // Drain both streams, retaining only the configured local endpoint and token
  // in the private state record. No transcript, shell, or browser is opened.
  child.stderr.resume()
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let checking = false
  lines.on('line', async (line) => {
    if (ready || stopping || checking) return
    const address = parseLaunchLine(line)
    if (address?.host !== config.host || address.port !== config.port || address.baseUrl !== config.baseUrl) return
    checking = true
    try {
      const login = await verifyLogin(address, config.certificate)
      if (stopping || child.exitCode !== null || child.signalCode !== null) return
      if (!login.ok) throw new Error('DSH web login failed')
      writeDshWeb({ ...address, pid: child.pid, at: Date.now(), profile: config.profile })
      ready = true
      let cookie = login.cookie
      stopKeepalive = keepDshWebLoginAlive(async (probeAddress, probeCertificate) => {
        const probe = await verifyLogin(probeAddress, probeCertificate, cookie)
        if (probe.cookie !== undefined) cookie = probe.cookie
        return probe.ok
      }, address, config.certificate)
      clearTimeout(startup)
      relay({ ready: true, baseUrl: address.baseUrl, pid: child.pid })
    } catch {
      relay({ ready: false })
      stop()
    }
  })
  child.on('error', () => relay({ ready: false }))
  child.on('close', () => {
    stopping = true
    clearTimeout(startup)
    clearTimeout(killTimer)
    clearInterval(poll)
    stopKeepalive()
    lines.close()
    try { rmSync(stopPath(id), { force: true }) } finally { release(ready ? child.pid : undefined) }
    if (!ready) relay({ ready: false })
    if (process.connected) process.disconnect()
    process.exitCode = ready ? 0 : 1
  })
}

async function start(argv) {
  const existing = readDshWeb()
  if (existing) return status()
  settings(argv)
  const child = spawn(process.execPath, [script, 'supervise', ...argv], {
    detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const result = await new Promise((done) => {
    child.once('message', done)
    child.once('error', () => done(null))
    child.once('exit', () => done(null))
    child.once('disconnect', () => done(null))
  })
  if (child.connected) child.disconnect()
  child.unref()
  if (!result?.ready) throw new Error('隔离主机启动未完成；检查端口、DSH CLI 和 profile')
  return status()
}

function status() {
  const info = readDshWeb()
  if (!info) {
    console.log('局域网主机未启动')
    return 1
  }
  console.log(`局域网主机：${info.baseUrl} · ${info.profile || 'web'}`)
  return 0
}

async function stop() {
  const lock = readDshWebSupervisor()
  if (!lock || !pidAlive(lock.pid)) {
    if (readDshWeb()) throw new Error('当前主机由别的安装或旧脚本管理，不通过 PID 强制结束')
    return 0
  }
  writeFileSync(stopPath(lock.id), '', { mode: 0o600 })
  for (let i = 0; i < 35; i++) {
    if (readDshWebSupervisor()?.id !== lock.id) return 0
    await delay(200)
  }
  throw new Error('隔离主机尚未确认停止')
}

const [action = 'status', ...argv] = process.argv.slice(2)
try {
  if (action === 'supervise') supervise(argv)
  else if (action === 'attached') supervise(argv, { attached: true })
  else if (action === 'start') process.exitCode = await start(argv)
  else if (action === 'stop') process.exitCode = await stop()
  else if (action === 'status') process.exitCode = status()
  else throw new Error('用法：dsh-web-lan.mjs start --dsh-home <隔离目录> | status | stop')
} catch (error) {
  console.error(error.code ? `操作失败：${error.code}` : error.message)
  process.exitCode = 1
}
