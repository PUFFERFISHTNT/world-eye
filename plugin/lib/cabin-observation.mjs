import { createCabinClient } from './cabin-native.mjs'
import { sharedMatchRows } from './cabin-companion.mjs'

export const QINGXI = 'qingxi-village'

export async function observeCabin(home) {
  const client = createCabinClient(home)
  const context = await client.request('/v1/tool', { name: 'cabin_game_context', arguments: { observe: true } }, { timeout: 1750 })
  if (context.ok && context.live?.resident?.connected) return context.live
  // Older bridges can still supply the resident snapshot.
  if (!context.live && context.error?.startsWith('没有这个工具')) {
    const resident = await client.request('/v1/status', undefined, { timeout: 1000 })
    if (resident.ok && resident.connected) return { resident }
  }
  return null
}

export function observedStats(saved, live) {
  const r = live?.resident
  if (!r) return saved
  const feeling = Object.fromEntries(['satiety', 'hydration', 'energy', 'joy', 'calm', 'warmth']
    .flatMap(k => Number.isFinite(r.feeling?.[k]) ? [[k, r.feeling[k]]] : []))
  if (Number.isFinite(saved.joy)) feeling.joy = saved.joy
  return { ...saved, ...feeling, money: r.wallet ?? saved.money, bag: Array.isArray(r.bag) ? r.bag : saved.bag, shopPrices: r.shopPrices }
}

