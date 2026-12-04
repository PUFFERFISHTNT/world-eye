#!/usr/bin/env node
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { runTideSupervisor } from '../lib/host/presence-supervisor.mjs'

try {
  const { values } = parseArgs({ options: {
    'binding-root': { type: 'string' }, 'dsh-home': { type: 'string' }, 'dsh-bin': { type: 'string' },
    patch: { type: 'string', multiple: true }, profile: { type: 'string', default: 'headless' },
  } })
  const required = [values['binding-root'], values['dsh-home'], values['dsh-bin'], ...(values.patch ?? [])]
  if (!values.patch?.length || !required.every(value => typeof value === 'string' && isAbsolute(value)) ||
      !/^[a-zA-Z0-9_-]{1,48}$/.test(values.profile)) throw Error('usage')
  const [bindingRoot, dshHome, command, ...patches] = required.map(path => realpathSync(path))
  if (![bindingRoot, dshHome].every(path => lstatSync(path).isDirectory()) ||
      ![command, ...patches].every(path => lstatSync(path).isFile())) throw Error('invalid_tide_paths')
  accessSync(command, constants.X_OK)
  const controller = new AbortController()
  for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => controller.abort())
  await runTideSupervisor({
    bindingRoot, dshHome, command, args: ['--profile', values.profile, ...patches.flatMap(path => ['--patch', path])],
    signal: controller.signal, status: state => console.log('tide_attendant=' + state),
  })
} catch (error) {
  const code = ['tide_attendant_already_running', 'native_tide_binding_not_enabled', 'unsupported_tide_runner_configuration',
    'unsafe_tide_lock', 'unsafe_tide_workspace', 'invalid_tide_paths', 'usage'].includes(error.message) ? error.message : 'tide_attendant_unavailable'
  console.error(code)
  if (code === 'usage') {
    console.error('run-tide-attendant --binding-root DIRECTORY --dsh-home DIRECTORY --dsh-bin EXECUTABLE --patch FILE')
  }
  process.exitCode = 1
}
