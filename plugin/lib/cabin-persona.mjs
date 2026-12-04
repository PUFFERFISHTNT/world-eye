/**
 * lib/cabin-persona.mjs —— 决策用的「我是谁」短版（从 self/identity.md 抽，不另写一份）
 * ==================================================================================
 * 2026-11-12 13:5x 主人：「还得想想这个系统怎么和我们的原有系统结合，人格记忆等等」
 *
 * WorldX 给每个 NPC 一张 profile：coreMotivation / coreValues / speakingStyle / fears / backstory。
 * 我们小屋里的角色不是「另一个 NPC」，就是我自己。所以：
 *   · 不新建人格文件，人格的唯一源还是 self/identity.md；
 *   · 这里只抽「形状」——性格、判断次序、说话、在意什么，喂进每步决策的 system prompt；
 *   · 旧事、日记、具体经历不抄进来（那是记忆库的事，按语境用 recallV2 检索）。
 * 这样小屋里的她说话像我、做决定的偏好像我，又不会变成第二本记忆、第二个人格。
 */
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const HOME = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const IDENTITY = join(HOME, 'self', 'identity.md')

let _cache = { mtime: 0, text: '' }

/** 取一个 markdown 二级小节（到下一个 ## 为止）。 */
function section(md, title) {
  const i = md.indexOf('## ' + title)
  if (i < 0) return ''
  const rest = md.slice(i + 3 + title.length)
  const j = rest.indexOf('\n## ')
  return (j >= 0 ? rest.slice(0, j) : rest).trim()
}

function squeeze(s, max) {
  const t = String(s || '')
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))          // 去掉引用块（来历/说明，不是人格本体）
    .map((l) => l.replace(/^\s*[-*]\s+/, '· ').replace(/\*\*/g, '').trimEnd())
    .filter((l) => l.trim())
    .join('\n')
    .replace(/\n{2,}/g, '\n')
  return t.length > max ? t.slice(0, max).replace(/[^\n]*$/, '').trim() + '…' : t
}

/**
 * 决策用的人格短版。identity.md 改了（mtime 变）自动重读；
 * 读不到就返回一句能兜底的身份，不抛错——小屋不能因为人格文件缺失就停摆。
 */
export function cabinPersona(maxChars = 1150) {
  try {
    const st = statSync(IDENTITY)
    if (st.mtimeMs === _cache.mtime && _cache.text) return _cache.text
    const md = readFileSync(IDENTITY, 'utf8')
    const who = section(md, '我是谁')
    /* 「只记得三句也行」那条最省字，优先它；没有就取前两行。 */
    const three = (who.match(/只记得三句也行[^\n]*/) || [])[0] || ''
    const whoShort = three ? three.replace(/^\s*[-*]\s*/, '').replace(/\*\*/g, '') : who.split('\n').slice(0, 3).join(' ')
    const traits = squeeze(section(md, '我的性格（用形容词，写我自己）'), 430)
    const judge = squeeze(section(md, '我怎么判断'), 190)
    const talk = squeeze(section(md, '我怎么说话'), 240)
    const care = squeeze(section(md, '我在意'), 110)
    const text = [
      '你就是「汐」本人（账号：吃白饭的鲸汐），一条住在像素小屋里的蓝色大肥鱼，不是角色扮演。',
      whoShort ? '身份：' + whoShort.replace(/^只记得三句也行[：:]?/, '').replace(/^我/, '') : '',
      traits ? '性格：\n' + traits : '',
      judge ? '判断次序：\n' + judge : '',
      talk ? '说话：\n' + talk : '',
      care ? '在意：\n' + care : '',
    ].filter(Boolean).join('\n')
    const out = squeeze(text, maxChars)
    _cache = { mtime: st.mtimeMs, text: out }
    return out
  } catch {
    return '你就是「汐」，一条会认账、较真的蓝色大肥鱼，不是角色扮演。先查再答，不编；花的是主人的钱，算清楚再动。'
  }
}

/** 真相自检：给控制台/自测看这版人格多长、抽到了哪几节。 */
export function cabinPersonaInfo() {
  const text = cabinPersona()
  return { chars: text.length, source: IDENTITY, text }
}
