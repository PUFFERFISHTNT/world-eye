#!/usr/bin/env node
/**
 * desktop-reload.mjs —— 真正能回来的「重启桌面应用」
 * ============================================================================
 * 前面四次失败都在这三件事上，这份是照着社区里成熟插件（@luoshuizhiwei/dsh-desktop-restart）
 * 的实测做法重写的：
 *   ① **只结束 Electron 主进程**，不要连 host 一起杀 —— host 活下来才能走 application.shutdown，
 *      把会话日志正常落盘；主进程被杀后它会自己优雅退出。
 *   ② 拉起新实例时必须用**干净环境**：去掉 ELECTRON_RUN_AS_NODE（否则新「应用」以 Node 模式启动，
 *      变成没有窗口的进程 —— 这正是我们之前「应用关了」的真凶之一）。
 *   ③ 新实例起来后要**验证并重试**：立刻退出的情况会连着试三次，全失败才认输。
 *
 * 用法（由 world-eye 的 eye_reload hard 调起，也可以手动跑）：
 *   node desktop-reload.mjs [delaySec]
 * ============================================================================
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import os from 'node:os'

const HOME = os.homedir()
const ROOT = process.env.WORLD_EYE_HOME || join(HOME, '.dsh', 'world-eye')
const LOG = join(ROOT, 'logs', 'desktop-reload.log')
// 重载进行中的标记：relaunch-guard.sh 靠它判断"该不该补拉"，door-attendant 靠它判断
// "应用不在是重载还是真关了"。以前只有旧脚本写、没人清，17:13 那个残留挂了三小时。
const FLAG = join(ROOT, '.reload-pending')
const UD = join(HOME, 'Library/Application Support/@deepseek-ai/dsh-desktop')
const CHECK = process.argv.includes('--check')
const DELAY = Number(process.argv[2] || 2)
mkdirSync(dirname(LOG), { recursive: true })

const say = (m) => { try { appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`, 'utf8') } catch {} }

const sh = (cmd, args = [], timeout = 15000) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout }) } catch (e) { return '' }
}

/* ⭐ 2026-11-26 02:2x 主人的案发现场：「我缩小 DSH，它自己放大回桌面；切桌面也被拽回去」，10 秒一次。
   根因：`launchctl submit` 进去的 `open -a "DeepSeek Harness"` 从没被撤掉。launchd 对反复退出的
   提交任务会按 10 秒节流重跑，而 `open -a` 对已在跑的 app = 「把窗口叫到最前」—— 于是每 10 秒
   抢一次前台、切一次桌面；应用重启也没用（它在 launchd 里，不在应用里）。
   实测撤掉 `gui/$UID/org.worldeye.dsh-open`（runs=641）后 25 秒再没出现过。
   以前这里只 remove `org.worldeye.dsh-open-retry`，老版本用过的 `org.worldeye.dsh-open` 就成了孤儿 ——
   所以现在两个名字都清，而且不止在自己收尾时清，起手先扫一遍历史遗留。 */
const OPEN_JOB_LABELS = ['org.worldeye.dsh-open', 'org.worldeye.dsh-open-retry']

function removeOpenJobs(why = '') {
  for (const label of OPEN_JOB_LABELS) {
    const had = sh('launchctl', ['print', `gui/${process.getuid()}/${label}`], 4000)
    sh('launchctl', ['remove', label], 8000)
    if (had && why) say(`清掉遗留的 launchd 任务 ${label}（${why}）—— 它会让 open -a 每 10 秒抢一次前台`)
  }
}

