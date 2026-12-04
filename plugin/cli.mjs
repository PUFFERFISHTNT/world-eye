#!/usr/bin/env node
/**
 * 世界之眼 · 独立命令行
 * ============================================================================
 * 不经过 DSH 也能用的那几个动作（launchd 定时、终端手动、服务器上跑）：
 *
 *   node cli.mjs scan [--keywords a,b] [--limit 20] [--sources hn,github]
 *   node cli.mjs open <BV号|URL|收件箱id> [--max 8000]
 *   node cli.mjs remember --kind insight --gist "一句话" [--detail ...] [--tags a,b] [--why ...]
 *   node cli.mjs recall "关键词"
 *   node cli.mjs brief            # 摆出今天的原料（不生成简报）
 *   node cli.mjs state
 *   node cli.mjs budget
 *   node cli.mjs push "一段话"    # 走 dsh-im 推到手机
 *   node cli.mjs journal "今天…"  # 追加到公开日记
 *
 * 家目录：$WORLD_EYE_HOME，或 $DSH_HOME/world-eye，或 ~/.dsh/world-eye
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorld } from './lib/core.mjs'
import { budgetStatus, dayKey, readSelfUsage } from './lib/budget.mjs'
import { deliver } from './lib/im.mjs'
import { buildWakeTask } from './lib/wake-prompt.mjs'
import { modelPatchArgs, readWorldConfig } from './lib/model-config.mjs'

const argv = process.argv.slice(2)
const cmd = argv[0] || 'state'
const rest = argv.slice(1)

const flag = (name, fallback = '') => {
  const i = rest.indexOf(`--${name}`)
  if (i === -1) return fallback
  const v = rest[i + 1]
  return v && !String(v).startsWith('--') ? v : 'true'
}
const positional = rest.filter((a, i) => !String(a).startsWith('--') && !(i > 0 && String(rest[i - 1]).startsWith('--')))
const out = (v) => {
  if (flag('json')) console.log(JSON.stringify(v, null, 2))
  else console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2))
}

const world = createWorld({ log: () => {} })

try {
  if (cmd === 'scan') {
    const r = await world.scan({
      sources: flag('sources') ? String(flag('sources')).split(',') : null,
      keywords: flag('keywords') ? String(flag('keywords')).split(',') : null,
      limit: Number(flag('limit', '0')) || 0,
    })
    if (flag('json')) out(r)
    else {
      console.log(`扫描完成：${r.kept} 条新的（共抓 ${r.total}，已见过的 ${r.fresh >= 0 ? r.fresh - r.kept : 0}）`)
      for (const it of r.items) console.log(`- [${it.source}] ${it.title}${it.url ? `\n  ${it.url}` : ''}`)
      if (r.errors.length) console.log(`\n有 ${r.errors.length} 个源失败：${r.errors.map((e) => `${e.source}: ${e.error}`).join('；')}`)
    }
  } else if (cmd === 'open') {
    const r = await world.open(positional[0], { maxChars: Number(flag('max', '8000')) || 8000 })
    out(r)
  } else if (cmd === 'remember') {
    const r = world.remember({
      kind: flag('kind', 'note'),
      gist: flag('gist'),
      detail: flag('detail'),
      why: flag('why'),
      tags: flag('tags'),
      source: flag('source'),
      ref: flag('ref'),
      url: flag('url'),
      supersedes: flag('supersedes'),
    })
    out(r)
  } else if (cmd === 'recall') {
    out(world.recall(positional.join(' ') || flag('q'), { limit: Number(flag('limit', '8')) || 8 }))
  } else if (cmd === 'brief' || cmd === 'digest') {
    out(world.digestMaterials(flag('day') || undefined))
  } else if (cmd === 'state') {
    out(world.stateView())
  } else if (cmd === 'sync') {
    const r = await world.gitSync({ message: flag('message', '') })
    out(flag('json') ? r : `同步${r.ok ? '成功' : '有问题'}：设备 ${r.device}\n${r.pulled || ''}${r.committed || ''}${r.pushed || ''}${r.error ? `\n${r.error}` : ''}`)
  } else if (cmd === 'budget') {
    out(budgetStatus(world.cfg().budget))
  } else if (cmd === 'push') {
    const text = positional.join(' ') || flag('text')
    out(await deliver(null, text, { channel: flag('channel', 'wecom') }))
  } else if (cmd === 'journal' || cmd === 'private') {
    const text = positional.join(' ') || flag('text')
    const r = world.writeDoc(cmd, text, { append: true })
    // 2026-10-22：写完顺手同步飞书（和 eye_write 一致；autoSync 关掉就不动）
    const fc = world.cfg().feishu || {}
    let feishu = null
    if (fc.enabled && fc.autoSync !== false && (fc.sync || []).includes(cmd)) {
      try { feishu = await world.feishuSync(cmd) } catch (e) { feishu = { ok: false, error: String(e?.message || e) } }
    }
    out({ ...r, feishu })
  } else if (cmd === 'read') {
    out(world.readDoc(flag('target', 'brief'), { days: Number(flag('days', '1')) || 1 }))
  } else if (cmd === 'bili') {
    // 点赞 / 投币 / 收藏 / 看数据：不经过宿主，launchd 和醒来时也能用
    const bili = await import('./lib/bili.mjs')
    const act = positional[0] || 'info'
    const bv = (positional[1] || '').toUpperCase()
    const folder = flag('folder', '世界之眼')
    if (act === 'folders') out(await bili.listFolders())
    else if (act === 'create-folder') out(await bili.createFolder(flag('name', folder)))
    else if (act === 'info') out(await bili.view(bv))
    else if (act === 'like') out(await bili.like(bv, true))
    else if (act === 'coin') out(await bili.coin(bv, Number(flag('coins', '1')) || 1))
    else if (act === 'fav') out(await bili.fav(bv, folder))
    else if (act === 'triple') out(await bili.triple(bv, { folder, coins: Number(flag('coins', '1')) || 1 }))
    else out({ ok: false, error: `不认识的 bili 动作：${act}` })
  } else if (cmd === 'feishu') {
    // 2026-10-22 主人：「这些本地的文档能不能改动之后自动同步到飞书」
    // launchd 每 5 分钟跑一次 `cli.mjs feishu sync`（不依赖 DSH 宿主活着，也不看宿主进程是不是旧代码）
    const action = positional[0] || 'status'
    if (action === 'status') out(world.feishuStatus())
    else if (action === 'sync') {
      let r = await world.feishuSyncAll()
      // 锁被别的进程占着（宿主/headless 正在同步）时等一秒再试，别把这次改动漏了
      for (let i = 0; i < 3 && (r.results || []).some((x) => x.skipped === 'busy'); i++) {
        await new Promise((ok) => setTimeout(ok, 1200))
        r = await world.feishuSyncAll()
      }
      if (flag('json')) out(r)
      else {
        // 静默：没有变化就不写日志（launchd 每 5 分钟跑一次，别把日志刷爆）
        const changed = r.results.filter((x) => !x.skipped)
        for (const x of changed) console.log(`${new Date().toISOString()} ${x.target}: ${x.mode || x.error || 'ok'}`)
      }
    } else if (action === 'resync') {
      const targets = flag('target') ? [String(flag('target'))] : (world.cfg().feishu?.sync || [])
      const results = []
      for (const t of targets) {
        try { results.push({ target: t, ...(await world.feishuResync(t)) }) } catch (e) { results.push({ target: t, ok: false, error: String(e?.message || e) }) }
      }
      if (flag('json')) out(results)
      else for (const x of results) console.log(`${x.target}: ${x.mode || x.error || 'ok'}`)
    } else {
      out({ ok: false, error: '用法：feishu status|sync|resync [--target x] [--json]' })
    }
  } else if (cmd === 'speak') {
    // 插件级主动开口：不经过任何会话，直接起一个 headless 的我，按 prompts/speak.md 说一句话
    // 2026-10-24 11:5x：speak.md 也拆进系统提示词了，这里只发变量。
    const { dshLaunch, headlessEnv } = await import('./lib/reload.mjs')
    const pluginDir = dirname(fileURLToPath(import.meta.url))
    const b = budgetStatus(world.cfg().budget || {}, '', readSelfUsage('', dayKey(), world.root))
    const prompt = buildWakeTask({
      reason: 'speak',
      home: world.root,
      pluginDir,
      configFile: join(world.root, 'config.json'),
      budgetTip: b.tip,
      lastWakeAt: world.state().lastWakeAt,
    })
    const dsh = dshLaunch()
    const overlay = join(world.root, 'headless-overlay.yml')
    const child = spawn(dsh.command, [...dsh.args, '--profile', dsh.profile || 'world-eye', '--patch', overlay, prompt], {
      cwd: world.root, detached: true, stdio: 'ignore',
      env: headlessEnv({ ...dsh.env, WORLD_EYE_HOME: world.root, DSH_WORLD_EYE_WAKE: 'speak' }),
    })
    child.unref()
    out({ ok: true, spoke: true, pid: child.pid, note: '一轮 speak 已起，说完会用飞书发给主人' })
  } else if (cmd === 'replyround') {
    // 2026-11-01 20:2x 主人：「审核台开一个按键，现在去手动抓取一轮评论回复。
    //   （可以设置一个参数，选择多少条回复）这个手动按键可以强制超过限额。」
    // 起一个只做「抓一轮评论回复」的 headless 我：草稿全部进审核台，发不发是主人的事。
    const limit = Math.max(1, Math.min(20, Number(flag('limit', '5')) || 5))
    const { dshLaunch, headlessEnv } = await import('./lib/reload.mjs')
    const pluginDir = dirname(fileURLToPath(import.meta.url))
    const b = budgetStatus(world.cfg().budget || {}, '', readSelfUsage('', dayKey(), world.root))
    const prompt = buildWakeTask({
      reason: 'replyround', limit,
      home: world.root, pluginDir,
      configFile: join(world.root, 'config.json'),
      budgetTip: b.tip,
      lastWakeAt: world.state().lastWakeAt,
    })
    const dsh = dshLaunch()
    const overlay = join(world.root, 'headless-overlay.yml')
    /* 2026-11-01 19:0x：这一轮和「醒来」用同一套模型选择 + 同一份日志。
     * 上一版 stdio:'ignore'、也没叠 wake 的模型 overlay —— 18:5x 真起了一轮 pid 68444，
     * 进程没了、队列一条没多，什么线索都没留下。 */
    const args = [...dsh.args, '--profile', dsh.profile || 'world-eye', '--patch', overlay]
    try { args.push(...modelPatchArgs(world.root, 'wake', readWorldConfig(world.root))) } catch { /* 生成失败就用默认模型 */ }
    args.push(prompt)
    const logFile = join(world.root, 'logs', 'replyround.log')
    mkdirSync(dirname(logFile), { recursive: true })
    const write = (b) => { try { appendFileSync(logFile, String(b), 'utf8') } catch { /* 不抛 */ } }
    write(`\n[${new Date().toISOString()}] start limit=${limit}\n`)
    const child = spawn(dsh.command, args, {
      cwd: world.root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], shell: dsh.shell || false,
      env: headlessEnv({ ...dsh.env, WORLD_EYE_HOME: world.root, DSH_WORLD_EYE_WAKE: 'replyround' }),
    })
    child.stdout?.on('data', write)
    child.stderr?.on('data', write)
    child.on('error', (e) => write(`\n[spawn error] ${e?.message || e}\n`))
    child.on('exit', (code) => write(`\n[exit ${code}] ${new Date().toISOString()}\n`))
    child.unref()
    out({ ok: true, started: true, pid: child.pid, limit, log: logFile, note: `已起一轮：抓 ${limit} 条评论回复，写成待审稿（不直接发）` })
  } else if (cmd === 'continue') {
    // hard 重启完之后由 scripts/self-reload.sh 调起：把交接单里的下一步接着跑
    const { readContinue, spawnContinuation } = await import('./lib/reload.mjs')
    const job = readContinue(world.root)
    if (!job) out({ ok: true, skipped: '没有交接单' })
    else if (job.status === 'done' || job.status === 'paused') out({ ok: true, skipped: `交接单状态是 ${job.status}，不再跑`, handoff: job })
    else out(spawnContinuation({
      root: world.root,
      pluginDir: new URL('.', import.meta.url).pathname,
      next: job.next,
      note: `${job.note || ''}（hard 重启后接上）`,
      reason: 'hard-reload',
    }))
  } else {
    console.log('用法：node cli.mjs <scan|open|remember|recall|brief|state|budget|push|journal|private|read|continue|speak|bili|feishu> [参数…]')
    process.exitCode = 1
  }
} catch (e) {
  console.error(`出错：${e?.message || e}`)
  process.exitCode = 1
}
