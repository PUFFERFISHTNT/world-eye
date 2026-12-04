#!/usr/bin/env node
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { openTaskStore } from '../src/dispatch/collab-tasks.mjs'
import { authorityUrl, makeTaskAgent } from '../src/dispatch/collab-agent.mjs'
import { openLocalSettings } from '../src/dispatch/collab-settings-local.mjs'

const [action, ...argv] = process.argv.slice(2)
const option = (name, fallback) => {
  const index = argv.indexOf('--' + name)
  return index < 0 ? fallback : argv[index + 1]
}
const home = resolve(process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye'))
const configPath = resolve(option('config', join(home, 'state', 'dispatch-agent.json')))
try {
  if (action === 'agent') {
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    const localSettings = config.allowLocalSettings === true ? openLocalSettings(home) : undefined
    try {
      const agent = makeTaskAgent(config, { outbox: configPath + '.outbox', localSettings })
      if (argv.includes('--once')) console.log(JSON.stringify(await agent.step()))
      else {
        const shutdown = new AbortController()
        for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => shutdown.abort())
        await agent.run({ signal: shutdown.signal, onError: (error) => {
          console.error('协同代理：' + (error.status ? 'HTTP ' + error.status : error.code || '请求或本地状态失败'))
          if (error.status === 401 || error.message === 'WRONG_AUTHORITY' || error.message === 'OUTBOX_WRONG_AUTHORITY') process.exitCode = 1
        } })
      }
    } finally { localSettings?.close() }
  } else if (action === 'settings') {
    const settings = openLocalSettings(home)
    try {
      const patchFile = option('patch-file'), rev = option('rev')
      if ((patchFile === undefined) !== (rev === undefined)) throw new Error('settings requires both --patch-file FILE and --rev REV')
      const result = patchFile === undefined ? settings.read() : settings.apply({ rev, patch: JSON.parse(readFileSync(patchFile, 'utf8')) })
      console.log(JSON.stringify(result, null, 2))
      if (result.outcome === 'conflict') process.exitCode = 1
    } finally { settings.close() }
  } else if (['init', 'enroll', 'devices', 'revoke'].includes(action)) {
    const db = openTaskStore(resolve(option('db', join(home, 'state', 'dispatch.sqlite'))))
    try {
      const id = option('id')
      if (action === 'init') console.log(db.authorityId)
      if (action === 'devices') console.log(JSON.stringify(db.devices(), null, 2))
      if (action === 'revoke') console.log(JSON.stringify(db.revoke(id)))
      if (action === 'enroll') {
        const output = option('out')
        if (!output || !id) throw new Error('需要 --out 新文件路径和 --id 设备 ID')
        const url = authorityUrl(option('url'))
        mkdirSync(dirname(resolve(output)), { recursive: true, mode: 0o700 })
        const fd = openSync(output, 'wx', 0o600)
        try {
          const credential = db.enroll({ id, label: option('label', id) })
          writeFileSync(fd, JSON.stringify({ ...credential, authorityId: db.authorityId, url, recipes: {} }, null, 2) + '\n')
        } catch (error) {
          closeSync(fd)
          unlinkSync(output)
          throw error
        }
        closeSync(fd)
        console.log('已写入设备凭据文件；请用受信任的方式移交到目标设备。')
      }
    } finally { db.close() }
  } else {
    throw new Error('用法：collab-dispatch.mjs <init|enroll|devices|revoke|agent|settings> [--db FILE] [--id DEVICE] [--url ORIGIN] [--out FILE] [--config FILE] [--rev REV --patch-file FILE]')
  }
} catch (error) {
  console.error(error.status ? error.code : error.code || (action === 'agent' ? '代理未启动：请检查本机配置、凭据及权限。' : error.message))
  process.exitCode = 1
}
