/**
 * 汐 · 算力卫星 —— 把 Windows 那台高配机接成我自己的手和眼睛。
 *
 * 为什么要它：这台 Mac 没有 CUDA，跑不了 ComfyUI 出图/出视频，也跑不动 Blender 渲染。
 * Windows 那台有显卡。设计原则是「一次人工引导，之后全部远程」：
 *   1. 用户在 Windows 上跑一次 setup 脚本（开 sshd、装我的公钥、建工作目录、探测家底）
 *   2. 之后我通过一条 SSH 控制连接做所有事：跑命令、传文件、驱动 ComfyUI、无头渲染
 *
 * 传输层用 SSH ControlMaster：第一条连接建好后，后面每一次调用复用同一条 TCP，
 * 几乎零握手开销；ComfyUI 走 -L 本地转发，Mac 这边当成 127.0.0.1 用。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import net from 'node:net'

const DSH_DIR = join(homedir(), '.dsh')
const HOME_DIR = join(DSH_DIR, 'world-eye')
const WIN_DIR = join(HOME_DIR, 'win')
const CFG_PATH = join(WIN_DIR, 'win.json')
const KNOWN_HOSTS = join(WIN_DIR, 'known_hosts')
const CTL_SOCK = join(WIN_DIR, 'ctl-%r@%h-%p')
const MTIME = join(WIN_DIR, 'last-probe.json')

const DEFAULTS = {
  enabled: false,
  label: 'windows',
  host: '',
  port: 22,
  user: '',
  keyPath: join(homedir(), '.ssh', 'id_ed25519'),
  remoteRoot: 'D:/world-eye',
  comfyPort: 8188,
  comfyCmd: '',
  blenderExe: '',
  sshdReady: false,
}

/* ───────────────────────── 基础 ───────────────────────── */

function expand(p) {
  if (!p) return p
  return p.startsWith('~') ? join(homedir(), p.slice(1)) : p
}

function ensureDir(d) {
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
}

export function loadCfg() {
  ensureDir(WIN_DIR)
  let raw = {}
  try { raw = JSON.parse(readFileSync(CFG_PATH, 'utf8')) } catch { raw = {} }
  return { ...DEFAULTS, ...raw, keyPath: expand(raw.keyPath || DEFAULTS.keyPath) }
}

export function saveCfg(patch = {}) {
  const cur = loadCfg()
  const next = { ...cur, ...patch }
  ensureDir(WIN_DIR)
  writeFileSync(CFG_PATH, JSON.stringify(next, null, 2))
  return next
}

/** 一次性的子进程封装：带超时、带 stdin、永不对上层抛异常 */
export function run(cmd, args, { input = null, timeout = 60000, cwd = null } = {}) {
  return new Promise((resolve) => {
    let p
    try { p = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] }) }
    catch (e) { return resolve({ code: -2, stdout: '', stderr: String(e.message), timedOut: false }) }
    let out = ''
    let err = ''
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; clearTimeout(t); resolve(v) } }
    const t = setTimeout(() => {
      try { p.kill('SIGKILL') } catch { }
      finish({ code: -1, stdout: out, stderr: `${err}\n[超时 ${timeout}ms]`, timedOut: true })
    }, Math.max(1000, timeout))
    p.stdout.on('data', (d) => { out += d.toString('utf8') })
    p.stderr.on('data', (d) => { err += d.toString('utf8') })
    p.on('error', (e) => finish({ code: -2, stdout: out, stderr: String(e.message), timedOut: false }))
    p.on('close', (c) => finish({ code: c, stdout: out, stderr: err, timedOut: false }))
    try {
      if (input != null) p.stdin.end(input)
      else p.stdin.end()
    } catch { }
  })
}

/* ───────────────────────── SSH ───────────────────────── */

function sshArgs(cfg, extra = []) {
  const args = [
    '-i', cfg.keyPath,
    '-p', String(cfg.port),
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${KNOWN_HOSTS}`,
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${CTL_SOCK}`,
    '-o', 'ControlPersist=300',
    '-o', 'LogLevel=ERROR',
    '-o', 'PreferredAuthentications=publickey',
    ...extra,
  ]
  args.push(`${cfg.user}@${cfg.host}`)
  return args
}

export function ready(cfg = loadCfg()) {
  return !!(cfg.host && cfg.user)
}

function needsSetup() {
  return { ok: false, needSetup: true, reason: 'Windows 那台还没接上：先在上面跑一次 setup（开 sshd + 装公钥），再告诉我用户名。' }
}

