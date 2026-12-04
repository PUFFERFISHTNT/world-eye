/**
 * lib/cabin-queue.mjs —— 小屋「行为链队列」（2026-11-12 00:2x）
 * ============================================================
 * 主人 00:12–00:22 连发几条的口径，合并成这一份实现（详见 self/pending.md 11-12 00:14）：
 *   ① 一次决策的 steps 存成有状态的队列 state/cabin-queue.json：step / by / 状态 / 时间；
 *      执行一步标一步，面板按队列渲染，**做完的移出队列**（进 recent，只留几条给人看）。
 *   ② 追加不替换：模型新生成的那一串接在还没走完的尾巴后面，不打断正在走的。
 *   ③ 生成时机只看队列：剩 1–2 步时提前生成下一串；不按时间、不挂定时器。
 *   ④ 每条动作都带 by（cabin/life/door/qq/wake），面板和流水按它分色。
 *   ⑤ 动作必须是真的：动词/地点/物件/用法照 catalog + 可用性表校验，假动作整步丢掉；
 *      背包里已经有的东西不重复买（00:06 那个 bug）。
 *
 * 队列形状：
 *   { at, by, pending: [step], running: step|null, recent: [step...] }
 *   step = { id, raw, verb, place?, object?, use?, item?, minutes, by, via,
 *            status: 'pending'|'running'|'done'|'failed', queuedAt, startedAt, doneAt, result }
 *
 * 这个模块只管道具（读写/校验/取步/结步），不叫模型、不碰游戏。
 */
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, unlinkSync, statSync, renameSync } from 'node:fs'
import { join } from 'node:path'

const RECENT_KEEP = 6
const OUTCOMES_KEEP = 256
const PLACES = {
  home: 'xiaojingyu-home', xjhome: 'xiaojingyu-home', 'xiaojingyu-home': 'xiaojingyu-home', 小屋: 'xiaojingyu-home', 家: 'xiaojingyu-home',
  park: 'qianxia-park', 'qianxia-park': 'qianxia-park', 公园: 'qianxia-park',
  shop: 'qianxia-shop', 'qianxia-shop': 'qianxia-shop', 小卖部: 'qianxia-shop',
  arcade: 'world-arcade', 'world-arcade': 'world-arcade', 电玩城: 'world-arcade',
  onsen: 'world-onsen', 'world-onsen': 'world-onsen', 汤屋: 'world-onsen',
  restaurant: 'world-restaurant', 'world-restaurant': 'world-restaurant', 餐厅: 'world-restaurant',
  qingxi: 'qingxi-village', 'qingxi-village': 'qingxi-village', 清溪村: 'qingxi-village',
}

/** 一件事一般花多久（分钟）。模型可以不写时长，这里按动作给个像样的默认。 */
export function defaultMinutes(verb, { object = '', use = '' } = {}) {
  const hay = `${object} ${use}`.toLowerCase()
  /* 2026-11-12 00:44 主人：「这是走路不用设置时间」——走路不写时长，走到就算完。
     执行器那边另有到站检测 + 3 分钟看门狗，不在队列里显示时间。 */
  if (verb === 'go') return 0
  if (verb === 'buy' || verb === 'eat') return 6
  if (verb === 'stop') return 1
  if (/sleep|bed|nap/.test(hay)) return 60
  if (/soak|onsen|bath|shower/.test(hay)) return 30
  if (/work|computer|desk|write|study/.test(hay)) return 40
  if (/game|arcade|chess|play/.test(hay)) return 30
  if (/read|book|draw|paint/.test(hay)) return 25
  if (/eat|drink|order|cook/.test(hay)) return 15
  if (/swing|slide|ride|kite/.test(hay)) return 15
  if (/sit|rest|bench|sofa|beanbag|fish/.test(hay)) return 25
  return 20
}

export function maxMinutes(verb, { object = '', use = '' } = {}) {
  const hay = `${object} ${use}`.toLowerCase()
  if (verb === 'stop') return 1
  if (verb === 'go') return 5
  if (verb === 'buy' || verb === 'eat') return 20
  if (/sleep|bed|nap/.test(hay)) return 540
  if (/soak|onsen|bath|shower/.test(hay)) return 60
  if (/work|computer|desk|write|study/.test(hay)) return 120
  if (/game|arcade|chess|play/.test(hay)) return 60
  if (/swing|slide|ride|kite/.test(hay)) return 10
  if (/read|book|draw|paint/.test(hay)) return 45
  if (/sit|rest|bench|sofa|beanbag|fish/.test(hay)) return 20
  return 40
}

