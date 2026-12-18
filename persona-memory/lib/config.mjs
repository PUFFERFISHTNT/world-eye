// lib/config.mjs —— 默认配置（通用值）+ 设置页可改
// 文件：$HOME/config.json（不存在就用下面的默认值）
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_CONFIG = {
  persona: {
    name: '汐',
    account: '',
    born: '',
  },
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)

export function deepMerge(base, patch) {
  if (!isObj(patch)) return patch
  const out = isObj(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(patch)) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : v
  return out
}

export function configPath(home) { return join(home, 'config.json') }

export function readConfig(home) {
  let raw = {}
  try { if (existsSync(configPath(home))) raw = JSON.parse(readFileSync(configPath(home), 'utf8')) } catch { raw = {} }
  return deepMerge(DEFAULT_CONFIG, raw)
}

export function writeConfig(home, patch) {
  const next = deepMerge(readConfig(home), patch || {})
  mkdirSync(dirname(configPath(home)), { recursive: true })
  writeFileSync(configPath(home), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}
