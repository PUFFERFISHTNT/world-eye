/**
 * lib/kernel.mjs —— 世界之眼自己的内核入口
 * ============================================================================
 * 主人 2026-10-24 15:5x：
 *   「我不希望你借别的内核……只和 DeepSeek harness 关联……在世界之眼插件内部装一个内核，
 *     和 DeepSeek harness 应用同版本，他更新你也更新。」
 *
 * 以前的实情：醒来和门房起的是 `~/.local/bin/dsh`，那个 shim 指向 **DSH Desktop.app 0.9.1**
 * （2026-09 的老应用），而主人桌面用的是 **DeepSeek Harness.app 0.2.1-rc.3**。
 * 于是同一个我，桌面上是新内核，醒来/门房跑的是一个月前的老内核 —— 这就是「借别的内核」。
 *
 * 现在的做法（不复制 370MB，也不会版本漂移）：
 *   · 内核代码：直接用 DeepSeek Harness 应用里的那一份（app.asar/dsh/…），
 *     应用更新，下一次 spawn 自动就是新版本；不复制、不需要同步脚本。
 *   · 内核 profile：插件自己的 `kernel/profile`（bundles = dsh-base + dsh-headless），
 *     通过 `~/.dsh/profiles/world-eye` 软链进去。profile 里**不放 node_modules**，
 *     让内核从自己所在的 app.asar 里解析同版本的 bundle —— 这样不会碰到
 *     `~/.dsh/profiles/node_modules` 里指向老应用的软链。
 *   · 解释器：用应用自己的 Electron 二进制 + ELECTRON_RUN_AS_NODE=1。
 *     它的 Node 是 v24.21.0（ABI 149），和内核里的原生模块完全对齐；
 *     系统 node 是 v22.17.0（ABI 127），跑不了这些 .node。
 *
 * 生命周期（start/stop 跟应用走）在 scripts/door-attendant.mjs 的 --app-bound 里，
 * 这里只负责「内核从哪来」和「应用在不在」。
 * ============================================================================
 */
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const DEFAULT_APP = '/Applications/DeepSeek Harness.app'
export const KERNEL_PROFILE = 'world-eye'

const APP_BIN_REL = 'Contents/MacOS/DeepSeek Harness'
const ASAR_REL = 'Contents/Resources/app.asar'
const KERNEL_BIN_REL = 'dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
const KERNEL_PKG_REL = 'dsh/node_modules/@deepseek-ai/dsh/package.json'

/** 世界之眼的家（记忆/配置/日志），默认 ~/.dsh/world-eye */
export function worldRoot() {
  return process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
}

/** 当前该用哪个 DeepSeek Harness 应用：
 *  ① WORLD_EYE_DSH_APP（测试/换路径用）
 *  ② 正跑在 Electron 里：用当前应用的 bundle（process.resourcesPath 往上两级）
 *  ③ 默认 /Applications/DeepSeek Harness.app
 *  绝不回退到 DSH Desktop.app —— 那是另一条线，主人点名不要。 */
export function appBundle() {
  const explicit = String(process.env.WORLD_EYE_DSH_APP || '').trim()
  if (explicit) return resolve(explicit)
  const res = process.resourcesPath
  if (res && /Contents\/Resources\/?$/.test(res)) return resolve(res, '..', '..')
  return DEFAULT_APP
}

export function appBinary(app = appBundle()) {
  return join(app, APP_BIN_REL)
}

export function kernelScript(app = appBundle()) {
  return join(app, ASAR_REL, KERNEL_BIN_REL)
}

/* ── 读 asar 里的文件（不依赖 @electron/asar；纯 node 也能读） ──────────────
 * asar 布局：8 字节头（4 + headerSize），JSON 头从 16 开始，数据区 = 8 + headerSize。
 * 实测这套应用：headerSize=4748708，数据区=4748716，JSON 前面有 8 字节前缀。 */
const asarCache = new Map()
function asarHeader(asarPath) {
  if (asarCache.has(asarPath)) return asarCache.get(asarPath)
  const fd = openSync(asarPath, 'r')
  try {
    const head = Buffer.alloc(8)
    readSync(fd, head, 0, 8, 0)
    const headerSize = head.readUInt32LE(4)
    const dataBase = 8 + headerSize
    const raw = Buffer.alloc(Math.max(0, dataBase - 16))
    readSync(fd, raw, 0, raw.length, 16)
    // JSON 末尾可能带 1–8 字节填充；从尾部剥掉空白/NUL 再 parse
    const text = raw.toString('utf8').replace(/[\s\0]+$/u, '')
    const header = JSON.parse(text)
    const rec = { header, dataBase }
    asarCache.set(asarPath, rec)
    return rec
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
  }
}

