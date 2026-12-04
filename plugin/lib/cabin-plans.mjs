// Compile choices against what the game can actually execute this turn.
export const diaryPlaceholder = /^use xj_notes write_diary$/

export function preparePack(queue, item, meta, diary = '') {
  const raws = (item.steps?.length ? item.steps : [item.raw]).map(raw =>
    diaryPlaceholder.test(raw) ? raw + ' ' + (diary || '待填写') : raw)
  const result = queue.validate(raws, meta)
  if (result.dropped.length || result.kept.length === 0) return { rows: [], dropped: result.dropped }
  return { rows: result.kept, dropped: [] }
}

export function compilePlan({ queue, items, scene, meta, decisionId, diary, active = [] }) {
  const rows = [], dropped = [], groups = []
  const signature = s => [s.verb, s.scene, s.zone, s.object, s.use, s.item].join('|')
  const seen = new Set(active.filter(s => s.verb !== 'go').map(signature))
  const places = new Map((queue.catalog().spaces || []).map(s => [s.id, s.scene]))
  const origins = new Map((queue.catalog().objects || []).map(o => [o.id, places.get(o.space)]))
  let at = scene, diaryUsed = false, inventoryPack = false
  for (const [i, item] of items.entries()) {
    const writesDiary = (item.steps || []).some(raw => diaryPlaceholder.test(raw))
    const fail = why => dropped.push({ raw: item.raw, why })
    if (writesDiary && (!diary || diaryUsed)) { fail('这项需要一段日记正文'); continue }
    const p = preparePack(queue, item, meta, diary)
    if (!p.rows.length) { dropped.push(...p.dropped); continue }
    if (p.rows.some(step => step.verb === 'stop')) { fail('停止操作不属于自主活动'); continue }
    if (p.rows.some(step => step.verb !== 'go' && seen.has(signature(step)))) {
      fail('跟已经在做或本次已选的动作重复'); continue
    }
    const changesInventory = p.rows.some(s => s.verb === 'buy' || s.verb === 'eat' ||
      (s.object === 'restaurant' && ['order', 'cook', 'eat'].includes(s.use)) ||
      ['buy','buy_young','tea_break','adopt_pet','sell','sell_animal'].includes(s.farmAction))
    // Both packs were checked against the same wallet/bag. Each pack can have
    // its own buy-eat chain, but a second one should decide from the new state.
    if (changesInventory && inventoryPack) { fail('下一份购物或餐饮安排等背包和零钱更新后再选'); continue }
    let next = at, incompatible = false
    const group = String(item.label || '').slice(0, 48)
    const local = []
    for (const step of p.rows) {
      const expectedScene = step.verb === 'buy' ? places.get('shop') : origins.get(step.object)
      // Native farm actions include their own travel to Qingxi.
      if (step.verb === 'go') {
        if (next === step.scene && !step.zone) continue
        next = step.scene
      } else if (step.farmAction) {
        next = expectedScene || next
      } else if (expectedScene && next && expectedScene !== next) {
        incompatible = true; break
      }
      local.push({ ...step, group, decisionId, groupId: decisionId + ':' + i,
        planIndex: rows.length + local.length, expectedScene: step.farmAction || step.verb === 'go' ? undefined : expectedScene })
    }
    if (incompatible) { fail('和前面的安排地点接不上'); continue }
    if (!local.length) { fail('已经在目的地'); continue }
    if (writesDiary) diaryUsed = true
    if (changesInventory) inventoryPack = true
    for (const step of local) if (step.verb !== 'go') seen.add(signature(step))
    rows.push(...local); groups.push(group); at = next
  }
  return { rows, dropped, groups }
}

export function decisionProgress(decision, rows) {
  const steps = (decision.kept || []).map(step => {
    const live = rows.get(step.id)
    const matches = live?.decisionId === decision.id
    return { ...step, status: matches ? live.status : 'unverified', result: matches ? live.result : undefined }
  })
  const status = !steps.length ? 'unqueued'
    : steps.some(s => ['pending', 'running'].includes(s.status)) ? (steps.some(s => s.status !== 'pending') ? 'active' : 'pending')
    : steps.every(s => ['done', 'satisfied'].includes(s.status)) ? 'done'
    : steps.some(s => s.status === 'unverified' || s.status === 'unknown') ? 'unknown'
    : steps.some(s => s.status === 'done' || s.status === 'satisfied') ? 'partial' : 'stopped'
  return { status, steps }
}
