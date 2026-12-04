#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { acquireDshWebSupervisor } from '../lib/dsh-web.mjs'

function owned(path, directory, mask = 0o022) {
  const st = lstatSync(path)
  if (!(directory ? st.isDirectory() : st.isFile()) || (process.getuid && (st.uid !== process.getuid() || (st.mode & mask)))) {
    throw new Error('安装或回退文件的类型、所有者或权限不符。')
  }
  return st
}

const packageName = 'dsh-world-eye'
const copyProfile = (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true })
const profileManifest = profile => join(profile, 'package.json')

function packageDependency(profile) {
  const manifest = JSON.parse(readFileSync(profileManifest(profile), 'utf8'))
  const dependency = manifest.dependencies?.[packageName]
  if (!manifest.dsh?.profile?.bundles?.includes(packageName) || typeof dependency !== 'string') {
    throw new Error('安装未登记世界之眼插件。')
  }
  return dependency
}

function checkProfile(profile, expected) {
  const dependency = packageDependency(profile)
  // DSH may write the file dependency as either an absolute or relative path.
  if (expected && (!dependency.startsWith('file:') || resolve(profile, dependency.slice(5)) !== expected)) {
    throw new Error('DSH 未使用本次校验的归档。')
  }
  // The same manifest path is inspected before and after an in-place install.
  // Reading it through require() would return the cached previous version.
  const actual = JSON.parse(readFileSync(join(profile, 'node_modules', packageName, 'package.json'), 'utf8'))
  if (actual.name !== packageName || typeof actual.version !== 'string' || !actual.dsh?.bundle?.patch) {
    throw new Error('插件声明无效。')
  }
  return actual.version
}

async function reserveConsole(port) {
  const listener = createServer(socket => socket.destroy())
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen({ host: '127.0.0.1', port, exclusive: true }, resolve)
  })
  return () => new Promise(resolve => listener.close(resolve))
}

