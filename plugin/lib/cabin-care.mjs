// The game owns payments and receipts. These choices only decide what to attempt.
export const REST_SOURCE = 'local:rest'
export const EARN_SOURCE = 'local:earn'
export const LOW_ENERGY = 25
export const LOW_CASH = 5
export const waterStep = row => row?.item === 'water' || /^thirsty/.test(row?.via || '') || /\bwater\b|水|茶|汽水|奶/.test(row?.raw || '')

export function supplyPlan({ stats, products, dishes, scene, thirsty, hungry }) {
  const bag = Array.isArray(stats.bag) ? stats.bag : []
  const drink = bag.find(b => b?.kind === 'drink')
  const food = bag.find(b => b?.kind === 'eat' || /^restaurant-/.test(b?.id || ''))
  const use = b => 'eat ' + (b.id || b.name)
  const drinking = thirsty && drink ? [use(drink)] : []
  const eating = hungry && food ? [scene === 'world-restaurant' && food.id?.startsWith('restaurant-')
    ? 'use restaurant eat ' + food.id : use(food)] : []
  const urgentDrink = stats.hydration < 30
  if (urgentDrink && drinking.length) return { via:'thirsty', steps:drinking }
  if (eating.length) return { via:'hungry', steps:eating }
  if (drinking.length) return { via:'thirsty', steps:drinking }
  const used = bag.reduce((n,b) => n + (Number(b?.count) || 1), 0)
  const slots = Number(stats.bagSlots) || 12
  const affordable = p => Number.isFinite(p.price) && Number.isFinite(stats.money) && p.price <= stats.money
  const byValue = (a,b) => (b.satiety || 0) / Math.max(1,b.price) - (a.satiety || 0) / Math.max(1,a.price)
  const water = thirsty && used < slots ? products.filter(p => p.kind === 'drink' && affordable(p))
      .sort((a,b) => a.price - b.price || Number(b.id === 'water') - Number(a.id === 'water'))[0] : null
  const drinkPlan = water ? { via:'thirsty', steps:['buy '+water.id,'eat '+water.id] } : null
  if (drinkPlan && (urgentDrink || !(hungry && stats.satiety < 20))) return drinkPlan
  if (hungry && (used < slots || drink)) {
    const dish = dishes.filter(affordable).sort(byValue)[0]
    const snack = products.filter(p => p.kind === 'eat' && affordable(p)).sort(byValue)[0]
    const meal = dish ? ['use restaurant order '+dish.id, 'use restaurant eat '+dish.id]
      : snack ? ['buy '+snack.id,'eat '+snack.id] : []
    if (meal.length) return { via:'hungry', steps: used >= slots ? [use(drink), ...meal] : meal }
  }
  return drinkPlan
}

export function careChoices({ stats, game, queue, catchSale, night, now = Date.now() }) {
  if (game.paused || game.player?.mode !== 'observe' || game.doing || queue.running ||
      game.processes?.some(p => p.kind === 'body' && ['queued','running'].includes(p.status))) return null
  const recent = (raw, via, span) => queue.recent?.some(r => r.raw === raw && r.via === via &&
    now - Date.parse(r.doneAt) < span(r.status))
  if (queue.pending?.some(s => /^(hungry|thirsty|night-routine|local:rest|local:earn)/.test(s.via || ''))) return null
  if (Number.isFinite(stats.energy) && stats.energy < LOW_ENERGY) {
    const home = 'use whale_bed rest'
    const stays = {
      'qingxi-village':'use qx_plaza foot_bath',
      'qianxia-park':'use bench sit_bench',
      'world-onsen':'use onsen_bench rest',
    }
    const first = stays[game.position?.scene]
    const choices = first ? [first, home] : [home]
    return { via:REST_SOURCE, choices:choices.filter(raw =>
      !recent(raw, REST_SOURCE, status => status === 'done' ? 0 : 5*60_000)) }
  }
  if (night || !Number.isFinite(stats.money) || stats.money >= LOW_CASH) return null
  const sell = 'use qx_seed_counter sell recent_catch'
  const fish = 'use qx_plaza river_fish'
  const work = 'use xj_computer type'
  const inVillage = game.position?.scene === 'qingxi-village'
  const wet = Boolean(game.weather?.raining || game.weather?.rain)
  const cool = status => status === 'done' ? 2*60_000 : 5*60_000
  // Stay close to home unless already in the village. A failed fishing trip falls back to work.
  const choices = inVillage && catchSale?.price > 0 ? [sell, work]
    : inVillage && !wet && stats.energy >= 38 && !recent(sell,EARN_SOURCE,cool) ? [fish, work] : [work]
  return { via:EARN_SOURCE, choices:choices.filter(raw => !recent(raw,EARN_SOURCE,cool)) }
}
