import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'
import { parseArgs } from 'node:util'

function port(value, fallback) {
  const result = Number(value ?? fallback)
  if (!Number.isSafeInteger(result) || result < 1024 || result > 65535) throw new Error('端口须为 1024–65535 的整数。')
  return result
}

export function resolveWorldEyeHome(home, settings) {
  const configured = settings.attachWorldEyeHome ?? settings.worldEyeHome
  if (configured === undefined) return null
  if (typeof configured !== 'string' || !isAbsolute(configured)) {
    throw new Error('现有宿主目录必须是已存在的绝对路径。')
  }
  const root = realpathSync(configured)
  if (!statSync(root).isDirectory() || root === home || root.startsWith(home + sep) || home.startsWith(root + sep)) {
    throw new Error('现有宿主目录必须在此安装的数据目录之外。')
  }
  return root
}

export async function runInstalledWorldEye(directory, args = process.argv.slice(2)) {
  const home = realpathSync(directory)
  const normalHome = join(homedir(), '.dsh')
  if (home === normalHome || home.startsWith(normalHome + sep) || normalHome.startsWith(home + sep)) {
    throw new Error('请从世界之眼安装器创建的独立目录启动。')
  }
  const settings = JSON.parse(readFileSync(join(home, 'world-eye-install.json'), 'utf8'))
  if (settings.version !== 1 || (settings.nodeEntry != null && typeof settings.nodeEntry !== 'string') ||
      (settings.dshPath != null && typeof settings.dshPath !== 'string') ||
      (settings.worldEyeHome != null && typeof settings.worldEyeHome !== 'string') ||
      (settings.attachWorldEyeHome != null && typeof settings.attachWorldEyeHome !== 'string') ||
      (settings.worldEyeHome && settings.attachWorldEyeHome) ||
      (settings.nodeEntry && settings.dshPath)) {
    throw new Error('安装登记无效，请重跑世界之眼安装器。')
  }
  // The companion's settings and pairing data belong to the companion.
  // Attaching to an existing host never mounts the host's memory as ours.
  const sourceRoot = resolveWorldEyeHome(home, settings)
  const worldEyeHome = join(home, 'world-eye')
  const localRoot = lstatSync(worldEyeHome, { throwIfNoEntry: false })
  if (localRoot && !localRoot.isDirectory()) throw new Error('本机数据目录不能是链接，也不能指向已有宿主。')
  const { values } = parseArgs({ args, options: {
    'console-port': { type: 'string' },
    'pairing-port': { type: 'string' },
    'dsh-port': { type: 'string' },
    'enable-pairing': { type: 'boolean' },
    'pairing-address': { type: 'string' },
    'memory-gateway-authority': { type: 'string' },
  } })
  if (values['pairing-address'] && !values['enable-pairing']) throw new Error('指定配对地址时须明确启用配对。')
  const ports = [
    port(values['console-port'], sourceRoot ? 8792 : 8791),
    port(values['pairing-port'], 47826),
    port(values['dsh-port'], 47825),
  ]
  if (new Set(ports).size !== 3) throw new Error('本机控制台、配对和 DSH 应使用不同端口。')

  const memoryAuthority = values['memory-gateway-authority']
  if (memoryAuthority !== undefined) {
    // Launch order is independent. The local route checks the socket when used.
    const { readPairingAuthority } = await import('../lib/host/memory-pairing-setup.mjs')
    try { readPairingAuthority(memoryAuthority, { listening: false }) }
    catch { throw new Error('共享记忆管理需要已存在的本机私有 authority.json 绝对路径及有效授权配置。') }
  }

  // A fresh install is not a copy of a live device agent, door or wake lane.
  // DSH uses its own binding under worldEyeHome. The optional management path
  // goes directly to the console; it cannot be inherited by DSH.
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('WORLD_EYE_') || name.startsWith('DSH_WORLD_EYE_')) delete process.env[name]
  }
  Object.assign(process.env, {
    DSH_HOME: home,
    WORLD_EYE_HOME: worldEyeHome,
    WORLD_EYE_DOOR_HOME: join(home, 'world-eye-door'),
    WORLD_EYE_CONSOLE_HOST: '127.0.0.1',
    WORLD_EYE_CONSOLE_PORT: String(ports[0]),
    WORLD_EYE_ISOLATED_HOST: '1',
    WORLD_EYE_NO_LAN: '1',
  })
  process.chdir(home)
  const { startManagedInstallConsole } = await import('../console/managed-install.mjs')
  const manager = startManagedInstallConsole({
    home, root: worldEyeHome,
    port: ports[1], dshPort: ports[2], nodeEntry: settings.nodeEntry, dshPath: settings.dshPath,
    sourceRoot, memoryAuthority,
  })
  try {
    // A service explicitly started for pairing must fail if the host or the
    // listener cannot come up; a healthy-looking console would mask the error.
    if (values['enable-pairing']) await manager.enable(values['pairing-address'])
    await import('../console/server.mjs')
  } catch (error) {
    await manager.close().catch(() => {})
    throw error
  }
}
