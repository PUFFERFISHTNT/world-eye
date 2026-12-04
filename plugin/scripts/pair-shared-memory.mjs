#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { allowPairedMemory, pairMemoryHost, unpackMemoryPairCode } from '../lib/host/memory-pairing-setup.mjs'

try {
  const { positionals: [action], values } = parseArgs({ allowPositionals: true, options: {
    root: { type: 'string' }, authority: { type: 'string' }, peer: { type: 'string' }, access: { type: 'string' },
    label: { type: 'string' }, generation: { type: 'string' },
  } })
  if (!values.root || !['claim', 'grant'].includes(action)) throw new Error('USAGE')
  if (action === 'claim' && process.stdin.isTTY) throw new Error('NONINTERACTIVE_INPUT_REQUIRED')
  if (action === 'grant' && (!values.authority || !values.peer || !values.access)) throw new Error('USAGE')
  let result
  if (action === 'claim') {
    const chunks = []
    let size = 0
    for await (const chunk of process.stdin) {
      size += chunk.length
      if (size > 3020) throw new Error('BAD_MEMORY_PAIRING')
      chunks.push(chunk)
    }
    const code = Buffer.concat(chunks).toString('utf8').trim()
    const invite = code.startsWith('we-memory:1:') ? unpackMemoryPairCode(code) : { code, generation: values.generation }
    result = await pairMemoryHost({ ...values, ...invite })
  } else result = allowPairedMemory(values)
  console.log(JSON.stringify(result))
} catch (error) {
  console.error('共享记忆配对未完成：' + (error.code || error.name))
  console.error('用法：pair-shared-memory.mjs claim --root ABSOLUTE_PATH --label DEVICE --generation GENERATION（配对码从标准输入接收）')
  console.error('或者：pair-shared-memory.mjs grant --root PAIRED_HOST_ROOT --authority MAC_AUTHORITY_CONFIG --peer ID --access read|write|off')
  process.exitCode = 1
}
