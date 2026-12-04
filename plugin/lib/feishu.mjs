/**
 * lib/feishu.mjs —— 把日记/简报同步到飞书云文档
 * ============================================================================
 * 主人 2026-10-22 说：「你的日记可以写到飞书文档里面……你可以自由创建文件夹文件文档」。
 * 所以这里做三件事，全部复用本机已装好的 `dsh-feishu-docx`（它持有 tenant_access_token）：
 *   ① 在「我的空间」建一个文件夹（没有就建一次，token 存进 state，不重复建）
 *   ② 每天每本（简报 / 公开日记 / 私人日记）建一篇云文档
 *   ③ 往同一篇文档里**增量追加**新写的那一段（cursor 记在 state，不重复不丢）
 *
 * 不直接发 HTTP 请求建文档：CLI 已经处理了权限、块结构、配色、表格，自己写一遍只会更差。
 * 只有「建文件夹」这一步 CLI 没做，这里补一个最小调用（open.feishu.cn / open.larksuite.com）。
 * ============================================================================
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/* ── DNS 兜底（2026-11-06 02:3x 主人：「飞书为啥同步失败，得修」）─────────────────
   这台机的系统解析（getaddrinfo）会整段失灵：node dns.lookup 全 ENOTFOUND，
   但 nslookup 直问路由器还能出 IP，按 IP 连 443 是通的（实测 302 / 67ms）。
   所以 fetch 失败且是解析问题时，用 nslookup 拿 IP 再自己发 https，SNI 保持真域名。 */
import { execFileSync } from 'node:child_process'
import https from 'node:https'

const _DNS = new Map()
function _ipOf(host) {
  if (_DNS.has(host)) return _DNS.get(host)
  let ip = null
  try {
    const out = execFileSync('/usr/bin/nslookup', [host], { encoding: 'utf8', timeout: 6000 })
    const m = out.match(/^Address:\s*(\d+\.\d+\.\d+\.\d+)\s*$/m)
    if (m) ip = m[1]
  } catch { /* 拿不到就让调用方报错 */ }
  _DNS.set(host, ip)
  return ip
}

function _httpsCompat(url, opts = {}) {
  const u = new URL(url)
  const ip = _ipOf(u.hostname)
  if (!ip) return Promise.reject(new Error('DNS 兜底也解析不到 ' + u.hostname))
  const body = opts.body == null ? null
    : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
  const headers = { ...(opts.headers || {}) }
  if (body && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
    headers['content-length'] = Buffer.byteLength(body)
  }
  headers.host = u.host
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: ip, servername: u.hostname, port: u.port || 443,
      path: u.pathname + u.search, method: opts.method || 'GET', headers, timeout: 25000,
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', c => { data += c })
      res.on('end', () => resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        text: async () => data,
        json: async () => JSON.parse(data),
      }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

/* 同签名替换全局 fetch：正常走 fetch，解析失败才用 IP 兜底 */
async function fetch(url, opts = {}) {
  try {
    return await globalThis.fetch(url, opts)
  } catch (e) {
    const code = (e && e.cause && e.cause.code) || e.code || ''
    const msg = String((e && e.message) || '')
    if (!/ENOTFOUND|EAI_AGAIN|fetch failed/i.test(code + ' ' + msg)) throw e
    return _httpsCompat(url, opts)
  }
}


const execFileP = (file, args, opts) => new Promise((resolve) => {
  execFile(file, args, opts, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout || ''), err: String(stderr || ''), error: err?.message || '' }))
})

/** 找 CLI：显式配置 > 同级插件 > profile node_modules > .vendor-plugins */
export function findCli(explicit = '') {
  const cands = [
    explicit,
    // 2026-11-20：docx 现在是 world-eye 的依赖（library），优先走自己的 node_modules
    join(homedir(), '.dsh', 'plugins', 'dsh-world-eye', 'node_modules', 'dsh-feishu-docx', 'feishu_docx.mjs'),
    join(homedir(), '.dsh', 'plugins', 'dsh-feishu-docx', 'feishu_docx.mjs'),
    join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-feishu-docx', 'feishu_docx.mjs'),
    join(homedir(), '.dsh', 'profiles', 'desktop', '.vendor-plugins', 'dsh-feishu-docx', 'feishu_docx.mjs'),
  ].filter(Boolean)
  return cands.find((p) => existsSync(p)) || ''
}

