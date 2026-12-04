import assert from 'node:assert/strict'
import { test } from 'node:test'
import { careChoices, supplyPlan, waterStep } from '../../lib/cabin-care.mjs'

const game = { player:{mode:'observe'}, position:{scene:'qingxi-village'} }
const queue = { pending:[{ raw:'use qx_plaza festival_dance', decisionId:'old' }], recent:[] }
const planned = (stats, other = {}) => careChoices({ stats, game, queue, ...other })

test('low energy rests ahead of an old plan; player activity and active tasks are respected', () => {
  assert.deepEqual(planned({energy:1,money:0}), {via:'local:rest', choices:['use qx_plaza foot_bath','use whale_bed rest']})
  assert.equal(planned({energy:1}, {game:{...game, player:{mode:'player'}}}), null)
  assert.equal(planned({energy:1}, {game:{...game, doing:{id:'shared game'}}}), null)
  assert.equal(planned({energy:1}, {queue:{...queue, running:{raw:'sell'}}}), null)
  const failed = {raw:'use qx_plaza foot_bath', via:'local:rest', status:'failed', doneAt:new Date().toISOString()}
  assert.deepEqual(planned({energy:10}, {queue:{...queue,recent:[failed]}}).choices, ['use whale_bed rest'])
})

test('at low funds use the confirmed personal catch; fall back to work when fishing is unavailable', () => {
  assert.deepEqual(planned({energy:80,money:0}, {catchSale:{price:9}}).choices,
    ['use qx_seed_counter sell recent_catch','use xj_computer type'])
  assert.deepEqual(planned({energy:80,money:0}).choices, ['use qx_plaza river_fish','use xj_computer type'])
  assert.deepEqual(planned({energy:80,money:0}, {game:{...game,weather:{raining:true}}}).choices, ['use xj_computer type'])
  assert.equal(planned({energy:80,money:0}, {night:true}), null)
})

test('zero balance does not schedule a checkout; food or drink on hand still works', () => {
  const input = { stats:{money:0,satiety:10,hydration:8,bag:[]}, products:[{id:'water',kind:'drink',price:2}],
    dishes:[{id:'restaurant-white-rice',price:2,satiety:15}], thirsty:true, hungry:true }
  assert.equal(supplyPlan(input), null)
  const stats = {...input.stats, bag:[{id:'water',kind:'drink',count:1},{id:'restaurant-white-rice',count:1}]}
  assert.deepEqual(supplyPlan({...input, stats}), {via:'thirsty', steps:['eat water']})
  assert.deepEqual(supplyPlan({...input, stats, thirsty:false}), {via:'hungry', steps:['eat restaurant-white-rice']})
  assert.ok(waterStep({raw:'buy water'}))
  assert.ok(waterStep({raw:'buy iced_plum',via:'thirsty'}))
})