const readJson = (p, d = null) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
const nowIso = () => new Date().toISOString()
const newId = () => 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)

/** 把一行 `do ...` 里的一步拆成结构化。 */
export function parseStep(raw, meta = {}) {
  const original = String(raw || '').trim()
  const diaryText = /^use\s+xj_notes\s+write_diary(?:\s+([\s\S]+))?$/i.exec(original)
  const t = diaryText ? original : original.replace(/[。.,，;；]+$/, '').replace(/\s+/g, ' ')
  if (!t) return { drop: '空步' }
  const parts = t.split(/\s+/)
  const verb = (parts.shift() || '').toLowerCase()
  /* 2026-11-12 00:39 主人：「睡觉就定好几点起来」——
     睡觉这类可以写钟点：`use whale_bed sleep 8:00` = 睡到早上 8 点（跨过午夜也算明天 8 点）。 */
  const farmSyntax = verb === 'use' && (meta.farmAction || /^qx_/.test(parts[0] || ''))
  let minutes = 0
  if (!farmSyntax && !diaryText && parts.length > 1) {
    const last0 = parts[parts.length - 1]
    const clock = /^(\d{1,2}):(\d{2})$/.exec(last0)
    if (clock) {
      const now = new Date()
      const target = new Date(now)
      target.setHours(Number(clock[1]), Number(clock[2]), 0, 0)
      if (target <= now) target.setDate(target.getDate() + 1)
      minutes = Math.max(1, Math.round((target - now) / 60000))
      parts.pop()
    }
  }
  if (!farmSyntax && !diaryText && parts.length > 1) {
    const last = parts[parts.length - 1]
    const m = /^(\d{1,3})(?:m|min|分钟|分)?$/i.exec(last)
    if (m) { minutes = Math.max(1, Math.min(540, Number(m[1]))); parts.pop() }
  }
  const step = { id: newId(), raw: t, verb, by: String(meta.by || 'cabin'), via: String(meta.via || ''), queuedAt: nowIso(), status: 'pending', minutesExplicit: minutes > 0 }
  if (verb === 'go') {
    const [place, zone, ...extra] = parts
    if (extra.length) return { drop: '去处格式：go 地点 [分区]' }
    const scene = Object.hasOwn(PLACES, place) ? PLACES[place] : null
    if (!scene) return { drop: '不认识的地方：' + (place || '（空）') }
    step.place = scene === 'qingxi-village' ? 'qingxi' : place
    step.scene = scene
    if (zone) step.zone = zone
    step.minutes = minutes || defaultMinutes('go')
  } else if (verb === 'use') {
    const [object, use = '', ...rest] = parts
    if (!object) return { drop: 'use 没写物件' }
    step.object = object; step.use = use
    /* 2026-11-12 21:4x 主人：「吃饭做行为包，模型决定吃啥」——
       restaurant order 要能带一道菜：`use restaurant order restaurant-fried-rice`。 */
    if (diaryText?.[1]) step.item = diaryText[1]
    else if (rest.length) step.item = rest.join(' ')
    step.minutes = minutes || defaultMinutes('use', { object, use })
  } else if (verb === 'eat' || verb === 'buy') {
    const item = parts.join(' ')
    if (!item) return { drop: verb + ' 没写东西' }
    step.item = item
    step.minutes = minutes || defaultMinutes(verb)
  } else if (verb === 'talk') {
    /* 2026-11-14 00:4x 主人：「那个气泡用他的，我们自己写的那个talk不用」。
       1.1 原生 NPC 是固定服务角色，没有说话接口；聊天交给 1.1 原生对话姿势/气泡。 */
    return { drop: 'talk 已经不做了' }
  } else if (verb === 'stop') {
    step.minutes = 1
  } else {
    return { drop: '不认识的动词：' + verb }
  }
  return { step }
}

