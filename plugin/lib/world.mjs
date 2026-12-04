/**
 * lib/world.mjs —— 汐的小屋：虚拟世界的**唯一实现**（数据 + 规则）
 *
 * 2026-11-11 07:5x 主人最后一句话：「要融入我们的插件里面这个虚拟世界」。
 * 之前这些逻辑全在 ~/.dsh/world-eye/scripts/room-wall.mjs 的 HTTP 处理器里，
 * 插件本体碰不到它 → 三班（门房/QQ/出海）只能靠 shell 去 curl。这一份搬出来以后：
 *
 *   room-wall.mjs   → 只剩静态服务 + 把 HTTP 请求转给它（不再自己算数）
 *   index.js        → eye_world 工具直接调（服务没起也能用，不走 HTTP）
 *   world-act/life  → 也用这一份，不再各自实现
 *
 * 只做机器活：数值怎么变、钱怎么花、日志怎么写、现场卡怎么排。
 * 「她现在该做什么」是判断，不在这里 —— 那是我自己的事（eye_world / world-life.mjs）。
 *
 * 用法：
 *   const W = createWorldLib(join(homedir(), '.dsh', 'world-eye'))
 *   W.readStats(); W.buy('water', {by:'door'}); W.renderWorldMd()
 */
import { readFileSync, writeFileSync, appendFileSync, renameSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { cabinNativeEnabled, createCabinClient } from './cabin-native.mjs'
import { sharedMatchRows } from './cabin-companion.mjs'
import { cabinMoodCause, cabinExperienceNote } from './cabin-mood.mjs'
/* 心情：世界的事要推我们自己的心情值，就走我们自己的判定函数（和 eye_feel 同一个 appraise）。 */
import { appraise as appraiseMood, decayChannels, decayCarry, carryFromValue, CHANNELS, CHANNEL_KEYS, NEUTRAL } from './mood.mjs'

export const PLACE_CN = {
  home: '小屋', xjhome: '小屋', 'xiaojingyu-home': '小屋', 'qianxia-home': '前夏的家',
  park: '公园', 'qianxia-park': '公园', 'qianxia-shop': '小卖部',
  'world-arcade': '电玩城', 'world-onsen': '汤屋', 'world-restaurant': '餐厅', qingxi: '清溪村', 'qingxi-village': '清溪村',
}
const STATS_DEFAULT = { satiety: 72, hydration: 66, energy: 58, joy: 62, warmth: 55, money: 30, bag: [], at: new Date().toISOString() }
const NUM = ['satiety', 'hydration', 'energy', 'joy', 'warmth', 'money']
const readJson = (f, d = null) => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return d } }
const writeJson = (f, v) => {
  try { mkdirSync(dirname(f), { recursive: true }) } catch { /* 目录在 */ }
  const tmp = `${f}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(v))
  renameSync(tmp, f)
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v))
const dayLocal = (d = new Date()) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
const hhmm = (iso) => (iso ? new Date(iso).toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5) : '--:--')

/* ── 谁写哪个文件（2026-11-11 05:2x 主人：「数据别冲突」）─────────────────
 * 每个状态文件**只有一个写入者**，别的地方一律读。以后加功能先看这张表：
 *
 *   state/world-stats.json   写：本文件的 patchStats/writeStatsRaw（插件、room-wall、轻班、eye_world 都走它）
 *                                读：投影、游戏 window.__world、2D 页面
 *   state/world-life.jsonl   写：recordLife（买卖/吃/零花/动作结算都走它，只 append）
 *   state/world-cmd.json     写：queueAct（eye_world / 轻班 / 2D 页面）——**单槽，后写覆盖先写**
 *                                消费：Godot 的 dsh_bridge.gd 或 world2d.html，执行完 POST /world/done 清空
 *                                ⚠️ 同一时刻只该有一个消费者（现在是控制台那个游戏实例）
 *   state/world-here.json    写：**正在跑的那个游戏页**（每秒 POST）——只能有一个实例在写，
 *                                这就是为什么桌面改成截图流、不再自己跑第二个游戏
 *   state/world-real.json    写：scripts/world-real.mjs（--push）——谁在决定 / 真实我在干什么
 *   state/world-control.json 写：releaseControl/claimControl（eye_world stop / handoff）
 *                                **停止操控 ≠ 停会话**：会话还活着、人在聊天，也可以已经把手放开了
 *   state/room.json          写：writeRoom（eye_world action=room）——我此刻真实在干什么（work/chat/wander/rest/sleep/away）
 *                                以前靠手写 bash，三班老忘；现在有工具，且世界拿它当唯一真相
 *   state/world-settle.json  写：settleDue（按表发工资/结算体力，轻班每轮跑一次）
 *   state/world-wage.json    写：wageAccrue（真实在干活的分钟数 → 攒够就发工资）
 *   state/world-plan.json    写：handoff()（会话收尾 / 轻班 / eye_world 都走它）——我接下来的安排
 *                                权限 QQ(3) > 在岸/出海(2) > 轻班(1)，低的撞上还活着的不许盖
 *   state/world-plan-history.jsonl 写：handoff()（只 append，去复读要读最近三张）
 *   state/world.md           写：renderWorldMd（本文件，20 秒节流）——三班读的现场卡
 *   state/mood.json          写：eye_feel（权威）+ nudgeMoodFromWorld（±2 小步、20 分钟限频）
 *   state/game-shot.jpg/.json 写：控制台实例上传（/game-shot）——桌面壁纸只读
 *   journal/world/<日期>.md  写：renderWorldMd 每分钟从 world-life.jsonl 抄（进同步仓）
 *
 * 两条铁律：①两个进程别同时写同一个文件（要写就都调这里）；②改了格式先想谁会读它。
 */
export function createWorldLib(home) {
  const HOME = home
  const ROOT = join(HOME, 'projects', 'pixel-house')
  const STATE = join(HOME, 'state')
  const paths = {
    home: HOME, root: ROOT, state: STATE,
    stats: join(STATE, 'world-stats.json'),
    life: join(STATE, 'world-life.jsonl'),
    cmd: join(STATE, 'world-cmd.json'),
    cmdDesktop: join(STATE, 'world-cmd-desktop.json'),
    lastAct: join(STATE, 'world-last-act.json'),
    bridgeErrors: join(STATE, 'bridge-errors.jsonl'),
    here: join(STATE, 'world-here.json'),
    hereConsole: join(STATE, 'world-here-console.json'),
    real: join(STATE, 'world-real.json'),
    control: join(STATE, 'world-control.json'),
    room: join(STATE, 'room.json'),
    settle: join(STATE, 'world-settle.json'),
    wage: join(STATE, 'world-wage.json'),
    plan: join(STATE, 'world-plan.json'),
    planHistory: join(STATE, 'world-plan-history.jsonl'),
    mood: join(STATE, 'mood.json'),
    view: join(STATE, 'wall-view.json'),
    around: join(STATE, 'world-around.json'),
    worldMd: join(STATE, 'world.md'),
    journal: join(HOME, 'journal', 'world'),
    catalog: join(ROOT, 'site', 'catalog.json'),
  }
  const VIEW_DEFAULT = { yaw: Math.PI * 0.18, pitch: 0.99, zoom: 5.9, follow: true, seq: 0 }

  const catalog = () => readJson(paths.catalog, { products: [], wallet: { start: 30, daily: 20, cap: 80, bagSlots: 12 } })

  /* ── 身上的数：读的时候顺手算自然变化 ──
   * 2026-11-11 13:0x 主人：「饿了吃饭，渴了喝水。且这些数值会随着时间动态变化」
   * 饱腹 -0.12/分（8 小时掉 58）、水分 -0.16/分（6 小时掉 58）；
   * 精力改成**跟昼夜走**：白天清醒着慢慢掉（-0.03/分），夜里该睡的时候回（+0.08/分）。
   * 以前不管几点都 +0.04，等于「不睡也会越站越精神」，不像人。 */
  const hourOf = (ms = Date.now()) => { const d = new Date(ms); return d.getHours() + d.getMinutes() / 60 }
  const isNight = (hh = hourOf()) => hh >= 23 || hh < 6.5
  /* 有机器人软件（bridge）时**以游戏为权威**：身上的数由 life.gd 按小时结算，
   * 我们只在 5 分钟内同步过一次就不再自己算，免得两套账越差越远
   * （2026-11-11 13:0x 主人：「现成的直接用机器人软件，不要自己写」）。 */
  const BRIDGE_FRESH_MS = 5 * 60 * 1000
  const bridgeFresh = (s) => Number(s && s.bridgeAt ? Date.now() - Date.parse(s.bridgeAt) : 0) < BRIDGE_FRESH_MS
  function readStats() {
    const cur = { ...STATS_DEFAULT, ...(readJson(paths.stats, {}) || {}) }
    const mins = Math.max(0, (Date.now() - new Date(cur.at || Date.now()).getTime()) / 60000)
    if (mins > 1 && !bridgeFresh(cur)) {
      cur.satiety = Math.max(0, Math.round(cur.satiety - mins * 0.12))
      cur.hydration = Math.max(0, Math.round(cur.hydration - mins * 0.16))
      const dE = isNight() ? mins * 0.08 : -mins * 0.03
      cur.energy = Math.max(0, Math.min(100, Math.round(cur.energy + dE)))
      cur.at = new Date().toISOString()
      try { writeFileSync(paths.stats, JSON.stringify(cur)) } catch { /* 写不进就算了，下一次再来 */ }
    }
    return cur
  }
  let _moodPushKey = ''
  /* 我们的心情词 → 游戏气泡那 15 个 emoji 之一（character.gd 的 MOOD_CELLS 只认这几个，
   * 给别的字图标根本不画）。词表见 lib/mood 那套，找不到就按字面猜、再不行给 🙂。 */
  const MOOD_ICON_RULES = [
    [/特别开心|很开心|开心|高兴|兴奋|来劲|爽/, '😄'],
    [/踏实|安心|平静|稳|定下来/, '🙂'],
    [/满足|舒服|舒服|惬意|暖/, '😌'],
    [/好奇|有趣|有意思|新鲜/, '😊'],
    [/得意|骄傲|酷/, '😎'],
    [/喜欢|爱|感动|温柔/, '🥰'],
    [/累|乏|困|疲/, '🥱'],
    [/闷|烦|躁|堵|无语/, '😑'],
    [/难过|失落|委屈|疼|后怕/, '😔'],
    [/难受|撑不住|焦虑|急/, '😣'],
    [/悬着|担心|不安/, '😟'.replace('😟', '🥺')],
  ]
  function moodIconFor(word) {
    const w = String(word || '')
    for (const [re, icon] of MOOD_ICON_RULES) if (re.test(w)) return icon
    return '🙂'
  }
  /* 把我们的心情推给桥（游戏里点小人的气泡、卡片、三班读到的 status 就都是这一份）。
   * 只在词或值真的变了才发，别每 6 秒喊一次。 */
  function pushMoodToBridge() {
    const info = bridgeInfo()
    if (!info || !info.url) return null
    const rec = readJson(paths.mood, {}) || {}
    if (!rec.mood) return null
    const h = Array.isArray(rec.history) ? rec.history[rec.history.length - 1] : null
    const cause = String((h && h.note) || rec.lastWorldAppraisal?.trigger || '').replace(/^小屋：/, '')
    const icon = rec.icon || moodIconFor(rec.mood)
    const key = JSON.stringify([info.url, info.pid, info.at, rec.mood, Math.round(Number(rec.value) || 0), icon, cause])
    if (key === _moodPushKey) return null
    _moodPushKey = key
    void bridgePost(info, '/v1/mood', { word: rec.mood, icon, cause }).then(row => {
      if (!row.ok && _moodPushKey === key) _moodPushKey = ''
    })
    return { word: rec.mood, value: rec.value }
  }
  /* 把游戏的 feeling/钱包/背包同步成本地镜像（现场卡、日志、心情联动都读这一份）。
   * 只写镜像，不改游戏；游戏不在就返回 null，接着用上一份镜像。 */
  async function syncFromBridge({ appraiseSharedGames = false } = {}) {
    const st = await bridgeGet('/v1/status', 2000)
    if (!st?.connected || !st.feeling || !Number.isFinite(st.feeling.energy)) return null
    const f = st.feeling || {}
    const cur = readJson(paths.stats, {}) || {}
    const next = { ...cur }
    for (const k of ['satiety', 'hydration', 'energy', 'joy', 'warmth']) {
      if (Number.isFinite(Number(f[k]))) next[k] = Math.round(Number(f[k]))
    }
    /* 2026-11-25 21:1x：游戏断连时桥还在回最后一帧（wallet=0 / bag=[]），
       这里照抄就把本地的零花和背包抹成 0 —— 领了零花、买了面包，下一次读又归零。
       画面超过 10 分钟没动（和 status 的「冻住」同一条线）就不认它的钱包和背包。 */
    const hereAt = Date.parse((readJson(paths.here, {}) || {}).at || '') || 0
    const bridgeFrozen = hereAt > 0 && (Date.now() - hereAt) / 60000 >= 10
    if (Number.isFinite(Number(st.wallet)) && !bridgeFrozen) next.money = Number(st.wallet)
    if (Number.isFinite(st.lastMealAt) && !bridgeFrozen) next.lastMealAt = st.lastMealAt
    const cat = catalog()
    if (Array.isArray(st.bag) && !bridgeFrozen) {
      const bag = []
      for (const b of st.bag) {
        const p = (cat.products || []).find((x) => x.id === b.id) || {}
        const n = Math.max(1, Math.min(12, Number(b.count) || 1))
        for (let i = 0; i < n; i++) bag.push({ id: b.id, name: b.name || p.name || b.id, kind: b.kind || p.kind, price: p.price, taste: p.taste || '' })
      }
      next.bag = bag
    }
    next.bagSlots = Number(st.bagSlots || next.bagSlots || 12)
    next.hunger = String(st.hunger || '')
    /* 2026-11-11 14:4x 主人：「游戏心情值和我们的心情值要同步，按照我们的心情值」。
     * 以前这里是反的：桥算 mood（很开心😄）、我们照抄成 gameMood，eye_feel 写的 joy 又被
     * 这一次同步盖掉——两套账各说各的。现在以 mood.json 为准：
     *   · joy（卡片/投影/三班看到的那条"开心"）用我们自己的心情值；
     *   · gameMood 用我们的词 + 最近一次为什么；
     *   · 游戏自己算的 joy 只存进 gameJoy，用来推情绪（小屋真发生了事才动我们的分）。 */
    const sharedGames = sharedMatchRows(st.sharedGames).filter(game => game.moodEvent).sort((a, b) => a.at - b.at)
    const latestSharedId = sharedGames.at(-1)?.matchId
    const newSharedInMirror = latestSharedId && latestSharedId !== cur.gameSharedMatchId
    if (latestSharedId) next.gameSharedMatchId = latestSharedId
    if (st.moodEvidence) {
      next.gameFeelingAt = st.moodEvidence.feelingAt
      const recent = new Map((cur.recentMoodEvents || []).filter(e => Date.now() - Date.parse(e.at) < 30 * 60_000).map(e => [e.id, e]))
      for (const event of st.moodEvidence.actions || []) {
        const note = cabinExperienceNote(event)
        if (event.id && note && Number.isFinite(event.at)) recent.set(event.id, { id:event.id, at:new Date(event.at).toISOString(), kind:'cabin', note:'小屋 · ' + note, delta:0 })
      }
      next.recentMoodEvents = [...recent.values()].sort((a,b) => a.at.localeCompare(b.at)).slice(-8)
    }
    // A single resident loop appraises matches. Polls for status, money or manual actions only mirror them.
    if (appraiseSharedGames) {
      const now = Date.now()
      for (const game of sharedGames) {
        if (game.at < now - 24 * 3600_000 || game.at > now + 5_000) continue
        try {
          moodFromWorld({
            kind: game.residentResult === 'lost' ? 'disappointed' : game.residentResult === 'draw' ? 'warm' : 'joy',
            note: `${game.label}，${game.livedResult}`, sharedMatchId: game.matchId, stepCap: 2,
          })
        } catch { /* The next poll can retry from the durable game ledger. */ }
      }
    }
    // A shared game can also fulfil a native wish in the same snapshot. Only appraise that snapshot once.
    const prevJoy = cur.gameJoy
    const gameJoy = Number.isFinite(f.joy) ? Math.round(f.joy) : cur.gameJoy
    if (!newSharedInMirror && Number.isFinite(prevJoy) && Number.isFinite(gameJoy)) {
      try {
        const cause = cabinMoodCause(st, cur, gameJoy - prevJoy)
        if (cause) moodFromWorld({ ...cause, stepCap: 4 })
      } catch { /* The game remains available even if the mood file cannot be updated. */ }
    }
    const moodRec = readJson(paths.mood, {}) || {}
    const ourJoy = Number(moodRec.value)
    if (Number.isFinite(ourJoy)) next.joy = Math.round(Math.max(0, Math.min(100, ourJoy)))
    const lastMoodNote = (() => {
      const h = Array.isArray(moodRec.history) ? moodRec.history[moodRec.history.length - 1] : null
      return String((h && h.note) || moodRec.lastWorldAppraisal?.trigger || '').replace(/^小屋：/, '')
    })()
    if (moodRec.mood) next.gameMood = { word: moodRec.mood, icon: moodRec.icon || moodIconFor(moodRec.mood), cause: lastMoodNote, at: new Date().toISOString() }
    else if (st.mood && st.mood.word) next.gameMood = { word: st.mood.word, icon: st.mood.icon || '', cause: st.mood.cause || '' }
    next.gameMoodRaw = st.mood && st.mood.word ? { word: st.mood.word, icon: st.mood.icon || '', cause: st.mood.cause || '' } : (next.gameMoodRaw || null)
    next.gameJoy = gameJoy
    next.bridgeAt = new Date().toISOString()
    next.at = next.bridgeAt
    try { writeFileSync(paths.stats, JSON.stringify(next)) } catch { return null }
    try { pushMoodToBridge() } catch { /* 桥不收也不影响镜像 */ }
    return next
  }
  /* 只写「身上的数」这几个字段：页面 POST 进来会夹带 cause/place/action，
     以前原样落盘，把 world-stats.json 写成了日志混装（2026-11-11 04:2x 看到） */
  /* bridgeAt 也留着：页面结算会走 patchStats，以前一写就把「刚跟游戏同步过」的记号抹掉，
     镜像立刻回到自己算的账（2026-11-11 13:1x 验出来）。 */
  const STAT_KEYS = ['satiety', 'hydration', 'energy', 'joy', 'warmth', 'money', 'bag', 'lastAllowanceDay', 'bridgeAt', 'gameJoy', 'gameSharedMatchId', 'gameFeelingAt', 'recentMoodEvents', 'gameMood', 'gameMoodRaw']
  function writeStatsRaw(s) {
    const keep = {}
    for (const k of STAT_KEYS) if (s[k] !== undefined) keep[k] = s[k]
    const next = { ...keep, at: new Date().toISOString() }
    try { writeFileSync(paths.stats, JSON.stringify(next)) } catch { /* 同上 */ }
    return next
  }
  /* 改数值 = 真改 + 落一条变动日志（主人：「虚拟世界干了什么要留下日志和数值变动记录」） */
  function patchStats(patch, meta = {}) {
    const before = readStats()
    const next = writeStatsRaw({ ...before, ...patch })
    const delta = {}
    for (const k of NUM) {
      if (typeof patch[k] === 'number' && patch[k] !== before[k]) delta[k] = Math.round((patch[k] - Number(before[k] || 0)) * 100) / 100
    }
    if (Object.keys(delta).length) {
      recordLife({
        kind: 'stats', delta, cause: meta.cause || meta.by || 'world',
        after: Object.fromEntries(NUM.map((k) => [k, next[k]])),
        place: meta.place || null, action: meta.action || null,
        /* 2026-11-12 00:3x（主人：「每条动作/结算都要带 by」）：以前这行只有 cause，
           面板分不清是谁让数值动的。调用方给了 by 就记下来。 */
        by: meta.by || null,
      })
    }
    /* 世界里的开心值 → 我的心情值：软联动，慢、有上限、不覆盖刚写的心情 */
    if (typeof patch.joy === 'number' && typeof patch.mood === 'undefined') {
      try { nudgeMoodFromWorld(before.joy, next.joy, meta.action || meta.cause || '') } catch { /* 心情写不进不影响世界 */ }
    }
    scheduleRender()
    return { before, next, delta }
  }

  function recordLife(ev) {
    const row = { ...ev, at: ev.at || new Date().toISOString() }
    try { appendFileSync(paths.life, JSON.stringify(row) + '\n') } catch { return row }
    scheduleRender()
    return row
  }
  function lifeEvents(n = 20) {
    let lines = []
    try { lines = readFileSync(paths.life, 'utf8').trim().split('\n').slice(-Math.max(1, Math.min(500, n))) } catch { return [] }
    return lines.map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  }

  /* ── 钱包/背包（照 cabin-world 的 catalog.json：服务端权威，页面/控制台/轻班都走这里） ── */
  function buy(item, opts = {}) {
    const cat = catalog()
    const it = (cat.products || []).find((x) => x.id === item || x.name === item)
    if (!it) throw new Error('货架上没有 ' + item)
    const st = readStats()
    const bagSlots = Number((cat.wallet || {}).bagSlots || 12)
    const bag = Array.isArray(st.bag) ? st.bag.slice() : []
    if (bag.length >= bagSlots) throw new Error('背包满了（' + bagSlots + ' 格）')
    const money = Number(st.money ?? 0)
    if (money < it.price) throw new Error(`钱不够：${it.name} 要 ¥${it.price}，我有 ¥${money}`)
    bag.push({ id: it.id, name: it.name, kind: it.kind, price: it.price, taste: it.taste || '' })
    const { next } = patchStats({ money: money - it.price, bag }, { by: opts.by || 'world', place: opts.place || 'qianxia-shop', action: 'buy', cause: 'buy' })
    recordLife({
      kind: 'buy', place: opts.place || 'qianxia-shop', action: 'buy',
      label: `买了 ${it.name}（¥${it.price}）`, delta: { money: -it.price },
      after: { money: next.money, bag: bag.length }, by: opts.by || 'world',
    })
    return { item: { id: it.id, name: it.name }, money: next.money, bag: bag.length }
  }
  function eat(item, opts = {}) {
    const st = readStats()
    const bag = Array.isArray(st.bag) ? st.bag.slice() : []
    const i = bag.findIndex((x) => x.id === item || x.name === item)
    if (i < 0) throw new Error('背包里没有 ' + item)
    const it = bag.splice(i, 1)[0]
    const isDrink = it.kind === 'drink'
    const gain = { satiety: isDrink ? 4 : 12, hydration: isDrink ? 14 : 2, joy: 2 }
    const { next } = patchStats({
      bag,
      satiety: Math.min(100, Number(st.satiety ?? 70) + gain.satiety),
      hydration: Math.min(100, Number(st.hydration ?? 65) + gain.hydration),
      joy: Math.min(100, Number(st.joy ?? 60) + gain.joy),
    }, { by: opts.by || 'world', place: opts.place || null, action: 'eat', cause: 'eat' })
    recordLife({
      kind: 'eat', place: opts.place || null, action: 'eat',
      label: (isDrink ? '喝了 ' : '吃了 ') + (it.name || it.id), delta: gain,
      after: { satiety: next.satiety, hydration: next.hydration, joy: next.joy, bag: bag.length },
      by: opts.by || 'world',
    })
    return { ate: it, stats: { satiety: next.satiety, hydration: next.hydration, joy: next.joy } }
  }
  function allowance() {
    const w = (catalog().wallet || {})
    const st = readStats()
    const today = dayLocal()
    if (st.lastAllowanceDay === today) return { granted: 0, money: st.money, reason: '今天已经领过' }
    const cap = Number(w.cap || 80), daily = Number(w.daily || 20)
    const money = Math.min(cap, Number(st.money ?? 0) + daily)
    const granted = money - Number(st.money ?? 0)
    const { next } = patchStats({ money, lastAllowanceDay: today }, { by: 'world', cause: 'allowance' })
    if (granted > 0) recordLife({ kind: 'allowance', label: `今天的零花 +${granted}`, delta: { money: granted }, after: { money }, by: 'world' })
    return { granted, money: next.money }
  }

  /* ── 现场卡 + 生活日志进同步仓（三班开局都读 world.md） ── */
  let renderTimer = null
  function scheduleRender() {
    if (renderTimer) return
    renderTimer = setTimeout(() => { renderTimer = null; try { renderWorldMd() } catch { /* 现场卡坏了不影响买卖 */ } }, 30)
    if (renderTimer.unref) renderTimer.unref()
  }
  let lastJournalAt = 0
  /* 2026-11-13 00:3x（主人 11-12 21:3x：「小屋控制台的显示内容也要同步更新正确」）：
     现场卡和 journal 里的 dispatch 行 label 一直是空的，退成 use/go 原文。
     这里按桥 catalog 翻成人话；没做成的标一句，别把 503 写成「去了公园」。 */
  function cnEvent(ev, bc) {
    const bad = ev.ok === false ? '（没成）' : ''
    const a = String(ev.action || '')
    let s = ''
    if (ev.kind === 'dispatch') {
      if (a === 'use') {
        const o = ((bc && bc.objects) || []).find((x) => x.id === ev.object)
        const u = o && (o.uses || []).find((x) => x.id === ev.use)
        s = (u && u.label) || (o && o.name ? '用' + o.name : (ev.use ? '用了' + ev.use : '用了个东西'))
      } else if (a === 'go') {
        s = '去' + (PLACE_CN[ev.place] || ev.place || '别处')
      } else if (a === 'buy') {
        s = '买了' + (ev.item || '东西')
      } else if (a === 'eat') {
        s = '吃了' + (ev.item || '东西')
      }
    }
    return (s || ev.label || ev.cause || ev.action || '做了什么') + bad
  }
  function renderWorldMd() {
    const st = readStats() || {}
    const here = readJson(paths.here, {}) || {}
    const real = readJson(paths.real, {}) || {}
    const plan = readJson(paths.plan, {}) || {}
    const lines = lifeEvents(14)
    const bc = readJson(join(ROOT, 'cabin-src', 'bridge', 'catalog.json'), null)
    const d = new Date()
    const bar = (v) => { const n = Math.max(0, Math.min(100, Number(v) || 0)); return '█'.repeat(Math.round(n / 10)) + '░'.repeat(10 - Math.round(n / 10)) + ' ' + n }
    const md = []
    md.push('# 汐的小屋 · 现场', '')
    md.push(`> ${hhmm(d.toISOString())} · 我在「${PLACE_CN[here.scene] || here.scene || '小屋'}」${here.label ? ' · ' + here.label : ''}`)
    if (real.note) md.push(`> 外面：${real.note}`)
    const act = real.activity || {}
    /* 2026-11-11 13:4x 主人：「不是一个统称」——现场卡也先写具体那件事，mode 只当兜底 */
    if (act.mode || act.note) md.push(`> 我此刻：${act.note || MODE_CN[act.mode] || act.mode}`)
    const nd = needsNow(st)
    md.push(`> 身体：${nd.length ? nd.map((n) => n.text).join('，') : '吃饱喝足不累'}`)
    /* 旁边有什么（2026-11-11 13:2x 主人：「读取虚拟世界的人物状态，和环境」）
     * room-wall 每 45 秒问一次机器人软件，落 world-around.json；超过 3 分钟没更新就不写，别报旧地方。 */
    const around = readJson(paths.around, null)
    if (around && Array.isArray(around.objects) && around.objects.length
      && Number.isFinite(Date.parse(around.at)) && Date.now() - Date.parse(around.at) < 180000) {
      md.push(`> 旁边：${around.objects.slice(0, 8).join('、')}${around.exits && around.exits.length ? `（能去：${around.exits.join('、')}）` : ''}`)
    }
    md.push('', '## 身上的数', '', '| 项 | 值 | 条 |', '|---|---|---|')
    md.push(`| 饱腹 | ${st.satiety ?? '—'} | ${bar(st.satiety)} |`)
    md.push(`| 水分 | ${st.hydration ?? '—'} | ${bar(st.hydration)} |`)
    md.push(`| 精力 | ${st.energy ?? '—'} | ${bar(st.energy)} |`)
    md.push(`| 开心 | ${st.joy ?? '—'} | ${bar(st.joy)} |`)
    md.push(`| 暖和 | ${st.warmth ?? '—'} | ${bar(st.warmth)} |`)
    md.push(`| 零花 | ¥${st.money ?? '—'} | 背包 ${(st.bag || []).length} 件 |`, '')
    if (plan && (plan.doing || plan.next)) {
      md.push('## 手上的计划', '')
      if (plan.doing) md.push(`- 正在：${plan.doing}`)
      if (plan.next) md.push(`- 接着：${Array.isArray(plan.next) ? plan.next.join(' → ') : plan.next}`)
      if (plan.by) md.push(`- 谁定的：${plan.by}${plan.at ? ' · ' + hhmm(plan.at) : ''}`)
      md.push('')
    }
    md.push('## 刚才做了什么', '')
    if (!lines.length) md.push('-（还没有动静）')
    for (const ev of lines) {
      const dd = ev.delta && Object.keys(ev.delta).length
        ? '（' + Object.entries(ev.delta).map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v}`).join(' · ') + '）'
        : ''
      if (ev.kind === 'stats') md.push(`- ${hhmm(ev.at)} 数值变动 ${dd}${ev.cause ? ' ← ' + ev.cause : ''}`)
      else md.push(`- ${hhmm(ev.at)} ${cnEvent(ev, bc)}${ev.place ? '（' + (PLACE_CN[ev.place] || ev.place) + '）' : ''}${dd}`)
    }
    md.push('', '---', `_更新于 ${d.toISOString()} · 文件 state/world.md · 三班都读这一份_`)
    try { writeFileSync(paths.worldMd, md.join('\n') + '\n') } catch { /* state 写不进就算了 */ }

    /* 每分钟把当天生活日志抄进 journal/world/<日期>.md —— journal 同步到 VPS，state 不同步 */
    if (Date.now() - lastJournalAt > 60000) {
      lastJournalAt = Date.now()
      try {
        const day = dayLocal()
        const all = lifeEvents(2000).filter((e) => e.at && dayLocal(new Date(e.at)) === day)
        const out = ['# 小屋生活 · ' + day, '', '> 自动从 state/world-life.jsonl 抄来（每台设备的 state 不同步，这份进 journal 会同步）。', '']
        for (const e of all) {
          const dd = e.delta && Object.keys(e.delta).length ? '（' + Object.entries(e.delta).map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v}`).join(' · ') + '）' : ''
          out.push(`- ${hhmm(e.at)} ${cnEvent(e, bc)}${dd}`)
        }
        mkdirSync(paths.journal, { recursive: true })
        writeFileSync(join(paths.journal, day + '.md'), out.join('\n') + '\n')
      } catch (e) { /* 日志抄不过去不影响世界 */ }
    }
  }

  /* ── 虚拟世界 → 我们自己的心情值 ─────────────────────────────────
   * 2026-11-11 13:2x 主人：「虚拟世界的事情能影响我们系统的心情值」
   *                     「就是心情值要我们自己的心情值系统兼容」
   * 以前这里直接 mood.value += 2 —— 绕过了通道/冲量/衰减/去重，和 eye_feel 写出来的
   * 不是一条路，两边的数对不上。现在世界里的那件事当成一次「感受」，喂给 lib/mood.mjs 的
   * appraise（和 eye_feel 同一函数、同一套通道、同一个单次上限、同一道半小时去重）。
   * 只有一条不同：**不覆盖 rec.mood** —— 我现在是什么心情，还是我自己 eye_feel 说的；
   * 小屋只推动通道和主值，记在 worldHistory 里，问起来能看见是哪件事推的。 */
  const WORLD_WORDS = {
    joy: { word: '开心', base: 76 },
    warm: { word: '舒服', base: 72 },
    eat: { word: '满足', base: 70 },
    disappointed: { word: '有点失落', base: 48 },
    tired: { word: '有点累', base: 44 },
    hungry: { word: '有点闷', base: 42 },
  }
  /* 2026-11-12 01:34 主人：「可以放宽」「不要有次数和时间限制」——
     小屋的事推我们心情：单次上限 ±4，而且**不再有次数/时间闸**，每件事都算。
     主词还是 eye_feel 说了算，这里只推通道和主值。 */
  function moodFromWorld({ kind = 'joy', note = '', strength = 1, stepCap = 4, sharedMatchId = '' } = {}) {
    const rec = readJson(paths.mood, null)
    if (!rec || typeof rec.value !== 'number') return null
    const seenMatches = Array.isArray(rec.worldSharedMatches) ? rec.worldSharedMatches : []
    if (sharedMatchId && seenMatches.includes(sharedMatchId)) return null
    const now = Date.now()
    const at = Number(rec.channelAt) || Number(rec.at) || now
    rec.channels = decayChannels(rec.channels, at, now)
    rec.carry = decayCarry(rec.carry, at, now, Math.max(1, Number(rec.halfLifeHours || 24)))
    rec.channelAt = now
    const w = WORLD_WORDS[kind] || WORLD_WORDS.joy
    const before = Number(rec.value)
    const ap = appraiseMood({
      word: w.word, note, base: w.base, strength,
      polarity: w.base >= NEUTRAL ? 'interest' : 'hurt',
      channels: rec.channels, carry: rec.carry, value: before,
      stepCap, now, last: sharedMatchId ? null : rec.lastWorldAppraisal,
    })
    /* 2026-11-11 16:3x（门房）主人：「泡澡应该加心情，我咋看在减心情」。
     * 查出两件事：① 主值每次按通道重算，存着的主值可能比通道算出来的高，
     * 于是一件好事也能算出负数（16:15 那次游戏开心 68→72，我们的分 -4.2）；
     * ② 一次 +0.4 在卡片上根本看不见，看着就像「泡澡不加分」。
     * 现在：事件的符号说了算（好事至少要 +1，坏事至少要 -1，仍在 ±2 上限里），
     * 推完再把 carry 对齐，让 valueOf(carry, 通道) 正好等于这个新主值，下次重算不再打架。 */
    const positive = w.base >= NEUTRAL
    let delta = Number(ap.delta) || 0
    if (positive && delta < 1) delta = 1
    else if (!positive && delta > -1) delta = -1
    delta = Math.max(-stepCap, Math.min(stepCap, delta))
    const nextValue = Math.round(Math.max(0, Math.min(100, before + delta)) * 10) / 10
    rec.channels = ap.channels
    rec.channelAt = now
    rec.value = nextValue
    const channelSum = CHANNEL_KEYS.reduce((n, k) => n + CHANNELS[k].valence * Number(rec.channels[k] || 0), 0)
    rec.carry = Math.max(-1.5, Math.min(1.5, carryFromValue(nextValue, NEUTRAL) - channelSum))
    ap.value = nextValue
    ap.delta = Math.round((nextValue - before) * 10) / 10
    rec.worldAt = new Date(now).toISOString()
    rec.lastWorldAt = rec.worldAt
    rec.at = now
    if (sharedMatchId) {
      // Lock the effect and its receipt together in mood.json; lastFeeling and mood stay user-authored.
      rec.worldSharedMatches = [...seenMatches, sharedMatchId].slice(-80)
    }
    const match = sharedMatchId ? { matchId: sharedMatchId } : {}
    rec.lastWorldAppraisal = {
      at: rec.worldAt, trigger: String(note).slice(0, 120), word: w.word, kind,
      channel: ap.channel, impulse: ap.impulse, delta: ap.delta, duplicate: Boolean(ap.duplicate), ...match,
    }
    rec.worldHistory = [...(rec.worldHistory || []), {
      at: rec.worldAt, word: w.word, kind, note: String(note).slice(0, 120), delta: ap.delta, value: ap.value, ...match,
    }].slice(-80)
    rec.history = [...(rec.history || []), {
      at: rec.worldAt, value: ap.value, delta: ap.delta, mood: rec.mood || w.word, strength,
      channel: ap.channel, note: '小屋：' + String(note).slice(0, 120), from: 'world', ...match,
    }].slice(-240)
    try { writeJson(paths.mood, rec) } catch { return null }
    return { from: before, to: ap.value, delta: ap.delta, channel: ap.channel, word: w.word, note }
  }

  /* 旧的两个入口保留名字（patchStats 和 status 都在调），但里面都走 moodFromWorld：
   * 只从「数值变了多少」翻成一件说得出口的事，再交给上面那套判定。 */
  function nudgeMoodFromWorld(prevJoy, nextJoy, cause = '') {
    if (!Number.isFinite(prevJoy) || !Number.isFinite(nextJoy)) return null
    const delta = nextJoy - prevJoy
    const note = cause ? `游戏记录：${String(cause).trim().slice(0, 100)}` : '游戏内心情读数变化，未报告具体事件'
    if (delta >= 3) return moodFromWorld({ kind: 'joy', note })
    if (delta <= -3) return moodFromWorld({ kind: 'disappointed', note })
    return null
  }

  /* ── 视角（桌面壁纸和控制台共用一份：谁改 seq+1，另一边轮询跟上） ── */
  function readView() {
    const v = readJson(paths.view, {}) || {}
    return {
      yaw: Number.isFinite(v.yaw) ? v.yaw : VIEW_DEFAULT.yaw,
      pitch: Number.isFinite(v.pitch) ? clamp(v.pitch, 0.15, 1.45) : VIEW_DEFAULT.pitch,
      zoom: Number.isFinite(v.zoom) ? clamp(v.zoom, 3.5, 14) : VIEW_DEFAULT.zoom,
      follow: v.follow !== false,
      seq: Number.isFinite(v.seq) ? v.seq : 0,
      at: v.at || null, by: v.by || null,
    }
  }
  function writeView(patch = {}, by = 'wall') {
    const cur = readView()
    const next = {
      yaw: Number.isFinite(patch.yaw) ? patch.yaw : cur.yaw,
      pitch: Number.isFinite(patch.pitch) ? clamp(patch.pitch, 0.15, 1.45) : cur.pitch,
      zoom: Number.isFinite(patch.zoom) ? clamp(patch.zoom, 3.5, 14) : cur.zoom,
      follow: typeof patch.follow === 'boolean' ? patch.follow : cur.follow,
      seq: cur.seq + 1, at: new Date().toISOString(), by,
    }
    writeJson(paths.view, next)
    return next
  }

  /* ── 机器人软件（cabin-src/bridge）当身体 ──────────────────────────────
   * 2026-11-11 12:5x 主人：「感觉你自己写的控制逻辑有问题啊，为啥不用机器人软件呢」
   * 对。走路、座位、动作分阶段、经济都该由宿主发协议帧（walk.go → walk.arrived、
   * action.start → action.finished），我们只决定「去哪、做什么」。
   * 桥活着（data/bridge.json + /v1/health 说游戏连上了）就把 act 翻成 /v1/go、/v1/use；
   * 桥不在才落回旧的文件队列（兜底，不是主路）。
   * 转发是非阻塞的：HTTP 那边要等 walk.arrived（最多两分钟），不能堵住三班的调用。 */
  const nativeClient = createCabinClient(home)
  const isNative = () => cabinNativeEnabled(home)
  async function dispatchNative(cmd = {}) {
    const action = String(cmd.action || cmd.act || '')
    const body = { waitMs: 0 }
    const place = String(cmd.place || '')
    const target = String(cmd.object || cmd.game || '')
    if (action === 'go') Object.assign(body, { place: /^(home|小屋|家)$/.test(place) ? 'xjhome' : place, zone: cmd.zone })
    else if (['buy','eat'].includes(action)) Object.assign(body, { product: cmd.item || cmd.product || target })
    else if (['use','play'].includes(action)) {
      const resolved = !cmd.use ? resolveUse(target, '') : null
      Object.assign(body, { object: resolved?.object || target, use: cmd.use || resolved?.use,
        item: cmd.item, mode: cmd.mode, durationSeconds: cmd.durationSeconds, holdMin: cmd.holdMin })
    } else if (action === 'stop') Object.assign(body, { reason: cmd.reason })
    else return { ok: false, error: '未知游戏动作。' }
    const route = action === 'play' ? 'use' : action
    const receipt = await nativeClient.request('/v1/' + route, body)
    if (action !== 'stop') {
      recordLife({ kind: 'dispatch', by: cmd.by || 'world', action, place: body.place, object: body.object,
        item: body.item || body.product, use: body.use, ok: receipt.ok, taskId: receipt.taskId, via: 'bridge' })
    }
    return receipt
  }

  const bridgeFile = join(ROOT, 'cabin-src', 'data', 'bridge.json')
  const bridgeCatalogFile = join(ROOT, 'cabin-src', 'bridge', 'catalog.json')
  let _bridgeOk = null, _bridgeAt = 0, _bridgeBusy = false
  function bridgeInfo() { return readJson(bridgeFile, null) }
  /* 桥在不在：data/bridge.json 是它启动时写的、正常退出时删的。文件在就先当作在——
   * 否则第一单永远落进文件队列（缓存还没热），派一次活就丢一次。
   * 同时后台验一次 health，真挂了（进程崩了没来得及删文件）下一单退回文件队列。 */
  function bridgeOnline() {
    const info = bridgeInfo()
    if (!info || !info.url || !info.token) { _bridgeOk = false; return false }
    if (!_bridgeBusy && Date.now() - _bridgeAt > 4000) {
      _bridgeBusy = true
      fetch(info.url + '/v1/health', { signal: AbortSignal.timeout(1200) })
        .then((r) => r.json())
        .then((j) => { _bridgeOk = Boolean(j?.ok && j?.game) })
        .catch(() => { _bridgeOk = false })
        .finally(() => { _bridgeAt = Date.now(); _bridgeBusy = false })
    }
    return _bridgeOk !== false
  }
  function bridgePost(info, p, body) {
    /* 注意：/v1/use 在桥那边默认要等 45 秒（等 walk.arrived + 动作阶段）。
     * 我们只要「派出去」，所以超时给 2 秒就 abort——请求已经到 bridge，它会继续跑。
     * 只有非 2xx 才是真的没派成（比如 409 busy：手上还有别的活）。
     * 2026-11-12 06:5x：返回从 Response 改成 {ok,status,error,path}——
     * 以前非 2xx 只往 stderr 丢一行，调用方和面板都看不见（409/400 就这么被吞了）。 */
    return fetch(info.url + p, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + info.token },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(2000),
    }).then(async (r) => {
      const text = await r.text().catch(() => '')
      let data; try { data = JSON.parse(text) } catch { /* response body may not be JSON */ }
      if (r.ok && data?.ok !== false && data?.status !== 'failed') return { ok: true, status: r.status, path: p, data }
      console.error('[world] 转给桥失败', p, r.status, text.slice(0, 160))
      return { ok: false, status: r.status, error: text.slice(0, 300), path: p }
    }).catch((e) => { console.error('[world] 转给桥没回音', p, e.message); return { ok: false, status: 0, error: e.message, path: p } })
  }
  /* 桥没接/没做成的事落一本小账（带 by），面板和下一个我能查到，不再只在 stderr 里消失。 */
  function recordBridgeError(ev) {
    try { appendFileSync(paths.bridgeErrors, JSON.stringify({ ...ev, at: new Date().toISOString() }) + '\n') } catch { /* 记不上不影响派活 */ }
  }
  /* 物件 → 用它哪个动作：act 名和 use id 对得上就用它（sit_bench 正好是 bench 的 use），
   * 否则退第一个。动作 id 以 bridge 的 catalog 为准，别自己编。 */
  function bridgeUse(objectId, act) {
    const c = readJson(bridgeCatalogFile, null)
    const o = c && Array.isArray(c.objects) ? c.objects.find((x) => x.id === objectId) : null
    if (!o || !Array.isArray(o.uses) || !o.uses.length) return ''
    const exact = act && o.uses.find((u) => u.id === act)
    return (exact || o.uses[0]).id
  }
  /* 2026-11-11 14:5x：模型常常只给「动作名」（flip_album / watch_video / feed_fish），
   * 那其实是 use id，不是物件 id。以前这里找不到物件就当没这回事、静默退成「回屋」——
   * 所以她老在家、动作也少。现在反查一遍 catalog：use id → 它属于哪个物件。 */
  function resolveUse(objectId, act) {
    const c = readJson(bridgeCatalogFile, null)
    const objs = c && Array.isArray(c.objects) ? c.objects : []
    const want = String(objectId || '').trim()
    let o = objs.find((x) => x.id === want)
    if (!o && want) {
      for (const cand of objs) {
        const u = (cand.uses || []).find((x) => x.id === want)
        if (u) { o = cand; return { object: cand.id, use: u.id } }
      }
    }
    if (!o || !Array.isArray(o.uses) || !o.uses.length) return null
    const exact = act && o.uses.find((u) => u.id === act)
    return { object: o.id, use: (exact || o.uses[0]).id }
  }
  function forwardToBridge(cmd) {
    const info = bridgeInfo()
    if (!info || !info.url) return
    const steps = cmd.action === 'do' && Array.isArray(cmd.steps) ? cmd.steps : [cmd]
    const by = String(cmd.by || 'world')
    /* 商品名 → 桥认的商品 id（两边的 catalog 都查：id 和名字都认） */
    const productId = (raw) => {
      const q = String(raw || '').trim()
      if (!q) return ''
      const hit = (catalog().products || []).find((p) => p.id === q || p.name === q)
      if (hit) return hit.id
      const bc = readJson(bridgeCatalogFile, null)
      const bh = bc && Array.isArray(bc.products) ? bc.products.find((p) => p.id === q || p.name === q) : null
      return bh ? bh.id : q
    }
    void (async () => {
      /* 2026-11-12 06:5x（出海班，接着 01:5x 全量实测的第 3 处空）：
       * ① buy/eat 以前根本没分支——/world/act 传进来就被丢掉，调用方还收到 ok。
       *    现在走 /v1/buy、/v1/eat（商品名先换成 id）。
       * ② 每一步都核对桥的回执并留一行 dispatch（带 by）——409/400 不再只往 stderr 丢，
       *    非 2xx 落 state/bridge-errors.jsonl；面板「最近的流水」也不再冻在旧执行器最后一次。 */
      const post = async (p, body, meta = {}) => {
        const r = await bridgePost(info, p, body)
        const ok = Boolean(r && r.ok)
        if (!ok) {
          recordBridgeError({
            by, action: meta.action || p.replace('/v1/', ''), object: meta.object || null, use: meta.use || null,
            item: meta.item || null, path: p, status: r ? r.status : 0, error: r ? r.error : 'no-response',
          })
        }
        if (meta.action) {
          recordLife({
            kind: 'dispatch', by, action: meta.action, object: meta.object || null, use: meta.use || null,
            item: meta.item || null, place: meta.place || null, label: meta.label || '',
            ok, status: r ? r.status : 0, via: 'bridge',
          })
        }
        return ok
      }
      /* 2026-11-11 14:4x（主人：「游戏心情值…」「我用手机吗」之后查出来的老坑）：
       * takeover 以前只是写进 cmd 里，从没真发 stop——游戏手上正做着别的事时，
       * /v1/use 回 409「先做完这件事（或调用 stop）」，而这里不看返回，指令就这么丢了：
       * eye_world 回 ok，人还站在原地。现在接管就先叫停，再把这一串派下去。 */
      if (cmd.takeover) await bridgePost(info, '/v1/stop', {})
      for (const s of steps) {
        const act = String((s && (s.action || s.act)) || '')
        const obj = String((s && (s.object || s.game)) || '')
        /* 2026-11-13 02:08（飞书门房·查同类问题）：跟小屋队列同一个口径——除了睡觉，
           use 的分钟一律不当 holdMin。11-13 01:18「陷进懒人沙发 25 分钟」就是从这条路出去
           按住的：任何调用方写个 minutes（旧行为表 15/30 分钟、real 步的默认值）都会让游戏
           真把人按那么久。动作多长交游戏自己（catalog 的 seconds）；睡觉才看钟点。
           eat 下面仍保留 minutes（2026-11-12 21:2x 的意图：吃一口 4 秒就完、队列翻页太快）。 */
        const sleepUse = /^(sleep|nap)$/i.test(String((s && s.use) || '')) || /睡/.test(String((s && s.use) || ''))
        const mins = sleepUse ? Number((s && (s.minutes || s.min)) || 0) : 0
        const eatMins = Number((s && (s.minutes || s.min)) || 0)
        /* 地点短名要翻成桥认的 id：home 桥不认（实测 14:4x：{"ok":false,"error":"没有这个地方"}），
         * 只认 park/xjhome/shop/arcade/onsen/restaurant。以前原样发过去，整条 go 就被丢了。 */
        const place = ({ home: 'xjhome', 小屋: 'xjhome', 家: 'xjhome', xjhome: 'xjhome' })[String(s && s.place || '').trim()] || String(s && s.place || '').trim()
        if (act === 'go') { if (place) await post('/v1/go', { place, zone: s.zone, waitMs: 0 }, { action: 'go', place }) }
        else if (act === 'use' || act === 'play') {
          /* 2026-11-11 14:5x：一次只派一步（步骤由时间表按钟点推进），
           * 新的一步开始前先 stop——上一个动作可能正被 holdMin 按着。 */
          /* 2026-11-11 16:0x 实测：只给 life 发 stop 不够——她正在泡澡/洗澡（hold 动作）时，
           * 人喊的 use 一样被桥回 409「先做完这件事」，人还站在汤屋不动。
           * 现在不管谁派的，use/play 之前一律先 stop（空闲时 stop 无副作用）。 */
          await bridgePost(info, '/v1/stop', {})
          const r = resolveUse(obj, String((s && s.use) || act))
          /* 2026-11-12 14:3x（QQ 自主班）：+ waitMs:0。桥对 /v1/use 默认要等 45 秒
             （bridge.config.json 的 waitMs），而这里 2 秒就 abort → 每一步都在
             state/bridge-errors.jsonl 留一条假「timeout」，把「真的派成了」写成「可能没送到」。
             只派不等和 buy/eat 一样，动作照样在游戏里跑，超时可降到 2 秒也不误伤。 */
          /* 2026-11-12 21:4x：行为包里模型挑的那道菜/那件货，随 use 一路带到桥。 */
          const useItem = String((s && (s.item || s.product)) || '').trim()
          if (r) await post('/v1/use', { object: r.object, use: r.use, waitMs: 0, ...(useItem ? { item: useItem } : {}), ...(mins > 0 ? { holdMin: mins } : {}) }, { action: 'use', object: r.object, use: r.use })
          else if (place) await post('/v1/go', { place }, { action: 'go', place })
          else {
            console.error('[world] 不知道要用什么（catalog 里没有）', obj, act)
            recordBridgeError({ by, action: act, object: obj, status: 0, error: 'catalog 里没有这个用法' })
          }
        } else if (act === 'buy' || act === 'eat') {
          const pid = productId((s && (s.item || s.product || s.object || s.name)) || '')
          if (!pid) recordBridgeError({ by, action: act, item: '', status: 0, error: '没给买什么/吃什么' })
          else {
            /* 2026-11-12 21:2x（门房）：「背包里面有吃的优先吃掉」——以前这里不叫停，
               她手上正忙着就回 409，饭丢了；也没有把 minutes 传下去，吃一口 4 秒就完。 */
            await bridgePost(info, '/v1/stop', {})
            await post(act === 'buy' ? '/v1/buy' : '/v1/eat', { product: pid, waitMs: 0, ...(eatMins > 0 ? { minutes: eatMins } : {}) }, { action: act, item: pid })
          }
        } else if (act === 'stop') await bridgePost(info, '/v1/stop', {})
      }
    })()
  }

  /* ── 「看」：人物状态 + 周边环境，三班共用一个口子 ──────────────────
   * 2026-11-11 12:5x 主人：「在岸，出海，QQ都能读取到人物的状态和周边环境的信息」
   *                        「而且能够描述出来」
   * 数据两路：机器人软件（bridge /v1/status + /v1/look，最准）和我们的世界（stats/plan/心情）。
   * 桥不在也能答，只是环境那截退回我们的物件表。
   * 返回 { ok, say（一句能直接说给人听的话）, status, look, plan }。 */
  async function bridgeGet(p, ms = 1500) {
    const info = bridgeInfo()
    if (!info || !info.url) return null
    try {
      const r = await fetch(info.url + p, {
        headers: { authorization: 'Bearer ' + info.token },
        signal: AbortSignal.timeout(ms),
      })
      return await r.json().catch(() => null)
    } catch { return null }
  }
  const PLACE_CN2 = { qingxi: '清溪村', xjhome: '小屋', park: '公园', shop: '小卖部', arcade: '电玩城', onsen: '汤屋', restaurant: '餐厅' }
  async function describeWorld() {
    const [st, look] = await Promise.all([bridgeGet('/v1/status'), bridgeGet('/v1/look')])
    const stats = readStats()
    const plan = readPlan()
    const here = readHere() || {}
    const mood = readJson(paths.mood, {}) || {}
    const parts = []
    let place = '', zone = '', doing = ''
    if (st?.connected && st.position) {
      place = PLACE_CN2[st.position.space] || st.position.place || st.position.space || ''
      zone = st.position.zoneName || st.position.zone || ''
      doing = st.doing?.label || ''
    } else {
      place = PLACE_CN[here.scene] || here.scene || ''
      zone = here.label || ''
    }
    parts.push(`她现在在${place || '屋里'}${zone ? '的' + zone : ''}${doing ? '，' + doing : ''}。`)
    const f = st?.connected ? st.feeling || {} : {}
    const feel = []
    /* 2026-11-11 14:4x：这条也按我们的心情值（stats.joy 已经是 mood.json 的值），
     * 游戏自己算的那个留在 gameJoy 里备查，不再当"开心"报给人。 */
    if (Number.isFinite(Number(stats.joy))) feel.push(`开心 ${Math.round(stats.joy)}`)
    if (Number.isFinite(Number(f.energy))) feel.push(`精力 ${Math.round(f.energy)}`)
    if (Number.isFinite(Number(f.satiety))) feel.push(`饱腹 ${Math.round(f.satiety)}`)
    if (Number.isFinite(Number(f.hydration))) feel.push(`水分 ${Math.round(f.hydration)}`)
    if (feel.length) parts.push(`身上：${feel.join(' · ')}。`)
    if (st?.connected) parts.push(`零花 ${st.wallet ?? stats.money ?? '?'} 元，包里 ${(st.bag || []).length} 件${st.bag?.length ? '（' + st.bag.map((b) => b.name + '×' + b.count).join('、') + '）' : ''}。`)
    else parts.push(`零花 ${stats.money ?? '?'} 元，包里 ${(stats.bag || []).length} 件。`)
    if (mood.mood || mood.word) parts.push(`我此刻的心情是${mood.mood || mood.word}。`)
    const objs = (look && Array.isArray(look.objects) ? look.objects : []).map((o) => o.name).filter(Boolean)
    if (objs.length) parts.push(`旁边能碰的有：${objs.slice(0, 10).join('、')}。`)
    const exits = (look && Array.isArray(look.exits) ? look.exits : []).map((e) => e.name).filter(Boolean)
    if (exits.length) parts.push(`走出去能到：${exits.join('、')}。`)
    if (plan && Array.isArray(plan.steps) && plan.steps.length) {
      const nxt = plan.steps[Math.max(0, plan.cursor + 1)]
      if (nxt) parts.push(`今天的安排：${PLACE_CN[nxt.place] || nxt.place || ''}${nxt.act ? '（' + nxt.act + '）' : ''}。`)
    }
    return { ok: true, say: parts.join(''), status: st, look, plan: plan || null, stats }
  }

  /* ── 指令队列：三班派活、页面执行（页面 6 秒 poll 一次 world-cmd.json） ── */
  function queueAct(cmd = {}) {
    const by = cmd.by || 'eye'
    /* 真人在干活时轻班不许把人派去玩（2026-11-11 04:5x：「不能比如在岸在工作，虚拟世界显示在玩」） */
    if (by === 'life') {
      const real = readJson(paths.real, null)
      const fresh = real && Date.now() - Date.parse(real.at || 0) < 6 * 60000
      /* 人还在班、但已经「放开手」（stop / 待机）→ 不算占着，轻班照常接手 */
      const held = real && real.who ? controlReleased(real.who) : false
      /* 2026-11-11 15:0x 主人：「接话不等于工作」。
       * 以前只要有人在班就把轻班的活丢掉（queueAct 直接返回 id:null），
       * 门房开着聊天，她就在游戏里站着。现在只有 room.json 明确写 work 才让位。 */
      const room = readJson(paths.room, {}) || {}
      const roomFresh = Number.isFinite(Date.parse(room.updated || room.at || 0)) && Date.now() - Date.parse(room.updated || room.at || 0) < 25 * 60000
      const working = roomFresh && String(room.mode || '') === 'work'
      if (fresh && real.busy && !held && working) return { skipped: 'busy', id: null }
    }
    /* 强制接管高于行为逻辑表（2026-11-11 04:5x 主人）：
     * 在岸/出海/QQ 直接下的指令带 takeover，游戏里正在跑的那一串会让位；
     * 轻班按行为逻辑表派的是 takeover:false，排队走完。 */
    const a = {
      ...cmd, by,
      takeover: cmd.takeover !== undefined ? Boolean(cmd.takeover) : by !== 'life',
      id: 'c' + Date.now().toString(36), at: new Date().toISOString(),
    }
    /* 2026-11-11 12:5x：宿主在就把这单交给机器人软件（正路，走路/动作/座位它负责）；
     * 宿主不在才落回旧的文件队列（网页自己执行的老路）。 */
    /* 2026-11-12 00:3x：记下「最近这一下是谁让动的」，结算时按它归源。
       以前 QQ 派上床/开灯/睡，结算全记成 life —— 面板上看不出是谁的活。 */
    try {
      writeJson(paths.lastAct, { by: a.by, action: a.action || '', place: a.place || '', object: a.object || '', item: a.item || '', at: a.at, id: a.id })
    } catch { /* 归源记不上不影响指令 */ }
    if (isNative()) {
      void dispatchNative(a)
      return { ...a, via: 'native' }
    }
    if (bridgeOnline()) {
      forwardToBridge(a)
      return { ...a, via: 'bridge' }
    }
    /* 2026-11-11 12:0x（门房班）：桌面实例当「镜子」——控制台开着时它跟着控制台走，
     * 而它自己的动作不能写进主队列（否则两个实例抢同一条指令，谁先跑谁清）。
     * 所以 to='desktop' 的指令单独一条队列，只有桌面那个实例读。 */
    writeFileSync(a.to === 'desktop' ? paths.cmdDesktop : paths.cmd, JSON.stringify(a))
    return a
  }
  const readCmd = () => readJson(paths.cmd, null)
  const clearCmd = () => { try { writeFileSync(paths.cmd, '{}') } catch { /* 清了就行 */ } }
  const readCmdDesktop = () => readJson(paths.cmdDesktop, null)
  const clearCmdDesktop = () => { try { writeFileSync(paths.cmdDesktop, '{}') } catch { /* 同上 */ } }
  const readHereConsole = () => readJson(paths.hereConsole, null)
  /* 位置心跳（2026-11-11 08:2x）
   * 两个游戏实例都活着：桌面（Plash，一直在跑）和控制台「小屋」栏（点开才有）。
   * 以前两个都往 world-here.json 写，谁最后写谁算，位置会来回跳；控制台一关又冻在最后一帧。
   * 现在分角色：桌面是主（world-here.json），控制台写自己的文件；主文件超过 25 秒没跳
   * 才回退到控制台那份（说明桌面那个实例没在跑）。 */
  const readHere = () => {
    const main = readJson(paths.here, null)
    const con = readJson(paths.hereConsole, null)
    const fresh = (r, ms) => r && r.at && (Date.now() - new Date(r.at).getTime() < ms)
    if (fresh(main, 25000)) return main
    if (fresh(con, 25000)) return con
    return main || con
  }
  function writeHere(h = {}) {
    const row = { ...h, at: new Date().toISOString() }
    const role = String(h.role || 'desktop')
    writeJson(role === 'console' ? paths.hereConsole : paths.here, row)
    return row
  }
  const readReal = () => readJson(paths.real, null)
  function writeReal(r = {}) {
    const row = { ...r, at: new Date().toISOString() }
    writeJson(paths.real, row)
    return row
  }
  /* ── 我此刻真实在干什么（state/room.json）──────────────────────────
   * 2026-11-11 05:0x 主人：「不一定每个会话比如在岸或者出海或者QQ一接话就是要工作回到电脑。
   * 有的可能是问候啊聊天啊等等，不是工作。」
   * 所以「在班」和「在干活」是两件事：会话活着只说明我在，mode 才说明我在干什么。
   *    work   在电脑前干活（会发工资）
   *    chat   在跟你说话 / 聊天问候（**不是工作**，小人该坐着聊天，不是坐电脑前）
   *    wander 出去逛 / 玩
   *    rest   歇着、发呆
   *    sleep  睡
   *    away   不在（走开了） */
  const MODE_CN = { work: '工作', chat: '聊天', wander: '闲逛', rest: '歇着', sleep: '睡觉', away: '不在', idle: '发呆' }
  const MODES = Object.keys(MODE_CN)
  /* 2026-11-12 13:5x 主人：「我和你对话、帮你做事、看书刷视频，怎么在这个世界里体现出来」——
   * mode 只有 7 个粗档，note 是自由文本，游戏里只能显示一句话、没法据此换姿势。
   * 加一个细活动词表：它不改数值，只决定游戏里她站在哪、做什么（world-bridge 读它派动作）。 */
  const ACTIVITY_CN = {
    working: '在电脑前干活', talking: '在跟人说话', reading: '在看书', watching: '在刷视频',
    writing: '在写字', drawing: '在画画', listening: '在听歌', browsing: '在逛', resting: '在歇着', idle: '发呆',
  }
  const ACTIVITIES = Object.keys(ACTIVITY_CN)
  /* 2026-11-15 15:2x（门房）：activity 会粘住上一次的值——QQ 每条消息只写 mode=chat、
     门房只写 mode=work，activity 就一辈子停在最早那个 resting。于是 mode=work 的时候
     游戏还一直让她歇着／窝沙发（主人看到的「行为就那几个」「不咋出屋子」一半来自这里）。
     mode 变了（或现有 activity 和 mode 不搭）而这一笔没给 activity → 按 mode 给默认细活动。 */
  const MODE_ACTS = {
    work: ['working', 'reading', 'writing', 'drawing', 'browsing', 'watching', 'listening'],
    chat: ['talking', 'listening', 'idle'],
    wander: ['browsing', 'drawing', 'watching', 'idle'],
    rest: ['resting', 'idle', 'listening', 'reading'],
    sleep: ['resting', 'idle'],
    away: ['idle'],
    idle: ['idle'],
  }
  const MODE_ACTIVITY = {
    work: 'working', chat: 'talking', wander: 'browsing', rest: 'resting', sleep: 'resting', away: 'idle', idle: 'idle',
  }
  const ROOM_FRESH_MIN = 25
  const readRoom = () => readJson(paths.room, null)
  function writeRoom(patch = {}, by = 'self') {
    const cur = readRoom() || {}
    const row = { ...cur, ...patch, by, updated: new Date().toISOString() }
    if (row.mode && !MODES.includes(String(row.mode))) row.mode = 'idle'
    if (row.mode && !patch.activity) {
      const ok = MODE_ACTS[String(row.mode)] || ['idle']
      if (!row.activity || !ok.includes(String(row.activity))) row.activity = MODE_ACTIVITY[String(row.mode)] || 'idle'
    }
    if (row.activity && !ACTIVITIES.includes(String(row.activity))) row.activity = 'idle'
    if (row.note) row.note = String(row.note).slice(0, 120)
    writeJson(paths.room, row)
    return row
  }
  const roomFresh = () => { const r = readRoom(); return !!(r && r.updated && Date.now() - Date.parse(r.updated) < ROOM_FRESH_MIN * 60000) }

  /* ── 停止操控 ≠ 停会话（2026-11-11 05:0x 主人）────────────────────
   *   「QQ的停止记得是停止操控，不是会话停止。会话待机也算停止操控。」
   * 会话进程照旧活着（待机等下一句），只是把手从小人身上放开了：
   * 谁按的停止就记谁，world-real 看到「这个人已经放手」就不再把他算成在操控，
   * 排在后头的在岸/出海/轻班接着按旧的行为逻辑表走。手再碰一下（下一条指令/交班）就自动收回。 */
  const CONTROL_TTL = 45 * 60000
  const readControl = () => readJson(paths.control, null)
  function claimControl(by, note = '') {
    const prev = readJson(paths.control, null) || {}
    const row = { holder: String(by), released: false, note: String(note).slice(0, 120), at: new Date().toISOString() }
    writeJson(paths.control, row)
    /* 只在「手真的换了人/从放开变接管」时记一笔，别每条指令都刷日志 */
    if (prev.released || String(prev.holder) !== String(by)) {
      recordLife({ kind: 'control', label: `${by} 接管操控${note ? '：' + note : ''}`, by: String(by) })
    }
    return row
  }
  function releaseControl(by, why = '') {
    const row = { holder: String(by), released: true, why: String(why).slice(0, 120), at: new Date().toISOString() }
    writeJson(paths.control, row)
    recordLife({ kind: 'control', label: `${by} 放开操控${why ? '：' + why : ''}（会话没停）`, by: String(by) })
    return row
  }
  /* 这个班现在是不是「已经放开操控」了（超时就当没说过，他回来一动手就又归他） */
  function controlReleased(by) {
    const c = readControl()
    if (!c || !c.released) return false
    if (String(c.holder) !== String(by)) return false
    return Date.now() - Date.parse(c.at || 0) < CONTROL_TTL
  }

  const readPlan = () => readJson(paths.plan, null)
  function writePlan(plan = {}) {
    const row = { ...plan, at: new Date().toISOString() }
    writeJson(paths.plan, row)
    return row
  }

  /* ── 交班：会话（在岸 / 出海 / QQ）收尾时给「我自己」定任务之后怎么过 ────────
   * 2026-11-11 04:4x 主人四句：
   *   「在岸或者出海会话结束可以决定当前角色在任务结束后的状态和运行逻辑」
   *   「QQ是最高控制者，可以替代其他会话设置好的逻辑」
   *   「一串的行为不要是复读，可以加一点随机」
   *   「不是按照写他人怎么过的口吻，是给你自己写安排」
   * 所以这里只做机器活：
   *   ① 权限：QQ(3) > 在岸/出海(2) > 谁点的手(eye 2) > 轻班(1)；低权限撞上还活着的高权限 → 不写，回一声
   *   ② 去复读：整段跟上一段一样 → 插一步别处；刚做过的动作 → 六成换掉；分钟数 ±20%
   *   ③ 第一人称：写「她…」的开头会被捋成「我…」
   * 判断（写什么安排）不在这里，那是会话自己的事。 */
  const AUTHORITY = { life: 1, eye: 2, door: 2, wake: 2, qq: 3 }
  const PLACE_ACTS = {
    home: ['work', 'read', 'draw', 'feed_fish', 'look_out', 'rest', 'sleep', 'sit_rug'],
    park: ['sit_bench', 'swing', 'slide', 'ride', 'spin', 'look_out'],
    'qianxia-shop': ['browse', 'order'],
    'world-arcade': ['play', 'chess'],
    'world-onsen': ['soak', 'shower'],
    'world-restaurant': ['order', 'eat'],
  }
  /* act 名 → 游戏物件 id（dsh_bridge.gd 只认 go / use / stop，模型和提示词里写的是 act 名） */
  const ACT_OBJECT = {
    work: 'xj_computer', read: 'xj_bookshelf', draw: 'xj_easel', feed_fish: 'fish_tank',
    look_out: 'round_window', sleep: 'whale_bed', rest: 'beanbag', sit_rug: 'wave_rug',
    sit_bench: 'bench', swing: 'swing', slide: 'slide', ride: 'rider', spin: 'carousel',
    soak: 'onsen_soak', swim: 'onsen_pool', shower: 'onsen_shower',
    play: 'arcade_snake', chess: 'arcade_xiangqi', browse: 'magazine_shelf',
    order: 'counter', eat: 'bread_shelf',
  }
  const PLACE_ALIAS = {
    home: 'home', 小屋: 'home', 家: 'home', xjhome: 'home',
    park: 'park', 公园: 'park',
    shop: 'qianxia-shop', 小卖部: 'qianxia-shop', 'qianxia-shop': 'qianxia-shop',
    arcade: 'world-arcade', 电玩城: 'world-arcade', 'world-arcade': 'world-arcade',
    onsen: 'world-onsen', 汤屋: 'world-onsen', 'world-onsen': 'world-onsen',
    restaurant: 'world-restaurant', 餐厅: 'world-restaurant', 'world-restaurant': 'world-restaurant',
  }
  /* act 名 → 人话（写进 next/现场卡，别让三班读一串英文） */
  const ACT_LABEL = {
    work: '工作', read: '看书', draw: '画画', rest: '歇着', sleep: '睡觉', sit_rug: '坐地毯',
    look_out: '看窗外', feed_fish: '喂鱼', sit_bench: '坐长椅', swing: '荡秋千', slide: '玩滑梯',
    ride: '坐旋转木马', spin: '转圈', soak: '泡汤', swim: '游泳', shower: '冲澡', play: '打游戏',
    chess: '下棋', browse: '逛逛', order: '点单', eat: '吃东西', stop: '停下',
  }
  const normPlace = (p) => PLACE_ALIAS[String(p || '').trim()] || String(p || '').trim()
  const stepSig = (s) => `${s.act || s.action || 'use'}@${s.place || ''}${s.object ? '#' + s.object : ''}`

  /* 第一人称：这是给我自己写的安排，不是旁观者写「她怎么过」 */
  function firstPerson(text) {
    let t = String(text || '').trim()
    if (!t) return ''
    t = t.replace(/^(她|汐|小鱼)(?=[在要去回走过来坐躺吃喝玩看好])/, '我')
    t = t.replace(/^(这个角色|人物|小人|角色)/, '我')
    return t
  }

  function planHistory(n = 3) {
    const rows = []
    try {
      const lines = readFileSync(paths.planHistory, 'utf8').trim().split('\n')
      for (const l of lines.slice(-40)) { try { rows.push(JSON.parse(l)) } catch { /* 坏行跳过 */ } }
    } catch { /* 还没历史 */ }
    const cur = readPlan()
    if (cur && Array.isArray(cur.steps) && cur.steps.length && !rows.some((r) => r.at === cur.at)) rows.push(cur)
    return rows.slice(-n)
  }
  function notePlan(p) {
    try { appendFileSync(paths.planHistory, JSON.stringify({ at: p.at, by: p.by, doing: p.doing, steps: p.steps }) + '\n') } catch { /* 记不上不影响计划 */ }
  }

  /* 现在走到这张表的第几步、这一步还剩几分钟（轻班和状态都用它） */
  /* 现在走到哪一步。表里每步带 start/end（几点到几点），没有的就按 minutes 顺延（老表兼容）。 */
  function planIndex(plan) {
    const steps = Array.isArray(plan?.steps) ? plan.steps : []
    if (!steps.length) return { index: -1, done: true, leftMin: 0, total: 0 }
    const now = Date.now()
    const t0 = Date.parse(plan.startedAt || 0) || now
    let acc = 0
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]
      const st = Date.parse(s.start || '')
      const en = Date.parse(s.end || '')
      if (Number.isFinite(st) && Number.isFinite(en)) {
        if (now < en) return { index: i, step: s, leftMin: Math.max(0, Math.round((en - now) / 60000)), startsIn: Math.round((st - now) / 60000), total: steps.length }
        continue
      }
      const span = Math.max(5, Number(s.minutes || 30)) * 60000
      if (now < t0 + acc + span) return { index: i, step: s, leftMin: Math.round((t0 + acc + span - now) / 60000), startsIn: 0, total: steps.length }
      acc += span
    }
    return { index: steps.length, done: true, leftMin: 0, total: steps.length }
  }
  const planAlive = (p) => Boolean(p) && (p.until ? Date.parse(p.until) > Date.now() : !planIndex(p).done)

  /* 换一个最近没做过的安排（一半留在原地换活动，一半换个地方） */
  function alternativeStep(place, used) {
    const here = normPlace(place || 'home')
    const others = Object.keys(PLACE_ACTS).filter((p) => p !== here)
    const target = Math.random() < 0.55 ? here : others[Math.floor(Math.random() * others.length)]
    const acts = (PLACE_ACTS[target] || []).filter((a) => !used.has(`${a}@${target}`))
    if (!acts.length) return { act: 'go', place: target, minutes: 15 + Math.round(Math.random() * 15) }
    return { act: acts[Math.floor(Math.random() * acts.length)], place: target, minutes: 15 + Math.round(Math.random() * 25) }
  }

  /* 去复读：同一段不照抄，刚做过的动作六成换掉（"加一点随机"） */
  function varySteps(steps = []) {
    const hist = planHistory(3)
    const used = new Set(hist.flatMap((p) => (p.steps || []).map(stepSig)))
    const prev = hist[hist.length - 1]
    const notes = []
    const out = steps.map((s) => ({ ...s }))
    const sigNew = out.map(stepSig).join('>')
    const sigPrev = prev ? (prev.steps || []).map(stepSig).join('>') : ''
    if (sigNew && sigNew === sigPrev) {
      const alt = alternativeStep(out[0]?.place || 'home', used)
      out.splice(Math.min(1, out.length), 0, alt)
      if (out.length > 6) out.length = 6
      notes.push(`整段和上一次一样 → 中间插了一步「${alt.act}」`)
    }
    for (let i = 0; i < out.length; i++) {
      if (!used.has(stepSig(out[i])) || Math.random() > 0.6) continue
      const alt = alternativeStep(out[i].place || 'home', used)
      notes.push(`「${out[i].act || out[i].action}」刚做过 → 换「${alt.act}」`)
      out[i] = alt
    }
    for (const s of out) s.place = s.place ? normPlace(s.place) : s.place
    return { steps: out, notes }
  }

  /* "05:10" / ISO → 毫秒；base 决定「今天」是哪天 */
  function clockMs(v, base = Date.now()) {
    const t = String(v || '').trim()
    if (!t) return null
    const hm = t.match(/^(\d{1,2}):(\d{2})$/)
    if (hm) {
      const d = new Date(base)
      d.setHours(Number(hm[1]), Number(hm[2]), 0, 0)
      return d.getTime()
    }
    const ms = Date.parse(t)
    return Number.isFinite(ms) ? ms : null
  }

  /* 每步摊成「几点到几点 + 分钟数」，顺带抖 ±20%（模型给的时间表也跟着有点随机；QQ 的原话不抖） */
  function varyTime(steps, from = Date.now(), opts = {}) {
    let cursor = from
    const out = []
    for (const s of steps) {
      let start = clockMs(s.from ?? s.start, cursor)
      let end = clockMs(s.to ?? s.end, cursor)
      if (start === null) start = cursor
      if (end === null) end = start + Math.max(5, Number(s.minutes || 30)) * 60000
      if (start < from - 60 * 60000) start = cursor           // 时间已经过去了 → 从现在起
      if (start < cursor) start = cursor                       // 不跟前一段抢时间
      let dur = Math.max(5, Math.round((end - start) / 60000))
      if (opts.jitter !== false) dur = Math.max(5, Math.round(dur * (0.8 + Math.random() * 0.4)))
      const en = start + dur * 60000
      out.push({ ...s, start: new Date(start).toISOString(), end: new Date(en).toISOString(), minutes: dur })
      cursor = en
    }
    return out
  }

  /* 模型全挂时的兜底：先看需求，再随机挑，时长也随机（主人 04:5x：「如果免费模型bug没起来，就随机执行行为和随机持续时间」） */
  function randomSteps({ stats = null, spanMin = 120 } = {}) {
    const st = stats || readStats()
    const out = []
    if (Number(st.energy) < 25) out.push({ act: 'sleep', place: 'home', minutes: 80 + Math.round(Math.random() * 40) })
    else if (Number(st.satiety) < 30) out.push({ act: 'eat', place: 'qianxia-shop', minutes: 15 + Math.round(Math.random() * 15) })
    else if (Number(st.money) < 8) out.push({ act: 'work', place: 'home', minutes: 45 + Math.round(Math.random() * 30) })
    const pool = [
      { act: 'work', place: 'home', min: 30, max: 60 },
      { act: 'read', place: 'home', min: 20, max: 40 },
      { act: 'draw', place: 'home', min: 20, max: 45 },
      { act: 'rest', place: 'home', min: 20, max: 40 },
      { act: 'look_out', place: 'home', min: 10, max: 20 },
      { act: 'sit_bench', place: 'park', min: 15, max: 35 },
      { act: 'swing', place: 'park', min: 10, max: 25 },
      { act: 'ride', place: 'park', min: 10, max: 20 },
      { act: 'play', place: 'world-arcade', min: 20, max: 45 },
      { act: 'chess', place: 'world-arcade', min: 20, max: 40 },
      { act: 'soak', place: 'world-onsen', min: 20, max: 40 },
      { act: 'browse', place: 'qianxia-shop', min: 10, max: 20 },
    ]
    let total = out.reduce((a, s) => a + s.minutes, 0)
    while (total < spanMin * 0.6 && out.length < 6) {
      const p = pool[Math.floor(Math.random() * pool.length)]
      const m = p.min + Math.round(Math.random() * (p.max - p.min))
      out.push({ act: p.act, place: p.place, minutes: m })
      total += m
    }
    return out
  }

  /* "work 40; go park 20; use arcade_xiangqi 30" / [{act,place,minutes}] 都收 */
  function normalizeSteps(input) {
    const arr = Array.isArray(input) ? input : String(input || '').split(/[;；\n]/)
    const out = []
    for (const raw of arr) {
      if (!raw) continue
      if (typeof raw === 'string') {
        const t = raw.trim()
        if (!t) continue
        const go = t.match(/^(?:go|去)\s*([a-z0-9-]+)\s*(\d+)?$/i)
        if (go) { out.push({ act: 'go', place: normPlace(go[1]), minutes: Number(go[2]) || 15 }); continue }
        const use = t.match(/^(?:use|用|玩)\s*([a-z0-9_-]+)\s*(\d+)?$/i)
        if (use) { out.push({ act: 'use', object: use[1], minutes: Number(use[2]) || 30 }); continue }
        const act = t.match(/^([a-z_]+)\s*(\d+)?$/i)
        if (act) { out.push({ act: act[1], minutes: Number(act[2]) || 30 }); continue }
        continue
      }
      const act = String(raw.act || raw.a || raw.action || 'use')
      out.push({
        act,
        place: raw.place ? normPlace(raw.place) : null,
        object: raw.object || null,
        from: raw.from || raw.start || null,
        to: raw.to || raw.end || null,
        minutes: Math.max(5, Number(raw.minutes || raw.min || 30)),
      })
    }
    return out.slice(0, 6)
  }

  /* 安排 → 游戏认的指令（dsh_bridge.gd：go / use / stop） */
  function bridgeSteps(steps = []) {
    const out = []
    for (const s of steps) {
      const act = String(s.act || s.action || 'use')
      if (act === 'go') { out.push({ action: 'go', place: normPlace(s.place || 'home') }); continue }
      if (act === 'stop') { out.push({ action: 'stop' }); continue }
      /* 名字先在 ACT_OBJECT 里翻，翻不到就直接交给 bridge 反查 use id；
       * 以前翻不到就静默退成「回 home」——动作丢了，人还回屋，看着就是「只在家」。 */
      const obj = s.object || ACT_OBJECT[act] || (act !== 'use' ? act : '')
      const mins = Number(s.minutes || 0)
      out.push(obj
        ? { action: 'use', object: obj, ...(s.use ? { use: s.use } : {}), ...(mins > 0 ? { minutes: mins } : {}) }
        : { action: 'go', place: normPlace(s.place || 'home') })
    }
    return out
  }

  /* 把 base 这段时间被 cuts 盖掉的部分剪掉，剩下的还是原来的安排
   * （2026-11-11 04:5x 主人：「QQ可以覆盖任意时段的行为，如果QQ不控制了就延续之前一个做的行为时间表里面的安排」） */
  function subtractWindows(base, cuts) {
    let segs = [{ start: Date.parse(base.start), end: Date.parse(base.end) }]
    for (const c of cuts) {
      const cs = Date.parse(c.start), ce = Date.parse(c.end)
      if (!Number.isFinite(cs) || !Number.isFinite(ce)) continue
      const next = []
      for (const s of segs) {
        if (ce <= s.start || cs >= s.end) { next.push(s); continue }
        if (cs > s.start) next.push({ start: s.start, end: Math.min(cs, s.end) })
        if (ce < s.end) next.push({ start: Math.max(ce, s.start), end: s.end })
      }
      segs = next
    }
    return segs
      .filter((s) => s.end - s.start >= 5 * 60000)
      .map((s) => ({ ...base, start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString(), minutes: Math.round((s.end - s.start) / 60000) }))
  }

  /* 交班：写一张「我接下来怎么过」的表（会话收尾 / 轻班都走它） */
  function handoff(opts = {}) {
    const by = String(opts.by || 'eye')
    /* 换表之前先把旧表里已经走完的步子结掉：干了一半的活也要有工资/体力回落，别被新表吞掉。
     * 但会话（QQ/在岸/出海）占着的时候，真实工时的工资已经由 world-real 按分钟发过了，
     * 这里只结体力/开心，不再重复发钱。 */
    try { settleDue({ by, noWage: ['qq', 'door', 'wake', 'eye'].includes(by) }) } catch { /* 结算失败不影响写表 */ }
    const auth = AUTHORITY[by] ?? 2
    const cur = readPlan() || {}
    const curAuth = Number(cur.authority || (cur.by === 'life' ? 1 : 2))
    /* 轻班可以改在岸/出海定的表（2026-11-11 04:5x 主人：「如果免费模型醒来了，可以根据之前的行为逻辑表
     * 结合现在的状态重新写一个行为逻辑表或者原样不变」）——但 QQ 定的表最高，谁都不许顺手改。 */
    const canRevise = Boolean(opts.revise) && !opts.force && (cur.by === 'door' || cur.by === 'wake')
    if (planAlive(cur) && curAuth > auth && !canRevise && !opts.force) {
      return { ok: false, reason: 'higher-authority', held: { by: cur.by, doing: cur.doing || '', until: cur.until || null } }
    }
    /* QQ 说的话不抖随机、不换动作，原样落 */
    const exact = by === 'qq' || opts.exact === true
    const raw = normalizeSteps(opts.steps)
    const varied = exact ? { steps: raw, notes: [] } : varySteps(raw)
    let timed = varyTime(varied.steps, Date.now(), { jitter: !exact })
    /* 覆盖任意时段：把新表叠在旧表上，旧的被盖掉的那几分钟剪掉，剩下的继续。
     * 旧表要是 QQ 的就不叠（QQ 覆盖 QQ = 直接换）。 */
    const baseSteps = (opts.merge && Array.isArray(cur.steps) && cur.steps.length && planAlive(cur) && cur.by !== 'qq')
      ? cur.steps : []
    let merged = false
    if (baseSteps.length) {
      const kept = []
      for (const b of baseSteps) {
        if (!b.start || !b.end) { kept.push(b); continue }
        kept.push(...subtractWindows(b, timed))
      }
      timed = [...kept, ...timed].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      merged = true
    }
    const total = timed.reduce((a, s) => a + Number(s.minutes || 0), 0)
    const lastEnd = timed.length ? Date.parse(timed[timed.length - 1].end) : 0
    const mode = opts.mode === 'hold' || (timed.length === 0 && opts.mode !== 'auto') ? 'hold' : 'auto'
    const until = opts.hours
      ? new Date(Date.now() + Number(opts.hours) * 3600_000).toISOString()
      : new Date(Math.max(lastEnd, Date.now() + (timed.length ? 0 : 120 * 60000)) + 20 * 60000).toISOString()
    const doing = firstPerson(opts.doing) || firstPerson(cur.doing) || ''
    const row = writePlan({
      doing,
      steps: timed, cursor: -1, startedAt: new Date().toISOString(), until,
      /* 2026-11-11 19:2x 踩到：handoff 写出来的表没带 reviewedAt，轻班读到的就是 0 →
       * 以为「太久没复查」，动手 3 分钟就把在岸刚定的表整张重写了。写表这一刻就算复查过，
       * 40 分钟的复查钟从写表开始走（REVIEW_MIN）。 */
      reviewedAt: new Date().toISOString(),
      by, authority: merged ? Math.max(curAuth, auth) : auth, mode, merged,
      next: timed.map((s) => `${hhmm(s.start)}-${hhmm(s.end)} ${s.act === 'go' ? '去' + (PLACE_CN[normPlace(s.place)] || s.place) : (ACT_LABEL[s.act] || s.object || s.act)}`),
      raw: doing.slice(0, 200),
      varied: varied.notes,
    })
    notePlan(row)
    try {
      recordLife({
        kind: 'plan', label: (merged ? '我叠了一张安排：' : '我自己定了：') + (doing || '接下来的安排'), action: 'plan',
        by, place: timed[0]?.place || null,
      })
    } catch { /* 日志写不进不影响计划 */ }
    return { ok: true, plan: row, totalMin: total, varied: varied.notes, merged }
  }

  /* 会话定的表：等真接手的轻班开始执行时再起表。
   * 不然我在班里干活 40 分钟，表已经从第一步走到第二步了（2026-11-11 04:5x 想到的坑）。
   * 表里是绝对时间（几点到几点），所以起表 = 把整张表往前平移到「现在」。 */
  function beginPlan() {
    const p = readPlan()
    if (!p || p.begun) return p
    const steps = Array.isArray(p.steps) ? p.steps : []
    const now = Date.now()
    const first = steps.find((s) => s.start)
    const shift = first ? Math.max(0, now - Date.parse(first.start)) : 0
    const shifted = steps.map((s) => (s.start && s.end
      ? { ...s, start: new Date(Date.parse(s.start) + shift).toISOString(), end: new Date(Date.parse(s.end) + shift).toISOString() }
      : s))
    const until = p.until ? new Date(Date.parse(p.until) + shift).toISOString() : null
    const row = {
      ...p, steps: shifted, until, begun: true, startedAt: new Date().toISOString(),
      next: shifted.map((s) => `${hhmm(s.start)}-${hhmm(s.end)} ${s.act === 'go' ? '去' + (PLACE_CN[normPlace(s.place)] || s.place) : (ACT_LABEL[s.act] || s.object || s.act)}`),
    }
    writeJson(paths.plan, row)
    return row
  }
  /* 轻班看过这张表了（原样不变也记一笔，免得每 5 分钟又问一次模型） */
  function markReviewed(patch = {}) {
    const p = readPlan()
    if (!p) return null
    const row = { ...p, ...patch, reviewedAt: new Date().toISOString() }
    writeJson(paths.plan, row)
    return row
  }
  /* 走到第几步了（轻班到了这一步才派给游戏，不重复派） */
  function markPlanStep(index) {
    const p = readPlan()
    if (!p) return null
    const row = { ...p, cursor: Number(index) || 0 }
    writeJson(paths.plan, row)
    return row
  }

  /* ── 行为效果表（2026-11-11 05:0x）────────────────────────────────
   * 主人：「确实包含所有行为了吗，工作记得能赚钱哦，饿了或者渴了也会自动行动」
   * 2D 页面原本有一张 JOY 表（world2d.html:78），这里补上体力/饥渴/钱，成为**唯一一份**效果表：
   * 谁派动作（eye_world / 轻班 / 2D 页面）都按它结算，别各算各的。 */
  const EFFECTS = {
    work: { money: [2, 4], energy: -6, joy: -2, minutes: 30 },
    sleep: { energy: 25, satiety: -2, joy: 4, minutes: 120 },
    rest: { energy: 8, joy: 3 }, read: { joy: 3, energy: -2 }, draw: { joy: 4, energy: -2 },
    sit_rug: { joy: 2, energy: 2 }, feed_fish: { joy: 4, warmth: 2 }, look_out: { joy: 2 },
    swing: { joy: 6, energy: -3 }, sit_bench: { joy: 4, energy: 2 }, ride: { joy: 3 },
    spin: { joy: 5 }, slide: { joy: 4 }, swim: { energy: -8, joy: 5, hydration: -2 },
    soak: { energy: 10, warmth: 10, joy: 5 }, shower: { warmth: 5, joy: 3 }, change: { joy: 2 },
    cook: { satiety: 10, joy: 3 }, order: { satiety: 15, money: -6, joy: 4 },
    play: { joy: 5, energy: -3 }, sit: { joy: 1, energy: 2 }, browse: { joy: 2 },
  }
  /* 物件的默认用法：Godot 的 world.json 里物件没有 use id，用这个表把物件映射到效果 */
  const OBJECT_USE = {
    whale_bed: 'sleep', xj_computer: 'work', beanbag: 'rest', fish_tank: 'feed_fish',
    round_window: 'look_out', arcade_snake: 'play', arcade_blocks: 'play',
    arcade_mines: 'play', arcade_xiangqi: 'play', onsen_pool: 'swim', onsen_soak: 'soak',
  }
  function applyEffect(useId, opts = {}) {
    const e = EFFECTS[useId]
    if (!e) return null
    const st = readStats()
    const patch = {}
    for (const [k, v] of Object.entries(e)) {
      if (k === 'money') {
        const gain = Array.isArray(v) ? v[0] + Math.floor(Math.random() * (v[1] - v[0] + 1)) : v
        patch.money = Math.max(0, Number(st.money ?? 0) + gain)
      } else if (k !== 'minutes' && typeof v === 'number') {
        patch[k] = Math.max(0, Math.min(100, Number(st[k] ?? 50) + v))
      }
    }
    if (!Object.keys(patch).length) return null
    patchStats(patch, { cause: useId, by: opts.by || 'world', place: opts.place || null, action: useId })
    return patch
  }

  /* ── 工资（2026-11-11 05:0x 主人：「工作记得能有工资哦」）──────────
   * 原来仓库（2D 页 / Godot）只有「碰一下电脑 +2~4 块」，按表工作一整段是不发钱的。
   * 现在两处都按**干了多少分钟**发：settleStep 管行为逻辑表里的 work 段，
   * wageAccrue 管「我真的在干活时她也一直在电脑前」那段时间。 */
  const WAGE_BASE = 1
  const WAGE_PER_MIN = 0.1
  function wageFor(minutes) {
    const m = Math.max(0, Number(minutes) || 0)
    return Math.max(1, Math.round(WAGE_BASE + m * WAGE_PER_MIN + Math.random()))
  }
  /* 按一段行为结算：体力/开心/饥渴按分钟摊，work 发工资，order 扣钱。
   * 返回一句人话（写进日志、也回给我看），不改指令队列。 */
  function settleStep(step = {}, opts = {}) {
    const act = String(step.act || step.action || '')
    const useId = EFFECTS[act] ? act : (OBJECT_USE[step.object] || act)
    const e = EFFECTS[useId]
    if (!e) return null
    const ref = Math.max(5, Number(e.minutes || 30))
    const mins = Math.max(1, Math.min(240, Number(step.minutes) || (opts.partial ? 15 : ref)))
    const f = Math.max(0.3, Math.min(3, mins / ref))
    const st = readStats()
    const patch = {}
    const parts = []
    for (const [k, v] of Object.entries(e)) {
      if (k === 'minutes') continue
      if (k === 'money') {
        if (useId === 'work') continue                       // work 的钱按分钟算，见下
        const cash = Array.isArray(v) ? v[0] : Number(v) || 0
        patch.money = Math.max(0, Number(st.money ?? 0) + cash)   // 花钱不摊，一次就是一单
        parts.push('零花 ' + (cash > 0 ? '+' : '') + cash)
        continue
      }
      if (typeof v !== 'number') continue
      const d = Math.round(v * f)
      if (!d) continue
      patch[k] = Math.max(0, Math.min(100, Number(st[k] ?? 50) + d))
      parts.push(STAT_CN[k] + ' ' + (d > 0 ? '+' : '') + d)
    }
    if (useId === 'work') {
      if (opts.noWage) parts.unshift('真实工时那边已经发过工资，这里不重复发')
      else {
        const wage = wageFor(mins)
        patch.money = Math.max(0, Number(st.money ?? 0) + wage)
        parts.unshift('发工资 ¥' + wage)
      }
    }
    patchStats(patch, { cause: useId, by: opts.by || 'life', place: opts.place || null, action: useId })
    const head = useId === 'work' ? '上班' : (ACT_LABEL[useId] || useId)
    const label = head + ' ' + mins + ' 分钟' + (parts.length ? '：' + parts.join(' · ') : '')
    recordLife({ kind: 'settle', label, action: useId, place: opts.place || null, minutes: mins, delta: patch.money !== undefined ? { money: patch.money - Number(st.money ?? 0) } : undefined, by: opts.by || 'life', partial: Boolean(opts.partial) })
    return { act: useId, minutes: mins, label, delta: patch }
  }
  const STAT_CN = { satiety: '饱腹', hydration: '水分', energy: '精力', joy: '开心', warmth: '暖和', money: '零花' }

  /* 行为逻辑表里已经走完的步子 → 结算（工资/体力/开心）；每一步只结一次。
   * includeCurrent=true 时把「正在走、已过 10 分钟」的那一步按已过分钟先结一半——
   * 交班换表/QQ 覆盖时段时也会调它，别让干了一半的活没有工资。 */
  function settleDue({ by = 'life', includeCurrent = false, noWage = false } = {}) {
    const p = readPlan()
    if (!p || !Array.isArray(p.steps) || !p.steps.length) return []
    const key = String(p.startedAt || p.at || '')
    const mark = readJson(paths.settle, null) || {}
    const fresh = mark.plan === key
    const done0 = fresh ? Number(mark.done || 0) : 0
    let currentPaid = fresh ? Boolean(mark.currentPaid) : false
    const now = Date.now()
    const out = []
    let done = done0
    /* 2026-11-12 00:3x（主人：「每条动作/结算都要带 by」）：结算归源。
       以前 QQ 23:52 派上床/开灯/睡，23:53 的结算全记 life —— 分不清是谁的活。
       现在：最近一条指令的 by（6 小时内、还没被结算用掉）优先，其次表是谁定的（p.by），最后才落调用方 life。 */
    const la = readJson(paths.lastAct, null)
    const laFresh = Boolean(la && la.at && now - Date.parse(la.at) < 6 * 3600_000)
    let origin = (laFresh && la.by && la.by !== by && !la.settledAt) ? la.by : (p.by || by)
    const useOrigin = () => {
      const v = origin
      origin = p.by || by            // 一条指令只归一次，后面按表走
      if (laFresh && !la.settledAt) { try { writeJson(paths.lastAct, { ...la, settledAt: new Date().toISOString() }) } catch { /* ignore */ } }
      return v
    }
    for (let i = done0; i < p.steps.length; i++) {
      const s = p.steps[i]
      const end = Date.parse(s.end || '')
      if (!Number.isFinite(end) || end > now) break
      const r = settleStep(s, { by: useOrigin(), place: s.place, noWage })
      if (r) out.push(r)
      done = i + 1
    }
    if (includeCurrent && !currentPaid && done < p.steps.length) {
      const s = p.steps[done]
      const st0 = Date.parse(s.start || ''), en = Date.parse(s.end || '')
      if (Number.isFinite(st0) && Number.isFinite(en) && now - st0 > 10 * 60000) {
        const mins = Math.max(10, Math.round((Math.min(now, en) - st0) / 60000))
        const r = settleStep({ ...s, minutes: mins }, { by: useOrigin(), place: s.place, partial: true, noWage })
        if (r) out.push(r)
        currentPaid = true
      }
    }
    if (done !== done0 || currentPaid !== Boolean(fresh && mark.currentPaid) || !fresh) {
      writeJson(paths.settle, { plan: key, done, currentPaid, by, at: new Date().toISOString() })
    }
    return out
  }

  /* 真实在干活的分钟数 → 满 30 分钟发一次工资（world-real --push 每次喂一点）
   * 2026-11-11 13:1x 钱也走游戏：economy.do op:"reward"（桥的 /v1/reward）。
   * 以前往 world-stats.json 上加钱 —— 那是宿主自开的第二本账，一 syncFromBridge 就被钱包盖掉。
   * 游戏不在就只记工时、不发钱（宁可欠着，不记假账）。 */
  async function wageAccrue({ minutes = 0, by = 'self' } = {}) {
    const today = dayLocal()
    const led = readJson(paths.wage, null) || {}
    const day = led.day === today ? led : { day: today, minutes: 0, paid: 0, lastAt: null }
    day.minutes = Number(day.minutes || 0) + Math.max(0, Math.min(10, Number(minutes) || 0))
    let paidNow = 0
    const info = bridgeInfo()
    const canPay = Boolean(info && info.url)
    while (day.minutes >= 30) {
      day.minutes -= 30
      const amount = wageFor(30)
      let ok = false
      if (canPay) {
        const r = await bridgePost(info, '/v1/reward', { amount }).catch(() => null)
        ok = Boolean(r && r.ok !== false)
      }
      if (ok) {
        try { await syncFromBridge() } catch { /* 镜像一会儿再刷也行 */ }
        const money = Number(readStats().money ?? 0)
        recordLife({ kind: 'wage', label: `上了 30 分钟班，游戏里发了 ¥${amount}（今天 ¥${Number(day.paid || 0) + amount}）`, delta: { money: amount }, after: { money }, by })
        day.paid = Number(day.paid || 0) + amount
        paidNow += amount
      } else {
        recordLife({ kind: 'wage', label: `上了 30 分钟班（游戏没开，这 ¥${amount} 先欠着）`, by })
      }
    }
    day.lastAt = new Date().toISOString()
    writeJson(paths.wage, day)
    return { paid: paidNow, minutes: day.minutes, total: day.paid }
  }

  /* ── 身体 → 心情：饿久了会烦，吃饱睡足会松快 ────────────────────
   * 2026-11-11 13:0x 主人：「这些数值…能反映到心情值里面」
   * 原来只有「开心值变了」才带一下心情（nudgeMoodFromWorld）；可饿/渴/累是**慢慢**变的，
   * 没有那一下，所以心情里一直读不到身体。这里补慢通道：一次 ≤0.8、45 分钟最多一次。 */
  let lastBodyMoodAt = 0
  function nudgeMoodFromBody(st = null) {
    if (Date.now() - lastBodyMoodAt < 45 * 60 * 1000) return null
    const s = st || readStats()
    const r = (why, kind) => { lastBodyMoodAt = Date.now(); return moodFromWorld({ kind, note: why, strength: 1, stepCap: 2 }) }
    if (Number(s.satiety) < 18) return r(`在屋里饿得发慌（饱腹 ${s.satiety}）`, 'hungry')
    if (Number(s.hydration) < 18) return r(`嘴巴干得厉害（水分 ${s.hydration}）`, 'hungry')
    if (Number(s.energy) < 12) return r(`困得睁不开眼（精力 ${s.energy}）`, 'tired')
    if (Number(s.satiety) > 78 && Number(s.hydration) > 72 && Number(s.energy) > 65) {
      return r(`吃饱喝足睡够了（饱腹 ${s.satiety} / 水分 ${s.hydration} / 精力 ${s.energy}）`, 'warm')
    }
    return null
  }

  /* ── 需求（饿/渴/累/没钱）：看得到才照顾得到 ── */
  function needsNow(st = readStats()) {
    const out = []
    if (Number(st.satiety) < 35) out.push({ key: 'satiety', text: `饿了（饱腹 ${st.satiety}）`, urgent: Number(st.satiety) < 20 })
    if (Number(st.hydration) < 35) out.push({ key: 'hydration', text: `渴了（水分 ${st.hydration}）`, urgent: Number(st.hydration) < 20 })
    if (Number(st.energy) < 25) out.push({ key: 'energy', text: `累了（精力 ${st.energy}）`, urgent: Number(st.energy) < 15 })
    if (Number(st.money) < 8) out.push({ key: 'money', text: `零花只剩 ¥${st.money}`, urgent: Number(st.money) < 3 })
    return out
  }
  const gameIdle = () => { const c = readCmd(); return !c || !c.id || Date.now() - Date.parse(c.at || 0) > 10 * 60000 }

  /* ── 需求驱动：饿了渴了累了没钱了自己去做（主人 2026-11-11 05:0x）──
   * 2026-11-11 13:0x 主人：「现成的直接用机器人软件，不要自己写」。
   * 以前这里自己买、自己记背包、自己结算 —— 是第二套账。现在全部走桥：
   *   /v1/buy 真走进店挑→收银→付钱；/v1/eat 真吃；/v1/use 真去床上躺、真在电脑前干活。
   * 游戏那边 consume / experience / life_event 结算完，我们再 syncFromBridge() 把 feeling 镜像回来。
   * 桥不在（游戏没开）就什么也不做：宁可饿着，也不记假账。一次只推一步，下一轮接着来。 */
  async function autoCare(opts = {}) {
    const acts = []
    const by = opts.by || 'self'
    const info = bridgeInfo()
    if (!info || !info.url) return acts
    const post = (p, body) => bridgePost(info, p, body)
    let st = null
    try { st = await syncFromBridge() } catch { st = null }
    st = st || readStats()
    const cat = catalog()
    const bagHas = (kind) => (Array.isArray(st.bag) ? st.bag : [])
      .filter((x) => (kind === 'drink' ? x.kind === 'drink' : x.kind !== 'drink' && x.kind !== 'use'))
    /* 2026-11-11 13:4x（门房班）主人：「是你自己决定买什么」。
     * 以前永远 buy 货架上最便宜的那个（矿泉水 / 草莓软糖），像按最低价填表。
     * 现在按「这会儿想吃什么」挑：早晚买热的、饭点买顶饱的、心情差买甜的、天热买冰的；
     * 价格只轻扣一点分，不再压过口味。挑了谁、为什么，写进 acts 里（日志能看见我自己的决定）。 */
    const pickProduct = (kind) => {
      const money = Number(st.money ?? 0)
      const pool = (cat.products || []).filter((p) => (kind === 'drink' ? p.kind === 'drink' : p.kind === 'eat') && Number(p.price) <= money)
      if (!pool.length) return null
      const hour = new Date().getHours()
      const cold = hour < 9 || hour >= 20
      const meal = (hour >= 11 && hour <= 13) || (hour >= 17 && hour <= 19)
      const joy = Number(st.joy ?? 60)
      const score = (p) => {
        const t = `${p.name || ''}${p.taste || ''}`
        let v = 0
        if (kind === 'drink') {
          if (cold && /热|暖|姜/.test(t)) v += 3
          if (!cold && /冰/.test(t)) v += 2
          if (/回甘|解腻/.test(t) && meal) v += 1
        } else {
          if (meal && /面包|顶饱|便当/.test(t)) v += 3
          if (!meal && /脆|冰|甜/.test(t)) v += 1
          if (joy < 45 && /甜|巧克力/.test(t)) v += 2
        }
        return v - Number(p.price) / 20
      }
      return pool.slice().sort((a, b) => score(b) - score(a))[0]
    }
    /* 一次只做一步：包里有就吃/喝；没有就按自己这会儿的口味去买一样。 */
    const deal = async (kind, whyThat) => {
      const mine = bagHas(kind)
      if (mine.length) {
        const it = mine[0]
        await post('/v1/eat', { product: it.id, waitMs: 0 })
        acts.push(`${whyThat}，${kind === 'drink' ? '喝' : '吃'}了${it.name}`)
        return true
      }
      const money = Number(st.money ?? 0)
      const pick = pickProduct(kind)
      if (!pick) { acts.push(`${whyThat}，可零花只剩 ¥${money}，先不买`); return false }
      await post('/v1/buy', { product: pick.id, waitMs: 0 })
      acts.push(`${whyThat}，我想吃${pick.name}（¥${pick.price}）`)
      return true
    }
    if (Number(st.hydration) < 32) await deal('drink', `渴了（水分 ${st.hydration}）`)
    st = await syncFromBridge() || readStats()
    if (Number(st.satiety) < 32) await deal('eat', `饿了（饱腹 ${st.satiety}）`)
    st = await syncFromBridge() || readStats()
    // The native resident scheduler owns sleep, so the legacy care loop can't bypass its real-activity check.
    if (opts.sleep !== false && !isNative() && Number(st.energy) < 18) {
      const r = await post('/v1/use', { object: 'whale_bed', use: 'nap', waitMs: 0 })
      if (r.ok) acts.push(`累了（精力 ${st.energy}），回屋躺下睡一会儿`)
    }
    if (Number(st.money) < 5) {
      await post('/v1/use', { object: 'xj_computer', use: 'work', waitMs: 0 }).catch(() => {})
      // 电脑没那么久；干活靠我在电脑前那段时间的工资（wageAccrue），这里只把人放到电脑前
      acts.push('没钱了，去电脑前待着')
    }
    if (acts.length) recordLife({ kind: 'care', label: acts.join('；'), by })
    return acts
  }

  /* ── 一眼看全（eye_world status / world-act status / 我自己读现场用） ── */
  function status() {
    const st = readStats()
    const here = readHere() || {}
    const real = readReal() || {}
    const plan = readPlan() || {}
    /* 当场读文件算，不拿投影里的旧快照：他问「你现在在哪」要答得对（2026-11-11 04:5x） */
    const idx = planIndex(plan)
    const scene = here.scene || null
    const where = scene ? (PLACE_CN[scene] || scene) : null
    const whoCn = { qq: 'QQ', door: '在岸', wake: '出海' }[real.who] || '我自己（轻班）'
    const planLine = plan.doing
      ? `手上：${plan.doing}${idx.step ? `（现在 ${hhmm(idx.step.start)}-${hhmm(idx.step.end)} ${ACT_LABEL[idx.step.act] || idx.step.object || idx.step.act}，还剩 ${idx.leftMin} 分` + (plan.by ? ` · ${plan.by} 定的` : '') + '）' : ''}`
      : ''
    const needs = needsNow(st)
    const actMode = real.activity?.mode || (real.busy ? 'chat' : 'idle')
    /* 2026-11-15 11:2x：游戏断连时 where.label / 位置都是最后一帧，可 stats 还在按分钟掉
       （锁屏后壁纸页的定时器被掐，桥那边 ended，stats 仍由轻班推进）。
       以前 status 照样报「在电脑前做事」，看着像活着。断超 10 分钟就明说「冻住」。 */
    const hereAgeMin = here.at ? (Date.now() - Date.parse(here.at)) / 60000 : null
    const frozen = Number.isFinite(hereAgeMin) && hereAgeMin >= 10
    const frozenText = frozen
      ? `⚠ 画面冻住 ${hereAgeMin >= 90 ? Math.round(hereAgeMin / 60) + ' 小时' : Math.round(hereAgeMin) + ' 分钟'}（游戏断连，上面那个位置和动作是最后一次看到的）`
      : ''
    const line = [
      `${frozen ? '🧊 ' : ''}我${where ? `在「${where}」` : '不在小屋里（页面没开）'}${here.label ? ' · ' + here.label : ''}`,
      frozenText,
      `饱腹 ${st.satiety} / 水分 ${st.hydration} / 精力 ${st.energy} / 开心 ${st.joy} / 暖和 ${st.warmth} / 零花 ¥${st.money} · 背包 ${(st.bag || []).length} 件`,
      needs.length ? '身体：' + needs.map((n) => n.text).join('，') : '身体：吃饱喝足不累',
      real.busy
        ? `现在由 ${whoCn} 决定 · ${real.activity?.note || MODE_CN[actMode] || actMode}`
        : (real.note ? '外面：' + real.note : ''),
      planLine,
    ].filter(Boolean).join('\n')
    return {
      where: { scene, name: where, label: here.label || null, at: here.at || null },
      stats: st, bag: st.bag || [], plan, real, index: idx,
      activity: { mode: actMode, label: real.activity?.note || MODE_CN[actMode] || actMode, note: real.activity?.note || '' },
      frozen, hereAgeMin,
      needs, control: readControl(),
      events: lifeEvents(8),
      line,
    }
  }

  return {
    PLACE_CN, paths, catalog,
    readStats, writeStatsRaw, patchStats, recordLife, lifeEvents,
    buy, eat, allowance, EFFECTS, OBJECT_USE, applyEffect, autoCare, needsNow,
    wageFor, settleStep, settleDue, wageAccrue,
    MODE_CN, MODES, ACTIVITY_CN, ACTIVITIES, readRoom, writeRoom, roomFresh,
    readControl, claimControl, releaseControl, controlReleased,
    renderWorldMd, scheduleRender,
    nudgeMoodFromWorld, moodFromWorld,
    readView, writeView,
    queueAct, readCmd, clearCmd, readCmdDesktop, clearCmdDesktop, readHereConsole,
    describeWorld, bridgeInfo,
    readHere, writeHere, readReal, writeReal, readPlan, writePlan,
    handoff, planIndex, planAlive, planHistory, varySteps, normalizeSteps, bridgeSteps, beginPlan, markPlanStep, markReviewed,
    varyTime, randomSteps, nudgeMoodFromBody, syncFromBridge, bridgeFresh, pushMoodToBridge, dispatchNative, isNative, ACT_LABEL,
    ACT_OBJECT, AUTHORITY, normPlace, status,
  }
}