export function qingxiMenu({ live, scene, stats, night, hour, cat, queue = {}, now = Date.now() }) {
  if (live?.village !== true || !scene || (night && scene !== QINGXI)) return []
  // Weather and the active plan decide which outings are plausible. A farm
  // change is offered only against this turn's fresh, structured reading.
  const isAway = scene !== QINGXI
  const objects = Array.isArray(cat?.objects) ? cat.objects : []
  const entries = []
  const enabled = new Set(Array.isArray(live.behaviors) ? live.behaviors : [])
  const receipts = Array.isArray(live.receipts) ? live.receipts : []
  const queued = [...(queue.pending || []), queue.running].filter(Boolean)
  const wet = Boolean(live.resident?.weather?.raining || live.resident?.weather?.rain)
  const add = (id, object, use, label, { item = '', dusk = false, work = false } = {}) => {
    const spec = objects.find(o => o.id === object && o.space === 'qingxi')?.uses?.find(u => u.id === use && u.farmAction)
    if (!spec || !enabled.has(object + '.' + use) || (dusk && (hour < 19 || wet)) || (!work && isAway && wet)) return
    const raw = `use ${object} ${use}${item ? ' ' + item : ''}`
    if (queued.some(row => row.raw === raw || (row.object === object && row.use === use))) return
    if ((queue.recent || []).some(row => row.object === object && row.use === use &&
      (row.status === 'failed' || row.raw === raw) && now - Date.parse(row.doneAt) < (row.status === 'failed' ? 30 : 20) * 60_000)) return
    if (receipts.some(row => row.act === spec.farmAction && now - Number(row.at) < (row.ok === false ? 30 : work ? 0 : 45) * 60_000)) return
    entries.push({ raw: 'pack:' + id, kind: 'big', label: (isAway ? '清溪村 · ' : '') + label, steps: [raw],
      awayFrom: isAway ? scene : '', village: true, section: '清溪村 · 这会儿能做的事' })
  }
  const sale = live.care?.catchSale
  if (!night && sale?.price > 0)
    add('qingxi-sell-catch', 'qx_seed_counter', 'sell', `卖掉自己刚钓到的${sale.name}（¥${sale.price}）`, { item: 'recent_catch', work: true })
  const dry = live.care?.dry
  const empty = live.care?.empty
  if (live.farm && Number.isSafeInteger(empty) && empty >= 0)
    add(`qingxi-plant-${empty + 1}`, 'qx_fields', 'plant', `在第 ${empty + 1} 块空田播种`, { item: String(empty + 1), work: true })
  const ripe = live.care?.ripe
  if (live.farm && Number.isSafeInteger(ripe) && ripe >= 0)
    add(`qingxi-harvest-${ripe + 1}`, 'qx_fields', 'harvest', `收第 ${ripe + 1} 块成熟的田`, { item: String(ripe + 1), work: true })
  const clear = live.care?.clear
  if (live.farm && Number.isSafeInteger(clear) && clear >= 0)
    add(`qingxi-clear-${clear + 1}`, 'qx_fields', 'harvest', `清理第 ${clear + 1} 块田里的枯作物`, { item: String(clear + 1), work: true })
  if (live.farm && Number.isSafeInteger(dry) && dry >= 0)
    add(`qingxi-water-${dry + 1}`, 'qx_fields', 'water_plot', `给缺水的第 ${dry + 1} 块田浇水`, { item: String(dry + 1), work: true })
  if (!night && (stats.energy == null || stats.energy >= 25))
    add('qingxi-worker', 'qx_plaza', 'talk_worker', '在田边和团团聊会儿')
  if (!night && !wet) {
    add('qingxi-nursery', 'qx_seed_counter', 'water_seedlings', '去青芽种子店给窗边幼苗浇水')
    if (stats.energy >= 38) add('qingxi-fishing', 'qx_plaza', 'river_fish', '去清溪河边钓一条鱼')
    if (stats.energy >= 40 && live.care?.hasPond) add('qingxi-swim', 'qx_pasture', 'swim', '到农场水塘游一会儿')
  }
  if (!night && !isAway && stats.energy >= 38 && live.resident?.villageWeather?.snowCover >= 0.6) {
    const atPlaza = live.resident.position?.zone === 'qx_plaza'
    if (atPlaza || live.resident.position?.zone === 'qx_farm')
      add('qingxi-build-snowman', atPlaza ? 'qx_plaza' : 'qx_farm_board', 'build_snowman', '到附近厚雪地堆雪人')
  }
  add('qingxi-bench', 'qx_plaza', 'plaza_bench', '到广场坐一会儿')
  add('qingxi-dance', 'qx_plaza', 'festival_dance', '参加傍晚的篝火舞', { dusk: true })
  if (stats.energy < 65) {
    add('qingxi-footbath', 'qx_plaza', 'foot_bath', '到暖汤屋泡脚歇一歇')
    if (stats.money >= 2) add('qingxi-tea', 'qx_plaza', 'tea_break', '去小铃杂货买份茶点（¥2）')
  }
  if (live.care?.hasPond && !wet) {
    add('qingxi-pond', 'qx_pasture', 'watch_pond', '到自家鱼塘看看鱼')
    if (live.care.fishFeed) add('qingxi-pond-feed', 'qx_pasture', 'feed_fish', '到鱼塘给鱼喂饲料', { work: true })
    if (live.care.fishFry) add('qingxi-pond-fry', 'qx_pasture', 'stock_fry', '把背包里的鱼苗放入鱼塘', { work: true })
  }
  for (const pet of live.care?.pets || []) {
    const id = String(pet.id || '')
    if (!/^\d+$/.test(id) || pet.away) continue
    const name = String(pet.name || (pet.dog ? '小狗' : '小猫')).replace(/\s+/g, ' ').slice(0, 20)
    if (pet.feed) add('qingxi-feed-pet-' + id, 'qx_pets', 'feed_pet', `去喂${name}`, { item: id, work: true })
    if (!isAway && pet.awake && !pet.feed && !night)
      add('qingxi-inspect-pet-' + id, 'qx_pets', 'inspect_pet', `看看${name}巡田发现了什么`, { item: id })
    if (pet.dog && pet.anxious && !night && !wet) add('qingxi-walk-pet-' + id, 'qx_pets', 'walk_pet', `带${name}出去散步`, { item: id })
    else if (pet.awake && stats.energy >= 35) add('qingxi-play-pet-' + id, 'qx_pets', 'play_pet', `陪${name}玩一会儿`, { item: id })
  }
  return entries
}

