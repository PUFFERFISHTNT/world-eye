import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { mountSettingsRoutes } from '../../lib/settings-api.mjs'

const pluginDir = fileURLToPath(new URL('../../', import.meta.url))

test('控制台随 DSH 启停：挂载时自动拉起、dispose 时关掉自己拉起的那个', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-memory-lifecycle-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let spawned = null
  let killed = null
  let booted = false
  const effects = []
  const cx = {
    webServer: { register: () => () => {} },
    effect: (fn, name) => { effects.push({ name, dispose: fn() }) },
  }
  const ok = mountSettingsRoutes(cx, {
    home,
    pluginDir,
    autoStart: true,
    parentPid: 43210,
    pollMs: 5,
    tries: 4,
    spawnFn: (cmd, args, opts) => {
      spawned = { cmd, args, opts }
      return { unref() {}, kill(sig) { killed = sig; }, on() {} }
    },
    reachable: async () => {
      if (spawned) booted = true
      return booted
    },
  })
  assert.equal(ok, true)
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(spawned, '挂载时自动拉起控制台')
  assert.equal(spawned.opts.detached, false)
  assert.equal(spawned.opts.windowsHide, true)
  assert.equal(spawned.opts.env.PERSONA_MEMORY_PARENT_PID, '43210')
  assert.equal(spawned.opts.env.PERSONA_MEMORY_HOME, home)
  // 等 startConsole 的探活轮询跑完
  await new Promise((r) => setTimeout(r, 40))
  const closer = effects.find((e) => e.name === 'persona-memory: 控制台随 DSH 关闭')
  assert.ok(closer, '注册了 dispose 清理')
  closer.dispose()
  assert.equal(killed, 'SIGTERM', 'DSH 关闭时把控制台一起关掉')
})

test('控制台子进程：宿主没了（PERSONA_MEMORY_PARENT_PID 不存在）自己退出；宿主还在就照常跑', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-memory-watch-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const run = (parentPid, waitMs) => new Promise((resolve) => {
    const child = spawn(process.execPath, [join(pluginDir, 'console', 'server.mjs')], {
      env: {
        ...process.env, PERSONA_MEMORY_HOME: home, PERSONA_MEMORY_PORT: '0',
        PERSONA_MEMORY_PARENT_PID: String(parentPid), PERSONA_MEMORY_PARENT_CHECK_MS: '60',
      },
      stdio: 'ignore', windowsHide: true,
    })
    let timer = null
    if (waitMs) timer = setTimeout(() => { try { child.kill('SIGTERM') } catch { /* ignore */ } }, waitMs)
    child.once('exit', (code, signal) => { if (timer) clearTimeout(timer); resolve({ code, signal }) })
  })
  // 999999 大概率不存在；挑一个确认没人用的 pid
  let deadPid = 999999
  while (deadPid > 100000) { try { process.kill(deadPid, 0); deadPid -= 1 } catch { break } }
  const gone = await run(deadPid, 0)
  assert.equal(gone.code, 0, '父进程不在 → 检查周期内自己退出')

  // 父进程是当前测试进程（活着）：等一会儿还在跑，再由测试 kill 掉
  const alive = await run(process.pid, 350)
  assert.equal(alive.code, null, '父进程活着时不该自己退')
  assert.equal(alive.signal, 'SIGTERM')
})
