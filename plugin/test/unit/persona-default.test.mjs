import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { readPromptLayer } from '../../lib/host/prompt-layers.mjs'

test('a cold World Eye install can activate the generic persona and owners can override it privately', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'world-eye-fresh-persona-'))
  t.after(() => rm(temp, { force: true, recursive: true }))
  const plugin = fileURLToPath(new URL('../../', import.meta.url))
  const prompt = 'persona-core.md'
  const otherDevice = join(temp, 'other')
  const initial = readPromptLayer(plugin, prompt, temp)
  assert.match(initial, /世界之眼公开版的默认人格/)
  assert.equal(readPromptLayer(plugin, prompt, otherDevice), initial)

  const owner = join(temp, 'prompts')
  await mkdir(owner)
  await writeFile(join(owner, prompt), 'Fixture owner persona')
  await writeFile(join(owner, 'persona-core.extra.md'), 'Fixture owner style')
  assert.equal(readPromptLayer(plugin, prompt, temp), 'Fixture owner persona\n\nFixture owner style')
  assert.equal(readPromptLayer(plugin, prompt, otherDevice), initial)
})
