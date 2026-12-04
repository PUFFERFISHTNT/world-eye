const clean = (text, n) => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, n) : ''

export function cabinExperienceNote(event) {
  const place = clean(event?.place, 30)
  const label = clean(event?.label, 54).replace(/^去(?=给|陪|喂|收|买|钓)/, '')
  const detail = clean(event?.detail, 66)
  if (!label) return detail
  return `${place && !label.includes(place) && !detail.includes(place) ? place + ' · ' : ''}${label}${detail && !label.includes(detail) && !detail.includes(label) ? '：' + detail : ''}`
}

export function cabinMoodCause(status, previous, delta, now = Date.now()) {
  if (Math.abs(delta) < 4) return null
  const evidence = status.moodEvidence
  // A legacy bridge did not report a source. Never reuse thirst or the current activity as a cause.
  if (!evidence) return { kind: delta > 0 ? 'joy' : 'disappointed', note: '游戏内心情读数变化，未报告具体事件' }
  const at = evidence.feelingAt
  // Native joy drifts back to baseline while offline. Its timestamp only advances on a game write.
  if (!(at > (previous.gameFeelingAt || 0) && now - at >= -5000 && now - at < 3 * 60_000)) return null
  const action = (evidence.actions || []).findLast(e => Math.abs(e.at - at) <= 12_000)
  const note = cabinExperienceNote(action) || clean(evidence.feelingDetail, 116)
  if (!note) return null
  const activity = `${action?.kind || ''} ${action?.use || ''} ${note}`
  const kind = delta < 0 ? (/累|困|tired/.test(note) ? 'tired' : 'disappointed')
    : /泡澡|泡脚|歇一歇|soak|foot_bath|nap|sleep/.test(activity) ? 'warm'
    : /收成|收获|收割|餐厅|做饭|吃|cook|meal|harvest|sow/.test(activity) ? 'eat'
    : 'joy'
  return { kind, note }
}
