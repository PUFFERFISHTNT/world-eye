export const routeKey = ({ provider, model } = {}) => provider && model ? `${provider}/${model}` : ''

export function upstreamFailure(error) {
  const status = Number(error?.status ?? error?.statusCode)
  const code = String(error?.code || '').toUpperCase()
  const message = String(error?.message || '')
  if (status === 402 || /^(?:QUOTA|INSUFFICIENT_(?:BALANCE|QUOTA|CREDITS))$/.test(code)
    || /\b(?:HTTP[ /:]+402|insufficient[_ -]+(?:user[_ -]+)?(?:balance|quota|credits)|not enough quota)\b/i.test(message)) return 'quota'
  if (status === 401 || /^(?:AUTH|AUTHENTICATION|INVALID_API_KEY|INVALID_CREDENTIAL|UNAUTHORIZED|NO_ADAPTER|NO_CREDENTIALS)$/.test(code)) return 'credentials'
  if (status === 429 || /\b(?:429|RATE_LIMIT)\b/i.test(`${code} ${message}`)) return 'rate-limit'
  if ((status >= 500 && status < 600) || /\b50\d\b/.test(message)) return 'server'
  return 'transient'
}

// All state here belongs to one original session. New shifts retain their
// configured order and existing primary re-probe rules.
export function recoveryRoutes(list, { primaryProbeAt = 0 } = {}) {
  const routes = list.length ? list : [{ provider: 'deepseek-official', model: 'deepseek-flash' }]
  const failures = new Map()
  const blocked = new Set()
  return {
    failed(index, outcome, now) {
      const route = routes[index]
      if (outcome.failure === 'quota' || outcome.failure === 'credentials') {
        blocked.add(route.provider)
        return
      }
      const key = routeKey(route)
      const prior = failures.get(key)
      const lost = outcome.kind === 'lost-call'
      const tries = (prior?.tries || 0) + 1
      const base = lost ? (routes.length === 1 ? 15_000 : 90_000) : outcome.failure === 'rate-limit' ? 15_000 : 5_000
      const readyAt = Math.max(prior?.readyAt || 0, now + Math.min(300_000, base * 2 ** (tries - 1)))
      failures.set(key, { readyAt, tries, lost: lost || Boolean(prior?.lost) })
    },
    next(previous, now) {
      const order = routes.map((route, i) => (previous + 1 + i) % routes.length)
        .filter((i) => !blocked.has(routes[i].provider))
      const status = (i) => failures.get(routeKey(routes[i]))
      const ready = order.filter((i) => (status(i)?.readyAt || 0) <= now)
      const eligible = now < primaryProbeAt && ready.some((i) => i !== 0) ? ready.filter((i) => i !== 0) : ready
      const index = eligible.find((i) => !status(i)) ?? eligible.find((i) => !status(i)?.lost) ?? eligible[0]
      if (index !== undefined) return { index }
      return order.length ? { wait: Math.min(...order.map((i) => status(i).readyAt - now)) } : {}
    },
  }
}
