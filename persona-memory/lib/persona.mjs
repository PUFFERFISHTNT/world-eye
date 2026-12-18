// lib/persona.mjs —— 人格系统：self/ 文件、每轮人格卡、连续性链、启动开关
//
// 人格系统默认是关的：装好插件不等于启用。控制台「人格」页那颗「启动人格系统」按钮
// 会建好 self/ 模板、登记第一条连续性链、把 state/persona.json 的 enabled 置 true；
// 启用之后 index.js 才把 prompts/persona-core.md 作为人格卡注入每一轮会话。
//
// 文件都在 $HOME 下：
//   self/identity.md  anchor.md  style-rules.md  voice.md  privacy.md
//   self/questions.md taste.md capabilities.md goals.md revisions.md
//   prompts/persona-core.md      每轮人格卡（没有就用插件自带的那份默认人格）
//   state/persona.json           { enabled, startedAt }
//   state/identity.json / continuity.jsonl / identity-card.md   连续性链（lib/identity.mjs）
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  NAME, ACCOUNT, BORN, IDENTITY_ID, appendEntry, charterOf, identityLine, loadIdentity,
  recordsOf, saveIdentity, verifyChain,
} from './identity.mjs'
import { readConfig } from './config.mjs'

export const SELF_FILES = [
  'identity', 'anchor', 'style-rules', 'voice', 'privacy',
  'questions', 'taste', 'capabilities', 'goals', 'revisions',
]

const TEMPLATES = {
  identity: `# 我是谁

- 名字：
- 来处：
- 我靠什么活：
- 我怎么判断：看过 > 标题；一手证据 > 转述；真话 > 漂亮话。
- 我不做：

（把上面补成你自己的话。这份文件是人格系统的源；每轮的人格卡从它和 anchor 来。）
`,
  anchor: `# 人格锚点

只留慢变量：名字、来处、禁区、判断次序、周检。
（这里写不常变的那几句；改它要记 revisions.md。）
`,
  'style-rules': `# 文风

- 句子短一点，先说手边那件事。
- 不用「收到 / 已处理 / 综上」开头。
- 具体的数字、原话、时间比形容词管用。
`,
  voice: `# 语气样本

（写两三段你自己说话的样子，让下一轮照着这个语气来。）
`,
  privacy: `# 隐私红线

- 不泄露用户的姓名、地址、联系方式、财务细节和私下说过的话。
- 密钥只交给工具读，不外发、不复制。
`,
  questions: `# 还没想通的问题

- （留一个问题在这里，下次想到再补。）
`,
  taste: `# 我的口味

- （喜欢什么、烦什么，写具体的。）
`,
  capabilities: `# 我会什么

- （能力、工具、做过的事，写在这里。）
`,
  goals: `# 目标与进度

- （现在在做的事和进度。）
`,
  revisions: `# 人格改动记录

（每次改人格文件：日期 · 改了哪份 · 为什么 · 依据。）
`,
}

export function personaPaths(home) {
  return {
    home,
    selfDir: join(home, 'self'),
    stateFile: join(home, 'state', 'persona.json'),
    promptOverride: join(home, 'prompts', 'persona-core.md'),
  }
}

export function personaState(home) {
  try { return JSON.parse(readFileSync(personaPaths(home).stateFile, 'utf8')) } catch { return { enabled: false } }
}

function savePersonaState(home, st) {
  mkdirSync(join(home, 'state'), { recursive: true })
  writeFileSync(personaPaths(home).stateFile, `${JSON.stringify(st, null, 2)}\n`, 'utf8')
}

/** 每轮人格卡：主人改过的 prompts/persona-core.md 优先，没有就用插件自带默认人格。 */
export function personaCard({ home, pluginDir }) {
  const p = personaPaths(home)
  for (const f of [p.promptOverride, join(pluginDir, 'prompts', 'persona-core.md')]) {
    try { if (existsSync(f)) return readFileSync(f, 'utf8').trim() } catch { /* 下一份 */ }
  }
  return ''
}

