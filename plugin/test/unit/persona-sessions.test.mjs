/**
 * test/unit/persona-sessions.test.mjs —— 会话人格按钮的「默认全开 + 可改名」（2026-12-19）
 *
 * 主人原话：「插件设置页面里面加一个按钮，如果开启就默认一直开启人格按钮对于任何会话，
 *   就是那个汐的按钮，当然这个可以重命名，根据人格的名字」
 *
 * 钉住四件事：
 *   ① 默认关：单词只有 .on 才算开；app.personaDefault=true 时没标记也算开；
 *   ② 默认开时点一下关掉 = 写 .off 只关这一个会话，别的会话照旧开；
 *   ③ 再点开 = 写 .on 并清掉 .off；
 *   ④ 按钮名字：app.personaLabel 优先，其次人格卡「我叫**汐**」，再其次 identity.name；不合法的 sessionId 永远 false。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  personaDefaultOn, personaIsOn, personaLabelFrom, personaSessionFile, setPersonaOn, validSessionId,
} from '../../lib/host/persona-sessions.mjs'

function dirOf(t) {
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-persona-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const PERSONA_PROMPT = '# 人格核心\n\n- 我叫**汐**，账号「吃白饭的鲸汐」，一条住在机器里的蓝色大肥鱼。\n'

test('默认关：只有点过的会话才开；默认开：没标记的会话也算开', (t) => {
  const dir = dirOf(t)
  const id = 'session-abc-1'
  assert.equal(personaIsOn({ dir, id, defaultOn: false }), false)
  assert.equal(personaIsOn({ dir, id, defaultOn: true }), true)
  assert.equal(validSessionId(id), true)
  assert.equal(validSessionId(''), false)
  assert.equal(validSessionId('a/b'), false)
  assert.equal(personaIsOn({ dir, id: '../x', defaultOn: true }), false)
})

test('点开 / 点关：默认开时关一个会话写 .off，只关它自己；再点开清掉 .off', (t) => {
  const dir = dirOf(t)
  const a = 'session-a'
  const b = 'session-b'
  assert.equal(setPersonaOn({ dir, id: a, wanted: false, defaultOn: true }), false)
  assert.ok(existsSync(personaSessionFile(dir, a, '.off')))
  assert.equal(personaIsOn({ dir, id: a, defaultOn: true }), false)
  assert.equal(personaIsOn({ dir, id: b, defaultOn: true }), true, '别的会话不受影响')
  assert.equal(setPersonaOn({ dir, id: a, wanted: true, defaultOn: true }), true)
  assert.ok(!existsSync(personaSessionFile(dir, a, '.off')))
  assert.ok(existsSync(personaSessionFile(dir, a, '.on')))
  // 默认关时点关只删 .on，不写 .off
  assert.equal(setPersonaOn({ dir, id: b, wanted: true, defaultOn: false }), true)
  assert.equal(setPersonaOn({ dir, id: b, wanted: false, defaultOn: false }), false)
  assert.ok(!existsSync(personaSessionFile(dir, b, '.on')))
  assert.ok(!existsSync(personaSessionFile(dir, b, '.off')))
  // 默认关时即使留着一张旧 .off，也不算「开」
  setPersonaOn({ dir, id: b, wanted: false, defaultOn: true })
  assert.equal(personaIsOn({ dir, id: b, defaultOn: false }), false)
})

test('按钮名字：配置优先，其次人格卡里的名字，再其次 identity.name', () => {
  const loadPrompt = (n) => (n === 'persona-core.md' ? PERSONA_PROMPT : '')
  assert.equal(personaLabelFrom({ cfg: { app: { personaLabel: ' 小鱼 ' }, identity: { name: '世界之眼' } }, loadPrompt }), '小鱼')
  assert.equal(personaLabelFrom({ cfg: { app: { personaLabel: '' }, identity: { name: '世界之眼' } }, loadPrompt }), '汐')
  assert.equal(personaLabelFrom({ cfg: { identity: { name: '世界之眼' } }, loadPrompt: () => '' }), '世界之眼')
  assert.equal(personaLabelFrom({ cfg: {}, loadPrompt: () => '' }), '人格')
})

test('默认开关：只有 app.personaDefault === true 才算开', () => {
  assert.equal(personaDefaultOn({ app: { personaDefault: true } }), true)
  assert.equal(personaDefaultOn({ app: { personaDefault: 'true' } }), false)
  assert.equal(personaDefaultOn({ app: { personaSessions: true } }), false, '旧开关 personaSessions 不算新开关')
  assert.equal(personaDefaultOn({}), false)
})
