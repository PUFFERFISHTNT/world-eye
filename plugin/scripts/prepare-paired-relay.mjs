#!/usr/bin/env node
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { preparePairedRelay } from '../lib/paired-relay.mjs'

try {
  const { values: { install, origin } } = parseArgs({ options: { install: { type: 'string' }, origin: { type: 'string' } } })
  if (!install || !isAbsolute(install) || !origin) throw Error('USAGE')
  const directory = realpathSync(install)
  const file = lstatSync(join(directory, 'world-eye-install.json'))
  const root = join(directory, 'world-eye')
  if (!file.isFile()) throw Error('BAD_INSTALL')
  if (!lstatSync(root, { throwIfNoEntry: false })) {
    try { mkdirSync(root, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  if (!lstatSync(root).isDirectory()) throw Error('BAD_INSTALL')
  const state = lstatSync(join(root, 'state'), { throwIfNoEntry: false })
  if (state && !state.isDirectory()) throw Error('BAD_INSTALL')
  console.log(JSON.stringify(preparePairedRelay(root, origin), null, 2))
} catch (error) {
  console.error(error.code ?? error.message)
  console.error('用法：prepare-paired-relay.mjs --install /absolute/world-eye-install --origin https://device.example.invalid')
  process.exitCode = 1
}
