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
  app: {
    /* 2026-12-19：跟世界之眼原版同一套键名（config.json 的 app 段）
       · personaDefault=true → 所有普通会话默认都挂着人格（单会话点一下写 .off 只关它）；
         输入框旁边那颗按钮的文字跟 persona.name（人格设置里的命名）走 */
    personaDefault: true,
  },
  /* 上下文压力提示：用量超过阈值时在人格注入末尾附一句提醒，先把要紧的写进记忆再继续。 */
  contextPressure: {
    enabled: true,
    warnAt: 0.70,
    criticalAt: 0.85,
    defaultLimitTokens: 200000,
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
