import { hostname } from 'node:os'
import { join } from 'node:path'
import { lstatSync } from 'node:fs'
import QRCode from 'qrcode'
import { allowPairedMemory, memoryPairCode, pairedMemoryOwnerState, pairMemoryHost, unpackMemoryPairCode } from '../../lib/host/memory-pairing-setup.mjs'
import { openPairedLan } from '../../lib/paired-lan-store.mjs'
import { readPairedLanListener } from '../../lib/paired-lan-listener.mjs'
import { isLoopbackHost } from './auth.mjs'
import { readBody, sendJson } from './router.mjs'

const setupErrors = {
  PAIRING_BUSY: '另一项连接操作正在进行，请刷新后再试。',
  PAIRING_NO_PRIVATE_NETWORK: '没有可用的私网地址。请先连上 Wi-Fi 或局域网，再刷新。',
  PAIRING_HOST_OFF: 'DSH 会话主机没有启动成功。请检查本机安装或 DSH 使用的端口。',
  PAIRING_EXTERNAL_HOST_OFF: '未连接到已配置的世界之眼 DSH。请先启动原会话主机，并核对回环端口。',
  PAIRING_MAC_MODELS_UNAVAILABLE: '无法配置 Mac 会话主机的模型。请确认 DSH 正在运行，再试一次。',
  PAIRING_HOST_BUSY: '另一个 DSH 主机已占用此安装的连接。请退出它后重试。',
  PAIRING_PORT_IN_USE: '配对端口已被占用。关闭原服务，或用另一个端口启动世界之眼。',
  PAIRING_LISTENER_OFF: '无法在当前网络启动配对。请核对网卡和本机权限。',
}

export function localPairing({ root, bind, manager, memoryAuthority,
  claimMemory = pairMemoryHost }) {
  return async (req, res) => {
    const fail = (status, error) => sendJson(res, status, { ok: false, error })
    const { origin, host, 'sec-fetch-site': site, 'x-world-eye-local-pairing': marker } = req.headers
    const origins = ['127.0.0.1', '[::1]', 'localhost'].map(name => name + (req.socket.localPort === 80 ? '' : ':' + req.socket.localPort))
    if (!isLoopbackHost(bind) || !['127.0.0.1', '::1'].includes(req.socket.remoteAddress) || !origins.includes(host) ||
        Object.keys(req.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-')) || marker !== '1' ||
        (origin !== undefined && origin !== 'http://' + host) || (site !== undefined && site !== 'same-origin')) {
      return fail(403, '请在这台设备的本机控制台管理配对。')
    }
    if (!['GET', 'POST'].includes(req.method)) return fail(405, '只支持读取或提交配对操作。')
    let body
    if (req.method === 'POST') {
      if (origin !== 'http://' + host || req.headers['content-type'] !== 'application/json') {
        return fail(403, '配对操作必须来自本机页面。')
      }
      try { body = await readBody(req, 3600) } catch { return fail(400, '配对操作无效。') }
    }
    let store
    try {
      if (body?.action === 'enable' || body?.action === 'disable') {
        if (!manager) return fail(409, '请从安装目录的世界之眼启动器打开控制台。')
        if (body.action === 'enable') await manager.enable(body.address)
        else {
          if (!manager.status().canStop) return fail(409, '这条连接不是由本机启动器开启的。')
          await manager.disable()
        }
        return sendJson(res, 200, manager.status())
      }
      if (body?.action === 'import-mac-models') {
        const result = await manager?.importMacModels?.()
        return result ? sendJson(res, 200, result) : fail(409, '请先从此安装启动本机 Mac 会话主机。')
      }
      const listener = manager ? manager.current() : readPairedLanListener(root)
      store = openPairedLan(root)
      const devices = store.list()
      const ownerMemory = memoryAuthority ? pairedMemoryOwnerState(root, memoryAuthority, devices) : null
      if (!body) return sendJson(res, 200, { online: Boolean(listener), ...manager?.status(), devices,
        ...(ownerMemory ? { memoryAccess: ownerMemory.access } : {}),
        ...(memoryAuthority ? { memoryOwner: true } : {}),
        memoryBound: Boolean(lstatSync(join(root, 'state', 'memory-authority', 'binding.json'), { throwIfNoEntry: false })) })
      if (body.action === 'memory-invite') {
        if (!ownerMemory || !listener?.keyPin) return fail(409, '请先在运行 Mac 共享记忆的本机开启配对。')
        const { code, expires } = store.issue({ ...listener, name: hostname().slice(0, 96), scope: 'memory' })
        return sendJson(res, 200, { expires, code: memoryPairCode(ownerMemory.generation, code) })
      }
      if (body.action === 'memory-claim') {
        if (memoryAuthority) return fail(409, '这台 Mac 是记忆来源。请在要连接的设备上输入配对码。')
        try {
          const pair = unpackMemoryPairCode(body.code)
          await claimMemory({ root, label: hostname().slice(0, 64), ...pair })
          return sendJson(res, 200, { paired: true })
        } catch (error) {
          return fail(error.code === 'MEMORY_BINDING_EXISTS' ? 409 : 400, error.code === 'MEMORY_BINDING_EXISTS'
            ? '这台设备已设置记忆来源。现有绑定和待发稿均已保留。'
            : '未能连接 Mac。请确认配对码未过期、Mac 在线，再重新生成。')
        }
      }
      if (body.action === 'memory-access') {
        if (!ownerMemory || !devices.some(device => device.id === body.id && device.scope === 'memory')) {
          return fail(403, '请在记忆来源的 Mac 上选择已配对的设备。')
        }
        const result = allowPairedMemory({ root, authority: memoryAuthority, peer: body.id, access: body.access })
        return sendJson(res, 200, result)
      }
      if (body.action === 'revoke') return sendJson(res, 200, { revoked: store.revoke(body.id) })
      if (body.action === 'provider-transfer') {
        const transfer = manager?.issueProviderTransfer(body.id)
        return transfer ? sendJson(res, 200, transfer) : fail(409, '请先开启同网配对并选择已配对的手机。')
      }
      if (body.action !== 'invite' && body.action !== 'invite-relayed') return fail(400, '配对操作无效。')
      if (body.action === 'invite-relayed' && !listener?.relay) return fail(503, '设备的跨网连接未就绪。')
      if (!listener) return fail(503, '此设备还没有启动安全连接入口。')
      const { code, expires } = store.issue({ ...listener, name: hostname().slice(0, 96) })
      const qr = await QRCode.toDataURL(code, { errorCorrectionLevel: 'M', margin: 2, width: 288 })
      return sendJson(res, 200, { expires, qr })
    } catch (error) { return fail(503, setupErrors[error.code] || '暂时无法管理此设备的配对。') }
    finally { store?.close() }
  }
}