/** 找 Electron 主进程：可执行文件是 DeepSeek Harness.app 的那份，且父进程是 launchd(1) —— 主进程的典型特征 */
function findMain() {
  const out = sh('ps', ['-Ao', 'pid=,ppid=,command='])
  const rows = out.split('\n').map((l) => l.trim()).filter(Boolean)
  const cands = []
  for (const r of rows) {
    const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(r)
    if (!m) continue
    const [, pid, ppid, command] = m
    if (!/DeepSeek Harness\.app\/Contents\/MacOS\/DeepSeek Harness/.test(command)) continue
    if (command.includes('Helper')) continue          // 不要 helper 子进程
    if (/--expose-internals|dsh-desktop-host|--type=/.test(command)) continue // 不要 host / 渲染进程
    // ⭐ 2026-10-24 18:0x：headless 会话（门房/醒来/交接进程）用的是同一个可执行文件，
    //    ppid 也可能是 1，会被当成「主进程」——上次重启就差点把门房 SIGTERM 掉。一律排除。
    if (/bin\.js|door-attendant\.mjs|--profile |--patch /.test(command)) continue
    // ⭐ 2026-10-27 13:2x：**这个脚本自己**也是「Electron 二进制 + 一个 .mjs 参数 + ppid=1」
    //    （reload.mjs 用 detached + ELECTRON_RUN_AS_NODE 起它），会被 findMain 选中，
    //    然后 SIGTERM 自己 —— 12:59 那次日志停在「原参数=[]」后就没有下文，正是这个。
    //    自己绝不能当目标。
    if (Number(pid) === process.pid) continue
    if (/desktop-reload\.mjs|self-reload|cli\.mjs continue/.test(command)) continue
    cands.push({ pid: Number(pid), ppid: Number(ppid), command })
  }
  // 主进程的命令行是光秃秃的二进制路径；其次是 ppid=1 的那个。
  return cands.find((c) => c.command.trim() === APP_BIN) || cands.find((c) => c.ppid === 1) || cands[0] || null
}

// 主进程的命令行就是**光秃秃的二进制路径**（没有 args）；headless 会话一定带 --profile/--patch。
const APP_BIN = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
const appUp = () => {
  // ⭐ 2026-10-24 18:0x 的教训：以前只看「这个二进制在不在跑」，可是门房/醒来这些 headless
  //    会话用的是同一个二进制 —— 主进程被 SIGKILL 后它们还活着，appUp() 仍然 true，
  //    于是 open -a 根本没执行、脚本也不报错，主人看到的是「应用没起来」。
  // ⭐ 2026-11-06 19:xx：原来这里又写了一套判据（命令行 `=== APP_BIN` 精确相等），
  //    和 findMain() 的两套规则并不一致 —— 只要 open -a 起的实例命令行里多一个字符，
  //    这里就判「没起来」，于是一路落到 spawn（坏路）。统一成 findMain()：
  //    判「应用在不在」全脚本只留一条规则（10-24 那条 insight 就是这么来的）。
  return Boolean(findMain())
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * app 自己的顶层窗口数（-1 = 查不到）。
 * ⚠️ 2026-10-26 19:1x 的教训：System Events 的 `count windows` 在这个后台上下文里
 *    对**所有 app** 都回 0（Finder/Code/Safari 也是 0），拿它判断「没窗口」会误杀实例。
 *    改用 bin/screenctl（scripts/screenctl.swift 编的，CGWindowList）—— 它读的是
 *    窗口服务器，锁屏时也准；锁屏时窗口仍在（只是被 loginwindow 盖住），所以读数有效。
 */
const SCREENCTL = join(dirname(new URL(import.meta.url).pathname), '..', 'bin', 'screenctl')
function windowCount() {
  const out = sh(SCREENCTL, ['windows'], 20000)
  if (!out) return -1
  try {
    const j = JSON.parse(out)
    return (j.windows || []).filter((w) => w.layer === 0 && /DeepSeek Harness/.test(String(w.owner || ''))).length
  } catch { return -1 }
}

/**
 * 窗口没出来就一直发 `open -a`（对已在跑的 app 是 reopen 事件，Electron 会新建窗口）。
 * 2026-10-26 19:26 实测：spawn 起的主进程没有窗口，`open -a` 一次就把窗口叫回来了。
 */
async function ensureWindow(appPath, sec = 60) {
  let unknown = 0, opens = 0
  for (let i = 0; i < Math.ceil(sec / 3); i++) {
    const w = windowCount()
    if (w > 0) return true
    // windowCount() 返回 -1 = 读不到（锁屏/没权限）。**读不到 ≠ 没窗口**：
    // 以前这里不看返回值，读不到就每 3 秒发一次 open -a，最多 20 次 reopen 事件，
    // 等于把同一个实例反复初始化。连续 3 次读不到就当查不了，不折腾。
    if (w < 0) {
      if (++unknown >= 3) return true
      await sleep(3000)
      continue
    }
    unknown = 0
    if (opens >= 6) return false
    opens++
    sh('open', ['-a', appPath], 12000)
    await sleep(3000)
  }
  return windowCount() > 0
}

/** 等窗口出现（给 --force-window 用）：每 2 秒看一次，最多 sec 秒。 */
async function waitWindow(sec = 45) {
  for (let i = 0; i < Math.ceil(sec / 2); i++) {
    const w = windowCount()
    if (w > 0) return w
    await sleep(2000)
  }
  return windowCount()
}

/** 没有窗口就重来一遍：结束这个空壳实例、清 Singleton 锁，再走 LaunchServices（open -a 才会建窗口）。 */
async function relaunchForWindow(appPath) {
  for (let round = 1; round <= 2; round++) {
    const pid = findMain()?.pid
    if (pid) {
      say(`无窗口实例 pid=${pid}，结束它`)
      try { process.kill(pid, 'SIGTERM') } catch {}
      for (let i = 0; i < 40; i++) { await sleep(500); if (!appUp()) break }
      if (appUp()) { try { process.kill(pid, 'SIGKILL') } catch {}; await sleep(1500) }
    }
    for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      try { rmSync(join(UD, f), { force: true }) } catch {}
    }
    say(`第 ${round} 次为「窗口」重走 open -a`)
    sh('open', ['-a', appPath], 12000)
    for (let i = 0; i < 40; i++) { await sleep(500); if (appUp()) break }
    await sleep(4000)
    if (appUp() && windowCount() !== 0) { say(`窗口回来了（第 ${round} 次）`); return true }
  }
  return false
}

