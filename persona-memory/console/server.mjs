#!/usr/bin/env node
// console/server.mjs —— 人格记忆子系统的小控制台（独立本地服务）
//   node console/server.mjs      → http://127.0.0.1:8793
// 路由与实现都在 app.mjs；这里只负责监听。只绑定 127.0.0.1，不花模型钱。
import { createConsoleApp, resolveConsoleHome, CONSOLE_HOST, CONSOLE_PORT } from './app.mjs'

const home = resolveConsoleHome()
const port = Number(process.env.PERSONA_MEMORY_PORT || CONSOLE_PORT)
const server = createConsoleApp({ home })

/* 跟着宿主 DSH 一起关闭（2026-12-19 主人：「能正常启动使用在 DSH 打开的时候，关闭一起关闭，
   不要出现命令行弹窗」）：宿主通过 PERSONA_MEMORY_PARENT_PID 传自己的 pid；
   宿主没了（或退出时没来得及 kill）就在一个检查周期内自己退。手动 `node console/server.mjs` 起时没有这个变量，行为不变。 */
const parentPid = Number(process.env.PERSONA_MEMORY_PARENT_PID || 0)
function watchParent(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const parentAlive = () => {
    try { process.kill(pid, 0); return true } catch (e) { return e?.code === 'EPERM' }
  }
  const tick = () => {
    if (!parentAlive() || (process.ppid > 0 && process.ppid !== pid)) {
      try { server.close() } catch { /* ignore */ }
      process.exit(0)
    }
  }
  const interval = Math.max(50, Number(process.env.PERSONA_MEMORY_PARENT_CHECK_MS) || 1500)
  const timer = setInterval(tick, interval)
  timer.unref?.()
  return timer
}

server.listen(port, CONSOLE_HOST, () => {
  const timer = watchParent(parentPid)
  if (timer) process.once('exit', () => clearInterval(timer))
  console.log(`人格记忆控制台: http://${CONSOLE_HOST}:${port}  （数据目录 ${home}）`)
})