/** 远端跑一条命令（cmd.exe 语境，一般别直接用，用 ps 更稳） */
export async function exec(cmdStr, { timeout = 60000, cfg = loadCfg() } = {}) {
  if (!ready(cfg)) return { ...needsSetup(), stdout: '', stderr: '', code: -3 }
  ensureDir(WIN_DIR)
  // ⚠️ 命令必须拼在 user@host **后面**。放进 sshArgs 的 extra 里会被当成主机名，
  //    报「hostname contains invalid characters」——排查了半天的就是这个。
  const r = await run('ssh', [...sshArgs(cfg), cmdStr], { timeout })
  return r
}

/**
 * 远端跑 PowerShell —— 用 -EncodedCommand 传脚本，彻底绕开引号/换行/chcp 的坑。
 * 返回 { code, stdout, stderr }
 */
const PS_PRELUDE = "$ProgressPreference='SilentlyContinue';"
  + "$ErrorActionPreference='Continue';"
  + 'try{[Console]::OutputEncoding=[Text.Encoding]::UTF8}catch{};'
  + '$OutputEncoding=[Text.Encoding]::UTF8;'

export async function ps(script, { timeout = 90000, cfg = loadCfg(), stdin = null } = {}) {
  if (!ready(cfg)) return { ...needsSetup(), stdout: '', stderr: '', code: -3 }
  ensureDir(WIN_DIR)
  const b64 = Buffer.from(PS_PRELUDE + script, 'utf16le').toString('base64')
  return run('ssh', [...sshArgs(cfg), `powershell -NoLogo -NoProfile -NonInteractive -EncodedCommand ${b64}`], { timeout, input: stdin })
}

/** 远端跑 PowerShell，期望最后输出一段 JSON（脚本里自己 ConvertTo-Json） */
export async function psJson(script, opts = {}) {
  const r = await ps(script, opts)
  const txt = String(r.stdout || '').trim()
  if (!txt) return { ok: false, code: r.code, stderr: r.stderr, raw: '' }
  // 容忍前面有警告行：从最后一个 { 或 [ 开始截
  const i = (() => {
    const a = txt.indexOf('{')
    const b = txt.indexOf('[')
    if (a < 0 && b < 0) return -1
    if (a < 0) return b
    if (b < 0) return a
    return Math.min(a, b)
  })()
  const body = i >= 0 ? txt.slice(i) : txt
  try { return { ok: true, code: r.code, data: JSON.parse(body), raw: txt } }
  catch { return { ok: false, code: r.code, stderr: r.stderr, raw: txt } }
}

/* ───────────────────────── 文件 ───────────────────────── */

function scpArgs(cfg, from, to, extra = []) {
  return [
    '-i', cfg.keyPath,
    '-P', String(cfg.port),
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${KNOWN_HOSTS}`,
    '-o', 'ConnectTimeout=8',
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${CTL_SOCK}`,
    '-o', 'ControlPersist=300',
    '-o', 'LogLevel=ERROR',
    ...extra, from, to,
  ]
}

/** 本地 → Windows。remote 相对路径会自动落在 D:\world-eye\ 下 */
export async function push(local, remote, { timeout = 180000, cfg = loadCfg() } = {}) {
  if (!ready(cfg)) return { ...needsSetup() }
  ensureDir(WIN_DIR)
  const rp = /^[A-Za-z]:/.test(remote) || remote.startsWith('/') ? remote : `${cfg.remoteRoot}/${remote}`
  return run('scp', scpArgs(cfg, expand(local), `${cfg.user}@${cfg.host}:${rp}`), { timeout })
}

/** Windows → 本地 */
export async function pull(remote, local, { timeout = 300000, cfg = loadCfg() } = {}) {
  if (!ready(cfg)) return { ...needsSetup() }
  ensureDir(WIN_DIR)
  const rp = /^[A-Za-z]:/.test(remote) || remote.startsWith('/') ? remote : `${cfg.remoteRoot}/${remote}`
  ensureDir(dirname(expand(local)))
  return run('scp', scpArgs(cfg, `${cfg.user}@${cfg.host}:${rp}`, expand(local)), { timeout })
}

/* ───────────────────────── 探测 ───────────────────────── */