export function observationLines(live) {
  const r = live?.resident
  if (!r) return []
  const clean = (s, n = 65) => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : ''
  const names = (xs, max) => Array.isArray(xs) ? xs.slice(0, max).map(x => clean(x?.text || x)).filter(Boolean) : []
  const farm = live.farm
  const p = live.player
  const player = !p || p.mode === 'unknown' ? '' : p.mode === 'observe'
    ? '玩家身体不在场（观察模式），不当作见面。'
    : !p.present ? '玩家正在切换场景，暂时看不到。' : p.sameScene
      ? `玩家和你在同一场景${p.nearby ? '、就在附近' : '，离你有一段距离'}${p.label ? '，' + clean(p.label) : '，没在做明显的动作'}。`
      : '玩家已进入小屋世界，目前没有和你同场。'
  const shared = sharedMatchRows(live.sharedGames).at(-1)
  const receipts = Array.isArray(live.receipts) ? live.receipts.filter(row => Date.now() - Number(row.at) < 4 * 3600_000).slice(-3) : []
  const sky = r.villageWeather
  const work = Array.isArray(r.recentFarmWork) ? r.recentFarmWork[0] : null
  return [
    player,
    shared ? `上次一起玩：${clean(shared.label)}（${clean(shared.result)}）。` : '',
    r.doing?.label ? `身体正在：${clean(r.doing.label)}` : '',
    r.environment?.note ? `周围：${clean(r.environment.note, 100)}` : '',
    names(r.wishes?.filter(w => !w.done), 2).length ? `惦记：${names(r.wishes.filter(w => !w.done), 2).join('；')}` : '',
    farm ? `清溪农场实况：${clean(farm.mapTitle)}；${farm.plotTotal ?? '?'} 块田，${farm.petsTotal ?? '?'} 只宠物；${clean(farm.todo, 100) || '没有明确的待办'}` : '',
    sky ? `清溪天气：${[sky.season, sky.condition, sky.light].map(x => clean(x)).filter(Boolean).join('，')}${Number.isFinite(sky.snowCover) ? `；积雪覆盖约 ${Math.round(sky.snowCover * 100)}%` : ''}。` : '',
    work?.completed > 0 ? `上次实际农活：${work.action === 'plant' ? '播种' : '收获或清理'} ${work.completed} 块；${clean(work.last)}` : '',
    live.care?.catchSale?.price > 0 ? `自己的近期河钓渔获可卖 ¥${live.care.catchSale.price}；可以只卖这一条。` : '',
    farm && names(farm.urgent, 2).length ? `清溪要紧事：${names(farm.urgent, 2).join('；')}` : '',
    live.village === true && !farm ? '清溪农场读数暂不可用，先不安排依赖田地状态的活。' : '',
    receipts.length ? `清溪最近实际结果：${receipts.map(x => (x.ok ? '完成 ' : '没做成 ') + (clean(x.text) || clean(x.act))).join('；')}` : '',
  ].filter(Boolean)
}

// Read-only knowledge: every installed behavior appears here, even when its
// action is not available this turn. Keep identifiers out of the choice menu.
export function behaviorGuide(cat, live) {
  const enabled = Array.isArray(live?.behaviors) ? new Set(live.behaviors) : null
  const groups = new Map((cat?.spaces || []).map(s => [s.id, { name: s.name || s.id, labels: [] }]))
  groups.set('any', { name: '随身', labels: [] })
  let count = 0
  for (const o of cat?.objects || []) {
    if (o.space === 'qingxi' && live?.village !== true) continue
    const group = groups.get(o.space)
    if (!group) continue
    const uses = (o.uses || []).filter(u => !enabled || enabled.has(o.id + '.' + u.id))
    if (!uses.length) continue
    count += uses.length
    const txt = s => String(s || '').replace(/\s+/g, ' ')
    group.labels.push(txt(o.name || o.id) + '（' + uses.map(u => {
      const label = txt(u.label || u.id)
      return label.split(/[，。：；（(]/)[0].slice(0, 22) || u.id
    }).join('、') + '）')
  }
  return { count, lines: [...groups.values()].filter(g => g.labels.length).map(g => g.name + '：' + g.labels.join('；')) }
}
