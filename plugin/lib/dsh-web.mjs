/**
 * 这台机器上的「局域网 dsh web」——R3 主机面板要的那一半（2026-11-28）
 *
 * 背景：手机要能「选这台机器当主机」，靠的不是插件自己的 LAN 口（那只讲
 * /lan/v1/*），而是这台机器上一个 `dsh web`。dsh web 的启动令牌每次重启都会变，
 * 换来的会话 cookie 又绑死 host:port，所以这张纸只做一件事：
 * **把「现在这台上活着的 dsh web 在哪、令牌是什么」写下来，给持有 LAN 令牌的人读。**
 *
 *   ① `GET /lan/v1/host`（lan.mjs 里）读这张纸，没开就照实说 dsh_web_off；
 *   ② `scripts/dsh-web-lan.mjs start/stop/status` 负责起停，写完/删掉这张纸。
 *
 * 纸放在 state/dsh-web.json，权限 0600：里面是启动令牌，等价于「能给这台机器派活」。
 * 进程活着才算数（pid 探活），不靠时间猜——时间只做兜底。
 */
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DSH_WEB_TTL_MS = 7 * 24 * 3600 * 1000

export function rootDir() {
  return process.env.WORLD_EYE_HOME || join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh', 'world-eye')
}

export function dshWebStatePath() {
  return join(rootDir(), 'state', 'dsh-web.json')
}

function supervisorRecordPath(state) {
  return join(dirname(state), 'dsh-web-supervisor.json')
}

const blocked = () => Object.assign(new Error('已有主机运行，或不能确认旧主机已结束'), { code: 'DSH_WEB_HOST_BUSY' })
const validPid = (pid) => Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff
const validOwner = (value) => typeof value?.id === 'string' && /^[a-f0-9-]{36}$/.test(value.id) && validPid(value.pid)

function ownedFile(path) {
  let info
  try { info = lstatSync(path) } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
  if (!info.isFile() || (process.getuid && info.uid !== process.getuid())) throw blocked()
  return true
}

function readOwnedRecord(path) {
  if (!ownedFile(path)) return null
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw blocked()
    return value
  } catch {
    throw blocked()
  }
}

export function readDshWebSupervisor(state = dshWebStatePath()) {
  try {
    const owner = readOwnedRecord(supervisorRecordPath(state))
    return validOwner(owner) ? owner : null
  } catch { return null }
}

function processGone(pid) {
  if (!validPid(pid)) return false
  try { process.kill(pid, 0) } catch (e) { return e.code === 'ESRCH' }
  return false
}

export function acquireDshWebSupervisor({ state = dshWebStatePath(), id }) {
  const lock = supervisorRecordPath(state)
  const guard = join(dirname(state), 'dsh-web-supervisor.sqlite')
  const owner = { id, pid: process.pid }
  if (!validOwner(owner)) throw new Error('DSH Web supervisor ID is invalid')
  mkdirSync(dirname(state), { recursive: true, mode: 0o700 })
  try { closeSync(openSync(guard, 'wx', 0o600)) } catch (e) {
    if (e.code !== 'EEXIST' || !ownedFile(guard)) throw e
  }
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(guard)
  const ours = () => {
    const registered = readDshWebSupervisor(state)
    return registered?.id === id && registered.pid === process.pid
  }
  try {
    // Hold the OS lock for the lifetime of this supervisor. It is released on
    // process death, and serializes inspection/removal of old JSON records.
    try { db.exec('BEGIN IMMEDIATE') } catch (e) {
      if ((e.errcode & 0xff) === 5) throw blocked()
      throw e
    }
    const oldOwner = readOwnedRecord(lock)
    const oldWorker = readOwnedRecord(state)
    if (oldOwner && (!validOwner(oldOwner) || !processGone(oldOwner.pid))) throw blocked()
    // An orphaned worker can survive the supervisor. Do not use the discovery
    // TTL here, and never terminate a process identified only by a disk record.
    if (oldWorker && !processGone(oldWorker.pid)) throw blocked()
    if (oldOwner) unlinkSync(lock)
    writeFileSync(lock, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
    if (oldWorker) {
      try { unlinkSync(state) } catch (e) { unlinkSync(lock); throw e }
    }
  } catch (e) {
    db.close()
    throw e
  }
  let released = false
  return (workerPid) => {
    if (released) return
    released = true
    try {
      if (ours()) {
        try {
          if (validPid(workerPid) && readOwnedRecord(state)?.pid === workerPid) unlinkSync(state)
        } finally { unlinkSync(lock) }
      }
    } finally { db.close() }
  }
}

/** 进程还在不在。EPERM 也算活着（别人家的进程，只是我们没权限 signal）。 */
export function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (e) {
    return e && e.code === 'EPERM'
  }
}

/**
 * `dsh web: http://192.168.50.144:47825/?token=…` 这一行 → {baseUrl, token}。
 * 只认第一段带 token 的 http(s) URL，别把日志里别的东西当地址。
 */
export function parseLaunchLine(text) {
  const raw = String(text || '')
  const m = raw.match(/https?:\/\/\S+?[?&]token=([A-Za-z0-9_\-.]+)/)
  if (!m) return null
  let url
  try {
    url = new URL(m[0])
  } catch {
    return null
  }
  const token = m[1]
  if (!token) return null
  return {
    baseUrl: `${url.protocol}//${url.host}`,
    token,
    host: url.hostname,
    port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
  }
}

function readPrivateDshWebRecord(path) {
  const before = lstatSync(path)
  if (!before.isFile()) return null
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > 4096 ||
        (process.getuid && (opened.uid !== process.getuid() || (opened.mode & 0o077) !== 0))) return null
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally { closeSync(fd) }
}

/**
 * 读这张纸。没有、坏了、进程没了、太旧：都当「没开」，返回 null。
 * @param {{now?: number, ttlMs?: number, alive?: (pid: number) => boolean, path?: string, privateRecord?: boolean}} opts
 */
export function readDshWeb(opts = {}) {
  const now = opts.now ?? Date.now()
  const ttl = opts.ttlMs ?? DSH_WEB_TTL_MS
  const alive = opts.alive ?? pidAlive
  const p = opts.path || dshWebStatePath()
  let raw
  try {
    raw = opts.privateRecord ? readPrivateDshWebRecord(p) : JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl : ''
  const token = typeof raw.token === 'string' ? raw.token : ''
  const pid = Number(raw.pid) || 0
  const at = Number(raw.at) || 0
  if (!/^https?:\/\/[^/]+$/.test(baseUrl) || !token) return null
  if (at && now - at > ttl) return null
  if (pid && !alive(pid)) return null
  return { baseUrl, token, pid, at, profile: typeof raw.profile === 'string' ? raw.profile : '' }
}

/** 写这张纸：先写临时文件再改名，读的人不会读到半截；0600，只有自己能读。 */
export function writeDshWeb(info, opts = {}) {
  const p = opts.path || dshWebStatePath()
  mkdirSync(join(p, '..'), { recursive: true })
  const payload = {
    baseUrl: info.baseUrl,
    token: info.token,
    pid: Number(info.pid) || 0,
    at: Number(info.at) || Date.now(),
    profile: info.profile || '',
  }
  const tmp = `${p}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 })
  renameSync(tmp, p)
  try {
    chmodSync(p, 0o600)
  } catch {}
  return payload
}

export function clearDshWeb(opts = {}) {
  const p = opts.path || dshWebStatePath()
  try {
    if (existsSync(p)) unlinkSync(p)
  } catch {}
}