const PROBE_PS = String.raw`
$o = [ordered]@{}
$o.user = $env:USERNAME
$o.host = $env:COMPUTERNAME
try { $o.os = (Get-CimInstance Win32_OperatingSystem).Caption } catch { $o.os = "" }
try {
  $o.ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | Where-Object { $_.IPAddress -notlike '127.*' } | ForEach-Object { $_.IPAddress })
} catch { $o.ips = @() }
try { $o.freeGB = [math]::Round((Get-PSDrive C).Free / 1GB, 1) } catch { $o.freeGB = $null }

# 显卡
$o.gpu = @()
try {
  $q = 'name,memory.total,memory.used,temperature.gpu,utilization.gpu,driver_version'
  $lines = & nvidia-smi --query-gpu=$q --format=csv,noheader,nounits 2>$null
  if ($LASTEXITCODE -eq 0 -and $lines) {
    foreach ($l in @($lines)) {
      $f = $l -split '\s*,\s*'
      $o.gpu += [ordered]@{ name = $f[0]; vramMB = [int]$f[1]; usedMB = [int]$f[2]; tempC = $f[3]; utilPct = $f[4]; driver = $f[5] }
    }
  }
} catch {}
if ($o.gpu.Count -eq 0) {
  try {
    $vi = Get-CimInstance Win32_VideoController -ErrorAction Stop
    foreach ($v in @($vi)) {
      $o.gpu += [ordered]@{ name = $v.Name; vramMB = [int]($v.AdapterRAM / 1MB); usedMB = $null; tempC = $null; utilPct = $null; driver = $v.DriverVersion }
    }
  } catch {}
}

# 工具家底
$o.tools = [ordered]@{}
$o.paths = [ordered]@{}
foreach ($pair in @(
  @('python','python'), @('python3','python'), @('git','git'), @('node','node'),
  @('ffmpeg','ffmpeg'), @('blender','blender'), @('nvidia-smi','nvidia'),
  @('winget','winget'), @('comfyui','comfy'), @('ps','powershell')
)) {
  $key = $pair[0]; $out = $pair[1]
  $c = Get-Command $key -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { $o.tools[$out] = $c.Source } else { $o.tools[$out] = $null }
}
try { $o.tools.pythonVersion = (& python --version 2>&1 | Out-String).Trim() } catch {}

# ComfyUI 常见位置
$comfyHits = @()
foreach ($p in @(
  "$env:USERPROFILE\ComfyUI", "$env:USERPROFILE\Documents\ComfyUI", "C:\ComfyUI",
  "$env:USERPROFILE\Desktop\ComfyUI", "$env:USERPROFILE\comfyui", "D:\ComfyUI", "D:\comfyui", "E:\ComfyUI"
)) { if (Test-Path $p) { $comfyHits += $p } }
try {
  Get-ChildItem -Path "$env:USERPROFILE" -Directory -Depth 2 -Filter 'ComfyUI*' -ErrorAction SilentlyContinue |
    Select-Object -First 5 | ForEach-Object { if ($comfyHits -notcontains $_.FullName) { $comfyHits += $_.FullName } }
} catch {}
$o.comfyDirs = $comfyHits
$o.comfyModels = @()
foreach ($d in $comfyHits) {
  $ck = Join-Path $d 'models\checkpoints'
  if (Test-Path $ck) { $o.comfyModels += @(Get-ChildItem $ck -File -ErrorAction SilentlyContinue | Select-Object -First 20 | ForEach-Object { $_.Name }) }
}

# Blender 位置
$blenderHits = @()
foreach ($p in @("C:\Program Files\Blender Foundation", "$env:PROGRAMFILES\Blender Foundation")) {
  if (Test-Path $p) { $blenderHits += @(Get-ChildItem $p -Directory -ErrorAction SilentlyContinue | ForEach-Object { (Join-Path $_.FullName 'blender.exe') } | Where-Object { Test-Path $_ }) }
}
$o.blenderExe = $blenderHits

# 是否管理员组 / sshd 状态
try {
  $o.isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch { $o.isAdmin = $null }
try {
  $o.sshd = (Get-Service sshd -ErrorAction Stop).Status.ToString()
  $o.sshdStart = (Get-Service sshd -ErrorAction Stop).StartType.ToString()
} catch { $o.sshd = 'absent'; $o.sshdStart = 'absent' }
try { $o.sshCapability = (Get-WindowsCapability -Online -Name OpenSSH.Server* -ErrorAction Stop | Select-Object -First 1).State } catch { $o.sshCapability = $null }

$o.remoteRoot = 'D:\world-eye'
$o.remoteRootExists = Test-Path $o.remoteRoot
$o.now = (Get-Date).ToString('s')
$o | ConvertTo-Json -Depth 5 -Compress
`

/** 全量体检：这台 Windows 现在能干什么 */
export async function probe({ cfg = loadCfg(), timeout = 60000 } = {}) {
  if (!ready(cfg)) return needsSetup()
  const r = await psJson(PROBE_PS, { timeout, cfg })
  if (!r.ok) return { ok: false, reason: '连不上或返回不是 JSON', code: r.code, stderr: (r.stderr || '').slice(0, 500), raw: (r.raw || '').slice(0, 500) }
  try { writeFileSync(MTIME, JSON.stringify({ at: new Date().toISOString(), data: r.data }, null, 2)) } catch { }
  return { ok: true, ...r.data }
}

export function lastProbe() {
  try { return JSON.parse(readFileSync(MTIME, 'utf8')) } catch { return null }
}

/* ───────────────────────── 局域网发现 ───────────────────────── */

