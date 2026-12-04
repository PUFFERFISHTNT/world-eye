import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readDshWeb } from './dsh-web.mjs'
import { importDesktopModelsForMac } from './mac-host-models.mjs'
import { answerPairedLanDiscovery } from './paired-lan-discovery.mjs'
import { createPairedLanGateway, verifyPairedDshLogin } from './paired-lan-gateway.mjs'
import { createPairedMemoryGateway } from './host/paired-memory-gateway.mjs'
import { readPairedLanListener } from './paired-lan-listener.mjs'
import { createProviderTransfers } from './provider-transfer.mjs'
import { openPairedLan, privateLanIPv4 } from './paired-lan-store.mjs'
import { pairedRelayConfigPath, readPairedRelayConfig, relayAuthority, startPairedRelay } from './paired-relay.mjs'

const supervisor = fileURLToPath(new URL('../scripts/dsh-web-lan.mjs', import.meta.url))
const wifi = /^(?:wi[- ]?fi|wlan|wlp|en0$)/i

export function pairingInterfaces(interfaces = networkInterfaces()) {
  const addresses = new Map()
  for (const [name, list] of Object.entries(interfaces)) {
    for (const iface of list ?? []) {
      if (!iface.internal && privateLanIPv4(iface.address) && !addresses.has(iface.address)) {
        addresses.set(iface.address, { address: iface.address, label: name })
      }
    }
  }
  return Array.from(addresses.values()).sort((a, b) =>
    Number(wifi.test(b.label)) - Number(wifi.test(a.label)) ||
    a.label.localeCompare(b.label) || a.address.localeCompare(b.address))
}

function error(code) { return Object.assign(new Error(code), { code }) }

export function adoptableWorldEyeHost(info, endpoint) {
  return info?.baseUrl === endpoint && info.profile === 'world-eye' && Number.isSafeInteger(info.pid) &&
    info.pid > 1 && Number.isSafeInteger(info.at) && info.at > 0 ? info : null
}

export function keepSupervisorChannelOpen(worker) {
  // Node closes an IPC channel when its last message listener is removed; the
  // attached supervisor treats that disconnect as a request to stop DSH.
  const keepAlive = () => {}
  worker.on('message', keepAlive)
  return () => worker.off('message', keepAlive)
}

export function choosePairingAddress(selection, choices = pairingInterfaces()) {
  const eligible = choices.filter(choice => choice.label === selection.label)
  return eligible.find(choice => choice.address === selection.address) ?? eligible[0]
}

export function observeExistingPairedHost({ sourceRoot, dshPort }) {
  const path = join(sourceRoot, 'state', 'dsh-web.json')
  const endpoint = `http://127.0.0.1:${dshPort}`
  const record = () => adoptableWorldEyeHost(readDshWeb({ path, privateRecord: true }), endpoint)
  const same = (a, b) => Boolean(a && b && a.pid === b.pid && a.at === b.at && a.token === b.token)
  let verified
  return {
    available: () => Boolean(record()),
    current() { const candidate = record(); return same(verified, candidate) ? candidate : null },
    async ensure() {
      const candidate = record()
      if (same(verified, candidate)) return
      verified = undefined
      if (!candidate || !await verifyPairedDshLogin(candidate) || !same(candidate, record())) {
        throw error('PAIRING_EXTERNAL_HOST_OFF')
      }
      verified = candidate
    },
    async close() { verified = undefined },
  }
}