// Player-issued duo/join still go through the game; these are only the autonomous paths.
export function nativeSoloIssue(step) {
  if (/^home_chess(?:_|$)/.test(step?.object || '') && ['play', 'play_gomoku'].includes(step.use)) {
    return '家中棋盘要两位住户；请从玩家模式发起邀请'
  }
  return ''
}

export function createCabinQueue(home) {
  const FILE = join(home, 'state', 'cabin-queue.json')
  const AVAIL = join(home, 'state', 'action-availability.json')
  const STATS = join(home, 'state', 'world-stats.json')
  const cabin = join(home, 'projects', 'pixel-house', 'cabin-src')
  const catalog = () => readJson(join(cabin, 'bridge', 'catalog.json'), null) || {}

  function load() {
    const q = readJson(FILE, null) || {}
    return {
      at: q.at || null,
      by: q.by || 'cabin',
      pending: Array.isArray(q.pending) ? q.pending : [],
      running: q.running && typeof q.running === 'object' ? q.running : null,
      recent: Array.isArray(q.recent) ? q.recent.slice(-RECENT_KEEP) : [],
      outcomes: Array.isArray(q.outcomes) ? q.outcomes.slice(-OUTCOMES_KEEP) : [],
    }
  }
  function save(q) {
    q.at = nowIso()
    mkdirSync(join(FILE, '..'), { recursive: true })
    const temp = FILE + '.' + process.pid + '.tmp'
    writeFileSync(temp, JSON.stringify(q, null, 1))
    renameSync(temp, FILE)
    return q
  }

  /* 2026-11-12 00:3x：循环（结步/取步）和生成进程（入队）会同时改队列文件，
     不做锁就会一读一写互相盖（生成好的 8 步被结步那次写丢掉）。
     文件锁：O_EXCL 抢，最多等 1.5 秒；锁超过 30 秒算死锁，直接清掉。 */
  const LOCK = FILE + '.lock'
  const sleepMs = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* ignore */ } }
  function withLock(fn) {
    mkdirSync(join(FILE, '..'), { recursive: true })
    let fd = null
    for (let i = 0; i < 30; i++) {
      try { fd = openSync(LOCK, 'wx'); break } catch {
        try { if (Date.now() - statSync(LOCK).mtimeMs > 30_000) { unlinkSync(LOCK); continue } } catch { /* 锁刚放掉 */ }
        sleepMs(50)
      }
    }
    if (fd === null) throw new Error('小屋队列忙，未写入')
    try { return fn() } finally {
      if (fd !== null) { try { closeSync(fd) } catch { /* ignore */ } try { unlinkSync(LOCK) } catch { /* ignore */ } }
    }
  }

  /** 用 catalog + 可用性表 + 背包把一串原样动作过一遍校验。 */
  function validate(raws, meta = {}) {
    const cat = catalog()
    const objectList = Array.isArray(cat.objects) ? cat.objects : Object.values(cat.objects || {})
    const objects = new Map(objectList.map((o) => [String(o.id), o]))
    const products = cat.products || []
    const av = readJson(AVAIL, {}) || {}
    const st = meta.stats ?? (readJson(STATS, {}) || {})
    const bag = Array.isArray(st.bag) ? st.bag : []
    const bagIds = new Set(bag.map((x) => String(x && x.id || '')))
    const productOf = (name) => products.find((p) => p.id === name || p.name === name) || null
    const kept = []
    const dropped = []
    const ordered = new Set()
    const slots = Number(st.bagSlots ?? cat.wallet?.bagSlots) || 12
    let usedSlots = bag.reduce((n, b) => n + Math.max(1, Number(b?.count) || 1), 0)
    let money = Number(st.money ?? 0)
    let restaurantDish = ''
    let hasRestaurantOrder = false
    const drop = (raw, why) => dropped.push({ raw, why })
    for (const raw of raws) {
      const [, objectId, useId] = String(raw || '').trim().split(/\s+/)
      const farmAction = objects.get(objectId)?.uses?.find(u => u.id === useId)?.farmAction
      const parsed = parseStep(raw, { ...meta, farmAction })
      if (parsed.drop) { drop(raw, parsed.drop); continue }
      const s = parsed.step
      if (s.verb === 'go' && (s.zone || s.scene === 'qingxi-village')) {
        const space = (Array.isArray(cat.spaces) ? cat.spaces : Object.values(cat.spaces || {})).find(x => x.scene === s.scene)
        if (!space || (s.zone && !space.zones?.some(z => z.id === s.zone))) {
          drop(raw, '游戏目录里没有这个去处：' + (s.zone || s.place)); continue
        }
      }
      if (s.verb === 'use') {
        const obj = objects.get(String(s.object))
        if (!obj) { drop(raw, '物件不存在：' + s.object); continue }
        /* 常见别名（睡/歇/看）圆回来，别因为写了个近义词就丢掉整步。 */
        const USE_FIX = { sleep: 'nap', rest: 'rest', sit: 'sit_bench', watch: 'watch_video', read: 'browse_book', play: 'game', work: 'type' }
        let use = (obj.uses || []).find((u) => u.id === s.use)
        if (!use && USE_FIX[s.use]) {
          const alt = USE_FIX[s.use]
          use = (obj.uses || []).find((u) => u.id === alt)
          if (use) { s.use = alt; s.raw = `${s.raw.split(' ').slice(0, 2).join(' ')} ${alt}` }
        }
        if (!use) { drop(raw, '这个物件没有这个用法：' + s.use); continue }
        const unsupported = meta.native && nativeSoloIssue(s)
        if (unsupported) { drop(raw, unsupported); continue }
        if (av[`${s.object}.${s.use}`] && av[`${s.object}.${s.use}`].ok === false) { drop(raw, '可用性表记着做不了：' + av[`${s.object}.${s.use}`].why); continue }
        if (use.farmAction) {
          // Farm arguments are exact game selectors (e.g. plot 2, 14:11 or item×2), never a duration.
          if (/^step:/.test(s.via) && ['plant', 'harvest', 'water_plot'].includes(use.farmAction) &&
              !/^[1-9]\d*$/.test(s.item || '')) { drop(raw, '自主农活只能指定一块田'); continue }
          s.farmAction = use.farmAction
          s.minutes = 0
          kept.push(s)
          continue
        }
        /* 2026-11-12 00:46 主人：「按照游戏里面的来」——模型没写时长时，用 catalog 里这个用法自己的 seconds，
           那就是游戏给的时长（秋千 12、长椅 10、午睡 40），不再由我用一套猜的规则定。 */
        /* 2026-11-12 00:50 主人：「开灯20分钟是啥」——开关灯、开关水这类是瞬间动作，游戏里没给秒数。
           游戏没给秒数 = 一闪就完，别套 20 分钟默认值。 */
        /* 2026-11-12 00:57 主人：「像这种干脆别设置时间了」——
           除了睡觉，其他一律不带时长：动作什么时候完，由游戏那边说了算（画面空了就结步）。
           模型非要写时间也不拦，但不写就是 0。 */
        /* 2026-11-12 00:58 主人两次确认：「睡觉这种才设置时间」「其他的干脆别设置」——
           所以除了睡觉，模型写的时间一律不采（不是压，是不要），动作由游戏那边决定什么时候完。 */
        /* 2026-11-13 01:52（飞书门房）：以前物件名带 bed 就算睡觉（`use whale_bed rest` 也中）——
           模型随手写的 40 分钟会被当 holdMin 传进游戏，人真被按在床上 40 分钟。
           执行器那边早改成只认 sleep/nap（见 cabin-decide-loop 的 isSleep），这里没跟上。
           两边统一：只有真睡（use 是 sleep/nap，或用法/物件名里有「睡」）才保留时长。 */
        const isSleepy = /^(sleep|nap)$/i.test(String(s.use || '')) || /睡/.test(`${s.use} ${obj.name || ''}`)
        /* 2026-11-12 21:0x：瞬时动作（catalog 没给秒数或 ≤2 秒）在游戏里一闪就完，
           既没有 doing、也不会有画面——排进队列就变成「每几秒翻一页」的空转。
           这种根本不该算一步。 */
        /* 2026-11-13 02:08（飞书门房·查同类问题时揪出来的）：游戏**没给秒数** ≠ 瞬时。
           catalog 里开灯/关灯/灯的模式（xj_lamp.on/off/auto）没有 seconds，被判成「一闪就完」
           整步丢掉——于是「睡觉前关灯」「醒来开灯」从 01:36 定下这条规矩起一次都没真派过。
           现在只有游戏明确给了 ≤2 秒的才算瞬时；没给秒数的按「状态类动作」放进来，
           分钟 0、执行器下发即结（cabin-decide-loop 的 useIsInstant 也是 ≤2 秒，不会翻页空转）。 */
        /* 2026-11-14 09:1x：餐厅的 order/cook/eat 在本地 catalog 里标 1 秒，其实是桥的异步任务
           （真实 3/8 秒，会回 taskId 和 doing）——被当成「瞬时」整步丢掉，于是队列里永远只有
           go restaurant，人到了却没人点菜。餐厅这组高级协议豁免这条。 */
        if (!isSleepy && s.object !== 'restaurant' && use.seconds !== undefined && use.seconds !== null && Number(use.seconds) <= 2) { drop(raw, '瞬时动作（游戏里一闪就完），不算一步'); continue }
        /* 2026-11-12 21:2x 主人：「别限制死时间啊，除了那种睡觉」。
           除睡觉外，时长不定（也不听模型写的数）：一步什么时候完，看游戏里她演完没有。
           顺序执行，不是定时。 */
        /* 2026-11-12 21:2x：餐厅这几条是「高级协议」，包里没菜/包满了游戏会直接拒，
           排进去只会白烧一步。这里先挡一道，省得她站在餐厅反复点。 */
        /* 2026-11-12 21:4x：带菜的行（点菜/做菜/端上桌）先核这道菜在不在当天菜单里、钱够不够。
           菜单是游戏自己的 menu.json，价格/饱腹都是游戏的数。 */
        let dishPrice = 0
        if (s.object === 'restaurant' && s.use === 'eat' && !s.item && restaurantDish) s.item = restaurantDish
        if (s.object === 'restaurant' && s.item && ['order', 'cook', 'eat'].includes(s.use)) {
          const menu = readJson(join(cabin, 'game', 'assets', 'restaurant', 'menu.json'), null)
          const dish = ((menu && menu.dishes) || []).find((d) => d && (d.id === s.item || d.name === s.item))
          if (!dish) { drop(raw, '菜单里没有这道菜：' + s.item); continue }
          s.item = dish.id
          dishPrice = Number(dish.price || 0)
          if (s.use === 'order' && dishPrice > money) { drop(raw, '零花钱不够点' + dish.name); continue }
        } else if (s.object === 'xj_notes' && s.use === 'write_diary') {
          if (!s.item?.trim() || s.item.length > 2000) { drop(raw, '写日记需要 1–2000 字的正文'); continue }
          s.text = s.item
          delete s.item
        } else if (s.item && ((s.object.startsWith('arcade_') || s.object === 'home_chess') && ['play', 'play_gomoku'].includes(s.use))) {
          s.mode = s.item
          delete s.item
        } else if (s.item && s.object !== 'restaurant') {
          delete s.item   // 其他物件没有「带什么」这回事
        }
        if (s.object === 'restaurant' && s.use === 'eat' && !(hasRestaurantOrder && (!s.item || s.item === restaurantDish)) && !bag.some(b => s.item ? b?.id === s.item : /^restaurant-/.test(String(b?.id || '')))) {
          drop(raw, '背包里没有餐厅的菜（先 order/cook，或者直接 eat 背包里那份）'); continue
        }
        if (s.object === 'restaurant' && ['order', 'cook'].includes(s.use)) {
          if (usedSlots >= slots) { drop(raw, '背包满了，先吃掉/喝掉一份再点菜'); continue }
          if (meta.native && !s.item) { drop(raw, '请指定菜品编号'); continue }
          if (s.use === 'order') money -= dishPrice
          restaurantDish = s.item || ''
          hasRestaurantOrder = true
          usedSlots++
        }
        if (isSleepy) s.minutes = s.minutesExplicit ? Number(s.minutes) : (Number(use.seconds) || 40)
        else {
          s.minutes = 0
          s.raw = String(s.raw || '').replace(/\s+\d{1,3}(?:m|min|分钟|分)?$/i, '').trim()
        }
      } else if (s.verb === 'buy') {
        const p = productOf(s.item)
        if (!p) { drop(raw, '货架上没有：' + s.item); continue }
        const price = Number(st.shopPrices?.[p.id] ?? p.price)
        if (meta.stats && (usedSlots >= slots || (Number.isFinite(st.money) && price > money))) {
          drop(raw, usedSlots >= slots ? '背包满了，先腾出一格再买' : '零花钱不够买' + p.name); continue
        }
        if (bagIds.has(p.id)) { drop(raw, '背包里已经有 ' + (p.name || p.id) + '，先吃掉/喝掉，别重复买'); continue }
        s.item = p.id; s.raw = 'buy ' + (p.name || p.id)
        if (meta.stats) money -= price || 0
        ordered.add(String(p.id))
        usedSlots++
      } else if (s.verb === 'eat') {
        /* 2026-11-12 21:0x 主人：「背包里面有吃的优先吃掉」——以前只认 catalog.products（小卖部的货），
           餐厅菜单做的菜（restaurant-fried-rice 之类）不在里面，永远被丢成「货架上没有」，
           人饿着、包里有饭却吃不上。现在按背包里的 id / 中文名都认。 */
        const hit = bag.find((b) => b && (String(b.id) === s.item || String(b.name) === s.item))
        const p = productOf(s.item)
        const id = (p && p.id) || (hit && hit.id)
        if (!id || (!bagIds.has(String(id)) && !ordered.has(String(id)))) { drop(raw, '背包里没有 ' + s.item + '，吃不了'); continue }
        ordered.delete(String(id))
        usedSlots = Math.max(0, usedSlots - 1)
        s.item = String(id)
        s.raw = 'eat ' + ((hit && hit.name) || (p && p.name) || s.item)
        s.minutes = 0
      }
      kept.push(s)
    }
    return { kept, dropped }
  }

  /** 已经解析/校验过的 step 直接接在尾巴后面（append）。 */
  function enqueueSteps(steps = [], meta = {}) {
    const rows = steps.filter(Boolean).map((s) => ({ ...s, status: 'pending', by: s.by || meta.by || 'cabin', queuedAt: s.queuedAt || nowIso() }))
    return withLock(() => {
      const q = load()
      if (meta.planOnly) {
        const active = [q.running, ...q.pending].filter(Boolean)
        if (active.some(row => row.decisionId || /^(hungry|thirsty|night-routine|local:rest|local:earn)/.test(row.via || '')) ||
            (typeof meta.accept === 'function' && !meta.accept(q))) {
          return { added: 0, rows: [], dropped: rows.map(row => ({ raw: row.raw, why: '等待模型时已有优先安排，本次没有入队' })) }
        }
      }
      if (!rows.length) return { added: 0, rows: [], dropped: [], depth: q.pending.length + Number(Boolean(q.running)) }
      q.pending.push(...rows)
      if (!q.by) q.by = String(meta.by || 'cabin')
      save(q)
      return { added: rows.length, rows, dropped: [], depth: q.pending.length + (q.running ? 1 : 0) }
    })
  }

  /** 原样动作串：先校验、再追加到没走完的尾巴后面。 */
  function enqueue(raws, meta = {}) {
    const { kept, dropped } = validate(raws, meta)
    const r = enqueueSteps(kept, meta)
    return { ...r, dropped }
  }

  /** 插队首：身体的事（饿/渴/该睡）比排好的玩重要。
      2026-11-14 08:5x：她饱腹 0 还在电玩城下棋——旧的 enqueue 只会排到队尾，
      模型每 4 分钟又补一个玩的动作，吃饭永远轮不到。 */
  function enqueueFront(raws, meta = {}) {
    const { kept, dropped } = validate(raws, meta)
    const rows = kept.map((s, i) => ({ ...s, status: 'pending', by: s.by || meta.by || 'cabin',
      queuedAt: s.queuedAt || nowIso(), ...(meta.bodyPlan ? { groupId: kept[0].id, planIndex: i } : {}) }))
    if (meta.bodyPlan && dropped.length) return { added: 0, dropped }
    return withLock(() => {
      const q = load()
      const have = new Set(q.pending.map(s => s.raw))
      const add = rows.filter(s => !have.has(s.raw) || (meta.bodyPlan && s.verb === 'go'))
      if (add.length && (!meta.bodyPlan || add.length === rows.length)) {
        q.pending = [...add, ...q.pending]
        save(q)
        return { added: add.length, dropped, depth: q.pending.length + Number(Boolean(q.running)) }
      }
      return { added: 0, dropped, depth: q.pending.length + Number(Boolean(q.running)) }
    })
  }

  /** 取下一条（pending → running）。 */
  function takeNext() {
    return withLock(() => {
      const q = load()
      if (q.running || !q.pending.length) return q.running || null
      const s = q.pending.shift()
      s.status = 'running'
      s.startedAt = nowIso()
      q.running = s
      save(q)
      return s
    })
  }

  /** 把手上这条**原样放回队首**：没真派出去（桥那拍没连上 / 请求超时）时用。
      不算失败、不进 recent、「派过几次」也不加——它不是她的错，是线路的事。
      2026-11-12 19:2x 主人「动作链跟人物实际运行对不上」：以前 ws 断 4 秒就白烧掉一步。 */
  function release() {
    return withLock(() => {
      const q = load()
      if (!q.running) return null
      const s = q.running
      delete s.status
      delete s.startedAt
      q.running = null
      q.pending = [s, ...q.pending]
      save(q)
      return s
    })
  }

  function recordOutcome(q, step, status, result) {
    const row = { ...step, status, doneAt: nowIso(), result: String(result).slice(0, 300) }
    q.recent = [...q.recent, row].slice(-RECENT_KEEP)
    if (row.decisionId) {
      const { id, raw, decisionId, doneAt, taskId } = row
      q.outcomes = [...q.outcomes, { id, raw, decisionId, status, doneAt, taskId, result: row.result }].slice(-OUTCOMES_KEEP)
    }
    return row
  }

  /** Only the failed pack is blocked. Later packs still get a live scene check. */
  function finish(result = 'ok', state = 'done') {
    return withLock(() => {
      const q = load()
      if (!q.running) return null
      const status = typeof state === 'boolean' ? (state ? 'done' : 'failed') : state
      const row = recordOutcome(q, q.running, status, result)
      q.running = null
      if (row.groupId && !['done', 'satisfied'].includes(status)) {
        q.pending = q.pending.filter(step => {
          if (step.groupId !== row.groupId) return true
          recordOutcome(q, step, 'skipped', '前一步未完成：' + row.raw)
          return false
        })
      }
      save(q)
      return row
    })
  }

  /** 给手上这条补字段（2026-11-14 13:2x：执行器拿到 1.1 的任务回执 id 要落盘，
      不然下一拍重新 load 就当成没派过）。带锁，别和生成进程的入队互相盖。 */
  function patchRunning(patch = {}) {
    return withLock(() => {
      const q = load()
      if (!q.running) return null
      Object.assign(q.running, patch)
      save(q)
      return q.running
    })
  }

  function pendingCount() {
    const q = load()
    return q.pending.length + (q.running ? 1 : 0)
  }

  function removePending(match, result = '执行条件已变化') {
    return withLock(() => {
      const q = load()
      const removed = q.pending.filter(match)
      if (!removed.length) return 0
      const ids = new Set(removed.map(s => s.id))
      // If an earlier prerequisite is removed, the remaining steps in that pack cannot run.
      const following = s => removed.some(r => r.groupId && r.groupId === s.groupId && s.planIndex > r.planIndex)
      q.pending = q.pending.filter(s => {
        if (!ids.has(s.id) && !following(s)) return true
        if (s.decisionId) recordOutcome(q, s, 'skipped', result)
        return false
      })
      save(q)
      return removed.length
    })
  }

  function updatePending(update) {
    return withLock(() => {
      const q = load()
      const next = update(q.pending)
      if (next) { q.pending = next; save(q) }
      return q
    })
  }

  function digest() {
    const q = load()
    return {
      at: q.at,
      by: q.by,
      pending: q.pending,
      running: q.running,
      recent: q.recent,
      outcomes: q.outcomes,
      counts: { pending: q.pending.length, running: q.running ? 1 : 0, done: q.recent.filter((s) => s.status === 'done').length },
    }
  }

  return { FILE, load, save, validate, enqueue, enqueueFront, enqueueSteps, takeNext, release, finish, patchRunning, pendingCount, digest, catalog, removePending, updatePending }
}
