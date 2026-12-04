import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createCabinQueue } from '../../lib/cabin-queue.mjs'
import { compilePlan, decisionProgress } from '../../lib/cabin-plans.mjs'
import { DECISION_MIN_MS, modelDecisionDue, scheduledMealDue } from '../../lib/cabin-strategy.mjs'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'cabin-plans-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const put = (file, data) => {
    const path = join(home, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(data))
  }
  const cabin = 'projects/pixel-house/cabin-src'
  const object = (id, space, uses) => ({ id, space, uses: uses.map(id => ({ id, seconds: 5 })) })
  put(cabin + '/bridge/catalog.json', { wallet: { bagSlots: 2 }, spaces: [
    { id:'restaurant', scene:'world-restaurant' }, { id:'xjhome', scene:'xiaojingyu-home' }, { id:'park', scene:'qianxia-park' },
  ], objects: [object('restaurant', 'restaurant', ['order','eat']), object('xj_notes','xjhome',['write_diary','read_diary']),
    object('home_chess_xjhome','xjhome',['play','play_gomoku']), object('bench','park',['sit_bench'])] })
  put(cabin + '/game/assets/restaurant/menu.json', { dishes: [{ id:'restaurant-rice', price:2 }, { id:'restaurant-soup', price:3 }] })
  // The saved snapshot is deliberately stale; the decision uses live state.
  put('state/world-stats.json', { money:100, bag:[] })
  return createCabinQueue(home)
}
const home = 'xiaojingyu-home'
const dinner = { raw:'pack:rice', label:'吃饭', steps:['go restaurant','use restaurant order restaurant-rice','use restaurant eat'] }
const diary = { raw:'pack:diary', label:'写日记', steps:['use xj_notes write_diary'] }
const book = { raw:'use xj_notes read_diary', label:'读日记' }
const opts = { decisionId:'decision-a', scene:home, meta:{ native:true, stats:{ money:6, bag:[{ id:'restaurant-soup', count:1 }] } } }

test('an optional meal uses the last confirmed meal, including just before the usual window', () => {
  const now = new Date(2026, 10, 29, 11, 3)
  assert.equal(scheduledMealDue(72, 0, now), true)
  assert.equal(scheduledMealDue(72, new Date(2026, 10, 29, 10, 28), now), true)
  assert.equal(scheduledMealDue(72, new Date(2026, 10, 29, 10, 57), now), false)
  assert.equal(scheduledMealDue(72, now, new Date(2026, 10, 29, 12, 59)), false)
  assert.equal(scheduledMealDue(72, now, new Date(2026, 10, 29, 17, 3)), true)
  assert.equal(scheduledMealDue(72, 0, new Date(2026, 10, 29, 15, 3)), false)
  assert.equal(scheduledMealDue(75, 0, now), false)
})

test('avoid paid policy while actions or player have priority; cooldown survives a restart', () => {
  const now = Date.now(), game = { connected:true, player:{mode:'observe'} }
  const due = p => modelDecisionDue({ now, game, queue:{pending:[]}, ...p })
  assert.equal(due({lastAt:new Date(now - DECISION_MIN_MS + 1).toISOString()}), false)
  assert.equal(due({lastAt:new Date(now - DECISION_MIN_MS).toISOString()}), true)
  for (const p of [
    { queue:{pending:[{decisionId:'p'}]} }, { queue:{running:{decisionId:'p'}} },
    { queue:{running:{via:'night-routine'}} }, { queue:{running:{via:'hungry'}} },
    { game:{connected:false} }, { game:{...game, paused:true} },
    { game:{...game, player:{mode:'player'}} }, { game:{...game, doing:{id:'shared'}} },
    { game:{...game, processes:[{id:'p', kind:'body', status:'queued'}]} },
  ]) assert.equal(due(p), false)
  assert.equal(due({queue:{running:{id:'local', processId:'p'}}, game:{...game, doing:{id:'task'}}}), true)
})

test('full live bag, unaffordable purchases, and solo home chess never become choices; dinner names the dish', t => {
  const queue = fixture(t)
  const plan = compilePlan({ ...opts, queue, items:[dinner, book] })
  assert.equal(plan.rows.length, 3)
  assert.equal(plan.rows.at(-1).item, 'restaurant-rice')
  assert.match(plan.dropped[0].why, /地点/)
  for (const stats of [{ money:6, bag:[{id:'restaurant-soup',count:2}] }, {money:1, bag:[]}]) {
    const invalid = compilePlan({ ...opts, queue, items:[dinner], meta:{native:true,stats} })
    assert.equal(invalid.rows.length, 0)
    assert.equal(invalid.dropped.length > 0, true)
  }
  assert.equal(queue.validate(['use home_chess_xjhome play'], { native:true }).kept.length, 0)
  const composition = compilePlan({ ...opts, queue, items:[book, book, dinner] })
  assert.equal(composition.dropped.length, 1)
  assert.equal(composition.rows.length, 4)
})

test('diary is a real save with supplied text; invalid choice does not invent an entry', t => {
  const queue = fixture(t)
  assert.equal(compilePlan({ ...opts, queue, items:[diary] }).rows.length, 0)
  const plan = compilePlan({ ...opts, queue, items:[diary], diary:'想在窗边多坐一会儿。' })
  assert.equal(plan.rows[0].text, '想在窗边多坐一会儿。')
})

test('failed prerequisite skips only its pack, and persisted IDs distinguish done, skipped and unknown', t => {
  const queue = fixture(t)
  const plan = compilePlan({ ...opts, queue, items:[book, dinner] })
  const decision = { id:opts.decisionId, kept:plan.rows }
  const progress = () => {
    const { pending, running, outcomes } = queue.load()
    return decisionProgress(decision, new Map([...outcomes, ...pending, running].filter(Boolean).map(s => [s.id, s])))
  }
  assert.equal(queue.enqueueSteps(plan.rows, { planOnly:true }).added, 4)
  assert.equal(queue.enqueueSteps(plan.rows, { planOnly:true }).added, 0)
  assert.equal(progress().status, 'pending')
  queue.takeNext()
  assert.equal(progress().status, 'active')
  queue.patchRunning({ taskId:'read-task' })
  queue.finish('读过了')
  queue.takeNext()
  queue.finish('到了餐厅')
  queue.takeNext()
  queue.finish('点餐被拒', 'failed')
  assert.deepEqual(progress().steps.map(s => s.status), ['done','done','failed','skipped'])
  assert.equal(progress().status, 'partial')
  assert.equal(queue.load().outcomes[0].taskId, 'read-task')
  assert.equal(queue.takeNext(), null)
  assert.equal(decisionProgress(decision, new Map([[plan.rows[0].id, {decisionId:'another',status:'done'}]])).status, 'unknown')
})

test('missing receipt blocks a paid continuation without replay; unrelated activity is untouched', t => {
  const queue = fixture(t)
  const plan = compilePlan({ ...opts, queue, items:[dinner] })
  queue.enqueueSteps(plan.rows)
  queue.enqueue(['use xj_notes read_diary'],{by:'human'})
  queue.takeNext()
  queue.finish('移动结果未知', 'unknown')
  assert.deepEqual(queue.load().outcomes.map(s => s.status), ['unknown','skipped','skipped'])
  assert.equal(queue.takeNext().by, 'human')
})