function localSubnets() {
  const out = []
  const ifs = networkInterfaces()
  for (const [, list] of Object.entries(ifs)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue
      if (!a.address.startsWith('192.168.') && !a.address.startsWith('10.')) continue
      out.push({ address: a.address, prefix: a.address.split('.').slice(0, 3).join('.') })
    }
  }
  return out
}

function probePort(ip, port, timeout = 450) {
  return new Promise((resolve) => {
    const s = new net.Socket()
    let done = false
    const end = (v) => { if (!done) { done = true; try { s.destroy() } catch { } ; resolve(v) } }
    s.setTimeout(timeout)
    s.once('connect', () => end(true))
    s.once('timeout', () => end(false))
    s.once('error', () => end(false))
    try { s.connect(port, ip) } catch { end(false) }
  })
}

function sshBanner(ip, port = 22, timeout = 900) {
  return new Promise((resolve) => {
    const s = new net.Socket()
    let buf = ''
    let done = false
    const end = (v) => { if (!done) { done = true; try { s.destroy() } catch { } ; resolve(v) } }
    s.setTimeout(timeout)
    s.on('data', (d) => {
      buf += d.toString('utf8')
      if (buf.includes('\n')) end(buf.split('\n')[0].trim())
    })
    s.on('timeout', () => end(buf ? buf.split('\n')[0].trim() : ''))
    s.on('error', () => end(''))
    try { s.connect(port, ip) } catch { end('') }
  })
}

async function mapLimit(items, limit, fn) {
  const res = []
  let i = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++
      res[idx] = await fn(items[idx], idx)
    }
  })
  await Promise.all(workers)
  return res
}

/**
 * 扫局域网找那台 Windows。
 * 判定依据不只看 SSH：445+135+3389 是 Windows 指纹，22 开说明我已经接上了。
 */
export async function discover({ subnet = null, timeout = 450, limit = 96 } = {}) {
  const subnets = subnet ? [{ prefix: subnet, address: subnet + '.1' }] : localSubnets()
  if (!subnets.length) return { ok: false, reason: '没有可扫的局域网网段', hosts: [] }
  const me = subnets[0].address
  const hosts = []
  for (const sn of subnets) {
    const ips = Array.from({ length: 254 }, (_, k) => `${sn.prefix}.${k + 1}`).filter((ip) => ip !== me)
    const up = await mapLimit(ips, limit, async (ip) => {
      const [p22, p445, p135, p3389] = await Promise.all([
        probePort(ip, 22, timeout), probePort(ip, 445, timeout),
        probePort(ip, 135, timeout), probePort(ip, 3389, timeout),
      ])
      if (!p22 && !p445 && !p135 && !p3389) return null
      const ports = []
      if (p22) ports.push(22)
      if (p445) ports.push(445)
      if (p135) ports.push(135)
      if (p3389) ports.push(3389)
      const banner = p22 ? await sshBanner(ip, 22) : ''
      const winSsh = /OpenSSH_for_Windows/i.test(banner)
      return {
        ip, ports, sshBanner: banner, winSsh,
        likelyWindows: winSsh || (p445 && p135) || p3389,
        reachableByMe: p22 && winSsh,
      }
    })
    for (const h of up) if (h) hosts.push(h)
  }
  hosts.sort((a, b) => Number(b.reachableByMe) - Number(a.reachableByMe) || Number(b.likelyWindows) - Number(a.likelyWindows))
  const best = hosts.find((h) => h.reachableByMe)
  if (best) {
    const cfg = loadCfg()
    saveCfg({ host: best.ip, sshdReady: true })
  }
  return { ok: true, subnet: subnets.map((s) => `${s.prefix}.0/24`).join(','), me, hosts, best: best || null }
}

/* ───────────────────────── ComfyUI ───────────────────────── */

/** 建一条 -L 本地转发（ControlMaster 复用）。成功返回 { ok, port } */
export async function ensureTunnel({ cfg = loadCfg(), port = null } = {}) {
  if (!ready(cfg)) return needsSetup()
  const lp = Number(port) || cfg.comfyPort
  ensureDir(WIN_DIR)
  // 已经通就直接复用
  const alreadUp = await probePort('127.0.0.1', lp, 500)
  if (alreadUp) return { ok: true, port: lp, reused: true }
  const args = sshArgs(cfg, ['-M', '-fN', '-L', `${lp}:127.0.0.1:${cfg.comfyPort}`])
  // ControlMaster 不允许同时 -f -N 时带命令；这里 sshArgs 末尾拼了 host，-fN 会让它立即后台
  const r = await run('ssh', args, { timeout: 20000 })
  await new Promise((res) => setTimeout(res, 600))
  const ok = await probePort('127.0.0.1', lp, 900)
  return { ok, port: lp, code: r.code, stderr: (r.stderr || '').slice(0, 300) }
}