const readEnv = () => {
  const p = join(homedir(), '.config', 'feishu-docx', '.env')
  if (!existsSync(p)) return {}
  const out = {}
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const s = line.trim()
    if (!s || s.startsWith('#')) continue
    const i = s.indexOf('=')
    if (i > 0) out[s.slice(0, i).trim()] = s.slice(i + 1).trim()
  }
  return out
}

export const domain = () => readEnv().FEISHU_DOMAIN || ''

/** 建文件夹（在「我的空间」）。返回 {ok, token, url} */
export async function createFolder(name) {
  const env = readEnv()
  if (!env.FEISHU_APP_ID || !env.FEISHU_APP_SECRET) return { ok: false, error: '缺 FEISHU_APP_ID / FEISHU_APP_SECRET（~/.config/feishu-docx/.env）' }
  const base = /larksuite/.test(env.FEISHU_DOMAIN || '') ? 'https://open.larksuite.com/open-apis' : 'https://open.feishu.cn/open-apis'
  try {
    const t = await (await fetch(`${base}/auth/v3/tenant_access_token/internal`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
    })).json()
    if (t.code !== 0 || !t.tenant_access_token) return { ok: false, error: `拿 tenant_access_token 失败：${t.code} ${t.msg || ''}` }
    const r = await (await fetch(`${base}/drive/v1/files/create_folder`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t.tenant_access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, folder_token: '' }),
    })).json()
    if (r.code !== 0) return { ok: false, error: `建文件夹失败：${r.code} ${r.msg || ''}` }
    return { ok: true, token: r.data?.token || '', url: r.data?.url || '' }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 新建云文档，返回 document_id */
export async function createDoc(cli, { title, folder = '' }) {
  const args = [cli, 'create', '--title', title]
  if (folder) args.push('--folder', folder)
  const r = await execFileP(process.execPath, args, { timeoutMs: 60_000, maxBuffer: 8 * 1024 * 1024 })
  if (!r.ok) return { ok: false, error: (r.err || r.error || '').slice(-400) }
  const id = /"document_id"\s*:\s*"([^"]+)"/.exec(r.out)?.[1] || /"token"\s*:\s*"([A-Za-z0-9]{16,})"/.exec(r.out)?.[1] || ''
  if (!id) return { ok: false, error: `创建成功但没解析出 document_id：${r.out.slice(0, 200)}` }
  // ⭐ CLI 自己会做「加协作者 + 转所有者」（FEISHU_GRANT_EMAIL 配了就会执行）。
  //    把它结果接出来 —— 已经转过了就别再转第二遍（第二次必然 1063002 Permission denied：已经不是你当 owner 了）。
  const grantRaw = /"owner"\s*:\s*"([^"]+)"/.exec(r.out)?.[1] || ''
  return { ok: true, documentId: id, url: docUrl(id), grantOwner: grantRaw, out: r.out.slice(0, 1200) }
}

/** 按 markdown 追加到文档末尾（CLI 的 md 命令默认就是追加） */
export async function appendMarkdown(cli, docId, text) {
  const tmp = join('/tmp', `world-eye-md-${process.pid}-${Date.now()}.md`)
  try { writeFileSync(tmp, text, 'utf8') } catch (e) { return { ok: false, error: String(e?.message || e) } }
  const r = await execFileP(process.execPath, [cli, 'md', docId, tmp], { timeoutMs: 600_000, maxBuffer: 8 * 1024 * 1024 })
  const wrote = parseWrote(r.out)
  // 块数 0 也算失败：飞书那边一个字都没落地，别让上层当成同步成功
  const ok = r.ok && wrote !== 0
  return { ok, wrote, out: (r.out || '').slice(-600), error: ok ? '' : (r.err || r.error || (wrote === 0 ? '写入 0 个块' : '')).slice(-400) }
}

