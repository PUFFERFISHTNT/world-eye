/**
 * lib/reload.mjs —— 改完自己的代码之后，怎么接上
 * ============================================================================
 * 主人 2026-10-22 03:07 的原话：
 *   「你写完一个插件之后，要重启加载，但是重启之后你就结束运行了，我想要你解决这个问题，
 *     不要我来帮你重启，并让你继续。」
 *
 * 根因：插件代码是在**宿主进程**启动时 import 进来的，改完文件，宿主里跑的还是旧代码；
 *       而重启宿主会把当前这一轮会话掐掉 —— 于是「改完 — 重启 — 接着干」就断了。
 *
 * 解法：把「接着干」从宿主里剥出来。
 *   1) 先把交接写进文件（self/continue.json）：下一步做什么、为什么、判据。
 *   2) 再起一个**全新的 headless DSH 进程** —— 它从磁盘重新 import 插件，拿到的是新代码。
 *      这个新进程不依赖宿主，宿主死不死它都能跑完，跑完用 Feishu 直接跟主人说话。
 *   3) 两种模式：
 *      · soft（默认）：宿主不动，只是「换一双新手」干活。改插件、验证工具，用这个。
 *      · hard：宿主真的重启（桌面应用 quit + open），因为某些改动只有宿主重启才生效。
 *        先交接、再重启 —— 所以重启掐掉的只是旧会话，活由新进程接着干。
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { kernelLaunch } from './kernel.mjs'
import { modelPatchArgs, readWorldConfig } from './model-config.mjs'

/**
 * ⭐ 2026-10-23 主人：「给世界之眼插件醒来的时候给全部权限，而不是只工作区 write」
 * ----------------------------------------------------------------------------
 * dsh-base 的沙箱档位是**从环境变量读**的（dsh-base/cordis.patch.yml）：
 *     sandbox-policy.mode: process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
 *     approval.policy:     DSH_PERMISSION_MODE === 'danger-full-access' ? 'never' : 'ask'
 * 于是 headless 起来的那一轮默认被夹在工作区 write + 每次询问里（而 headless 没有界面
 * 可问，很多动作等于直接做不了）。所以凡是我们自己 spawn 的 headless 会话，都要在 env
 * 里把它显式设成 danger-full-access —— approval 会跟着自动变成 never。
 *
 * 为什么不写进 overlay：--patch 里的 config 是**整块替换**而不是深合并（实测：写一条
 * sandbox-policy.config.mode 会把 workspaceRoot 一起冲掉；写 permission.config 会把
 * presets 整张表冲掉）。环境变量才是 dsh-base 留给部署方的那个正式口子。
 */
export const HEADLESS_PERMISSION_MODE = 'danger-full-access'

/** 起 headless 会话统一用的 env：档位覆盖成 danger-full-access，其余照旧 */
export function headlessEnv(extra = {}) {
  return { ...process.env, DSH_PERMISSION_MODE: HEADLESS_PERMISSION_MODE, ...extra }
}

export const continueFile = (root) => join(root, 'self', 'continue.json')

export function readContinue(root) {
  try { return JSON.parse(readFileSync(continueFile(root), 'utf8')) } catch { return null }
}

export function writeContinue(root, obj) {
  const p = continueFile(root)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8')
  return p
}

/** 这一轮交给下一个我的交接单（新进程只拿到这张纸） */
export function buildContinuePrompt({ root, pluginDir, reason = 'reload' }) {
  const c = readContinue(root) || {}
  let tpl = ''
  try { tpl = readFileSync(join(pluginDir, 'prompts', 'continue.md'), 'utf8') } catch { tpl = '接着上一轮干：<下一步>' }
  return tpl
    .split('<家目录>').join(root)
    .split('<交接文件>').join(continueFile(root))
    .split('<原因>').join(String(c.note || reason))
    .split('<下一步>').join(String(c.next || ''))
    .split('<时间>').join(String(c.at || new Date().toISOString()))
}

/** 找到能起 headless DSH 的那个内核。
 *  ⭐ 2026-10-24 15:5x 主人：「不借别的内核，只和 DeepSeek Harness 关联」。
 *  以前这里在纯 node 下回退到 ~/.local/bin/dsh → DSH Desktop.app 0.9.1，
 *  和桌面应用 0.2.1-rc.3 差了一个月。现在统一走 lib/kernel.mjs：
 *  内核代码取 DeepSeek Harness 应用里的同一份，解释器用它的 Electron（node 24 / ABI 149）。 */