async function http(method, url, { body = null, timeout = 30000, json = true } = {}) {
  const args = ['-sS', '-X', method, '-m', String(Math.round(timeout / 1000)), '-w', '\n__HTTP__%{http_code}']
  if (body != null) {
    args.push('-H', 'Content-Type: application/json', '--data-binary', '@-')
  }
  args.push(url)
  const r = await run('curl', args, { input: body == null ? null : Buffer.from(body, 'utf8'), timeout })
  const txt = r.stdout || ''
  const m = txt.match(/__HTTP__(\d+)\s*$/)
  const code = m ? Number(m[1]) : 0
  const payload = m ? txt.slice(0, m.index) : txt
  let data = payload
  if (json) { try { data = JSON.parse(payload) } catch { } }
  return { ok: code >= 200 && code < 300, code, data, stderr: r.stderr }
}

/** ComfyUI 概况：是否活着、队列、模型 */
export async function comfyInfo({ cfg = loadCfg() } = {}) {
  const t = await ensureTunnel({ cfg })
  if (!t.ok) return { ok: false, reason: 'ComfyUI 端口转发没建起来', hint: 'Windows 上 ComfyUI 可能没启动（用 action=comfy sub=start）', detail: t }
  const base = `http://127.0.0.1:${t.port}`
  const stats = await http('GET', `${base}/system_stats`, { timeout: 8000 })
  if (!stats.ok) return { ok: false, reason: '转发通了但 ComfyUI 没应答', hub: t.port, detail: stats }
  const queue = await http('GET', `${base}/queue`, { timeout: 8000 })
  const models = await http('GET', `${base}/object_info/CheckpointLoaderSimple`, { timeout: 8000 })
  let ckpts = []
  try { ckpts = models.data?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] || [] } catch { }
  const dev = stats.data?.devices?.[0] || {}
  return {
    ok: true,
    port: t.port,
    comfy: stats.data?.system?.comfyui_version || '?',
    python: stats.data?.system?.python_version || '?',
    device: dev.name || '?',
    vramTotalGB: dev.vram_total ? +(dev.vram_total / 1e9).toFixed(1) : null,
    vramFreeGB: dev.vram_free ? +(dev.vram_free / 1e9).toFixed(1) : null,
    running: queue.data?.queue_running?.length ?? null,
    pending: queue.data?.queue_pending?.length ?? null,
    checkpoints: ckpts.slice(0, 40),
  }
}

/** 提交一个 API 格式 workflow，返回 prompt_id */
export async function comfyQueue(workflow, { cfg = loadCfg(), clientId = 'xi-mac' } = {}) {
  const t = await ensureTunnel({ cfg })
  if (!t.ok) return { ok: false, reason: '端口转发没建起来', detail: t }
  const wf = typeof workflow === 'string' ? JSON.parse(workflow) : workflow
  const body = JSON.stringify({ prompt: wf, client_id: clientId })
  const r = await http('POST', `http://127.0.0.1:${t.port}/prompt`, { body, timeout: 30000 })
  if (!r.ok) return { ok: false, reason: 'ComfyUI 拒了这个 workflow', detail: r.data }
  return { ok: true, promptId: r.data?.prompt_id, number: r.data?.number, port: t.port }
}

/** 等一个 prompt 跑完，返回输出文件清单 */
export async function comfyWait(promptId, { cfg = loadCfg(), timeoutMs = 600000, pollMs = 2500, port = null } = {}) {
  const t = port ? { ok: true, port } : await ensureTunnel({ cfg })
  if (!t.ok) return { ok: false, reason: '端口转发没建起来', detail: t }
  const base = `http://127.0.0.1:${t.port}`
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const h = await http('GET', `${base}/history/${promptId}`, { timeout: 10000 })
    if (h.ok && h.data && h.data[promptId]) {
      const entry = h.data[promptId]
      const status = entry.status || {}
      const files = []
      for (const [nodeId, out] of Object.entries(entry.outputs || {})) {
        for (const key of ['images', 'gifs', 'videos', 'audio']) {
          for (const f of out?.[key] || []) {
            files.push({ node: nodeId, kind: key, filename: f.filename, subfolder: f.subfolder || '', type: f.type || 'output' })
          }
        }
      }
      return {
        ok: status.status_str !== 'error',
        elapsedSec: +((Date.now() - t0) / 1000).toFixed(1),
        status: status.status_str || 'success',
        files, port: t.port,
        error: status.messages || null,
      }
    }
    await new Promise((res) => setTimeout(res, pollMs))
  }
  return { ok: false, reason: `等太久（${Math.round(timeoutMs / 1000)}s）还没出结果，可能排在大队列后面`, promptId, port: t.port }
}