function runner({ home, root, dshPath, nodeEntry, dshPort, onExit }) {
  let child
  let pid
  const record = () => readDshWeb({ path: join(root, 'state', 'dsh-web.json') })
  const endpoint = `http://127.0.0.1:${dshPort}`
  const current = () => {
    const info = record()
    if (!info || info.baseUrl !== endpoint) return null
    return child?.connected && info.pid === pid ? info : null
  }
  async function close() {
    if (!child) return
    const closed = once(child, 'exit', { signal: AbortSignal.timeout(8000) }).catch(() => {})
    if (child.connected) child.disconnect()
    await closed
  }
  async function ensure() {
    if (current()) return
    if (child) await close()
    if (child || record()) throw error('PAIRING_HOST_BUSY')
    const env = { ...process.env, WORLD_EYE_HOME: root }
    // The supervisor runs outside the profile and rejects overlap with DSH_HOME.
    delete env.DSH_HOME
    delete env.WE_LAN_DSH
    delete env.WORLD_EYE_PAIRED_RELAY_CONFIG
    const argv = ['attached', '--host', '127.0.0.1', '--port', String(dshPort), '--profile', 'world-eye', '--dsh-home', home]
    if (nodeEntry) argv.push('--node-entry', nodeEntry)
    else argv.push('--dsh-path', dshPath || 'dsh')
    const worker = fork(supervisor, argv, { cwd: home, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
    child = worker
    const releaseChannel = keepSupervisorChannelOpen(worker)
    worker.once('exit', () => {
      releaseChannel()
      if (child !== worker) return
      child = undefined
      pid = undefined
      onExit()
    })
    try {
      const status = await new Promise(resolve => {
        let timer
        const settle = value => {
          clearTimeout(timer)
          worker.off('message', settle)
          worker.off('exit', failed)
          worker.off('error', failed)
          resolve(value)
        }
        const failed = () => settle(null)
        worker.once('message', settle)
        worker.once('exit', failed)
        worker.once('error', failed)
        timer = setTimeout(failed, 86_000)
      })
      if (!status?.ready || status.baseUrl !== endpoint || !Number.isSafeInteger(status.pid) || status.pid <= 1) {
        throw error('PAIRING_HOST_OFF')
      }
      pid = status.pid
      if (!current()) throw error('PAIRING_HOST_OFF')
    } catch {
      // Spawn failures, readiness check failures and shutdown all leave the
      // gateway off. Do not signal a PID read from disk.
      if (worker.exitCode !== null || worker.signalCode !== null) child = undefined
      await close()
      throw error('PAIRING_HOST_OFF')
    }
  }
  return { current, ensure, close }
}

export function createPairingManager({ root, home, dshPath, nodeEntry, port = 47826, dshPort = 47825,
  providerTransfers = process.platform === 'darwin' ? createProviderTransfers() : null,
  sourceRoot, relayConfigFile = process.env.WORLD_EYE_PAIRED_RELAY_CONFIG || pairedRelayConfigPath(root) }) {
  let listener
  let selection
  let refreshTimer
  let listenerClosing
  let retryAt = 0
  let retryDelay = 2000
  let inFlight = false
  let closing = false
  let importingModels = false
  function delayRecovery() {
    retryAt = Date.now() + retryDelay
    retryDelay = Math.min(retryDelay * 2, 60_000)
  }
  const host = sourceRoot ? observeExistingPairedHost({ sourceRoot, dshPort }) : runner({ home, root, dshPath, nodeEntry, dshPort,
    onExit: () => {
      if (selection && !closing) delayRecovery()
      providerTransfers?.clear()
      void stopListener().catch(() => {})
    } })
  const current = () => listener?.relayConfig && listener.relay.online() ? {
    ...listener.endpoint, relay: { origin: listener.relayConfig.origin, key: listener.relayConfig.peerKey },
  } : listener?.endpoint ?? readPairedLanListener(root)
  const status = () => ({
    online: Boolean(listener?.endpoint ?? readPairedLanListener(root)),
    relay: listener?.relay?.online() ? 'online' : existsSync(relayConfigFile) ? 'offline' : 'off',
    managed: true,
    canStop: Boolean(selection),
    busy: inFlight,
    ...(sourceRoot ? { externalHost: true, hostAvailable: host.available() } : {}),
    addresses: pairingInterfaces(),
    canTransferProviders: Boolean(listener && providerTransfers),
    canImportMacModels: Boolean(!sourceRoot && process.platform === 'darwin' && host.current()),
  })
  async function stopListener() {
    const active = listener
    if (!active) return listenerClosing
    listener = undefined
    active.stopDiscovery()
    providerTransfers?.clear()
    const stopped = (async () => {
      active.relay?.close()
      try {
        active.store.discardPending()
      } finally {
        try { await Promise.allSettled([active.gateway.close(), active.relayGateway?.close()]) }
        finally { active.store.close() }
      }
    })()
    listenerClosing = stopped
    try { await stopped } finally { if (listenerClosing === stopped) listenerClosing = undefined }
  }
  async function disable() {
    selection = undefined
    retryAt = 0
    retryDelay = 2000
    providerTransfers?.clear()
    clearInterval(refreshTimer)
    await stopListener()
  }

  async function bind(choice, expected) {
    const ip = choice.address
    const { ensurePairingCertificate } = await import('./paired-lan-certificate.mjs')
    const { tls, pin, keyPin, renewAt } = await ensurePairingCertificate(root, ip)
    if (closing || selection !== expected || !host.current()) throw error('PAIRING_HOST_OFF')
    const store = openPairedLan(root)
    let endpoint
    try {
      store.discardPending()
      const base = new URL(`https://${ip}:${port}`)
      const memory = createPairedMemoryGateway(root)
      const gateway = createPairedLanGateway({ tls, authority: base.host, store, readHost: host.current, providerTransfers, memory })
      try {
        await new Promise((resolve, reject) => {
          gateway.server.once('error', reject)
          gateway.server.listen(port, ip, resolve)
        })
      } catch (e) { throw error(e.code === 'EADDRINUSE' ? 'PAIRING_PORT_IN_USE' : 'PAIRING_LISTENER_OFF') }
      if (closing || selection !== expected || !host.current()) {
        await gateway.close()
        throw error('PAIRING_HOST_OFF')
      }
      const netmask = networkInterfaces()[choice.label]?.find(item => item.address === ip)?.netmask
      const stopDiscovery = answerPairedLanDiscovery({ address: ip, netmask, port, hostId: store.hostId })
      endpoint = { base: base.origin, pin, keyPin }
      listener = { address: ip, endpoint, gateway, store, stopDiscovery, renewAt, startedAt: Date.now() }
      // A failed or absent relay configuration leaves Wi-Fi available.
      let relayGateway
      try {
        const relayConfig = readPairedRelayConfig(relayConfigFile)
        if (relayConfig) {
          relayGateway = createPairedLanGateway({ tls, authority: relayAuthority(store.hostId), store,
            readHost: host.current, allowLoopback: true, memory })
          await new Promise((resolve, reject) => {
            relayGateway.server.once('error', reject)
            relayGateway.server.listen(0, '127.0.0.1', resolve)
          })
          if (closing || listener?.gateway !== gateway) throw error('PAIRING_HOST_OFF')
          listener.relay = startPairedRelay({ config: relayConfig, hostId: store.hostId, port: relayGateway.server.address().port })
          listener.relayConfig = relayConfig
          listener.relayGateway = relayGateway
        }
      } catch { await relayGateway?.close().catch(() => {}) }
    } finally { if (!endpoint) store.close() }
  }

  async function refresh() {
    const expected = selection
    if (!expected || closing || inFlight || Date.now() < retryAt) return
    const next = choosePairingAddress({ ...expected, address: listener?.address ?? expected.address })
    if (!next && !listener) return
    if (listener?.address === next?.address && host.current() && Date.now() < listener.renewAt) {
      if (Date.now() - listener.startedAt >= 60_000) retryDelay = 2000
      return
    }
    inFlight = true
    try {
      await stopListener()
      if (next && selection === expected && !closing && !readPairedLanListener(root)) {
        await host.ensure()
        if (selection !== expected || closing) return
        await bind(next, expected)
        retryAt = 0
      }
    } catch {
      if (selection === expected && !closing) delayRecovery()
    } finally { inFlight = false }
  }

  async function enable(address) {
    if (inFlight || closing) throw error('PAIRING_BUSY')
    const choices = pairingInterfaces()
    const choice = address === undefined ? choices[0] : choices.find(item => item.address === address)
    if (!choice) throw error('PAIRING_NO_PRIVATE_NETWORK')
    if (listener && listener.address === choice.address && host.current()) return
    if (selection || readPairedLanListener(root)) throw error('PAIRING_BUSY')
    inFlight = true
    selection = choice
    try {
      await host.ensure()
      await bind(choice, choice)
      refreshTimer = setInterval(() => void refresh().catch(() => {}), 2000)
      refreshTimer.unref()
    } catch (e) {
      await disable()
      throw e
    } finally { inFlight = false }
  }
  return {
    current, status, enable,
    async importMacModels() {
      if (sourceRoot || process.platform !== 'darwin' || !host.current()) return null
      if (importingModels) throw error('PAIRING_BUSY')
      importingModels = true
      try { return await importDesktopModelsForMac({ current: host.current }) }
      finally { importingModels = false }
    },
    issueProviderTransfer(id) {
      if (!listener || !providerTransfers || !listener.store.list().some(peer => peer.id === id)) return null
      return providerTransfers.issue(id)
    },
    disable: async () => {
      if (inFlight) throw error('PAIRING_BUSY')
      inFlight = true
      try { await disable() } finally { inFlight = false }
    },
    close: async () => {
      closing = true
      try { await disable() } finally { await host.close() }
    },
  }
}