async function main() {
  const { values } = parseArgs({ options: {
    install: { type: 'string' }, 'console-port': { type: 'string' }, package: { type: 'string' },
    sha256: { type: 'string' }, rollback: { type: 'string' },
  } })
  const { install, package: archive, rollback, sha256 } = values
  const port = Number(values['console-port'])
  if (!install || !Number.isSafeInteger(port) || port < 1024 || port > 65535 ||
      (rollback ? archive || sha256 || !/^upgrade-[a-zA-Z0-9]{6}$/.test(rollback) : !archive || !/^[a-f0-9]{64}$/.test(sha256 ?? ''))) {
    throw new Error('用法：upgrade-installed-world-eye.mjs --install DIR --console-port PORT (--package FILE.tgz --sha256 HEX | --rollback ID)')
  }
  const home = realpathSync(install)
  const userHome = realpathSync(homedir())
  const dshHome = join(userHome, '.dsh')
  if (home === dshHome || home.startsWith(dshHome + sep) || dshHome.startsWith(home + sep)) {
    throw new Error('只支持已经由世界之眼安装器创立的独立宿主。')
  }
  owned(home, true, 0o077)
  owned(join(home, 'start-world-eye.mjs'), false, 0o077)
  const configuration = join(home, 'world-eye-install.json')
  owned(configuration, false, 0o077)
  const config = JSON.parse(readFileSync(configuration, 'utf8'))
  if (config.version !== 1 || (config.nodeEntry && config.dshPath) ||
      ['nodeEntry', 'dshPath'].some(key => config[key] != null && typeof config[key] !== 'string')) {
    throw new Error('独立宿主登记无效。')
  }
  const root = join(home, 'world-eye'), state = join(root, 'state')
  owned(root, true)
  owned(state, true)
  const profile = join(home, 'profiles', 'world-eye')
  owned(join(home, 'profiles'), true)
  owned(profile, true)
  owned(profileManifest(profile), false)
  const upgrades = join(home, '.world-eye-upgrades')
  const executable = config.nodeEntry ? process.execPath : config.dshPath ?? 'dsh'
  const dshArgs = config.nodeEntry ? [config.nodeEntry] : []
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(WORLD_EYE_|DSH_WORLD_EYE_)/.test(key)) delete env[key]
  }
  Object.assign(env, { DSH_HOME: home, WORLD_EYE_HOME: root,
    WORLD_EYE_ISOLATED_HOST: '1', WORLD_EYE_NO_LAN: '1', WORLD_EYE_DOOR_HOME: join(home, 'world-eye-door') })
  const dsh = (args, description) => {
    const proc = spawnSync(executable, [...dshArgs, ...args], { cwd: home, env, stdio: 'ignore', windowsHide: true, timeout: 240_000 })
    if (proc.status !== 0) throw new Error(description + '失败。')
  }
  const validate = () => dsh(['--profile', 'world-eye', '--dump-config'], '独立 DSH 配置检查')
  const releaseConsole = await reserveConsole(port)
  let releaseDsh
  try {
    releaseDsh = acquireDshWebSupervisor({ state: join(state, 'dsh-web.json'), id: randomUUID() })
    try { mkdirSync(upgrades, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    owned(upgrades, true, 0o077)
    if (rollback) {
      const previous = join(upgrades, rollback)
      owned(previous, true, 0o077)
      const recordPath = join(previous, 'upgrade.json')
      owned(recordPath, false, 0o077)
      const record = JSON.parse(readFileSync(recordPath, 'utf8'))
      if (record.version !== 1 || record.package !== packageDependency(profile)) {
        throw new Error('回退点不属于当前安装版本。')
      }
      const saved = join(previous, 'profile-before')
      owned(saved, true)
      const staging = mkdtempSync(join(join(home, 'profiles'), '.restore-'))
      try {
        const restored = join(staging, 'restored'), displaced = join(staging, 'displaced')
        copyProfile(saved, restored)
        renameSync(profile, displaced)
        try { renameSync(restored, profile); checkProfile(profile); validate() }
        catch (error) {
          if (lstatSync(profile, { throwIfNoEntry: false })) renameSync(profile, restored)
          renameSync(displaced, profile)
          throw error
        }
      } finally {
        // On an unexpected rename error leave the displaced profile available
        // instead of deleting the only usable copy.
        if (lstatSync(profile, { throwIfNoEntry: false })) rmSync(staging, { recursive: true, force: true })
      }
      console.log('已回退插件。设备授权、会话与工作台数据仍在原目录。')
      return
    }

    const stat = owned(archive, false)
    if (!archive.endsWith('.tgz') || stat.size > 60 * 1024 * 1024) throw new Error('安装包格式或大小无效。')
    const bytes = readFileSync(archive)
    if (bytes.length > 60 * 1024 * 1024 || createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new Error('安装包 SHA-256 不匹配。')
    }
    checkProfile(profile)
    const stage = mkdtempSync(join(upgrades, 'upgrade-'))
    const before = join(stage, 'profile-before')
    copyProfile(profile, before)
    const next = join(stage, `dsh-world-eye-${sha256}.tgz`)
    writeFileSync(next, bytes, { mode: 0o600, flag: 'wx' })
    try {
      dsh(['plugin', '--profile', 'world-eye', 'add', '--ignore-scripts', '--ignore-workspace-root-check', '--save-exact', next], '独立 DSH 插件更新')
      const version = checkProfile(profile, next)
      validate()
      writeFileSync(join(stage, 'upgrade.json'), JSON.stringify({ version: 1, package: packageDependency(profile) }),
        { flag: 'wx', mode: 0o600 })
      console.log(`已更换世界之眼插件 ${version}，回退点 ${basename(stage)}。请用原端口启动并核对原设备。`)
    } catch (error) {
      renameSync(profile, join(stage, 'profile-failed'))
      renameSync(before, profile)
      throw error
    }
  } finally {
    try { releaseDsh?.() } finally { await releaseConsole() }
  }
}

try { await main() } catch (error) {
  console.error(error.code === 'EADDRINUSE' ? '请先停止该端口上的独立控制台。' : error.message)
  process.exitCode = 1
}
