import { createPairingManager } from '../lib/paired-lan-manager.mjs'
import { createInstalledTaskAgent } from '../lib/host/installed-task-agent.mjs'

let instance

export function startManagedInstallConsole({ memoryAuthority, ...options }) {
  if (instance) throw new Error('世界之眼本机启动器已初始化')
  const pairing = createPairingManager(options)
  const taskAgent = createInstalledTaskAgent(options.root)
  instance = {
    ...pairing, taskAgent, memoryAuthority,
    async close() {
      const results = await Promise.allSettled([taskAgent.close(), pairing.close()])
      const failure = results.find(result => result.status === 'rejected')
      if (failure) throw failure.reason
    },
  }
  return instance
}

export function installedPairing() {
  return instance
}
