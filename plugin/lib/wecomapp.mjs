/**
 * lib/wecomapp.mjs —— 企业微信「自建应用」发原生图片
 * ============================================================================
 * 为什么单独写这一层：
 *   dsh-im 的 `dshIm` 服务只公开了 send(botId,targetId,text) —— 主动推送只能发文字。
 *   它的渠道适配器内部其实有 sendImage，但没有暴露给别的插件；`dsh_im_return_file`
 *   又只在一个 IM 回合结束时投递，管不到「我在别的会话里主动推一条」。
 *   所以这里按企业微信自建应用的官方接口补一条最小通路：
 *     gettoken → media/upload(type=image) → message/send(msgtype=image)
 *   凭证复用 dsh-im 已经配好的同一套（corpId / agentId / secretRef），不新增配置。
 *
 * 只做「发一张图给一个 userid」，不做上传以外的事；渠道不是企业微信应用时调用方跳过。
 * 回退：删掉本文件 + im.mjs 里那三行调用即可，不影响文字通道。
 * ============================================================================
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { basename, extname } from 'node:path'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CONFIG_PATH = join(DSH_HOME, 'integrations', 'dsh-wecom-app', 'config.json')
const SECRET_PATH = join(DSH_HOME, '.credentials.yaml')
const API = 'https://qyapi.weixin.qq.com'
// ⚠️ 企业微信后台有「可信 IP」白名单，这台 Mac 的出口 IP 不在里面，所以 dsh-im 的
//    配置里挂了一个本机反代（apiBaseUrl，通常 http://127.0.0.1:18888，由 power-butler
//    的 SSH 隧道维持）。发图必须走同一个 base，直连 qyapi 会 60020 被拒。
const apiBase = (bot) => String(bot?.apiBaseUrl || API).replace(/\/+$/, '')

const tokenCache = new Map() // corpId|secretRef -> { token, at }

function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

/**
 * 从 ~/.dsh/.credentials.yaml 的 refs 段里取一个密钥。
 * 只认 `  KEY: value` 这种两格缩进的简单映射（宿主写的就是这个格式）。
 */
export function credentialRef(ref) {
  try {
    const text = readFileSync(SECRET_PATH, 'utf8')
    const re = new RegExp(`^\\s{2}${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*(.+?)\\s*$`, 'm')
    const m = text.match(re)
    if (!m) return ''
    return m[1].replace(/^['"]|['"]$/g, '').trim()
  } catch { return '' }
}

export function wecomAppBot(botId) {
  const c = readJson(CONFIG_PATH)
  const bots = Array.isArray(c?.bots) ? c.bots : []
  return bots.find((b) => b && b.botId === botId) || null
}

async function getToken(bot) {
  const key = `${bot.corpId}|${bot.secretRef}`
  const hit = tokenCache.get(key)
  if (hit && Date.now() - hit.at < 7_000_000) return hit.token
  const secret = credentialRef(bot.secretRef)
  if (!secret) throw new Error(`读不到企业微信密钥（${bot.secretRef}）`)
  const url = `${apiBase(bot)}/cgi-bin/gettoken?corpid=${encodeURIComponent(bot.corpId)}&corpsecret=${encodeURIComponent(secret)}`
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  const j = await r.json()
  if (Number(j.errcode ?? 0) !== 0 || !j.access_token) throw new Error(`gettoken 失败：${j.errmsg || r.status}`)
  tokenCache.set(key, { token: j.access_token, at: Date.now() })
  return j.access_token
}

const MIME = { '.gif': 'image/gif', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }

async function uploadImage(bot, filePath) {
  const token = await getToken(bot)
  const bytes = readFileSync(filePath)
  const form = new FormData()
  const type = MIME[extname(filePath).toLowerCase()] || 'image/gif'
  form.append('media', new Blob([bytes], { type }), basename(filePath))
  const r = await fetch(`${apiBase(bot)}/cgi-bin/media/upload?access_token=${encodeURIComponent(token)}&type=image`, {
    method: 'POST', body: form, signal: AbortSignal.timeout(60_000),
  })
  const j = await r.json()
  if (!j.media_id) throw new Error(`media/upload 失败：${j.errmsg || r.status}（${j.errcode ?? ''}）`)
  return j.media_id
}

/**
 * 给一个企业微信 userid 发一张原生图片。
 * @param {object} o
 * @param {string} o.botId    dsh-im 的 botId（wecomapp_…）
 * @param {string} o.target   route.chatId，也就是企业微信 userid（如 example-user）
 * @param {string} o.filePath 本地图片（gif/png/jpg/webp）
 */
export async function sendWecomAppImage({ botId, target, filePath } = {}) {
  const bot = wecomAppBot(botId)
  if (!bot) return { ok: false, error: `dsh-im 里没有这个企业微信应用（${botId}）` }
  if (!target) return { ok: false, error: '缺少接收人 userid' }
  if (!filePath || !existsSync(filePath)) return { ok: false, error: `图片不存在：${filePath}` }
  try {
    const mediaId = await uploadImage(bot, filePath)
    const token = await getToken(bot)
    const r = await fetch(`${apiBase(bot)}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        touser: target,
        msgtype: 'image',
        agentid: Number(bot.agentId),
        image: { media_id: mediaId },
      }),
      signal: AbortSignal.timeout(20_000),
    })
    const j = await r.json()
    const errcode = Number(j.errcode ?? 0)
    if (errcode !== 0) return { ok: false, error: `message/send 失败：${j.errmsg || r.status}`, errcode }
    if (Array.isArray(j.invaliduser) && j.invaliduser.length) {
      return { ok: false, error: `没送达：${j.invaliduser.join(', ')}`, errcode: 81013 }
    }
    return { ok: true, mediaId, file: filePath }
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 300) }
  }
}
