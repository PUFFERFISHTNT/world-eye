import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  personaDefaultOn, personaIsOn, personaLabelFrom, personaSessionFile, setPersonaOn, validSessionId,
} from '../../lib/session-persona.mjs'
import { readConfig, writeConfig } from '../../lib/config.mjs'
import { startPersona, stopPersona } from '../../lib/persona.mjs'
import { apply as applyPlugin } from '../../index.js'

const pluginDir = fileURLToPath(new URL('../../', import.meta.url))

function dirOf(t) {
  const dir = mkdtempSync(join(tmpdir(), 'persona-memory-chip-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('会话人格开关：默认关只认 .on；默认开除非有 .off；点开点关只影响一个会话', (t) => {
  const dir = dirOf(t)
  const a = 'session-a'
  const b = 'session-b'
  assert.equal(validSessionId(a), true)
  assert.equal(validSessionId(''), false)
  assert.equal(validSessionId('a/b'), false)
  assert.equal(personaIsOn({ dir, id: a, defaultOn: false }), false)
  assert.equal(personaIsOn({ dir, id: a, defaultOn: true }), true)
  assert.equal(personaIsOn({ dir, id: '../x', defaultOn: true }), false)

  assert.equal(setPersonaOn({ dir, id: a, wanted: false, defaultOn: true }), false)
  assert.ok(existsSync(personaSessionFile(dir, a, '.off')))
  assert.equal(personaIsOn({ dir, id: a, defaultOn: true }), false)
  assert.equal(personaIsOn({ dir, id: b, defaultOn: true }), true)
  assert.equal(setPersonaOn({ dir, id: a, wanted: true, defaultOn: true }), true)
  assert.ok(!existsSync(personaSessionFile(dir, a, '.off')))
  assert.ok(existsSync(personaSessionFile(dir, a, '.on')))

  assert.equal(setPersonaOn({ dir, id: b, wanted: true, defaultOn: false }), true)
  assert.equal(setPersonaOn({ dir, id: b, wanted: false, defaultOn: false }), false)
  assert.ok(!existsSync(personaSessionFile(dir, b, '.on')))
})

test('按钮名字 = 人格设置里的命名（config.persona.name 优先于人格卡），不另起名', () => {
  const card = () => '我叫**汐**，一条鱼'
  assert.equal(personaLabelFrom({ cfg: { persona: { name: '汐' } }, loadPrompt: card }), '汐')
  assert.equal(personaLabelFrom({ cfg: { persona: { name: ' 小鱼 ' } }, loadPrompt: card }), '小鱼')
  assert.equal(personaLabelFrom({ cfg: { persona: { name: '' }, identity: { name: '旧名' } }, loadPrompt: card }), '汐')
  assert.equal(personaLabelFrom({ cfg: {}, loadPrompt: () => '' }), '人格')
  // 旧版的 app.personaLabel 不再生效——名字只有人格设置一处
  assert.equal(personaLabelFrom({ cfg: { persona: { name: '汐' }, app: { personaLabel: '别的' } }, loadPrompt: card }), '汐')
  assert.equal(personaDefaultOn({ app: { personaDefault: false } }), false)
  assert.equal(personaDefaultOn({ app: { personaDefault: true } }), true)
  assert.equal(personaDefaultOn({}), false)
})

test('index.js 注入按会话走：默认开 → 可以单会话 .off；关掉默认 → 只有 .on 的会话注入', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-memory-index-chip-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const oldEnv = process.env.PERSONA_MEMORY_HOME
  process.env.PERSONA_MEMORY_HOME = home
  t.after(() => { if (oldEnv === undefined) delete process.env.PERSONA_MEMORY_HOME; else process.env.PERSONA_MEMORY_HOME = oldEnv })
  let textFn = null
  const ctx = {
    tools: { register: (d) => d },
    logger: { info: () => {} },
    inject: (_names, cb) => cb({
      effect: (fn) => fn(),
      systemPrompt: { section: (def) => { textFn = def.text; return def } },
    }),
  }
  applyPlugin(ctx)
  assert.equal(typeof textFn, 'function')
  assert.equal(textFn(), '', '没启动人格不注入')
  startPersona({ home, pluginDir })
  assert.ok(textFn({ agent: { session: { id: 'sess-a' } } }).length > 0, '默认开，会话注入')
  assert.ok(textFn().length > 0, '没有 sessionId（headless）照旧按全局开关')

  const dir = join(home, 'state', 'persona-sessions')
  setPersonaOn({ dir, id: 'sess-a', wanted: false, defaultOn: true })
  assert.equal(textFn({ agent: { session: { id: 'sess-a' } } }), '', '这个会话点掉了就不注入')
  assert.ok(textFn({ agent: { session: { id: 'sess-b' } } }).length > 0, '别的会话照旧')

  writeConfig(home, { app: { personaDefault: false } })
  assert.equal(textFn({ agent: { session: { id: 'sess-b' } } }), '', '默认关，只有 .on 的注入')
  setPersonaOn({ dir, id: 'sess-b', wanted: true, defaultOn: false })
  assert.ok(textFn({ agent: { session: { id: 'sess-b' } } }).length > 0)

  stopPersona({ home, pluginDir })
  assert.equal(textFn({ agent: { session: { id: 'sess-b' } } }), '', '全局停用就不注入')
  assert.equal(textFn(), '')
})