/** 从 CLI 输出里抠「写了几个块」 */
function parseWrote(out) {
  const s = String(out || '')
  const m = /已整篇替换\s*(\d+)\s*个文本块/.exec(s) || /已写入\s*(\d+)\s*个文本块/.exec(s)
  if (!m) return null
  return Number(m[1])
}

/** 读回正文纯文本（review 同步前先看他有没有在云端改过稿）。读不到返回 null。 */
export async function readText(cli, docId) {
  if (!cli || !docId) return null
  const r = await execFileP(process.execPath, [cli, 'read', docId], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
  return r.ok ? r.out : null
}

/**
 * 把某个云对象（文件夹 / 文档）交给主人：先加 full_access，再转移所有者。
 * ⭐ 2026-10-22 实测（这是关键）：
 *   · 文档在**应用自己的根目录**建 → transfer_owner 报 1063002 Permission denied（应用不是所有者）
 *   · 先建文件夹并**把文件夹转给主人**，再在那个文件夹里建文档 → 文档 transfer_owner 成功 ✓
 *   ⇒ 所以 core 里的顺序必须是：建文件夹 → 转给主人 → 在文件夹里建文档 → 再转文档。
 */
/** 整篇重写（--clear）：本地删了东西，云端也跟着删 —— 追加式同步永远删不掉旧内容
 *  ⭐ 2026-10-23：CLI 侧已改成「先写后删」的安全替换；这里再验一次块数，
 *     写不进东西（wrote=0）算失败，绝不把「文档被清空」当成功。 */
export async function rewriteMarkdown(cli, docId, text) {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'world-eye-md-'))
  const file = join(dir, 'doc.md')
  writeFileSync(file, String(text || ''), 'utf8')
  const r = await execFileP(process.execPath, [cli, 'md', docId, file, '--clear'], { timeout: 600_000 })
  const wrote = parseWrote(r.out)
  const ok = r.ok && wrote !== 0
  return {
    ok,
    wrote,
    out: r.out.slice(-400),
    err: r.err.slice(-400),
    error: ok ? '' : (r.err || r.error || (wrote === 0 ? '写入 0 个块（云端可能被清空）' : '')),
  }
}

/* ── 把「两个账号」都加成有管理权（2026-11-19 主人）───────────────────────────
   原话：「飞书云文档你看看能不能创建的时候把这个我的原账号和新账号权限都加进去，管理权限」。
   两套对象：
     · wiki 知识库 —— 文档继承**空间**权限，所以加进空间一次，之后新建的每一篇都自动带；
     · 普通云文档 / 文件夹 —— 建完逐个加协作者，再转所有者。
   谁算「两个账号」：.env 里 FEISHU_GRANT_OPENIDS（逗号分隔，同租户用户 open_id）
   + FEISHU_GRANT_EMAILS（逗号分隔，给开启了外部协作的号用）。老的单值键继续认。 */
const grantList = (env) => ({
  openids: `${env.FEISHU_GRANT_OPENIDS || ''},${env.FEISHU_GRANT_OPENID || ''}`.split(',').map((x) => x.trim()).filter(Boolean),
  emails: `${env.FEISHU_GRANT_EMAILS || ''},${env.FEISHU_GRANT_EMAIL || ''}`.split(',').map((x) => x.trim()).filter(Boolean),
})

