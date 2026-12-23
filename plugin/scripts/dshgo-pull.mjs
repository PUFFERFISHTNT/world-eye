#!/usr/bin/env node
/**
 * DSH GO 手机端拉一次：人格包 + 配对记忆快照（路 B）。
 *
 * 用法：
 *   node scripts/dshgo-pull.mjs [--root ABS] [--persona-only | --memory-only]
 *
 * 需要这台设备的 root 里已有 state/memory-authority/binding.json（配对时写的，paired 字段）。
 * 没配对就报 NO_MEMORY_BINDING 退出 1，不写任何文件。
 */
import { parseArgs } from 'node:util'
import { sharedMemoryTarget } from '../kernel/memory-target.mjs'
import { rootDir } from '../lib/dsh-web.mjs'
import { pullMemorySnapshot, pullPersonaPack } from '../lib/host/persona-pull.mjs'

try {
  const { values } = parseArgs({ options: {
    root: { type: 'string' },
    'persona-only': { type: 'boolean' },
    'memory-only': { type: 'boolean' },
  } })
  const root = values.root || rootDir()
  const target = sharedMemoryTarget(root)
  if (!target || target.mode !== 'remote') throw new Error('NO_MEMORY_BINDING')
  const out = {}
  if (!values['memory-only']) out.persona = await pullPersonaPack({ root, bindingFile: target.file })
  if (!values['persona-only']) out.memory = await pullMemorySnapshot({ root, bindingFile: target.file })
  console.log(JSON.stringify(out))
} catch (error) {
  console.error('DSH GO 拉取没成：' + (error?.code || error?.message || error))
  process.exitCode = 1
}
