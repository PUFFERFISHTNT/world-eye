import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

export function createHostLog(logDir, log) {
  const logFile = join(logDir, 'host.log')
  const logLine = (msg) => {
    const line = `${new Date().toISOString()} ${msg}\n`
    try { appendFileSync(logFile, line, 'utf8') } catch { /* 记录失败不阻止原操作 */ }
    try { log(msg) } catch { /* 宿主可能未提供 logger */ }
  }
  return { logFile, logLine }
}
