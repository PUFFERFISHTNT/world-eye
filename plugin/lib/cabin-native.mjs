// The native game owns the world. This client submits intent and returns its receipts.
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export const CABIN_NATIVE_MARKER = 'cabin-native.json'
export function cabinNativeEnabled(eyeRoot) {
  return existsSync(join(eyeRoot, 'projects', 'pixel-house', CABIN_NATIVE_MARKER))
}
export function cabinDesktopRequested(eyeRoot) {
  try {
    return JSON.parse(readFileSync(join(eyeRoot, 'projects', 'pixel-house', CABIN_NATIVE_MARKER), 'utf8')).desktop === 'direct'
  } catch { return false }
}

export function createCabinClient(eyeRoot) {
  const metadata = join(eyeRoot, 'projects', 'pixel-house', 'cabin-src', 'data', 'bridge.json')
  async function request(path, body, { timeout = 8500 } = {}) {
    try {
      const info = JSON.parse(readFileSync(metadata, 'utf8'))
      if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(info.url) || !info.token) throw Error('invalid bridge information')
      const headers = { authorization: 'Bearer ' + info.token }
      const opts = { headers, signal: AbortSignal.timeout(timeout), redirect: 'error' }
      if (body !== undefined) {
        headers['content-type'] = 'application/json'
        Object.assign(opts, { method: 'POST', body: JSON.stringify(body) })
      }
      const response = await fetch(info.url + path, opts)
      const row = await response.json()
      if (!response.ok || row.ok === false || row.status === 'failed' || row.result?.farmOk === false) {
        return { ...row, ok: false, error: row.error || row.result?.text || '游戏未完成这步' }
      }
      return { ok: true, ...row }
    } catch {
      return { ok: false, error: '小屋没有回执。请先看当前状态或任务，再决定是否重试。' }
    }
  }
  const tool = (name, args = {}) => request('/v1/tool', { name, arguments: { ...args, waitMs: 0 } })
  return { request, tool }
}

export function cabinPlanSteps(text, placeOf) {
  return String(text || '').split(/[;；\n]/).map(x => x.trim()).filter(Boolean).map(line => {
    const [head, first, second, ...rest] = line.split(/\s+/)
    if (head === 'go' && first) return { tool: 'cabin_go', args: { place: placeOf(first), ...(second ? { zone: second } : {}) } }
    if ((head === 'use' || head === 'play' || head === 'sit') && first) {
      if (first === 'xj_notes' && second === 'write_diary' && rest.length) {
        return { tool: 'cabin_use', args: { object: first, use: second, text: rest.join(' ') } }
      }
      return { tool: 'cabin_use', args: { object: first, ...(second ? { use: second } : {}),
        ...(rest.length ? { item: rest.join(' ') } : {}) } }
    }
    if ((head === 'buy' || head === 'eat') && first) {
      return { tool: 'cabin_' + head, args: { product: [first, second, ...rest].filter(Boolean).join(' ') } }
    }
    throw Error('无法识别这一步：' + line + '。可用 go、use、play、sit、buy、eat；停止请单独用 stop。')
  })
}