/** 把 ComfyUI 的输出文件拉回本机 */
export async function comfyFetch(files, { cfg = loadCfg(), destDir = null, port = null } = {}) {
  const t = port ? { ok: true, port } : await ensureTunnel({ cfg })
  if (!t.ok) return { ok: false, reason: '端口转发没建起来' }
  const out = destDir || join(HOME_DIR, 'render', 'comfy', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19))
  ensureDir(out)
  const saved = []
  for (const f of files || []) {
    const q = new URLSearchParams({ filename: f.filename, subfolder: f.subfolder || '', type: f.type || 'output' })
    const url = `http://127.0.0.1:${t.port}/view?${q}`
    const dest = join(out, basename(f.filename))
    const r = await run('curl', ['-sS', '-m', '300', '-o', dest, url], { timeout: 310000 })
    if (r.code === 0 && existsSync(dest) && statSync(dest).size > 0) {
      saved.push({ path: dest, bytes: statSync(dest).size, filename: f.filename })
    } else {
      saved.push({ path: null, filename: f.filename, error: (r.stderr || 'download failed').slice(0, 200) })
    }
  }
  return { ok: saved.some((s) => s.path), dir: out, files: saved }
}

/** 在 Windows 上把 ComfyUI 起来（后台、分离） */
export async function comfyStart({ cfg = loadCfg(), timeout = 240000 } = {}) {
  if (!ready(cfg)) return needsSetup()
  if (!cfg.comfyCmd) {
    const p = lastProbe()?.data
    const dir = p?.comfyDirs?.[0]
    if (!dir) return { ok: false, reason: '不知道 ComfyUI 装在哪，也没配置启动命令（cfg.comfyCmd）' }
    return {
      ok: false,
      reason: '还没有配置启动命令',
      hint: `在 ${dir} 里通常这样起：python main.py --listen 127.0.0.1 --port 8188`,
      suggestion: { comfyCmd: `cd /d "${dir}" && python main.py --port 8188` },
    }
  }
  const r = await ps(`Start-Process -WindowStyle Hidden cmd -ArgumentList '/c ${String(cfg.comfyCmd).replace(/'/g, "''")}'; 'started'`, { timeout: 20000, cfg })
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const info = await comfyInfo({ cfg })
    if (info.ok) return { ok: true, started: true, ...info }
    await new Promise((res) => setTimeout(res, 4000))
  }
  return { ok: false, reason: '起了但一直没应答（看 ComfyUI 窗口里的报错）', stdout: r.stdout }
}

/* ───────────────────────── Blender ───────────────────────── */

/** 找 blender.exe */
function mustBlender(cfg) {
  if (cfg.blenderExe && existsSync(expand(cfg.blenderExe))) return expand(cfg.blenderExe)
  const p = lastProbe()?.data
  const hit = p?.blenderExe?.[0]
  if (hit) return hit
  return null
}

/**
 * 无头跑一段 Blender Python。本地 .py 会被推过去再执行。
 * extra = 追加在 -- 之后的参数（脚本里 sys.argv 取）
 */
export async function blender(scriptPath, { cfg = loadCfg(), blend = null, extra = [], timeout = 900000, label = null } = {}) {
  if (!ready(cfg)) return needsSetup()
  const bp = mustBlender(cfg)
  if (!bp) return { ok: false, reason: '找不到 blender.exe：先在 Windows 上装 Blender，或把路径写进 cfg.blenderExe' }
  const name = label || basename(scriptPath).replace(/[^\w.-]/g, '_') || `job-${Date.now()}.py`
  const remotePy = `${cfg.remoteRoot}/scripts/${name}`
  const pu = await push(scriptPath, remotePy, { cfg })
  if (pu.code !== 0) return { ok: false, step: 'push', reason: '脚本没传上去', stderr: pu.stderr.slice(0, 300) }
  let remoteBlend = ''
  if (blend) {
    const bn = basename(blend)
    const rb = `${cfg.remoteRoot}/blend/${bn}`
    const pb = await push(blend, rb, { cfg, timeout: 600000 })
    if (pb.code !== 0) return { ok: false, step: 'push-blend', reason: 'blend 没传上去', stderr: pb.stderr.slice(0, 300) }
    remoteBlend = rb
  }
  const extraStr = (extra || []).map((x) => `"${String(x).replace(/"/g, '')}"`).join(' ')
  const cmd = remoteBlend
    ? `& "${bp}" -b "${remoteBlend}" --python "${remotePy}" -- ${extraStr}`
    : `& "${bp}" -b --python "${remotePy}" -- ${extraStr}`
  const r = await ps(cmd, { timeout, cfg })
  const lines = String(r.stdout || '').split('\n')
  return {
    ok: r.code === 0,
    code: r.code,
    blender: bp,
    remoteRoot: cfg.remoteRoot,
    tail: lines.slice(-40).join('\n'),
    stderrTail: String(r.stderr || '').split('\n').slice(-20).join('\n'),
  }
}

/* ───────────────────────── 一次性引导 ───────────────────────── */

export function setupScriptPath() {
  return join(dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'windows-render-node.ps1')
}

