#!/usr/bin/env node
// console/server.mjs —— 人格记忆子系统的小控制台（独立本地服务）
//   node console/server.mjs      → http://127.0.0.1:8793
// 路由与实现都在 app.mjs；这里只负责监听。只绑定 127.0.0.1，不花模型钱。
import { createConsoleApp, resolveConsoleHome, CONSOLE_HOST, CONSOLE_PORT } from './app.mjs'

const home = resolveConsoleHome()
const port = Number(process.env.PERSONA_MEMORY_PORT || CONSOLE_PORT)
const server = createConsoleApp({ home })

server.listen(port, CONSOLE_HOST, () => {
  console.log(`人格记忆控制台: http://${CONSOLE_HOST}:${port}  （数据目录 ${home}）`)
})
