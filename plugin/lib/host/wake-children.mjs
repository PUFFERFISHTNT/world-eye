import { spawnSync } from 'node:child_process'
import { renew, watchWakeLease } from '../lease.mjs'

// Each owned child is launched in its own process group on Unix. Kill the
// group so a recovery runner's DSH process cannot outlive a lost lease.
export function stopWakeChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
        { stdio: 'ignore', windowsHide: true, timeout: 3000 })
      if (result.status !== 0) child.kill('SIGKILL')
    } else process.kill(-child.pid, 'SIGKILL')
  } catch { try { child.kill('SIGKILL') } catch { /* child already exited */ } }
}

export function holdWakeChildren(gate, onLost, { watch = watchWakeLease, refresh = renew, stop = stopWakeChild } = {}) {
  let lost = false
  let owned
  const lose = (reason) => {
    if (lost) return
    lost = true
    if (owned) stop(owned)
    onLost(reason)
  }
  const close = watch(gate, lose)
  return {
    get lost() { return lost },
    own(child) {
      owned = child
      if (lost && child) stop(child)
    },
    confirm() {
      if (lost) return false
      let result
      try { result = refresh(gate.args) } catch { /* lack of proof is a loss */ }
      if (result?.ok === true && result.reachable === true) return true
      lose(result?.reason || 'lease-authority-unreachable')
      return false
    },
    close,
  }
}
