/**
 * lib/feishu-apps.mjs —— 飞书应用「档案卷」：一个 app_id/secret 一档，随时切
 * ============================================================================
 * 2026-11-19 主人：「当前这个飞书账号可能这个月的 API 调用额度用完，临时切换这个，
 * 在设置台里面可以随时切换……飞书云文档插件和你这个世界之眼插件里面的飞书云文档功能」
 *
 * 为什么不做一套新凭证体系：
 *   飞书那条线有**两个读者**——世界之眼自己（机器人心跳 / 云文档同步，读 lib/ 里的
 *   readEnv()）和 dsh-feishu-docx 那个 CLI（它自己读同一份 .env）。两边都只认
 *   `~/.config/feishu-docx/.env` 里的 FEISHU_APP_ID / FEISHU_APP_SECRET /
 *   FEISHU_WE_APP_ID / FEISHU_WE_APP_SECRET。所以「切换」= 把这四行改写成新档，
 *   旧档原样存在档案卷里，一句话能切回来。不另开一份配置，免得三处各说各话。
 *
 *   · 档案卷：~/.config/feishu-docx/apps.json（0600）
 *   · 生效值：~/.config/feishu-docx/.env（切的时候先备份 .env.bak-feishu-app-<时间>）
 *   · app   = 文档/AI 那套（FEISHU_APP_ID+SECRET，dsh-feishu-docx 用它）
 *   · bot   = 世界之眼专用应用（FEISHU_WE_APP_ID+SECRET）；不填就同 app
 * ============================================================================
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const ENV_FILE = join(homedir(), '.config', 'feishu-docx', '.env')
export const APPS_FILE = join(homedir(), '.config', 'feishu-docx', 'apps.json')

export const tail6 = (v) => {
  const s = String(v || '')
  return s.length <= 8 ? s : `…${s.slice(-6)}`
}
const mask = (v) => (v ? `${String(v).slice(0, 4)}…${String(v).slice(-4)}` : '')

/** 原样读 .env（保留行序和注释，写回时只改命中的那几行） */
export function readEnvLines(file = ENV_FILE) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n')
}

export function readEnvMap(file = ENV_FILE) {
  const out = {}
  for (const line of readEnvLines(file)) {
    const s = line.trim()
    if (!s || s.startsWith('#')) continue
    const i = s.indexOf('=')
    if (i > 0) out[s.slice(0, i).trim()] = s.slice(i + 1).trim()
  }
  return out
}

/** 改写若干键：命中就替换那一行，没命中就追加在最末（文件权限保持 0600） */
export function writeEnvKeys(patch, file = ENV_FILE) {
  const lines = readEnvLines(file)
  const left = { ...patch }
  const out = lines.map((line) => {
    const s = line.trim()
    if (!s || s.startsWith('#')) return line
    const i = s.indexOf('=')
    if (i < 0) return line
    const k = s.slice(0, i).trim()
    if (!Object.prototype.hasOwnProperty.call(left, k)) return line
    const v = String(left[k] ?? '')
    delete left[k]
    return `${k}=${v}`
  })
  while (out.length && out[out.length - 1] === '') out.pop()
  for (const [k, v] of Object.entries(left)) out.push(`${k}=${String(v ?? '')}`)
  mkdirSync(dirname(file), { recursive: true })
  try { if (existsSync(file)) copyFileSync(file, `${file}.bak-feishu-app-${new Date().toISOString().replace(/[:.]/g, '-')}`) } catch { /* 备份失败不拦切换 */ }
  writeFileSync(file, `${out.join('\n')}\n`, 'utf8')
  try { chmodSync(file, 0o600) } catch { /* 权限改不了也不影响 */ }
  return file
}