export function asarRead(asarPath, innerPath) {
  const { header, dataBase } = asarHeader(asarPath)
  let node = header
  for (const part of String(innerPath).split('/').filter(Boolean)) {
    node = node?.files?.[part]
    if (!node) throw new Error(`asar 里没有 ${innerPath}`)
  }
  if (node.files) throw new Error(`asar 里 ${innerPath} 是目录`)
  const size = Number(node.size || 0)
  const offset = Number(node.offset || 0)
  const fd = openSync(asarPath, 'r')
  try {
    const out = Buffer.alloc(size)
    readSync(fd, out, 0, size, dataBase + offset)
    return out
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
  }
}

export function kernelVersion(app = appBundle()) {
  try {
    const pkg = JSON.parse(asarRead(join(app, ASAR_REL), KERNEL_PKG_REL).toString('utf8'))
    return String(pkg.version || '')
  } catch {
    return ''
  }
}

export function appVersion(app = appBundle()) {
  try {
    return execFileSync('/usr/bin/defaults', ['read', join(app, 'Contents/Info.plist'), 'CFBundleShortVersionString'], { encoding: 'utf8', timeout: 3000 }).trim()
  } catch {
    return ''
  }
}

/** 应用主进程在不在。只认主二进制，不认 Helper / Renderer，也不认 headless 会话。
 *  2026-10-24 16:24 实测：comm 一样、ppid 也不可靠 —— 宿主被杀后，门房自己那轮
 *  headless 会话会被 launchd 收养成 ppid=1，跟主应用一模一样。必须看完整命令行：
 *    · 主应用：`…/Contents/MacOS/DeepSeek Harness`（最多带 Electron 开关）
 *    · 桌面宿主：还带 `dsh-desktop-host` / `--expose-internals`
 *    · headless：带 `…/dsh/lib/bin.js` + `--profile`
 *  这三类要分开，否则「用户手动关掉应用，内核收工」永远不触发。 */
export function isAppRunning(app = appBundle()) {
  const bin = appBinary(app)
  try {
    const out = execFileSync('/bin/ps', ['-Ao', 'command='], { encoding: 'utf8', timeout: 3000 })
    for (const raw of out.split('\n')) {
      const cmd = raw.trim()
      if (cmd !== bin && !cmd.startsWith(bin + ' ')) continue
      if (cmd.includes('bin.js') || cmd.includes('--profile') || cmd.includes('dsh-desktop-host')
        || cmd.includes('--type=') || cmd.includes('Helper')
        || cmd.includes('door-attendant.mjs')) continue
      return true
    }
    return false
  } catch {
    return false
  }
}

/** 重启/换手正在进行？desktop-reload.mjs / scheduleHardReload 会写这个 flag。 */
export function reloadPending(root = worldRoot()) {
  try { return existsSync(join(root, '.reload-pending')) } catch { return false }
}

/** 给 spawn 用的完整描述。
 *  ⚠️ args 里**不含** --profile：调用方统一写成 [...dsh.args, '--profile', dsh.profile]。
 *  这样老调用点（原来自己拼 --profile headless）只需要把字面量换成 dsh.profile，
 *  不会出现两个 --profile 打架。
 *  `headless` 是历史配置里的名字，自动映射到插件自己的 world-eye profile。 */
export function kernelLaunch({ profile = KERNEL_PROFILE, env = {} } = {}) {
  const app = appBundle()
  const bin = appBinary(app)
  if (!existsSync(bin)) throw new Error(`找不到 DeepSeek Harness 应用：${bin}`)
  const script = kernelScript(app)
  // asar 是文件，纯 node 的 existsSync 只能确认 app.asar 在，不能确认里面的 bin.js。
  if (!existsSync(join(app, ASAR_REL))) throw new Error(`找不到内核：${join(app, ASAR_REL)}`)
  const wanted = !profile || profile === 'headless' ? KERNEL_PROFILE : String(profile)
  return {
    command: bin,
    args: [script],
    env: { ELECTRON_RUN_AS_NODE: '1', ...env },
    shell: false,
    app,
    bin,
    script,
    profile: wanted,
    version: kernelVersion(app),
    appVersion: appVersion(app),
  }
}

/* ── 内核宿主的单实例锁 ────────────────────────────────────────────────
 * 门房值守（scripts/door-attendant.mjs --app-bound）就是「内核宿主」：
 * 它不跑模型，只在应用活着的时候守着飞书窗口，有话说才起一轮内核。
 * 应用启动 → 插件/launchd 把它拉起来；应用重载 → 它不动；应用手动退出 → 它收工。
 * host.lock 只用来防重复，不参与计费。 */
export function hostLockFile() {
  return join(homedir(), '.dsh', 'world-eye-door', 'host.lock')
}

function pidAlive(pid) {
  try { process.kill(Number(pid), 0); return true } catch { return false }
}

export function hostStatus() {
  const f = hostLockFile()
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'))
    if (j?.pid && pidAlive(j.pid)) return { running: true, ...j }
  } catch { /* 没有锁 / 坏了都按没在跑 */ }
  return { running: false }
}