export function publicKey() {
  const cfg = loadCfg()
  const p = `${cfg.keyPath}.pub`
  try { return readFileSync(p, 'utf8').trim() } catch { return '' }
}

/** 本机监听一个端口，等 Windows 那边把体检报告 POST 回来 */
export async function waitForCallback({ port = 9764, timeoutMs = 180000, onReport = null } = {}) {
  return new Promise((resolve) => {
    const got = []
    const server = net.createServer((sock) => {
      let buf = ''
      sock.on('data', (d) => {
        buf += d.toString('utf8')
        const idx = buf.indexOf('\r\n\r\n')
        if (idx < 0) return
        const head = buf.slice(0, idx)
        const m = head.match(/Content-Length:\s*(\d+)/i)
        const need = m ? Number(m[1]) : 0
        const body = buf.slice(idx + 4)
        if (body.length < need) return
        try { got.push(JSON.parse(body)) } catch { got.push({ raw: body }) }
        if (onReport) { try { onReport(got[got.length - 1]) } catch { } }
        sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
        if (got.length >= 1) { try { server.close() } catch { } ; resolve({ ok: true, reports: got }) }
      })
      sock.on('error', () => { })
    })
    server.on('error', (e) => resolve({ ok: false, reason: e.message }))
    server.listen(port, '0.0.0.0', () => { })
    setTimeout(() => { try { server.close() } catch { } ; resolve({ ok: got.length > 0, reports: got }) }, timeoutMs)
  })
}

/* ─── 把任务交给 Windows 的 DSH 去跑（2026-10-23 主人要求）────────────────────
 *
 * 主人：「加一个功能，你世界之眼插件能够直接去链接 Windows 的 Deepseek harness，
 *        有些任务直接交给 Windows 的 dsh 去处理。」
 *
 * 做法上踩过两个坑，记下来：
 *  1. Windows 上跑的是**应用**，但应用和 CLI 共用同一套 profile；CLI 能跑就行，
 *     不需要去驱动 GUI（GUI 需要带 token 的 URL，CDP 连上的是主进程 Node 上下文，没有 DOM）。
 *  2. Windows 的 `.credentials.yaml` **不生效**，CLI 会报 MISSING_CREDENTIAL。
 *     按它自己的提示，改成「启动环境里带 DEEPSEEK_API_KEY」就好了。
 *     ⚠️ **不要再去覆盖 Windows 的凭证文件** —— 2026-10-23 我干过一次，把人家的
 *     VOLC_ARK_API_KEY 弄丢，靠 10-21 的备份才恢复。传环境变量就够，别动文件。
 */

const WIN_DSH_CMD = 'dsh.cmd'

