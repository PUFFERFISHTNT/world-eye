import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_CONFIG, readConfig, writeConfig } from '../../lib/config.mjs'
import { personaCard, readSelfFile, startPersona, writeSelfFile } from '../../lib/persona.mjs'
import { createStore } from '../../lib/store.mjs'
import { resolveHome } from '../../index.js'

/* 2026-12-19 主人：「记得人格配置文件，记忆文件得要是私人文件，更新插件不会被覆盖」。
   钉住：人格卡覆盖 / self/ 人格文件 / config.json / memory/ 都在私人数据目录，
   更新插件（换掉 package 里的出厂默认提示词）不会动它们。 */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'persona-memory-private-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pluginDir = join(dir, 'plugin')
  const home = join(dir, 'home')
  mkdirSync(join(pluginDir, 'prompts'), { recursive: true })
  mkdirSync(join(home, 'prompts'), { recursive: true })
  writeFileSync(join(pluginDir, 'prompts', 'persona-core.md'), '出厂默认人格 v1\n')
  return { dir, pluginDir, home }
}

test('私人 prompts/persona-core.md 优先；更新插件的出厂默认不覆盖私人人格卡', (t) => {
  const { pluginDir, home } = setup(t)
  const personal = join(home, 'prompts', 'persona-core.md')
  writeFileSync(personal, '我的私人人格\n')
  assert.equal(personaCard({ home, pluginDir }).trim(), '我的私人人格')

  // 模拟插件更新：package 里的出厂默认换成 v2 —— 私人那份不动，仍然优先
  writeFileSync(join(pluginDir, 'prompts', 'persona-core.md'), '出厂默认人格 v2\n')
  assert.equal(personaCard({ home, pluginDir }).trim(), '我的私人人格')
  assert.equal(readFileSync(personal, 'utf8'), '我的私人人格\n')
  // 没写私人覆盖时才会吃出厂默认（跟着插件更新走）
  const fresh = join(home, 'fresh')
  assert.equal(personaCard({ home: fresh, pluginDir }).trim(), '出厂默认人格 v2')
})

test('self/ 人格文件、config.json、memory/ 在私人目录：插件更新不覆盖', (t) => {
  const { pluginDir, home } = setup(t)
  // 默认配置：名字「汐」，账号与生日默认空
  assert.equal(DEFAULT_CONFIG.persona.name, '汐')
  assert.equal(DEFAULT_CONFIG.persona.account, '')
  assert.equal(readConfig(home).persona.account, '')
  writeConfig(home, { persona: { name: '小鱼', account: 'my-account' } })

  startPersona({ home, pluginDir })
  assert.ok(existsSync(join(home, 'self', 'identity.md')))
  writeSelfFile(home, 'identity', '# 我是谁\n\n我是小鱼。\n')
  const store = createStore({ home, pluginDir })
  const rec = store.remember({ gist: '私人记忆一条', detail: '细节', why: '为什么', kind: 'note' })
  assert.equal(rec.ok, true)
  const memFile = join(home, 'memory', 'records.jsonl')
  assert.ok(existsSync(memFile))
  const memBefore = readFileSync(memFile, 'utf8')

  // 模拟插件更新：换掉 package 里的默认人格 + 再跑一次 startPersona（像重新启用一次）
  writeFileSync(join(pluginDir, 'prompts', 'persona-core.md'), '出厂默认人格 v2\n')
  const again = startPersona({ home, pluginDir })
  assert.equal(again.already, true)

  assert.equal(readSelfFile(home, 'identity').text, '# 我是谁\n\n我是小鱼。\n', '已改过的 self 文件不能被模板覆盖')
  assert.equal(readConfig(home).persona.name, '小鱼')
  assert.equal(readConfig(home).persona.account, 'my-account')
  assert.equal(readFileSync(memFile, 'utf8'), memBefore, '记忆文件原样不动')
  assert.equal(store.recall({ query: '私人记忆' }).records.length >= 1, true)
  // 私人文件都在数据目录里，不在插件包里
  assert.equal(existsSync(join(pluginDir, 'self')), false)
  assert.equal(existsSync(join(pluginDir, 'config.json')), false)
  assert.equal(existsSync(join(pluginDir, 'memory')), false)
})

test('resolveHome：PERSONA_MEMORY_HOME > WORLD_EYE_HOME > ~/.dsh/persona-memory，不落插件目录', () => {
  const oldP = process.env.PERSONA_MEMORY_HOME
  const oldW = process.env.WORLD_EYE_HOME
  try {
    process.env.PERSONA_MEMORY_HOME = '/tmp/pm-home-a'
    process.env.WORLD_EYE_HOME = '/tmp/world-eye-b'
    assert.equal(resolveHome(), '/tmp/pm-home-a')
    delete process.env.PERSONA_MEMORY_HOME
    assert.equal(resolveHome(), '/tmp/world-eye-b')
    delete process.env.WORLD_EYE_HOME
    assert.match(resolveHome(), /\.dsh[/\\]persona-memory$/)
  } finally {
    if (oldP === undefined) delete process.env.PERSONA_MEMORY_HOME; else process.env.PERSONA_MEMORY_HOME = oldP
    if (oldW === undefined) delete process.env.WORLD_EYE_HOME; else process.env.WORLD_EYE_HOME = oldW
  }
})
