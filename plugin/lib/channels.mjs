/**
 * lib/channels.mjs —— 天数自建 V4.1 的两条「新通道」探活 + 最短对话
 * ============================================================================
 * 主人 2026-11-25 18:3x（QQ）：「世界之眼控制台里面检查的天数部分，我改了现在不通过阿里云
 * 中转而是直连和sub2api渠道。你看一下模型配置都配好了，检查页面同步更新这是两个渠道的检查」
 *
 * 两条通道（provider 定义在 ~/.dsh/profiles/desktop/cordis.patch.yml 的 llm-pi-ai.providers）：
 *   ① iluvatar-dsv41-direct   http://127.0.0.1:18155/v1
 *      = ssh 隧道 18154（→ 天数 8000） + dsh-image-relay.py client 18155（图片压缩/缓存）
 *   ② iluvatar-dsv41-sub2api  https://model.example.invalid/v1
 *      = 美国腾讯云 Sub2API 反代；要 Bearer，key 走环境变量 ILUVATAR_DSV41_SUB2API_API_KEY
 *
 * 这个模块只读 + 只发「最短一条对话」，不碰进程、不杀端口、不写配置。
 * ============================================================================
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PROFILES = [
  join(homedir(), '.dsh/profiles/desktop/cordis.patch.yml'),
  join(homedir(), '.dsh/profiles/*/cordis.patch.yml'),
]

export const CHANNELS = [
  {
    id: 'direct',
    provider: 'iluvatar-dsv41-direct',
    label: '直连',
    baseURL: 'http://127.0.0.1:18155/v1',
    model: 'dsv41',
    keyEnv: '',
    note: 'ssh 隧道 18154 → 天数 8000，前面挂 dsh-image-relay（图片压缩/缓存）',
  },
  {
    id: 'sub2api',
    provider: 'iluvatar-dsv41-sub2api',
    label: 'Sub2API',
    baseURL: process.env.WORLD_EYE_MODEL_RELAY_URL || 'https://model.example.invalid/v1',
    model: 'dsv41',
    keyEnv: 'ILUVATAR_DSV41_SUB2API_API_KEY',
    note: '美国腾讯云 Sub2API 反代；要 Bearer key',
  },
]

function providerFile() {
  for (const p of PROFILES) {
    if (!p.includes('*') && existsSync(p)) return p
  }
  return PROFILES[0]
}

/** 配置里这几条 provider 在不在（防「控制台检查的是旧路，配置早换了」） */
export function configStatus() {
  const file = providerFile()
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { text = '' }
  return {
    file,
    ok: Boolean(text),
    providers: CHANNELS.map((c) => ({
      id: c.provider,
      present: new RegExp(`^\\s+${c.provider}:`, 'm').test(text),
    })),
  }
}

/* key 的来源，按 DSH 自己那套顺序：进程环境 → $DSH_HOME/.env（~/.dsh/.env）。
 * 2026-11-25 18:5x 主人截图给的次序：启动环境、$cwd/.env、$DSH_HOME/.env；
 * DSH 里「已保存的凭据」是它自己加密存的，控制台读不到 —— 所以给一条共同可读的落点。 */
/* DSH 自己「已保存的凭据」：~/.dsh/.credentials.yaml 的 refs 段（它自己也是明文存的，
 * 只不过由 DSH 的 credentials 插件管）。控制台按它同一套顺序查，绝不把值打印出来。 */
function credentialValue(name) {
  if (!name) return ''
  try {
    const file = join(homedir(), '.dsh/.credentials.yaml')
    if (!existsSync(file)) return ''
    let inRefs = false
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (/^refs:\s*$/.test(line)) { inRefs = true; continue }
      if (inRefs && /^[A-Za-z]/.test(line)) break
      if (!inRefs) continue
      const m = line.match(/^\s+([A-Z0-9_]+)\s*:\s*(.*)$/)
      if (m && m[1] === name) {
        let v = m[2].trim()
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
        return v
      }
    }
  } catch { /* 读不到就当没有 */ }
  return ''
}