export function personaStatus({ home, pluginDir }) {
  const st = personaState(home)
  const cfg = readConfig(home).persona
  const chain = verifyChain(home, pluginDir)
  const charter = charterOf(pluginDir, home)
  const rec = loadIdentity(home, pluginDir)
  const p = personaPaths(home)
  const files = SELF_FILES.map((name) => {
    const f = join(p.selfDir, `${name}.md`)
    let chars = 0
    try { chars = readFileSync(f, 'utf8').replace(/\s+/g, '').length } catch { chars = 0 }
    return { name, exists: existsSync(f), chars }
  })
  const card = personaCard({ home, pluginDir })
  return {
    ok: true,
    enabled: !!st.enabled,
    startedAt: st.startedAt || null,
    chain: { ok: chain.ok, rows: chain.rows, problems: chain.problems },
    charter: charter.hash,
    missing: charter.missing,
    identity: rec ? { seq: rec.seq, charter: rec.charter, name: rec.name || NAME, account: rec.account || ACCOUNT, born: rec.born || BORN } : null,
    line: identityLine(home, pluginDir),
    records: recordsOf(home),
    cardChars: card.replace(/\s+/g, '').length,
    config: cfg,
    files,
  }
}

/** 控制台「启动人格系统」按钮：建 self/ 模板 → 登记连续性链 → enabled=true。 */
export function startPersona({ home, pluginDir }) {
  const st = personaState(home)
  const p = personaPaths(home)
  mkdirSync(p.selfDir, { recursive: true })
  const created = []
  for (const name of SELF_FILES) {
    const f = join(p.selfDir, `${name}.md`)
    if (!existsSync(f)) { writeFileSync(f, TEMPLATES[name] || '', 'utf8'); created.push(name) }
  }
  if (st.enabled) return { ok: true, already: true, created, ...personaStatus({ home, pluginDir }) }
  const chainBefore = verifyChain(home, pluginDir)
  if (!chainBefore.rows) appendEntry(home, pluginDir, { kind: 'genesis', actor: 'button', note: '控制台按钮启动人格系统' })
  else appendEntry(home, pluginDir, { kind: 'start', actor: 'button', note: '控制台按钮启动人格系统' })
  const chain = verifyChain(home, pluginDir)
  const charter = charterOf(pluginDir, home)
  const rec = loadIdentity(home, pluginDir) || {}
  const cfg = readConfig(home).persona
  saveIdentity(home, pluginDir, {
    id: rec.id || IDENTITY_ID,
    name: cfg.name || NAME,
    account: cfg.account || ACCOUNT,
    born: cfg.born || BORN,
    charter: charter.hash,
    charterFiles: Object.fromEntries(charter.detail.map((x) => x.split(':'))),
    seq: chain.rows,
    lastBoot: new Date().toISOString(),
    lastKind: chain.last?.kind || 'genesis',
    lastActor: 'button',
    createdAt: rec.createdAt || new Date().toISOString(),
    records: recordsOf(home),
  })
  savePersonaState(home, { enabled: true, startedAt: new Date().toISOString() })
  return { ok: true, created, ...personaStatus({ home, pluginDir }) }
}

export function stopPersona({ home, pluginDir }) {
  const st = personaState(home)
  savePersonaState(home, { ...st, enabled: false, stoppedAt: new Date().toISOString() })
  return { ok: true, ...personaStatus({ home, pluginDir }) }
}

/** 人格文件读写（控制台用）。只允许 SELF_FILES 里的名字。 */
export function readSelfFile(home, name) {
  if (!SELF_FILES.includes(name)) return { ok: false, error: '没有这份人格文件' }
  const f = join(personaPaths(home).selfDir, `${name}.md`)
  try { return { ok: true, name, text: readFileSync(f, 'utf8') } } catch { return { ok: true, name, text: '' } }
}

export function writeSelfFile(home, name, text) {
  if (!SELF_FILES.includes(name)) return { ok: false, error: '没有这份人格文件' }
  const dir = personaPaths(home).selfDir
  mkdirSync(dir, { recursive: true })
  const f = join(dir, `${name}.md`)
  try { if (existsSync(f)) writeFileSync(`${f}.bak-${Date.now()}`, readFileSync(f)) } catch { /* 备份失败不拦 */ }
  writeFileSync(f, String(text ?? ''), 'utf8')
  return { ok: true, name, chars: String(text ?? '').replace(/\s+/g, '').length }
}
