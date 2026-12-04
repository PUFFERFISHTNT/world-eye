import {
  beginPresenceRun, finishPresenceRun, presenceRunState, readTideAttendant,
} from './presence-mailbox.mjs'

// Attach this to an existing runner before spawning its child. The caller
// should defer a native launch when the local workspace already has a run.
export function preparePresenceChild(worldRoot, run) {
  const binding = readTideAttendant(worldRoot)
  if (!binding?.nativeMode) return { env: {}, managed: false }
  const reservation = beginPresenceRun(binding, run)
  if (!reservation) return { busy: true }
  const finish = status => finishPresenceRun(binding, reservation, status)
  return {
    managed: true,
    env: { WORLD_EYE_TIDE_ATTEMPT: reservation.attempt },
    failed() { finish('failed') },
    attach(child, { checkEvery = 500, onSettleError = error => { throw error } } = {}) {
      let sent = false
      let retry
      const check = () => {
        if (sent || child.exitCode !== null || child.signalCode !== null) return
        try {
          if (presenceRunState(binding, reservation.id)?.status !== 'stop_requested') return
          if (!child.kill('SIGTERM')) return
          sent = true
          retry = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try { child.kill('SIGKILL') } catch { /* do not mark stopped until exit */ }
            }
          }, 5000)
          retry.unref()
        } catch { /* retry while this child is still active */ }
      }
      const timer = setInterval(check, checkEvery)
      timer.unref()
      const settle = (code, signal) => {
        clearInterval(timer)
        clearTimeout(retry)
        // Some DSH builds catch SIGTERM and exit with a numeric status.
        try { finish(sent ? 'stopped' : code === 0 ? 'done' : signal ? 'interrupted' : 'failed') }
        catch (error) { onSettleError(error) }
      }
      child.once('error', () => { if (!child.pid) settle(null, null) })
      child.once('exit', settle)
      return { get stopping() { return sent } }
    },
  }
}
