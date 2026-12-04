/**
 * lib/im.mjs —— 说话：把话送到主人的手机上
 * ============================================================================
 * 两条路，一条断了走另一条：
 *   ① 同一个 Host 里的 dsh-im 主动投递服务（`ctx.get('dshIm')`）—— 最稳，能多目标、能分渠道格式
 *   ② 不在 Host 里（独立 CLI / launchd 定时）就调用本机的 `dsh-im-push wecom --file` 命令
 *
 * 平台格式（本机实测）：
 *   · 企业微信应用：只吃纯文本（Markdown 会把星号原样露出来）
 *   · 微信 / 飞书：能吃 markdown
 *   · 长度：企微约 680 字（2048 字节）、微信 1700 字、飞书 4000 字 —— 超了按块切，不硬塞
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const channelOf = (ch) => {
  const c = String(ch || '').toLowerCase()
  if (c.includes('wecom') || c.includes('wework')) return 'wecom'
  if (c.includes('feishu') || c.includes('lark')) return 'feishu'
  if (c.includes('weixin') || c.includes('wechat') || c === 'wx') return 'weixin'
  return 'plain'
}

export const formatFor = (ch) => (channelOf(ch) === 'wecom' ? 'plain' : 'markdown')

const LIMITS = { wecom: { bytes: 1800 }, weixin: { chars: 1700 }, feishu: { chars: 4000 }, plain: { chars: 1900 } }

const fits = (s, lim) => (lim.bytes ? Buffer.byteLength(s, 'utf8') <= lim.bytes : s.length <= lim.chars)

export function packText(text, ch) {
  const lim = LIMITS[channelOf(ch)] || LIMITS.plain
  const raw = String(text ?? '')
  if (fits(raw, lim)) return raw ? [raw] : []
  const blocks = raw.split(/\n(?=\S)/) // 按自然段切，尽量不把一句话劈开
  const out = []
  let cur = ''
  for (const b of blocks) {
    const piece = cur ? `${cur}\n${b}` : b
    if (fits(piece, lim)) { cur = piece; continue }
    if (cur) out.push(cur)
    if (fits(b, lim)) { cur = b; continue }
    // 单段就超限：按长度硬切
    let rest = b
    while (rest.length) {
      let n = Math.min(rest.length, lim.chars || Math.floor(lim.bytes / 3))
      let cut = rest.slice(0, n)
      const nl = cut.lastIndexOf('\n')
      if (nl > n * 0.6) cut = cut.slice(0, nl)
      out.push(cut)
      rest = rest.slice(cut.length)
    }
    cur = ''
  }
  if (cur) out.push(cur)
  return out
}

export const imService = (ctx) => {
  try {
    const svc = ctx?.get?.('dshIm')
    if (svc && typeof svc.send === 'function') return svc
  } catch { /* 没装 dsh-im */ }
  return null
}

async function targetsFor(ctx, specs = []) {
  const svc = imService(ctx)
  const out = []
  if (!svc) return out
  let bots = []
  try { bots = (await svc.listBots()) || [] } catch { bots = [] }
  for (const spec of specs) {
    const i = String(spec).indexOf('/')
    const botId = i > 0 ? String(spec).slice(0, i) : ''
    const targetId = i > 0 ? String(spec).slice(i + 1) : String(spec)
    let bot = botId
    if (!bot) bot = bots.find((b) => b && b.botId)?.botId || ''
    if (!bot || !targetId) continue
    const b = bots.find((x) => x.botId === bot)
    // ⭐ 2026-10-24 03:3x：发图要的是渠道里的真实会话号（企业微信 userid / 飞书 chatId），
    //    不能拿 tgt_… 这个 dsh-im 内部 id 去调渠道接口。这里顺手把 route 取出来，
    //    取不到就算了，文字照发。
    let routeChatId = ''
    try {
      const ts = (await svc.listTargets(bot)) || []
      const hit = ts.find((t) => t && t.targetId === targetId)
      routeChatId = String(hit?.route?.chatId || '')
    } catch { /* 没 route 只影响发图 */ }
    out.push({ botId: bot, targetId, routeChatId, channel: String(b?.channel || '') })
  }
  return out
}

/** 各渠道发原生图片；暂时只通了企业微信应用，别的渠道老实报 unsupported。 */
async function sendImageTo(target, sticker, log = () => {}) {
  if (!sticker) return null
  // ⚠️ channelOf('wecomapp') 会归到 'wecom'，发图这里必须看原始渠道名
  const raw = String(target.channel || '').toLowerCase()
  const ch = raw || channelOf(target.channel)
  if (raw !== 'wecomapp') return { channel: ch, ok: false, skipped: 'channel-unsupported' }
  try {
    const { sendWecomAppImage } = await import('./wecomapp.mjs')
    const r = await sendWecomAppImage({ botId: target.botId, target: target.routeChatId, filePath: sticker })
    log(`IM 图片 → ${ch}：${r.ok ? '已发' : `没发出（${r.error || ''}）`}`)
    return { channel: ch, ...r }
  } catch (e) {
    return { channel: ch, ok: false, error: String(e?.message || e) }
  }
}

