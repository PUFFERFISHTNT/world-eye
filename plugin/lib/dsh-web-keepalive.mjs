export const DSH_WEB_KEEPALIVE_INTERVAL_MS = 15_000

export function keepDshWebLoginAlive(probe, address, certificate, { intervalMs = DSH_WEB_KEEPALIVE_INTERVAL_MS } = {}) {
  if (typeof probe !== 'function') throw new TypeError('probe 必须是函数')
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new RangeError('intervalMs 必须是正整数')
  let stopped = false
  let checking = false
  const timer = setInterval(async () => {
    if (stopped || checking) return
    checking = true
    try {
      await probe(address, certificate)
    } catch {
      // A transient loopback failure should be retried without stopping DSH.
    } finally {
      checking = false
    }
  }, intervalMs)
  timer.unref?.()

  return () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
  }
}
