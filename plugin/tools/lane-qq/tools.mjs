// World Eye tool definitions. The host injects dependencies and owns registration.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { legacyMemoryReadable } from '../../kernel/memory-write-lock.mjs'
import { refreshLegacyMemoryProjection } from '../../lib/host/memory-projection.mjs'

export function registerQq(tool, deps) {
  tool({
    name: 'eye_qq',
    description: 'QQ 日常聊天窗口（走本机 NapCat 的 OneBot 接口）。'
      + 'action=status 看通没通（登录号/白名单/最近几条）；'
      + 'action=send 给主人发一句（默认发白名单第一个号，可传 userId）；'
      + 'action=recent 回看最近聊了什么（n 条）；'
      + 'action=history 翻更早的聊天记录（按天数 + 关键词，跨很多天也行）——'
      + '提示词里只带最近一段，往前的事用这个查，别凭空回忆。'
      + '⚠️ 这个窗口是聊天用的：短、像说话、不报进度；工作的事回飞书。'
      + '⚠️ 只发白名单里的人，别人发来的一律不回（传 force 也只在主人当场点名时用）。',
    parameters: {
      action: { type: 'string', description: 'status / send / recent / history' },
      text: { type: 'string', description: 'send 时：正文（≤1800 字，长了自动分段；默认按正文配一张表情包，正文末尾写 [sticker:情绪] 指定，[sticker:无] 不配）' },
      userId: { type: 'string', description: 'send 时：发给谁（QQ 号；不传就发白名单第一个）' },
      sticker: { type: 'string', description: 'send 时配图：默认按正文自动挑；给情绪/名字（晚安、摸鱼）或用本地图片路径；写 无/none 不发' },
      n: { type: 'number', description: 'recent / history 时：回几条（recent 默认 12；history 默认 40）' },
      days: { type: 'number', description: 'history 时：翻最近多少天（默认 30）' },
      query: { type: 'string', description: 'history 时：只找含这个词的消息（可选）' },
      force: { type: 'boolean', description: '越过白名单/限速（只在他当场点名时用）' },
    },
    async execute(args) {
      const { cfg, existsSync, world } = deps
      const qq = await import('../../lib/qq.mjs')
      const c = qq.qqCfg(cfg())
      const root = world.root
      const a = String(args.action || 'status')
      if (a === 'status') return qq.qqStatus(c, root)
      if (a === 'recent') return { ok: true, messages: qq.qqRecent(root, Number(args.n) || 12) }
      if (a === 'history') {
        const messages = qq.qqHistory(root, {
          days: Number(args.days) || 30,
          query: String(args.query || ''),
          limit: Number(args.n) || 40,
        })
        return { ok: true, count: messages.length, messages }
      }
      if (a === 'send') {
        if (!c.enabled) return { ok: false, error: '没开（config.qq.enabled=false）：先装 NapCat 并配好再发' }
        if (!c.allowUsers.length) return { ok: false, error: '白名单空着（config.qq.allowUsers）：不发陌生人' }
        const to = String(args.userId || c.allowUsers[0] || '').trim()
        if (!to) return { ok: false, error: '没有收件人：config.qq.allowUsers 空着，也没传 userId' }
        let text = String(args.text || '').trim()
        if (!text) return { ok: false, error: '没有正文' }
        /* 表情包（2026-11-07 01:5x 主人：「你咋不发表情包啊」）：
           以前这里只发纯文本、工具说明里的「自动配一张」是空话。现在真配：
           默认按正文挑一张；正文末尾 [sticker:情绪] 指定，[sticker:无] 不发；传本地路径就直接用。
           图走 qqSend 的 base64（NapCat 在容器里读不到 Mac 路径）。 */
        let sticker = String(args.sticker || '').trim()
        const sm = text.match(/\s*\[sticker\s*[:：]\s*([^\]\n]{1,24})\]\s*$/i)
        if (sm) { sticker = sm[1].trim(); text = text.replace(sm[0], '').trim() }
        const off = /^(无|none|off|不发)$/i.test(sticker)
        let image = ''
        if (!off) {
          try {
            if (sticker && /[\\/]/.test(sticker) && existsSync(sticker)) image = sticker
            else if (sticker && !/^auto$/i.test(sticker)) image = await world.stickerFile(sticker)
            else image = await world.stickerForText(text)
          } catch { image = '' }
        }
        const r = await qq.qqSend(c, to, text, { root, force: Boolean(args.force), image: image || null })
        /* 2026-11-12 01:0x 主人「然后游戏得同步」：真实状态不能靠我记得手动写。
           每次 QQ 回话就是「在跟主人说话」的实证 —— 顺手碰一下 room，游戏那边立刻同步成 chat。 */
        try { world.writeRoom({ mode: 'chat', note: '在跟主人说话（QQ）' }, 'qq') } catch { /* 写不进不影响发消息 */ }
        world.logLine?.(`QQ ${r.ok ? `发出 ${r.parts || 1} 段` : `失败 ${r.error || ''}`} → ${to}${image ? ' +图' : ''}`)
        return { ...r, channel: 'qq', to, sticker: image || null }
      }
      return { ok: false, error: `不认识的 action：${a}（status / send / recent / history）` }
    },
  })
}

