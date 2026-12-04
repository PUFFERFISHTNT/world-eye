#!/usr/bin/env node
/**
 * resume-scan.mjs —— 每分钟看一眼：有没有「被报错打断、但没接上」的班
 * ============================================================================
 * 为什么单独一个进程（2026-11-25 04:0x）：
 *   门房值守（door-attendant.mjs）是常驻进程，改它的退出处理要重启才生效，
 *   而重启会把正在说话的那一班掐掉。所以把「发现 + 续跑」放到 launchd 每分钟
 *   起一次的小进程里 —— 它每次读最新代码，不用重启任何东西。
 *
 * 平时不管：没有 abnormal.json / 已处理 / 10 分钟内刚接过 → 立刻退出（只 stat 几个文件）。
 * 判据不认日志里的字：交给 resume-session.mjs 读内核最后一条 turn/end（error 才续）。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { tideRunMayContainNativeText } from '../lib/host/presence-mailbox.mjs'

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const WORLD = process.env.WORLD_EYE_HOME || join(HOME, 'world-eye')
const DOOR = join(HOME, 'world-eye-door')
const ABNORMAL = join(DOOR, 'abnormal.json')
const SCAN = join(WORLD, 'state', 'resume-scan.json')
const PLUGIN = join(HOME, 'plugins', 'dsh-world-eye')

const readJson = (p, d = null) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
const writeJson = (p, o) => { try { mkdirSync(join(WORLD, 'state'), { recursive: true }); writeFileSync(p, JSON.stringify(o, null, 2)) } catch { /* ignore */ } }

// 活着的锁主始终优先；旧文件的时间不能说明在岸是否结束。
try {
  const pid = Number(readJson(join(DOOR, 'session.lock'))?.pid)
  if (pid > 0) { process.kill(pid, 0); process.exit(0) }
} catch { /* ignore */ }

if (!existsSync(ABNORMAL)) process.exit(0)
const a = readJson(ABNORMAL, null)
if (!a || !a.at || a.handled) process.exit(0)
if (Date.now() - Number(a.at) > 30 * 60_000) process.exit(0)
const startedAt = Number(a.startedAt)
if (!startedAt || Number(readJson(join(DOOR, 'stop.json'))?.at || 0) >= startedAt) process.exit(0)

const last = readJson(SCAN, {}) || {}
if (Number(last.at || 0) > Date.now() - 10 * 60_000 && Number(last.forAt || 0) === Number(a.at)) process.exit(0)

const runAt = Number(a.startedAt || a.runAt || a.at)
if (process.env.WORLD_EYE_TIDE_ATTEMPT || tideRunMayContainNativeText(WORLD, { kind: 'present', at: runAt })) process.exit(0)
writeJson(SCAN, { at: Date.now(), forAt: Number(a.at), code: a.code, via: 'resume-scan' })

const p = spawn(process.execPath, [
  join(PLUGIN, 'scripts', 'resume-session.mjs'),
  '--kind', 'door', '--cwd', DOOR, '--since', String(startedAt), '--run-at', String(runAt), '--match-start',
  ...(a.marker ? ['--marker', a.marker] : []),
], { detached: true, stdio: 'ignore', env: { ...process.env, WORLD_EYE_HOME: WORLD } })
p.unref()
process.exit(0)