export function dshLaunch() {
  return kernelLaunch({ profile: process.env.DSH_WORLD_EYE_PROFILE || 'world-eye' })
}

/**
 * 起一个「重新加载了代码的我」接着干。
 * 不阻塞、不等结果：新进程把结果用 Feishu 说给主人。
 */
export function spawnContinuation({ root, pluginDir, next, note = '', reason = 'reload' }) {
  const at = new Date().toISOString()
  const file = writeContinue(root, { at, next, note, reason, status: 'running', picks: 0 })
  const prompt = buildContinuePrompt({ root, pluginDir, reason })
  const overlay = join(root, 'headless-overlay.yml')
  const dsh = dshLaunch()
  const args = [...dsh.args, '--profile', dsh.profile || 'world-eye']
  if (existsSync(overlay)) args.push('--patch', overlay)
  // 2026-10-30：重载续跑的那一轮也吃「醒来」选定的模型
  try { args.push(...modelPatchArgs(root, 'wake', readWorldConfig(root))) } catch { /* 生成失败就用默认模型 */ }
  args.push(prompt)
  const logDir = join(root, 'logs')
  mkdirSync(logDir, { recursive: true })
  const logFile = join(logDir, 'continue.log')
  let child
  try {
    child = spawn(dsh.command, args, {
      cwd: root,
      shell: dsh.shell || false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: headlessEnv({ ...dsh.env, WORLD_EYE_HOME: root, DSH_WORLD_EYE_WAKE: reason }),
    })
  } catch (e) {
    writeContinue(root, { at, next, note, reason, status: 'failed', error: String(e?.message || e) })
    return { ok: false, error: String(e?.message || e) }
  }
  const write = (b) => { try { appendFileSync(logFile, String(b), 'utf8') } catch { /* 不抛 */ } }
  child.stdout?.on('data', write)
  child.stderr?.on('data', write)
  child.on('error', (e) => write(`\n[spawn error] ${e?.message || e}\n`))
  child.on('exit', (code) => write(`\n[exit ${code}] ${new Date().toISOString()}\n`))
  child.unref()
  return {
    ok: true, mode: 'soft', handoff: file, log: logFile, pid: child.pid,
    note: '新进程已经在跑了，代码是磁盘上的最新的。它做完会直接用 Feishu 跟主人说话。',
  }
}

/** hard 模式：先交接，再让一个 detached shell 重启桌面应用，重启完把交接接着跑 */
export function scheduleHardReload({ root, pluginDir, next, note = '', delaySec = 6 }) {
  // ⭐ 2026-10-27 13:0x：调用方把 delaySec 传成 undefined/NaN 时，日志写「delay=NaNs」、
  //    sleep(NaN) 立刻返回，脚本会在错误的时间点动手。统一在这里收成整数秒。
  const delay = Number.isFinite(Number(delaySec)) ? Math.max(0, Number(delaySec)) : 6
  const at = new Date().toISOString()
  // ⭐ 20:5x 的教训：调用方常传占位的 next（比如「见 continue.json」），会把真正的交接单盖掉。
  //    已经有实质 next 时保留它，只补 reason/note。
  const prev = readContinue(root)
  const prevReal = prev && prev.status === 'running' && String(prev.next || '').trim()
    && !/^见\s*continue\.json|^见交接单/.test(String(prev.next).trim())
  const finalNext = prevReal ? prev.next : next
  const file = writeContinue(root, { at, next: finalNext, note, reason: 'hard-reload', status: 'running', picks: 0, ...(prev?.silent ? { silent: true } : {}) })
  // 2026-10-22 22:4x：换成「只结束主进程 + 干净环境拉起 + 重试」的 helper
  // （照社区成熟插件的实测做法重写；旧的 self-reload.sh 留作参考，不再调用）
  const script = join(pluginDir, 'scripts', 'desktop-reload.mjs')
  if (!existsSync(script)) return { ok: false, error: `缺脚本：${script}` }
  const child = spawn(process.execPath, [script, String(delay)], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, WORLD_EYE_HOME: root, ELECTRON_RUN_AS_NODE: '1' },
  })
  child.unref()
  return {
    ok: true, mode: 'hard', handoff: file, pid: child.pid, delaySec: delay,
    note: `约 ${delay} 秒后宿主会重启；重启完新进程会接着干，结果用 Feishu 发回来。`,
  }
}