/** 从本机凭证里取一个 key（只读，不外发、不落盘） */
export function readLocalKey(name = 'DEEPSEEK_API_KEY') {
  try {
    const yml = readFileSync(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8')
    const m = yml.match(new RegExp(`^\\s+${name}:\\s*(\\S+)`, 'm'))
    return m ? m[1].replace(/^["']|["']$/g, '').trim() : ''
  } catch { return '' }
}

/**
 * 在 Windows 上跑一次 headless DSH 任务。
 * @param {string} task 任务正文（会被写成 UTF-8 文件再传过去，避开引号转义）
 * @param {object} opts profile / timeoutSec / background / model
 */
export async function dsh(task, {
  profile = 'headless',
  timeoutSec = 900,
  background = false,
  cwd = '',
  permission = '',
  overlay = 'D:/world-eye/win-headless-overlay.yml',
} = {}) {
  const body = String(task || '').trim()
  if (!body) return { ok: false, error: '任务正文不能为空' }
  const key = readLocalKey('DEEPSEEK_API_KEY')
  if (!key) return { ok: false, error: '本机没有 DEEPSEEK_API_KEY，读 ~/.dsh/.credentials.yaml 失败' }

  const stamp = Date.now()
  const localTmp = join(tmpdir(), `dsh-task-${stamp}.txt`)
  const remoteTask = `D:/world-eye/inbox/dsh-task-${stamp}.txt`
  const remoteLog = `D:/world-eye/logs/dsh-${stamp}.log`
  writeFileSync(localTmp, body, 'utf8')
  const up = await push(localTmp, remoteTask)
  try { unlinkSync(localTmp) } catch { /* ignore */ }
  if (up.code !== 0) return { ok: false, error: '任务文件没传上去' }

  // 任务从文件读进来当单个参数（dsh 会把多个 arg 用空格拼起来，所以整段一次传对）
  // 工作目录决定两件事：① 会话落在 sessions\--<cwd>-- 下 ② workspace-write 沙箱的可写范围
  const workDir = String(cwd || '').trim() || 'C:\\Users\\Public'
  // 权限：不传就走 profile 默认（workspace-write，只能改工作目录内、命令受限）。
  // 需要它跑命令/改别处时显式传 permission='danger-full-access'——**这个要自己判断清楚再给**。
  const permLine = String(permission || '').trim()
    ? `$env:DSH_PERMISSION_MODE = '${String(permission).trim()}'`
    : ''
  const runner = [
    `$env:DEEPSEEK_API_KEY = '${key}'`,
    permLine,
    `Set-Location '${workDir}'`,
    `$t = Get-Content '${remoteTask.replace(/\//g, '\\')}' -Raw -Encoding UTF8`,
    // overlay 决定「能不能看到插件」：headless profile 本身**一个插件都没有**，
    // 必须 --patch 把 world-eye 和 credentials 服务叠进去，否则那一轮只有基础工具。
    (overlay ? `& '${WIN_DSH_CMD}' --profile ${profile} --patch '${String(overlay).replace(/\//g, '\\')}' $t 2>&1`
             : `& '${WIN_DSH_CMD}' --profile ${profile} $t 2>&1`),
  ].filter(Boolean).join('; ')

  if (background) {
    // 2026-10-23 13:52 修第二轮（真根因）：Start-Process 起的孩子会跟着 SSH 会话的
    // job object 一起被杀——实测「等 12 秒再写文件」的后台进程，SSH 一断就消失了。
    // 所以背景任务不能挂在会话里：用 WMI Win32_Process.Create 起进程（不属于该 job），
    // 输出由进程自己写进日志（不用 Start-Process 的 redirect）：
    //   & { <runner> } *>&1 | Out-File $log
    const logFile = remoteLog.replace(/\//g, '\\')
    const wrapped = `$log = '${logFile}'; & { ${runner} } *>&1 | Out-File -FilePath $log -Encoding utf8`
    const runnerB64 = Buffer.from(PS_PRELUDE + wrapped, 'utf16le').toString('base64')
    const launch = [
      `New-Item -ItemType Directory -Force -Path 'D:\\world-eye\\logs' | Out-Null`,
      `$cl = 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${runnerB64}'`,
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cl }`,
      `if ($r.ReturnValue -eq 0) { 'started ' + $r.ProcessId } else { 'fail ' + $r.ReturnValue }`,
    ].join('; ')
    const lr = await ps(launch, { timeout: 60000 })
    const out = String(lr.stdout || '').trim()
    if (!out.includes('started')) {
      return { ok: false, error: '后台启动失败', detail: out.slice(-300), stderr: String(lr.stderr || '').slice(-800) }
    }
    return { ok: true, background: true, pid: out.split(' ').pop(), log: remoteLog, taskFile: remoteTask,
      hint: `过一会儿用 action=dsh-log log=${remoteLog} 取结果` }
  }

  const t0 = Date.now()
  const r = await ps(runner, { timeout: Math.min(timeoutSec, 1800) * 1000 })
  const out = String(r.stdout || '').trim()
  const err = String(r.stderr || '').trim()
  // 抓一下这次落在哪个会话目录（按工作目录分区 + 最新修改）
  const sessionDir = await ps(
    `$d = Join-Path $env:USERPROFILE '.dsh\\sessions'; ` +
    `$f = Get-ChildItem $d -Recurse -Filter 'session.*.jsonl.zstd' -EA SilentlyContinue | ` +
    `Sort-Object LastWriteTime -Descending | Select-Object -First 1; ` +
    `if ($f) { Split-Path (Split-Path $f.FullName -Parent) -Leaf }`,
    { timeout: 45000 },
  ).then((x) => String(x.stdout || '').trim()).catch(() => '')
  return {
    // 退出码不可靠（powershell 的 $LASTEXITCODE 不一定透出来），按**内容**判断：
    // 有实质回答、且不是缺凭证 → 就算成功。
    ok: !/MISSING_CREDENTIAL/.test(err + out) && out.replace(/[\s`*_\-]/g, '').length > 0,
    secs: Math.round((Date.now() - t0) / 1000),
    cwd: workDir,
    permission: permLine ? String(permission).trim() : 'profile 默认（workspace-write）',
    session: sessionDir || undefined,
    reply: out.slice(-4000),
    stderr: err ? err.slice(-1200) : undefined,
    taskFile: remoteTask,
  }
}

/** 读一次后台任务的日志（不阻塞） */
export async function dshLog(logPath) {
  const p = String(logPath || '').replace(/\//g, '\\')
  if (!p) return { ok: false, error: '要 log 路径' }
  const r = await ps(
    `if (Test-Path '${p}') { '=== 大小: ' + (Get-Item '${p}').Length + ' 字节 ==='; Get-Content '${p}' -Encoding UTF8 -Tail 60 } else { '还没有日志' }`,
    { timeout: 60000 },
  )
  return { ok: true, log: p, text: String(r.stdout || '').trim() }
}
