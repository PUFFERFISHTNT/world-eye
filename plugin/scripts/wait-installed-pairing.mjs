#!/usr/bin/env node
import { lstatSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

function readPrivateToken(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid() || stat.size > 128) {
    throw Error('本机控制台密钥必须是服务账户所有、权限为 0600 的普通文件。')
  }
  const token = readFileSync(file, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error('本机控制台密钥须为 64 位随机十六进制字符串。')
  return token
}

async function main([command, file, ...extra]) {
  if (extra.length || !file) {
    throw Error('用法：wait-installed-pairing.mjs <本机控制台端口|--check-token> <本机密钥文件>')
  }
  const token = readPrivateToken(file)
  if (command === '--check-token') return
  const port = Number(command)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('控制台端口无效。')

  // The port is a local installation setting. Never use a remote health
  // endpoint or require the optional relay for local pairing readiness.
  const deadline = performance.now() + 100_000
  while (performance.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/local-pairing`, {
        headers: { 'x-world-eye-local-pairing': '1', authorization: `Bearer ${token}` },
        redirect: 'error', signal: AbortSignal.timeout(1000),
      })
      if (response.ok) {
        const status = await response.json()
        if (status.managed === true && status.online === true && status.busy === false) return
      } else { await response.body?.cancel() }
    } catch { /* The console may still be starting. */ }
    await delay(500)
  }
  throw Error('世界之眼配对服务未就绪；请核对本机控制台、私网地址和 DSH 端口。')
}

try { await main(process.argv.slice(2)) } catch (error) {
  console.error(error.code || error.message)
  process.exitCode = 1
}