export function claimHostLock(pid = process.pid) {
  const f = hostLockFile()
  try { mkdirSync(dirname(f), { recursive: true }) } catch { /* ignore */ }
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(f, JSON.stringify({ pid: Number(pid), at: Date.now(), app: appBundle() }, null, 2), { encoding: 'utf8', flag: 'wx' })
      return true
    } catch (e) {
      if (e?.code !== 'EEXIST') return false
      if (hostStatus().running) return false
      try { unlinkSync(f) } catch { /* ignore */ }
    }
  }
  return false
}

export function releaseHostLock(pid = process.pid) {
  const f = hostLockFile()
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'))
    if (Number(j?.pid) === Number(pid)) unlinkSync(f)
  } catch { /* ignore */ }
}

/** 旧版/边界情况：进程在、但没写 host.lock（例如回退到老的 24h job）。别再起第二个。 */
function hostProcessPids() {
  try {
    const out = execFileSync('/bin/ps', ['-Ao', 'pid=,command='], { encoding: 'utf8', timeout: 3000 })
    return out.split('\n')
      // ⚠️ 2026-11-07 修：以前用 includes('door-attendant.mjs --interval') 判活，DSH 会话的命令行里
      //    只要带着交接单/提示词（这段字常出现）就被误认成「值守还活着」—— 于是 kill 掉值守后
      //    守护脚本以为有人、不再拉起，QQ 收消息一直不生效。只认真正的进程：argv[0] 是 node、argv[1] 是 door-attendant.mjs。
      .map((l) => {
        const m = l.trim().match(/^(\d+)\s+(\S+)\s+(\S+)/)
        if (!m) return null
        const [, pid, exe, script] = m
        if (!/(?:^|\/)node$/.test(exe)) return null
        if (!/door-attendant\.mjs$/.test(script)) return null
        return Number(pid)
      })
      .filter((pid) => Number.isFinite(pid) && pid > 0 && pidAlive(pid))
  } catch { return [] }
}

/** 应用活着、宿主没跑 → 起一个。幂等；给插件启动钩子和 launchd 巡检共用。 */
export function ensureKernelHost({ interval = 15 } = {}) {
  if (!isAppRunning()) return { ok: false, skipped: 'app-not-running' }
  const st = hostStatus()
  if (st.running) return { ok: true, reused: true, pid: st.pid }
  const legacy = hostProcessPids()
  if (legacy.length) return { ok: true, reused: true, legacy: true, pids: legacy }
  // 门房值守在「家目录」的 scripts 下，不在插件包里（插件 scripts/ 只有 alarm-guard 等）
  const script = join(worldRoot(), 'scripts', 'door-attendant.mjs')
  if (!existsSync(script)) return { ok: false, error: `找不到 ${script}` }
  const localNode = join(homedir(), 'node', 'bin', 'node')
  const node = process.versions.electron
    ? process.execPath
    : (existsSync(localNode) ? localNode : process.execPath)
  const env = {
    ...process.env,
    WORLD_EYE_HOME: worldRoot(),
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  }
  let child
  try {
    child = spawn(node, [script, '--interval', String(interval), '--app-bound'], {
      cwd: join(homedir(), '.dsh', 'world-eye-door'),
      detached: true,
      stdio: 'ignore',
      env,
    })
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
  child.unref()
  return { ok: true, spawned: true, pid: child.pid }
}

export function kernelInfo() {
  const app = appBundle()
  const bin = appBinary(app)
  const asar = join(app, ASAR_REL)
  return {
    app,
    appExists: existsSync(app),
    binExists: existsSync(bin),
    asarExists: existsSync(asar),
    asarMB: existsSync(asar) ? Number((statSync(asar).size / 1048576).toFixed(1)) : 0,
    appVersion: appVersion(app),
    kernelVersion: kernelVersion(app),
    profile: KERNEL_PROFILE,
    profileLink: join(homedir(), '.dsh', 'profiles', KERNEL_PROFILE),
    profileLinkExists: existsSync(join(homedir(), '.dsh', 'profiles', KERNEL_PROFILE)),
    running: isAppRunning(app),
    reloadPending: reloadPending(),
  }
}

const isMain = (() => {
  try { return import.meta.url === pathToFileURL(process.argv[1] || '').href } catch { return false }
})()
if (isMain) {
  const cmd = process.argv[2] || 'info'
  if (cmd === 'info') {
    console.log(JSON.stringify(kernelInfo(), null, 2))
  } else if (cmd === 'launch') {
    const l = kernelLaunch()
    console.log(JSON.stringify({ command: l.command, args: l.args, env: l.env, version: l.version, appVersion: l.appVersion }, null, 2))
  } else {
    console.error(`用法：node lib/kernel.mjs [info|launch]`)
    process.exit(2)
  }
}