/** 没有配置目标时，自动挑一个（优先企业微信 → 微信 → 飞书 → 第一个） */
async function autoTarget(ctx) {
  const svc = imService(ctx)
  if (!svc) return []
  try {
    const bots = (await svc.listBots()) || []
    const order = (ch) => {
      const c = channelOf(ch)
      return c === 'wecom' ? 0 : c === 'weixin' ? 1 : c === 'feishu' ? 2 : 3
    }
    const sorted = [...bots].sort((a, b) => order(a.channel) - order(b.channel))
    for (const b of sorted) {
      const ts = (await svc.listTargets(b.botId)) || []
      if (ts[0]?.targetId) {
        return [{
          botId: b.botId,
          targetId: ts[0].targetId,
          routeChatId: String(ts[0].route?.chatId || ''),
          channel: String(b.channel || ''),
        }]
      }
    }
  } catch { /* 没目标 */ }
  return []
}

function runCli(channel, text) {
  return new Promise((resolve) => {
    let file = ''
    try {
      const dir = mkdtempSync(join(tmpdir(), 'world-eye-im-'))
      file = join(dir, 'msg.txt')
      writeFileSync(file, text, 'utf8')
    } catch (e) { resolve({ ok: false, error: `写临时文件失败：${e?.message || e}` }); return }
    const child = spawn('dsh-im-push', [channel, '--file', file], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    child.stdout?.on('data', (b) => { out += String(b) })
    child.stderr?.on('data', (b) => { out += String(b) })
    child.on('error', (e) => resolve({ ok: false, error: `调不到 dsh-im-push：${e?.message || e}`, raw: out }))
    child.on('exit', (code) => resolve({ ok: code === 0, code, raw: out.slice(-800) }))
  })
}

/**
 * 发一条。
 * @returns { ok, delivered, failed, results:[{channel, ok, error?}] }
 */
export async function deliver(ctx, text, { targets = [], channel = 'wecom', sticker = '', log = () => {} } = {}) {
  const body = String(text ?? '').trim()
  if (!body) return { ok: false, error: '正文是空的' }
  const svc = imService(ctx)
  if (svc) {
    let list = await targetsFor(ctx, targets)
    if (!list.length) list = await autoTarget(ctx)
    if (!list.length) return { ok: false, error: 'dsh-im 里没有可用的投递目标（先让机器人跟主人聊一条，再到 dsh-im 设置里建目标）' }
    const results = []
    for (const t of list) {
      const fmt = formatFor(t.channel)
      const ch = channelOf(t.channel)
      const chunks = packText(body, t.channel)
      let okAll = true
      let lastErr = ''
      for (const [i, chunk] of chunks.entries()) {
        try {
          const r = await svc.send(t.botId, t.targetId, chunk, { format: fmt })
          if (!(r?.sent === true || r?.ok === true)) {
            okAll = false
            // 2026-11-02：以前只记 ok:false、error 留空，查「企微 delivered:0」时看不到原因。
            lastErr = String(r?.error || r?.reason || r?.code || JSON.stringify(r ?? {}).slice(0, 200))
            log(`IM → ${ch} 第 ${i + 1} 条没回执：${lastErr}`)
          }
          log(`IM → ${ch} 第 ${i + 1}/${chunks.length} 条（${chunk.length} 字，${fmt}）`)
          if (i < chunks.length - 1) await new Promise((r2) => setTimeout(r2, 350))
        } catch (e) {
          okAll = false
          lastErr = String(e?.message || e)
          log(`IM → ${ch} 第 ${i + 1} 条失败：${lastErr}`)
        }
      }
      // 文字之后补一张原生图片（企业微信应用）：dsh-im 的主动投递本身只带文字，
      // 这里单独走渠道接口把表情真发出去；没通的渠道不硬凑，标 skipped。
      const image = await sendImageTo(t, sticker, log)
      results.push({ channel: ch, ok: okAll, messages: chunks.length, ...(lastErr ? { error: lastErr } : {}), ...(image ? { image } : {}) })
    }
    const delivered = results.filter((r) => r.ok).length
    return { ok: delivered > 0, delivered, failed: results.length - delivered, results, via: 'dsh-im' }
  }
  // 没有宿主服务（独立 CLI / launchd）：走命令行
  const chunks = packText(body, channel)
  const results = []
  for (const [i, chunk] of chunks.entries()) {
    const r = await runCli(channel, chunk)
    log(`IM(CLI) → ${channel} 第 ${i + 1}/${chunks.length} 条：${r.ok ? '成功' : `失败 ${r.error || r.raw || ''}`}`)
    results.push({ channel, ok: r.ok, error: r.error || '' })
  }
  const delivered = results.filter((r) => r.ok).length
  return { ok: delivered > 0, delivered, failed: results.length - delivered, results, via: 'cli' }
}