function envFileValue(name) {
  if (!name) return ''
  try {
    const file = join(homedir(), '.dsh/.env')
    if (!existsSync(file)) return ''
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/)
      if (m && m[1] === name) return m[2].trim().replace(/^['"]|['"]$/g, '')
    }
  } catch { /* 读不到就当没有，不影响探活 */ }
  return ''
}

export function keyOf(c) {
  if (!c.keyEnv) return { key: '', from: '' }
  const saved = credentialValue(c.keyEnv)
  if (saved) return { key: saved, from: 'DSH 凭据' }
  if (process.env[c.keyEnv]) return { key: process.env[c.keyEnv], from: 'env' }
  const v = envFileValue(c.keyEnv)
  if (v) return { key: v, from: '~/.dsh/.env' }
  return { key: '', from: '' }
}

function headersFor(c) {
  const { key } = keyOf(c)
  return key ? { authorization: `Bearer ${key}` } : {}
}

/** GET /v1/models：返回 ok / 耗时 / 上下文长度；失败带一句人话原因 */
export async function probe(c, { timeoutMs = 8000 } = {}) {
  const t0 = Date.now()
  const k = keyOf(c)
  const hasKey = Boolean(k.key)
  try {
    const r = await fetch(`${c.baseURL}/models`, {
      headers: headersFor(c),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const ms = Date.now() - t0
    if (!r.ok) {
      const text = await r.text().catch(() => '')
      const hint = r.status === 401 || r.status === 403
        ? (c.keyEnv && !hasKey ? `没有 ${c.keyEnv}（DSH 凭据 / 环境 / ~/.dsh/.env 都没有）` : 'key 被拒')
        : ''
      return { ok: false, ms, status: r.status, error: `${r.status}${hint ? ` · ${hint}` : ''}`, keyFrom: k.from, body: text.slice(0, 200) }
    }
    const j = await r.json()
    const one = (j.data || [])[0] || {}
    return {
      ok: true,
      ms,
      status: r.status,
      model: one.id || c.model,
      maxModelLen: Number(one.max_model_len) || 0,
      count: (j.data || []).length,
      keyed: hasKey,
      keyFrom: k.from,
    }
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: e?.name === 'TimeoutError' ? `超时 ${timeoutMs} ms` : String(e?.cause?.code || e?.message || e) }
  }
}

/** 发一条最短对话（真花机器时间，按钮触发，不进体检） */
export async function testChat(c, { timeoutMs = 120000 } = {}) {
  const t0 = Date.now()
  try {
    const r = await fetch(`${c.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headersFor(c) },
      body: JSON.stringify({
        model: c.model,
        messages: [{ role: 'user', content: '只回两个字：在' }],
        max_tokens: 512,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const ms = Date.now() - t0
    const text = await r.text()
    if (!r.ok) {
      return { ok: false, channel: c.id, ms, stage: 'upstream', error: `${r.status} ${text.slice(0, 200)}` }
    }
    let reply = ''
    try {
      const j = JSON.parse(text)
      reply = j.choices?.[0]?.message?.content || ''
    } catch { reply = text.slice(0, 120) }
    const text2 = String(reply).trim()
    return {
      ok: true,
      channel: c.id,
      ms,
      reply: text2.slice(0, 200),
      note: text2 ? '' : '回复是空的（思考把 token 吃光了；能连上就是通的）',
    }
  } catch (e) {
    return { ok: false, channel: c.id, ms: Date.now() - t0, stage: 'fetch', error: e?.name === 'TimeoutError' ? `超时 ${timeoutMs} ms` : String(e?.cause?.code || e?.message || e) }
  }
}

export function byId(id) {
  return CHANNELS.find((c) => c.id === id) || null
}