export async function shareWithOwner(token, kind = 'docx') {
  const env = readEnv()
  const { openids, emails } = grantList(env)
  if (!openids.length && !emails.length) return { ok: false, error: '没有 FEISHU_GRANT_OPENIDS / FEISHU_GRANT_EMAILS，不知道转给谁' }
  const base = /larksuite/.test(env.FEISHU_DOMAIN || '') ? 'https://open.larksuite.com/open-apis' : 'https://open.feishu.cn/open-apis'
  try {
    const t = await (await fetch(`${base}/auth/v3/tenant_access_token/internal`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
    })).json()
    if (t.code !== 0) return { ok: false, error: `tenant_access_token 失败：${t.code} ${t.msg || ''}` }
    const H = { authorization: `Bearer ${t.tenant_access_token}`, 'content-type': 'application/json' }
    const grants = []
    /* 同租户：open_id 直接给管理权 */
    for (const id of openids) {
      const r = await (await fetch(`${base}/drive/v1/permissions/${token}/members?type=${kind}`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ member_type: 'openid', member_id: id, perm: 'full_access' }),
      })).json()
      grants.push({ member: id, type: 'openid', ok: r.code === 0, code: r.code, msg: r.msg || '' })
    }
    /* 另一个租户的号：只能走邮箱（企业开了外部协作才有用）。加不上就如实报，不装成功。 */
    for (const mail of emails) {
      const r = await (await fetch(`${base}/drive/v1/permissions/${token}/members?type=${kind}`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ member_type: 'email', member_id: mail, perm: 'full_access' }),
      })).json()
      grants.push({ member: mail, type: 'email', ok: r.code === 0, code: r.code, msg: r.msg || '' })
    }
    /* 所有者只能一个：转给第一个同租户的 open_id；没有就转第一个邮箱解析出来的 */
    let ownerId = openids[0] || ''
    if (!ownerId && emails[0]) {
      const u = await (await fetch(`${base}/contact/v3/users/batch_get_id?user_id_type=open_id`, {
        method: 'POST', headers: H, body: JSON.stringify({ emails: [emails[0]] }),
      })).json()
      ownerId = u?.data?.user_list?.[0]?.user_id || ''
    }
    let transferred = { ok: false, msg: '没有可转的 open_id' }
    if (ownerId) {
      const tr = await (await fetch(`${base}/drive/v1/permissions/${token}/members/transfer_owner?type=${kind}`, {
        method: 'POST', headers: H, body: JSON.stringify({ member_type: 'openid', member_id: ownerId }),
      })).json()
      transferred = { ok: tr.code === 0, code: tr.code, msg: tr.code === 0 ? 'ok' : (tr.msg || '') }
    }
    const first = grants[0] || { ok: false }
    return {
      ok: first.ok && transferred.ok,
      added: first.ok ? 'ok' : `${first.code} ${first.msg}`,
      transferred: transferred.ok ? 'ok' : `${transferred.code || ''} ${transferred.msg || ''}`.trim(),
      grants,
    }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/**
 * 知识库空间：把主人那两个号都加成管理员（2026-11-19）。
 * 为什么加在空间上：wiki 里的文档继承空间权限，逐篇加人加不过来；空间加一次，
 * 之后 world-eye 新建的每一篇都自动带。只能加同租户 open_id（外部号要企业开了外部协作）。
 */
