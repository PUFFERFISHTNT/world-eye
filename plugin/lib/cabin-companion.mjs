const outcomes = { won: '汐赢了', lost: '你赢了', draw: '你们打成平局' }
const livedOutcomes = { won: '我赢了', lost: '你赢了', draw: '我们打成平局' }

// Only rows from the game's durable match ledger reach the console and diary.
export function sharedMatchRows(matches) {
  const seen = new Set()
  return (Array.isArray(matches) ? matches : []).flatMap(m => {
    if (!m?.id || seen.has(m.id) || !m.name || !Object.hasOwn(outcomes, m.residentResult) ||
        !Object.hasOwn(outcomes, m.playerResult) || !Number.isFinite(m.at)) return []
    seen.add(m.id)
    const points = m.score > 0 && m.kind === 'snake' ? ' · ' + m.score + ' 分' : ''
    return [{ id:'cabin-match:' + m.id, matchId:m.id, at:m.at, doneAt:m.at, status:'done',
      label:'和你' + (m.remote ? '远程' : '') + '玩' + m.name,
      scene:m.remote ? '' : m.scene || 'world-arcade', result:outcomes[m.residentResult] + points,
      livedResult:livedOutcomes[m.residentResult] + points,
      residentResult:m.residentResult, moodEvent:m.moodEvent === true }]
  })
}
