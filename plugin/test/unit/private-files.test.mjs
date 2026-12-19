import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorld } from '../../lib/core.mjs'
import { readPromptLayer } from '../../lib/host/prompt-layers.mjs'

/* 2026-12-19 主人：「记得人格配置文件，记忆文件得要是私人文件，更新插件不会被覆盖」。
   钉住两件事：① 私人数据（config.json / memory/ / prompts/persona-core.md）都在 WORLD_EYE_HOME，
   插件目录只放出厂默认；② 就算插件包更新换了出厂默认提示词，私人那份优先、原样不动。 */
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-private-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('插件只放出厂默认：私人 prompts/persona-core.md 优先，插件更新不覆盖私人文件', (t) => {
  const dir = temp(t)
  const pluginDir = join(dir, 'plugin')
  const home = join(dir, 'world-eye')
  mkdirSync(join(pluginDir, 'prompts'), { recursive: true })
  mkdirSync(join(home, 'prompts'), { recursive: true })
  const shipped = join(pluginDir, 'prompts', 'persona-core.md')
  const personal = join(home, 'prompts', 'persona-core.md')
  writeFileSync(shipped, '出厂默认人格 v1')
  writeFileSync(personal, '我的私人人格')
  const before = readFileSync(personal, 'utf8')

  assert.equal(readPromptLayer(pluginDir, 'persona-core.md', home), '我的私人人格')
  // 模拟插件更新：包里的出厂默认被换成 v2 —— 私人那份不动、仍然优先
  writeFileSync(shipped, '出厂默认人格 v2')
  assert.equal(readPromptLayer(pluginDir, 'persona-core.md', home), '我的私人人格')
  assert.equal(readFileSync(personal, 'utf8'), before)
  // 没有私人覆盖的部署才吃出厂默认（跟着插件更新走）
  assert.equal(readPromptLayer(pluginDir, 'persona-core.md', join(dir, 'fresh-home')), '出厂默认人格 v2')
  // 私人追加层 .extra.md 也留在私人目录
  writeFileSync(join(home, 'prompts', 'persona-core.extra.md'), '我的私人文风')
  assert.equal(readPromptLayer(pluginDir, 'persona-core.md', home), '我的私人人格\n\n我的私人文风')
})

test('配置与记忆落在私人数据目录：不写进插件目录', (t) => {
  const dir = temp(t)
  const pluginDir = join(dir, 'plugin')
  const home = join(dir, 'world-eye')
  mkdirSync(join(pluginDir, 'prompts'), { recursive: true })
  writeFileSync(join(pluginDir, 'prompts', 'persona-core.md'), '出厂默认人格')
  const world = createWorld({ home })

  assert.equal(world.root, home)
  assert.equal(world.paths.cfgFile, join(home, 'config.json'))
  assert.equal(world.paths.memoryFile, join(home, 'memory', 'records.jsonl'))
  assert.equal(world.paths.selfDir, join(home, 'self'))
  assert.ok(existsSync(join(home, 'memory')), '私人记忆目录建在 home 下')
  assert.equal(existsSync(join(pluginDir, 'config.json')), false, '插件目录里没有 config.json')
  assert.equal(existsSync(join(pluginDir, 'memory')), false, '插件目录里没有 memory/')

  world.saveCfg({ ...world.cfg(), app: { ...(world.cfg().app || {}), personaDefault: true, personaLabel: '小鱼' } })
  assert.equal(existsSync(join(home, 'config.json')), true)
  assert.equal(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).app.personaLabel, '小鱼')
  // 会话人格开关（state/persona-sessions）也挂在私人 state 下，不在插件包内
  assert.equal(join(home, 'state', 'persona-sessions').startsWith(pluginDir), false)
})