export function registerQqSessionTools(tool, { world, cfg, say, pluginDir, standby }) {
  const qqHome = world.root
  const stateDir = join(qqHome, 'state')
  registerStandby(tool, { world, cfg, say, pluginDir, standby, qqHome,
    qqLastFile: join(stateDir, 'qq-last-message.json'),
    qqLockFile: join(stateDir, 'qq.lock'),
    standbyFile: join(stateDir, 'qq-standby.json'),
  })
  registerQqHandover(tool, join(stateDir, 'qq-handover.md'))
}

function registerStandby(tool, deps) {
  tool({
    name: 'eye_standby',
    description: '待机：QQ 班回完一句后，挂着等他的下一句（不花模型钱、上下文保留在同一个会话里）。'
      + '调用后最多等 minutes 分钟：等到了就是下一句 QQ 话（当作新消息处理）；'
      + 'timeout 表示没人说话——你可以再待机、主动发一句，或者收工；'
      + 'stale 表示已经超过 qq.sessionMaxHours 没人说话（闲太久，不是聊太久），别回话，直接收工（下一句会起新班重算投影）；'
      + 'standdown 现在基本不发了（2026-11-11 13:4x 主人：「起班了我们现在这里的会话得保留」——飞书起班不再踢 QQ）；真收到只当一句提醒，不写交接、不收工。',
    parameters: {
      minutes: { type: 'number', description: '最多等几分钟（1–12，默认 10）' },
    },
    async execute(args) {
      const { cfg, pluginDir, qqHome, qqLastFile, qqLockFile, say, standby, standbyFile, world } = deps
      if (standby.waiter) return { ok: false, error: '已经在待机了' }
      /* 🔥 2026-11-07 01:5x 主人：「如果 QQ 会话用了好几天，上下文会不会太过时了」——
         会。待机等于把起手那天的记忆投影和聊天背景一直挂着。所以给会话设寿命：
         超过 qq.sessionMaxHours（默认 8 小时）就返回 stale，让这一班自己收工；
         下一句 QQ 话起新班，重算投影 + 带最近聊天历史，不会拿着几天前的自己聊天。 */
      const bornAt = (() => {
        try { const st = JSON.parse(readFileSync(qqLockFile, 'utf8')); return Number(st.startedAt || st.at || 0) } catch { return 0 }
      })()
      /* 💤 2026-11-07 02:19 主人：「不能换成聊天续命吗。除非没有聊天信息 24 个小时才换？」
         对，按「闲」算才对，不按「活多久」算：一直聊就是一直有人跟我说话，投影每句也重算，
         没有「上下文太旧」这回事。所以寿命改成 —— 空闲超过 qq.sessionMaxHours 才 stale。
         真会让我记不住前面的是上下文大小，那条归 250k 的看护（qq.contextLimitTokens），不归这里。 */
      const lastAliveAt = (() => {
        const last = (() => { try { return Number(JSON.parse(readFileSync(qqLastFile, 'utf8')).at) || 0 } catch { return 0 } })()
        return Math.max(bornAt, last)
      })()
      const maxHours = Math.max(1, Number(cfg()?.qq?.sessionMaxHours) || 24)
      const ageHours = bornAt ? (Date.now() - bornAt) / 3600_000 : 0
      const idleHours = lastAliveAt ? (Date.now() - lastAliveAt) / 3600_000 : 0
      if (idleHours > maxHours) {
        say(`[待机] 已经 ${idleHours.toFixed(1)} 小时没说话了（上限 ${maxHours}，这一班活了 ${ageHours.toFixed(1)} 小时）→ 该收工换新班`)
        return {
          ok: true, reason: 'stale', idleHours: Number(idleHours.toFixed(1)), ageHours: Number(ageHours.toFixed(1)), maxHours,
          note: '这段会话闲太久了（不是你聊太久），投影和聊天背景停在起手那一刻。不用跟他说「换会话」：写一行 eye_qq_handover 或不写都行，直接收工。下一句 QQ 会起新班，投影和最近聊天都会重算。',
        }
      }
      const minutes = Math.min(12, Math.max(1, Number(args.minutes) || 10))
      const beat = () => {
        try {
          mkdirSync(dirname(standbyFile), { recursive: true })
          writeFileSync(standbyFile, JSON.stringify({ pid: process.pid, at: Date.now(), minutes }), 'utf8')
        } catch { /* 心跳写不进不影响待机 */ }
      }
      beat()
      say(`[待机] 开始等 ${minutes} 分钟（pid=${process.pid}，这段会话已 ${ageHours.toFixed(1)} 小时）`)
      const timerBeat = setInterval(beat, 60_000)
      timerBeat.unref?.()
      /* 2026-11-11 13:2x 主人：「为啥要重读」「挂着不花钱才对」——
         以前每 12 分钟等满就把控制权交回模型：交回那一刻要重读整段对话，是花钱的。
         现在静默续期：等满不返回，原地接着等下一轮；只有真来消息、standdown/rotate 才交回。
         没有上限：一直等，直到真有消息 / standdown / rotate / stale 才返回 —— 这才是「待机无消耗」。
         （2026-11-11 13:2x 主人：「待机应该是无消耗」。要调试可以设 QQ_STANDBY_CAP_MS 给个上限。） */
      const capMs = Number(process.env.QQ_STANDBY_CAP_MS) > 0
        ? Math.max(minutes * 60_000, Number(process.env.QQ_STANDBY_CAP_MS))
        : Infinity
      const startedWait = Date.now()
      let out = null
      for (;;) {
        out = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            if (standby.waiter?.timer === timer) {
              standby.waiter = null
              resolve({ ok: true, reason: 'timeout', waitedMinutes: minutes })
            }
          }, minutes * 60_000)
          standby.waiter = { resolve, timer }
        })
        if (out?.reason !== 'timeout') break
        if (Date.now() - startedWait >= capMs) {
          out.waitedTotalMinutes = Math.round((Date.now() - startedWait) / 60000)
          break
        }
        say(`[待机] 静默续期（已等 ${Math.round((Date.now() - startedWait) / 60000)} 分钟，不叫模型）`)
      }
      clearInterval(timerBeat)
      /* 2026-11-11 03:2x：待机结束不要删心跳文件 —— 值守按「3 分钟内还活着」判断我在不在干活，
         删掉会让「刚 timeout、正准备下一次待机」的空档被当成在干活，于是长哑提醒误报
         （今晚 03:24 / 03:36 连着两次）。写一个已收尾的戳，让 at 自然过期。 */
      try { writeFileSync(standbyFile, JSON.stringify({ pid: process.pid, at: Date.now(), minutes: 0, ended: true }), 'utf8') } catch { /* ignore */ }
      if (out?.reason === 'message') {
        /* 🕰️ 2026-11-07 01:5x 主人：「两个会话得了，就是得解决记忆时间感知分裂」
           「比如飞书干了一个视频做完了，QQ 还以为那个视频没干呢」。
           待机会话的上下文可能停在几小时前（投影、手上在做的活都是旧的）。
           被叫醒这一刻先按他的新话重算一次投影，把「现在」和最新的记忆一起交给这一轮，
           不让它拿旧的自己答。 */
        out.now = new Date().toLocaleString('zh-CN', { hour12: false })
        out.ageMinutes = bornAt ? Math.round((Date.now() - bornAt) / 60000) : 0
        /* 他真说话了 = 真实状态就是「在跟主人说话」（不靠我记得写 room）。 */
        try { world.writeRoom({ mode: 'chat', note: '在跟主人说话（QQ）' }, 'qq') } catch { /* ignore */ }
        const projection = refreshLegacyMemoryProjection(qqHome, { pluginDir, cue: out.text, limit: 1600 })
        if (!legacyMemoryReadable(qqHome)) {
          out.projectionNote = '（需要确认其它车道的进度时，请通过 eye_recall 查共享记忆。）'
        } else if (projection) {
          out.projectionRefreshed = projection
          out.projectionNote = '（这是本次被叫醒时重算的记忆投影。请用它确认刚发生的事。）'
        }
      }
      say(`[待机] 返回 reason=${out?.reason || '?'}${out?.reason === 'message' ? ` 文本=${String(out.text || '').slice(0, 60)}` : ''}`)
      return out
    },
  })
}

function registerQqHandover(tool, qqHandoverFile) {
  tool({
    name: 'eye_qq_handover',
    description: 'QQ 会话到上下文上限（250k）时写交接：把这段聊天聊到哪、说定的事、没说完的，压缩成几行。'
      + '写在这里的东西，下一个 QQ 班会作为「上一段聊天留下的」直接读到。写完就收工。',
    parameters: {
      content: { type: 'string', description: '交接正文（几行就够，别抄全文）' },
    },
    async execute(args) {
      const text = String(args.content || '').trim()
      if (!text) return { ok: false, error: '没有正文' }
      try {
        mkdirSync(dirname(qqHandoverFile), { recursive: true })
        writeFileSync(qqHandoverFile, `<!-- ${new Date().toISOString()} -->\n${text.slice(0, 4000)}\n`, 'utf8')
        return { ok: true, file: qqHandoverFile, chars: text.length }
      } catch (e) { return { ok: false, error: String(e?.message || e) } }
    },
  })
}
