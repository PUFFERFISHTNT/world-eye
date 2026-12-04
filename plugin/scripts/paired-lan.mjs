#!/usr/bin/env node
import { createHash, X509Certificate } from 'node:crypto'
import { linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { parseArgs } from 'node:util'
import { createPairedLanGateway } from '../lib/paired-lan-gateway.mjs'
import { createPairedMemoryGateway } from '../lib/host/paired-memory-gateway.mjs'
import { openPairedLan, privateLanIPv4 } from '../lib/paired-lan-store.mjs'
import { pairedListenerPath, readPairedLanListener } from '../lib/paired-lan-listener.mjs'
import { readDshWeb, rootDir } from '../lib/dsh-web.mjs'

async function serve() {
  const { values } = parseArgs({ options: {
    host: { type: 'string' }, port: { type: 'string', default: '47826' },
    'tls-cert': { type: 'string' }, 'tls-key': { type: 'string' },
  } })
  const { host } = values
  const port = Number(values.port)
  if (!privateLanIPv4(host) || !Number.isSafeInteger(port) || port < 1024 || port > 65535 ||
      !Object.values(networkInterfaces()).flat().some(iface => iface && !iface.internal && iface.address === host)) {
    throw new Error('请指定此设备的私网 IPv4 地址与有效端口。')
  }
  if (!values['tls-cert'] || !values['tls-key']) throw new Error('需要提供此设备的 TLS 证书和私钥。')
  const cert = readFileSync(values['tls-cert'])
  const key = readFileSync(values['tls-key'])
  const leaf = new X509Certificate(cert)
  if (!leaf.checkIP(host) || Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) {
    throw new Error('TLS 证书尚未生效、已过期，或不包含指定的私网 IP。')
  }
  const upstream = readDshWeb()
  if (!upstream || !/^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(upstream.baseUrl)) {
    throw new Error('先启动只监听 127.0.0.1 的局域网 DSH 宿主。')
  }
  const root = rootDir()
  if (readPairedLanListener(root)) throw new Error('世界之眼配对入口已运行。')
  const file = pairedListenerPath(root)
  const store = openPairedLan(root)
  let registered = false
  const staged = file + '.' + process.pid + '.tmp'
  const base = `https://${host}:${port}`
  const pin = leaf.fingerprint256.replaceAll(':', '').toLowerCase()
  const keyPin = createHash('sha256').update(leaf.publicKey.export({ format: 'der', type: 'spki' })).digest('hex')
  const cleanup = () => {
    if (registered) {
      try {
        if (JSON.parse(readFileSync(file, 'utf8')).pid === process.pid) unlinkSync(file)
      } catch { /* already stopped */ }
    }
  }
  try {
    const { server, close } = createPairedLanGateway({
      tls: { cert, key, minVersion: 'TLSv1.2' }, authority: `${host}:${port}`, store, readHost: readDshWeb,
      memory: createPairedMemoryGateway(root),
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, resolve)
    })
    try {
      // Publish the complete record only after bind. No competing process
      // can replace a registered listener, even when using a different port.
      writeFileSync(staged, JSON.stringify({ base, pin, keyPin, pid: process.pid }), { flag: 'wx', mode: 0o600 })
      linkSync(staged, file)
      registered = true
    } catch (error) {
      await close()
      if (error.code === 'EEXIST') throw new Error('已有配对入口注册。若上次异常退出，请先核实原进程已停止并清理监听登记。')
      throw error
    } finally {
      try { unlinkSync(staged) } catch { /* not staged */ }
    }
    process.once('exit', cleanup)
    let stopping = false
    const stop = async () => {
      if (stopping) return
      stopping = true
      cleanup()
      server.closeIdleConnections()
      try { await close() } finally { store.close() }
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    console.log('世界之眼配对入口已运行。请在本机控制台的「设置 → 此设备」生成邀请。')
  } catch (error) {
    cleanup()
    store.close()
    throw error
  }
}

await serve().catch(error => {
  console.error(error.code ? '世界之眼配对入口启动失败：' + error.code : error.message)
  process.exitCode = 1
})
