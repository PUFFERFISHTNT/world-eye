#!/usr/bin/env node
/**
 * scripts/dsv41.mjs —— 天数 V4.1 Flash（512K）通道的手动入口 / supervisor 入口
 * ============================================================================
 * 平时不用敲：DSH 宿主加载世界之眼插件时会拉起 `--supervise` 的脱离进程，
 * 它自己盯 DSH 应用 + 内核值守，决定隧道起停（见 lib/dsv41.mjs 头注释）。
 *
 * 手动排查：
 *   node scripts/dsv41.mjs status          # 一眼看链路（人读）
 *   node scripts/dsv41.mjs status --json   # 机器读（控制台/脚本）
 *   node scripts/dsv41.mjs ensure          # 现在就把转发拉起来
 *   node scripts/dsv41.mjs stop            # 停（值守在会拒绝；--force 越过）
 *   node scripts/dsv41.mjs test            # 发最短对话，量一次
 *   node scripts/dsv41.mjs remote          # 天数容器只读巡检
 *   node scripts/dsv41.mjs supervise       # 前台跑 supervisor（调试用）
 * ============================================================================
 */
import * as d from '../lib/dsv41.mjs'

const argv = process.argv.slice(2)
const has = (f) => argv.includes(`--${f}`)
const val = (f, dft = '') => { const i = argv.indexOf(`--${f}`); const v = argv[i + 1]; return i > -1 && v && !v.startsWith('--') ? v : dft }
const home = process.env.WORLD_EYE_HOME || ''
const json = (o) => console.log(JSON.stringify(o, null, 2))

const phaseText = (f) => ({
  managed: '受管在听', adopted: '接管了已有转发', starting: '正在连', stopped: '没在听',
  conflict: '端口被别人占着', stale: '状态文件里的进程已经没了',
}[f?.phase] || f?.phase || '?')

async function main() {
  if (has('supervise')) {
    // 前台跑；正常由插件 detached 拉起。
    // --assume-gone/--grace/--loops 只给测试用：模拟「应用和值守都不在」验证收工那一段。
    await d.supervise(home, {
      assumeGone: has('assume-gone'),
      graceSec: Number(val('grace', '0')) || 0,
      maxLoops: Number(val('loops', '0')) || Infinity,
    })
    return
  }
  if (has('remote-ensure')) {
    const r = await d.remoteEnsureLoop(home)
    json(r)
    process.exitCode = r.ok ? 0 : 1
    return
  }
  if (has('remote-stop')) {
    const r = await d.stopRemote(home, { why: 'cli', force: has('force') })
    json(r)
    process.exitCode = r.ok ? 0 : 1
    return
  }

  const action = argv[0] || 'status'
  if (action === 'status' || action === 'st') {
    const st = await d.status(home, { deep: has('deep') })
    if (has('json')) return json(st)
    const f = st.forward
    console.log(`通道：${st.enabled ? '开' : '关'} · ${st.config.localPort} → ${st.config.relayHost}:${st.config.relayPort} → 天数 ${st.config.container}`)
    console.log(`转发：${phaseText(f)}${f.ours?.length ? `（pid ${f.ours.join(',')}）` : ''}${(f.procStartedAt || f.startedAt) ? ` · 起于 ${f.procStartedAt || f.startedAt}` : ''}`)
    if (f.conflict) console.log(`  冲突：pid ${f.conflict.pid} ${f.conflict.cmd}`)
    if (f.lastError) console.log(`  上次错：${f.lastError}`)
    console.log(`supervisor：${st.supervisor.running ? `在跑 pid ${st.supervisor.pid}` : '没在跑'}`)
    console.log(`内核值守：${st.keeper.alive ? `在跑 pid ${st.keeper.pid}` : '不在'} · DSH 应用：${st.app.running ? '在跑' : '不在'}`)
    if (st.api) {
      console.log(`模型：${st.api.ok ? `${st.api.dsv41?.id} · max_model_len ${st.api.maxModelLen} · ${st.api.elapsedMs} ms` : `不通（${st.api.error}）`}`)
      if (!st.api.ok && st.relay) console.log(`  中继 18000：${st.relay.ok ? '在听（那就是天数那头的事）' : '没在听（天数→阿里云反向隧道断了）'}`)
    }
    if (st.remote) console.log(`远端容器：${st.remote.phase || st.remote.status || '?'}${st.remote.running === false ? '（没在跑）' : ''}${st.remote.error ? ` · ${st.remote.error}` : ''}`)
    if (st.lastTest) console.log(`上次测试：${st.lastTest.at} ${st.lastTest.ok ? '成功' : '失败'} ${st.lastTest.elapsedMs}ms ${st.lastTest.reply || st.lastTest.error || ''}`)
    return
  }
  if (action === 'ensure') {
    const r = d.ensureForward(home, { reason: 'cli' })
    const w = r.ok && (r.starting || r.started) ? await d.waitForward(home, { ms: 8000 }) : null
    json({ ...r, waited: w ? { ok: w.ok, phase: w.phase } : null })
    process.exitCode = r.ok ? 0 : 1
    return
  }
  if (action === 'stop') {
    const r = await d.stopForward(home, { force: has('force'), why: 'cli' })
    json(r)
    process.exitCode = r.ok ? 0 : 1
    return
  }
  if (action === 'supervisor') {
    if (has('stop')) {
      const st = d.supervisorStatus(home)
      if (st.running) { try { process.kill(st.pid, 'SIGTERM') } catch { /* ignore */ } }
      json({ ok: true, stopped: st.running, pid: st.pid })
      return
    }
    const r = d.ensureSupervisor(home, { reason: 'cli' })
    json(r)
    process.exitCode = r.ok ? 0 : 1
    return
  }
  if (action === 'test') {
    const r = await d.testChat(home, { timeoutMs: Number(val('timeout', '0')) || 0 })
    if (has('json')) return json(r)
    const total = r.steps?.map((s) => `${s.name} ${s.ok ? '✓' : '✗'} ${s.ms}ms`).join(' · ') || ''
    console.log(r.ok ? `通了（${r.elapsedMs} ms）· 回复：「${r.reply}」` : `没通（${r.stage}）：${r.error}`)
    if (total) console.log(`  ${total}`)
    if (r.hint) console.log(`  提示：${r.hint}`)
    if (r.usage) console.log(`  tokens：in ${r.usage.prompt_tokens ?? '—'} / out ${r.usage.completion_tokens ?? '—'}`)
    process.exitCode = r.ok ? 0 : 1
    return
  }
  if (action === 'remote') {
    const r = d.remoteInspect(home, { force: true })
    json(r)
    return
  }
  if (action === 'log') {
    for (const line of d.tailLog(home, Number(val('n', '30')) || 30)) console.log(line)
    return
  }
  console.log('用法：status [--json] [--deep] · ensure · stop [--force] · test [--json] · remote · log [--n 30] · supervisor [--stop] · supervise')
  process.exitCode = 2
}

main().catch((e) => { console.error(`dsv41: ${e?.stack || e}`); process.exitCode = 1 })