function readJson(p, fb) {
  try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fb } catch { return fb }
}
function writeJson(p, v) {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`, 'utf8')
  try { chmodSync(p, 0o600) } catch { /* ignore */ }
}

/** 第一次用：把 .env 里现在生效的那对档位收进档案卷（host 一档、bot 一档） */
export function seedFromEnv() {
  const env = readEnvMap()
  const app = { id: env.FEISHU_APP_ID || '', secret: env.FEISHU_APP_SECRET || '' }
  const bot = { id: env.FEISHU_WE_APP_ID || '', secret: env.FEISHU_WE_APP_SECRET || '' }
  /* 一档 = 一整套（文档那对 + 机器人那对）。旧的两对是同一个租户的两个应用，
     合成一档存着，切回旧号时两对一起还原——不拆成两行，免得「切到机器人那档」把文档那条腿丢了。 */
  const apps = []
  if (app.id || bot.id) apps.push({ key: 'main', label: '旧号（10-23 起）', app: app.id ? app : null, bot: bot.id ? bot : null, note: '世界之眼专用 app cli_a924…，dsh-feishu-docx 用 cli_a952…' })
  return { version: 1, active: apps[0]?.key || '', apps }
}

export function loadApps() {
  let store = readJson(APPS_FILE, null)
  /* 迁移：第一版种子把「只有机器人那一对」单独存成了 we 档，和 main 的 bot 重复。
     同一个 bot 已经出现在另一档里、自己又没有 app 的，就是那条冗余，删掉。 */
  if (store && Array.isArray(store.apps)) {
    const bots = new Set(store.apps.filter((a) => a.app?.id).map((a) => a.bot?.id).filter(Boolean))
    const before = store.apps.length
    store.apps = store.apps.filter((a) => a.app?.id || !bots.has(a.bot?.id))
    if (store.apps.length !== before) {
      if (!store.apps.some((a) => a.key === store.active)) store.active = store.apps[0]?.key || ''
      writeJson(APPS_FILE, store)
    }
  }
  if (!store || !Array.isArray(store.apps)) {
    store = seedFromEnv()
    if (store.apps.length) writeJson(APPS_FILE, store)
  }
  return store
}

export function saveApps(store) {
  writeJson(APPS_FILE, store)
  return store
}

/** 给控制台看的视图：密文只留头尾，够认人不够拿走 */
export function appsView() {
  const store = loadApps()
  const env = readEnvMap()
  const live = { doc: env.FEISHU_APP_ID || '', bot: env.FEISHU_WE_APP_ID || '' }
  return {
    ok: true,
    active: store.active || '',
    envFile: ENV_FILE,
    appsFile: APPS_FILE,
    live: { docTail: tail6(live.doc), botTail: tail6(live.bot) },
    apps: (store.apps || []).map((a) => ({
      key: a.key,
      label: a.label || a.key,
      appIdTail: tail6(a.app?.id || ''),
      appId: a.app?.id || '',          // app_id 不是密钥，控制台可以显示全的
      secretMask: mask(a.app?.secret || a.bot?.secret || ''),
      botId: a.bot?.id || '',
      botTail: tail6(a.bot?.id || ''),
      chatId: a.chatId || a.bot?.chatId || '',
      isActive: a.key === store.active,
      note: a.note || '',
    })),
  }
}

/** 加/改一档。key 不填就按 app_id 尾号生成。 */
export function upsertApp({ key, label, appId, appSecret, botAppId, botAppSecret, chatId, note } = {}) {
  if (!appId || !appSecret) return { ok: false, error: 'appId / appSecret 都要给' }
  const store = loadApps()
  const k = String(key || `app-${String(appId).slice(-6)}`).trim()
  const entry = {
    key: k,
    label: String(label || k),
    app: { id: String(appId).trim(), secret: String(appSecret).trim() },
    bot: botAppId && botAppSecret ? { id: String(botAppId).trim(), secret: String(botAppSecret).trim() } : null,
    ...(chatId ? { chatId: String(chatId).trim() } : {}),
    note: String(note || ''),
  }
  const i = store.apps.findIndex((a) => a.key === k)
  if (i >= 0) store.apps[i] = { ...store.apps[i], ...entry }
  else store.apps.push(entry)
  saveApps(store)
  return { ok: true, key: k, apps: appsView() }
}

export function removeApp(key) {
  const store = loadApps()
  if (store.active === key) return { ok: false, error: '这档正在生效，先切走再删' }
  const n = store.apps.length
  store.apps = store.apps.filter((a) => a.key !== key)
  if (store.apps.length === n) return { ok: false, error: `没有这一档：${key}` }
  saveApps(store)
  return { ok: true, apps: appsView() }
}

/* ── 文档落点：不同租户的 wiki 空间互相看不见 ──────────────────────────────
   2026-11-19 主人：「这个新账号只做临时创建云文档和聊天」。
   新号自己一个租户，旧知识库的 spaceId / 分区 token 在它下面全是 403，
   所以换档时文档落点也要跟着换：这一档记了 wiki 就照 wiki 建，没记就落到
   「我的空间」里的文件夹（feishuEnsureFolder 那条老路，跨租户也能用）。 */
const WORLD_ROOT = join(homedir(), '.dsh', 'world-eye')
const CONFIG_FILE = join(WORLD_ROOT, 'config.json')

function applyDocTarget(profile) {
  const cfg = readJson(CONFIG_FILE, null)
  if (!cfg || !cfg.feishu) return { skipped: 'no-config' }
  const doc = profile?.doc || null
  const before = { mode: cfg.feishu.mode || '', spaceId: cfg.feishu.spaceId || '', chatId: cfg.feishu.bot?.chatId || '', app: cfg.feishu.bot?.app || '' }
  if (doc && doc.mode) {
    cfg.feishu.mode = doc.mode
    if (doc.spaceId) cfg.feishu.spaceId = doc.spaceId
    else delete cfg.feishu.spaceId
  } else {
    /* 备用号没记 wiki：落到我的空间文件夹，别拿旧租户的 spaceId 去撞 403 */
    cfg.feishu.mode = 'folder'
    delete cfg.feishu.spaceId
  }
  /* 聊天窗口也跟着换：不同租户的机器人在不同的群里，chat_id 不能沿用旧号。
     （2026-11-20：备用号是新租户「用户278170的组织」，旧窗口 oc_95c8… 它根本进不去，发过去是 230002。） */
  const chatId = profile?.chatId || profile?.bot?.chatId || ''
  if (profile?.app?.id || profile?.bot?.id || chatId) {
    cfg.feishu.bot = {
      ...(cfg.feishu.bot || {}),
      ...((profile?.bot?.id || profile?.app?.id) ? { app: profile.bot?.id || profile.app.id } : {}),
      ...(chatId ? { chatId, openId: chatId } : {}),
    }
  }
  if (before.mode === cfg.feishu.mode && before.spaceId === (cfg.feishu.spaceId || '') && before.chatId === (cfg.feishu.bot?.chatId || '') && before.app === (cfg.feishu.bot?.app || '')) return { unchanged: true }
  try {
    copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.bak-feishu-app-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    writeFileSync(CONFIG_FILE, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
  } catch (e) { return { error: String(e?.message || e) } }
  return { from: before, to: { mode: cfg.feishu.mode, spaceId: cfg.feishu.spaceId || '', chatId: cfg.feishu.bot?.chatId || '', app: cfg.feishu.bot?.app || '' } }
}

/**
 * 真正切过去：把 .env 四行改写成这一档，档案卷记下 active。
 * 两个读者（世界之眼 / dsh-feishu-docx CLI）都是每次用的时候现读 .env，
 * 所以切完下一句话就生效；长连接那边另有一拍检查（lib/feishu-ws.mjs）。
 */
/**
 * 邀谁当管理也要跟着档走（2026-11-20 主人：「alt2 建云文档自动邀请主账号」）。
 * 同租户用 open_id；**跨租户只有 union_id 真能落**（email 两个租户都回 1063001，别再试）。
 * 每档在 apps.json 里写 grant.{openids,emails,unionids}，切档时整组换，
 * 免得拿旧租户的 id 去邀（那种 id 会 code=0 但根本不在成员列表里）。
 * 单数键（FEISHU_GRANT_OPENID/EMAIL）历史遗留，这里显式清空，避免和复数键叠加。
 */
export function grantEnvPatch(profile) {
  const grant = profile?.grant || {}
  const asList = (v) => (Array.isArray(v) ? v : [v]).map((x) => String(x || '').trim()).filter(Boolean)
  return {
    FEISHU_GRANT_OPENIDS: asList(grant.openids || grant.openid).join(','),
    FEISHU_GRANT_EMAILS: asList(grant.emails || grant.email).join(','),
    FEISHU_GRANT_UNIONIDS: asList(grant.unionids || grant.unionid).join(','),
    FEISHU_GRANT_OPENID: '',
    FEISHU_GRANT_EMAIL: '',
    FEISHU_GRANT_UNIONID: '',
  }
}

export function activateApp(key) {
  const store = loadApps()
  const a = (store.apps || []).find((x) => x.key === key)
  if (!a) return { ok: false, error: `没有这一档：${key}` }
  const doc = a.app || a.bot
  const bot = a.bot || a.app
  if (!doc?.id || !doc?.secret) return { ok: false, error: `这一档缺凭证：${key}` }
  const patch = {
    FEISHU_APP_ID: doc.id,
    FEISHU_APP_SECRET: doc.secret,
    FEISHU_WE_APP_ID: bot.id,
    FEISHU_WE_APP_SECRET: bot.secret,
    ...grantEnvPatch(a),
  }
  writeEnvKeys(patch)
  store.active = key
  saveApps(store)
  const docTarget = applyDocTarget(a)
  return { ok: true, active: key, switched: { doc: tail6(doc.id), bot: tail6(bot.id) }, docTarget, envFile: ENV_FILE, apps: appsView() }
}

/* ── 探活：切之前先问一句「这把钥匙能不能开门」 ──────────────────────────── */

const baseOf = (domain) => (/larksuite/i.test(domain || '') ? 'https://open.larksuite.com/open-apis' : 'https://open.feishu.cn/open-apis')

/**
 * 拿 token → 看它能不能列会话、能不能进知识库。
 * 返回里把「docs」单独列出来：世界之眼同步要能进 wiki 空间（feishu.spaceId），
 * 新 app 得先被加进那个知识库的管理员，不然 token 是好的、文档照样 403。
 */
export async function probeApp(entry = {}, { spaceId = '' } = {}) {
  const env = readEnvMap()
  const id = entry.appId || entry.app?.id || env.FEISHU_APP_ID || ''
  const secret = entry.appSecret || entry.app?.secret || env.FEISHU_APP_SECRET || ''
  if (!id || !secret) return { ok: false, error: '缺 app_id / app_secret' }
  const base = baseOf(env.FEISHU_DOMAIN)
  const out = { ok: false, appId: id, appIdTail: tail6(id), steps: [] }
  try {
    const r = await (await fetch(`${base}/auth/v3/tenant_access_token/internal`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: id, app_secret: secret }),
    })).json()
    out.steps.push({ step: 'token', code: r.code, msg: r.msg || 'ok' })
    if (r.code !== 0) { out.error = `${r.code} ${r.msg || ''}`; return out }
    const H = { authorization: `Bearer ${r.tenant_access_token}` }
    const chats = await (await fetch(`${base}/im/v1/chats?page_size=20`, { headers: H })).json()
    out.steps.push({ step: 'im.chats', code: chats.code, msg: chats.msg || 'ok' })
    out.chats = (chats.data?.items || []).map((c) => ({ chatId: c.chat_id, name: c.name || '', mode: c.chat_mode, type: c.chat_type }))
    if (spaceId) {
      const w = await (await fetch(`${base}/wiki/v2/spaces/${encodeURIComponent(spaceId)}`, { headers: H })).json()
      out.steps.push({ step: 'wiki.space', code: w.code, msg: w.msg || 'ok' })
      out.wiki = { code: w.code, name: w.data?.space?.name || '' }
    }
    out.ok = r.code === 0
    return out
  } catch (e) {
    out.error = String(e?.message || e)
    return out
  }
}