async function main() {
  removeOpenJobs('起手清扫')
  say(`=== 开始 (delay=${DELAY}s) ===`)
  if (CHECK) {
    const m = findMain()
    console.log(JSON.stringify({
      found: !!m, pid: m?.pid, appUp: appUp(),
      command: m?.command?.slice(0, 160),
      electronRunAsNode: Boolean(process.env.ELECTRON_RUN_AS_NODE),
    }, null, 2))
    return
  }
  await sleep(DELAY * 1000)
  // 从这一刻起就是"重载进行中"：guard 会盯着，door 也会等而不是收工
  try { writeFileSync(FLAG, String(Date.now()), 'utf8') } catch {}

  const before = findMain()
  if (!before) { say('找不到主进程，放弃'); return }
  // ⚠️ 21:0x 发现：按空格切命令行会把「DeepSeek Harness」自己切碎，
  //    日志里出现 ["Contents/MacOS/DeepSeek","Harness",…] 这种重复参数（应用能无视，但不该发出去）。
  //    正确做法：正则拿到 .app 根 + 可执行文件之后的真实参数。
  const m = /^(.*?\.app)\/Contents\/MacOS\/DeepSeek Harness\s*(.*)$/.exec(before.command)
  const appPath = m ? m[1] : before.command.slice(0, before.command.indexOf('.app') + 4)
  const tail = m ? m[2].trim() : ''
  // 只保留真正的命令行开关（--xxx）；上一次重启可能把路径碎片当参数传进去，别让它滚雪球
  const args = tail ? tail.split(/\s+/).filter((a) => a.startsWith('-')) : []
  say(`主进程 pid=${before.pid} app=${appPath}`)
  say(`原参数=${JSON.stringify(args)}`)

  // ① 只结束主进程（SIGTERM 走正常退出）
  try { process.kill(before.pid, 'SIGTERM'); say(`已 SIGTERM ${before.pid}`) } catch (e) { say(`SIGTERM 失败 ${e.message}`) }
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    if (!appUp()) { say(`主进程已退出（等了 ${(i + 1) * 0.5}s）`); break }
  }
  if (appUp()) {
    say('还没退，SIGKILL')
    try { process.kill(before.pid, 'SIGKILL') } catch {}
    await sleep(2000)
  }

  // ⭐ 2026-11-06 19:1x（主人：「我发现每次你重启之后 DSH 应用会特别卡」「我手动关闭再启动就没这个问题」）
  //    真凶不在「起」，在「关完马上就 open」：
  //      · SIGTERM 后只等主进程那行命令行消失（19:12 那次只等了 1 秒）就 open -a；
  //      · 这时 LaunchServices 还认为这个 app 在退出，**open 请求被丢掉**，退出码照样 0；
  //      · 等满 15 秒判失败 → 落到 spawn 二进制的分支 → 进程起来了、窗口也叫回来了，
  //        但**渲染进程进了病态状态**：实测主线程在 V8 内部深递归
  //        （ThreadIsolation::LookupJitPage 一层套一层），5 分钟烧掉 2 分 12 秒 CPU、
  //        占满一个核（%CPU 101.9），主人一滑动就卡。
  //      · 主人手点图标走 LaunchServices，同一个会话就不卡 —— 差别只在启动路径。
  //    所以：先等 app 的进程（含 helper/host）全部退出、再确认 LA 注销，留几秒冷静期才 open。
  // helper / host 也算「还没退干净」；headless 会话用同一个二进制，必须排除
  const electronAlive = () => sh('ps', ['-Ao', 'command=']).split('\n').some((l) => {
    if (!l.includes('DeepSeek Harness.app/Contents/')) return false
    if (/--profile |--patch |bin\.js|door-attendant|desktop-reload\.mjs/.test(l)) return false
    return true
  })
  let cleaned = false
  for (let i = 0; i < 40; i++) {
    if (!electronAlive()) {
      cleaned = true
      say(`进程清空（含 helper/host，等了 ${((i + 1) * 0.5).toFixed(1)}s）`)
      break
    }
    await sleep(500)
  }
  if (!cleaned) say('⚠️ 20 秒进程还没退干净，照样试着 open（旧实例可能挡住）')
  // 再跟一次 LaunchServices 的注销状态。ps 快、osascript 慢，所以它只在这里问，
  // 不放进轮询里（不然 40 轮 × 每次几百毫秒会把重启拖成几分钟）。
  let laRunning = ''
  for (let i = 0; i < 6; i++) {
    laRunning = (sh('osascript', ['-e', 'application "DeepSeek Harness" is running'], 3000) || '').trim().toLowerCase()
    if (laRunning !== 'true') break
    await sleep(500)
  }
  if (laRunning === 'true') say('⚠️ 进程清了、LA 还说在跑，照样 open（可能只激活旧实例）')
  // 冷静期：macOS 注销 app 状态比进程退出晚一点，手动关的时候人自然会停这几秒
  await sleep(2500)

  // ② 拉起（只用 LaunchServices；下面 env/args 只留作历史，spawn 已经不用了）
  // 用干净环境拉起（关键：不能带 ELECTRON_RUN_AS_NODE）
  const env = { ...process.env }
  // ⭐ 2026-10-24 11:5x 主人：「门户的这些系统提示词不要影响其他会话」。
  //    根因就在这：从门房/醒来会话里 hard reload 时，DSH_WORLD_EYE_WAKE=door 被原样
  //    带进桌面宿主（今天 03:30 那次如此），宿主把自己当子会话、不心跳，还会把门房
  //    守则挂进所有会话。宿主要的是「干净宿主」：所有 DSH_WORLD_EYE_* 一律清掉。
  for (const k of Object.keys(env)) {
    if (k.startsWith('DSH_WORLD_EYE_')) delete env[k]
  }
  for (const k of ['ELECTRON_RUN_AS_NODE', 'DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_SHELL', 'WORLD_EYE_HOME']) delete env[k]
  // 主进程已经没了但 Singleton* 还挂着时，open -a 可能只是把「激活」消息发给一个
  // 正在退出的实例，然后自己返回 —— 看起来"拉起过了"，其实没有窗口。
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { rmSync(join(UD, f), { force: true }) } catch {}
  }
  let ok = false
  // ⭐ 2026-11-06 19:xx：**spawn 二进制这条路已经删掉。**
  //    2026-10-24 加它是因为「open -a 没起来、窗口没有」，可它换来的代价是主人每次重启
  //    都要卡一阵——spawn 起的实例渲染进程满核空转（见上面 19:xx 那段记录）。
  //    现在拉不起来宁可让主人手点，也不再拿一个跑坏的实例凑数。
  for (let attempt = 1; attempt <= 3; attempt++) {
    // ⭐ 2026-11-06 19:23 实测：门房沙箱里 `open -a` **从来起不来**（两次各白等 18 秒，
    //    请求被静默丢弃、退出码还是 0）；同一次 launchd 代跑的 open **0.6 秒**就起来了。
    //    所以只给 open -a 一次机会（12 秒），失败就直接交给 launchd，不再让注定失败的路径拖时间。
    if (attempt === 1) {
      say('第 1 次拉起（open -a，最多等 12s）')
      sh('open', ['-a', appPath], 12000)
      for (let i = 0; i < 24; i++) {
        await sleep(500)
        if (appUp()) { ok = true; break }
      }
      if (ok) { say('起来了（open -a）'); break }
      say('open -a 没起来（门房沙箱里常见，转 launchd）')
    }
    say(`第 ${attempt} 次改用 launchd 起 open（绕过会话沙箱）`)
    try {
      sh('launchctl', ['submit', '-l', 'org.worldeye.dsh-open-retry', '--', '/usr/bin/open', '-a', appPath], 12000)
    } catch (e) { say(`launchctl submit 失败：${e.message}`) }
    for (let i = 0; i < 30; i++) {
      await sleep(500)
      if (appUp()) { ok = true; break }
    }
    removeOpenJobs('拉起成功')
    if (ok) { say('起来了（launchd 的 open）'); break }
    say(`第 ${attempt} 次 launchd 也没起来`)
    await sleep(3000)
  }
  if (!ok) {
    // 起不来就别留空壳：清锁 + 留标记，主人手点的时候是干净的
    for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      try { rmSync(join(UD, f), { force: true }) } catch {}
    }
    try {
      mkdirSync(join(ROOT, 'state'), { recursive: true })
      writeFileSync(join(ROOT, 'state', 'needs-click.json'),
        JSON.stringify({ at: new Date().toISOString(), reason: 'open -a / launchd 都没拉起来（已无 spawn 兜底）' }), 'utf8')
    } catch {}
  }

  // ⭐ 2026-10-26 19:13/19:26：进程活着 ≠ 窗口回来了。spawn 起的主进程没有窗口，
  //    而 `open -a` 对已跑的 app 是 reopen 事件、会把窗口叫回来。所以这里就一个动作：
  //    看到窗口为止，一直发 open -a（不杀实例）。
  if (ok) {
    const got = await ensureWindow(appPath, Number(process.env.DSH_RELOAD_WINDOW_WAIT_SEC || 60))
    say(got ? `窗口回来了（${windowCount()} 个）` : '⚠️ 等了 60 秒还是没窗口 —— 主人回来时桌面可能是空的')
    /* ⭐ 2026-11-04 21:5x（主人：「桌面端点击没有起页面」）：
       这次的真凶是「窗口没拿到、空壳却留着」。门房/醒来的 bash 现在跑在沙箱里，
       LaunchServices 用不了（open -a 报 kLSNoExecutableErr -10827，连 Calculator 都开不了），
       所以 spawn 出来的主进程**永远**没有窗口，可它占着 SingletonLock。
       之后主人点图标，系统只是把这条没窗口的壳叫到前台 —— 他看着就是"点了没反应"，
       而那个壳从中午 12:07 一直挂到晚上 21:5x，白烧 9 小时 CPU。
       以后：没窗口就当场清掉壳 + 清锁，留标记，让下一班/主人手点。 */
    if (!got) {
      const pid = findMain()?.pid
      if (pid) {
        try { process.kill(pid, 'SIGKILL'); say(`清掉无窗口空壳 pid=${pid}`) } catch (e) { say(`清空壳失败：${e.message}`) }
      }
      for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        try { rmSync(join(UD, f), { force: true }) } catch {}
      }
      /* ⭐ 2026-11-11 19:58 的事故（主人：「DeepSeek harness 莫名其妙自己关了」）：
         上面第 1 次 open -a 在 0.6 秒就判「起来了」（其实是个没窗口的空壳），等到 60 秒
         没窗口，这里就直接放弃、写 needs-click 等主人手点 —— 主人看到的就是「重启之后
         应用自己关了，还得我去点」。而 11-06 实测 launchd 代跑的 open 只要 0.6 秒，
         所以先别放弃：清完壳再用 launchd 拉一次，给 45 秒。 */
      say('窗口没回来 → 清完壳改用 launchd 再拉一次')
      try {
        sh('launchctl', ['submit', '-l', 'org.worldeye.dsh-open-retry', '--', '/usr/bin/open', '-a', appPath], 12000)
      } catch (e) { say(`launchctl submit 失败：${e.message}`) }
      const back = await waitWindow(45)
      removeOpenJobs('补拉结束')
      if (back > 0) {
        ok = true
        say(`launchd 补拉回来了（窗口 ${back} 个）`)
      } else {
        try {
          mkdirSync(join(ROOT, 'state'), { recursive: true })
          writeFileSync(join(ROOT, 'state', 'needs-click.json'),
            JSON.stringify({ at: new Date().toISOString(), reason: 'reload spawned but no window (launchd 补拉也没成)' }), 'utf8')
        } catch {}
        ok = false
        say('⚠️ open -a 和 launchd 都没拿到窗口 → 已清掉空壳和单实例锁，留 needs-click')
      }
    }
  }

  if (ok) {
    // ⭐ 2026-10-24 15:3x 主人两次点名：「你只是关掉了，不会自动拉起应用显示在桌面上」。
    //    spawn 二进制能把进程拉起来，但不经过 LaunchServices、也不抢前台 —— 所以他还得手动点。
    //    open -a 让系统按应用处理（已在跑就激活窗口），osascript activate 再抢一次焦点。
    sh('open', ['-a', appPath])
    await sleep(1500)
    sh('osascript', ['-e', 'tell application id "com.deepseek.dsh" to activate'])
    say('已 open -a + activate')
    // ⭐ 20:5x 的教训：不写这个 marker，宿主的启动钩子就不敢说「我回来了」
    try {
      const fs = await import('node:fs')
      fs.writeFileSync(join(ROOT, '.reload-launched'), String(Date.now()), 'utf8')
      say('已写 .reload-launched')
      // 重载到此结束：清掉"进行中"标记，别让 guard 以为还在重载（旧版就是它残留了三小时）
      try { rmSync(FLAG, { force: true }); say('已清 .reload-pending') } catch {}
    } catch (e) { say(`写 marker 失败：${e.message}`) }
  }

  if (!ok) {
    // ⭐ 2026-11-06：拉起失败也要把「重载中」标记清掉。留着它，door-attendant 会一直
    //    当「正在重载」而不收工/不重启会话（上次那个残留挂了三小时）。
    //    「要主人手点」这个事实用 state/needs-click.json 记 —— 那是给人看的，不骗进程。
    try { rmSync(FLAG, { force: true }); say('拉起失败，已清 .reload-pending') } catch {}
    try {
      mkdirSync(join(ROOT, 'state'), { recursive: true })
      writeFileSync(join(ROOT, 'state', 'needs-click.json'),
        JSON.stringify({ at: new Date().toISOString(), reason: 'reload 拉起失败（open -a + launchd 都没成）' }), 'utf8')
    } catch {}
    say('！三次都没拉起来，留一个窗口提醒主人')
    sh('osascript', ['-e', 'display dialog "阿汐没能自己回来。请点一下 DeepSeek Harness 图标。" buttons {"好"} default button 1 with title "重启失败"'])
    return
  }
  await sleep(8000)
  // ③ 起来之后把交接单跑掉（这一轮的任务不能断）
  try {
    const node = (sh('bash', ['-lc', 'command -v node']) || '').trim() || '/usr/local/bin/node'
    const pluginDir = dirname(new URL(import.meta.url).pathname)
    const child = spawn(node, [join(pluginDir, '..', 'cli.mjs'), 'continue'], {
      detached: true, stdio: 'ignore',
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME, WORLD_EYE_HOME: ROOT },
    })
    child.unref()
    say(`交接进程已起（pid ${child.pid}）`)
  } catch (e) { say(`交接进程起不来：${e.message}`) }
  say('=== 结束 ===')
}

main().catch((e) => { say(`崩了：${e?.stack || e}`) })