export async function ensureWikiMembers(spaceId) {
  const env = readEnv()
  const { openids, emails } = grantList(env)
  if (!spaceId) return { ok: false, error: '没给 spaceId' }
  if (!openids.length && !emails.length) return { ok: false, skipped: 'no-grant-list' }
  const base = /larksuite/.test(env.FEISHU_DOMAIN || '') ? 'https://open.larksuite.com/open-apis' : 'https://open.feishu.cn/open-apis'
  try {
    const t = await (await fetch(`${base}/auth/v3/tenant_access_token/internal`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
    })).json()
    if (t.code !== 0) return { ok: false, error: `tenant_access_token 失败：${t.code} ${t.msg || ''}` }
    const H = { authorization: `Bearer ${t.tenant_access_token}`, 'content-type': 'application/json' }
    const cur = await (await fetch(`${base}/wiki/v2/spaces/${encodeURIComponent(spaceId)}/members?page_size=50`, { headers: H })).json()
    const have = new Set((cur.data?.members || []).map((m) => `${m.member_type}:${m.member_id}`).concat((cur.data?.members || []).map((m) => m.member_id)))
    const out = { ok: true, spaceId, added: [], already: [], failed: [] }
    for (const id of openids) {
      if (have.has(`openid:${id}`)) { out.already.push(id); continue }
      const r = await (await fetch(`${base}/wiki/v2/spaces/${encodeURIComponent(spaceId)}/members`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ member_type: 'openid', member_id: id, member_role: 'admin' }),
      })).json()
      if (r.code === 0) out.added.push(id)
      else out.failed.push({ member: id, type: 'openid', code: r.code, msg: r.msg || '' })
    }
    /* 外部租户的号：wiki 空间成员 API 认邮箱的场合很少，试一次，失败只记录 */
    for (const mail of emails) {
      if (have.has(`email:${mail}`)) { out.already.push(mail); continue }
      const r = await (await fetch(`${base}/wiki/v2/spaces/${encodeURIComponent(spaceId)}/members`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ member_type: 'email', member_id: mail, member_role: 'admin' }),
      })).json()
      if (r.code === 0) out.added.push(mail)
      else out.failed.push({ member: mail, type: 'email', code: r.code, msg: r.msg || '' })
    }
    out.ok = out.failed.length === 0 || out.added.length > 0
    return out
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 某个云对象的共享状态（成员表） */
export async function listMembers(token, kind = 'docx') {
  const env = readEnv()
  const base = /larksuite/.test(env.FEISHU_DOMAIN || '') ? 'https://open.larksuite.com/open-apis' : 'https://open.feishu.cn/open-apis'
  try {
    const t = await (await fetch(`${base}/auth/v3/tenant_access_token/internal`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
    })).json()
    const r = await (await fetch(`${base}/drive/v1/permissions/${token}/members?type=${kind}`, {
      headers: { authorization: `Bearer ${t.tenant_access_token}` },
    })).json()
    return { ok: r.code === 0, members: r.data?.items || [], error: r.code ? `${r.code} ${r.msg}` : '' }
  } catch (e) { return { ok: false, members: [], error: String(e?.message || e) } }
}

/* ───────────────────────────── 知识库（wiki） ───────────────────────────── */

const apiBase = () => {
  const env = readEnv()
  return /larksuite/.test(env.FEISHU_DOMAIN || '') ? 'https://open.larksuite.com/open-apis' : 'https://open.feishu.cn/open-apis'
}

async function tenantToken() {
  const env = readEnv()
  const r = await (await fetch(`${apiBase()}/auth/v3/tenant_access_token/internal`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
  })).json()
  return r.code === 0 ? r.tenant_access_token : ''
}

