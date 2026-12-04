#!/usr/bin/env node
/** Install a reviewed World Eye tarball into a newly created DSH home. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

async function main() {
  const { values } = parseArgs({ options: {
    parent: { type: 'string' }, package: { type: 'string' }, sha256: { type: 'string' },
    'node-entry': { type: 'string' }, 'dsh-path': { type: 'string' },
    'attach-world-eye-home': { type: 'string' }, 'world-eye-home': { type: 'string' },
  } })
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 13)) throw new Error('需要 Node.js 22.13 或更新版本')
  if (!values.parent || !values.package || !/^[a-f0-9]{64}$/i.test(values.sha256 || '')) {
    throw new Error('用法：install-world-eye.mjs --parent DIR --package FILE.tgz --sha256 HEX [--dsh-path PROGRAM | --node-entry FILE] [--attach-world-eye-home DIR]')
  }
  if (values['node-entry'] && values['dsh-path']) throw new Error('只指定一种 DSH 入口')
  const parent = realpathSync(resolve(values.parent))
  const pack = realpathSync(resolve(values.package))
  const normalHome = join(homedir(), '.dsh')
  if (parent === normalHome || parent.startsWith(normalHome + sep)) {
    throw new Error('安装位置必须在现有 .dsh 目录之外')
  }
  const stat = statSync(pack)
  if (!statSync(parent).isDirectory() || !stat.isFile() || !pack.endsWith('.tgz') || stat.size > 60 * 1024 * 1024) {
    throw new Error('安装位置或包格式无效')
  }

  const entry = values['node-entry'] && realpathSync(resolve(values['node-entry']))
  const dshPath = values['dsh-path'] && realpathSync(resolve(values['dsh-path']))
  if (values['attach-world-eye-home'] && values['world-eye-home']) throw new Error('只指定一个现有宿主目录')
  const selected = values['attach-world-eye-home'] ?? values['world-eye-home']
  const attachWorldEyeHome = selected && realpathSync(resolve(selected))
  if (attachWorldEyeHome && (!statSync(attachWorldEyeHome).isDirectory() ||
      parent === attachWorldEyeHome || parent.startsWith(attachWorldEyeHome + sep))) {
    throw new Error('现有宿主目录须是已存在的目录，且安装位置不能在里面')
  }
  const executable = entry ? process.execPath : dshPath || 'dsh'
  if (!entry && (/\.(?:cmd|bat)$/i.test(executable) || (process.platform === 'win32' && !values['dsh-path']))) {
    throw new Error('Windows 请用 --node-entry 指定 DSH 的 Node CLI 文件，或指定原生可执行程序')
  }
  const home = mkdtempSync(join(parent, 'world-eye-dsh-'))
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (name.startsWith('WORLD_EYE_') || name.startsWith('DSH_WORLD_EYE_')) delete env[name]
  }
  // Bundle discovery and validation always use the new directory. The
  // existing host root is only recorded for the launcher.
  Object.assign(env, {
    DSH_HOME: home,
    WORLD_EYE_HOME: join(home, 'world-eye'),
    WORLD_EYE_DOOR_HOME: join(home, 'world-eye-door'),
    WORLD_EYE_ISOLATED_HOST: '1',
    WORLD_EYE_NO_LAN: '1',
  })
  const run = (stage, args) => {
    const proc = spawnSync(executable, [...(entry ? [entry] : []), ...args], {
      cwd: home, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8', timeout: 240_000,
    })
    // DSH shells out to pnpm when adding a bundle. Report this known setup
    // error without echoing arbitrary package-manager output or config.
    if (proc.status !== 0 && /pnpm was not found|spawn pnpm ENOENT/i.test(proc.stderr ?? '')) {
      throw new Error('找不到 pnpm：请安装 pnpm 并将它加入 PATH，再重新运行安装器')
    }
    if (proc.status !== 0) throw new Error(`${stage}失败：${proc.error?.code || proc.status || '未知错误'}`)
  }

  try {
    // Pin the reviewed bytes in this new install, so future profile operations
    // don't depend on a download folder. The original package is left intact.
    const archive = join(home, 'world-eye.tgz')
    const hash = createHash('sha256')
    let size = 0
    const buffers = []
    for await (const chunk of createReadStream(pack)) {
      size += chunk.length
      if (size > 60 * 1024 * 1024) throw new Error('安装包超过大小限制')
      hash.update(chunk); buffers.push(chunk)
    }
    if (hash.digest('hex') !== values.sha256.toLowerCase()) throw new Error('安装包 SHA-256 不匹配')
    writeFileSync(archive, Buffer.concat(buffers), { mode: 0o600, flag: 'wx' })
    run('初始化世界之眼配置', ['--profile', 'world-eye', '--from-default-profile', 'web', '--dump-config'])
    const manifest = join(home, 'profiles', 'world-eye', 'package.json')
    try { if (!statSync(manifest).isFile()) throw new Error() } catch {
      throw new Error('DSH 未在隔离目录生成配置；请检查 DSH CLI 与 Node.js 版本')
    }
    run('安装世界之眼', ['plugin', '--profile', 'world-eye', 'add', '--ignore-scripts', '--ignore-workspace-root-check', '--save-exact', archive])
    const profile = JSON.parse(readFileSync(manifest, 'utf8'))
    if (!profile.dsh?.profile?.bundles?.includes('dsh-world-eye')) throw new Error('未发现世界之眼的插件注册')
    const require = createRequire(manifest)
    const packageFile = require.resolve('dsh-world-eye/package.json')
    const installed = require(packageFile)
    if (installed.name !== 'dsh-world-eye' || !installed.dsh?.bundle?.patch) throw new Error('包声明不是世界之眼')
    const packageDir = dirname(packageFile)
    const launcher = join(packageDir, 'scripts', 'run-installed-world-eye.mjs')
    if (!statSync(launcher, { throwIfNoEntry: false })?.isFile()) throw new Error('安装包未包含世界之眼本机启动器')
    try {
      const { ensurePairingCertificate } = await import(pathToFileURL(join(packageDir, 'lib', 'paired-lan-certificate.mjs')))
      if (typeof ensurePairingCertificate !== 'function') throw new Error()
    } catch { throw new Error('已安装的世界之眼缺少配对证书依赖；请检查安装包和 pnpm 输出') }
    run('检查世界之眼启动配置', ['--profile', 'world-eye', '--dump-config'])
    writeFileSync(join(home, 'world-eye-install.json'), JSON.stringify({
      version: 1, ...(entry ? { nodeEntry: entry } : dshPath ? { dshPath } : {}),
      ...(attachWorldEyeHome ? { attachWorldEyeHome } : {}),
    }), { mode: 0o600, flag: 'wx' })
    writeFileSync(join(home, 'start-world-eye.mjs'), `#!/usr/bin/env node
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
try {
  const profile = createRequire(new URL('profiles/world-eye/package.json', import.meta.url))
  const lib = join(dirname(profile.resolve('dsh-world-eye/package.json')), 'scripts', 'run-installed-world-eye.mjs')
  const { runInstalledWorldEye } = await import(pathToFileURL(lib))
  await runInstalledWorldEye(dirname(fileURLToPath(import.meta.url)))
} catch (error) {
  console.error('世界之眼启动失败：' + (error.code || error.message))
  process.exitCode = 1
}
`, { mode: 0o700, flag: 'wx' })
    console.log('已安装世界之眼 ' + installed.version + '：' + home)
    console.log('启动本机控制台：node ' + JSON.stringify(join(home, 'start-world-eye.mjs')))
    if (attachWorldEyeHome) console.log('此配对入口只连接已在运行的宿主，不另启 DSH，也不直接使用原记忆目录。')
    console.log('打开「设置 → 此设备」并启用配对。现有 DSH 环境没有更改。')
  } catch (error) {
    // This random directory was exclusively created above and no DSH host has
    // been started. Nothing from an existing profile is moved or removed.
    rmSync(home, { recursive: true, force: true })
    throw error
  }
}

try { await main() } catch (error) {
  console.error(error.code || error.message)
  process.exitCode = 1
}