async function wikiApi(path, { method = 'GET', body = null } = {}) {
  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }
  const res = await fetch(`${apiBase()}${path}`, {
    method,
    headers: { authorization: `Bearer ${tk}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const j = await res.json().catch(() => null)
  if (!j) return { ok: false, error: `HTTP ${res.status} 非 JSON` }
  if (j.code !== 0) return { ok: false, error: `${j.code} ${j.msg || ''}`, code: j.code }
  return { ok: true, data: j.data || {} }
}

/** 应用能看到的全部知识库（只有被加进成员才看得到） */
export async function listWikiSpaces() {
  const r = await wikiApi('/wiki/v2/spaces?page_size=50')
  if (!r.ok) return r
  return { ok: true, spaces: (r.data.items || []).map((s) => ({ spaceId: s.space_id, name: s.name, description: s.description || '' })) }
}

/** 知识库里的节点树（一级） */
export async function listWikiNodes(spaceId, parentNodeToken = '') {
  const q = parentNodeToken ? `&parent_node_token=${encodeURIComponent(parentNodeToken)}` : ''
  const r = await wikiApi(`/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes?page_size=50${q}`)
  if (!r.ok) return r
  return { ok: true, nodes: (r.data.items || []).map((n) => ({ nodeToken: n.node_token, objToken: n.obj_token, title: n.title, objType: n.obj_type, hasChild: n.has_child })) }
}

/** 在知识库里新建一篇文档（obj_type=docx） */
export async function createWikiNode(spaceId, { title, parentNodeToken = '' }) {
  const body = { obj_type: 'docx', node_type: 'origin', title: String(title || '未命名') }
  if (parentNodeToken) body.parent_node_token = parentNodeToken
  const r = await wikiApi(`/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes`, { method: 'POST', body })
  if (!r.ok) return r
  const n = r.data.node || {}
  return {
    ok: true,
    nodeToken: n.node_token || '',
    objToken: n.obj_token || '',
    url: n.node_token ? `https://${domain()}/wiki/${n.node_token}` : '',
    title: n.title || title,
  }
}

/** 读一篇 docx 的正文（去掉标题页块）：{ok, blocks, chars}
 *  用来查「云端这篇是不是只剩一个标题的空壳」—— 2026-10-23 那批空文档就是这么发现的。 */
export async function docxBody(docId) {
  if (!docId) return { ok: false, error: '缺 docId' }
  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }
  try {
    let items = []
    let page = ''
    for (let i = 0; i < 20; i++) {
      const q = new URLSearchParams({ page_size: '500', document_revision_id: '-1' })
      if (page) q.set('page_token', page)
      const res = await fetch(`${apiBase()}/docx/v1/documents/${encodeURIComponent(docId)}/blocks?${q}`, {
        headers: { authorization: `Bearer ${tk}` },
      })
      const j = await res.json().catch(() => null)
      if (!j || j.code !== 0) return { ok: false, error: `${j?.code ?? res.status} ${j?.msg || ''}` }
      items = items.concat(j.data?.items || [])
      if (!j.data?.has_more) break
      page = j.data?.page_token || ''
      if (!page) break
    }
    const body = items.filter((b) => b.block_type !== 1) // 1 = 标题页块
    let chars = 0
    for (const b of body) {
      const f = Object.keys(b).find((k) => b[k] && typeof b[k] === 'object' && Array.isArray(b[k].elements))
      if (!f) continue
      for (const e of b[f].elements) chars += String(e.text_run?.content ?? '').trim().length
    }
    return { ok: true, blocks: body.length, chars }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 读一篇 docx 的正文，按块类型拼成 markdown：{ok, text, blocks, chars}
 *  2026-11-01 19:1x 主人：「运行手册、内容、调研等也要在控制台里面一个个文档查找查看」。
 *  docxBody 只数字数（查空壳用），这里把字真读出来，控制台才有得看。 */
export async function docxMarkdown(docId) {
  if (!docId) return { ok: false, error: '缺 docId' }
  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }
  try {
    let items = []
    let page = ''
    for (let i = 0; i < 40; i++) {
      const q = new URLSearchParams({ page_size: '500', document_revision_id: '-1' })
      if (page) q.set('page_token', page)
      const res = await fetch(`${apiBase()}/docx/v1/documents/${encodeURIComponent(docId)}/blocks?${q}`, {
        headers: { authorization: `Bearer ${tk}` },
      })
      const j = await res.json().catch(() => null)
      if (!j || j.code !== 0) return { ok: false, error: `${j?.code ?? res.status} ${j?.msg || ''}` }
      items = items.concat(j.data?.items || [])
      if (!j.data?.has_more) break
      page = j.data?.page_token || ''
      if (!page) break
    }
    const text = docxBlocksToMarkdown(items)
    return { ok: true, text, blocks: items.length, chars: text.length }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/* 飞书 docx 的 block_type 是数字，这里只认最常见的那几种；
 * 认不得的块（图片/表格/画板）跳过 —— 控制台里给一行占位，不假装读到了内容。 */
const DOCX_HEAD = { 3: '# ', 4: '## ', 5: '### ', 6: '#### ', 7: '##### ', 8: '###### ' }
const DOCX_LIST = { 12: '- ', 13: '1. ', 17: '- [ ] ' }
function docxBlockText(b) {
  const field = Object.keys(b).find((k) => b[k] && typeof b[k] === 'object' && Array.isArray(b[k].elements))
  if (!field) return ''
  return (b[field].elements || []).map((e) => {
    if (e.text_run) return String(e.text_run.content ?? '')
    if (e.equation) return `$${e.equation?.content || ''}$`
    if (e.mention_doc) return e.mention_doc?.title || ''
    if (e.mention_user) return `@${e.mention_user?.name || ''}`
    return ''
  }).join('')
}
export function docxBlocksToMarkdown(items = []) {
  const out = []
  for (const b of items) {
    const t = Number(b.block_type) || 0
    if (t === 1) continue // 页面标题块（标题由外面单独给）
    if (t === 22) { out.push('---'); continue }
    if (t === 31) { out.push('_(表格)_'); continue } // table
    if (t === 27 || t === 28) { out.push('_(图片)_'); continue }
    const s = docxBlockText(b).replace(/\s+$/, '')
    if (!s.trim()) { out.push(''); continue }
    if (DOCX_HEAD[t]) out.push(DOCX_HEAD[t] + s)
    else if (DOCX_LIST[t]) out.push(DOCX_LIST[t] + s)
    else if (t === 14) out.push('```\n' + s + '\n```')
    else if (t === 15) out.push('> ' + s)
    else out.push(s)
    if (t !== 12 && t !== 13) out.push('')
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** 删掉一篇云文档（进回收站）。
 *  ⚠️ 2026-10-23 实测：wiki 的 `DELETE /wiki/v2/spaces/:space/nodes/:node` 对自建节点回 131002 param is invalid；
 *  能用的路子是 **drive 的删除**（`DELETE /drive/v1/files/:objToken?type=docx`），它对 wiki 里的 docx 一样生效
 *  （删完 `get_node` 回 131005 node has been deleted）。所以这里走 drive。 */
export async function deleteDoc(objToken) {
  if (!objToken) return { ok: false, error: '缺 objToken' }
  const tk = await tenantToken()
  if (!tk) return { ok: false, error: '拿不到 tenant_access_token' }
  try {
    const res = await fetch(`${apiBase()}/drive/v1/files/${encodeURIComponent(objToken)}?type=docx`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tk}` },
    })
    const j = await res.json().catch(() => ({}))
    if (j.code !== 0) return { ok: false, error: `${j.code} ${j.msg || ''}` }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 删掉知识库里的一个节点（**只用于清理一个字都没写进去的空壳**，删掉不会丢内容） */
export async function deleteWikiNode(spaceId, nodeToken) {
  if (!nodeToken) return { ok: false, error: '缺 nodeToken' }
  const n = await getWikiNode(nodeToken)
  const obj = n.ok ? n.objToken : ''
  if (!obj) return { ok: false, error: n.error || '解析不出 objToken' }
  return deleteDoc(obj)
}

/** 改知识库节点的标题（2026-10-23 实测可用：POST .../nodes/:node/update_title，body {title}） */
export async function renameWikiNode(spaceId, nodeToken, title) {
  if (!spaceId || !nodeToken || !String(title || '').trim()) return { ok: false, error: '缺 spaceId / nodeToken / title' }
  const r = await wikiApi(`/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes/${encodeURIComponent(nodeToken)}/update_title`, {
    method: 'POST',
    body: { title: String(title).trim() },
  })
  return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error || '' }
}

/** 把知识库节点挪到另一个父节点下（2026-10-23 实测可用：POST .../nodes/:node/move，body {target_parent_token}） */
export async function moveWikiNode(spaceId, nodeToken, targetParentToken) {
  if (!spaceId || !nodeToken || !targetParentToken) return { ok: false, error: '缺 spaceId / nodeToken / targetParentToken' }
  const r = await wikiApi(`/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes/${encodeURIComponent(nodeToken)}/move`, {
    method: 'POST',
    body: { target_parent_token: String(targetParentToken) },
  })
  return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error || '' }
}

/** 用 node_token 或 obj_token 查节点 */
export async function getWikiNode(token) {
  const r = await wikiApi(`/wiki/v2/spaces/get_node?token=${encodeURIComponent(token)}`)
  if (!r.ok) return r
  const n = r.data.node || {}
  return { ok: true, nodeToken: n.node_token, objToken: n.obj_token, title: n.title, objType: n.obj_type }
}

export function docUrl(docId, dom = '') {
  const d = dom || domain()
  return d ? `https://${d}/docx/${docId}` : ''
}
