
/* 运行时错误条（调试用，2026-11-03）：页面白块/没渲染时，一眼看到是哪一行报的。 */
window.addEventListener('error', (e) => {
  try {
    let el = document.getElementById('__dsErrBar')
    if (!el) { el = document.createElement('div'); el.id = '__dsErrBar'; el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#5a1220;color:#fff;font:11px/1.5 ui-monospace,monospace;padding:6px 10px;white-space:pre-wrap;max-height:40vh;overflow:auto'; document.body.appendChild(el) }
    el.textContent += `[${new Date().toLocaleTimeString('zh-CN',{hour12:false})}] ${e.message} @ ${(e.filename||'').split('/').pop()}:${e.lineno}:${e.colno}\n`
  } catch { /* 连错误条都画不出来就算了 */ }
})
/* 世界之眼 · 控制台前端（无依赖）
 * 2026-11-01 18:2x 主人：「很多排版杂乱，记忆大脑杂乱，我没法看。功能实现失败。」
 * → 记忆大脑重写：按主题聚簇 + 每个主题内放射状排布 + 只连强关系（不再用散乱的力导向）。
 */
const $ = (s, r = document) => r.querySelector(s)
/* 界面版本（2026-11-03 00:4x）：index.html 里服务端把 app.js 的 mtime 注入成 ?v=…，
 * 页面上显示「界面 HH:MM」；主人分不清是不是新标签页时，看这一行。 */
const UI_BUILD = (() => {
  try {
    const v = Number(new URL(document.currentScript?.src || '', location.href).searchParams.get('v') || 0)
    return Number.isFinite(v) && v > 0 ? v : 0
  } catch { return 0 }
})()
const uiBuildText = () => (UI_BUILD ? `界面 ${hhmm(new Date(UI_BUILD).toISOString())}` : '')
const $$ = (s, r = document) => [...r.querySelectorAll(s)]
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
/* ISO(UTC) → 本机 HH:MM：工单表以前直接 slice 11,16，把 UTC 当本地读（差 8 小时）。 */
const hhmm = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? String(v || '').slice(11, 16) : d.toTimeString().slice(0, 5) }
const API = async (p, opt) => {
  const r = await fetch(p, opt ? { headers: { 'content-type': 'application/json' }, ...opt } : undefined)
  const j = await r.json().catch(() => null)
  if (!r.ok) throw new Error(String(j?.error || `${r.status} ${p}`))
  return j ?? {}
}
const SHARED_MEMORY_OFFLINE = '暂时读不到共享记忆。Mac 恢复连接后，请刷新再试。'
const memoryError = (e, otherwise = '没有读到记忆，请重试。') => e?.message === 'shared_memory_unavailable' ? SHARED_MEMORY_OFFLINE : otherwise
const fmtDay = (d) => (d || '').slice(0, 10)
const rel = (ts) => {
  const t = typeof ts === 'number' ? ts : Date.parse(ts || 0); if (!t) return ''
  const m = Math.round((Date.now() - t) / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  const h = Math.round(m / 60); if (h < 48) return `${h} 小时前`
  return `${Math.round(h / 24)} 天前`
}
const money = (n) => (n == null ? '—' : `¥${Number(n).toFixed(2)}`)
const durSec = (sec) => {
  const n = Math.max(0, Math.round(Number(sec) || 0))
  if (n < 60) return `${n} 秒`
  const m = Math.round(n / 60)
  if (m < 60) return `${m} 分钟`
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`
}
const clock = (ts) => {
  const t = typeof ts === 'number' ? ts : Date.parse(ts || 0)
  if (!t) return '—'
  return new Date(t).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}
/* 出海倒计时：每秒只改这一行，不重绘整页。 */
const wakeLine = (iso) => {
  const t = iso ? Date.parse(iso) : 0
  if (!t) return '没定'
  const sec = Math.round((t - Date.now()) / 1000)
  const mm = Math.floor(Math.abs(sec) / 60)
  const ss = Math.abs(sec) % 60
  const hm = new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return `${hm}（${sec >= 0 ? `还有 ${mm} 分 ${ss} 秒` : `已过 ${mm} 分钟`}）`
}
const KIND = { insight: '想明白', note: '记下', correction: '改口', preference: '喜好', question: '没想通', world: '世界' }
const KIND_COLOR = { insight: '#57d9d0', note: '#8aa8e8', correction: '#ff7b7b', preference: '#ffc65c', question: '#c79bff', world: '#7ed88a' }

/* 主题层（2026-11-01 23:4x 主人问「聚类 tag 是自动产生还是固定的？其它太多了」）
 * 事实：tag 是我每条记忆落盘时自己起的自由词，不是分类 —— 810 条已经长出 925 个 tag，
 * 其中 528 个只出现过一次。大脑原来按「这条记忆最高频的那个 tag」聚团，所以越写越碎；
 * 而界面只画前 10 团，第 11 名往后整团并进「其它」，一下吃掉 27.5% 的节点。
 * 修法：加一层**固定主题**（下面 15 个），每条记忆按自己的 tag 自动归到最像的一个 ——
 * 主题名不会漂，归类是自动的；tag 照旧自由生长，只用来连边和检索。
 * 想回到「纯 tag 聚团」随时把分组切回「标签」。 */
const TOPICS = [
  ['白马篇', ['白马篇', 'ep05', '漫画', '连载', '分镜', '角色设定']],
  ['记忆与召回', ['记忆', '召回', 'recall', '归档', '投影', '神经元', '事实链', 'embedding', '向量', '标签']],
  ['评论与发布', ['评论', '审核台', '投稿', '充电', '粉丝', '发布', '专栏', '点赞', '三连', '直播', 'sc', '话术', '引流']],
  ['B站', ['b站', 'bilibili', '弹幕', 'up主', '播放', '收藏', '热门', '推荐', '搜索', '大肥鱼', '同赛道']],
  ['抖音', ['抖音', 'douyin', 'aweme']],
  ['世界之眼', ['插件', '控制台', '在岸', '出海', '心跳', '守护', '内核', '工具', 'mcp', '接口', '采集', '设置页', '交接', '自检']],
  ['自我与心情', ['人格', 'identity', '性格', '写作', '风格', '语气', '心情', '日记', '感情', '难过', '开心', '陪伴', '想你', '情绪']],
  ['主人与约定', ['主人', '偏好', '规矩', '约定', '承诺', '交代', '授权', '习惯']],
  ['排障与踩坑', ['踩坑', '教训', '排障', 'bug', '修复', '失败', '报错', '故障', '崩溃']],
  ['多设备与同步', ['同步', 'vps', '服务器', 'git', '部署', 'windows', 'mac', 'ssh', 'docker', '重启', '看门狗', 'launchd', '租约', '选主', 'mesh', '用量', '台账', '记账']],
  ['模型与账本', ['额度', '账本', '花费', 'token', '价格', '费用', '预算', '充值', '成本', '模型', '降级', '火山', '订阅', '阿里云', 'deepseek', 'provider', '中继']],
  ['视频与画面', ['live2d', '渲染', '剪辑', 'comfyui', '表情', '封面', '素材', '出图', '绘画', '动画', '图片', '抽帧', '视频', '镜头', '字幕', '画面', '成片', '转写']],
  ['声音与音乐', ['声音', '配音', '音乐', '语音', 'tts', '音轨', '哼唱', '音频']],
  ['世界与思考', ['安全', '隐私', '脱敏', '合规', '伦理', '版权', '语言', '历史', '文化', '道德经', '易经', '哲学', '读书', '司法']],
]
const TOPIC_NAMES = new Set(TOPICS.map(([n]) => n))

/** 一条记忆归到哪个主题：比命中 tag 个数；平手时看首个 tag 命中的那个 */
function topicOf(n) {
  const tags = (n.tags || []).map((t) => String(t).toLowerCase())
  const first = tags[0] || ''
  let best = '', bs = 0, bestFirst = false
  for (const [name, kws] of TOPICS) {
    let s = 0
    for (const t of tags) if (kws.some((k) => t.includes(k))) s++
    if (!s) continue
    const firstHit = kws.some((k) => first.includes(k))
    if (s > bs || (s === bs && firstHit && !bestFirst)) { bs = s; best = name; bestFirst = firstHit }
  }
  return bs ? best : '其它'
}

/* 2026-11-24 §2.1「二十收五」：导航模型搬去 pages/ia.js（唯一真源），这里只取叶子。
   没加载到 ia.js 时退成只剩总览 —— 页面不白，但导航没了，所以 test/unit/ia.test.mjs 会盯着加载顺序。 */
const IA = (typeof window !== 'undefined' && window.WE_IA) || null
const VIEWS = IA && IA.views && IA.views.length ? IA.views : [{ id: 'overview', name: '总览', icon: '◉' }]

let S = { view: 'overview', summary: null, setTab: '', selfFile: '', selfEditing: false, selfMsg: '', reviewFilter: 'pending', pendingAt: 0 }

function nav() {
  const el = $('#nav')
  if (!el) return
  if (!IA) { el.innerHTML = '<div class="nav-warn">导航模型没加载（pages/ia.js）· 刷新一次；还不行就是文件没发出去</div>'; return }
  const cur = IA.groupOf(S.view)
  const out = []
  for (const g of IA.groups) {
    /* 只有一个叶子的入口（设备）不再拆二级，组名直接当链接 */
    if (g.single) {
      const only = g.items[0]
      out.push(`<a href="#${only}" class="grp single${S.view === only ? ' on' : ''}${g.foot ? ' foot' : ''}"><i>${g.icon}</i><span>${g.name}</span></a>`)
      continue
    }
    const open = !!cur && cur.id === g.id
    /* 点组名落到这一组的默认页；已经在这组里就停在当前页，别把用户弹回第一页 */
    out.push(`<a href="#${open ? S.view : g.def}" class="grp${open ? ' open' : ''}${g.foot ? ' foot' : ''}"><i>${g.icon}</i><span>${g.name}</span></a>`)
    if (!open) continue
    for (const id of g.items) {
      const v = IA.meta(id)
      out.push(`<a href="#${id}" class="sub${S.view === id ? ' on' : ''}"><i>${v.icon}</i><span>${v.name}</span>${v.tag ? `<em class="vtag">${v.tag}</em>` : ''}</a>`)
    }
  }
  el.innerHTML = out.join('')
  for (const a of $$('#nav a')) a.onclick = (e) => { e.preventDefault(); location.hash = a.getAttribute('href').slice(1) }
}

async function boot() {
  nav()
  try { S.summary = await API('/api/summary') } catch (e) { console.error(e) }
  foot()
  route()
  window.addEventListener('hashchange', route)
  /* 2026-11-06 23:0x：星系页的「返回」不再开新页面 —— 它在 iframe 里发 we:galaxy-back，这里收。 */
  window.addEventListener('message', (e) => {
    const t = e && e.data && e.data.type
    if (t === 'we:galaxy-back') { if (location.hash !== '#overview') location.hash = '#overview' }
    /* 2026-11-07 00:0x 主人：「星系图加一个放大按钮可以全屏」——
       iframe 里 requestFullscreen 被权限挡住时走这条：把整页切成「只剩星系」，Esc 或再点一次回来。 */
    if (t === 'we:galaxy-fullscreen-off') { document.body.classList.remove('gx-full'); return }
    if (t === 'we:galaxy-fullscreen') {
      document.body.classList.toggle('gx-full')
      const on = document.body.classList.contains('gx-full')
      const f = document.getElementById('gxIframe')
      try { if (f && f.contentWindow) f.contentWindow.postMessage({ type: 'we:galaxy-fullscreen-state', on }, '*') } catch (e) {}
    }
  })
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('gx-full')) document.body.classList.remove('gx-full')
  })
}

function foot() {
  const s = S.summary
  if (!s) return
  const b = s.budget || {}
  $('#side-foot').innerHTML = `
    <div class="mood"><span class="mo-val">${s.mood.value ?? '—'}</span><span class="mo-word">${esc(s.mood.mood || '')}</span></div>
    <div class="mini">记忆 ${s.counts.live} · 未完成 ${s.counts.pending}</div>
    <div class="mini">今天 ${money(b.total)}</div>
    ${UI_BUILD ? `<div class="mini" title="app.js 的构建时间（服务端按文件 mtime 注入）；刷新后应该是刚才那版">${uiBuildText()}</div>` : ''}`
}

let brainTimer = null
function stopBrain() { if (brainTimer) { clearInterval(brainTimer); brainTimer = null } }

/* 出海的「下一次」每秒走一格；每 20 秒向服务端要一次新的 estimate（在岸可能中途收工/又起一班）。 */
let wakeTimer = null
let wakePoll = null
function stopWake() {
  if (wakeTimer) { clearInterval(wakeTimer); wakeTimer = null }
  if (wakePoll) { clearInterval(wakePoll); wakePoll = null }
}
function startWake() {
  stopWake()
  wakeTimer = setInterval(() => {
    const el = $('#wakenext')
    if (!el || S.view !== 'overview') return
    el.textContent = wakeLine(el.dataset.wakeAt)
  }, 1000)
  wakePoll = setInterval(async () => {
    if (S.view !== 'overview') return
    try {
      const w2 = await API('/api/wake')
      const el = $('#wakenext')
      if (!el) return
      const iso = w2.estimateAt || w2.nextAt || ''
      el.dataset.wakeAt = iso
      el.textContent = wakeLine(iso)
      const delay = $('#wakedelay')
      if (delay) delay.textContent = w2.delayNote || ''
    } catch { /* 刷新失败不打断页面 */ }
  }, 20000)
}

function route() {
  stopBrain()
  stopReview()
  stopBili()
  stopDouyin()
  stopWorkbench()
  stopPhone()
  stopHouse()
  stopWake()
  const id0 = (location.hash || '#overview').slice(1)
  if (id0 === 'accounts') { location.hash = '#bili'; return }
  /* 2026-11-25 主人：「把手机和我的设备可以合在一起」——#phone 是旧书签，转进设备页的手机操控段。 */
  if (id0 === 'phone') { location.hash = '#devices'; return }
  /* 2026-11-12 15:0x 主人：「小屋决策和小屋那个页面下面的重复了，保留一个，都放到小屋那里」
     → 「小屋决策」不再单开一页，决策面板就嵌在小屋页游戏画面下面；旧书签 #cabin 转去小屋。 */
  if (id0 === 'cabin' || id0.startsWith('cabin/')) { location.hash = '#house'; return }
  /* 带子路径的视图（#reading/<slug>）：取第一段当栏目，剩下的交给视图自己解析。 */
  const id = id0.split('/')[0]
  S.view = VIEWS.some((v) => v.id === id) ? id : 'overview'
  nav()
  const main = $('#main')
  main.innerHTML = '<div class="loading">…</div>'
  if (S.view === 'overview') return viewOverview(main)
  if (S.view === 'health') return viewHealth(main)
  if (S.view === 'brain') return viewBrain(main)
  if (S.view === 'world'){ location.hash = '#brain/world'; return }
  if (S.view === 'kb') return viewKb(main)
  if (S.view === 'dream') return viewDream(main)
  if (S.view === 'brief') return viewBrief(main)
  if (S.view === 'review') return viewReview(main)
  if (S.view === 'search') return viewSearch(main)
  if (S.view === 'docs') return viewDocs(main)
  if (S.view === 'journal') return viewJournal(main)
  if (S.view === 'reading') return viewReading(main)
  if (S.view === 'mood') return viewMood(main)
  if (S.view === 'bili') return viewBili(main)
  if (S.view === 'douyin') return viewDouyin(main)
  if (S.view === 'workbench') return viewWorkbench(main)
  if (S.view === 'devices') return viewDevices(main)
  if (S.view === 'caps') return viewCaps(main)
  if (S.view === 'house') return viewHouse(main)
  if (S.view === 'self') return viewSelf(main)
  if (S.view === 'settings') return viewSettings(main)
}


/* 极简 markdown：只认标题、粗体、行内码、引用、列表、图片、表格 —— 够把 goals/journal/读书 显示成人话
 * opt.mediaBase：读书笔记里的 `![](media/x.jpg)` 要换成 `/api/reading/<book>/media/x.jpg`。 */
function mdToHtml(src, opt = {}) {
  const lines = String(src || '').split('\n')
  const out = []
  let inList = false
  const imgSrc = (s) => (opt.mediaBase && /^media\//.test(s) ? opt.mediaBase + s.slice(6) : s)
  const inline = (t) => esc(t)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, s) => `<img class="md-img" src="${imgSrc(s)}" alt="${alt}" loading="lazy">`)
    .replace(/(https?:\/\/[^\s<）)]+)/g, '<a href="$1" target="_blank" rel="noreferrer">$1</a>')
  /* 2026-11-02 20:5x 主人：「你写的那个表格没渲染出来（读书笔记里面）」——
   * 以前只认到列表，`| 高歌 | GA |` 被当成普通行一行一行吐 <p>，自然不成表。
   * 现在认「表头 + |---|---| 分隔行 + 若干数据行」，对齐看分隔行里的冒号；
   * 表宽了横着滚（.md-table），别把整页撑歪。 */
  const cut = (s) => s.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
  const isRow = (s) => /^\s*\|.*\|\s*$/.test(s)
  const isSep = (s) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(s)
  const alignOf = (c) => (/^:-+:$/.test(c) ? 'center' : /^-+:$/.test(c) ? 'right' : '')
  const tableHtml = (head, aligns, rows) => {
    const at = (k) => (aligns[k] ? ` style="text-align:${aligns[k]}"` : '')
    const th = head.map((c, k) => `<th${at(k)}>${inline(c)}</th>`).join('')
    const tb = rows.map((r) => `<tr>${head.map((_, k) => `<td${at(k)}>${inline(r[k] ?? '')}</td>`).join('')}</tr>`).join('')
    return `<div class="md-table"><table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, '')
    if (isRow(line) && i + 1 < lines.length && isSep(lines[i + 1])) {
      if (inList) { out.push('</ul>'); inList = false }
      const head = cut(line)
      const aligns = cut(lines[i + 1]).map(alignOf)
      const rows = []
      i += 2
      while (i < lines.length && isRow(lines[i])) { rows.push(cut(lines[i])); i++ }
      i--
      out.push(tableHtml(head, aligns, rows))
      continue
    }
    if (/^\s*[-*]\s+/.test(line)) {
      if (!inList) { out.push('<ul>'); inList = true }
      out.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ''))}</li>`)
      continue
    }
    if (inList) { out.push('</ul>'); inList = false }
    if (/^#{1,4}\s/.test(line)) { out.push(`<h3>${inline(line.replace(/^#{1,4}\s/, ''))}</h3>`); continue }
    if (/^>\s?/.test(line)) { out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`); continue }
    if (!line.trim()) continue
    out.push(`<p>${inline(line)}</p>`)
  }
  if (inList) out.push('</ul>')
  return out.join('\n')
}

/* ── 总览 ─────────────────────────────────────────────────────────────── */
async function viewOverview(main) {
  S.summary = await API('/api/summary'); foot()
  const s = S.summary
  const w = s.wake
  const wd = s.wakeDetail || {}
  /* 2026-11-02 19:2x 主人：「出海要能看见下次醒来预估时间（实时更新）。如果被在岸延迟的话。」
   * 显示的是 wakeRuntime 算出来的 estimateAt（在岸在跑/刚收工会往后推），不是死计划。 */
  const nextIso = wd.estimateAt || wd.nextAt
  const wakeAt = nextIso ? new Date(nextIso) : null
  const mins = wakeAt ? Math.round((wakeAt - Date.now()) / 60000) : null
  /* 2026-11-01 19:1x 主人：「总览里面，要检查在岸，出海的具体状态」——
   * 这两块不是摘要数字，是「现在谁在跑、跑到哪、下一次几点」。 */
  const d = s.door || {}
  const doorRunning = Boolean(d.active)
  const ctxPct = d.soft ? Math.min(100, Math.round((d.tokens / d.soft) * 100)) : 0
  const nextMin = mins
  const lastW = wd.last || null
  main.innerHTML = `
    <div class="page-head"><h1>总览</h1><p class="lead">一眼能看完的东西放这里；细节在导航里。</p></div>
    <section class="grid overview-cards">
      <div class="card">
        <div class="k">此刻心情</div>
        <div class="big">${esc(s.mood.mood || '没写')}</div>
        <div class="sub">${s.mood.value ?? '—'} / 100 · ${rel(s.mood.at)}</div>
        <div class="bar"><i style="width:${Math.max(0, Math.min(100, s.mood.value || 0))}%"></i></div>
        <div class="sub" style="margin-top:6px">${(s.mood.channels || []).slice(0, 3).map((c) => `${c.label} ${c.value.toFixed(2)}`).join(' · ') || '六条通道都空着'}${s.mood.arousal != null ? ` · 劲头 ${s.mood.arousal}` : ''}</div>
        <a class="card-link" href="#mood">心情怎么变的 →</a>
      </div>
      <div class="card">
        <div class="k">下一次出海</div>
        <div class="big">${wakeAt ? wakeAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '没定'}</div>
        <div class="sub">${mins == null ? '交默认窗口' : mins > 0 ? `还有 ${mins} 分钟` : '已经到点'}${wd.delayed ? ' · 在岸延迟' : ''}</div>
      </div>
      <div class="card">
        <div class="k">记忆</div>
        <div class="big">${s.counts.live}</div>
        <div class="sub">共 ${s.counts.memory} 条 · 7 天 ${s.counts.last7} 条</div>
      </div>
      <div class="card">
        <div class="k">长势</div>
        <div class="big">${esc(s.growth?.stageLabel || '—')}</div>
        <div class="sub">${s.growth ? `#${s.growth.turns} 轮 · 话量 ${(s.growth.shown?.verbosity ?? 0).toFixed(2)} / 主动 ${(s.growth.shown?.initiative ?? 0).toFixed(2)}` : '还没启用'}</div>
        <div class="sub" style="font-size:11px;opacity:.65">${esc(s.growth?.lastSettle?.moved?.[0] || '这一批没动参数')}</div>
      </div>
      <div class="card">
        <div class="k">今天花了</div>
        <div class="big">${money(s.budget?.total)}</div>
        <div class="sub">出海 ${money(s.budget?.wake)} · 在岸 ${money(s.budget?.door)} · QQ ${money(s.budget?.qq)} · QQ自主 ${money(s.budget?.qqself)} · 小屋决策 ${money(s.budget?.cabin)}</div>
      </div>
      ${(() => {
        const bal = (s.balances || [])[0]
        if (!bal) return '<div class="card"><div class="k">DeepSeek 余额</div><div class="big">—</div><div class="sub">宿主还没写过快照</div></div>'
        const cur = String(bal.currency || '').toUpperCase()
        const num = Number(bal.balance)
        const zero = !Number.isFinite(num) || num === 0
        const good = zero && bal.lastGood ? bal.lastGood : null
        const shown = good || bal
        const shownCur = String(shown.currency || '').toUpperCase()
        const sign = shownCur === 'CNY' || shownCur === '' ? '¥' : shownCur === 'USD' ? '$' : ''
        const low = !zero && shownCur === 'CNY' && Number(shown.balance) < 5
        return `<div class="card"><div class="k">${esc(bal.displayName || 'DeepSeek')} 余额</div>
          <div class="big ${low ? 'red' : ''}" title="来源：~/.dsh/dsh-usage/provider-snapshots.json + state/balance-history.jsonl">${sign}${esc(shown.balance)}</div>
          <div class="sub">${good ? `宿主现在报 0 · 上次有效值 ${rel(new Date(good.at).toISOString())}` : zero ? '宿主报 0，可能查询失败' : low ? '快见底了' : (bal.updatedAt ? rel(new Date(bal.updatedAt).toISOString()) + '更新' : '')}</div>
          <div class="sub">今天已花 ${money(s.budget?.total)}（以账本为准）</div></div>`
      })()}
    </section>
    <section class="panels2">
      <div class="panel statuscard">
        <div class="panel-head">
          <h3>在岸</h3>
          <span class="pill ${doorRunning ? 'ok' : 'idle'}">${doorRunning ? '在跑' : '空闲'}</span>
          <a class="card-link" href="#health">全部检查 →</a>
        </div>
        <div class="statline"><span>这一班</span><b>${doorRunning ? `pid ${d.pid} · 已 ${durSec(d.elapsedSec)}` : (d.pid && d.alive ? `pid ${d.pid} 有进程、没登记活动` : '没有班在跑')}</b></div>
        ${doorRunning && d.task ? `<div class="statline"><span>在做什么</span><b class="ell">${esc(d.task)}</b></div>` : ''}
        <div class="statline"><span>上下文</span><b>${d.tokens ? `${Math.round(d.tokens / 1000)}k / ${Math.round(d.soft / 1000)}k` : '—'}${d.requested ? ' · 已递交接提醒' : ''}</b></div>
        ${d.soft ? `<div class="bar thin"><i style="width:${ctxPct}%"></i></div>` : ''}
        <div class="statline"><span>宿主</span><b>${d.hostPid ? `${d.hostAlive ? '在跑' : '不在了'} · pid ${d.hostPid}` : '没登记'}</b></div>
        ${d.handover ? `<div class="statline"><span>上次交接</span><b>${esc(d.handover.phase || '—')} · ${clock(d.handover.at)} · ${Math.round((d.handover.tokens || 0) / 1000)}k</b></div>` : ''}
      </div>
      <div class="panel statuscard">
        <div class="panel-head">
          <h3>出海</h3>
          <span class="pill ${wd.enabled ? 'ok' : 'idle'}">${wd.enabled ? '自动开着' : '关着'}</span>
          <a class="card-link" href="#health">全部检查 →</a>
        </div>
        ${wd.live?.ageSec != null ? `<div class="statline"><span>这一班</span><b>${wd.live.active ? `正在跑 · 最近输出 ${durSec(wd.live.ageSec)}前` : `没在跑 · 最后输出 ${clock(wd.live.logAt)}`}${wd.live.running ? ` · 登记在跑 ${wd.live.running} 轮` : ''}</b></div>` : ''}
        <div class="statline"><span>下一次</span><b id="wakenext" data-wake-at="${esc(nextIso || '')}">${wakeLine(nextIso)}</b></div>
        ${wd.delayed && wd.nextAt ? `<div class="statline"><span>原计划</span><b>${clock(wd.nextAt)}</b></div>` : ''}
        ${wd.delayNote ? `<div class="planwhy warnwhy" id="wakedelay">${esc(wd.delayNote)}</div>` : '<div class="planwhy warnwhy" id="wakedelay"></div>'}
        ${wd.plan?.why ? `<div class="planwhy">${esc(wd.plan.why)}</div>` : ''}
        <div class="statline"><span>上一轮</span><b>${lastW ? `${clock(lastW.at)} · ${esc(lastW.status || '—')}${lastW.seconds ? ` · ${durSec(lastW.seconds)}` : ''}${lastW.cost ? ` · ¥${lastW.cost.toFixed(2)}` : ''}` : '还没有记录'}</b></div>
        <div class="statline"><span>今天</span><b>${wd.today ? `${wd.today.total} 轮 · 成功 ${wd.today.done} · 失败 ${wd.today.failed} · ¥${(wd.today.cost || 0).toFixed(2)}` : '—'}</b></div>
        <div class="statline"><span>开关</span><b>${wd.enabled ? '自动出海开着' : '自动出海关着'}${wd.wakesPerDay ? ` · 每天最多 ${wd.wakesPerDay} 次` : ' · 每天不限次数'}</b></div>
      </div>
    </section>
    ${w?.why ? `<section class="panel"><h3>为什么这个点醒</h3><p class="why">${esc(w.why)}</p></section>` : ''}
    <section class="panel" id="goalpanel">
      <div class="panel-head"><h3>目标</h3><button class="mini-btn" id="goaledit">编辑这篇</button></div>
      ${s.goal ? `<div class="md md-full ${s.goal.length > 1200 ? 'md-cols' : ''}">${mdToHtml(s.goal)}</div>` : '<span class="empty">还没写过目标。</span>'}
    </section>
    <section class="panel" id="pendingpanel">
      <div class="panel-head">
        <h3>没做完的</h3>
        <span class="mini">${s.counts.pending} 条 · 勾掉直接写回 self/pending.md</span>
        <button class="mini-btn" id="pendingtoggle">收起</button>
        <button class="mini-btn" id="pendingedit">编辑全文</button>
      </div>
      <div class="pending-list" id="pendinglist">
        ${(s.pendingSections || []).length
    ? s.pendingSections.map((sec) => `
          ${sec.title ? `<div class="pending-sec">${esc(sec.title)}</div>` : ''}
          ${sec.items.map((it) => `<label class="pitem">
            <input type="checkbox" data-line="${it.line}" data-head="${esc(it.text.split('\n')[0].slice(0, 60))}">
            <span class="pitem-md md">${mdToHtml(it.text)}</span>
          </label>`).join('')}
        `).join('')
    : '<span class="empty">没有未完成的。</span>'}
      </div>
    </section>`
  $('#goaledit').onclick = () => editSelfFile('goals')
  $('#pendingedit').onclick = () => editSelfFile('pending')
  $('#pendingtoggle').onclick = () => {
    const list = $('#pendinglist')
    const collapsed = list.classList.toggle('collapsed')
    $('#pendingtoggle').textContent = collapsed ? '展开全部' : '收起'
  }
  for (const box of $$('#pendingpanel input[type=checkbox]')) box.onchange = async () => {
    /* 2026-11-02 19:2x 主人：「刚刚我不小心点了两下……好像勾掉两个了」——
     * 第一次保存后页面重绘，双击的第二下会落在新 DOM 的下一行。加 1.2 秒锁，连点只认第一下。 */
    if (Date.now() - (S.pendingAt || 0) < 1200) { box.checked = false; return }
    S.pendingAt = Date.now()
    box.disabled = true
    for (const b of $$('#pendingpanel input[type=checkbox]')) b.disabled = true
    try {
      const r = await API('/api/self?file=pending')
      const lines = String(r.file?.text || '').split('\n')
      let idx = Number(box.dataset.line)
      if (!Number.isInteger(idx) || !/^- \[ \]\s*/.test(lines[idx] || '')) {
        const head = String(box.dataset.head || '').slice(0, 40)
        idx = lines.findIndex((l) => /^- \[ \]\s*/.test(l) && l.trim().slice(6).startsWith(head))
      }
      if (idx < 0) throw new Error('pending 里找不到这一条（可能刚被改过），刷新再看')
      const hm = new Date().toTimeString().slice(0, 5)
      lines[idx] = `${lines[idx].replace(/^(\s*)- \[ \]/, '$1- [x]').trimEnd()}  ← 控制台 ${hm} 勾掉`
      const saved = await API('/api/self', { method: 'POST', body: JSON.stringify({ file: 'pending', text: lines.join('\n') }) })
      if (!saved.ok) throw new Error(saved.error || '保存失败')
      await viewOverview($('#main'))
    } catch (e) {
      box.checked = false
      S.pendingAt = 0
      for (const b of $$('#pendingpanel input[type=checkbox]')) b.disabled = false
      alert(String(e?.message || e))
    }
  }
  startWake()
}

/* 2026-11-01 19:0x 主人：「目标也要能编辑」。
 * 人格页本来就能改每个 self/*.md；总览这块以前只是照着念，现在直接给一个口子，
 * 点「编辑这篇」→ 切到人格页的 goals，并且已经展开编辑框。 */
function editSelfFile(id) {
  S.selfFile = id
  S.selfEditing = true
  S.selfMsg = ''
  if ((location.hash || '').replace('#', '') === 'self') route()
  else location.hash = '#self'
}

/* ── 检查 ─────────────────────────────────────────────────────────────── */
/* 2026-11-01 19:1x 主人：「加一个检查页面，检查所有情况……还可以检查多设备连接状态」。
 * 服务端 /api/health 逐项查完，这里只负责分组显示 + 一眼看出哪项红了。 */
const HLEVEL = { ok: '正常', warn: '留意', bad: '出问题' }
const HORDER = { bad: 0, warn: 1, ok: 2 }
async function viewHealth(main) {
  main.innerHTML = `<div class="page-head"><h1>检查</h1><p class="lead">控制台自己、在岸、出海、额度、记忆、Hindsight、飞书、B站、抖音、设备、Windows、审核台 —— 一页看完。</p></div>
    <div class="health-top" id="htop"></div><div class="health-grid" id="hgrid"></div>`
  const run = async () => {
    const top = $('#htop'), grid = $('#hgrid')
    top.innerHTML = '<span class="hsum">逐项查一遍…</span>'
    try {
      const h = await API('/api/health')
      const sum = h.summary || {}
      top.innerHTML = `
        <span class="pill ${sum.bad ? 'bad' : 'ok'}">${sum.bad || 0} 出问题</span>
        <span class="pill ${sum.warn ? 'warn' : 'ok'}">${sum.warn || 0} 留意</span>
        <span class="pill ok">${sum.ok || 0} 正常</span>
        <span class="hwhen">${clock(h.at)} 查的</span>
        <button id="hreload">一键重查</button>`
      const groups = []
      for (const it of h.items) {
        let g = groups.find((x) => x.name === it.group)
        if (!g) { g = { name: it.group, items: [] }; groups.push(g) }
        g.items.push(it)
      }
      grid.innerHTML = groups.map((g) => {
        const worst = g.items.slice().sort((a, b) => HORDER[a.level] - HORDER[b.level])[0]
        return `<section class="panel hgroup">
          <div class="panel-head"><h3>${esc(g.name)}</h3><span class="pill ${worst.level}">${HLEVEL[worst.level] || worst.level}</span></div>
          ${g.items.map((it) => `<div class="hitem ${it.level}">
            <i class="hdot"></i>
            <div class="hmain"><div class="hname">${esc(it.name)} <b>${esc(it.text)}</b></div>${it.detail ? `<div class="hdetail">${esc(it.detail)}</div>` : ''}</div>
          </div>`).join('')}
          ${g.name === '天数 V4.1' ? `<div class="hitem" style="gap:8px;flex-wrap:wrap;align-items:center">
            <button class="mini-btn" data-ch="direct">测直连</button>
            <button class="mini-btn" data-ch="sub2api">测 Sub2API</button>
            <span class="hdetail" data-dvout style="white-space:pre-wrap">各发一条最短对话，失败会说是哪一步卡的</span>
          </div>` : ''}
        </section>`
      }).join('')
      $('#hreload').onclick = run
      const dvout = grid.querySelector('[data-dvout]')
      for (const b of grid.querySelectorAll('[data-ch]')) {
        b.onclick = async () => {
          const id = b.dataset.ch
          const label = id === 'sub2api' ? 'Sub2API' : '直连'
          for (const x of grid.querySelectorAll('[data-ch]')) x.disabled = true
          if (dvout) dvout.textContent = `正在发 ${label} 的最短对话（模型冷时可能要十几秒）…`
          try {
            const r = await API('/api/channels/test', { method: 'POST', body: JSON.stringify({ id }) })
            if (dvout) dvout.textContent = r.ok
              ? `${label}：通了 · ${r.ms} ms · 回复「${String(r.reply || '').slice(0, 60)}」`
              : `${label}：没通${r.stage ? `（${r.stage}）` : ''} · ${String(r.error || '').slice(0, 160)}`
          } catch (e) {
            if (dvout) dvout.textContent = `${label}：失败 · ${e.message || e}`
          }
          for (const x of grid.querySelectorAll('[data-ch]')) x.disabled = false
        }
      }
    } catch (e) {
      grid.innerHTML = `<div class="empty">检查没跑起来：${esc(e.message || e)}</div>`
      top.innerHTML = '<span class="hsum">读不到 /api/health</span><button id="hreload">再试一次</button>'
      $('#hreload').onclick = run
    }
  }
  run()
}

/* ── 记忆大脑 ─────────────────────────────────────────────────────────── */
/* 2026-11-06 20:5x 主人：「把星系图设为记忆那里的默认显示」。
 * 记忆大脑默认直接开整屏星系；三张图（记忆 / 事实链 / 世界观）是同一台渲染器换数据，
 * 用 #brain/galaxy、#brain/facts、#brain/world 切。旧的主题团画布和「收链」视图没删：
 * #brain/topic、#brain/chain（那是能就地写库的两张老图，别一脚踢掉）。 */
function viewBrainGalaxy(main, mode) {
  const tabs = [['memory', '记忆星系'], ['facts', '事实链'], ['world', '世界观']]
  const M = tabs.some(([k]) => k === mode) ? mode : 'memory'
  const src = `/galaxy?mode=${M}&pulse=1&v=${Date.now()}`
  main.innerHTML = `
    <div class="page-head">
      <h1>记忆大脑</h1>
      <p class="lead">整屏星系：黑洞居中，主题恒星绕它转，记忆是行星、碎记忆是卫星。点星球（含卫星、星系名）看右侧详情并亮连线；双击飞过去；左键拖动转视角，右键/Shift 拖动平移，双指滚动平移、⌘+滚轮缩放；左下「标签」看每个星系多少条。</p>
    </div>
    <div class="brain-bar">
      <div class="brain-seg" id="gseg" role="tablist" aria-label="星系数据">
        ${tabs.map(([k, n]) => `<button type="button" data-gal="${k}" class="${k === M ? 'on' : ''}">${n}</button>`).join('')}
      </div>
      <a class="mini-btn" href="#brain/topic">主题团画布</a>
      <a class="mini-btn" href="#brain/chain">事实链收链</a>
      <a class="mini-btn" href="/galaxy?mode=${M}" target="_blank" rel="noopener" title="旧版：独立整屏页，不再从控制台里跳">旧版 ↗</a>
      <span class="muted" style="font-size:11px">数据每次打开现算</span>
    </div>
    <div class="gxframe"><iframe id="gxIframe" src="${src}" title="记忆星系" allow="fullscreen" allowfullscreen></iframe></div>`
  for (const b of $$('#gseg button')) {
    b.onclick = () => { location.hash = '#brain/' + (b.dataset.gal === 'memory' ? 'galaxy' : b.dataset.gal) }
  }
}

async function viewBrain(main) {
  const qs0 = new URLSearchParams(location.search)
  const seg = (location.hash || '').replace(/^#/, '').split('/').map((x) => decodeURIComponent(x))
  const sub = String(seg[1] || '').toLowerCase()
  if (sub === 'galaxy' || sub === 'memory' || sub === 'facts' || sub === 'world') {
    return viewBrainGalaxy(main, sub === 'world' ? 'world' : sub === 'facts' ? 'facts' : 'memory')
  }
  /* 没带子路径 —— 默认就是星系（见上）。老的 ?view=facts 只有带 facts=<key> 的深链
   * 才还给旧画布；只挂一个 ?view=facts 的历史残留（以前点「事实链」留下的）不许它顶掉默认。 */
  if (!sub) return viewBrainGalaxy(main, 'memory')
  const legacyFacts = sub === 'chain' || (qs0.get('view') === 'facts' && qs0.get('facts'))

  main.innerHTML = `
    <div class="page-head">
      <h1>记忆大脑</h1>
      <p class="lead">三种看法：<b style="color:#9fe3d8">记忆</b>是一个主题一团、团里一条条记忆；<b style="color:#9fe3d8">事实链</b>是一个事实键一个点，点开看它改过几次、收成一句 summary；<b style="color:#9fe3d8">记忆星系</b>是整屏的星空——黑洞居中，主题恒星绕它转，记忆是行星、碎记忆是卫星。</p>
    </div>
    <div class="brain-bar">
      <div class="brain-seg" id="bseg" role="tablist" aria-label="视图">
        <button type="button" data-view="topic">记忆</button>
        <button type="button" data-view="facts">事实链</button>
      </div>
      <a class="mini-btn" id="bgal" href="/galaxy" target="_blank" rel="noopener" title="整屏星系：黑洞居中、主题恒星绕转、记忆是行星、碎记忆是卫星，联系画成弧线；3D/2D、聚类数、节点数都能调">✦ 记忆星系 ↗</a>
      <a class="mini-btn" href="/galaxy?mode=facts" target="_blank" rel="noopener" title="同一套星系，画的是事实键：一个键的每次说法都上图，靠弧线连成一条链，最新那条大而亮">✦ 事实链 ↗</a>
      <a class="mini-btn" href="/galaxy?mode=world" target="_blank" rel="noopener" title="同一套星系，画的是世界观：书里每章一个系统、每个知识点一颗行星，我自己立的判断按主题分">✦ 世界观 ↗</a>
      <input id="bq" placeholder="搜一个词，命中的会亮起来" />
      <span id="bstat" class="stat"></span>
    </div>
    <div class="brain-opts">
      <label class="rng">显示 <input id="bl" type="range" min="120" max="900" step="60" value="360"><b id="blv">360</b> 条</label>
      <button type="button" id="ball" class="mini" title="把画布上限拉到全部记忆">全部</button>
      <label class="rng" id="bmg">取样 <select id="bm"><option value="even">均匀（看全历史）</option><option value="important">重要优先</option></select></label>
      <label class="rng" id="bgg">分组 <select id="bg"><option value="topic">主题（自动归类）</option><option value="tag">标签（自由长）</option></select></label>
      <label class="rng" id="bsg">范围 <select id="bs"><option value="all">全部事实（含只一条）</option><option value="chains">只看改过口的</option></select></label>
    </div>
    <p class="brain-note" id="bnote">显示条数是画布上限，不是筛选；点的大小、团里靠内还是靠外，才由重要性决定。点一个节点会亮起它和别人的连线。</p>
    <div class="brain-wrap" id="bwrap">
      <canvas id="cv"></canvas>
      <div id="tip" class="tip" hidden></div>
      <div class="hint" id="bhint">拖动平移 · 滚轮缩放 · 点节点看原文</div>
      <aside id="detail" class="detail"></aside>
    </div>
    <div class="legend" id="bleg">${Object.entries(KIND).map(([k, v]) => `<span><i style="background:${KIND_COLOR[k]}"></i>${v}</span>`).join('')}<span><i class="tagdot"></i>主题</span></div>`

  let limit = 360
  let mode = 'even'
  let factScope = 'all'   // all = 连只记过一次的键也画；chains = 只看改过口的
  let viewMode = legacyFacts ? 'facts' : 'topic'
  const wantGroup = qs0.get('group')
  let groupMode = wantGroup === 'tag' ? 'tag' : 'topic'
  $('#bg').value = groupMode
  if (qs0.get('singles') === '0') factScope = 'chains'
  $('#bs').value = factScope
  let brain = null

  const syncSeg = () => {
    for (const b of $$('#bseg button')) b.classList.toggle('on', b.dataset.view === viewMode)
  }

  const applyModeChrome = () => {
    const facts = viewMode === 'facts'
    syncSeg()
    $('#bmg').style.display = facts ? 'none' : ''
    $('#bgg').style.display = facts ? 'none' : ''
    $('#bsg').style.display = facts ? '' : 'none'
    $('#bleg').innerHTML = facts
      ? Object.entries(KIND).map(([k, v]) => `<span><i style="background:${KIND_COLOR[k]}"></i>${v}</span>`).join('') + '<span><i class="tagdot"></i>事实键</span><span><i class="singledot"></i>只一条</span><span><i class="sumdot"></i>收过 summary</span><span><i style="background:transparent;border:1px solid #f0b060;box-sizing:border-box"></i>最近 14 天</span>'
      : Object.entries(KIND).map(([k, v]) => `<span><i style="background:${KIND_COLOR[k]}"></i>${v}</span>`).join('') + '<span><i class="tagdot"></i>主题</span>'
    $('#bnote').textContent = facts
      ? '一个点 = 一个事实键（对象.方面），整张图装在大脑轮廓里：额叶/顶叶/颞叶/枕叶/小脑各归各的组。点越大、越亮 = 越重要（长期事实、改过多次、收过 summary 的抬分）；同一个团里越新的越靠外圈，14 天内新记的带琥珀圈、名字自动写出来——最新的就在最外面。额极两个标记是在岸（门房）和出海（醒来）：亮着的会话把这一班读进上下文的键点亮——青环=在岸，蓝环=出海。点开一个键看它改过几次，能就地「收成 summary」——本地模板，0 token，只追加、不删旧。'
      : '显示条数是画布上限，不是筛选：均匀 = 跨全部记忆等距抽，早期记忆不会消失；重要优先 = 按重要性取前 N。点的大小、团里靠内还是靠外，才由重要性决定。'
    $('#bhint').textContent = facts
      ? '拖动平移 · 滚轮缩放 · 点节点看版本链 · 再点一次「确认写入」才收链'
      : '拖动平移 · 滚轮缩放 · 点节点看原文 · 点主题名聚焦'
  }
  applyModeChrome()

  let loadSeq = 0
  let deepOpened = false   // ?facts= / ?sel= 只在第一次铺开时用，切视图回来不许再自动弹详情
  const emptyDetail = () => {
    const el = $('#detail')
    el.classList.remove('on')
    el.innerHTML = '<div class="d-empty"><b>版本链</b><span>点左边一个事实键，这里列出它改过几次、哪些说法被取代、现在是什么；也能就地收成一句 summary。</span></div>'
  }
  const load = async (keepKey = '') => {
    const seq = ++loadSeq
    const stat = $('#bstat', main)
    const tip = $('#tip', main)
    stat.textContent = '铺开中…'
    tip.hidden = true
    let data
    try {
      data = await API(viewMode === 'facts'
        ? `/api/graph?view=facts&limit=${Math.min(600, limit)}&singles=${factScope === 'chains' ? '0' : '1'}`
        : `/api/graph?limit=${limit}&mode=${mode}`)
    } catch (e) {
      if (seq !== loadSeq || !stat.isConnected) return
      brain?.destroy(); brain = null
      const cv = $('#cv', main)
      cv.getContext('2d')?.clearRect(0, 0, cv.width, cv.height)
      emptyDetail()
      stat.textContent = memoryError(e)
      return false
    }
    if (seq !== loadSeq || !stat.isConnected) return
    const shared = data.memorySource === 'shared'
    if (shared) {
      $('#bnote', main).textContent = '共享摘要来自 Mac；此处可以查阅关系和修订，私密原文请在获准的 Mac 对话中查询。'
      $('#bhint', main).textContent = '拖动平移 · 滚轮缩放 · 点节点看摘要'
    }
    if (viewMode === 'facts') {
      brain?.destroy()
      emptyDetail()
      brain = new FactBrain($('#cv'), $('#bwrap'), data, $('#tip'), $('#detail'), (st) => { $('#bstat').textContent = st }, (key) => load(key))
      const s = data.stats || {}
      const ses = data.sessions || {}
      const doorTxt = ses.door?.running ? `在岸运行中·亮 ${data.activation?.activeNodes || 0}` : '在岸休眠'
      const wakeTxt = ses.wake?.running ? '出海运行中' : '出海休眠'
      stat.textContent = `${s.drawnNodes} 个键（${s.drawnSingles || 0} 个只一条）· ${s.drawnEdges} 条边 · 最长链 ${s.maxChain} · ${shared ? '共享摘要' : `${doorTxt} · ${wakeTxt}`}`
      const want = keepKey || (deepOpened ? '' : qs0.get('facts'))
      if (want) { brain.selectKey(want); deepOpened = true }
      return true
    }
    /* 2026-11-03 22:5x 主人：「记忆那里显示上限900，但是我们有992个。上限应该是全部」。
       滑块上限跟着实际条数走（向上取整到 60 的倍数），不再写死 900；「全部」按钮一键拉到顶。 */
    const blEl = $('#bl')
    const totalN = Number(data.total) || 0
    const wantMax = Math.max(900, Math.ceil(totalN / 60) * 60)
    if (Number(blEl.max) !== wantMax) blEl.max = String(wantMax)
    if (Number(blEl.value) > wantMax) { blEl.value = String(wantMax); limit = wantMax; $('#blv').textContent = String(wantMax) }
    brain?.destroy()
    emptyDetail()
    brain = new Brain($('#cv'), $('#bwrap'), data, $('#tip'), $('#detail'), (st) => { $('#bstat').textContent = st }, groupMode)
    const other = brain.clusters.find((c) => c.tag === '其它')
    $('#bstat').textContent = `${data.shown} / ${data.total} 条 · ${mode === 'important' ? '重要优先' : '均匀取样'} · ${brain.clusters.length} 团`
      + (other ? ` · 其它 ${other.nodes.length}（${Math.round((other.nodes.length / Math.max(1, data.shown)) * 100)}%）` : ' · 无「其它」')
    const want = keepKey || (deepOpened ? '' : qs0.get('sel'))
    if (want) {
      const n = brain.nodes.find((x) => x.id === want)
      if (n) { brain.sel = n.id; brain.showDetail(n); brain.draw(); deepOpened = true }
    }
    return true
  }
  const currentCanvas = $('#cv', main)
  if (await load() && viewMode !== 'facts') $('#bstat', main).textContent += ' · 每 30 秒刷新'
  if (!currentCanvas.isConnected) return
  stopBrain()
  brainTimer = setInterval(async () => {
    if (viewMode === 'facts') return   // 事实链很少变；别在你看链接的时候把图重排
    if (!brain) return load()
    const seq = loadSeq
    try {
      const d = await API(`/api/graph?limit=${limit}&mode=${mode}`)
      if (seq !== loadSeq || !currentCanvas.isConnected) return
      if (brain?.memorySource !== d.memorySource) return load()
      brain?.update(d)
    } catch (e) {
      if (seq === loadSeq && currentCanvas.isConnected && e.message === 'shared_memory_unavailable') return load()
    }
  }, 30000)
  $('#bl').oninput = (e) => { $('#blv').textContent = e.target.value }
  $('#bl').onchange = (e) => { limit = Number(e.target.value); load() }
  $('#ball').onclick = () => {
    const el = $('#bl')
    el.value = el.max
    $('#blv').textContent = el.max
    limit = Number(el.max)
    load()
  }
  $('#bm').onchange = (e) => { mode = e.target.value; load() }
  $('#bg').onchange = (e) => { groupMode = e.target.value; load() }
  $('#bs').onchange = (e) => { factScope = e.target.value === 'chains' ? 'chains' : 'all'; load() }
  $('#bseg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-view]')
    if (!btn || btn.dataset.view === viewMode) return
    viewMode = btn.dataset.view
    // 切视图先把上一张图的详情收掉：否则事实链的版本链会压在新图上（00:5x 实测）
    emptyDetail()
    applyModeChrome()
    /* 2026-11-06 20:5x：老画布也走 hash（#brain/topic / #brain/chain）。
     * 以前往 query 里写 ?view=facts，和「默认星系」抢默认值（刷新又回旧图）。 */
    location.hash = '#brain/' + (viewMode === 'facts' ? 'chain' : 'topic')
  })
  $('#bq').onkeydown = async (e) => {
    if (e.key !== 'Enter') return
    const q = e.target.value.trim()
    if (!q) return brain?.setHits?.([])
    if (viewMode === 'facts') {
      const hit = (brain?.nodes || []).filter((n) => String(n.id).includes(q) || String(n.gist || '').includes(q))
      brain?.setHits?.(hit.map((n) => n.id))
      return
    }
    try {
      const r = await API(`/api/search?q=${encodeURIComponent(q)}&limit=60`)
      brain?.setHits(r.hits.map((h) => h.id))
    } catch (e) {
      if (currentCanvas.isConnected) $('#bstat', main).textContent = memoryError(e)
    }
  }
}

/* ── 事实链视图（2026-11-02 00:2x）────────────────────────────────
 * 和静态页 /memory-neuron.html 同一份数据（lib/neuron.mjs）。区别只有两处：
 *   ① 图里只画有历史的键（单条不画）；② 右侧能就地「收成 summary」（写库，追加）。
 * 布局故意做得比主题团简单：按对象前缀分组，组在圆周上、键在组内小圈上。
 * 不跑力导向 —— 事实键是离散对象，力导向只会把它们搅成一团。 */
class FactBrain {
  constructor(cv, wrap, data, tip, detail, onStat, onChanged) {
    this.cv = cv; this.wrap = wrap; this.tip = tip; this.detail = detail
    this.onStat = onStat; this.onChanged = onChanged
    this.ctx = cv.getContext('2d')
    this.nodes = (data.nodes || []).map((n) => ({ ...n, prefix: n.prefix || String(n.id).split('.')[0] }))
    this.byId = new Map(this.nodes.map((n) => [n.id, n]))
    this.edges = data.edges || []
    this.adj = new Map(this.nodes.map((n) => [n.id, new Set()]))
    for (const e of this.edges) {
      if (e.from === e.to) continue
      if (this.adj.has(e.from) && this.adj.has(e.to)) { this.adj.get(e.from).add(e.to); this.adj.get(e.to).add(e.from) }
    }
    this.stats = data.stats || {}
    /* 2026-11-03 04:3x 主人：「记忆节点图做成大脑的样子……当前运行的会话包括出海和在岸。
       当前激活了哪些记忆信息节点，可以在图中显示激活。」坐标由服务端 lib/neuron.mjs 算好，
       这里只管画：轮廓/脑纹/脑区、会话标记、被这一班读过的节点亮起来。 */
    this.brain = data.brain || null
    this.sessions = data.sessions || null
    this.sel = null; this.hover = null; this.zoom = 1; this.panX = 0; this.panY = 0
    this.hits = new Set()
    this.req = 0
    this.alive = true
    /* 视图切换时旧实例的监听器必须一起拆掉：画布是同一个 #cv，
       旧监听器留着会在新视图上继续拖/缩/选，这就是「切换错乱」的另一半（00:5x）。 */
    this.ac = new AbortController()
    this.resize()
    this.layout()
    this.bind()
    this.draw()
    this.ro = new ResizeObserver(() => {
      const pw = this.W, ph = this.H
      this.resize()
      // 首帧画布常常还是 0 宽；尺寸变了就重排，别让所有组挤在原点附近
      if (Math.abs(this.W - pw) > 30 || Math.abs(this.H - ph) > 30) this.layout()
      this.draw()
    })
    this.ro.observe(wrap)
  }

  layout() {
    /* 服务端给了归一化脑坐标（新版 /api/graph?view=facts）就直接用：
       脑形布局和静态神经元页同一套，浏览器不再自己装箱。 */
    if (this.brain && this.nodes.length && Number.isFinite(this.nodes[0].bx)) { this.layoutBrain(); return }
    const byPrefix = new Map()
    for (const n of this.nodes) {
      const p = n.prefix || '其它'
      if (!byPrefix.has(p)) byPrefix.set(p, [])
      byPrefix.get(p).push(n)
    }
    /* 2026-11-02 01:5x：默认把「只一条」的键也画出来（321 个键），小组太多会把组名糊成一片，
       所以只有 1 个键的对象并进「其它」；节点自己的 prefix 不改，点选后的同对象高亮仍然准。 */
    const groups = new Map()
    for (const [p, arr] of byPrefix) {
      const key = arr.length < 2 ? '其它' : p
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(...arr)
    }
    /* 2026-11-02 00:5x 重写：旧版先给组定半径、装箱、再按 k 缩圆心 —— 半径不跟着缩，
       圆心挤进来、圆盘还是原来那么大，于是全叠在中间。现在先按「点要占多少」算组半径，
       装箱后坐标和半径**一起**缩放，只缩一次，任何 k 都不会改变重叠关系。 */
    const packed = []
    for (const [prefix, arr] of groups) {
      arr.sort((a, b) => (b.count || 1) - (a.count || 1) || String(a.id).localeCompare(String(b.id)))
      /* 只一条的键用小点：它是「事实」但还没有版本链，不该和有历史的键抢视线。 */
      for (const n of arr) n.r = n.single ? 3.1 : 4.2 + Math.min(6.2, Math.sqrt(n.count || 1) * 1.85)
      const maxR = arr.reduce((m, n) => Math.max(m, n.r), 4)
      /* 组内不再排成一个空心大圈（一眼看去中间是个大洞，主人在 01:0x 说「排版丑」）。
         改成向日葵盘：半径按 sqrt(i/N) 长，角度走黄金角 —— 点铺满圆盘、重要的靠里。 */
      const ring = arr.length < 2 ? 0
        : Math.max(maxR + 6, Math.sqrt(arr.length) * (maxR + 4.5))
      packed.push({ prefix, nodes: arr, ring, r: ring + maxR + 9, x: 0, y: 0 })
    }
    packed.sort((a, b) => b.nodes.length - a.nodes.length)

    // 画布右侧留出详情面板的宽度再算半径：窄屏打开详情时，图不会顶到面板底下
    const reserve = Math.min(360, (this.W || 900) * 0.44)
    const A = Math.max(120, Math.min((this.W || 900) - reserve, this.H || 620) * 0.5 - 40)
    // 组太多/太大时先按面积缩一圈，避免装箱被推到画布外
    const area = packed.reduce((s, q) => s + Math.PI * q.r * q.r, 0)
    if (area > Math.PI * A * A * 0.5) {
      const s = Math.sqrt((Math.PI * A * A * 0.5) / area)
      for (const q of packed) {
        q.r *= s; q.ring *= s
        for (const n of q.nodes) n.r = Math.max(n.single ? 2.1 : 2.7, n.r * s)
      }
    }
    /* 圆盘装箱：一个对象一组，沿黄金角往外找第一个不重叠的位置。 */
    const placed = []
    for (const q of packed) {
      let x = 0, y = 0
      for (let step = 0; step < 20000; step += 1) {
        const a = step * 2.399963
        const rr = step === 0 ? 0 : 5.2 * Math.sqrt(step)
        x = Math.cos(a) * rr; y = Math.sin(a) * rr
        if (!placed.some((p) => (p.x - x) ** 2 + (p.y - y) ** 2 < (p.r + q.r + 12) ** 2)) break
      }
      placed.push({ ...q, x, y })
    }
    let extent = 0
    for (const q of placed) extent = Math.max(extent, Math.hypot(q.x, q.y) + q.r)
    // 允许放大到画布能容纳的圆（组少时别缩在中间一小坨）；上限 1.55，免得点大到压字
    const k = Math.max(0.55, Math.min(1.55, A / Math.max(1, extent)))
    // 居中：装箱从原点往外长，四个方向的边界不对称
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9
    for (const q of placed) {
      q.gx = q.x * k; q.gy = q.y * k; q.r *= k; q.ring *= k
      x0 = Math.min(x0, q.gx - q.r); x1 = Math.max(x1, q.gx + q.r)
      y0 = Math.min(y0, q.gy - q.r); y1 = Math.max(y1, q.gy + q.r)
    }
    const ox = (x0 + x1) / 2, oy = (y0 + y1) / 2
    this.groups = placed
    for (const q of placed) {
      q.gx -= ox; q.gy -= oy
      q.nodes.forEach((n, i) => {
        const a = i * 2.399963
        const rr = q.nodes.length === 1 ? 0 : q.ring * Math.sqrt((i + 0.5) / q.nodes.length)
        n.gx = q.gx; n.gy = q.gy
        n.x = q.gx + Math.cos(a) * rr
        n.y = q.gy + Math.sin(a) * rr
        n.r = Math.max(n.single ? 2.1 : 2.6, n.r * k)
        n.color = KIND_COLOR[n.kind] || '#5b8def'
      })
    }
  }

  /* 脑形布局：坐标在服务端算好（lib/neuron.mjs brainLayout），这里只换算成像素。
     团仍在（同对象前缀），但整张图被装进大脑轮廓：额叶/顶叶/颞叶/枕叶/小脑。 */
  layoutBrain() {
    const reserve = Math.min(360, (this.W || 900) * 0.44)
    const A = Math.max(130, Math.min(((this.W || 900) - reserve) * 0.5 - 16, ((this.H || 620) * 0.5 - 8) / 1.14))
    this.brainA = A
    const groups = new Map()
    for (const g of (this.brain.groups || [])) groups.set(g.prefix, g)
    this.groups = []
    const byGroup = new Map()
    for (const n of this.nodes) {
      const p = n.groupPrefix || n.prefix || '其它'
      if (!byGroup.has(p)) byGroup.set(p, [])
      byGroup.get(p).push(n)
    }
    for (const [prefix, nodes] of byGroup) {
      const g = groups.get(prefix)
      this.groups.push({
        prefix,
        gx: (g ? g.x : 0) * A, gy: (g ? g.y : 0) * A,
        r: Math.max(9, (g ? g.r : 0.04) * A),
        nodes,
      })
    }
    const scale = Math.max(0.7, Math.min(1.25, A / 300))
    for (const n of this.nodes) {
      n.x = n.bx * A; n.y = n.by * A
      /* 2026-11-09 23:4x 主人：「越重要的越醒目，时间最新的在最外面」。
         位置（bx/by）由服务端按时间排好——团内越新越靠外；这里只把 imp 变成大小和亮度。 */
      const imp = Math.max(0, Math.min(1, Number(n.imp) || 0))
      const base = n.single ? 1.6 : 1.9 + Math.min(4.2, Math.sqrt(n.count || 1) * 1.3)
      n.r = base * (0.72 + 0.9 * imp) * scale
      n.a = 0.34 + 0.66 * imp
      n.color = KIND_COLOR[n.kind] || '#5b8def'
    }
  }

  resize() {
    const r = this.cv.getBoundingClientRect()
    this.W = r.width; this.H = r.height
    const dpr = window.devicePixelRatio || 1
    this.cv.width = this.W * dpr; this.cv.height = this.H * dpr
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  setHits(ids) { this.hits = new Set(ids || []); this.draw() }

  relatedOf(n) {
    const nb = new Set(this.adj.get(n.id) || [])
    const pre = new Set(this.nodes.filter((m) => m !== n && m.prefix === n.prefix).map((m) => m.id))
    return { nb, pre }
  }

  /* 右栏常驻（宽屏），图始终画在剩下那块的正中。
     2026-11-02 01:0x 主人：「点节点切换会闪」——旧版只有面板打开才把可见区变窄，
     点一下整张图就横跳 180px；现在 reserve 与 layout 用的是同一个数，点谁都不动布局。 */
  panelW() {
    if (typeof window !== 'undefined' && window.matchMedia?.('(max-width:760px)').matches) return 0
    return Math.min(360, this.W * 0.44)
  }

  visW() {
    return this.W - this.panelW()
  }

  draw() {
    if (!this.alive) return
    const ctx = this.ctx
    ctx.clearRect(0, 0, this.W, this.H)
    ctx.save()
    ctx.translate(this.visW() / 2 + this.panX, this.H / 2 + this.panY)
    ctx.scale(this.zoom, this.zoom)
    const sel = this.byId.get(this.sel)
    const R = sel ? this.relatedOf(sel) : null
    const isRel = (n) => !sel || n === sel || R.nb.has(n.id) || R.pre.has(n.id)

    // 脑轮廓 + 脑纹 + 脑区（只有新版数据带 this.brain 时才画）
    if (this.brain) this.drawBrainShell(ctx)

    // 组底圈
    for (const g of this.groups) {
      ctx.strokeStyle = sel ? 'rgba(87,217,208,.045)' : 'rgba(87,217,208,.09)'
      ctx.beginPath(); ctx.arc(g.gx, g.gy, g.r, 0, Math.PI * 2); ctx.stroke()
    }

    // 跨键边
    for (const e of this.edges) {
      if (e.from === e.to) continue
      const a = this.byId.get(e.from), b = this.byId.get(e.to)
      if (!a || !b) continue
      const mine = sel && (e.from === sel.id || e.to === sel.id)
      ctx.strokeStyle = mine ? 'rgba(233,93,106,.85)' : 'rgba(233,93,106,.22)'
      ctx.lineWidth = mine ? 2 : 1
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke()
    }

    // 同对象虚线（选中时）
    if (sel) {
      ctx.strokeStyle = 'rgba(159,227,216,.22)'; ctx.setLineDash([2, 5]); ctx.lineWidth = 1
      for (const id of R.pre) {
        const m = this.byId.get(id); if (!m) continue
        ctx.beginPath(); ctx.moveTo(sel.x, sel.y); ctx.lineTo(m.x, m.y); ctx.stroke()
      }
      ctx.setLineDash([])
    }

    // 点画完再画字（字在屏幕坐标里画，不随缩放变形，也不会被后面的点盖住）
    for (const n of this.nodes) {
      const isHit = this.hits.has(n.id)
      /* 选中时别把其它点压到几乎看不见：0.13 会让整张图像消失了（点一下闪一下）。0.32 仍分得清主次。 */
      ctx.globalAlpha = sel ? (n === sel || R.nb.has(n.id) ? 1 : R.pre.has(n.id) ? 0.9 : 0.32) : 1
      if (n === sel) {
        const g = ctx.createRadialGradient(n.x, n.y, n.r * 0.6, n.x, n.y, n.r * 3.2)
        g.addColorStop(0, 'rgba(159,227,216,.30)'); g.addColorStop(1, 'rgba(159,227,216,0)')
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(n.x, n.y, n.r * 3.2, 0, Math.PI * 2); ctx.fill()
      }
      /* 当下激活（2026-11-03 04:3x）：这一班真读进上下文的节点，外圈亮一道光。
         在岸=青、出海=蓝；两个都跑过就双色圈。 */
      const actDoor = Number(n.act?.door) || 0
      const actWake = Number(n.act?.wake) || 0
      if (actDoor + actWake > 0) {
        const core = actDoor ? '87,217,208' : '143,180,255'
        const gg = ctx.createRadialGradient(n.x, n.y, n.r * 0.5, n.x, n.y, n.r * (3.4 + Math.min(2.6, actDoor + actWake)))
        gg.addColorStop(0, `rgba(${core},.30)`); gg.addColorStop(1, `rgba(${core},0)`)
        ctx.fillStyle = gg
        ctx.beginPath(); ctx.arc(n.x, n.y, n.r * (3.4 + Math.min(2.6, actDoor + actWake)), 0, Math.PI * 2); ctx.fill()
        ctx.strokeStyle = `rgba(${core},.95)`; ctx.lineWidth = 1.6
        ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 3.4, 0, Math.PI * 2); ctx.stroke()
        if (actDoor && actWake) {
          ctx.strokeStyle = 'rgba(143,180,255,.85)'; ctx.lineWidth = 1
          ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 6, Math.PI * 1.05, Math.PI * 1.95); ctx.stroke()
        }
      }
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2)
      /* 2026-11-09 23:4x：亮度跟重要性走（越重要越醒目），不再一律 b8。 */
      const aa = Math.round((Number.isFinite(n.a) ? n.a : 0.7) * (n.single ? 0.74 : 1) * 255)
        .toString(16).padStart(2, '0')
      ctx.fillStyle = n.color + (n.hasSummary ? 'ee' : aa)
      ctx.fill()
      /* 新 = 琥珀外圈：最最近的几个键不用点开也认得出来。 */
      const fr = Number(n.fresh) || 0
      if (fr >= 0.45) {
        ctx.strokeStyle = `rgba(240,176,96,${(0.26 + 0.66 * fr).toFixed(2)})`
        ctx.lineWidth = 1.1
        ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 2.4, 0, Math.PI * 2); ctx.stroke()
      }
      /* 收过 summary 的键加一圈细白环：不用点开也看得出 Dream 收过哪些。 */
      if (n.hasSummary) {
        ctx.strokeStyle = 'rgba(159,227,216,.55)'; ctx.lineWidth = 1
        ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 2.6, 0, Math.PI * 2); ctx.stroke()
      }
      if (isHit) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke(); ctx.lineWidth = 1 }
      if (n === sel) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke(); ctx.lineWidth = 1 }
      ctx.globalAlpha = 1
    }
    ctx.restore()
    this.drawLabels(sel)
  }

  /* 脑壳：轮廓 + 纵裂 + 脑纹 + 两个会话标记（在岸/出海），以及会话→激活节点的细线。 */
  drawBrainShell(ctx) {
    const A = this.brainA || 200
    const c = this.brain.contour || []
    if (c.length < 8) return
    ctx.beginPath()
    c.forEach(([x, y], i) => { if (i) ctx.lineTo(x * A, y * A); else ctx.moveTo(x * A, y * A) })
    ctx.closePath()
    const g = ctx.createRadialGradient(0, -A * 0.18, A * 0.15, 0, 0, A * 1.08)
    g.addColorStop(0, 'rgba(87,217,208,.060)'); g.addColorStop(0.62, 'rgba(87,217,208,.022)'); g.addColorStop(1, 'rgba(87,217,208,0)')
    ctx.fillStyle = g; ctx.fill()
    ctx.strokeStyle = 'rgba(126,196,214,.30)'; ctx.lineWidth = 1.3; ctx.stroke()
    // 纵裂
    ctx.strokeStyle = 'rgba(126,196,214,.16)'; ctx.lineWidth = 1
    ctx.beginPath(); ctx.moveTo(0, -A * 1.02); ctx.bezierCurveTo(A * 0.035, -A * 0.45, -A * 0.035, A * 0.28, 0, A * 0.70); ctx.stroke()
    // 脑纹
    ctx.strokeStyle = 'rgba(126,196,214,.11)'; ctx.lineWidth = 1
    for (const line of (this.brain.gyri || [])) {
      ctx.beginPath()
      line.forEach(([x, y], i) => { if (i) ctx.lineTo(x * A, y * A); else ctx.moveTo(x * A, y * A) })
      ctx.stroke()
    }
    // 中央沟 + 外侧裂：两条线就够让人认出这是脑子
    ctx.strokeStyle = 'rgba(126,196,214,.10)'
    ctx.beginPath(); ctx.moveTo(0.00 * A, -0.92 * A)
    ctx.bezierCurveTo(0.34 * A, -0.62 * A, 0.16 * A, -0.30 * A, 0.22 * A, -0.02 * A); ctx.stroke()
    for (const sgn of [-1, 1]) {
      ctx.beginPath(); ctx.moveTo(sgn * 0.03 * A, 0.10 * A)
      ctx.bezierCurveTo(sgn * 0.42 * A, 0.16 * A, sgn * 0.62 * A, 0.30 * A, sgn * 0.78 * A, 0.26 * A); ctx.stroke()
    }
    // 小脑横纹
    ctx.strokeStyle = 'rgba(126,196,214,.12)'
    for (const yy of [0.88, 0.94, 1.0, 1.06]) {
      const half = 0.30 * Math.sqrt(Math.max(0.05, 1 - ((yy - 0.94) / 0.21) ** 2))
      ctx.beginPath(); ctx.moveTo(-half * A, yy * A); ctx.lineTo(half * A, yy * A); ctx.stroke()
    }

    // 会话标记：额极两角，在岸左、出海右
    this.sessionAnchors = { door: [-0.44 * A, -0.96 * A], wake: [0.44 * A, -0.96 * A] }
    const doorOn = Boolean(this.sessions?.door?.running)
    const wakeOn = Boolean(this.sessions?.wake?.running)
    const doorNodes = this.nodes.filter((n) => Number(n.act?.door) > 0)
    const wakeNodes = this.nodes.filter((n) => Number(n.act?.wake) > 0)
    const drawLinks = (arr, ax, ay, col) => {
      if (arr.length > 140) return
      ctx.strokeStyle = col
      for (const n of arr) { ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(n.x, n.y); ctx.stroke() }
    }
    if (doorOn) drawLinks(doorNodes, ...this.sessionAnchors.door, 'rgba(87,217,208,.10)')
    if (wakeOn) drawLinks(wakeNodes, ...this.sessionAnchors.wake, 'rgba(143,180,255,.10)')
    const marker = ([x, y], on, rgb) => {
      if (on) {
        const mg = ctx.createRadialGradient(x, y, 2, x, y, A * 0.11)
        mg.addColorStop(0, `rgba(${rgb},.34)`); mg.addColorStop(1, `rgba(${rgb},0)`)
        ctx.fillStyle = mg; ctx.beginPath(); ctx.arc(x, y, A * 0.11, 0, Math.PI * 2); ctx.fill()
        ctx.strokeStyle = `rgba(${rgb},.9)`; ctx.lineWidth = 1.6
        ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.stroke()
        ctx.fillStyle = `rgba(${rgb},.95)`; ctx.beginPath(); ctx.arc(x, y, 2.6, 0, Math.PI * 2); ctx.fill()
      } else {
        ctx.strokeStyle = 'rgba(140,158,178,.35)'; ctx.lineWidth = 1
        ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.stroke()
      }
    }
    marker(this.sessionAnchors.door, doorOn, '87,217,208')
    marker(this.sessionAnchors.wake, wakeOn, '143,180,255')
    this.sessionCounts = { door: doorNodes.length, wake: wakeNodes.length }
  }

  drawLabels(sel) {
    const ctx = this.ctx
    const sx = (x) => this.visW() / 2 + this.panX + x * this.zoom
    const sy = (y) => this.H / 2 + this.panY + y * this.zoom
    const taken = []
    const fits = (r) => !taken.some((q) => r.x < q.x + q.w && r.x + r.w > q.x && r.y < q.y + q.h && r.y + r.h > q.y)
    const put = (text, x, y, align, color, font) => {
      ctx.font = font
      const w = ctx.measureText(text).width, h = 12
      const bx = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x
      const rect = { x: bx - 3, y: y - h - 1, w: w + 6, h: h + 3 }
      if (!fits(rect)) return false
      taken.push(rect)
      /* 组名垫一块半透明底：压在线/点上仍然读得清，也不会像浮字一样散着。 */
      ctx.fillStyle = 'rgba(7,11,16,.78)'
      if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(rect.x, rect.y, rect.w, rect.h, 4); ctx.fill() }
      ctx.fillStyle = color; ctx.textAlign = align; ctx.fillText(text, x, y)
      return true
    }
    /* 组名：上方 → 下方 → 左边 → 右边，找第一个不压别人的位置；
       四个方向都占着就不硬写 —— 叠成一团比少一个名字更难看。 */
    for (const g of this.groups) {
      const gx = sx(g.gx), gy = sy(g.gy), gr = g.r * this.zoom
      const color = sel ? 'rgba(148,164,182,.62)' : 'rgba(155,172,190,.92)'
      const font = '10.5px -apple-system,sans-serif'
      if (put(g.prefix, gx, gy - gr - 6, 'center', color, font)) continue
      if (put(g.prefix, gx, gy + gr + 13, 'center', color, font)) continue
      if (put(g.prefix, gx - gr - 7, gy + 4, 'right', color, font)) continue
      put(g.prefix, gx + gr + 7, gy + 4, 'left', color, font)
    }
    ctx.textAlign = 'start'
    /* 脑区名：单独一轮，撞到组名就让位；垫得比组名淡，不抢节点。 */
    if (this.brain) {
      for (const l of (this.brain.lobes || [])) {
        const text = l.id.replace('·', ' ')
        ctx.font = '10px -apple-system,sans-serif'
        const w = ctx.measureText(text).width
        const dd = Math.hypot(l.x, l.y) || 1
        const ex = l.x + (l.x / dd) * l.r * 0.86
        const ey = l.y + (l.y / dd) * l.r * 0.86
        const x = sx(ex * (this.brainA || 200)), y = sy(ey * (this.brainA || 200)) + 3
        const rect = { x: x - w / 2 - 3, y: y - 11, w: w + 6, h: 14 }
        if (!fits(rect)) continue
        taken.push(rect)
        ctx.fillStyle = 'rgba(7,11,16,.55)'
        if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(rect.x, rect.y, rect.w, rect.h, 4); ctx.fill() }
        ctx.fillStyle = 'rgba(140,190,205,.52)'; ctx.textAlign = 'center'
        ctx.fillText(text, x, y)
      }
      ctx.textAlign = 'start'
    }
    /* 最新的一批自动挂名字（2026-11-09 23:4x 主人「我找不到最新的节点」）：
       最外圈新点的名字直接写出来，不用点、不用搜。 */
    const freshTop = this.nodes.filter((n) => (Number(n.fresh) || 0) >= 0.9)
      .sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0)).slice(0, 12)
    for (const n of freshTop) {
      const label = n.id.length > 22 ? n.id.slice(0, 21) + '…' : n.id
      put(label, sx(n.x) + n.r * this.zoom + 7, sy(n.y) + 4, 'left', 'rgba(255,214,160,.95)', '10.5px -apple-system,sans-serif')
    }
    /* 会话标记的字（在岸/出海 + 运行状态 + 这一班点亮了几个节点）。
       画在脑壳额极外侧，不压节点。 */
    if (this.sessionAnchors) {
      const sc = this.sessionCounts || { door: 0, wake: 0 }
      const ses = this.sessions || {}
      const one = (key, label, rgb) => {
        const [ax, ay] = this.sessionAnchors[key]
        const on = Boolean(ses[key]?.running)
        const x = sx(ax), y = sy(ay) - 12
        ctx.font = on ? '600 11px -apple-system,sans-serif' : '11px -apple-system,sans-serif'
        const text = `${label} · ${on ? '运行中' : '休眠'}${on ? ` · 激活 ${key === 'door' ? sc.door : sc.wake}` : ''}`
        const w = ctx.measureText(text).width
        const bx = Math.max(4, Math.min(this.visW() - w - 10, x - w / 2))
        ctx.fillStyle = on ? 'rgba(7,11,16,.86)' : 'rgba(7,11,16,.6)'
        if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(bx - 4, y - 11, w + 8, 16, 5); ctx.fill() }
        ctx.fillStyle = on ? `rgb(${rgb})` : 'rgba(140,158,178,.7)'
        ctx.textAlign = 'left'
        ctx.fillText(text, bx, y + 1)
        ctx.textAlign = 'start'
      }
      one('door', '在岸', '87,217,208')
      one('wake', '出海', '143,180,255')
      ctx.textAlign = 'start'
    }
    const one = (n) => {
      if (!n) return
      const x = sx(n.x), y = sy(n.y), r = n.r * this.zoom
      const label = n.id.length > 24 ? n.id.slice(0, 23) + '…' : n.id
      ctx.font = '11px -apple-system,sans-serif'
      const w = ctx.measureText(label).width
      let lx = x + r + 8, align = 'left'
      if (lx + w > this.visW() - 8) { lx = x - r - 8; align = 'right' }
      const bx = align === 'left' ? lx : lx - w
      ctx.fillStyle = 'rgba(7,11,16,.9)'
      ctx.fillRect(bx - 5, y - 13, w + 10, 17)
      ctx.fillStyle = '#ebf6ff'; ctx.textAlign = align
      ctx.fillText(label, lx, y + 4)
      ctx.textAlign = 'start'
    }
    if (this.hover && this.hover !== sel) one(this.hover)
    one(sel)
  }

  hit(x, y) {
    const tx = (x - this.visW() / 2 - this.panX) / this.zoom
    const ty = (y - this.H / 2 - this.panY) / this.zoom
    let best = null, bd = 1e9
    for (const n of this.nodes) {
      const d = (n.x - tx) ** 2 + (n.y - ty) ** 2
      if (d < (n.r + 7) ** 2 && d < bd) { bd = d; best = n }
    }
    return best
  }

  bind() {
    let dragging = false, moved = false, lastX = 0, lastY = 0, downX = 0, downY = 0, dragNode = null
    const opt = { signal: this.ac.signal }
    /* 点击容差按「离按下的距离」算，不按每帧位移累加：触控板/鼠标轻微抖动 4–6px
       仍然算点击。旧版累计 >3px 就当拖动，于是「点了没反应」= 切不过去。 */
    this.cv.addEventListener('mousedown', (e) => {
      dragging = true; moved = false
      // 2026-11-03 22:5x 主人：「事实链容易卡住在一个点，然后鼠标移动整个图移动」。
      // 按在点上 = 拖这个点（pin 住），按空白 = 拖画布。
      dragNode = this.hit(e.offsetX, e.offsetY)
      downX = lastX = e.offsetX; downY = lastY = e.offsetY
    }, opt)
    this.cv.addEventListener('mousemove', (e) => {
      if (dragging) {
        if (!moved) {
          if (Math.hypot(e.offsetX - downX, e.offsetY - downY) <= 6) return
          moved = true
          lastX = e.offsetX; lastY = e.offsetY   // 越过阈值的第一帧不跳
          return
        }
        if (dragNode) {
          dragNode.x = (e.offsetX - this.visW() / 2 - this.panX) / this.zoom
          dragNode.y = (e.offsetY - this.H / 2 - this.panY) / this.zoom
          dragNode.fixed = true
        } else {
          this.panX += e.offsetX - lastX; this.panY += e.offsetY - lastY
        }
        lastX = e.offsetX; lastY = e.offsetY
        this.draw()
        return
      }
      const n = this.hit(e.offsetX, e.offsetY)
      this.cv.style.cursor = n ? 'pointer' : 'grab'
      if (n !== this.hover) { this.hover = n; this.showTip(n, e.offsetX, e.offsetY); this.draw() }
      else if (n) this.showTip(n, e.offsetX, e.offsetY)
    }, opt)
    this.cv.addEventListener('mouseup', (e) => {
      if (!moved) {
        const n = this.hit(e.offsetX, e.offsetY)
        this.tip.hidden = true
        if (n) this.showFact(n)
        else { this.sel = null; this.selNode = null; this.clearDetail?.(); this.draw() }
      }
      dragging = false; dragNode = null
    }, opt)
    this.cv.addEventListener('mouseleave', () => { this.tip.hidden = true; this.hover = null; this.draw() }, opt)
    this.cv.addEventListener('wheel', (e) => { e.preventDefault(); this.zoom = Math.max(0.45, Math.min(3, this.zoom * (e.deltaY > 0 ? 0.92 : 1.08))); this.draw() }, { passive: false, signal: this.ac.signal })
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape') { this.sel = null; this.detail.classList.remove('on'); this.detail.innerHTML = '<span class="muted">点一个事实键，看它改过几次。</span>'; this.draw() } }, opt)
  }

  showTip(n, x, y) {
    if (!n) { this.tip.hidden = true; return }
    this.tip.hidden = false
    this.tip.style.left = `${x + 14}px`; this.tip.style.top = `${y + 12}px`
    this.tip.innerHTML = `<b>${esc(n.id)}</b><br><span class="muted">${n.count} 条${n.single ? ' · 只记过一次' : ` · 活 ${n.live}`}${n.hasSummary ? ' · 已收 summary' : ''}</span>`
      + `${(Number(n.act?.door) || Number(n.act?.wake)) ? `<br><span class="muted">当下激活：${Number(n.act?.door) ? `在岸 ${n.act.door} 次` : ''}${Number(n.act?.door) && Number(n.act?.wake) ? ' · ' : ''}${Number(n.act?.wake) ? `出海 ${n.act.wake} 次` : ''}</span>` : ''}`
      + `<br>${esc(String(n.gist || '').slice(0, 90))}`
  }

  /** 详情栏回到空态。以前这里调的是 renderMemory 里的局部 emptyDetail 函数 ——
   *  类方法里根本看不到那个作用域，于是每次点空白都抛 ReferenceError（2026-11-03 22:30 主人截图）。 */
  clearDetail() {
    this.detail.classList.remove('on')
    this.detail.innerHTML = '<div class="d-empty"><b>版本链</b><span>点左边一个事实键，这里列出它改过几次、哪些说法被取代、现在是什么；也能就地收成一句 summary。</span></div>'
  }

  selectKey(key) {
    const n = this.byId.get(String(key).replace(/^chain:/, ''))
    if (n) this.showFact(n)
  }

  async showFact(n) {
    this.sel = n.id
    this.selNode = n
    this.tip.hidden = true
    this.hover = null
    const el = this.detail
    el.classList.add('on')      // 先开面板再画：图会跟着让出右边那块
    this.draw()
    el.innerHTML = '<span class="muted">读版本链…</span>'
    const token = ++this.req
    let r
    try { r = await API(`/api/fact?key=${encodeURIComponent(n.id)}`) }
    catch (e) { if (token === this.req) el.innerHTML = `<div class="empty">${esc(memoryError(e))}</div>`; return }
    if (token !== this.req) return   // 已经点了别的键，这条晚到的响应丢掉
    if (!r.ok) { el.innerHTML = `<div class="empty">${esc(r.error || '读不到这个键')}</div>`; return }
    const vs = r.versions || []
    const shared = r.memorySource === 'shared'
    const live = vs.filter(v => !v.superseded)
    const rows = vs.map((v) => `<div class="fv${v.superseded ? ' dead' : ''}${v.consolidation ? ' sum' : ''}">`
      + `<i style="background:${KIND_COLOR[v.kind] || '#5b8def'}"></i>`
      + `<span class="t">${esc(String(v.ts || '').slice(5, 16).replace('T', ' '))}</span>`
      + `<span class="g">${esc(v.gist)}</span>` + (v.consolidation ? ' <span class="muted">[Dream 收链]</span>' : '') + '</div>').join('')
    el.innerHTML = `<div class="wbd-head"><b>${esc(n.id)}</b><span class="pill">${vs.length} 条 / 活 ${live.length}</span></div>`
      + `<div class="wbd-row"><b>${shared ? '当前可见摘要' : '现在是什么'}</b><span>${esc(live.at(-1)?.gist || '没有可显示的当前版本')}</span></div>`
      + `<div class="wbd-row"><b>版本链</b><span class="muted">${live.length} 活 / ${vs.length - live.length} 被取代（划掉）</span></div>`
      + `<div class="fact-vers">${rows || '<span class="muted">没有版本</span>'}</div>`
      + (r.draft
        ? `<div class="wbd-row"><b>收链稿</b><span class="muted">本地模板 · 0 token · 只追加</span></div>
           <div class="draft-box">${esc(r.draft.gist)}</div>
           <button class="mini-btn" id="fsum" ${r.already ? 'disabled' : ''}>${r.already ? '已经收过这一批' : '收成 summary（先看稿，再确认）'}</button>
           <div class="wb-hint" id="fsum-note"></div>`
        : `<div class="wb-hint">${shared ? '共享摘要为只读；在这里不会写入旧记忆。' : '这个键没有可收的版本。'}</div>`)
    const btn = $('#fsum', el)
    if (btn) {
      let armed = false
      btn.onclick = async () => {
        if (!armed) {
          armed = true
          btn.textContent = '确认写入（只追加，不删旧）'
          $('#fsum-note', el).textContent = '写进去会取代旧版本，最新那条保留。再点一次才写。'
          return
        }
        btn.disabled = true
        $('#fsum-note', el).textContent = '写入中…'
        try {
          const w = await API('/api/dream/summary', { method: 'POST', body: JSON.stringify({ key: n.id }) })
          if (w.ok) {
            $('#fsum-note', el).textContent = `已写入 ${w.already ? '（原来就有）' : ''}${w.id}`
            btn.textContent = '已收'
            this.onChanged?.(n.id)
          } else {
            $('#fsum-note', el).textContent = `没写成：${w.error || '未知原因'}`
            btn.disabled = false; armed = false; btn.textContent = '收成 summary（先看稿，再确认）'
          }
        } catch (e) { $('#fsum-note', el).textContent = `没写成：${e.message}`; btn.disabled = false }
      }
    }
  }

  destroy() {
    this.alive = false
    this.ro?.disconnect()
    this.ac?.abort()
    if (this.tip) this.tip.hidden = true
  }
}

class Brain {
  constructor(cv, wrap, data, tip, detail, onStat, groupMode = 'topic') {
    this.cv = cv; this.wrap = wrap; this.tip = tip; this.detail = detail; this.onStat = onStat
    this.memorySource = data.memorySource
    this.groupMode = groupMode === 'tag' ? 'tag' : 'topic'
    /* 2026-11-02 01:2x 主人：「切换事实链，鼠标移动到图，又变记忆了。」
       根因：Brain 的 6 个监听器没挂 AbortController，destroy() 只断了 ResizeObserver。
       切到事实链后旧 Brain 还挂在同一个 #cv 上，鼠标一移 pointermove → this.draw()，
       就把记忆团盖在事实链上（点击也被旧 pointerup 抢走）。和 FactBrain 一样用 ac 统一拆。 */
    this.alive = true
    this.ac = new AbortController()
    this.ctx = cv.getContext('2d')
    this.nodes = data.nodes.filter((n) => n.type === 'memory').map((n) => ({ ...n, tags: n.tags || [] }))
    this.byId = new Map(this.nodes.map((n) => [n.id, n]))
    this.hits = new Set()
    this.focus = ''
    this.sel = null
    this.hover = null
    this.layout(data)
    this.resize()
    this.bind()
    this.draw()

    this.ro = new ResizeObserver(() => { this.resize(); this.draw() })
    this.ro.observe(wrap)
  }

  /* 布局：主题聚簇 + 团内放射。不用力导向 —— 力导向在小屏上永远是一团毛线。 */
  layout(data) {
    const nodes = this.nodes
    const tf = new Map()
    for (const n of nodes) for (const t of n.tags.slice(0, 8)) tf.set(t, (tf.get(t) || 0) + 1)

    // 标签反查表：点开一条时用它算「和谁连着」
    this.tagIndex = new Map()
    for (const n of nodes) for (const t of new Set(n.tags.slice(0, 8))) {
      if (!this.tagIndex.has(t)) this.tagIndex.set(t, [])
      this.tagIndex.get(t).push(n)
    }

    const primary = (n) => {
      let best = '', score = 0
      for (const t of n.tags.slice(0, 8)) {
        const c = tf.get(t) || 0
        if (c > score) { score = c; best = t }
      }
      return score >= 2 ? best : '其它'
    }
    const groupOf = this.groupMode === 'tag' ? primary : topicOf
    const groups = new Map()
    for (const n of nodes) {
      const k = groupOf(n)
      n.topic = k
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(n)
    }
    let list = [...groups.entries()].filter(([k]) => k !== '其它').sort((a, b) => b[1].length - a[1].length)
    const rest = (groups.get('其它') || []).slice()
    /* 团数上限：主题模式 16（主题一共 15 个，基本不会溢出）；标签模式 12。
       原来固定 10 团，是「其它」肥到 27.5% 的直接原因。 */
    const cap = this.groupMode === 'tag' ? 12 : 16
    const tiny = this.groupMode === 'tag' ? 4 : 2   // 小团并进「其它」的门槛
    const keep = []
    for (const g of list) {
      if (g[1].length >= tiny) keep.push(g)
      else rest.push(...g[1])
    }
    list = keep
    if (list.length > cap) { for (const [, g] of list.slice(cap)) rest.push(...g); list = list.slice(0, cap) }
    if (rest.length) list.push(['其它', rest])

    this.clusters = list.map(([tag, g]) => ({
      tag, nodes: g, r: 24 + Math.sqrt(g.length) * 13,
      x: 0, y: 0,
      isTopic: this.groupMode === 'topic' && (TOPIC_NAMES.has(tag) || tag === '其它'),
    }))
    this.groupOf = groupOf
    /* 团心：按从大到小做「圆盘装箱」——每团沿黄金角向外找第一个放得下的位置。
       旧版是螺旋 + 60 轮推挤，推不开就互相压着，画出来是一片糊；装箱是构造性不重叠。 */
    const placed = []
    for (const c of this.clusters.slice().sort((a, b) => b.r - a.r)) {
      let r = 0
      let x = 0, y = 0
      for (let step = 0; step < 20000; step++) {
        const a = step * 2.399963
        r = step === 0 ? 0 : 4.5 * Math.sqrt(step)
        x = Math.cos(a) * r; y = Math.sin(a) * r
        if (placed.every((p) => Math.hypot(p.x - x, p.y - y) >= p.r + c.r + 34)) break
      }
      c.x = x; c.y = y
      placed.push(c)
    }
    // 团内：黄金角放射，重要的靠里
    for (const c of this.clusters) {
      const g = c.nodes.slice().sort((a, b) => (b.importance || 0) - (a.importance || 0))
      c.nodes = g
      g.forEach((nd, k) => {
        const a = k * 2.399963
        const inner = c.r * 0.03
        const rr = inner + (c.r * 0.92) * Math.sqrt((k + 0.35) / Math.max(1, g.length))
        nd.cx = c.x + Math.cos(a) * rr
        nd.cy = c.y + Math.sin(a) * rr
        nd.cr = 1.8 + (Number(nd.importance) || 0.4) * 2.8 + Math.min(1.6, (nd.tags || []).length * 0.2)
      })
    }
    const clusterOf = new Map()
    for (const c of this.clusters) for (const nd of c.nodes) clusterOf.set(nd.id, c.tag)
    // 只连强关系：每个标签下，最重要的那条当树突主干，其余挂在它上面。
    // 跨团的边一律不画 —— 那些线正是把整张图糊成毛线的元凶。
    const deg = new Map()
    const edges = []
    const byTag = new Map()
    for (const nd of nodes) for (const t of nd.tags.slice(0, 8)) {
      if (!byTag.has(t)) byTag.set(t, [])
      byTag.get(t).push(nd)
    }
    for (const [t, g] of byTag) {
      if (g.length < 2 || g.length > 40) continue
      g.sort((a, b) => (b.importance || 0) - (a.importance || 0))
      const hub = g[0]
      if (!clusterOf.has(hub.id)) continue
      for (const nd of g.slice(1)) {
        if (clusterOf.get(nd.id) !== clusterOf.get(hub.id)) continue
        edges.push({ a: hub, b: nd, w: 0.3 })
        deg.set(nd.id, (deg.get(nd.id) || 0) + 1)
        deg.set(hub.id, (deg.get(hub.id) || 0) + 1)
      }
    }
    const fact = new Map()
    for (const nd of nodes) if (nd.factKey) { if (!fact.has(nd.factKey)) fact.set(nd.factKey, []); fact.get(nd.factKey).push(nd) }
    for (const g of fact.values()) for (let i = 1; i < g.length; i++) {
      if (clusterOf.get(g[i - 1].id) !== clusterOf.get(g[i].id)) continue
      edges.push({ a: g[i - 1], b: g[i], w: 0.9 })
    }
    /* 主题模式下，团里可能有人一个 tag 都不跟同团的人重合 —— 那时候他是一颗孤点，
       点开也看不出「他属于这一团」。给他连到团里最重要那条，图上至少接得住。 */
    if (this.groupMode === 'topic') {
      for (const c of this.clusters) {
        const hub = c.nodes[0]
        if (!hub) continue
        for (const nd of c.nodes) {
          if (nd.id === hub.id || deg.get(nd.id)) continue
          edges.push({ a: hub, b: nd, w: 0.25 })
          deg.set(nd.id, 1); deg.set(hub.id, (deg.get(hub.id) || 0) + 1)
        }
      }
    }
    this.edges = edges.slice(0, nodes.length * 2)
    this.deg = deg
    this.bounds = this.computeBounds()
  }

  computeBounds() {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9
    for (const n of this.nodes) {
      x0 = Math.min(x0, n.cx - n.cr - 6); y0 = Math.min(y0, n.cy - n.cr - 6)
      x1 = Math.max(x1, n.cx + n.cr + 6); y1 = Math.max(y1, n.cy + n.cr + 6)
    }
    for (const c of this.clusters) {
      x0 = Math.min(x0, c.x - c.r); y0 = Math.min(y0, c.y - c.r)
      x1 = Math.max(x1, c.x + c.r); y1 = Math.max(y1, c.y + c.r)
    }
    // 团名画在团心上方，给文字留出空间，不然最上面的标签会被画布切掉
    y0 -= 26; y1 += 8; x0 -= 10; x1 += 10
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 }
  }

  resize() {
    const r = this.wrap.getBoundingClientRect()
    const dpr = window.devicePixelRatio || 1
    this.cv.width = Math.max(10, Math.floor(r.width * dpr))
    this.cv.height = Math.max(10, Math.floor(r.height * dpr))
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    this.w = r.width; this.h = r.height
    this.fit()
  }

  fit() {
    const b = this.bounds
    const pad = 46
    const k = Math.min((this.w - pad * 2) / b.w, (this.h - pad * 2) / b.h)
    this.k = Math.max(0.25, Math.min(2.2, k))
    this.tx = this.w / 2 - (b.x0 + b.w / 2) * this.k
    this.ty = this.h / 2 - (b.y0 + b.h / 2) * this.k
  }

  toScreen(x, y) { return [x * this.k + this.tx, y * this.k + this.ty] }
  toWorld(sx, sy) { return [(sx - this.tx) / this.k, (sy - this.ty) / this.k] }

  pick(ev) {
    const r = this.cv.getBoundingClientRect()
    const [wx, wy] = this.toWorld(ev.clientX - r.left, ev.clientY - r.top)
    let best = null, bd = 18 / this.k
    for (const n of this.nodes) {
      if (this.focus && this.clusterOf(n) !== this.focus) continue
      const d = Math.hypot(n.cx - wx, n.cy - wy)
      if (d < Math.max(bd, n.cr + 4)) { bd = d; best = n }
    }
    return best
  }

  clusterOf(n) {
    for (const c of this.clusters) if (c.nodes.includes(n)) return c.tag
    return ''
  }

  bind() {
    let drag = null
    this.cv.addEventListener('pointerdown', (e) => {
      drag = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty, moved: false }
      this.cv.setPointerCapture(e.pointerId)
      this.cv.style.cursor = 'grabbing'
    }, { signal: this.ac.signal })
    this.cv.addEventListener('pointermove', (e) => {
      if (drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true
        this.tx = drag.tx + dx; this.ty = drag.ty + dy
        this.draw(); return
      }
      const n = this.pick(e)
      this.hover = n
      this.cv.style.cursor = n ? 'pointer' : 'grab'
      if (n) this.showTip(e, n); else this.tip.hidden = true
      this.draw()
    }, { signal: this.ac.signal })
    this.cv.addEventListener('pointerup', async (e) => {
      const wasDrag = drag?.moved
      drag = null
      this.cv.style.cursor = 'grab'
      if (wasDrag) return
      const cl = this.pickLabel(e)
      if (cl) {
        this.focus = this.focus === cl.tag ? '' : cl.tag
        this.sel = null; this.detail.classList.remove('on')
        this.onStat?.(this.focus ? `聚焦 ${cl.tag} · ${cl.nodes.length} 条` : `${this.nodes.length} 条`)
        this.draw(); return
      }
      const n = this.pick(e)
      if (!n) { this.detail.classList.remove('on'); this.sel = null; this.draw(); return }
      this.sel = n.id
      this.tip.hidden = true
      await this.showDetail(n)
      this.draw()
    }, { signal: this.ac.signal })
    this.cv.addEventListener('pointerleave', () => { this.hover = null; this.tip.hidden = true; this.draw() }, { signal: this.ac.signal })
    this.cv.addEventListener('wheel', (e) => {
      e.preventDefault()
      const r = this.cv.getBoundingClientRect()
      const mx = e.clientX - r.left, my = e.clientY - r.top
      const k2 = Math.max(0.2, Math.min(5, this.k * (e.deltaY < 0 ? 1.14 : 0.88)))
      this.tx = mx - (mx - this.tx) * (k2 / this.k)
      this.ty = my - (my - this.ty) * (k2 / this.k)
      this.k = k2
      this.draw()
    }, { passive: false, signal: this.ac.signal })
    // 点团名
    this.cv.addEventListener('dblclick', (e) => {
      const c = this.pickCluster(e)
      if (c) { this.focus = this.focus === c.tag ? '' : c.tag; this.sel = null; this.detail.classList.remove('on'); this.onStat?.(this.focus ? `聚焦：${c.tag}（${c.nodes.length} 条）` : '全部'); this.draw() }
    }, { signal: this.ac.signal })
  }

  pickLabel(ev) {
    const r = this.cv.getBoundingClientRect()
    const mx = ev.clientX - r.left, my = ev.clientY - r.top
    for (const c of this.clusters) {
      const [x, y] = this.toScreen(c.x, c.y)
      const ly = y - c.r * this.k * 0.58
      const halfW = Math.max(26, c.tag.length * 7 * this.k)
      if (Math.abs(mx - x) < halfW && Math.abs(my - ly) < 11 * this.k + 4) return c
    }
    return null
  }

  pickCluster(ev) {
    const r = this.cv.getBoundingClientRect()
    const [wx, wy] = this.toWorld(ev.clientX - r.left, ev.clientY - r.top)
    for (const c of this.clusters) {
      if (Math.hypot(c.x - wx, c.y - wy) < c.r * 0.9) return c
    }
    return null
  }

  showTip(ev, n) {
    const r = this.wrap.getBoundingClientRect()
    this.tip.hidden = false
    const left = Math.min(ev.clientX - r.left + 16, r.width - 280)
    const top = Math.min(ev.clientY - r.top + 14, r.height - 120)
    this.tip.style.left = `${Math.max(8, left)}px`
    this.tip.style.top = `${Math.max(8, top)}px`
    this.tip.innerHTML = `<b style="color:${KIND_COLOR[n.kind] || '#9ab'}">${esc(KIND[n.kind] || n.kind)}</b>
      <p>${esc(n.gist.slice(0, 100))}</p><small>${esc(fmtDay(n.day))}${n.longTerm ? ' · 长期' : ''}</small>`
  }

  async showDetail(n) {
    this.detail.classList.add('on')
    this.detail.innerHTML = '<div class="d-load">读那条记忆…</div>'
    try {
      const r = await API(`/api/memory/${encodeURIComponent(n.id)}`)
      /* 「它和谁连着」：共 tag 越多的排越前，事实线/取代链加权。 */
      const nb = this.neighbors(n.id)
      const tagCount = new Map()
      for (const t of new Set((n.tags || []).slice(0, 8))) tagCount.set(t, Math.max(0, (this.tagIndex?.get(t) || []).length - 1))
      const leadTags = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
      this.detail.innerHTML = `
        <button class="x" id="dx">×</button>
        <div class="d-kind" style="color:${KIND_COLOR[r.kind] || '#aaa'}">${esc(KIND[r.kind] || r.kind)} · ${esc(fmtDay(r.day))}${r.longTerm ? ' · 长期' : ''}${r.memorySource === 'shared' ? ' · 共享摘要' : ''}${r.replaced ? ' · 已被取代' : ''}${n.topic ? ` · 主题「${esc(n.topic)}」` : ''}</div>
        <h3>${esc(r.gist)}</h3>
        <p class="d-detail">${esc(r.detail || '')}</p>
        ${r.why ? `<p class="d-why">为什么记住：${esc(r.why)}</p>` : ''}
        <div class="d-tags">${leadTags.map(([t, c]) => `<span>#${esc(t)}${c ? ` <b>${c}</b>` : ''}</span>`).join('')}</div>
        ${nb.length ? `<div class="d-links">
          <div class="d-ltitle">连着 ${nb.length} 条<span>点一条就跳过去</span></div>
          ${nb.slice(0, 10).map(({ node: m, shared }) => `<div class="d-link" data-id="${esc(m.id)}"><b>×${shared}</b><i style="background:${KIND_COLOR[m.kind] || '#9aa4b2'}"></i>${esc(String(m.gist || '').slice(0, 46))}</div>`).join('')}
        </div>` : ''}
        <div class="d-meta">${esc(r.id)}${r.supersedes ? ` · 取代了 ${esc(r.supersedes)}` : ''}</div>`
      $('#dx', this.detail).onclick = () => { this.detail.classList.remove('on'); this.sel = null; this.draw() }
      for (const el of $$('.d-link', this.detail)) {
        el.onclick = async () => {
          const t = this.byId.get(el.getAttribute('data-id'))
          if (!t) return
          this.sel = t.id; this.tip.hidden = true
          this.focusOn(t)
          await this.showDetail(t); this.draw()
        }
      }
    } catch (e) {
      this.detail.innerHTML = `<div class="d-load">${esc(memoryError(e, '这条记忆已不可见或暂时读不到。'))}</div>`
    }
  }

  setHits(ids) { this.hits = new Set(ids); this.draw(); if (!ids.length) this.onStat?.('全部') }

  /* 把某个节点挪到画布中间（右边留给详情面板），不然点面板里的邻居会「看不见跳过去」 */
  focusOn(n) {
    const [x, y] = this.toScreen(n.cx, n.cy)
    const right = this.detail.classList.contains('on') ? Math.min(360, this.w * 0.44) : 0
    const cx = (this.w - right) / 2, cy = this.h / 2
    if (x < 60 || y < 60 || x > this.w - right - 60 || y > this.h - 60 || Math.hypot(x - cx, y - cy) > Math.min(cx, cy) * 1.2) {
      this.tx += cx - x; this.ty += cy - y
    }
  }

  /* 和这条记忆「真的有关」的是哪些：共用 tag 越多越近；同一条事实线/取代关系再加码。
     2026-11-01 23:4x 主人：「点击一个节点，看不到这个节点和其他节点的联系」。 */
  neighbors(id) {
    const n = this.byId.get(id)
    if (!n) return []
    const shared = new Map()
    for (const t of new Set(n.tags.slice(0, 8))) {
      for (const m of (this.tagIndex?.get(t) || [])) {
        if (m.id === id) continue
        const cur = shared.get(m.id) || { node: m, shared: 0, tags: [] }
        cur.shared += 1; cur.tags.push(t)
        shared.set(m.id, cur)
      }
    }
    for (const e of this.edges) {
      const other = e.a.id === id ? e.b : e.b.id === id ? e.a : null
      if (!other) continue
      const cur = shared.get(other.id) || { node: other, shared: 0, tags: [] }
      cur.shared += e.w > 0.6 ? 2 : 1        // 事实线/取代链比普通共 tag 更实
      shared.set(other.id, cur)
    }
    return [...shared.values()].sort((a, b) => b.shared - a.shared || (Number(b.node.importance) || 0) - (Number(a.node.importance) || 0))
  }

  draw() {
    if (!this.alive) return   // 旧实例已经换掉：哪怕漏了一个监听器，也不许再往同一张画布上画
    const c = this.ctx
    c.clearRect(0, 0, this.w, this.h)
    const nbList = this.sel ? this.neighbors(this.sel) : []
    const nbMap = new Map(nbList.slice(0, 40).map((x) => [x.node.id, x.shared]))
    const selNode = this.sel ? this.byId.get(this.sel) : null
    // 团与团之间的柔光：做出「脑区」的感觉
    for (const cl of this.clusters) {
      const [x, y] = this.toScreen(cl.x, cl.y)
      const R = cl.r * this.k * 1.35
      const g = c.createRadialGradient(x, y, 0, x, y, Math.max(10, R))
      const dim = (this.focus && this.focus !== cl.tag) || (this.hits.size && !cl.nodes.some((n) => this.hits.has(n.id)))
        || (selNode ? !cl.nodes.some((n) => n.id === selNode.id || nbMap.has(n.id)) : false)
      g.addColorStop(0, dim ? 'rgba(90,120,150,.05)' : 'rgba(80,150,170,.12)')
      g.addColorStop(1, 'rgba(0,0,0,0)')
      c.fillStyle = g
      c.beginPath(); c.arc(x, y, Math.max(10, R), 0, Math.PI * 2); c.fill()
    }
    /* 选中一条时，先把它和别人的关系画出来（跨团也画 —— 这正是「看不见联系」的地方） */
    if (selNode) {
      const [sx, sy] = this.toScreen(selNode.cx, selNode.cy)
      const max = Math.max(1, ...nbList.slice(0, 40).map((x) => x.shared))
      for (const { node: m, shared } of nbList.slice(0, 40)) {
        if (!m) continue
        const [x2, y2] = this.toScreen(m.cx, m.cy)
        c.strokeStyle = `rgba(120,240,230,${0.16 + 0.55 * (shared / max)})`
        c.lineWidth = shared > 2 ? 1.8 : shared > 1 ? 1.3 : 0.9
        c.setLineDash(shared > 1 ? [] : [3, 4])
        c.beginPath(); c.moveTo(sx, sy); c.lineTo(x2, y2); c.stroke()
      }
      c.setLineDash([])
    }
    // 连线
    for (const e of this.edges) {
      const a = e.a, b = e.b
      if (this.focus && this.clusterOf(a) !== this.focus) continue
      const dim = this.hits.size && !(this.hits.has(a.id) || this.hits.has(b.id))
      const hot = selNode && (a.id === selNode.id || b.id === selNode.id)
      const [x1, y1] = this.toScreen(a.cx, a.cy)
      const [x2, y2] = this.toScreen(b.cx, b.cy)
      c.strokeStyle = hot ? 'rgba(120,240,230,.85)' : dim ? 'rgba(110,140,170,.03)' : `rgba(115,175,195,${0.05 + e.w * 0.12})`
      c.lineWidth = hot ? 1.8 : e.w > 0.6 ? 1.1 : 0.6
      c.beginPath()
      const mx = (x1 + x2) / 2 + (y2 - y1) * 0.06
      const my = (y1 + y2) / 2 - (x2 - x1) * 0.06
      c.moveTo(x1, y1); c.quadraticCurveTo(mx, my, x2, y2); c.stroke()
    }
    // 节点
    for (const n of this.nodes) {
      if (this.focus && this.clusterOf(n) !== this.focus) continue
      const [x, y] = this.toScreen(n.cx, n.cy)
      if (x < -40 || y < -40 || x > this.w + 40 || y > this.h + 40) continue
      const r = Math.max(1.4, n.cr * this.k)
      const hit = this.hits.has(n.id)
      const isSel = this.sel === n.id
      const isNb = nbMap.has(n.id)
      const dim = selNode ? !(isSel || isNb)
        : (this.hits.size && !hit) || (this.focus && this.clusterOf(n) !== this.focus)
      const col = KIND_COLOR[n.kind] || '#9aa4b2'
      if (isNb && !isSel) {
        c.beginPath(); c.arc(x, y, r + 2.5, 0, Math.PI * 2)
        c.fillStyle = 'rgba(120,240,230,.16)'; c.fill()
      }
      if (isSel) {
        c.beginPath(); c.arc(x, y, r + 6, 0, Math.PI * 2)
        c.fillStyle = 'rgba(120,240,230,.18)'; c.fill()
      }
      if (this.sel === n.id) {
        c.beginPath(); c.arc(x, y, r + 5, 0, Math.PI * 2)
        c.strokeStyle = 'rgba(255,255,255,.9)'; c.lineWidth = 1.4; c.stroke()
      }
      if (hit || this.hover === n) {
        c.beginPath(); c.arc(x, y, r + 4, 0, Math.PI * 2)
        c.fillStyle = 'rgba(255,255,255,.10)'; c.fill()
      }
      c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2)
      c.fillStyle = dim ? hexA(col, 0.18) : col
      c.fill()
      if (n.born && Date.now() - n.born < 5000) {
        const t = (Date.now() - n.born) / 5000
        c.beginPath(); c.arc(x, y, r + 6 + t * 14, 0, Math.PI * 2)
        c.strokeStyle = hexA(col, 0.55 * (1 - t)); c.lineWidth = 1.4; c.stroke()
      }
      if (n.longTerm && !dim) {
        c.beginPath(); c.arc(x, y, r + 2, 0, Math.PI * 2)
        c.strokeStyle = hexA(col, 0.5); c.lineWidth = 0.8; c.stroke()
      }
    }
    // 团名（只画够大的团；聚焦时都画）
    c.textAlign = 'center'; c.textBaseline = 'middle'
    for (const cl of this.clusters) {
      const [x, y] = this.toScreen(cl.x, cl.y)
      if (cl.nodes.length < 3 && this.focus !== cl.tag) continue
      const dim = this.focus && this.focus !== cl.tag
      c.font = `500 ${Math.max(10, Math.min(16, 12 * this.k))}px -apple-system,"PingFang SC",sans-serif`
      const ly = y - cl.r * this.k * 0.58
      c.lineWidth = 3
      c.strokeStyle = 'rgba(7,11,16,.88)'
      const label = cl.isTopic ? cl.tag : `#${cl.tag}`
      c.strokeText(label, x, ly)
      c.fillStyle = dim ? 'rgba(150,170,190,.22)' : this.focus === cl.tag ? 'rgba(120,240,230,.98)' : 'rgba(196,216,236,.78)'
      c.fillText(label, x, ly)
    }
  }

  /* 自动进化：新记忆长了就贴到对应主题的边缘，并脉冲一下 —— 不重排、不打断看的人 */
  update(data) {
    const fresh = (data.nodes || []).filter((n) => n.type === 'memory' && !this.byId.has(n.id))
    if (!fresh.length) return
    for (const n of fresh) {
      n.tags = n.tags || []
      const tag = this.groupOf ? this.groupOf(n) : (n.tags[0] || '其它')
      let cl = this.clusters.find((c) => c.tag === tag)
      if (!cl) cl = this.clusters[0]
      if (!cl) continue
      const a = Math.random() * 6.283
      const rr = cl.r * (0.72 + Math.random() * 0.26)
      n.cx = cl.x + Math.cos(a) * rr
      n.cy = cl.y + Math.sin(a) * rr
      n.cr = 2.2 + (Number(n.importance) || 0.4) * 2.4
      n.born = Date.now()
      this.nodes.push(n)
      this.byId.set(n.id, n)
      cl.nodes.push(n)
      const hub = this.nodes.find((m) => m.id !== n.id && (m.tags || []).includes(tag) && (Number(m.importance) || 0) > 0.6)
      if (hub) this.edges.push({ a: hub, b: n, w: 0.4 })
    }
    this.onStat?.(`${this.nodes.length} 条 · 刚长出来 ${fresh.length}`)
    const until = Date.now() + 2600
    const tick = () => { this.draw(); if (Date.now() < until) requestAnimationFrame(tick) }
    tick()
  }

  destroy() {
    this.alive = false
    this.ro?.disconnect()
    this.ac?.abort()          // 关键：不 abort 的话旧监听器会在新视图上继续拖/缩/点
    if (this.tip) this.tip.hidden = true
    if (this.cv) this.cv.style.cursor = 'grab'
  }
}
const hexA = (hex, a) => {
  const h = String(hex).replace('#', '')
  const n = parseInt(h.length === 3 ? h.split('').map((x) => x + x).join('') : h, 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
}

/* ── 检索 ─────────────────────────────────────────────────────────────── */
/* 🧩 能力舱页（2026-11-17）：一眼看出「现在开着哪几个」，勾一下就开/关，下一班生效。
 * 为什么要这页：主人说「我想让我们的插件包罗万象」「但是这些都是可选项」——
 * 包罗万象不能靠把所有工具塞进我的视野，要靠「关着的不注册」。 */
async function viewCaps(main) {
  const render = async (msg = '') => {
    const r = await API('/api/caps')
    const rows = (r.caps || []).map((c) => {
      const statusPill = c.status === 'rejected'
        ? '<span class="pill bad">判死</span>'
        : c.status === 'planned'
          ? '<span class="pill warn">未接线</span>'
          : c.enabled ? '<span class="pill ok">开</span>' : '<span class="pill">关</span>'
      const sw = c.status === 'rejected'
        ? '<span class="mini" style="color:#556a80">不提供开关</span>'
        : `<button class="mini-btn cap-sw" data-id="${esc(c.id)}" data-on="${c.enabled ? '1' : '0'}">${c.enabled ? '关掉' : '打开'}</button>`
      return `<tr>
        <td>${statusPill}</td>
        <td><b>${esc(c.name)}</b><div class="mini" style="color:#556a80;font-family:ui-monospace,monospace;font-size:10.5px">${esc(c.id)}</div></td>
        <td>${esc(c.desc)}</td>
        <td style="white-space:nowrap">${c.cost?.model ? '调模型' : '不调模型'}<div class="mini" style="color:#556a80">${esc(c.cost?.ms || '')}</div></td>
        <td style="white-space:nowrap">${c.lastUsed ? esc(rel(c.lastUsed)) : '<span style="color:#556a80">—</span>'}</td>
        <td style="white-space:nowrap">${sw}</td>
      </tr>`
    }).join('')
    main.innerHTML = `<div class="page-head"><h1>能力舱</h1>
      <p class="lead">插件能力的开关。关着的不注册成工具、不占上下文；开的才给完整说明。</p></div>
      <div class="card" style="margin-bottom:12px">
        <div class="row" style="display:flex;align-items:baseline;gap:10px;flex-wrap:wrap">
          <span class="big" style="font-size:22px">开 ${r.on} / 共 ${r.total}</span>
          <span class="mini" style="color:var(--dim)">${esc(r.note || '')}</span>
          <span style="margin-left:auto" class="mini" style="color:#556a80">索引：<code>${esc(r.indexFile || '')}</code></span>
        </div>
        ${msg ? `<div class="mini" style="margin-top:8px;color:var(--cyan)">${esc(msg)}</div>` : ''}
      </div>
      <table class="tbl"><thead><tr><th>状态</th><th>能力</th><th>一句话</th><th>成本</th><th>最近使用</th><th>开关</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="mini" style="color:#556a80;margin-top:10px">默认关的一律先别开：开得越多，我每轮要多答一道「该用哪个」。常驻核心控制在 12 个以内。</p>`
    for (const b of $$('.cap-sw', main)) {
      b.onclick = async () => {
        const id = b.dataset.id
        const want = b.dataset.on !== '1'
        b.disabled = true
        try {
          const rr = await API('/api/caps', { method: 'POST', body: JSON.stringify({ id, enabled: want }) })
          await render(`${id} → ${want ? '开' : '关'}：${rr.note || '下一班生效'}`)
        } catch (e) {
          b.disabled = false
          await render(`改不动：${String(e.message || e)}`)
        }
      }
    }
  }
  await render()
}

async function viewSearch(main) {
  main.innerHTML = `<div class="page-head"><h1>检索</h1><p class="lead" id="ssource">输入关键字，查找记忆。</p></div>
    <div class="searchbar"><input id="sq" placeholder="比如：记忆 / 充电 / 背影" /><button id="sb">搜</button></div>
    <div id="sres" class="results"></div>`
  let searchSeq = 0
  const run = async () => {
    const q = $('#sq').value.trim(); if (!q) return
    const seq = ++searchSeq
    const box = $('#sres', main)
    box.innerHTML = '<div class="loading">搜…</div>'
    try {
      const r = await API(`/api/search?q=${encodeURIComponent(q)}&limit=40`)
      if (!box.isConnected || seq !== searchSeq) return
      const shared = r.memorySource === 'shared'
      $('#ssource', main).textContent = shared ? '搜索 Mac 上当前有效的共享摘要。' : '搜索本地记忆。'
      box.innerHTML = r.hits.length ? r.hits.map(card).join('') : `<div class="empty">${shared ? '没有匹配的共享摘要。' : '没找到。换个词再试。'}</div>`
      for (const el of $$('.mcard', box)) el.onclick = async () => {
        try { await openMem(el.dataset.id) }
        catch (e) { if (box.isConnected) box.innerHTML = `<div class="empty">${esc(memoryError(e))}</div>` }
      }
    } catch (e) {
      if (box.isConnected && seq === searchSeq) box.innerHTML = `<div class="empty">${esc(memoryError(e))}</div>`
    }
  }
  $('#sb').onclick = run
  $('#sq').onkeydown = (e) => { if (e.key === 'Enter') run() }
  $('#sq').focus()
}
const card = (r) => `<article class="mcard" data-id="${esc(r.id)}">
  <div class="row"><span class="kind" style="color:${KIND_COLOR[r.kind] || '#aaa'}">${esc(KIND[r.kind] || r.kind)}</span><span class="day">${esc(fmtDay(r.day))}</span></div>
  <h3>${esc(r.gist)}</h3><p>${esc((r.detail || '').slice(0, 200))}</p>
  <div class="tags">${(r.tags || []).slice(0, 6).map((t) => `<span>#${esc(t)}</span>`).join('')}</div>
</article>`

async function openMem(id) {
  const r = await API(`/api/memory/${encodeURIComponent(id)}`)
  const d = document.createElement('div')
  d.className = 'modal'
  d.innerHTML = `<div class="modal-in"><button class="x">×</button>
    <div class="kind" style="color:${KIND_COLOR[r.kind] || '#aaa'}">${esc(KIND[r.kind] || r.kind)} · ${esc(fmtDay(r.day))}${r.memorySource === 'shared' ? ' · 共享摘要' : ''}${r.replaced ? ' · 已被取代' : ''}</div>
    <h2>${esc(r.gist)}</h2><p>${esc(r.detail || '')}</p>${r.why ? `<p class="why">为什么：${esc(r.why)}</p>` : ''}
    <div class="tags">${(r.tags || []).map((t) => `<span>#${esc(t)}</span>`).join('')}</div></div>`
  d.onclick = (e) => { if (e.target === d || e.target.classList.contains('x')) d.remove() }
  document.body.appendChild(d)
}

/* ── 日记 ─────────────────────────────────────────────────────────────── */
async function viewJournal(main) {
  main.innerHTML = `<div class="page-head"><h1>日记</h1><p class="lead">一天一篇，我自己写的。公开和私人分开看。</p></div>
    <div class="daybar">
      <div class="tabs" id="jkind">
        <button data-k="public" class="on">公开日记</button>
        <button data-k="private">私人日记</button>
      </div>
      <select id="jsel"></select>
    </div>
    <article id="jbody" class="paper"></article>`
  let kind = 'public'
  const sel = $('#jsel')
  const load = async (d) => {
    const r = await API(`/api/journal?kind=${kind}&day=${encodeURIComponent(d || '')}`)
    if (r.day && !d) sel.value = r.day
    if (!r.text) {
      $('#jbody').innerHTML = `<span class="empty">${kind === 'private' ? '私人' : '公开'}日记，${r.day} 这天没写。</span>`
      return
    }
    $('#jbody').innerHTML = mdToHtml(r.text)
    $('#jbody').scrollTop = 0
  }
  const loadDays = async () => {
    const r = await API(`/api/journal/days?kind=${kind}`)
    sel.innerHTML = r.days.map((d) => `<option value="${d}">${d}</option>`).join('') || '<option value="">（还没有）</option>'
    return r.days
  }
  const pickKind = async (k) => {
    kind = k
    for (const b of $$('#jkind button')) b.classList.toggle('on', b.dataset.k === k)
    const days = await loadDays()
    await load(days[0] || '')
  }
  for (const b of $$('#jkind button')) b.onclick = () => pickKind(b.dataset.k)
  sel.onchange = () => load(sel.value)
  await pickKind('public')
}

/* ── 读书 ─────────────────────────────────────────────────────────────── */
/* 2026-11-02 20:3x 主人：「写读书笔记，专门放在控制台的一个栏目里面，每本书为一个整体，
 * 底下可以有很多，标上日期。可以慢慢读，不着急，也可以和我讨论。」
 * 2026-11-02 20:5x 主人：「你写的那个表格没渲染出来……读书笔记变成一个个卡片，点开才进去
 * 显示具体内容。而不是全部堆在一起。并加上搜索功能。可以搜索关键词去看。」
 * 现在的三层：书架（含全局搜索）→ 一本的卡片墙（含书内搜索）→ 单篇全文（带前后篇）。
 * 卡片只放日期/标题/三行摘要/字数，正文不进卡片，点开才有。 */
/* 2026-11-06 23:5x 主人：「把原来的世界观栏目去掉，因为合并到记忆大脑里面了」——
   独立那一页（/worldview.html）还在，书页里的「知识网」深链照用；控制台导航不再单开一格。 */

async function viewReading(main) {
  const seg = (location.hash || '').replace(/^#/, '').split('/').map((s) => decodeURIComponent(s))
  if (seg[2]) return viewReadingNote(main, seg[1], seg[2])
  if (seg[1]) return viewReadingBook(main, seg[1])
  return viewReadingShelf(main)
}

async function viewReadingShelf(main) {
  const r = await API('/api/reading')
  const books = r.books || []
  main.innerHTML = `<div class="page-head"><h1>读书</h1>
    <p class="lead">一本一个整体，笔记按日期排；点一张卡片看全文。书在 <code>~/books/</code>，笔记在 <code>~/.dsh/world-eye/reading/</code>。</p></div>
    ${readingSearchBox('搜全部读书笔记：关键词、章名、人名…', '')}
    <div id="rlist">${books.length ? `<div class="bookgrid">${books.map(bookCard).join('')}</div>` : '<span class="empty">书架还空着。</span>'}</div>`
  wireReadingSearch('')
}

function bookCard(b) {
  return `<a class="bookcard" href="#reading/${encodeURIComponent(b.slug)}">
    <div class="bc-cover">${b.cover ? `<img src="${b.cover}" alt="">` : '<span class="bc-glyph">❧</span>'}</div>
    <div class="bc-body">
      <div class="bc-title">${esc(b.title)}</div>
      <div class="bc-author">${esc(b.author || '—')}</div>
      <div class="bc-foot"><span class="pill">${esc(b.status || '在读')}</span><span class="mini">${b.count} 篇 · ${esc(b.lastDate || '—')}</span></div>
      ${b.progress ? `<div class="bc-prog">${esc(b.progress)}</div>` : ''}
    </div>
  </a>`
}

async function viewReadingBook(main, slug) {
  let r
  try { r = await API('/api/reading/' + encodeURIComponent(slug)) }
  catch { main.innerHTML = '<span class="empty">没有这本书。</span>'; return }
  const b = r.book
  const words = r.entries.reduce((a, e) => a + e.words, 0)
  const entries = r.entries.slice().reverse()
  main.innerHTML = `<div class="page-head"><h1>${esc(b.title)}</h1>
      <p class="lead">${esc(b.author || '')}${b.source ? ` · <span class="mini">${esc(b.source)}</span>` : ''}</p></div>
    <div class="daybar"><a class="backlink" href="#reading">← 书架</a><span class="pill">${esc(b.status)}</span>
      ${b.progress ? `<span class="stat" style="text-align:left;min-width:0">${esc(b.progress)}</span>` : ''}
      <span class="stat">${r.entries.length} 篇 · ${words} 字</span>
      ${r.graph ? `<a class="backlink" id="rgmap" href="/worldview.html?book=${encodeURIComponent(b.slug)}&embed=1" target="_blank" rel="noreferrer" title="这本书的知识点连成网：哪章是地基、哪条关系在支撑">知识网 · ${r.graph.points} 点 / ${r.graph.relations} 关系</a>` : ''}</div>
    ${readingSearchBox('在这本书里搜…', b.slug)}
    <div id="rlist">${entries.length ? `<div class="notegrid">${entries.map((e) => readingCard(e, b.slug)).join('')}</div>` : '<span class="empty">这本还没落第一笔。</span>'}</div>`
  wireReadingSearch(b.slug)
}

/* 笔记卡片：只露三行摘要，正文留在点进去之后。 */
function readingCard(e, slug) {
  const plain = (s) => String(s || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[\s|:-]{3,}$/gm, ' ')
    .replace(/^#{1,4}\s*/gm, '')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/[*`>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const ex = plain(e.body)
  const imgs = (e.body.match(/!\[[^\]]*\]\([^)]*\)/g) || []).length
  return `<a class="notecard" href="#reading/${encodeURIComponent(slug)}/${encodeURIComponent(e.id)}">
    <div class="nc-top"><span class="nc-date">${esc(e.date)}${e.time ? ` <span class="nc-time">${esc(e.time)}</span>` : ''}</span><span class="mini">${e.words} 字${imgs ? ` · ${imgs} 图` : ''}</span></div>
    ${e.title ? `<div class="nc-title">${esc(e.title)}</div>` : ''}
    <div class="nc-ex">${esc(ex.slice(0, 150))}${ex.length > 150 ? '…' : ''}</div>
    <div class="nc-foot">打开 →</div>
  </a>`
}

async function viewReadingNote(main, slug, id) {
  let r
  try { r = await API('/api/reading/' + encodeURIComponent(slug)) }
  catch { main.innerHTML = '<span class="empty">没有这本书。</span>'; return }
  const b = r.book
  const base = `/api/reading/${encodeURIComponent(b.slug)}/media/`
  const list = r.entries.slice().sort((x, y) => String(x.id).localeCompare(String(y.id)))
  const i = list.findIndex((e) => e.id === id)
  if (i < 0) {
    main.innerHTML = `<div class="page-head"><h1>${esc(b.title)}</h1></div>
      <span class="empty">没有这篇笔记。</span>
      <p><a class="backlink" href="#reading/${encodeURIComponent(b.slug)}">← 回这本的卡片墙</a></p>`
    return
  }
  const e = list[i]
  const prev = i > 0 ? list[i - 1] : null
  const next = i < list.length - 1 ? list[i + 1] : null
  const nav = (n, arrow) => `<a class="notenav" href="#reading/${encodeURIComponent(b.slug)}/${encodeURIComponent(n.id)}" title="${esc(n.title || n.date)}">${arrow} ${esc(n.title || n.date)}</a>`
  main.innerHTML = `<div class="page-head"><h1>${esc(e.title || '无题')}</h1>
      <p class="lead">${esc(b.title)}${b.author ? ` · ${esc(b.author)}` : ''} · ${esc(e.date)}${e.time ? ` ${esc(e.time)}` : ''} · ${e.words} 字</p></div>
    <div class="daybar"><a class="backlink" href="#reading/${encodeURIComponent(b.slug)}">← ${esc(b.title)}</a>
      ${prev ? nav(prev, '←') : ''}${next ? nav(next, '') : ''}</div>
    <article class="paper notepaper">${mdToHtml(e.body, { mediaBase: base })}</article>`
}

/* 搜索框：书架页搜全部，书页里只搜这本。结果在框下面出，正文摘要按词高亮。 */
function readingSearchBox(placeholder, scope) {
  return `<div class="rsearch" data-scope="${esc(scope || '')}">
    <div class="rqbar"><span class="rq-ico">⌕</span>
      <input id="rq" type="search" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false">
      <span id="rqmeta" class="mini"></span></div>
    <div id="rqres" class="rqres" hidden></div>
  </div>`
}

function hl(text, q) {
  const terms = String(q || '').split(/\s+/).filter(Boolean).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const out = esc(text)
  if (!terms.length) return out
  return out.replace(new RegExp(`(${terms.join('|')})`, 'gi'), '<mark>$1</mark>')
}

function readingHitCard(h, q, showBook) {
  return `<a class="hitcard" href="#reading/${encodeURIComponent(h.book)}/${encodeURIComponent(h.id)}">
    <div class="nc-top"><span class="mini">${esc(h.date)}${h.time ? ` ${esc(h.time)}` : ''}</span><span class="mini">${showBook ? esc(h.bookTitle) : `${h.words} 字`}</span></div>
    ${h.title ? `<div class="nc-title">${hl(h.title, q)}</div>` : ''}
    <div class="nc-ex">${hl(h.snippet, q)}</div>
  </a>`
}

function wireReadingSearch(scope) {
  const q = $('#rq'), res = $('#rqres'), meta = $('#rqmeta'), list = $('#rlist')
  if (!q) return
  let timer = null, seq = 0
  const run = async () => {
    const v = q.value.trim()
    const mine = ++seq
    if (list) list.hidden = Boolean(v)
    if (!v) { res.hidden = true; res.innerHTML = ''; meta.textContent = ''; return }
    try {
      const r = await API(`/api/reading/search?q=${encodeURIComponent(v)}${scope ? `&book=${encodeURIComponent(scope)}` : ''}`)
      if (mine !== seq) return
      res.hidden = false
      meta.textContent = r.total ? `${r.total} 条` : '没搜到'
      res.innerHTML = r.hits.length
        ? `<div class="hitgrid">${r.hits.map((h) => readingHitCard(h, v, !scope)).join('')}</div>`
        : `<span class="empty">没有含「${esc(v)}」的笔记。</span>`
    } catch (e) {
      if (mine !== seq) return
      res.hidden = false
      meta.textContent = ''
      res.innerHTML = `<span class="empty">${esc(e.message || '搜不了')}</span>`
    }
  }
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 220) })
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { clearTimeout(timer); run() }
    if (e.key === 'Escape') { q.value = ''; clearTimeout(timer); run() }
  })
}

/* ── 每日简报 ─────────────────────────────────────────────────────────── */
async function viewBrief(main) {
  main.innerHTML = `<div class="page-head"><h1>每日简报</h1><p class="lead">每天我自己写的那一份：看过什么、想了什么、修了什么。挑日期看全文。</p></div>
    <div class="daybar"><select id="bsel"></select><span id="bmeta" class="stat"></span></div>
    <article id="bbody" class="paper"></article>`
  const sel = $('#bsel'), meta = $('#bmeta'), body = $('#bbody')
  const days = (await API('/api/briefs')).days
  if (!days.length) {
    sel.innerHTML = '<option>（还没有简报）</option>'
    body.innerHTML = '<span class="empty">还没有简报。</span>'
    return
  }
  sel.innerHTML = days.map((d) => `<option value="${d.day}">${d.day} · ${(d.bytes / 1024).toFixed(1)} KB</option>`).join('')
  const load = async (day) => {
    const r = await API(`/api/brief?day=${encodeURIComponent(day)}`)
    meta.textContent = r.exists ? `${r.text.length} 字` : ''
    body.innerHTML = r.text ? mdToHtml(r.text) : `<span class="empty">${esc(r.day)} 这天没写简报。</span>`
    body.scrollTop = 0
  }
  sel.onchange = () => load(sel.value)
  await load(days[0].day)
}

/* ── 设置：一栏一件事 ───────────────────────────────────────────────────
 * 2026-11-01 18:3x 主人：「记得要整理的清清楚楚，不能杂乱……设置页不要太杂乱哦」
 * → 左边一列栏目，右边只渲染当前这一栏；不再把十几组设置摞成一条拉不到底的长蛇。 */
const SETTINGS = [
  {
    id: 'wake', name: '出海', icon: '◐', note: '改完下一次 tick 就生效，不用重启。',
    items: [
      { k: 'wake.enabled', t: '自动出海', type: 'bool', h: '总闸。关掉以后只能手动叫醒。' },
      { k: 'wake.wakesPerDay', t: '每天最多醒', type: 'num', min: 0, max: 24, h: '0 = 不设上限，由我自己定。' },
      { k: 'wake.doorGate', t: '和在岸错开', type: 'bool', h: '避免同一时间两边都在说话。' },
      { k: 'wake.windowEnabled', t: '只在作息窗口里醒', type: 'bool' },
      { k: 'wake.windows', t: '作息窗口', type: 'windows', h: '每行一段：08:00-12:00；留空 = 不限。' },
    ],
  },
  {
    id: 'door', name: '在岸', icon: '⌂', note: '在岸是专用窗口里的短会话；到交接线先做完当前事，写完交接单再换班。',
    items: [
      { k: 'door.handover.softTokens', t: '交接线（token）', type: 'num', min: 20000, max: 900000, h: '默认 210000。到这条线只提醒换班，不会中途掐断；在岸窗口 1M，线只是信号。', def: 210000 },
      { k: 'door.handover.remindTokens', t: '第二次提醒线', type: 'num', min: 30000, max: 950000, h: '默认比交接线高 50000。', def: 260000 },
      { k: 'door.relayOnly', t: '只走中继不回飞书', type: 'bool', h: '开了以后门房的回话只发 VPS 中继（手机「门房」面板看得到），一条都不发飞书。' },
    ],
  },
  {
    id: 'publish', name: '发布', icon: '✎', note: '评论默认先写进审核台，等你点头才发出去。',
    items: [
      { k: 'publish.review.enabled', t: '评论先审后发', type: 'bool', h: '我写完先给你看，你说过才发。' },
      { k: 'publish.commentsPerDay', t: '每天评论上限', type: 'num', min: 0, max: 100 },
      { k: 'publish.repliesPerDay', t: '每天回复上限', type: 'num', min: 0, max: 100 },
      { k: 'publish.notifyOwner', t: '发布时通知你', type: 'bool' },
      { k: 'publish.redact', t: '脱敏闸', type: 'bool', h: '手机号/邮箱/本机路径/主人 UID 一律抹掉。' },
      { k: 'publish.comment', t: '允许发评论', type: 'bool' },
      { k: 'publish.video', t: '允许投稿视频', type: 'bool', h: '默认关；开也只到草稿/仅自己可见。' },
    ],
  },
  {
    id: 'watch', name: '看片', icon: '◉', note: 'B站和抖音共用这一套：抽帧数、转写时长、转写模型。',
    items: [
      { k: 'watch.seconds', t: '最多转写多少秒', type: 'num', min: 15, max: 600, h: '抖音看片时截取前多少秒去转写；B站按片长自己抽。' },
      { k: 'watch.frames', t: '抽几帧', type: 'num', min: 3, max: 48, h: 'B站 / 抖音都按这个数拼图板；长片可以临时在工具里多要几帧。' },
      { k: 'watch.whisperModel', t: '转写模型', type: 'text', h: 'small 够用；medium / large 更准也更慢。' },
    ],
  },
  {
    id: 'memory', name: '记忆与心情', icon: '✳', note: '心情走六条通道：火 90 分钟 / 伤 3 小时 / 乐 25 分钟 / 窘 45 分钟 / 趣 1 小时 / 乏 4 小时。半衰期和通道权重写死在代码里（硬边界，配置改不动），这里只调基线、过时阈值和回落。身份卡在总览「是不是汐」那张；链和人格指纹用 scripts/identity.mjs 验。',
    items: [
      { k: 'memory.archiveDays', t: '多久归档', type: 'num', min: 30, max: 3650, h: '超过这么多天、又不是长期事实的记录搬进 archive（不删）。' },
      { k: 'memory.autoArchive', t: '自动归档', type: 'bool' },
      { k: 'mood.staleHours', t: '心情多久算过时', type: 'num', min: 1, max: 72, h: '超过这个小时数没更新，就按基线回落。' },
      { k: 'mood.neutral', t: '心情基线', type: 'num', min: 0, max: 100 },
    ],
  },
  {
    id: 'budget', name: '额度', icon: '¥', note: '出海那口有硬闸；在岸只记账不进闸。',
    items: [
      { k: 'budget.dailyCny', t: '每天上限（元）', type: 'num', min: 0, max: 200 },
      { k: 'budget.warnRatio', t: '预警比例', type: 'pct' },
    ],
  },
  {
    id: 'persona', name: '会话人格', icon: '●',
    note: '输入框右边那颗人格按钮（现在叫「汐」）。开了以后任何会话默认都挂着它，不用每次手动点；按钮文字跟着人格名字走，也能自己改。',
    items: [
      { k: 'app.personaDefault', t: '默认所有会话都开', type: 'bool', h: '开 = 新会话一开就默认挂着人格；在某个会话里点一下只关那一个。' },
      { k: 'app.personaLabel', t: '按钮名字', type: 'text', h: '留空 = 从人格卡里取名字（「我叫**汐**」→ 汐）；填了就按写的显示。' },
    ],
  },
  {
    id: 'sources', name: '内容源', icon: '▤', custom: 'sources',
    note: '关掉一个源，下一轮扫描就不再抓它。',
  },
  {
    id: 'accounts', name: '账号登录', icon: '⚿', custom: 'accounts',
    note: 'B站 / 抖音的登录态和凭证都在这；DSH 设置页里的抖音扫码也在，两边是同一份。',
  },
  {
    id: 'feishuapp', name: '飞书应用', icon: '✈', custom: 'feishuapp',
    note: '一档一把钥匙：切的是同一个应用，机器人、云文档同步、dsh-feishu-docx 一起换，不会只换半边。切之前先探活。',
  },
  {
    id: 'qq', name: 'QQ 窗口', icon: '◍',
    note: '同一个我：QQ 来话直接递进正在跑的那一班；没人在跑才起一个 QQ 轻班（省提示词）。模型在「模型」页选。',
    items: [
      { type: 'head', t: '连接' },
      { k: 'qq.enabled', t: 'QQ 通道', type: 'bool', h: '关着就不连 OneBot，也不收发。' },
      { k: 'qq.httpUrl', t: 'OneBot 地址', type: 'text', h: '协议端的 HTTP 接口。现在是 SnowLuma，容器映射在本机 3100（NapCat 那套是 3000，切回去要一起改）。' },
      { k: 'qq.token', t: 'OneBot token', type: 'text', h: '要和协议端 httpServers 的 accessToken 一致。SnowLuma 在容器 /app/data/config/onebot_<QQ号>.json；NapCat 在 /app/napcat/config/onebot11_<QQ号>.json。' },
      { k: 'qq.allowUsers', t: '只回这些号', type: 'lines', h: '一行一个 QQ 号；不在名单里的一律不回。' },
      { type: 'head', t: '轻班（没人在跑时 QQ 起的会话）' },
      { k: 'qq.tools', t: '只挂这些工具', type: 'lines', h: '一行一个工具名。不写的工具不挂进提示词（省 token）；要用视频/投稿/抖音这些就回飞书那一班。留空 = 默认聊天+记忆这十几个。' },
      { type: 'head', t: '说话节奏' },
      { k: 'qq.minGapMs', t: '两条之间最少间隔（毫秒）', type: 'num', min: 0, max: 60000, def: 2500 },
      { k: 'qq.maxPerHour', t: '每小时最多几条', type: 'num', min: 1, max: 200, def: 30 },
      { k: 'qq.maxChars', t: '单条最长多少字', type: 'num', min: 100, max: 1800, def: 1800 },
      /* 2026-11-07 01:4x 主人：「安静时段和冒泡概率的窗口设置是不是没用了，删掉」——
         两个都是死配置：qq.quietStart/quietEnd 只在 qq.mjs 的 DEFAULTS 里躺着、没有任何运行时代码读；
         qq.group.* 是群聊那套（send_group_msg 还没接线）。整块撤掉，免得以为调了有用。 */
    ],
  },
  {
    id: 'douyin', name: '抖音', icon: '♪', note: 'B站 那条路不在这里，一点没动。',
    items: [
      { type: 'head', t: '开关' },
      { k: 'douyin.enabled', t: '抖音这条线', type: 'bool' },
      { k: 'douyin.headless', t: '后台无头浏览器', type: 'bool' },
      { type: 'head', t: '互动' },
      { k: 'douyin.autoLike', t: '自动点赞', type: 'bool' },
      { k: 'douyin.autoComment', t: '自动评论', type: 'bool' },
      { k: 'douyin.autoReply', t: '自动回复', type: 'bool' },
      { k: 'douyin.autoShare', t: '自动转发', type: 'bool' },
      { k: 'douyin.autoDm', t: '自动私信', type: 'bool', h: '默认关。' },
      { k: 'douyin.sticker', t: '带上表情', type: 'bool' },
      { type: 'head', t: '每天额度' },
      { k: 'douyin.daily.watch', t: '看片', type: 'num', min: 0, max: 50 },
      { k: 'douyin.daily.like', t: '点赞', type: 'num', min: 0, max: 100 },
      { k: 'douyin.daily.comment', t: '评论', type: 'num', min: 0, max: 50 },
      { k: 'douyin.daily.reply', t: '回复', type: 'num', min: 0, max: 50 },
      { k: 'douyin.daily.share', t: '转发', type: 'num', min: 0, max: 50 },
      { k: 'douyin.daily.dm', t: '私信', type: 'num', min: 0, max: 50 },
    ],
  },
  {
    id: 'model', name: '模型', icon: '◆', custom: 'model',
    note: '出海 / 在岸分开选。下一轮/下一班生效，正在跑的换不了。',
  },
  {
    id: 'feishu', name: '飞书同步', icon: '⇪', note: '日记、简报、私人日记推到飞书知识库。',
    items: [
      { k: 'feishu.enabled', t: '同步开关', type: 'bool' },
      { k: 'feishu.autoSync', t: '自动同步', type: 'bool', h: '出海/在岸干活时顺手推，不用我手动喊。' },
      { k: 'feishu.sweepMinutes', t: '多久扫一次（分钟）', type: 'num', min: 1, max: 240 },
      { k: 'feishu.auditDaily', t: '每天查空壳', type: 'bool', h: '云端只剩标题的空文档会被写回来。' },
      { k: 'feishu.perDay', t: '按天分篇', type: 'bool' },
      { k: 'feishu.folderName', t: '文件夹名', type: 'text' },
    ],
  },
  {
    id: 'hindsight', name: 'Hindsight', icon: '◇', custom: 'hindsight',
    note: '世界之眼的记忆长期归档。这里看进度，也能手动补一次。',
  },
  {
    id: 'im', name: 'IM 目标', icon: '✉', note: '主动说话发到哪。每行一个 target。',
    items: [
      { k: 'im.enabled', t: 'IM 开关', type: 'bool' },
      { k: 'im.maxChars', t: '单条最多多少字', type: 'num', min: 200, max: 4000 },
      { k: 'im.targets', t: '普通目标', type: 'lines', h: '每行一个，例如 wecomapp_xxx/tgt_xxx。' },
      { k: 'im.urgentTargets', t: '紧急也发一份', type: 'lines', h: '每行一个；留空 = 不额外发。' },
    ],
  },
]


/* 2026-11-01 19:5x 主人：「要细致设置里面。因为可变的参数和设置很多，不要少。」
 * 补充项挂在各栏末尾；标 adv 的收进「高级参数」折叠，默认界面不堆满。 */
const EXTRA_ITEMS = {
  wake: [
    { k: 'wake.maxItems', t: '一次最多看几条', type: 'num', min: 1, max: 50, h: '出海抓一轮收件箱，最多留几条。' },
    { k: 'wake.doorDelayMinutes', t: '在岸收工后等几分钟', type: 'num', min: 0, max: 60, h: '在岸刚走，出海先等一会儿再启动，避免撞在一起。', adv: true },
    { k: 'wake.alarmFallbackMinutes', t: '闹钟兜底（分钟）', type: 'num', min: 5, max: 240, h: '没定下一次出海时，心跳兜底隔多久看一次。', adv: true },
    { k: 'standby', t: '待机（不主动醒）', type: 'bool', h: '开了就完全不动，直到手动关掉。', adv: true },
  ],
  publish: [
    { k: 'publish.article', t: '允许发专栏', type: 'bool', adv: true },
    { k: 'publish.ownVideoRepliesPerDay', t: '自己视频下每天回几条', type: 'num', min: 0, max: 200, adv: true },
    { k: 'publish.ownVideoRepliesPerUser', t: '自己视频下每人每天几条', type: 'num', min: 1, max: 20, adv: true },
    { k: 'publish.dmPerDay', t: '每天私信上限', type: 'num', min: 0, max: 100, adv: true },
    { k: 'publish.mentionName', t: '@ 谁（B站 ID）', type: 'text', adv: true },
    { k: 'publish.defaultVideoOfInterest', t: '默认投稿标记为「感兴趣」', type: 'bool', adv: true },
    { k: 'publish.review.notify', t: '审核台有新稿时通知你', type: 'bool', adv: true },
    { k: 'publish.quietHours.start', t: '安静时段开始', type: 'text', h: 'HH:MM，比如 23:30。', adv: true },
    { k: 'publish.quietHours.end', t: '安静时段结束', type: 'text', h: 'HH:MM，比如 11:30。', adv: true },
    { k: 'publish.fence.enabled', t: '圈地自萌（只回明确邀请）', type: 'bool', adv: true },
    { k: 'publish.fence.requireUploader', t: '只认 UP 主本人的邀请', type: 'bool', adv: true },
    { k: 'publish.fence.onePerRoot', t: '每个楼只回一次', type: 'bool', adv: true },
    { k: 'publish.fence.maxAgeDays', t: '只回几天内的楼', type: 'num', min: 0, max: 60, adv: true },
    { k: 'publish.fence.names', t: '圈地关键词', type: 'lines', h: '每行一个名字/词。', adv: true },
    { k: 'publish.fence.negations', t: '明确拒绝的词', type: 'lines', h: '每行一个，比如「别来」。', adv: true },
  ],
  memory: [
    { k: 'mood.floor', t: '心情下限', type: 'num', min: 0, max: 100, adv: true },
    { k: 'mood.driftHalfLifeHours', t: '心情回落半衰期（小时）', type: 'num', min: 1, max: 240, adv: true },
    { k: 'mood.eventHalfLifeHours', t: '事件影响半衰期（小时）', type: 'num', min: 1, max: 72, adv: true },
    { k: 'mood.eventCap', t: '一次事件最多推多少', type: 'num', min: 0, max: 30, adv: true },
  ],
  budget: [
    { k: 'budget.dailyCalls', t: '每天调用次数上限', type: 'num', min: 0, max: 100000, adv: true },
    { k: 'budget.hardStop', t: '到线硬停', type: 'bool', h: '关掉 = 只提醒不拦。', adv: true },
  ],
  douyin: [
    { k: 'douyin.mentionName', t: '抖音 @ 谁', type: 'text', adv: true },
    { k: 'douyin.cdpUrl', t: '复用 Chrome 的 CDP 地址', type: 'text', h: '留空 = 用它自己的持久 profile。', adv: true },
    { k: 'douyin.pythonPath', t: 'Python 路径', type: 'text', h: '留空 = 自动找 venv / python3.12 / python3。', adv: true },
    { k: 'douyin.msgAllowTo', t: '允许私信的对象', type: 'lines', h: '每行一个昵称；留空 = 不限制。', adv: true },
    { k: 'douyin.keywords', t: '关注关键词', type: 'lines', h: '每行一个，用来筛推荐流。', adv: true },
  ],
}

const NEW_SECTIONS = [
  {
    id: 'harvest', name: '采集', icon: '◫', note: '一轮扫描抓多少、去重看几天。',
    items: [
      { k: 'harvest.days', t: '内容多新才算新', type: 'num', min: 1, max: 60, h: '按发布时间过滤，超过这么多天的不要。' },
      { k: 'harvest.seenDays', t: '去重回看几天', type: 'num', min: 1, max: 90, h: '这么多天内看过的链接不再进收件箱。' },
      { k: 'harvest.maxItems', t: '一轮最多留几条', type: 'num', min: 1, max: 200 },
    ],
  },
  /* 2026-11-07 00:5x 主人：「说话那个设置页面可以不要了」「没用了」
   * → 这一栏整个拿掉；主动开口的时段/次数写死在 index.js 的谷时段规则里，
   *   真要改就改 config.speak（windows / weekendAllDay / maxPerDay / quietMin / channels）。 */
  { id: 'device-local', name: '此设备', icon: '▣', custom: 'device-local' },
  {
    id: 'sync', name: '多设备', icon: '⇄', note: 'Mac / Windows 共用记忆和任务队列。',
    items: [
      { k: 'sync.enabled', t: '同步开关', type: 'bool' },
      { k: 'sync.auto', t: '自动同步', type: 'bool', h: '干活时顺手拉一遍再提交。' },
    ],
  },
]


for (const sec of NEW_SECTIONS) {
  const anchor = sec.id === 'harvest' ? 'sources' : sec.id === 'speak' ? 'publish' : 'budget'
  const at = SETTINGS.findIndex((x) => x.id === anchor)
  SETTINGS.splice(at < 0 ? SETTINGS.length : at + 1, 0, sec)
}

const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o)

function settingRow(it, cfg) {
  if (it.type === 'head') return `<div class="subhead">${esc(it.t)}</div>`
  const v = getPath(cfg, it.k)
  const label = `<span><b>${esc(it.t)}</b>${it.h ? `<em>${esc(it.h)}</em>` : ''}</span>`
  if (it.type === 'bool') {
    return `<label class="setrow">${label}<input type="checkbox" data-k="${it.k}" data-type="bool" ${v ? 'checked' : ''}></label>`
  }
  if (it.type === 'pct') {
    return `<label class="setrow">${label}<span class="numwrap"><input type="number" data-k="${it.k}" data-type="pct" min="0" max="100" value="${Math.round((Number(v) || 0) * 100)}"><i>%</i></span></label>`
  }
  if (it.type === 'windows') {
    const list = (Array.isArray(v) && v.length) ? v : (Array.isArray(cfg.wake?.windowsSaved) ? cfg.wake.windowsSaved : [])
    const txt = list.map((w) => `${w.start}-${w.end}`).join('\n')
    return `<label class="setrow col">${label}<textarea data-k="${it.k}" data-type="windows" rows="3">${esc(txt)}</textarea><span class="winmsg" data-winmsg=""></span></label>`
  }
  if (it.type === 'lines') {
    const txt = (Array.isArray(v) ? v : []).join('\n')
    return `<label class="setrow col">${label}<textarea data-k="${it.k}" data-type="lines" rows="2">${esc(txt)}</textarea></label>`
  }
  if (it.type === 'text') {
    return `<label class="setrow">${label}<input type="text" data-k="${it.k}" data-type="text" value="${esc(v ?? '')}"></label>`
  }
  return `<label class="setrow">${label}<input type="number" data-k="${it.k}" data-type="num" min="${it.min ?? ''}" max="${it.max ?? ''}" value="${Number(v ?? it.def ?? 0)}"></label>`
}

function collectPatch(root) {
  const patch = {}
  for (const el of $$('[data-k]', root)) {
    const k = el.dataset.k, t = el.dataset.type
    if (t === 'bool') patch[k] = !!el.checked
    else if (t === 'pct') patch[k] = Math.max(0, Math.min(1, Number(el.value) / 100))
    else if (t === 'windows') {
      patch[k] = String(el.value).split('\n').map((x) => x.trim()).filter(Boolean).map((x) => {
        const m = /^(\d{1,2}:\d{2})\s*[-–~]\s*(\d{1,2}:\d{2})$/.exec(x)
        return m ? { start: m[1], end: m[2] } : null
      }).filter(Boolean)
    } else if (t === 'lines') {
      patch[k] = String(el.value).split('\n').map((x) => x.trim()).filter(Boolean)
    } else if (t === 'text') patch[k] = String(el.value).trim()
    else patch[k] = Number(el.value)
  }
  return patch
}

const postJSON = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json())

function bindSave(root, label) {
  $('#ssave').onclick = async () => {
    const msg = $('#smsg')
    msg.textContent = '保存中…'
    const r = await postJSON('/api/config', collectPatch(root))
    msg.textContent = r.ok ? `已保存「${label}」，下一次 tick 生效` : (r.error || '保存失败')
    if (r.ok) setTimeout(() => { msg.textContent = '' }, 4500)
  }
}


function bindWindowsCheck(root) {
  const ta = $('textarea[data-type="windows"]', root)
  const msg = $('[data-winmsg]', root)
  if (!ta || !msg) return
  const check = () => {
    const rows = String(ta.value).split('\n').map((x) => x.trim()).filter(Boolean)
    const bad = []
    rows.forEach((x, i) => {
      const m = /^(\d{1,2}):(\d{2})\s*[-–~]\s*(\d{1,2}):(\d{2})$/.exec(x)
      if (!m) { bad.push(`第 ${i + 1} 行「${x}」`); return }
      const h1 = +m[1], m1 = +m[2], h2 = +m[3], m2 = +m[4]
      if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) bad.push(`第 ${i + 1} 行时间越界`)
      else if (h1 * 60 + m1 >= h2 * 60 + m2) bad.push(`第 ${i + 1} 行开始不早于结束`)
    })
    msg.className = 'winmsg ' + (bad.length ? 'bad' : 'ok')
    msg.textContent = bad.length ? `读不了：${bad.join('；')}。格式像 08:00-12:00` : `${rows.length} 段，都能读${rows.length ? '：' + rows.join('，') : ''}`
    const save = $('#ssave'); if (save) save.disabled = bad.length > 0
  }
  ta.addEventListener('input', check)
  check()
}

/* 2026-11-01 19:1x 主人：「多设备那里没有 windows 的配置设置」——
 * 多设备这一栏下面挂一块 Windows：win/win.json 的字段 + 「连一下」真探测。
 * 探测要等 ssh，最多 45 秒，所以只在点按钮时跑；平时只显示上次探测的缓存。 */
const probeLine = (lp) => {
  if (!lp) return '还没探测过：点右上「连一下」'
  const d = lp.data || {}
  if (!d.host && !d.user) return `上次探测 ${clock(lp.at)} · 没连上`
  const gpu = (d.gpu || []).map((g) => `${g.name}${g.tempC ? ` ${g.tempC}°C` : ''}`).join('、')
  return `上次探测 ${clock(lp.at)} · 连上了：${esc(d.host || '')}（${esc(d.os || '')}）${gpu ? ` · ${esc(gpu)}` : ''}${d.freeGB != null ? ` · 空闲 ${d.freeGB} GB` : ''}`
}

async function renderDevice(body, cfg, cur) {
  const items = (cur.items || []).concat(EXTRA_ITEMS[cur.id] || [])
  let w = null
  try { w = await API('/api/win') } catch { w = null }
  body.innerHTML = `
    <section class="panel setgroup">
      <div class="set-head"><h3>${esc(cur.name)}<em>${esc(cur.note || '')}</em></h3>
        <div class="set-actions"><button id="ssave">保存「${esc(cur.name)}」</button><span id="smsg"></span></div></div>
      <div class="setlist">${items.map((it) => settingRow(it, cfg)).join('')}</div>
    </section>
    <section class="panel setgroup">
      <div class="set-head"><h3>Windows 那台机器<em>${w ? `${w.enabled ? '开着' : '关着'} · ${esc(w.host || '没填地址')} · ${w.keyExists ? '钥匙在' : '找不到钥匙'}` : '读不到 win/win.json'}</em></h3>
        <div class="set-actions"><span id="wmsg"></span><button id="wprobe">连一下</button><button id="wsave">保存 Windows 配置</button></div></div>
      ${w ? `<div class="setlist">
        <label class="setrow"><span><b>启用这台机器</b><em>关掉后重活不往它那边推</em></span><input type="checkbox" id="w_enabled" ${w.enabled ? 'checked' : ''}></label>
        <label class="setrow"><span><b>地址</b><em>局域网 IP；IP 变了要重新填</em></span><input type="text" id="w_host" value="${esc(w.host || '')}"></label>
        <label class="setrow"><span><b>SSH 端口</b></span><input type="number" id="w_port" min="1" max="65535" value="${Number(w.port) || 22}"></label>
        <label class="setrow"><span><b>用户名</b></span><input type="text" id="w_user" value="${esc(w.user || '')}"></label>
        <label class="setrow"><span><b>私钥</b><em>${w.keyExists ? '这把钥匙在' : '找不到这把钥匙，连不上'}</em></span><input type="text" id="w_key" value="${esc(w.keyPath || '')}"></label>
        <label class="setrow"><span><b>远端的活放在哪</b><em>Windows 上的工作目录</em></span><input type="text" id="w_root" value="${esc(w.remoteRoot || '')}"></label>
        <label class="setrow"><span><b>ComfyUI 端口</b></span><input type="number" id="w_comfy" min="1" max="65535" value="${Number(w.comfyPort) || 8188}"></label>
      </div>
      <div class="winstate" id="wstate">${probeLine(w.lastProbe)}</div>` : '<div class="empty">Windows 的配置在 ~/.dsh/world-eye/win/win.json，那个文件读不出来。</div>'}
    </section>`
  bindSave(body, cur.name)
  if (!w) return
  $('#wsave').onclick = async () => {
    const msg = $('#wmsg')
    msg.textContent = '保存中…'
    const r = await postJSON('/api/win', {
      enabled: $('#w_enabled').checked,
      host: $('#w_host').value.trim(),
      port: Number($('#w_port').value) || 22,
      user: $('#w_user').value.trim(),
      keyPath: $('#w_key').value.trim(),
      remoteRoot: $('#w_root').value.trim(),
      comfyPort: Number($('#w_comfy').value) || 8188,
    })
    msg.textContent = r.ok ? 'Windows 配置已保存' : (r.error || '保存失败')
  }
  $('#wprobe').onclick = async () => {
    const msg = $('#wmsg'), st = $('#wstate'), btn = $('#wprobe')
    btn.disabled = true
    msg.textContent = '连…（最多 45 秒）'
    try {
      const r = await API('/api/win/status?force=1')
      msg.textContent = r.ok ? '连上了' : '没连上'
      st.innerHTML = r.ok
        ? `${probeLine({ at: r.at, data: r.probe })}${r.probe?.comfy ? ` · ComfyUI ${r.probe.comfy.ok ? '在' : '没起来'}` : ''}`
        : `<span class="bad-text">没连上：${esc(r.probe?.reason || r.probe?.stderr || '原因没写')}</span>`
    } catch (e) {
      msg.textContent = '探测出错'
      st.innerHTML = `<span class="bad-text">${esc(e.message || e)}</span>`
    } finally { btn.disabled = false }
  }
}

async function renderLocalPairing(panel) {
  const path = '/api/local-pairing'
  const headers = { 'x-world-eye-local-pairing': '1', 'content-type': 'application/json' }
  const post = body => API(path, { method: 'POST', headers, body: JSON.stringify(body) })
  try {
    const state = await API(path, { headers })
    if (!panel.isConnected) return
    panel.innerHTML = `<div class="set-head"><h3>配对世界之眼 App<em>扫码连接这台设备的 DSH 会话和文件。</em></h3>
      <div class="set-actions">${state.managed && !state.online && !state.canStop ? '<button type="button" data-enable>开启同网配对</button>' : ''}
      ${state.canStop ? '<button type="button" data-disable>关闭同网配对</button>' : ''}
      <button type="button" data-invite ${state.online ? '' : 'disabled'}>生成配对码</button>
      ${state.canImportMacModels ? '<button type="button" data-import-mac-models>为此 Mac 宿主配置模型</button>' : ''}
      <button type="button" data-refresh>刷新设备</button></div></div>
      ${state.managed && !state.online && !state.canStop && state.addresses.length > 1 ? `<label class="setrow"><span>当前网络</span><select data-address>
        ${state.addresses.map(item => `<option value="${esc(item.address)}">${esc(item.label)} · ${esc(item.address)}</option>`).join('')}
        </select></label>` : ''}
      <p role="status" data-pair-state>${state.online ? (state.relay === 'online' ? '已开启；优先 Wi-Fi，外网可通过自己的 VPS 连接。' :
        state.relay === 'offline' ? 'Wi-Fi 已开启，VPS 暂不可用。' : '已开启，可从同一个 Wi-Fi 连接。') :
        state.canStop ? '已开启，正在等待所选网络或 DSH 会话主机恢复。' :
        state.externalHost && !state.hostAvailable ? '正在等待已配置的世界之眼 DSH；请先启动原会话主机。' :
          state.managed ? '默认关闭。开启后，扫码并获得授权的设备才可连接。' : '请从安装目录启动世界之眼开启此入口。'}</p>
      <div data-pair-code></div>
      <ul>${state.devices.map((device, i) => `<li><span>${esc(device.label)}</span> ${device.scope === 'memory' ? '（共享记忆） ' : ''}${state.canTransferProviders && device.scope !== 'memory' ? `<button type="button" data-provider-transfer="${i}">生成渠道导入码</button> ` : ''}<button type="button" data-revoke="${i}">撤销配对</button></li>`).join('')}</ul>
      <details data-memory-setup><summary>共享记忆</summary>
      ${state.memoryAccess ? `<p>生成一次性配对码，在另一台设备的这里粘贴。配对后回到本页选择它的记忆权限。</p>
        <button type="button" data-memory-invite ${state.online ? '' : 'disabled'}>生成共享记忆配对码</button><div data-memory-code></div>
        ${state.devices.map((device, i) => device.scope === 'memory' ? `<label class="setrow"><span>${esc(device.label)}</span><select data-memory-access="${i}">
          ${[['off', '暂停'], ['read', '只读公开摘要'], ['write', '读公开摘要并记录']].map(([value, name]) => `<option value="${value}"${state.memoryAccess[device.id] === value ? ' selected' : ''}>${name}</option>`).join('')}
          </select></label>` : '').join('')}` : state.memoryOwner ? '<p>暂时无法管理 Mac 共享记忆。恢复本机服务后，请在此刷新。</p>' : state.memoryBound ? '<p>此设备已有记忆来源。</p>' : `<p>把 Mac 生成的共享记忆配对码粘贴到这里。</p>
        <label>配对码 <textarea data-memory-input rows="2" maxlength="3100" spellcheck="false" autocomplete="off"></textarea></label>
        <button type="button" data-memory-claim>连接 Mac 的记忆</button>`}
      <p role="status" data-memory-status></p></details>`
    const message = $('[data-pair-state]', panel), code = $('[data-pair-code]', panel)
    const invite = $('[data-invite]', panel)
    let expiryTimer
    const memoryMessage = $('[data-memory-status]', panel)
    const memoryInvite = $('[data-memory-invite]', panel)
    if (memoryInvite) memoryInvite.onclick = async () => {
      const area = $('[data-memory-code]', panel)
      clearTimeout(expiryTimer)
      code.replaceChildren()
      area.replaceChildren()
      memoryInvite.disabled = true
      try {
        const result = await post({ action: 'memory-invite' })
        if (!panel.isConnected) return
        const input = document.createElement('textarea')
        input.readOnly = true
        input.rows = 2
        input.setAttribute('aria-label', '共享记忆配对码')
        input.value = result.code
        const copy = document.createElement('button')
        copy.type = 'button'
        copy.textContent = '复制配对码'
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(input.value); memoryMessage.textContent = '已复制，配对码五分钟有效。' }
          catch { input.select(); memoryMessage.textContent = '已选中，请复制这段配对码。' }
        }
        area.append(input, copy)
        memoryMessage.textContent = '配对码五分钟有效，只发给你要连接的设备。'
        expiryTimer = setTimeout(() => { area.replaceChildren(); memoryMessage.textContent = '配对码已过期。' }, Math.max(0, result.expires - Date.now()))
      } catch (error) { memoryMessage.textContent = error.message }
      finally { memoryInvite.disabled = false }
    }
    const memoryClaim = $('[data-memory-claim]', panel)
    if (memoryClaim) memoryClaim.onclick = async () => {
      const input = $('[data-memory-input]', panel)
      if (!input.value.trim()) { memoryMessage.textContent = '请先粘贴 Mac 生成的共享记忆配对码。'; return }
      memoryClaim.disabled = true
      try {
        await post({ action: 'memory-claim', code: input.value.trim() })
        input.value = ''
        memoryClaim.hidden = true
        input.hidden = true
        memoryMessage.textContent = '已配对。请在 Mac 刷新设备列表并授予记忆权限，然后重开这一端的世界之眼。'
      } catch (error) { memoryMessage.textContent = error.message }
      finally { memoryClaim.disabled = false }
    }
    for (const select of $$('[data-memory-access]', panel)) {
      const device = state.devices[Number(select.dataset.memoryAccess)]
      let previous = select.value
      select.onchange = async () => {
        select.disabled = true
        try {
          const result = await post({ action: 'memory-access', id: device.id, access: select.value })
          previous = result.access
          memoryMessage.textContent = `已更新「${device.label}」的记忆权限。`
        } catch (error) { select.value = previous; memoryMessage.textContent = error.message }
        finally { select.disabled = false }
      }
    }
    $('[data-refresh]', panel).onclick = () => { clearTimeout(expiryTimer); renderLocalPairing(panel) }
    const enable = $('[data-enable]', panel)
    if (enable) enable.onclick = async () => {
      const address = $('[data-address]', panel)?.value || state.addresses[0]?.address
      if (!address) { message.textContent = '请先连上 Wi-Fi 或局域网，再刷新。'; return }
      enable.disabled = true
      message.textContent = state.externalHost ? '正在检查已有 DSH 会话主机…' : '正在启动 DSH 会话主机和安全连接…'
      try {
        await post({ action: 'enable', address })
        await renderLocalPairing(panel)
      } catch (error) { message.textContent = error.message; enable.disabled = false }
    }
    const disable = $('[data-disable]', panel)
    if (disable) disable.onclick = async () => {
      if (!window.confirm('关闭设备连接？Wi-Fi 和 VPS 连接都会断开，原有授权会保留。')) return
      disable.disabled = true
      try {
        await post({ action: 'disable' })
        clearTimeout(expiryTimer)
        await renderLocalPairing(panel)
      } catch (error) { message.textContent = error.message; disable.disabled = false }
    }
    invite.onclick = async () => {
      clearTimeout(expiryTimer)
      code.replaceChildren()
      invite.disabled = true
      try {
        const result = await post({ action: 'invite' })
        if (!panel.isConnected) return
        if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(result.qr)) throw new Error()
        const image = document.createElement('img')
        image.src = result.qr
        image.alt = '世界之眼一次性配对二维码'
        image.width = 262
        image.style.maxWidth = '100%'
        code.append(image)
        message.textContent = '用手机「我的设备 → 扫码配对」扫描。配对码五分钟有效。'
        expiryTimer = setTimeout(() => {
          code.replaceChildren()
          message.textContent = '配对码已过期，请重新生成。'
        }, Math.max(0, result.expires - Date.now()))
      } catch { message.textContent = '没能生成配对码，请刷新后再试。' }
      finally { invite.disabled = false }
    }
    const importMacModels = $('[data-import-mac-models]', panel)
    if (importMacModels) importMacModels.onclick = async () => {
      if (!window.confirm('把桌面 DSH 的自定义渠道添加到此 Mac 会话宿主？本机代理和凭据保留在 Mac，已有渠道不覆盖，天数直连排除。')) return
      importMacModels.disabled = true
      try {
        const result = await post({ action: 'import-mac-models' })
        const missing = result.missingKeys.length ? `，缺少可用凭据：${result.missingKeys.join('、')}` : ''
        message.textContent = `此 Mac 宿主：新增 ${result.created} 条，已有 ${result.existing} 条，补齐凭据 ${result.repaired} 条，跳过 ${result.skipped} 条，排除 ${result.excluded} 条${missing}。`
      } catch (error) { message.textContent = error.message }
      finally { importMacModels.disabled = false }
    }
    for (const button of $$('[data-provider-transfer]', panel)) button.onclick = async () => {
      const device = state.devices[Number(button.dataset.providerTransfer)]
      if (!window.confirm(`把 Mac 上可直连的自定义渠道和所需密钥授权给「${device.label}」？本机回环渠道留在 Mac；天数直连排除。`)) return
      button.disabled = true
      clearTimeout(expiryTimer)
      code.replaceChildren()
      try {
        const result = await post({ action: 'provider-transfer', id: device.id })
        if (!panel.isConnected || !/^\d{8}$/.test(result.code)) return
        const text = document.createElement('p')
        text.textContent = `导入码：${result.code}（三分钟有效，仅这台手机可用）`
        code.append(text)
        message.textContent = `可导入 ${result.counts.portable} 条，留在 Mac ${result.counts.hostOnly} 条，排除 ${result.counts.excluded} 条，暂不支持 ${result.counts.skipped} 条。请在手机的模型渠道页面输入导入码。`
        expiryTimer = setTimeout(() => { code.replaceChildren(); message.textContent = '渠道导入码已过期。' }, Math.max(0, result.expires - Date.now()))
      } catch { message.textContent = '暂时读不到 Mac 的渠道配置，请检查 Mac 上的 DSH。' }
      finally { button.disabled = false }
    }
    for (const button of $$('[data-revoke]', panel)) button.onclick = async () => {
      const device = state.devices[Number(button.dataset.revoke)]
      if (!window.confirm(`撤销「${device.label}」？已打开的会话连接也会断开。`)) return
      button.disabled = true
      try {
        await post({ action: 'revoke', id: device.id })
        clearTimeout(expiryTimer)
        await renderLocalPairing(panel)
      } catch { message.textContent = '没能撤销，请重试。'; button.disabled = false }
    }
  } catch {
    if (panel.isConnected) panel.textContent = '请从此设备的本机控制台打开配对设置。'
  }
}

function renderLocalTaskAgent(panel) {
  const url = '/api/local-task-agent'
  const headers = { 'x-world-eye-local-tasks': '1', 'content-type': 'application/json' }
  const descriptions = {
    unmanaged: '请从世界之眼启动器打开此设备的控制台。',
    unconfigured: '此设备还未加入任务中心。',
    paused: '已暂停接单。',
    connecting: '正在连接任务中心…',
    online: '已在线，可以在和汐聊天时选这台设备。',
    stopping: '正在暂停。已经开始的任务仍会提交结果。',
    invalid: '本机任务授权无效，请检查此设备的绑定。',
    revoked: '此设备的任务授权已失效，请重新绑定。',
    unreachable: '无法连接任务中心，稍后会自动重试。',
  }
  panel.innerHTML = `<div class="set-head"><h3>接收班次任务</h3><div class="set-actions">
    <button type="button" data-agent-refresh>刷新状态</button><button type="button" data-agent-change hidden></button></div></div>
    <div class="setlist"><p role="status" data-agent-state>正在读取接单状态…</p>
      <p data-agent-details></p><p data-agent-note hidden>暂停后任务中心最多仍可能显示在线约 45 秒，本机不会开始新任务。</p>
      <p role="status" data-agent-feedback></p></div>`
  const line = $('[data-agent-state]', panel), info = $('[data-agent-details]', panel)
  const feedback = $('[data-agent-feedback]', panel), note = $('[data-agent-note]', panel)
  const refresh = $('[data-agent-refresh]', panel), change = $('[data-agent-change]', panel)
  let busy = false, enabled = false, timer
  const draw = status => {
    enabled = status.enabled === true
    line.textContent = descriptions[status.state] || '暂时无法确认接单状态。'
    info.textContent = status.deviceId ? [
      '设备 ID：' + status.deviceId,
      status.recipes?.includes('system-info') ? '可读信息：系统平台、架构、Node 版本' : '',
      status.recipes?.includes('disk-space') ? '可读磁盘：接单服务所在卷的剩余容量' : '',
      Number.isFinite(status.lastContact) ? '最近连通：' + new Date(status.lastContact).toLocaleTimeString() : '',
    ].filter(Boolean).join(' · ') : ''
    change.hidden = !enabled && status.state !== 'paused'
    change.disabled = status.state === 'stopping'
    change.textContent = enabled ? '暂停接单' : '允许接单'
    note.hidden = !['paused', 'stopping'].includes(status.state)
  }
  const update = async toggle => {
    if (busy || !panel.isConnected) return
    clearTimeout(timer)
    busy = refresh.disabled = change.disabled = true
    if (toggle) feedback.textContent = ''
    try {
      const result = await API(url, toggle ? { method: 'POST', headers, body: JSON.stringify({ enabled: !enabled }) } : { headers })
      if (!panel.isConnected) return
      draw(result.status)
    } catch (error) {
      if (toggle) feedback.textContent = error.message || '更新接单状态失败。'
      else { line.textContent = '暂时无法读取接单状态。'; info.textContent = ''; change.hidden = true }
    } finally {
      busy = refresh.disabled = false
      if (panel.isConnected) timer = setTimeout(() => void update(false), 4000)
    }
  }
  refresh.onclick = () => void update(false)
  change.onclick = () => void update(true)
  void update(false)
}

async function renderLocalDeviceSettings(body, state, feedback = '') {
  const url = '/api/device-settings'
  const marker = { 'x-world-eye-local-settings': '1' }
  if (!state) {
    body.innerHTML = '<p class="empty" role="status">正在读取此设备的设置…</p>'
    try { state = await API(url, { headers: marker }) }
    catch (error) {
      body.innerHTML = `<p class="empty bad-text" role="status">${esc(error.message)}</p><button type="button" data-reload>重新读取</button>`
      $('[data-reload]', body).onclick = () => renderLocalDeviceSettings(body)
      return
    }
  }
  if (!body.isConnected) return
  const entries = Object.entries(state.schema)
  body.innerHTML = `<form class="panel setgroup"><div class="set-head"><h3>此设备<em>仅影响这台设备。保存后，下次打开视频时生效。</em></h3>
    <div class="set-actions"><button type="submit">保存此设备</button><button type="button" data-reload>重新读取</button></div></div>
    <div class="setlist">${entries.map(([key, field], i) => `
      <label class="setrow"><span><b>${esc(field.label)}</b><em>取值 ${field.min}–${field.max}</em></span>
        <input type="number" data-value="${i}" min="${field.min}" max="${field.max}" step="1" required value="${state.view.values[key]}" ${state.view.overrides[key] === null ? 'disabled' : ''}></label>
      <label class="setrow"><span>沿用共享默认值：${esc(field.label)}</span><input type="checkbox" data-inherit="${i}" ${state.view.overrides[key] === null ? 'checked' : ''}></label>`).join('')}
    <p role="status" data-feedback>${esc(feedback)}</p></div></form>
    <section class="panel setgroup" data-pairing></section>
    <section class="panel setgroup" data-task-agent></section>`
  void renderLocalPairing($('[data-pairing]', body))
  renderLocalTaskAgent($('[data-task-agent]', body))
  const form = $('form', body), save = $('button[type="submit"]', body), reload = $('[data-reload]', body)
  const msg = $('[data-feedback]', body)
  const bindings = entries.map(([key], i) => {
    const input = $(`[data-value="${i}"]`, body), inherit = $(`[data-inherit="${i}"]`, body)
    inherit.onchange = () => { input.disabled = inherit.checked }
    return [key, input, inherit]
  })
  reload.onclick = () => renderLocalDeviceSettings(body)
  form.onsubmit = async event => {
    event.preventDefault()
    if (save.disabled || !form.reportValidity()) return
    const patch = Object.fromEntries(bindings.map(([key, input, inherit]) => [key, inherit.checked ? null : input.valueAsNumber])
      .filter(([key, value]) => state.view.overrides[key] !== value))
    if (!Object.keys(patch).length) { msg.textContent = '设置没有变更。'; return }
    save.disabled = reload.disabled = true
    msg.textContent = '正在保存并读回…'
    try {
      const response = await fetch(url, { method: 'PATCH', headers: { ...marker, 'content-type': 'application/json',
        'if-match': '"' + state.view.rev + '"' }, body: JSON.stringify(patch) })
      const result = await response.json()
      if (response.status === 409) return renderLocalDeviceSettings(body, result, '设置已被更新。已读取最新值，请核对后重试。')
      if (!response.ok) throw new Error(result.error || '暂时无法保存。')
      return renderLocalDeviceSettings(body, result, '此设备已保存并读回。')
    } catch (error) { msg.textContent = error.message || '暂时无法保存。' }
    finally { save.disabled = reload.disabled = false }
  }
}

async function viewSettings(main) {
  const qset = new URLSearchParams(location.search).get('set')
  if (qset && !S.setFromQuery && SETTINGS.some((s) => s.id === qset)) { S.setTab = qset; S.setFromQuery = true }
  const cur = SETTINGS.find((s) => s.id === S.setTab) || SETTINGS[0]
  const items = (cur.items || []).concat(EXTRA_ITEMS[cur.id] || [])
  S.setTab = cur.id
  main.innerHTML = `<div class="page-head"><h1>设置</h1><p class="lead">一栏一件事：左边挑，右边改，保存的只是当前这一栏。</p></div>
    <div class="set-shell">
      <nav class="set-nav">${SETTINGS.map((s) => `<button data-id="${s.id}" class="${s.id === cur.id ? 'on' : ''}"><i>${s.icon}</i>${s.name}</button>`).join('')}</nav>
      <div class="set-body" id="setbody"></div>
    </div>`
  for (const b of $$('.set-nav button')) b.onclick = () => { S.setTab = b.dataset.id; viewSettings(main) }
  const body = $('#setbody', main)
  if (cur.custom === 'device-local') return renderLocalDeviceSettings(body)
  const cfg = await API('/api/config')
  if (!body.isConnected) return
  if (cur.custom === 'sources') return renderSources(body, cfg)
  if (cur.custom === 'accounts') return renderAccounts(body)
  if (cur.custom === 'feishuapp') return renderFeishuApps(body)
  if (cur.custom === 'model') return renderModel(body)
  if (cur.custom === 'hindsight') return renderHindsight(body)
  if (cur.id === 'sync') return renderDevice(body, cfg, cur)
  body.innerHTML = `<section class="panel setgroup">
      <div class="set-head"><h3>${esc(cur.name)}${cur.note ? `<em>${esc(cur.note)}</em>` : ''}</h3><div class="set-actions"><button id="ssave">保存「${esc(cur.name)}」</button><span id="smsg"></span></div></div>
      <div class="setlist">${items.filter((x) => !x.adv).map((it) => settingRow(it, cfg)).join('')}</div>
      ${items.some((x) => x.adv) ? `<details class="advset"><summary>高级参数 · ${items.filter((x) => x.adv).length} 项</summary><div class="setlist">${items.filter((x) => x.adv).map((it) => settingRow(it, cfg)).join('')}</div></details>` : ''}
    </section>`
  bindSave(body, cur.name)
  bindWindowsCheck(body)
  if (cur.id === 'qq') { body.insertAdjacentHTML('beforeend', qqLoginPanel()); bindQQLogin(body) }
}

/* 内容源：按平台分四组，一行一个。不做 13 张卡片铺满屏。 */
const SOURCE_TYPE = {
  'bilibili-search': '搜索', 'bilibili-popular': '热门', 'bilibili-recommend': '推荐',
  'bilibili-rank': '排行', 'bilibili-hot-search': '热搜', rss: 'RSS', 'github-trending': 'GitHub',
  'douyin-feed': '推荐', 'douyin-search': '搜索', 'douyin-hot': '热榜', 'douyin-hot-videos': '热视频',
}
function sourceGroup(type) {
  if (String(type).startsWith('bilibili')) return 'B站'
  if (String(type).startsWith('douyin')) return '抖音'
  if (type === 'rss') return 'RSS'
  return 'GitHub'
}

/* ── QQ 登录二维码（2026-11-07 11:58 主人：「控制台那里的QQ账号设置能不能加一个功能可以生成登录二维码」）──
 * 协议端掉登录时约每两分钟换一张码；页面从 /api/qq/qr 取，5 秒自动换最新一张。
 * 现在协议端是 SnowLuma：码由后前端截容器里的虚拟屏裁出来（NapCat 时期是读容器里的 png），
 * 面板只管轮询和按钮，不关心码从哪来。登录成功后停轮询。 */
function qqLoginPanel() {
  return `<section class="panel setgroup" id="qq-login">
    <div class="set-head"><h3>登录二维码<em>掉登录时这里直接出最新一张；弹窗挡着会自己点掉，码过期会自己刷新，登录成功自动停</em></h3>
      <div class="set-actions"><button id="qqqr-refresh">刷新</button><button id="qqqr-heal">点掉弹窗</button><button id="qqqr-restart">重新出码</button><span id="qqqr-msg"></span></div></div>
    <div id="qqqr-body" class="qqqr"><p class="empty">正在取…</p></div>
  </section>`
}
function bindQQLogin(body) {
  const box = $('#qqqr-body', body)
  const btn = $('#qqqr-refresh', body)
  const restart = $('#qqqr-restart', body)
  const msg = $('#qqqr-msg', body)
  if (!box || !btn) return
  let timer = null
  let lastMtime = 0
  const ago = (ms) => {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
    return s < 60 ? `${s} 秒前` : `${Math.floor(s / 60)} 分 ${s % 60} 秒前`
  }
  const tick = async () => {
    if (!document.body.contains(box)) { if (timer) { clearInterval(timer); timer = null } return }
    try {
      const r = await API('/api/qq/qr')
      if (!r.ok) {
        box.innerHTML = `<p class="empty bad-text">${esc(r.error || '取不到二维码')}</p><p class="mini">${esc(r.hint || '')}</p>`
        return
      }
      if (r.loggedIn) {
        box.innerHTML = `<p class="empty">已登录：${esc(r.nickname || '')} <span class="mini">${esc(String(r.userId || ''))}</span></p>`
        if (timer) { clearInterval(timer); timer = null }
        return
      }
      const fresh = r.mtime && r.mtime !== lastMtime
      lastMtime = r.mtime || lastMtime
      const stamp = r.mtime ? new Date(r.mtime).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
      box.innerHTML = `<img alt="QQ 登录二维码" style="width:240px;height:240px;image-rendering:pixelated;background:#fff;padding:8px;border-radius:10px" src="${r.image}">`
        + `<p class="mini">这张 ${esc(stamp)} 生成（${esc(ago(r.mtime || Date.now()))}）${fresh ? ' · 刚换过' : ' · 还没换'}；旧码扫不动就点「重新出码」。</p>`
        + `<p class="mini">${esc(r.hint || '')}</p>`
    } catch (e) {
      box.innerHTML = `<p class="empty bad-text">${esc(e.message || e)}</p>`
    }
  }
  btn.onclick = () => { msg.textContent = '刷新中…'; tick().then(() => { msg.textContent = '' }) }
  /* 屏幕上那个「下线通知」弹窗正好压在码上：这个按钮在容器里点掉它，再顺手刷新过期的码 */
  const heal = $('#qqqr-heal', body)
  if (heal) heal.onclick = async () => {
    heal.disabled = true
    msg.textContent = '看看屏幕上挡着什么…'
    try {
      const r = await API('/api/qq/qr/heal', { method: 'POST' })
      msg.textContent = r.hint || (r.ok ? '点过了' : (r.error || '没点动'))
      tick()
    } catch (e) { msg.textContent = e.message || '没点动' }
    finally { setTimeout(() => { heal.disabled = false }, 4000) }
  }
  if (restart) restart.onclick = async () => {
    restart.disabled = true
    msg.textContent = '重启 QQ 出码中…'
    try {
      const r = await API('/api/qq/qr', { method: 'POST' })
      msg.textContent = r.ok ? '已重启，等新码…' : (r.error || '重启失败')
      if (r.ok) setTimeout(tick, 3000)
    } catch (e) { msg.textContent = e.message || '重启失败' }
    finally { setTimeout(() => { restart.disabled = false }, 6000) }
  }
  tick()
  timer = setInterval(tick, 5000)
}

/* ── 账号登录（2026-11-01 20:2x 主人：「抖音和B站在设置栏目登录账号那个别丢了」）──
 * 一栏两行：B站 / 抖音。B站走 passport 二维码（纯 HTTP，图片是 dataURL，不落盘）；
 * 抖音走 MCP 的 login/login_poll（二维码 PNG 落在 douyin/login-qr.png，页面带时间戳防缓存）。
 * ⚠️ 抖音第一次出码要起浏览器，十几秒；按钮会变「正在起…」，别连点。 */
/* ── 飞书应用档案卷（2026-11-19 主人：「临时切换这个，在设置台里面可以随时切换」）──────
 * 切的是 ~/.config/feishu-docx/.env 里那四行：世界之眼的机器人 / 云文档同步、还有
 * dsh-feishu-docx 那个 CLI，读的都是同一份——所以一个开关管三处，不会只换半边。
 * 切之前先「探活」：token 拿不到（比如 21001 策略拒绝）就别点切，切过去窗口就哑了。 */
async function renderFeishuApps(body) {
  const [st, sw] = await Promise.all([
    API('/api/feishu-app').catch((e) => ({ ok: false, error: e.message, apps: [] })),
    API('/api/feishu-sync').catch(() => ({ ok: false })),
  ])
  const on = (k) => (sw && typeof sw[k] === 'boolean' ? sw[k] : true)
  const pill = (v) => `<span class="pill ${v ? 'ok' : 'bad'}">${v ? '开' : '关'}</span>`
  body.innerHTML = `<section class="panel setgroup">
    <div class="set-head"><h3>飞书应用<em>两个凭证各管一摊：云文档一套、聊天一套，别混</em></h3>
      <div class="set-actions"><button id="fa-reload">刷新</button><span id="fa-msg"></span></div></div>

    <div class="acct-login">
      <div class="al-card">
        <div class="al-head"><b>云文档同步</b>${pill(on('enabled'))}<span class="pill ${sw.agent?.loaded ? 'ok' : 'bad'}">常驻 ${sw.agent?.loaded ? '在' : '不在'}</span></div>
        <div class="al-meta">本地日记 / 简报 / 自我文档 / 记忆库 → 飞书知识库。<br>
        <b>烧的是上面「云文档凭证」的额度</b>：一篇整篇重写要几十到上百次接口。关掉后本地照写，云端一个请求都不发，launchd 那个常驻任务一起停。</div>
        <div class="al-row"><button class="mini-btn" id="sw-sync">${on('enabled') ? '关掉同步' : '打开同步'}</button><span class="mini" id="sw-sync-msg"></span></div>
      </div>
      <div class="al-card">
        <div class="al-head"><b>自动同步兜底</b>${pill(on('autoSync'))}</div>
        <div class="al-meta">宿主每 ${esc(String(sw.sweepMinutes || 10))} 分钟扫一遍「不是我自己写进去的」改动（bash / git / 别的工具改的）。云文档总闸关着时它也不会发请求。</div>
        <div class="al-row"><button class="mini-btn" id="sw-auto">${on('autoSync') ? '关掉' : '打开'}</button></div>
      </div>
      <div class="al-card">
        <div class="al-head"><b>思考卡</b>${pill(on('thinkingCard'))}</div>
        <div class="al-meta">门房在窗口里每做一个动作就 PATCH 一次的那张紫卡——一条长回话能打几十次接口。关掉只剩最后那张文字回复，<b>下一班生效</b>。</div>
        <div class="al-row"><button class="mini-btn" id="sw-card">${on('thinkingCard') ? '关掉' : '打开'}</button></div>
      </div>
    </div>

    <div class="acct-login">${(st.apps || []).map((a) => `<div class="al-card">
      <div class="al-head"><b>${esc(a.label)}</b>${a.isActive ? '<span class="pill ok">生效中</span>' : ''}<span class="pill">${esc(a.key)}</span></div>
      <div class="al-meta">
        <b>云文档凭证</b> <span class="mono">${esc(a.appId || '—')}</span> · secret ${esc(a.secretMask || '—')}<br>
        <span class="mini">用在哪：云文档同步（日记 / 简报 / 自我文档 / 记忆库 → 飞书知识库）＋ dsh-feishu-docx 的读和写。<b>聊天一点都不用它。</b></span><br><br>
        <b>聊天凭证</b> <span class="mono">${esc(a.botId || '—（没配就退回用云文档那套）')}</span><br>
        <span class="mini">用在哪：这个窗口收消息（长连接）＋ 发消息 ＋ 思考卡 ＋ 5 分钟保底轮询。<b>云文档不用它。</b></span>
      </div>
      <div class="al-row">
        <button class="mini-btn" data-act="probe" data-key="${esc(a.key)}">探活</button>
        <button class="mini-btn" data-act="switch" data-key="${esc(a.key)}" ${a.isActive ? 'disabled' : ''}>切到这档</button>
        <button class="mini-btn" data-act="edit" data-key="${esc(a.key)}">编辑凭证</button>
        <button class="mini-btn" data-act="rm" data-key="${esc(a.key)}" ${a.isActive ? 'disabled' : ''}>删</button>
        <span class="mini" id="fa-st-${esc(a.key)}"></span>
      </div>
      <div class="setlist" id="fa-edit-${esc(a.key)}" hidden style="padding:8px 0">
        <label class="mini">云文档 app_id <input id="fe-id-${esc(a.key)}" value="${esc(a.appId || '')}" style="width:250px"></label>
        <label class="mini">云文档 secret <input id="fe-sec-${esc(a.key)}" type="password" placeholder="留空 = 不改" style="width:250px"></label>
        <label class="mini">聊天 app_id <input id="fe-bid-${esc(a.key)}" value="${esc(a.botId || '')}" style="width:250px"></label>
        <label class="mini">聊天 secret <input id="fe-bsec-${esc(a.key)}" type="password" placeholder="留空 = 不改" style="width:250px"></label>
        <div class="al-row"><button class="mini-btn" data-act="save" data-key="${esc(a.key)}">保存</button>
          <span class="mini">正在生效的那档改完会顺手刷 .env；长连接 60 秒内自己重连。</span></div>
      </div>
      <pre class="mono mini" id="fa-log-${esc(a.key)}" style="white-space:pre-wrap;margin:6px 0 0"></pre>
    </div>`).join('')}</div>

    <details class="advset"><summary>加一档新的</summary>
      <div class="setlist" style="padding:10px 12px">
        <label class="mini">key <input id="fa-k" placeholder="alt" style="width:110px"></label>
        <label class="mini">标签 <input id="fa-label" placeholder="新号" style="width:150px"></label>
        <label class="mini">云文档 app_id <input id="fa-id" placeholder="cli_..." style="width:250px"></label>
        <label class="mini">云文档 secret <input id="fa-secret" type="password" placeholder="…" style="width:250px"></label>
        <label class="mini">聊天 app_id <input id="fa-bid" placeholder="留空=用云文档那套" style="width:250px"></label>
        <label class="mini">聊天 secret <input id="fa-bsecret" type="password" placeholder="留空=用云文档那套" style="width:250px"></label>
        <div class="al-row"><button class="mini-btn" id="fa-add">存进档案卷</button><span class="mini">存完先探活，别直接切</span></div>
      </div>
    </details>
    <p class="mini">凭证 <span class="mono">${esc(st.envFile || '')}</span> · 档案卷 <span class="mono">${esc(st.appsFile || '')}</span>（0600，切换前自动备份 .env）。现在生效的窗口 <span class="mono">${esc(st.chatId || '—')}</span>。chat_id 是按应用发的——换 app 后窗口会变，切完我会从新 app 的会话里找回来。</p>
  </section>`
  const msg = (t, bad) => { const el = $('#fa-msg', body); if (el) { el.textContent = t || ''; el.style.color = bad ? 'var(--red)' : '' } }
  $('#fa-reload', body).onclick = () => renderFeishuApps(body)
  const post = (o) => API('/api/feishu-app', { method: 'POST', body: JSON.stringify(o) })
  const postSw = (o) => API('/api/feishu-sync', { method: 'POST', body: JSON.stringify(o) })

  const swBtn = (id, patch, labelOn, labelOff) => {
    const btn = $('#' + id, body)
    if (!btn) return
    btn.onclick = async () => {
      btn.disabled = true
      try {
        const r = await postSw(patch)
        msg(r.agentErr ? ('存了，但 launchd 报错：' + r.agentErr) : '存好了', Boolean(r.agentErr))
        setTimeout(() => renderFeishuApps(body), 500)
      } catch (e) { msg(String(e.message || e), true); btn.disabled = false }
    }
  }
  swBtn('sw-sync', { enabled: !on('enabled') })
  swBtn('sw-auto', { autoSync: !on('autoSync') })
  swBtn('sw-card', { thinkingCard: !on('thinkingCard') })

  for (const btn of $$('[data-act]', body)) {
    btn.onclick = async () => {
      const key = btn.dataset.key
      const act = btn.dataset.act
      const line = $(`#fa-st-${key}`, body)
      const log = $(`#fa-log-${key}`, body)
      if (act === 'edit') {
        const box = $(`#fa-edit-${key}`, body)
        if (box) box.hidden = !box.hidden
        return
      }
      if (act === 'save') {
        btn.disabled = true
        try {
          await post({
            action: 'edit', key,
            appId: ($(`#fe-id-${key}`, body)?.value || '').trim(),
            appSecret: ($(`#fe-sec-${key}`, body)?.value || '').trim(),
            botAppId: ($(`#fe-bid-${key}`, body)?.value || '').trim(),
            botAppSecret: ($(`#fe-bsec-${key}`, body)?.value || '').trim(),
          })
          msg('凭证已存' + ($(`#fe-sec-${key}`, body)?.value ? '（云文档 secret 已更新）' : ''), false)
          setTimeout(() => renderFeishuApps(body), 600)
        } catch (e) { msg(String(e.message || e), true); btn.disabled = false }
        return
      }
      if (act === 'rm') {
        if (!confirm(`删掉「${key}」这一档？只删档案卷里的记录，.env 里生效的不动。`)) return
        btn.disabled = true
        try { await post({ action: 'rm', key }); renderFeishuApps(body) } catch (e) { msg(String(e.message || e), true); btn.disabled = false }
        return
      }
      if (act === 'switch') {
        if (!confirm(`切到「${key}」？机器人、云文档同步、dsh-feishu-docx 会一起换过去。`)) return
        btn.disabled = true; line.textContent = '切…'
        try {
          const r = await post({ action: 'switch', key })
          line.textContent = r.probe?.ok ? '切好了' : '切了，但新钥匙打不开门'
          log.textContent = JSON.stringify(r.probe || {}, null, 2).slice(0, 1200)
          if (r.chatUpdated) msg(`窗口已接到新 app：${String(r.chatUpdated.to).slice(-8)}`)
          else if (r.needChat) msg('新 app 还没有和你的会话——先给新机器人发一句话，再切/再刷新', true)
          else msg('切好了', false)
          setTimeout(() => renderFeishuApps(body), 1200)
        } catch (e) { msg(String(e.message || e), true); btn.disabled = false }
        return
      }
      btn.disabled = true; line.textContent = '探活…'
      try {
        const r = await post({ action: 'probe', key })
        line.textContent = r.ok ? '能开门' : `打不开：${r.error || ''}`
        log.textContent = (r.steps || []).map((s) => `${s.step}: ${s.code} ${s.msg}`).join('\n')
      } catch (e) { line.textContent = '探活出错'; msg(String(e.message || e), true) }
      finally { btn.disabled = false }
    }
  }
  const add = $('#fa-add', body)
  if (add) add.onclick = async () => {
    const key = $('#fa-k', body).value.trim()
    const label = $('#fa-label', body).value.trim()
    const appId = $('#fa-id', body).value.trim()
    const appSecret = $('#fa-secret', body).value.trim()
    const botAppId = $('#fa-bid', body).value.trim()
    const botAppSecret = $('#fa-bsecret', body).value.trim()
    if (!appId || !appSecret) return msg('云文档 app_id / secret 都要填', true)
    add.disabled = true
    try {
      await post({ action: 'add', key: key || undefined, label, appId, appSecret, botAppId: botAppId || undefined, botAppSecret: botAppSecret || undefined })
      renderFeishuApps(body)
    } catch (e) { msg(String(e.message || e), true); add.disabled = false }
  }
}

async function renderAccounts(body) {
  const state = await API('/api/account/login').catch((e) => ({ ok: false, error: e.message }))
  const b = state.bili || {}
  const d = state.douyin || {}
  const fmt = (t) => (t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '—')
  body.innerHTML = `<section class="panel setgroup">
    <div class="set-head"><h3>账号登录<em>和 DSH 设置页是同一份凭证，不是两套</em></h3>
      <div class="set-actions"><button id="al-reload">刷新登录态</button><span id="al-msg"></span></div></div>
    <div class="acct-login">
      <div class="al-card">
        <div class="al-head"><b>B站</b><span class="pill ${b.loggedIn ? 'ok' : 'bad'}">${b.loggedIn ? '已登录' : '没登录'}</span></div>
        <div class="al-meta">${b.loggedIn ? `uid ${esc(b.uid || '—')}` : esc(b.hint || '还没有凭证')}<br><span class="mono">${esc(b.path || '')}</span></div>
        <div class="al-row"><button class="mini-btn" id="bili-login">扫码登录 / 换号</button><span class="mini" id="bili-state"></span></div>
        <div class="al-qr" id="bili-qr"></div>
      </div>
      <div class="al-card">
        <div class="al-head"><b>抖音</b><span class="pill ${d.loggedIn ? 'ok' : 'bad'}">${d.loggedIn ? '已登录' : '没连上'}</span></div>
        <div class="al-meta">${d.loggedIn ? `${esc(d.nickname || '（昵称没取到）')} · uid ${esc(String(d.uid || '').slice(0, 12) || '—')}` : '还没有登录态；扫码后会写进世界之眼的抖音家目录'}</div>
        <div class="al-row"><button class="mini-btn" id="dy-login">扫码登录 / 换号</button><span class="mini" id="dy-state"></span></div>
        <div class="al-qr" id="dy-qr"></div>
      </div>
    </div>
    <p class="mini">B站凭证写在 ${esc(b.path || '~/.dsh/bili-duty/bili_credential.json')}（和刷B站插件同一个位置，切号后两边一起换）；抖音登录态在 ~/.dsh/world-eye/douyin。DSH 设置页「世界之眼」里的抖音扫码也还在，两边调的是同一个 MCP。</p>
  </section>`
  const msg = (t, bad) => { const el = $('#al-msg', body); if (el) { el.textContent = t || ''; el.style.color = bad ? 'var(--red)' : '' } }
  $('#al-reload', body).onclick = () => renderAccounts(body)

  /* B站：出码 → 每 2 秒 poll，最多 90 次（码约 3 分钟有效） */
  $('#bili-login', body).onclick = async () => {
    const btn = $('#bili-login', body); btn.disabled = true; btn.textContent = '出码中…'
    const st = $('#bili-state', body)
    try {
      const r = await postJSON('/api/account/login', { platform: 'bili', action: 'start' })
      if (!r.ok) throw new Error(r.error || '出不了二维码')
      $('#bili-qr', body).innerHTML = `<img alt="B站登录二维码" src="${r.image}"><span class="mini">${esc(r.note || '')}</span>`
      let tries = 0
      const timer = setInterval(async () => {
        tries += 1
        if (tries > 90) { clearInterval(timer); st.textContent = '二维码过期了，重新点一次'; btn.disabled = false; btn.textContent = '扫码登录 / 换号'; return }
        try {
          const p = await postJSON('/api/account/login', { platform: 'bili', action: 'poll', key: r.key })
          if (!p.ok && p.error) { clearInterval(timer); st.textContent = p.error; btn.disabled = false; btn.textContent = '扫码登录 / 换号'; return }
          if (p.state === 'scanned') st.textContent = '扫到了，等手机点确认'
          if (p.state === 'expired') { clearInterval(timer); st.textContent = '二维码过期了'; btn.disabled = false; btn.textContent = '扫码登录 / 换号' }
          if (p.state === 'ok') {
            clearInterval(timer)
            st.textContent = '登录成功'
            $('#bili-qr', body).innerHTML = '<p class="empty">凭证已更新。</p>'
            btn.disabled = false; btn.textContent = '扫码登录 / 换号'
            setTimeout(() => renderAccounts(body), 800)
          }
        } catch { /* 下一次再查 */ }
      }, 2000)
    } catch (e) {
      msg(`B站登录失败：${e.message}`, true)
      btn.disabled = false; btn.textContent = '扫码登录 / 换号'
    }
  }

  /* 抖音：起浏览器出码 → 每 2 秒 poll */
  $('#dy-login', body).onclick = async () => {
    const btn = $('#dy-login', body); btn.disabled = true; btn.textContent = '正在起浏览器…'
    const st = $('#dy-state', body)
    try {
      const r = await postJSON('/api/account/login', { platform: 'douyin', action: 'login' })
      if (!r.ok) throw new Error(r.error || '出不了二维码')
      if (r.loggedIn) { st.textContent = '已经登录着了'; btn.disabled = false; btn.textContent = '扫码登录 / 换号'; return }
      if (!r.qr) throw new Error(r.hint || '二维码没生成')
      $('#dy-qr', body).innerHTML = `<img alt="抖音登录二维码" src="${r.qr}"><span class="mini">手机抖音 → 我 → 右上角扫一扫</span>`
      btn.textContent = '等扫码…'
      let tries = 0
      const timer = setInterval(async () => {
        tries += 1
        if (tries > 60) { clearInterval(timer); st.textContent = '二维码过期了，重新点一次'; btn.disabled = false; btn.textContent = '扫码登录 / 换号'; return }
        try {
          const p = await postJSON('/api/account/login', { platform: 'douyin', action: 'login_poll' })
          if (p.loggedIn) {
            clearInterval(timer)
            st.textContent = `登录成功${p.nickname ? `：${p.nickname}` : ''}`
            $('#dy-qr', body).innerHTML = '<p class="empty">已登录。</p>'
            btn.disabled = false; btn.textContent = '扫码登录 / 换号'
            setTimeout(() => renderAccounts(body), 800)
          } else if (p.error) {
            clearInterval(timer); st.textContent = p.error
            btn.disabled = false; btn.textContent = '扫码登录 / 换号'
          }
        } catch { /* 下一次再查 */ }
      }, 2000)
    } catch (e) {
      msg(`抖音登录失败：${e.message}`, true)
      btn.disabled = false; btn.textContent = '扫码登录 / 换号'
    }
  }
}

async function renderSources(body, cfg) {
  const list = Array.isArray(cfg.sources) ? cfg.sources : []
  const groups = ['B站', 'RSS', 'GitHub', '抖音']
  const on = list.filter((s) => s.enabled !== false).length
  body.innerHTML = `<section class="panel setgroup">
      <div class="set-head"><h3>内容源<em>${on} / ${list.length} 开着 · 关掉一个，下一轮扫描就不再抓它</em></h3>
        <div class="set-actions"><button id="ssave">保存内容源</button><span id="smsg"></span></div></div>
      ${groups.map((g) => {
        const rows = list.map((s, i) => ({ s, i })).filter((x) => sourceGroup(x.s.type) === g)
        if (!rows.length) return ''
        return `<div class="src-group"><div class="subhead">${g}</div>${rows.map(({ s, i }) => `
          <div class="src-row">
            <div class="src-name"><b>${esc(s.id)}</b><span>${esc(SOURCE_TYPE[s.type] || s.type)}${s.keywords?.length ? ` · ${esc(s.keywords.join('、'))}` : ''}</span></div>
            <label class="src-limit">每轮 <input type="number" min="0" max="100" data-k="sources.${i}.limit" data-type="num" value="${Number(s.limit) || 0}"> 条</label>
            <input type="checkbox" data-k="sources.${i}.enabled" data-type="bool" ${s.enabled !== false ? 'checked' : ''} title="启用">
          </div>`).join('')}</div>`
      }).join('')}
    </section>`
  bindSave(body, '内容源')
}

async function renderModel(body) {
  body.innerHTML = '<div class="loading">读桌面模型页…</div>'
  const m = await API('/api/models')
  if (!m.sourceOk) { body.innerHTML = `<div class="empty">读不到模型页：${esc(m.sourceError || '')}</div>`; return }
  // 2026-11-03 22:5x：下拉框里以前写「provider · model」，两列并排时后半截全被截成
  // 「DeepSeek 官方 · DeepSeek…」，看不出选的哪一支。改成只写模型名，provider 放 title。
  const optionTags = m.options.map((o) => `<option value="${esc(o.provider)}||${esc(o.model)}" title="${esc(o.label)}">${esc(o.modelLabel || o.model)}</option>`).join('')
  const findOpt = (val) => m.options.find((o) => `${o.provider}||${o.model}` === val)

  /* 2026-11-30 14:5x 主人：「控制台要显示当前每个渠道的模型指针指的是哪个模型」
   *                    「切换指针回到主力或者指针切到备选…还是会报错顺延」
   *                    「加上上下移动模型的功能」。
   * 一行一个候选：◎ = 把指针挪到它（不钉死，起不来照样顺延）；▲▼ = 调降级顺序。 */
  const rowHtml = (k, role, i, isPtr) => `<div class="mc-row${isPtr ? ' is-pointer' : ''}" data-k="${k}" data-i="${i}">
      <span class="mc-role">${esc(role || '')}</span>
      <select class="mc-model">${optionTags}</select>
      <select class="mc-effort"></select>
      <button class="mc-pin${isPtr ? ' on' : ''}" title="${isPtr ? '指针就指着这个模型' : '把指针挪到这个模型：下一班/下一轮从它起，报错照样顺延'}">◎</button>
      <button class="mc-up" title="上移一位（主力恒在第一格）">▲</button>
      <button class="mc-down" title="下移一位">▼</button>
      <button class="mc-del" title="删掉这个">×</button>
    </div>`

  /* 2026-11-13 00:2x 主人：「QQ 也能像上面的醒来，门房加候选模型。控制台模型设置里面。」
   * 以前 QQ 卡只有一支、没有降级链；现在三张卡同构：[0] 主力 + 后面最多 2 个降级，
   * QQ 那一班起手就退（模型配置没被接受）时由 door-attendant 换下一个重起。 */
  // 2026-11-24 00:5x 主人：「上限调成5个」。上限由后端 MAX_MODEL_CANDIDATES 给（m.maxCandidates），
  // 前端不再写死 3 —— 两处各写一个数，改一处忘一处就是下一次的「点了没反应」。
  const MAXC = Number(m.maxCandidates) || 3
  const card = (k) => {
    const info = m[k]
    const list = (info.candidates && info.candidates.length) ? info.candidates : (info.selection ? [info.selection] : [])
    // 2026-11-30 14:5x：把「指针现在指着哪个模型」写成名字，不再只说「在降级第 2 个」。
    const pi = Number(info.pointerIndex) || 0
    const ptr = info.pointer || info.selection
    const ptrName = ptr ? (ptr.modelLabel || ptr.model) : '未配'
    const probeAt = Number(info.primaryProbeAt) || 0
    const probeLabel = pi > 0 && probeAt ? (probeAt <= Date.now() ? '下一轮回探主力' : `回探主力：${new Date(probeAt).toLocaleTimeString('zh-CN', { hour12: false })} 后`) : ''
    return `<div class="model-card" data-card="${k}">
      <div class="mc-head"><b>${esc(info.label)}</b><span class="mc-ptr-line">指针 → 第 ${pi + 1} 个 · ${esc(ptrName)}${pi > 0 ? '（主力顺延中）' : ''}</span></div>
      <div class="mc-ptr-sub">${ptr ? esc(`${ptr.provider} / ${ptr.model}${ptr.reasoningEffort ? ` · 思考 ${ptr.reasoningEffort}` : ''}`) : '还没配候选模型'}</div>
      <div class="mc-list">${list.map((_, i) => rowHtml(k, i === 0 ? '主力' : `降级 ${i + 1}`, i, i === pi)).join('')}</div>
      <button class="mc-add" data-k="${k}">＋ 加一个下位模型</button>
      ${probeLabel ? `<div class="mc-cand-hint">${esc(probeLabel)}</div>` : ''}
    </div>`
  }

  body.innerHTML = `<section class="panel setgroup"><div class="set-head"><h3>模型<em>从桌面模型页读到 ${m.options.length} 个选项</em></h3><div class="set-actions"><button id="msave">保存模型</button><span id="mmsg"></span></div></div>
      <div class="model-grid">${card('wake')}${card('door')}${card('qq')}</div></section>`

  const fillEfforts = (row, keep) => {
    const opt = findOpt($('.mc-model', row).value)
    const effEl = $('.mc-effort', row)
    const prev = keep !== undefined ? keep : (effEl.dataset.prev || '')
    const efforts = [...(opt?.efforts || [])]
    // 2026-11-03 22:5x 主人：「主力没法改思考程度」。除了后端补兜底档位，
    // 这里也要保住「已经存着但不在列表里」的档位——旧代码直接显示成「默认」，
    // 一按保存就把 max 丢了。
    if (prev && !efforts.includes(prev)) efforts.push(prev)
    effEl.innerHTML = '<option value="">默认</option>' + efforts.map((e) => `<option value="${esc(e)}">${esc(e)}</option>`).join('')
    effEl.value = efforts.includes(prev) ? prev : ''
    effEl.disabled = !efforts.length
  }
  const seedRow = (row, cand) => {
    if (!cand) return
    const sel = $('.mc-model', row)
    const val = `${cand.provider}||${cand.model}`
    if ([...sel.options].some((o) => o.value === val)) sel.value = val
    fillEfforts(row, cand.reasoningEffort || '')
  }
  const syncAdd = (k) => {
    const btn = $(`.mc-add[data-k="${k}"]`, body)
    if (!btn) return
    const n = $$(`.mc-row[data-k="${k}"]`, body).length
    btn.disabled = n >= MAXC
    // 满了就写「已满 5/5」：以前只是变淡，主人点着没反应还以为是坏了。
    btn.textContent = n >= MAXC ? `已满 ${n}/${MAXC}` : `＋ 加一个下位模型（${n}/${MAXC}）`
    btn.title = n >= MAXC ? '降级链已经排满，删一个才能再加' : '再加一个降级模型'
  }
  // 删掉中间一行后，剩下的要重新排「主力 / 降级 2」，否则标签跟顺序对不上。
  const relabel = (k) => {
    $$(`.mc-row[data-k="${k}"]`, body).forEach((r, i) => {
      r.dataset.i = String(i)
      const el = $('.mc-role', r)
      if (el) el.textContent = i === 0 ? '主力' : `降级 ${i + 1}`
    })
  }
  /* 2026-11-30 14:5x：指针和上下移都先存一遍当前 DOM，再按 **模型 identity** 动手 ——
   * 不按格子号，去重/改选择之后也不会指错行。 */
  const rowSel = (row) => {
    const [provider, model] = $('.mc-model', row).value.split('||')
    const item = { provider, model }
    const eff = $('.mc-effort', row).value
    if (eff) item.reasoningEffort = eff
    return item
  }
  const saveKind = (k) => postJSON('/api/models', {
    kind: k,
    candidates: $$(`.mc-row[data-k="${k}"]`, body).map(rowSel),
  })
  const actOnRow = async (row, payload, okText) => {
    const msg = $('#mmsg')
    const k = row.dataset.k
    if (msg) msg.textContent = '处理中…'
    const saved = await saveKind(k)
    if (!saved.ok) { if (msg) msg.textContent = saved.error || '保存失败'; return }
    const r = await postJSON('/api/models', { kind: k, ...payload })
    if (!r.ok) { if (msg) msg.textContent = r.error || '没成功'; return }
    await renderModel(body)
    const m2 = $('#mmsg')
    if (m2) { m2.textContent = okText; setTimeout(() => { m2.textContent = '' }, 4500) }
  }
  const bindRow = (row) => {
    $('.mc-model', row).onchange = () => fillEfforts(row, '')
    $('.mc-pin', row).onclick = () => {
      if (row.classList.contains('is-pointer')) return
      actOnRow(row, { action: 'pointer', selection: rowSel(row) }, '指针已挪过去，下一班生效（报错照样顺延）')
    }
    $('.mc-up', row).onclick = () => actOnRow(row, { action: 'move', selection: rowSel(row), dir: -1 }, '已上移')
    $('.mc-down', row).onclick = () => actOnRow(row, { action: 'move', selection: rowSel(row), dir: 1 }, '已下移')
    $('.mc-del', row).onclick = () => {
      const k = row.dataset.k
      if ($$(`.mc-row[data-k="${k}"]`, body).length <= 1) return
      row.remove()
      relabel(k)
      syncAdd(k)
    }
  }

  for (const k of ['wake', 'door', 'qq']) {
    const info = m[k]
    const list = (info.candidates && info.candidates.length) ? info.candidates : (info.selection ? [info.selection] : [])
    $$(`.mc-row[data-k="${k}"]`, body).forEach((row, i) => { seedRow(row, list[i]); bindRow(row) })
    syncAdd(k)
    const addBtn = $(`.mc-add[data-k="${k}"]`, body)
    if (!addBtn) continue
    addBtn.onclick = () => {
      if ($$(`.mc-row[data-k="${k}"]`, body).length >= MAXC) return
      const holder = document.createElement('div')
      const n = $$(`.mc-row[data-k="${k}"]`, body).length
      holder.innerHTML = rowHtml(k, `降级 ${n + 1}`, n, false)
      const row = holder.firstElementChild
      $('.mc-list', $(`.model-card[data-card="${k}"]`, body)).appendChild(row)
      fillEfforts(row, '')
      bindRow(row)
      syncAdd(k)
    }
  }

  $('#msave').onclick = async () => {
    const msg = $('#mmsg')
    msg.textContent = '保存中…'
    for (const k of ['wake', 'door', 'qq']) {
      const r = await saveKind(k)
      if (!r.ok) { msg.textContent = r.error || '保存失败'; return }
    }
    // 保存会保留指针（按模型 identity），所以这里重读一次，页面上的「指针 →」才是刚存的。
    await renderModel(body)
    const m2 = $('#mmsg')
    if (m2) { m2.textContent = '已保存，下一轮 / 下一班生效'; setTimeout(() => { m2.textContent = '' }, 5000) }
  }
}

async function renderHindsight(body) {
  const h = await API('/api/hindsight')
  body.innerHTML = `<section class="panel setgroup"><div class="set-head"><h3>Hindsight<em>纯本地 HTTP，不花模型钱</em></h3><div class="set-actions"><button id="hsync">现在同步一次</button><span id="hmsg"></span></div></div>
      <div class="kv">
        <div><span>已同步记录</span><b>${h.records}</b></div>
        <div><span>本地记录</span><b>${h.localRecords}</b></div>
        <div><span>待同步</span><b>${Math.max(0, h.localRecords - h.records)}</b></div>
        <div><span>上次写入</span><b>${h.lastSync ? rel(h.lastSync) : '还没'}</b></div>
      </div>
      <div class="hrow"><span>bank</span><code>${esc(h.bank)}</code></div>
      <div class="hrow"><span>API</span><code>${esc(h.apiUrl)}</code></div>
      <p class="lead">改参数在 DSH 设置页 → Hindsight；这里只在数对不上时手动补一次。</p>
      <pre id="hout" class="logbox" hidden></pre>
    </section>`
  $('#hsync').onclick = async () => {
    const msg = $('#hmsg'), out = $('#hout')
    msg.textContent = '同步中…'
    out.hidden = false
    out.textContent = ''
    const r = await postJSON('/api/hindsight', {})
    msg.textContent = r.ok ? '同步完成' : '同步没跑完'
    out.textContent = r.out || '（没有输出）'
    if (r.ok) setTimeout(() => { msg.textContent = '' }, 5000)
  }
}


/* ── 文档：飞书知识库（2026-11-01 19:1x 主人：运行手册/内容/调研…也要在控制台一份份看） ── */
let docsState = { group: '全部', q: '', editing: null }
async function viewDocs(main) {
  const r = await API('/api/docs')
  if (!(r.docs || []).length) {
    main.innerHTML = `<div class="page-head"><h1>文档</h1><p class="lead">本地文档优先，找不到本地源才读飞书云端。</p></div>
      <div class="empty">${esc(r.error || '没有拉到文档')}</div>`
    return
  }
  docsState.cache = r.docs
  const groups = ['全部', ...(r.groups || []).map((g) => g.name)]
  const count = (g) => (g === '全部' ? r.docs.length : (r.groups || []).find((x) => x.name === g)?.count || 0)
  const localN = r.docs.filter((d) => d.local).length
  const list = (g) => r.docs.filter((d) => (docsState.q ? (d.title || '').toLowerCase().includes(docsState.q.toLowerCase()) : true))
    .filter((d) => g === '全部' || d.group === g)
  const renderList = () => {
    const arr = list(docsState.group)
    const body = $('#docbody')
    /* 2026-11-11 18:2x（门房班）主人：「文档页面的搜索框无法打字输入中文或者英文」。
     * 以前每敲一个字就把整个 #docbody 的 innerHTML 重写一遍 —— 输入框自己被换掉，
     * 焦点丢、中文输入法的 composition 也被打断，表现就是「打不了字」。
     * 现在输入框只建一次，之后只换列表和「N 篇」，打字不再被自己打断。 */
    let q = body.querySelector('#docq')
    if (!q) {
      body.innerHTML = `<div class="doc-tools"><input id="docq" placeholder="搜标题…" value="${esc(docsState.q)}"><span class="mini" id="docn">${arr.length} 篇</span></div>
        <div class="doc-list" id="doclist"></div>`
      q = $('#docq')
      q.oninput = (e) => { docsState.q = e.target.value.trim(); renderList() }
    } else if (q.value !== docsState.q) {
      q.value = docsState.q
    }
    const n = body.querySelector('#docn'); if (n) n.textContent = arr.length + ' 篇'
    const listEl = body.querySelector('#doclist')
    if (!listEl) return
    listEl.innerHTML = arr.length ? arr.map((d) => `
        <button class="doc-item" data-token="${esc(d.objToken || d.nodeToken)}">
          <span class="doc-t">${esc(d.title)}</span>
          <span class="doc-g">${d.local ? '<b class="doc-local">本地</b>' : '云端'} · ${esc(d.group)}</span>
        </button>`).join('') : '<div class="empty">这个分区没有匹配的文档。</div>'
    for (const b of $$('.doc-item', listEl)) b.onclick = () => openDoc(b.dataset.token)
  }
  const showDoc = (d) => {
    const body = $('#docbody')
    docsState.cur = d
    const isLocal = d.source === 'local'
    body.innerHTML = `<button class="backbtn" id="docback">← 回列表</button>
      <div class="doc-head"><h2 class="doc-h">${esc(d.title)}</h2>
        <div class="doc-acts">${isLocal ? `<button class="mini-btn" id="docedit">编辑</button>` : ''}
        ${d.url ? `<a class="doc-open" href="${esc(d.url)}" target="_blank" rel="noreferrer">飞书打开 ↗</a>` : ''}</div></div>
      <div class="doc-meta">${isLocal ? `<b class="doc-local">本地</b> ${esc(d.path || '')}` : '云端（只读）'} · ${d.chars} 字${isLocal && d.at ? ` · 改于 ${new Date(d.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}` : ''} · ${esc(d.group)}</div>
      ${isLocal ? '<div class="doc-hint">改的是本地文件，留 .bak-console-* 备份；飞书那份等下一次同步推上去。</div>' : ''}
      <div class="md doc-text" id="doctext">${mdToHtml(d.text || '')}</div>`
    $('#docback').onclick = () => { docsState.editing = null; renderList() }
    const ed = $('#docedit')
    if (ed) ed.onclick = () => {
      body.innerHTML = `<button class="backbtn" id="docback">← 回列表</button>
        <div class="doc-head"><h2 class="doc-h">${esc(d.title)}</h2><div class="doc-acts">
          <button class="mini-btn" id="docsave">保存</button><button class="mini-btn" id="doccancel">取消</button>
          <span id="docmsg" class="mini"></span></div></div>
        <textarea id="docta" class="self-editor" spellcheck="false">${esc(d.text || '')}</textarea>`
      $('#docback').onclick = () => { renderList() }
      $('#doccancel').onclick = () => showDoc(d)
      $('#docsave').onclick = async () => {
        const msg = $('#docmsg')
        msg.textContent = '保存中…'
        const x = await fetch('/api/doc/save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: d.objToken || d.nodeToken, text: $('#docta').value }) })
        const rr = await x.json().catch(() => ({ ok: false, error: `HTTP ${x.status}` }))
        if (!rr.ok) { msg.textContent = rr.error || '保存失败'; return }
        await openDoc(d.objToken || d.nodeToken)
        const m2 = $('#docmsg'); if (m2) m2.textContent = rr.unchanged ? '没有改动' : `已保存到 ${rr.path}`
        setTimeout(() => { const m = $('#docmsg'); if (m) m.textContent = '' }, 6000)
      }
    }
  }
  const openDoc = async (token, cloud = false) => {
    const body = $('#docbody')
    body.innerHTML = '<div class="loading">读文档…</div>'
    const d = await API(`/api/doc?token=${encodeURIComponent(token)}${cloud ? '&cloud=1' : ''}`)
    if (!d.ok) {
      body.innerHTML = `<button class="backbtn" id="docback">← 回列表</button><div class="empty">${esc(d.error || '读不到这篇')}</div>`
      $('#docback').onclick = () => renderList()
      return
    }
    showDoc(d)
  }
  main.innerHTML = `<div class="page-head"><h1>文档</h1><p class="lead">本地有源就直接读本地（快、能改）；没有本地源的才读飞书云端。${localN} 篇本地 / ${r.docs.length - localN} 篇云端。</p>
    <div class="self-tools"><button id="docrefresh">刷新列表</button><span class="mini">${r.docs.length} 篇 · ${(r.groups || []).length} 个分区</span></div></div>
    <div class="set-shell">
      <nav class="set-nav" id="docnav">${groups.map((g) => `<button data-g="${esc(g)}" class="${docsState.group === g ? 'on' : ''}"><i>·</i>${esc(g)} <span class="mini">${count(g)}</span></button>`).join('')}</nav>
      <article class="paper" id="docbody"></article>
    </div>`
  for (const b of $$('#docnav button')) b.onclick = () => { docsState.group = b.dataset.g; docsState.q = ''; renderList(); for (const x of $$('#docnav button')) x.classList.toggle('on', x === b) }
  $('#docrefresh').onclick = async () => { await API('/api/docs?refresh=1'); viewDocs(main) }
  renderList()
}

/* ── 记忆库：Hindsight 知识页（2026-11-01 19:1x 主人：记忆大脑下面加一个记忆库） ── */
let kbState = { q: '', folder: '全部', limit: 60, search: null, loading: false }
async function viewKb(main) {
  const openPage = async (id) => {
    const body = $('#kbbody')
    body.innerHTML = '<div class="loading">读记忆页…</div>'
    const p = await API(`/api/kb/page?id=${encodeURIComponent(id)}`)
    if (!p.ok) { body.innerHTML = `<div class="empty">${esc(p.error || '读不到')}</div>`; return }
    body.innerHTML = `<button class="backbtn" id="kbback">← 回列表</button>
      <h2 class="doc-h">${esc(p.name || id)}</h2>
      <div class="doc-meta">${esc(p.day || (p.timestamp || '').slice(0, 10))} · ${(p.markdown || p.body || '').length} 字 · 记忆库</div>
      ${p.fallback ? `<div class="kb-note">${p.local ? '这一页由本地记录按天合并，' : '这篇在 Hindsight 里还没合成正文，'}下面是当天写进记忆库的 ${p.localCount} 条原件。</div>` : ''}
      <div class="md doc-text">${mdToHtml(p.markdown || p.body || '')}</div>`
    const b = $('#kbback'); if (b) b.onclick = () => { kbState.search = null; renderKb() }
  }
  const renderKb = async () => {
    const body = $('#kbbody')
    let pages = []
    if (kbState.search) pages = kbState.search
    else {
      const t = await API('/api/kb/tree')
      kbState.tree = t
      if (!t.ok) { body.innerHTML = `<div class="empty">${esc(t.error || '记忆库服务没连上')}</div>`; return }
      pages = (t.pages || []).filter((p) => kbState.folder === '全部' || p.group === kbState.folder)
    }
    const shown = pages.slice(0, kbState.limit)
    body.innerHTML = `<div class="doc-tools"><input id="kbq2" placeholder="搜记忆库（语义 + 关键词）…" value="${esc(kbState.q)}"><span class="mini">${pages.length} 篇</span></div>
      <div class="kb-list">${shown.length ? shown.map((p) => `
        <button class="kb-item" data-id="${esc(p.id)}">
          <span class="kb-n">${esc(p.name)}</span>
          <span class="kb-d">${esc(((p.group === '每日记忆' && !p.local ? '' : (p.description || '')) || p.snippet || '').replace(/\s+/g, ' ').slice(0, 160))}</span>
          <span class="kb-t">${esc((p.day || p.timestamp || p.source_query || '').slice(0, 10))}${p.group ? ` · ${esc(p.group)}` : ''}</span>
        </button>`).join('') : '<div class="empty">没有匹配的记忆页。</div>'}</div>
      ${pages.length > shown.length ? `<div class="kb-more"><button id="kbmore">再加载 ${Math.min(60, pages.length - shown.length)} 篇</button></div>` : ''}`
    const q = $('#kbq2')
    q.oninput = () => { kbState.q = q.value.trim() }
    q.onkeydown = async (e) => {
      if (e.key !== 'Enter') return
      const kw = q.value.trim()
      if (!kw) { kbState.search = null; kbState.limit = 60; return renderKb() }
      body.innerHTML = '<div class="loading">搜…</div>'
      const sr = await API(`/api/kb/search?q=${encodeURIComponent(kw)}`)
      if (!sr.ok) { body.innerHTML = `<div class="empty">${esc(sr.error || '搜不了')}</div>`; return }
      kbState.search = (sr.results || []).map((x) => ({ id: x.id, name: x.name, snippet: x.snippet, description: x.snippet, group: x.group || '', timestamp: x.timestamp || '' }))
      kbState.limit = 60
      renderKb()
    }
    for (const b of $$('.kb-item', body)) b.onclick = () => openPage(b.dataset.id)
    const more = $('#kbmore'); if (more) more.onclick = () => { kbState.limit += 60; renderKb() }
  }
  const t = await API('/api/kb/tree')
  kbState.tree = t
  const groups = ['全部', '知识页', '每日记忆', '虚拟世界', '其他']
  const gcount = (g) => g === '全部' ? (t.pages || []).length : (t.pages || []).filter((p) => p.group === g).length
  const sourceNote = t.legacy === false
    ? '这里浏览 Hindsight 的知识文档和小屋生活日志。当前共享记忆请到「记忆大脑」或「检索」。'
    : '这里浏览 Hindsight 的知识页、本地每日记忆和小屋生活日志。回车可以搜索。'
  main.innerHTML = `<div class="page-head"><h1>记忆库</h1><p class="lead">${sourceNote}</p>
    <div class="self-tools"><button id="kbrefresh">刷新</button><span class="mini">${t.ok ? `${(t.pages || []).length} 篇 · ${(t.folders || []).length} 个分类` : esc(t.error || '')}</span></div></div>
    <div class="set-shell">
      <nav class="set-nav" id="kbnav">${groups.map((g) => `<button data-g="${esc(g)}" class="${kbState.folder === g ? 'on' : ''}"><i>·</i>${esc(g)} <span class="mini">${gcount(g)}</span></button>`).join('')}</nav>
      <article class="paper" id="kbbody"></article>
    </div>`
  for (const b of $$('#kbnav button')) b.onclick = () => {
    kbState.folder = b.dataset.g; kbState.search = null; kbState.q = ''; kbState.limit = 60
    for (const x of $$('#kbnav button')) x.classList.toggle('on', x === b)
    renderKb()
  }
  $('#kbrefresh').onclick = async () => { await API('/api/kb/tree?refresh=1'); kbState.search = null; kbState.limit = 60; viewKb(main) }
  await renderKb()
}


/* ── 心情（2026-11-01 19:0x 主人：心情变化日志也要放进控制台）─────
 * 只读 state/mood.json 的 history。上面折线是每一次 eye_feel 的落点，
 * 下面一条一条是原话 + 为什么。不在这里改心情：那得我自己说。 */
const MOOD_COLOR = (v) => (v >= 75 ? '#7ed88a' : v >= 60 ? '#57d9d0' : v >= 45 ? '#ffc65c' : v >= 30 ? '#ff9f6b' : '#ff7b7b')
/* 六条通道的固定顺序（和 lib/mood.mjs 的 CHANNELS 一致）。缺的补 0 —— 雷达图得有六个轴，
 * 不能只画「现在不为 0 的那几条」。 */
const MOOD_CH = [['anger', '火'], ['hurt', '伤'], ['amusement', '乐'], ['awkward', '窘'], ['interest', '趣'], ['tired', '乏']]
const MOOD_CH_LABEL = Object.fromEntries(MOOD_CH)
const moodChannelsAll = (list) => {
  const m = new Map((list || []).map((c) => [c.key || c.label, Number(c.value) || 0]))
  return MOOD_CH.map(([key, label]) => ({ key, label, value: Math.max(0, Math.min(1, m.get(key) ?? m.get(label) ?? 0)) }))
}
/* 六轴雷达：一条边一个维度，网格三层。纯 SVG，不引库。 */
function moodRadar(channels) {
  const chs = moodChannelsAll(channels)
  const C = 120, R = 82
  const pt = (i, v) => {
    const a = (Math.PI / 3) * i - Math.PI / 2
    return [C + Math.cos(a) * R * v, C + Math.sin(a) * R * v]
  }
  const poly = (v) => chs.map((_, i) => pt(i, v).map((x) => x.toFixed(1)).join(',')).join(' ')
  const rings = [1 / 3, 2 / 3, 1].map((v) => `<polygon points="${poly(v)}" class="mr-ring"/>`).join('')
  const spokes = chs.map((_, i) => { const [x, y] = pt(i, 1); return `<line x1="${C}" y1="${C}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" class="mr-axis"/>` }).join('')
  const data = chs.map((c, i) => pt(i, c.value).map((x) => x.toFixed(1)).join(',')).join(' ')
  const dots = chs.map((c, i) => { const [x, y] = pt(i, c.value); return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.4" class="mr-dot"/>` }).join('')
  const labels = chs.map((c, i) => {
    const [x, y] = pt(i, 1.27)
    return `<text x="${x.toFixed(1)}" y="${(y + 3).toFixed(1)}" class="mr-lab${c.value > 0 ? ' on' : ''}">${c.label}</text>`
  }).join('')
  return `<svg class="mood-radar" viewBox="0 0 240 240" role="img" aria-label="心情六维通道">
    ${rings}${spokes}<polygon points="${data}" class="mr-data"/>${dots}${labels}
  </svg>`
}
let moodRangeDays = 7

async function viewMood(main) {
  const d = await API(`/api/mood?days=${moodRangeDays}`)
  const now = d.now || {}
  const rows = (d.rows || []).slice().reverse()
  const all = d.rows || []
  const svg = moodSparkline(all)
  main.innerHTML = `
    <div class="page-head"><h1>心情</h1><p class="lead">每次 eye_feel 写一句，数值由词量出来。这里是它怎么变的 —— 不在这儿改，改也得我自己说。</p></div>
    <section class="mood-now">
      <div class="mood-big" style="color:${MOOD_COLOR(Number(now.value) || 0)}">
        <b>${now.value == null ? '—' : Number(now.value).toFixed(1)}</b><span>${esc(now.mood || '没写')}</span>
      </div>
      <div class="mood-meta">
        ${now.at ? `记于 ${new Date(now.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}（${rel(now.at)}）` : '还没写过'}
        · 共 ${d.total} 条历史
        ${d.stats?.count ? ` · 这段 ${d.stats.count} 次：低 ${d.stats.min} / 高 ${d.stats.max} / 平均 ${d.stats.avg}` : ''}
      </div>
      <div class="revtabs" id="mood-tabs">
        ${[[1, '24 小时'], [7, '7 天'], [30, '30 天'], [0, '全部']].map(([n, t]) =>
          `<button data-n="${n}" class="${Number(moodRangeDays) === n ? 'on' : ''}">${t}</button>`).join('')}
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><h3>六维通道</h3><span class="mini">劲头 ${now.arousal ?? '—'}${now.channel ? ` · 主通道 ${MOOD_CH_LABEL[now.channel] || esc(now.channel)}` : ''}</span></div>
      <div class="radar-wrap">
        ${moodRadar(now.channels)}
        <div class="channels">
          ${moodChannelsAll(now.channels).map((c) => `
            <div class="ch"><span class="ch-name">${esc(c.label)}</span><div class="bar"><i style="width:${Math.round(c.value * 100)}%"></i></div><b>${c.value.toFixed(2)}</b></div>`).join('')}
        </div>
      </div>
      ${now.why ? `<div class="mini" style="margin-top:10px">最近一次：「${esc(now.why)}」${now.who ? ` · ${esc(now.who)}` : ''}</div>` : ''}
      <div class="mini" style="margin-top:6px">火 90 分钟散 / 伤 3 小时 / 乐 25 分钟 / 窘 45 分钟 / 趣 1 小时 / 乏 4 小时。半衰期写死在代码里，配置改不动。</div>
    </section>
    <section class="panel mood-panel">
      <div class="panel-head"><h3>曲线</h3><span class="mini">${svg ? `${all.length} 个点 · 点一个看那句为什么` : '这段还没有记录'}</span></div>
      ${svg || '<div class="empty">这段还没有心情记录。</div>'}
    </section>
    <section class="panel">
      <div class="panel-head"><h3>一条一条</h3><span class="mini">${rows.length} 条 · 新的在上面</span></div>
      <div class="mood-list">
        ${rows.length ? rows.map((r) => `
          <div class="mood-row">
            <div class="mood-time">${new Date(r.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</div>
            <div class="mood-val" style="color:${MOOD_COLOR(r.value)}">${r.value.toFixed(1)}</div>
            <div class="mood-word">${esc(r.mood || '—')}${r.strength ? `<i>劲 ${r.strength}</i>` : ''}${r.channel ? `<i>${({ anger: '火', hurt: '伤', amusement: '乐', awkward: '窘', interest: '趣', tired: '乏' })[r.channel] || esc(r.channel)}</i>` : ''}${r.auto ? '<i class="auto">自动</i>' : ''}</div>
            <div class="mood-note">${esc(r.note || '（没写为什么）')}${r.delta ? `<span class="delta ${r.delta > 0 ? 'up' : 'down'}">${r.delta > 0 ? '+' : ''}${r.delta}</span>` : ''}</div>
          </div>`).join('') : '<div class="empty">这段还没有记录。</div>'}
      </div>
    </section>`
  for (const b of $$('#mood-tabs button')) b.onclick = () => {
    moodRangeDays = Number(b.dataset.n)
    viewMood(main)
  }
  for (const p of $$('.mood-dot', main)) p.onclick = () => {
    const t = p.dataset.tip
    const tip = $('#moodtip') || (() => { const el = document.createElement('div'); el.id = 'moodtip'; document.body.appendChild(el); return el })()
    tip.textContent = t
    tip.classList.add('show')
    clearTimeout(tip._t); tip._t = setTimeout(() => tip.classList.remove('show'), 6000)
  }
}

/* 折线：x = 时间（首尾对齐），y = 心情值。每天第一个/最后一个点用粗线连起来，
 * 单次记录的点小而淡 —— 不然一天几十次 eye_feel 会糊成一片。 */
function moodSparkline(rows) {
  if (!rows.length) return ''
  const W = 1000, H = 240, PAD = 28
  const t0 = Date.parse(rows[0].at), t1 = Date.parse(rows[rows.length - 1].at)
  const span = Math.max(1, t1 - t0)
  const x = (ts) => PAD + ((ts - t0) / span) * (W - PAD * 2)
  const y = (v) => PAD + (1 - Math.max(0, Math.min(100, v)) / 100) * (H - PAD * 2)
  const line = rows.map((r, i) => `${i ? 'L' : 'M'}${x(Date.parse(r.at)).toFixed(1)},${y(r.value).toFixed(1)}`).join(' ')
  const area = `${line} L${x(t1).toFixed(1)},${H - PAD} L${PAD},${H - PAD} Z`
  const dots = rows.map((r) => {
    const tip = `${new Date(r.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} · ${r.value.toFixed(1)} · ${r.mood || ''}${r.note ? `\n${r.note}` : ''}`
    const r0 = r.value >= 60 ? 3.4 : 2.8
    return `<circle class="mood-dot" data-tip="${esc(tip)}" cx="${x(Date.parse(r.at)).toFixed(1)}" cy="${y(r.value).toFixed(1)}" r="${r0}" fill="${MOOD_COLOR(r.value)}" />`
  }).join('')
  const grid = [25, 50, 75].map((v) => `<line x1="${PAD}" x2="${W - PAD}" y1="${y(v)}" y2="${y(v)}" class="mood-grid" /><text x="6" y="${y(v) + 4}" class="mood-axis">${v}</text>`).join('')
  return `<svg class="mood-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="心情曲线">
    ${grid}<path d="${area}" class="mood-area" /><path d="${line}" class="mood-line" />${dots}</svg>`
}


/* ── 人格：核心文件可读可改（2026-11-01 19:1x 主人要的） ─────────────── */
/* 2026-11-02 19:3x 主人：「人格系统的汇报呢」——
 * 顶上这块不是装饰：链 / 指纹 / 提示词体积 / 心情 / 长势都是现读文件，不手填。 */
function personaReportHTML(p) {
  if (!p || !p.ok) return ''
  const n = (v) => Number(v || 0).toLocaleString('zh-CN')
  const id = p.identity || {}
  const pr = p.prompts || {}
  const b = p.budget || {}
  const coreGuide = Number(b.review?.at) || 10000
  const coreStep = Number(b.review?.step) || 2000
  const coreOver = Number(b.core) >= coreGuide
  const ch = p.mood?.channels || []
  const chTxt = ch.length ? ch.slice(0, 3).map((c) => `${c.label} ${c.value.toFixed(2)}`).join(' · ') : '六条通道都平'
  const g = p.growth
  const dial = g?.dials ? `话量 ${g.dials.verbosity.toFixed(2)} · 玩笑 ${g.dials.humor.toFixed(2)} · 情绪 ${g.dials.emotionRate.toFixed(2)} · 主动 ${g.dials.initiative.toFixed(2)}` : ''
  const sf = p.self || {}
  return `<section class="panel pr-panel">
    <div class="panel-head"><h3>人格系统 · 汇报</h3><span class="mini">现读文件，不是手填</span></div>
    <div class="pr-grid">
      <div class="pr-item"><span>连续性</span><b>#${n(id.seq)} · 链${id.chainOk ? '完整' : '断了'} ${n(id.chainRows)} 条</b><i>人格 ${esc(id.charter || '—')} · 记忆 ${n(id.records)} 条</i></div>
      <div class="pr-item"><span>核心人格</span><b>${n(b.core)} / ${n(coreGuide)} 字</b><i>${coreOver ? `已过 ${n(coreGuide)} 字，下次开局提自查；之后每 +${n(coreStep)} 再提` : `到 ${n(coreGuide)} 字提自查；之后每 +${n(coreStep)} 再提`}</i></div>
      <div class="pr-item"><span>在岸注入</span><b>${n(pr.doorTotal)} 字</b><i>core ${n(pr.core)} + 在岸 ${n(pr.door)} + 语气 ${n(pr.style)} + 人格 ${n(pr.persona)}</i></div>
      <div class="pr-item"><span>出海注入</span><b>${n(pr.wakeTotal)} 字</b><i>core ${n(pr.core)} + 出海守则 ${n(pr.wake)} + 人格 ${n(pr.persona)}</i></div>
      <div class="pr-item"><span>心情</span><b>${esc(p.mood?.mood || '没写')} ${p.mood?.value ?? '—'}</b><i>${esc(chTxt)} · 劲头 ${p.mood?.arousal ?? '—'}</i></div>
      <div class="pr-item"><span>长势</span><b>${esc(g?.stageLabel || '—')} · ${n(g?.turns)} 轮</b><i>${esc(dial || '还没结算')}</i></div>
    </div>
    <div class="pr-self">自我文件：identity ${n(sf.identity)} · anchor ${n(sf.anchor)} · style ${n(sf.style)} · voice ${n(sf.voice)} · goals ${n(sf.goals)} · privacy ${n(sf.privacy)} 字</div>
    <div class="pr-note">正文在左边：<b>整份读</b>是三份合订（我是谁 + 人格锚点 + 每轮卡），<b>每轮人格卡</b>就是每轮拼进在岸 / 出海提示词的那一份，只读。开局静默验链和指纹，不上嘴；改人格调 <code>identity.mjs accept</code> 记账，只量不拦。</div>
  </section>`
}

async function viewSelf(main) {
  const [r, persona] = await Promise.all([
    API('/api/self'),
    API('/api/persona').catch(() => ({ ok: false })),
  ])
  if (!r.files.length) { main.innerHTML = '<div class="empty">没有读到 self/ 下的文件。</div>'; return }
  const nfmt = (v) => Number(v || 0).toLocaleString('zh-CN')
  /* 2026-11-02 19:5x 主人：「核心人格的 7000 多字在哪里看……也要能看」。
   * 汇报里的两个数后面各挂一篇只读正文：整份读 = identity + anchor + 每轮卡；另一篇只给卡。 */
  const nav = [
    ...r.files,
    { id: '__card', label: persona?.prompts?.persona ? `每轮人格卡 · ${nfmt(persona.prompts.persona)} 字` : '每轮人格卡', readonly: true },
    { id: '__full', label: persona?.budget?.core ? `整份读 · ${nfmt(persona.budget.core)} 字` : '整份读', readonly: true },
  ]
  const cur = nav.find((f) => f.id === S.selfFile) || nav[0]
  S.selfFile = cur.id
  const readonly = Boolean(cur.readonly)
  if (readonly) S.selfEditing = false
  if (new URLSearchParams(location.search).get('edit') === '1' && !S.selfEditApplied) { S.selfEditing = true; S.selfEditApplied = true }
  const editing = !!S.selfEditing && !readonly
  main.innerHTML = `<div class="page-head"><h1>人格</h1><p class="lead">只放核心人格：我是谁、锚点、说话风格、语气样本、口味、隐私红线。改完保存，下一班在岸 / 出海开局会在记忆卡片顶上看到这条变更。目标 / 待办 / 问题 / 能力已经挪到「文档 › 自我文档」。</p>
    <div class="self-tools">
      <button id="selfedit" ${editing || readonly ? 'hidden' : ''}>编辑这篇</button>
      <button id="selfsave" ${editing ? '' : 'hidden'}>保存</button>
      <button id="selfcancel" ${editing ? '' : 'hidden'}>取消</button>
      <span id="selfmsg"></span>
    </div></div>
    ${personaReportHTML(persona)}
    <div class="set-shell">
      <nav class="set-nav">${nav.map((f) => `<button data-id="${f.id}" class="${f.id === cur.id ? 'on' : ''}"><i>·</i>${esc(f.label)}</button>`).join('')}</nav>
      <article class="paper" id="selfbody"><div class="loading">读…</div></article>
    </div>`
  for (const b of $$('.set-nav button')) b.onclick = () => {
    if (editing && !confirm('这篇还没保存，换过去会丢掉改动。要走吗？')) return
    S.selfFile = b.dataset.id
    S.selfEditing = false
    viewSelf(main)
  }
  if (readonly) {
    const full = S.personaFull?.ok ? S.personaFull : await API('/api/persona/full').catch(() => null)
    if (full?.ok) S.personaFull = full
    const body = $('#selfbody')
    if (!full?.ok) { body.innerHTML = '<span class="empty">读不到人格正文。</span>'; return }
    if (cur.id === '__card') {
      const p = full.parts.find((x) => x.id === 'persona') || {}
      body.innerHTML = `<div class="self-meta">只读 · 每轮注入 ${nfmt(p.raw)} 字（去空白 ${nfmt(p.chars)}）· ${esc(p.path || '')}</div>${mdToHtml(p.text || '')}`
    } else {
      body.innerHTML = `<div class="self-meta">只读合订 · ${nfmt(full.total)} 字（去空白口径，和顶上汇报同一把尺；含空白 ${nfmt(full.totalRaw)} 字）</div>` +
        full.parts.map((p) => `<section class="persona-part"><h2>${esc(p.label)}</h2><div class="self-meta">${nfmt(p.chars)} 字（去空白）· ${esc(p.path)}</div><p class="self-hint">${esc(p.note)}</p>${mdToHtml(p.text)}</section>`).join('<hr>')
    }
    return
  }
  const d = await API(`/api/self?file=${encodeURIComponent(cur.id)}`)
  const f = d.file || {}
  const body = $('#selfbody')
  if (editing) {
    body.innerHTML = `<textarea id="selftext" class="self-editor" spellcheck="false">${esc(f.text)}</textarea>
      <div class="self-hint">保存前会留一份 .bak-console-* 备份；这一改会记进控制台变更日志，下一班开局能看到。</div>`
  } else {
    body.innerHTML = f.text
      ? `<div class="self-meta">${esc(f.path)} · ${f.text.length} 字</div>${mdToHtml(f.text)}`
      : `<span class="empty">${esc(cur.label)} 还没写过。</span>`
  }
  $('#selfedit').onclick = () => { S.selfEditing = true; viewSelf(main) }
  $('#selfcancel').onclick = () => { S.selfEditing = false; viewSelf(main) }
  $('#selfsave').onclick = async () => {
    const msg = $('#selfmsg')
    msg.textContent = '保存中…'
    const text = $('#selftext').value
    const rr = await postJSON('/api/self', { file: cur.id, text })
    if (!rr.ok) { msg.textContent = rr.error || '保存失败'; return }
    S.selfEditing = false
    await viewSelf(main)
    $('#selfmsg').textContent = rr.unchanged ? '没有改动' : `已保存 ${cur.label}，下一班开局会看到`
    setTimeout(() => { const m = $('#selfmsg'); if (m) m.textContent = '' }, 5000)
  }
  if (S.selfMsg) { $('#selfmsg').textContent = S.selfMsg; S.selfMsg = '' }
}


/* ── 审核台（2026-11-01 20:0x 主人：一条一条的卡片，编辑 / 删除 / 发送 / 一键全发 / 历史懒加载）─
 * 发送不是前端假装：POST /api/review/send → server spawn scripts/review-send.mjs
 * → 真走 lib/core.mjs 的 publishComment（脱敏/圈地/可见性回查都在里面）→ 状态写回队列 → 卡片刷新。
 * 充电用户（priority>0）服务端排最前，卡片金色边 + 「💛 充电用户 · 优先回」角标。 */
const REV_LABEL = { pending: '待审', approved: '已通过', sending: '发送中', sent: '已发', rejected: '已驳回', deleted: '已删除', failed: '失败', moved: '已移走' }
let revTimer = null
let revIO = null
function stopReview() {
  if (revTimer) { clearInterval(revTimer); revTimer = null }
  if (revIO) { try { revIO.disconnect() } catch { /* ignore */ } revIO = null }
}

function revToast(text, bad) {
  let el = $('#revtoast')
  if (!el) { el = document.createElement('div'); el.id = 'revtoast'; document.body.appendChild(el) }
  el.textContent = text
  el.className = bad ? 'bad' : ''
  clearTimeout(el._t)
  el._t = setTimeout(() => el.remove(), 3200)
}

async function revPost(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))
  if (!r.ok && j.ok !== false) j.ok = false
  return j
}

function revCardHTML(x) {
  const editing = S.reviewEditId === x.id
  const st = x.status || 'pending'
  const canAct = st === 'pending' || st === 'failed' || st === 'approved'
  const tags = (x.tags || []).map((t) => `<span class="rtag ${esc(t.k)}">${esc(t.t)}</span>`).join('')
  const bili = x.platform === 'douyin'
    ? (x.ref ? `<a href="https://www.douyin.com/video/${esc(x.ref)}" target="_blank" rel="noreferrer">抖音 ${esc(x.ref)}</a>` : '抖音')
    : (x.bvid ? `<a href="https://www.bilibili.com/video/${esc(x.bvid)}" target="_blank" rel="noreferrer">${esc(x.bvid)}</a>` : '')
  const replyLink = x.kind === 'reply' && x.bvid && x.replyTo
    ? ` · <a href="https://www.bilibili.com/video/${esc(x.bvid)}#reply${esc(x.replyTo)}" target="_blank" rel="noreferrer">看原评论</a>` : ''
  const sentLink = x.bvid && x.sentRpid
    ? ` · <a href="https://www.bilibili.com/video/${esc(x.bvid)}#reply${esc(x.sentRpid)}" target="_blank" rel="noreferrer">我发的那条</a>` : ''
  const who = x.kind === 'reply' ? `→ ${esc(x.targetAuthor || '（作者没取到）')}` : '新楼'
  const quote = x.targetText
    ? `<p class="rev-quote">${esc(x.targetText)}</p>`
    : (x.kind === 'reply' && (st === 'pending' || st === 'failed') ? '<p class="rev-quote rev-missing">⚠️ 原话没取到 —— 先别发，等我补上他那句</p>' : '')
  return `<article class="revcard ${esc(st)} ${x.priority ? 'charge' : ''}" data-id="${esc(x.id)}">
    ${x.priority && st === 'pending' ? '<div class="rev-ribbon">💛 充电用户 · 优先回</div>' : ''}
    <div class="rev-head">
      <b>${esc(x.id)}</b>
      <span class="rev-kind">${x.kind === 'reply' ? '楼中楼' : '一级评论'}</span>
      <span class="rev-status ${esc(st)}">${esc(REV_LABEL[st] || st)}</span>
      <span class="rev-who">${who}</span>
      <span class="rev-time">${esc(fmtDay(x.at))} ${esc(rel(x.at))}</span>
    </div>
    ${tags ? `<div class="rev-tags">${tags}</div>` : ''}
    ${bili ? `<div class="rev-meta">${bili}${replyLink}${sentLink}${x.notify ? ' · 带 @' : ''}${x.sticker && x.sticker !== 'none' ? ` · 配图 ${esc(x.sticker)}` : ''}</div>` : ''}
    ${quote}
    ${editing
      ? `<textarea class="rev-edit" data-edit="${esc(x.id)}" spellcheck="false">${esc(x.text)}</textarea><div class="rev-count" data-count="${esc(x.id)}">${x.text.length} / 900</div>`
      : `<p class="rev-text">${esc(x.text)}</p>`}
    ${x.error ? `<p class="rev-error">${esc(x.error)}</p>` : ''}
    ${st === 'sent' ? `<p class="rev-ok">已发出${x.sentRpid ? ` · rpid ${esc(x.sentRpid)}` : ''}${x.sentAt ? ` · ${esc(fmtDay(x.sentAt))} ${esc(rel(x.sentAt))}` : ''}</p>` : ''}
    ${st === 'approved' ? `<p class="rev-ok">已通过审核 · 还没发；点「发送」才真发到平台</p>` : ''}
    ${st === 'rejected' ? `<p class="rev-error">已驳回，不会发；要改主意点「恢复待审」</p>` : ''}
    <div class="rev-foot">
      ${editing
        ? `<button data-act="save" data-id="${esc(x.id)}" class="primary">保存修改</button><button data-act="cancel" data-id="${esc(x.id)}">取消</button>`
        : `${canAct ? `<button data-act="edit" data-id="${esc(x.id)}">编辑</button>` : ''}
           ${st === 'pending' || st === 'failed' ? `<button data-act="approve" data-id="${esc(x.id)}">通过</button>` : ''}
           ${st === 'approved' ? `<button data-act="reject" data-id="${esc(x.id)}">驳回</button>` : ''}
           ${canAct ? `<button data-act="delete" data-id="${esc(x.id)}">删除</button>` : ''}
           ${canAct ? `<button data-act="send" data-id="${esc(x.id)}" class="primary">发送</button>` : ''}
           ${st === 'deleted' || st === 'rejected' ? `<button data-act="restore" data-id="${esc(x.id)}">恢复待审</button>` : ''}`}
    </div>
  </article>`
}

async function viewReview(main) {
  stopReview()
  S.reviewFilter = ['pending', 'approved', 'rejected', 'sent', 'failed', 'deleted', 'all'].includes(S.reviewFilter) ? S.reviewFilter : 'pending'
  S.reviewItems = []
  S.reviewOffset = 0
  S.reviewHasMore = true
  S.reviewEditId = ''
  S.reviewQ = ''
  let counts = {}
  let total = 0
  let loading = false

  main.innerHTML = `<div class="page-head rev-page-head">
      <div><h1>审核台</h1><p class="lead">一条一张卡：改正文、通过或驳回、删掉不发的；「通过」只是记下你审过，点「发送」才真发到平台（发完回查可见性）。充电用户排最前面。</p></div>
      <div class="rev-actions">
        <span class="rev-round-box"><input id="rev-round-n" type="number" min="1" max="20" value="5" title="这一轮抓几条回复"><span>条</span>
        <button id="rev-round">抓一轮评论回复</button></span>
        <button id="rev-refresh">刷新</button>
        <button id="rev-sendall" class="primary">一键全部发送</button>
      </div>
    </div>
    <div class="daybar rev-bar">
      <div class="tabs" id="rtabs"></div>
      <input id="revq" placeholder="搜编号 / 作者 / 正文" value="">
    </div>
    <div id="revjob"></div>
    <div class="revlist" id="revlist"><div class="loading">…</div></div>
    <div id="revmore" class="rev-more"></div>`

  const sum = () => Object.values(counts).reduce((a, b) => a + (Number(b) || 0), 0)

  const renderTabs = () => {
    const tabs = [
      ['pending', `待审 ${counts.pending || 0}`],
      ['approved', `已通过 ${counts.approved || 0}`],
      ['rejected', `已驳回 ${counts.rejected || 0}`],
      ['sent', `已发历史 ${counts.sent || 0}`],
      ['failed', `失败 ${counts.failed || 0}`],
      ['deleted', `已删除 ${counts.deleted || 0}`],
      ['all', `全部 ${sum()}`],
    ]
    const box = $('#rtabs')
    if (!box) return
    box.innerHTML = tabs.map(([k, label]) => `<button data-k="${k}" class="${k === S.reviewFilter ? 'on' : ''}">${label}</button>`).join('')
    for (const b of $$('#rtabs button')) b.onclick = () => { S.reviewFilter = b.dataset.k; S.reviewEditId = ''; loadPage(true) }
  }

  const renderJob = (job) => {
    const el = $('#revjob')
    if (!el) return
    if (!job) { el.innerHTML = ''; return }
    const pct = job.total ? Math.round((job.done / job.total) * 100) : 0
    const last = job.items && job.items.length ? job.items[job.items.length - 1] : null
    el.innerHTML = `<div class="rev-job ${job.running ? 'live' : ''}">
      <div class="rev-job-top"><b>${job.running ? '发送中' : '发完了'}</b> · ${job.done || 0}/${job.total || 0} · 成功 ${job.sent || 0} · 失败 ${job.failed || 0}${job.error ? ` · <span class="bad">${esc(job.error)}</span>` : ''}</div>
      <div class="rev-job-bar"><i style="width:${pct}%"></i></div>
      ${last ? `<div class="rev-job-last">${esc(last.id)} ${last.ok ? `✓ ${esc(last.rpid || '')}` : `✗ ${esc(last.error || '失败')}`}</div>` : ''}
    </div>`
  }

  const renderList = () => {
    const el = $('#revlist')
    if (!el) return
    if (!S.reviewItems.length) {
      el.innerHTML = `<div class="empty">${S.reviewQ ? '没搜到。' : '这一栏没有。'}</div>`
      $('#revmore').innerHTML = ''
      return
    }
    let html = ''
    if (S.reviewFilter === 'pending' && S.reviewItems[0].priority) html += '<div class="rev-group">💛 充电用户 · 优先回</div>'
    html += S.reviewItems.map(revCardHTML).join('')
    el.innerHTML = html
    const more = $('#revmore')
    more.innerHTML = S.reviewHasMore
      ? `<button data-act="more">加载更多（还有 ${Math.max(0, total - S.reviewItems.length)} 条）</button>`
      : (total > 20 ? '<span>到底了</span>' : '')
    if (S.reviewHasMore) observeMore()
  }

  function observeMore() {
    if (revIO) { try { revIO.disconnect() } catch { /* ignore */ } revIO = null }
    const el = $('#revmore')
    if (!el || !('IntersectionObserver' in window)) return
    revIO = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && S.reviewHasMore && !loading) loadPage(false)
    }, { root: main, rootMargin: '320px' })
    revIO.observe(el)
  }

  async function loadPage(reset) {
    if (loading) return
    loading = true
    try {
      if (reset) { S.reviewOffset = 0; S.reviewItems = []; S.reviewHasMore = true }
      const q = new URLSearchParams({ filter: S.reviewFilter, offset: String(S.reviewOffset), limit: '40', q: S.reviewQ || '' })
      const r = await API(`/api/review?${q}`)
      counts = r.counts || {}
      total = r.total || 0
      S.reviewItems = reset ? (r.items || []) : [...S.reviewItems, ...(r.items || [])]
      S.reviewOffset = S.reviewItems.length
      S.reviewHasMore = Boolean(r.hasMore)
      renderTabs()
      renderList()
    } catch (e) {
      $('#revlist').innerHTML = `<div class="empty">读不到审核队列：${esc(e.message || e)}</div>`
    } finally {
      loading = false
    }
  }

  const rerenderCard = (id) => {
    const item = S.reviewItems.find((x) => x.id === id)
    const el = main.querySelector(`.revcard[data-id="${id}"]`)
    if (!item || !el) { renderList(); return }
    el.outerHTML = revCardHTML(item)
    const ta = main.querySelector(`textarea[data-edit="${id}"]`)
    if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length) }
  }

  async function watchJob() {
    stopReview()
    const tick = async () => {
      try {
        const r = await API('/api/review/job')
        renderJob(r.job)
        if (!r.job || !r.job.running) {
          if (revTimer) { clearInterval(revTimer); revTimer = null }
          await loadPage(true)
          renderJob(r.job)
          const failedIds = (r.job?.items || []).filter((i) => !i.ok).map((i) => i.id)
          if (r.job && (r.job.sent || r.job.failed)) {
            revToast(failedIds.length
              ? `发完：成功 ${r.job.sent}、失败 ${r.job.failed}（${failedIds.join('、')}）`
              : `发出 ${r.job.sent} 条，回查过了`, failedIds.length > 0)
          }
        }
      } catch { /* 下一拍再试 */ }
    }
    await tick()
    revTimer = setInterval(tick, 1200)
  }

  $('#revlist').onclick = async (e) => {
    const btn = e.target.closest('button[data-act]')
    if (!btn) return
    const id = btn.dataset.id
    const act = btn.dataset.act
    const item = S.reviewItems.find((x) => x.id === id)
    if (!item) return
    if (act === 'edit') {
      S.reviewEditId = id
      rerenderCard(id)
      return
    }
    if (act === 'cancel') {
      S.reviewEditId = ''
      rerenderCard(id)
      return
    }
    if (act === 'save') {
      const ta = main.querySelector(`textarea[data-edit="${id}"]`)
      const text = String(ta?.value || '').trim()
      if (!text) return revToast('正文不能是空的', true)
      if (text.length > 900) return revToast(`太长了：${text.length} / 900`, true)
      const r = await revPost('/api/review/edit', { id, text })
      if (!r.ok) return revToast(r.error || '没保存上', true)
      Object.assign(item, r.item)
      S.reviewEditId = ''
      rerenderCard(id)
      revToast(`${id} 改好了`)
      return
    }
    if (act === 'approve') {
      const r = await revPost('/api/review/approve', { id })
      if (!r.ok) return revToast(r.error || '没通过', true)
      revToast(`${id} 已通过；要发还得点「发送」`)
      await loadPage(true)
      return
    }
    if (act === 'reject') {
      if (!confirm(`驳回 ${id}？\n\n只是标记不发（还会留在「已驳回」里，能恢复），不会删 B站 上的东西。`)) return
      const r = await revPost('/api/review/reject', { id })
      if (!r.ok) return revToast(r.error || '没驳回', true)
      revToast(`${id} 已驳回，不会发`)
      await loadPage(true)
      return
    }
    if (act === 'delete') {
      if (!confirm(`从审核台删掉 ${id}？\n\n不是删 B站 上的评论，只是不再出现在待审里（「全部」里还找得到，能恢复）。`)) return
      const r = await revPost('/api/review/delete', { id })
      if (!r.ok) return revToast(r.error || '没删成', true)
      revToast(`${id} 从待审里删掉了`)
      await loadPage(true)
      return
    }
    if (act === 'restore') {
      const r = await revPost('/api/review/restore', { id })
      if (!r.ok) return revToast(r.error || '没恢复成', true)
      revToast(`${id} 回到待审`)
      await loadPage(true)
      return
    }
    if (act === 'send') {
      const where = item.platform === 'douyin' ? '抖音' : `B站 ${item.bvid}`
      if (!confirm(`现在把 ${id} 真发到 ${where}？\n\n${item.text.slice(0, 90)}${item.text.length > 90 ? '…' : ''}`)) return
      const r = await revPost('/api/review/send', { ids: [id] })
      if (!r.ok) return revToast(r.error || '没发成', true)
      renderJob(r.job)
      watchJob()
      return
    }
  }

  $('#revmore').onclick = (e) => {
    if (e.target.closest('button[data-act="more"]')) loadPage(false)
  }

  $('#rev-refresh').onclick = () => loadPage(true)

  /* 手动抓一轮评论回复：后台起一个 headless 我，挑 N 条写待审稿；主人点的，可以越过每日回复额度。 */
  $('#rev-round').onclick = async () => {
    const n = Math.max(1, Math.min(20, Number($('#rev-round-n').value) || 5))
    if (!confirm(`现在让后台跑一轮：抓 ${n} 条评论回复，写成待审稿？\n\n只进审核台、不直接发；这一轮可以越过每日回复额度。跑完刷新就能看到新稿。`)) return
    const r = await revPost('/api/review/round', { limit: n })
    if (!r.ok) return revToast(r.error || '没起来', true)
    revToast(`已起一轮（pid ${r.pid}）：抓 ${n} 条，几分钟后刷新看新稿`)
  }

  $('#rev-sendall').onclick = async () => {
    const n = Number(counts.pending || 0)
    if (!n) return revToast('没有待审的')
    if (!confirm(`把待审的 ${n} 条全部发到平台？\n\n会一条一条发、每条发完回查可见性；失败的会留在卡片上，不会假装发成功。\n「已通过」的不会被这个按钮带上，要发得在卡片上单独点。`)) return
    const r = await revPost('/api/review/send', { all: true })
    if (!r.ok) return revToast(r.error || '没发成', true)
    renderJob(r.job)
    watchJob()
  }

  let qTimer = null
  $('#revq').oninput = (e) => {
    clearTimeout(qTimer)
    qTimer = setTimeout(() => { S.reviewQ = e.target.value.trim(); loadPage(true) }, 300)
  }

  await loadPage(true)
  // 别的标签页刚点过发送：进来也接着看进度
  try {
    const r = await API('/api/review/job')
    if (r && r.job && r.job.running) { renderJob(r.job); watchJob() }
  } catch { /* 不挡页面 */ }
}
/* ══ B站 / 抖音（2026-11-01 19:5x 主人：拆成两个栏目，别合并进「账号」）══════════
 * 每页自己一份快照 +「刷过的视频」。30 秒刷一次（服务端 60 秒缓存，?force=1 立刻重拉）。
 * 充电榜：官方 rank 只回前几名，lib/account-stats.mjs 再拉 pay 明细合并成全量。 */
let biliTimer = null
let douyinTimer = null
function stopBili() { if (biliTimer) { clearInterval(biliTimer); biliTimer = null } }
function stopDouyin() { if (douyinTimer) { clearInterval(douyinTimer); douyinTimer = null } }
const fmtNum = (n) => (n == null ? '—' : Math.abs(n) >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(n))
const pic = (u) => (u ? `/api/img?u=${encodeURIComponent(u)}` : '')
const acctStat = (k, v, sub = '') => `<div class="acct-stat"><span>${esc(k)}</span><b>${v == null ? '—' : esc(String(v))}</b>${sub ? `<em>${esc(sub)}</em>` : ''}</div>`

function videoCard(v, platform) {
  const url = v.url || '#'
  if (!v.ok) return `<a class="vid-card bad" href="${esc(url)}" target="_blank" rel="noreferrer"><span class="vc-err">拉不到数据</span><b>${esc(v.bvid || v.awemeId || '')}</b></a>`
  const st = v.stat || {}
  const meta = platform === 'bili'
    ? `${fmtNum(st.view)} 播放 · ${fmtNum(st.like)} 赞 · ${fmtNum(st.coin)} 币`
    : `${st.digg == null ? '—' : st.digg} 赞 · ${st.comment == null ? '—' : st.comment} 评论`
  return `<a class="vid-card" href="${esc(url)}" target="_blank" rel="noreferrer">
    <div class="vc-cover">${v.cover ? `<img loading="lazy" referrerpolicy="no-referrer" src="${pic(v.cover)}" alt="">` : '<span>没有封面</span>'}</div>
    <div class="vc-body"><b>${esc(v.title || v.awemeId || v.bvid || '')}</b><span>${esc(meta)}</span><em>${esc(String(v.published || '').slice(0, 10))}</em></div>
  </a>`
}

/* ── 「刷过的视频」：卡片 + 封面 + 分页（2026-11-01 20:14 主人要的）──────────
 * ① 一页固定 24 条，翻页；② 封面**只在翻到那一页时现取**（服务端 /api/watch/covers
 * 也不落盘，进程退出就没了）；③ 筛选/搜索是纯前端，翻页跟着筛选结果走。
 * 页面 30 秒自己重绘一次：这里只保留页码/筛选/搜索三个数，不缓存任何图片。 */
const DY_KIND = { reply: '回评论', feed: '刷推荐', search: '搜索', video: '看详情', comments: '抓评论',
  like: '点赞', comment: '评论', watch: '看片', login: '登录', myPosts: '作品', my_posts: '作品',
  share: '转发', chat: '私信', dm: '私信', publish: '投稿', thumb: '截图' }
const WATCH_PER_PAGE = 24
function watchStore(platform) {
  if (!S.watch) S.watch = {}
  if (!S.watch[platform]) S.watch[platform] = { page: 1, filter: 'all', q: '' }
  return S.watch[platform]
}
function watchFiltered(w, platform) {
  const st = watchStore(platform)
  const kw = String(st.q || '').trim().toLowerCase()
  return ((w && w.items) || []).filter((it) => {
    const status = String(it.status || '')
    const okF = st.filter === 'all'
      || (st.filter === 'seen' && /看过/.test(status))
      || (st.filter === 'skip' && /跳过/.test(status))
    const text = `${it.title || ''} ${it.author || ''} ${it.ref || ''} ${it.note || ''}`.toLowerCase()
    return okF && (!kw || text.includes(kw))
  })
}
function watchSummary(w, list) {
  if (!w) return ''
  const items = list || watchFiltered(w, 'bilibili')
  const st = watchStore(w.platform === 'douyin' ? 'douyin' : 'bilibili')
  const total = w.total ?? (w.items || []).length
  const seen = items.filter((x) => /汐看过|看过/.test(String(x.status || ''))).length
  const skipped = items.filter((x) => /跳过/.test(String(x.status || ''))).length
  const pages = Math.max(1, Math.ceil(items.length / WATCH_PER_PAGE))
  return `共 ${total} 条 · 筛出 ${items.length}（看过 ${seen} · 跳过 ${skipped}）· 第 ${Math.min(st.page, pages)} / ${pages} 页${w.watched ? ` · 自己账本 ${w.watched} 条` : ''}`
}
function watchCard(it, platform) {
  const status = /跳过/.test(String(it.status || '')) ? 'skip' : 'seen'
  const date = String(it.day || it.at || '').slice(0, 10)
  /* note 可能是老表那条长状态（「汐看过（自己挑的 · 字幕+评论）」）—— 别在卡片里再念一遍 */
  const extra = String(it.note || '').replace(/^汐看过.*$/, '').trim()
  return `<a class="watch-card" href="${esc(it.url || '#')}" target="_blank" rel="noreferrer" data-ref="${esc(it.ref || '')}">
    <div class="wc-cover" data-cover="${esc(it.ref || '')}"${it.gone ? ' data-gone="1"' : ''}><span class="wc-ph">${it.gone ? '已删' : '▷'}</span></div>
    <div class="wc-body">
      <b>${esc(it.title || it.ref || '')}</b>
      <span>${esc(it.author || '—')} · ${esc(date)}</span>
      <em><i class="pill ${status === 'skip' ? 'idle' : 'ok'}">${status === 'skip' ? '跳过' : '看过'}</i>${extra ? `<u>${esc(extra)}</u>` : ''}</em>
    </div>
  </a>`
}
function watchSection(w, platform) {
  const st = watchStore(platform)
  const list = watchFiltered(w, platform)
  const pages = Math.max(1, Math.ceil(list.length / WATCH_PER_PAGE))
  if (st.page > pages) st.page = pages
  const pageItems = list.slice((st.page - 1) * WATCH_PER_PAGE, st.page * WATCH_PER_PAGE)
  const names = platform === 'douyin' ? ['全部', '看过', '跳过'] : ['全部', '看过', '跳过']
  return `<section class="panel" data-watch="${platform}">
    <div class="panel-head"><h3>刷过的视频</h3><span class="mini">${watchSummary(w, list)}</span></div>
    <div class="watch-filter">
      ${names.map((n, i) => `<button data-f="${['all', 'seen', 'skip'][i]}" class="${st.filter === ['all', 'seen', 'skip'][i] ? 'on' : ''}">${n}</button>`).join('')}
      <input id="watch-q" placeholder="搜标题 / UP / BV" value="${esc(st.q || '')}" />
    </div>
    ${pageItems.length ? `<div class="watch-grid">${pageItems.map((x) => watchCard(x, platform)).join('')}</div>`
      : `<p class="empty">${w && w.ok === false ? `读不到记录：${esc(w.error || '')}` : (list.length ? '这一页没有东西。' : '还没有记录。')}</p>`}
    ${pages > 1 ? `<div class="pager">
      <button data-pg="first" ${st.page <= 1 ? 'disabled' : ''}>«</button>
      <button data-pg="prev" ${st.page <= 1 ? 'disabled' : ''}>上一页</button>
      <span>${st.page} / ${pages}</span>
      <button data-pg="next" ${st.page >= pages ? 'disabled' : ''}>下一页</button>
      <button data-pg="last" ${st.page >= pages ? 'disabled' : ''}>»</button>
    </div>` : ''}
  </section>`
}
/* 封面：只拿当前这一页的 ref 去问，回来塞进 <img>；不预抓、不存 localStorage。 */
async function fillWatchCovers(root, platform, list) {
  const items = list.slice(0, WATCH_PER_PAGE)
  const refs = items.map((x) => String(x.ref || '')).filter(Boolean)
  if (!refs.length) return
  let covers = {}
  try {
    const r = await API(`/api/watch/covers?platform=${platform}&refs=${encodeURIComponent(refs.join(','))}`)
    covers = r.covers || {}
  } catch { return }
  for (const it of items) {
    const ref = String(it.ref || '')
    const url = covers[ref]
    if (!url) continue
    const el = root.querySelector(`[data-cover="${cssEsc(ref)}"]`)
    if (!el) continue
    const img = document.createElement('img')
    img.loading = 'lazy'
    img.referrerPolicy = 'no-referrer'
    img.alt = ''
    img.src = pic(url)
    el.innerHTML = ''
    el.appendChild(img)
  }
}
const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'))
/* 重绘一块「刷过的视频」：筛选/翻页都走这里，不重新请求整页数据。 */
function repaintWatch(body, w, platform) {
  const old = body.querySelector(`[data-watch="${platform}"]`)
  if (!old) return
  const tmp = document.createElement('div')
  tmp.innerHTML = watchSection(w, platform)
  const fresh = tmp.firstElementChild
  old.replaceWith(fresh)
  bindWatch(body, w, platform)
  const list = watchFiltered(w, platform)
  fillWatchCovers(fresh, platform, list.slice((watchStore(platform).page - 1) * WATCH_PER_PAGE))
}
function bindWatch(body, w, platform) {
  const sec = body.querySelector(`[data-watch="${platform}"]`)
  if (!sec) return
  const st = watchStore(platform)
  const list = watchFiltered(w, platform)
  for (const btn of sec.querySelectorAll('.watch-filter button')) {
    btn.onclick = () => { st.filter = btn.dataset.f; st.page = 1; repaintWatch(body, w, platform) }
  }
  const q = sec.querySelector('#watch-q')
  if (q) {
    let timer = null
    q.oninput = () => {
      clearTimeout(timer)
      timer = setTimeout(() => { st.q = q.value; st.page = 1; repaintWatch(body, w, platform) }, 220)
    }
  }
  for (const btn of sec.querySelectorAll('.pager button')) {
    btn.onclick = () => {
      const pages = Math.max(1, Math.ceil(list.length / WATCH_PER_PAGE))
      if (btn.dataset.pg === 'first') st.page = 1
      else if (btn.dataset.pg === 'prev') st.page = Math.max(1, st.page - 1)
      else if (btn.dataset.pg === 'next') st.page = Math.min(pages, st.page + 1)
      else st.page = pages
      repaintWatch(body, w, platform)
      sec.scrollIntoView({ block: 'nearest' })
    }
  }
  fillWatchCovers(sec, platform, list.slice((st.page - 1) * WATCH_PER_PAGE))
}

async function viewBili(body) {
  const draw = async (force = false) => {
    let a
    try { a = await API(`/api/account/bili${force ? '?force=1&days=90&limit=1000' : ''}`) } catch (e) {
      body.innerHTML = `<div class="empty">读不到 B站 数据：${esc(e.message)}</div>`; return
    }
    const b = a.bili || {}
    const ok = b.ok && b.login
    const p = b.profile || {}
    const st = b.stats || {}
    const ch = b.chargers || {}
    const chList = ch.list || []
    const mo = ch.monthly || {}
    const moList = mo.list || []
    const rm = ch.remarks || {}
    const rmList = rm.list || []
    const led = a.chargerLedger || {}
    const videos = b.videos || []
    body.innerHTML = `
      <div class="page-head"><h1>B站</h1>
        <p class="lead">登录态 / 粉丝 / 充电榜 / 发布视频 / 刷过的视频。30 秒自己刷一次；「立刻重拉」不走缓存。</p></div>
      <div class="page-tools"><button class="mini-btn" id="bili-refresh">立刻重拉</button>
        <span class="mini">${a.at ? `${rel(a.at)}更新` : ''}${b.cached ? ' · 缓存' : ' · 实时'}</span></div>
      <section class="panel acct ${ok ? '' : 'acct-bad'}">
        <div class="panel-head"><h3>账号</h3>
          <span class="pill ${ok ? 'ok' : 'bad'}">${ok ? '已登录' : '没登录 / 凭证过期'}</span>
          <a class="card-link" href="#health">检查 →</a></div>
        <div class="acct-head">
          <div class="avatar">${p.face ? `<img referrerpolicy="no-referrer" src="${pic(p.face)}" alt="">` : '▷'}</div>
          <div><b>${esc(p.name || '—')}</b><span class="mono">mid ${esc(p.mid || '—')}${p.vip ? ` · ${esc(p.vip)}` : ''}${p.level ? ` · Lv${p.level}` : ''} · 电池 ${p.coins ?? '—'}</span>
            ${p.url ? `<a class="tiny-link" href="${esc(p.url)}" target="_blank" rel="noreferrer">空间 →</a>` : ''}</div>
        </div>
        ${ok ? `<div class="acct-stats">
          ${acctStat('粉丝', fmtNum(st.follower))}
          ${acctStat('关注', fmtNum(st.following))}
          ${acctStat('总播放', fmtNum(st.view))}
          ${acctStat('总获赞', fmtNum(st.likes))}
          ${acctStat('发布视频', fmtNum(st.videos))}
        </div>` : `<p class="why">${esc(b.error || '')}${b.hint ? ` · ${esc(b.hint)}` : ''}</p>`}
      </section>

      <section class="panel">
        <div class="panel-head"><h3>自定义充电</h3>
          <span class="mini">${ch.people == null ? '' : `官方口径：本月 ${ch.people} 人 · ${ch.totalCharges ?? '—'} 次`}${ch.detailCount ? ` · 明细 ${chList.length} 人 / ${ch.detailCount} 笔` : ''}${ch.allPeople ? ` · 全部（含包月）${ch.allPeople} 人` : ''}</span></div>
        ${ch.error ? `<p class="why">${esc(ch.error)}</p>` : ''}
        ${chList.length ? `<table class="tbl charger-tbl"><thead><tr><th>#</th><th>充电的人</th><th>电池</th><th>次数</th><th>最近</th><th>渠道</th></tr></thead><tbody>
          ${chList.map((x, i) => `<tr><td class="mono">${i + 1}</td>
            <td><b>${esc(x.name || '（匿名）')}</b>${x.coins == null ? ' <span class="pill idle">仅榜单</span>' : ''}${x.message ? `<span class="tsub">“${esc(x.message)}”</span>` : ''}</td>
            <td class="gold">${x.coins == null ? '—' : x.coins}</td>
            <td>${x.times == null ? '—' : x.times}</td>
            <td class="mono">${esc(String(x.lastAt || '').slice(5, 16) || '—')}</td>
            <td class="mini">${esc((x.channels || []).join(' / ') || '—')}</td></tr>`).join('')}
        </tbody></table>
        <p class="mini">这个榜只统计自定义充电（单次自选电池）：包月充电不计入，充电留言也不一定算 —— 榜上人数不等于全部充电者。官方榜单接口只回前几名；明细来自「我收到的充电」记录。${ch.detailWindow ? `明细覆盖 ${esc(ch.detailWindow.from)} ~ ${esc(ch.detailWindow.to)}。` : ''}${led.people ? `小本本累计记了 ${led.people} 人（含历史）。` : ''}</p>
        ` : `<p class="empty">${esc(ch.error || '这个月还没有人充电')}</p>`}
      </section>

      <section class="panel">
        <div class="panel-head"><h3>包月充电</h3>
          <span class="mini">${mo.total == null ? '官方口径：—' : `官方口径：${mo.total} 人`}${moList.length ? ` · 名单 ${moList.length}${moList.filter((x) => chList.some((y) => String(y.mid) === String(x.mid))).length ? ` · ${moList.filter((x) => chList.some((y) => String(y.mid) === String(x.mid))).length} 位也在自定义榜` : ''}` : ''}</span></div>
        ${mo.error ? `<p class="why">${esc(mo.error)}</p>` : ''}
        ${moList.length ? `<div class="charger-chips">${moList.map((x) => `<div class="charger-chip"><b>${esc(x.name || '（匿名）')}</b><span class="mini">#${x.rank ?? '—'}</span></div>`).join('')}</div>` : `<p class="empty">现在没有包月充电用户</p>`}
        <p class="mini">包月充电是固定金额的月度订阅（支持连续包月/包年），和自定义榜是两套口径；官方只给名单和人数，逐笔金额/时间在创作中心「订单管理」里。</p>
      </section>

      <section class="panel">
        <div class="panel-head"><h3>充电留言</h3><span class="mini">${rm.total == null ? '—' : `${rm.total} 条`}</span></div>
        ${rm.error ? `<p class="why">${esc(rm.error)}</p>` : ''}
        ${rmList.length ? `<ul class="charger-msgs">${rmList.map((x) => `<li><p>“${esc(x.message)}”</p><span class="mini">${esc(String(x.at || '').slice(0, 16).replace('T', ' '))}</span></li>`).join('')}</ul>` : `<p class="empty">还没有充电留言</p>`}
        <p class="mini">留言是充电时附的一句话，留言的人不一定在榜上（也可能是包月）；人数别按留言数算。</p>
      </section>

      <section class="panel">
        <div class="panel-head"><h3>我发布的视频</h3><span class="mini">${videos.length} 条${b.videoSource === 'local' ? ' · 本地登记（空间接口没拉到）' : ' · 已全量拉取'}</span></div>
        <div class="vid-grid">${videos.map((v) => videoCard(v, 'bili')).join('') || '<p class="empty">还没有发布视频。</p>'}</div>
      </section>

      ${watchSection(a.watched, 'bilibili')}`
    const rr = $('#bili-refresh', body)
    if (rr) rr.onclick = async () => { rr.disabled = true; rr.textContent = '在拉…'; await draw(true); rr.disabled = false; rr.textContent = '立刻重拉' }
    if (a.watched) bindWatch(body, a.watched, 'bilibili')
  }
  await draw()
  stopBili()
  biliTimer = setInterval(() => draw(false), 30_000)
}

async function viewDouyin(body) {
  const draw = async (force = false) => {
    let a
    try { a = await API(`/api/account/douyin${force ? '?force=1&days=90&limit=1000' : ''}`) } catch (e) {
      body.innerHTML = `<div class="empty">读不到抖音数据：${esc(e.message)}</div>`; return
    }
    const d = a.douyin || {}
    const p = d.profile || {}
    const st = d.stats || {}
    const ok = d.ok && d.connected
    body.innerHTML = `
      <div class="page-head"><h1>抖音</h1>
        <p class="lead">登录态 / 作品 / 刷过的视频。30 秒自己刷一次；作品快照要开浏览器，点「刷新作品」才跑。</p></div>
      <div class="page-tools"><button class="mini-btn" id="dy-refresh">刷新作品</button><button class="mini-btn" id="dy-reload">重读</button>
        <span class="mini">${a.at ? `${rel(a.at)}更新` : ''}${d.snapshotAt ? ` · 快照 ${rel(d.snapshotAt)}` : ' · 还没有快照'}</span></div>
      <section class="panel acct ${ok ? '' : 'acct-bad'}">
        <div class="panel-head"><h3>账号</h3>
          <span class="pill ${ok ? 'ok' : 'bad'}">${ok ? '已连接' : '没连上'}</span></div>
        <div class="acct-head">
          <div class="avatar">♪</div>
          <div><b>${esc(p.name || '—')}</b><span class="mono">uid ${esc(String(p.uid || '').slice(0, 14) || '—')}${d.last?.loginAt ? ` · ${rel(d.last.loginAt)}登录` : ''}</span>
            ${p.url ? `<a class="tiny-link" href="${esc(p.url)}" target="_blank" rel="noreferrer">主页 →</a>` : ''}</div>
        </div>
        <div class="acct-stats">
          ${acctStat('作品', st.videos == null ? '—' : fmtNum(st.videos), d.snapshotAt ? `${rel(d.snapshotAt)}刷的` : '还没刷过快照')}
          ${acctStat('粉丝', st.follower == null ? '—' : fmtNum(st.follower), st.follower == null ? '网页端不公开' : '')}
          ${acctStat('获赞', st.likes == null ? '—' : fmtNum(st.likes), st.likes == null ? '网页端不公开' : '')}
        </div>
        ${!ok ? `<p class="why">${esc(d.error || '')}${d.hint ? ` · ${esc(d.hint)}` : ''}</p>` : ''}
        ${d.hint ? `<p class="mini">${esc(d.hint)}</p>` : ''}
      </section>

      <section class="panel">
        <div class="panel-head"><h3>我发布的视频</h3><span class="mini">${(d.videos || []).length} 条${d.snapshotComplete ? ' · 已抓全' : ''}</span></div>
        <div class="vid-grid">${(d.videos || []).map((v) => videoCard(v, 'douyin')).join('') || '<p class="empty">还没有作品快照：点「刷新作品」。</p>'}</div>
      </section>

      ${watchSection(a.watched, 'douyin')}

      ${(d.failures || []).length ? `<section class="panel"><div class="panel-head"><h3>最近失败（3 天内）</h3>
          <span class="mini">${d.failuresTotal ? `历史累计 ${d.failuresTotal} 条 · 只显示最近 3 天` : ''}</span></div>
        ${d.failures.map((f) => `<div class="failrow"><span>${esc(String(f.at || '').slice(5, 16).replace('T', ' '))}</span><b>${esc(DY_KIND[f.kind] || f.kind || '')}</b><em>${esc(f.error || '')}</em></div>`).join('')}</section>` : ''}`
    const dr = $('#dy-refresh', body)
    if (dr) dr.onclick = async () => {
      dr.disabled = true; dr.textContent = '在后台刷…'
      const r = await postJSON('/api/dy-posts/refresh', {})
      dr.textContent = r.ok ? '起了，等 30 秒' : (r.error || '没起来')
      setTimeout(() => draw(true), 25_000)
    }
    const rl = $('#dy-reload', body)
    if (rl) rl.onclick = () => draw(true)
    if (a.watched) bindWatch(body, a.watched, 'douyin')
  }
  await draw()
  stopDouyin()
  douyinTimer = setInterval(() => draw(false), 30_000)
}


/* ── Dream（2026-11-02 00:5x 主人：「Dream 单独要有一个计费窗口统计」）────
 * 一页只读：这一轮收了什么、还剩什么、花了多少。写库仍走 scripts/dream-run.mjs。 */
async function viewDream(main) {
  let d
  try { d = await API('/api/dream') } catch (e) {
    main.innerHTML = `<div class="page-head"><h1>Dream</h1></div><div class="empty">读不到：${esc(e.message)}</div>`
    return
  }
  if (!d.ok) { main.innerHTML = `<div class="page-head"><h1>Dream</h1></div><div class="empty">${esc(d.error || '读不到')}</div>`; return }
  const b = d.billing || {}, r = d.run || {}, p = d.plan
  const total = p ? (p.items || []).length : 0
  const done = Number(r.done) || 0
  const pct = total ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0
  const statusText = { done: '已收完', paused: '还差一些', running: '在跑', none: '还没跑过' }[r.status] || r.status || '—'
  /* 计划被空转的 tick 换成 0 项时，别让「这一轮」只剩 0 / 0：把上一轮真正收过的条数带出来。 */
  const prevRun = (r.runs || []).find((x) => Number(x.done) > 0)
  const spent = Number(b.cny) || 0
  const tok = (n) => Number(n || 0).toLocaleString('en-US')
  const billBadge = (x) => {
    if (x.ok === false) return '<span class="pill idle">失败</span>'
    if (x.dry) return '<span class="pill idle">试跑</span>'
    if (x.billing === 'free') return '<span class="pill ok">免费</span>'
    return x.cny === null || x.cny === undefined ? '<span class="pill idle">未定价</span>' : ''
  }
  main.innerHTML = `
    <div class="page-head"><h1>Dream</h1>
      <p class="lead">夜间巩固：把一条事实的版本链收成一句「现在是什么」。只追加、不删旧；模板收链 0 token，只有开润色才调模型。</p>
      <div class="page-tools"><button class="mini-btn" id="dr-refresh">刷新</button></div></div>

    <section class="panel">
      <h3>计费窗口 <span class="mini">Dream 单独记；出海/在岸的钱不在这本里</span></h3>
      <div class="dr-money">
        <div><span>实际花费</span><b class="ok">${money(spent)}</b><em>${b.calls ? `${b.calls} 次调用 · 逐条 token 账` : '还没有模型调用'}${b.unpriced ? ` · ${b.unpriced} 条未定价` : ''}</em></div>
        <div><span>Token 用量</span><b>${tok(b.promptTokens)} + ${tok(b.completionTokens)}</b><em>输入 + 输出 · 共 ${tok(b.totalTokens)}</em></div>
        <div><span>模型调用</span><b>${b.calls || 0} 次</b><em>润色成功 ${b.polished || 0} 条${b.failed ? ` · 失败 ${b.failed}` : ''}${b.dryCalls ? ` · 含试跑 ${b.dryCalls}` : ''}</em></div>
        <div><span>润色开关</span><b class="${b.polishOn ? 'ok' : 'off'}">${b.polishOn ? '开' : '关'}</b><em>${esc(b.model || '')} · ${esc(b.priceNote || '')}</em></div>
        <div><span>若换 DeepSeek</span><b>${b.ifDeepseekCny === null || b.ifDeepseekCny === undefined ? '—' : money(b.ifDeepseekCny)}</b><em>同样 token 的参照价，不扣钱</em></div>
      </div>
      <table class="tbl"><thead><tr><th>日期</th><th>收链</th><th>模型调用</th><th>输入 + 输出 tok</th><th>花费</th></tr></thead><tbody>
        ${(b.days || []).length ? b.days.map((x) => `<tr><td>${esc(x.day)}</td><td>${x.n} 条</td><td>${x.calls || 0} 次${x.dryCalls ? ` <span class="mini">(试跑 ${x.dryCalls})</span>` : ''}</td><td>${tok(x.promptTokens)} + ${tok(x.completionTokens)}</td><td>${money(x.cny)}</td></tr>`).join('')
          : '<tr><td colspan="5" class="empty">还没有收链记录。</td></tr>'}
      </tbody></table>
      ${(b.recentCalls || []).length ? `<h4 class="dr-sub">逐条账 <span class="mini">最近 12 次 · GLM 免费，DeepSeek 才计费</span></h4>
      <table class="tbl"><thead><tr><th>时间</th><th>模型</th><th>事实键</th><th>输入 + 输出 tok</th><th>花费</th></tr></thead><tbody>
        ${b.recentCalls.map((x) => `<tr><td>${esc(String(x.at || '').slice(5, 16).replace('T', ' '))} ${billBadge(x)}</td>
          <td>${esc(x.model || '—')}</td>
          <td class="dr-preview">${esc(x.key || '—')}</td>
          <td>${tok(x.promptTokens)} + ${tok(x.completionTokens)}</td>
          <td>${x.cny === null || x.cny === undefined ? '—' : money(x.cny)}</td></tr>`).join('')}
      </tbody></table>` : ''}
    </section>

    <section class="panel">
      <h3>这一轮 <span class="mini">${p ? esc(p.planId) + ' · ' + esc(String(p.generatedAt || '').slice(5, 16).replace('T', ' ')) : '没有计划文件'}</span></h3>
      <div class="dr-progress"><div class="bar"><i style="width:${total ? pct : 100}%"></i></div><span>${total
        ? `${done} / ${total} 已收 · ${statusText}${r.remaining ? ` · 还剩 ${r.remaining}` : ''}`
        : `当前计划没有待收的链${prevRun ? ` · 上一轮 ${esc(String(prevRun.planId).slice(0, 8))} 收了 ${prevRun.done} 条` : ''}`}</span></div>
      ${(r.batches || []).length ? `<div class="dr-batches">${r.batches.map((x) => `<span>第 ${x.n} 批 ${esc(hhmm(x.at))} · ${x.keys} 条</span>`).join('')}</div>` : ''}
      ${p ? `<table class="tbl dr-plan"><thead><tr><th>事实键</th><th>状态</th><th>准备收成什么</th></tr></thead><tbody>
        ${(p.items || []).length ? p.items.map((it) => `<tr><td><a href="?facts=${encodeURIComponent(it.key)}#brain/chain">${esc(it.key)}</a></td>
          <td><span class="pill ${it.done ? 'ok' : 'idle'}">${it.done ? '已收' : '待收'}</span></td>
          <td class="dr-preview">${esc(it.preview)}</td></tr>`).join('')
        : '<tr><td colspan="3" class="empty">当前计划没有条目；下一次自动 tick 发现新链才会重出计划。</td></tr>'}
      </tbody></table>` : '<p class="empty">还没有 dream-plan-YYYY-MM-DD.json。</p>'}
    </section>

    <section class="panel">
      <h3>最近收成的 summary <span class="mini">最近 12 条 · 点事实键去事实链看版本</span></h3>
      <table class="tbl"><thead><tr><th>时间</th><th>事实键</th><th>现在是什么</th><th>来源</th></tr></thead><tbody>
        ${(d.records?.recent || []).length ? d.records.recent.map((x) => `<tr>
          <td>${esc(hhmm(x.at))}</td>
          <td><a href="?facts=${encodeURIComponent(x.key)}#brain/chain">${esc(x.key)}</a></td>
          <td class="dr-preview">${esc(x.gist)}</td><td>${x.from} 条</td></tr>`).join('')
          : '<tr><td colspan="4" class="empty">还没有。</td></tr>'}
      </tbody></table>
    </section>`
  const rb = $('#dr-refresh', main)
  if (rb) rb.onclick = () => viewDream(main)
}

/* ══ 工坊（动态神经元）═══════════════════════════════════════════════════
 * 2026-11-01：「视频里面的动态神经元交互你看看怎么做」。
 * 做法（看了淋雨家开源仓库之后）：图不是第二套系统，是工单流的只读投影——
 *   节点 = 工人（亮 = 有单在跑）；连线 = 突触（产物真实文件，from→to）；
 *   脉冲 = 最近一条事件；红色 = 心跳超时。
 * 只读，5 秒拉一次 /api/workbench。派单在命令行（scripts/workbench.mjs）。 */
let wbTimer = null
function stopWorkbench() { if (wbTimer) { clearInterval(wbTimer); wbTimer = null } /* 换页时停掉工坊的 5 秒刷新 */ }

/* ── 手机（2026-11-05 21:0x 主人：「做一个管理手机页面在控制台……最多一起显示两个」）──
 * 一台一个格子：上面状态条（电量/WiFi/前台应用/通道），中间实时画面，下面是设备管理按钮。
 * 画面 1.5 秒一张（先 new Image 预载，加载完再换 src，不闪），状态 4 秒刷一次。最多显示前两台。 */
let phoneTimer = null
let phoneStatTimer = null
function stopPhone() {
  if (phoneTimer) { clearInterval(phoneTimer); phoneTimer = null }
  if (phoneStatTimer) { clearInterval(phoneStatTimer); phoneStatTimer = null }
}
const phKey = (s) => String(s || '').replace(/[^a-z0-9_-]/gi, '')
const phApp = (f) => {
  if (!f || !f.pkg) return '—'
  const short = f.pkg.split('.').slice(-2).join('.')
  return short
}
const phWake = (p) => (p.awake === false ? '熄屏' : p.locked ? '锁屏' : p.awake === true ? '亮着' : '—')
const phBat = (b) => {
  if (!b || b.level == null) return '—'
  const st = String(b.status || '').replace('放电中', '用电').replace('充电中', '充电')
  return `${b.level}%${st ? ` ${st}` : ''}${b.tempC ? ` ${b.tempC.toFixed(1)}°C` : ''}`
}

function phCard(p, limit) {
  const k = phKey(p.alias)
  const st = p.online ? 'ok' : p.unauthorized ? 'bad' : 'idle'
  const stText = p.online ? `在线 · ${p.via === 'wifi' ? 'WiFi' : 'USB'}` : p.unauthorized ? '等手机点允许' : '离线'
  const acts = []
  if (!p.online) acts.push(`<button class="mini-btn" data-act="connect" data-dev="${esc(p.alias)}">连 WiFi</button>`)
  if (p.online && p.via === 'usb') acts.push(`<button class="mini-btn" data-act="tcpip" data-dev="${esc(p.alias)}">切到 WiFi</button>`)
  if (p.online && p.via === 'wifi') acts.push(`<button class="mini-btn" data-act="disconnect" data-dev="${esc(p.alias)}">断开 WiFi</button>`)
  if (p.online) acts.push(`<button class="mini-btn" data-act="wake" data-dev="${esc(p.alias)}">亮屏</button>`)
  return `<section class="panel ph-card" data-alias="${esc(p.alias)}" data-frame="wait">
    <div class="ph-top">
      <b>${esc(p.alias)}</b><span class="mini">${esc(p.model || '')}</span>
      <span class="pill ${st}" id="ph-state-${k}">${stText}</span>
      <span class="spacer"></span>
      <span class="ph-bat" id="ph-bat-${k}">${esc(phBat(p.battery))}</span>
    </div>
    <div class="ph-screen">
      <img class="ph-shot" data-alias="${esc(p.alias)}" alt="${esc(p.alias)} 的屏幕">
      <div class="ph-mask" id="ph-mask-${k}">等画面…</div>
    </div>
    <div class="ph-meta">
      <span id="ph-ip-${k}">${esc(p.wifi || p.transports?.[p.via] || '—')}</span>
      <span id="ph-app-${k}">${esc(phApp(p.foreground))}</span>
      <span id="ph-wake-${k}">${esc(phWake(p))}</span>
      <span id="ph-size-${k}">${esc(p.screen || '—')}</span>
      <span id="ph-frame-${k}" class="mini">—</span>
    </div>
    <div class="ph-acts">${acts.join('')}<span class="mini">${limit}</span></div>
  </section>`
}

async function viewPhone(body, opts = {}) {
  /* 内嵌在「我的设备」里时不再来一个整页大标题（主人 2026-11-25：「把手机和我的设备可以合在一起」）。 */
  const head = opts.embedded
    ? `<div class="page-head" style="margin-top:22px"><h2 style="margin:0">手机操控</h2>
      <p class="lead">同一台机器上的 Android 设备：实时画面 + 电量 / WiFi / 前台应用。最多并排两台。</p></div>`
    : `<div class="page-head"><h1>手机</h1>
      <p class="lead">同一台机器上的 Android 设备：实时画面 + 电量 / WiFi / 前台应用 + 连接方式。最多并排两台。</p></div>`
  body.innerHTML = `${head}
    <div class="ph-grid" id="ph-grid"><div class="empty">问 adb 要设备…</div></div>
    <p class="mini" id="ph-foot"></p>`

  const draw = async () => {
    const grid = $('#ph-grid')
    if (!grid) return
    let d
    try { d = await API('/api/phone/list') } catch (e) {
      grid.innerHTML = `<div class="empty">读不到手机：${esc(e.message)}</div>`; return
    }
    const all = d.phones || []
    const shown = all.slice(0, 2)
    if (!shown.length) { grid.innerHTML = `<div class="empty">注册表 state/phones.json 里还没有手机</div>`; return }
    const html = shown.map((p) => phCard(p, '')).join('')
    if (grid.dataset.built !== shown.map((p) => p.alias + p.online + p.via).join('|')) {
      grid.innerHTML = html
      grid.dataset.built = shown.map((p) => p.alias + p.online + p.via).join('|')
      for (const b of $$('.ph-acts button', grid)) b.onclick = () => phoneAct(b.dataset.dev, b.dataset.act)
    } else {
      for (const p of shown) {
        const k = phKey(p.alias)
        const set = (id, v) => { const el = $(`#${id}`); if (el && el.textContent !== v) el.textContent = v }
        set(`ph-bat-${k}`, phBat(p.battery))
        set(`ph-ip-${k}`, p.wifi || p.transports?.[p.via] || '—')
        set(`ph-app-${k}`, phApp(p.foreground))
        set(`ph-size-${k}`, p.screen || '—')
        set(`ph-wake-${k}`, phWake(p))
        const el = $(`#ph-state-${k}`)
        if (el) {
          el.className = `pill ${p.online ? 'ok' : p.unauthorized ? 'bad' : 'idle'}`
          el.textContent = p.online ? `在线 · ${p.via === 'wifi' ? 'WiFi' : 'USB'}` : p.unauthorized ? '等手机点允许' : '离线'
        }
      }
    }
    const foot = $('#ph-foot')
    if (foot) foot.textContent = `${d.at ? `状态 ${hhmm(d.at)}` : ''}${all.length > 2 ? ` · 注册表 ${all.length} 台，页面只显示前两台` : ''}${d.ok ? '' : ` · ${d.adbError || 'adb 没起来'}`}`
  }

  draw()
  phoneStatTimer = setInterval(draw, 4000)
  pumpShots()
  phoneTimer = setInterval(pumpShots, 1500)
}

function pumpShots() {
  for (const img of $$('.ph-shot')) {
    const alias = img.dataset.alias
    const card = img.closest('.ph-card')
    const probe = new Image()
    const url = `/api/phone/shot?device=${encodeURIComponent(alias)}&w=520&t=${Date.now()}`
    probe.onload = () => {
      img.src = url
      if (card) card.dataset.frame = 'ok'
      const k = phKey(alias)
      const t = $(`#ph-frame-${k}`); if (t) t.textContent = clock(Date.now())
      const m = $(`#ph-mask-${k}`); if (m) m.style.display = 'none'
    }
    probe.onerror = () => {
      if (card) card.dataset.frame = 'bad'
      const k = phKey(alias)
      const m = $(`#ph-mask-${k}`)
      if (m) { m.style.display = ''; m.textContent = '没拿到画面（未授权 / 锁屏 / 掉线）' }
    }
    probe.src = url
  }
}

async function phoneAct(alias, act) {
  const r = await API('/api/phone/act', { method: 'POST', body: JSON.stringify({ device: alias, act }) }).catch((e) => ({ ok: false, error: e.message }))
  if (act === 'tcpip' && r.ok) {
    /* tcpip 重启后先等手机切过来，再发起 connect —— 手机上可能还要点一次允许 */
    await new Promise((res) => setTimeout(res, 1500))
    await API('/api/phone/act', { method: 'POST', body: JSON.stringify({ device: alias, act: 'connect' }) }).catch(() => {})
  }
  const g = $('#ph-grid'); if (g) g.dataset.built = ''
  setTimeout(() => route(), 800)
}
/* 2026-11-03 02:3x 主人：「旧版车间图可以删了」—— 老那套 SVC 车间图整块拆掉，只留 v2。 */

const WB2_LIGHT = {
  running: ['在跑', 'ok'], working: ['在跑', 'ok'], queued: ['排队', 'idle'],
  done: ['完成', 'ok'], failed: ['失败', 'bad'], stale: ['卡住', 'bad'], idle: ['关机', 'idle'],
}

function wb2Sig(s) {
  return JSON.stringify([
    s.stats || {},
    s.router || '',
    /* 2026-11-03 02:5x：项目档条也要参与签名，否则开了/关了项目档页面不重画 */
    s.project ? [s.project.id, s.project.status, s.project.title, (s.project.members || []).map((m) => [m.worker, m.role, m.effort])] : null,
    (s.perm || []).map((r) => [r.id, r.worker, r.cmd]),
    (s.tasks || []).map((t) => [t.id, t.status, t.updatedAt, t.brief, t.error, t.outcome, t.question]),
    (s.workers || []).map((w) => [w.id, w.status, w.currentTask?.id || '']),
    (s.alerts || []).map((a) => [a.id, a.at, a.why]),
    (s.events || []).slice(-6).map((e) => [e.at, e.kind, e.taskId]),
  ])
}

/* 项目档条：一次启用现配的人/权限/公共区，加待批权限（2026-11-03 02:5x） */
function wb2ProjectHtml(s) {
  const p = s.project
  if (!p) {
    return `<span class="pj-empty">没有开着的项目档 —— 派单前先 <b>project new</b>（一次启用一份配置，收工清场）</span>`
  }
  const members = (p.members || []).map((m) => {
    const role = m.role === 'admin' ? '<span class="pj-role">管</span>' : ''
    return `<span class="pj-m" title="${esc(m.workspace || '')}"><b>${esc(m.name || m.worker)}</b>${role}<span class="pj-dim">${esc(m.effort || '')} · ${esc(m.permission || '')}</span></span>`
  }).join('')
  const perm = (s.perm || []).length
    ? `<span class="pj-perm" title="${esc((s.perm || []).map((r) => `${r.worker}: ${r.cmd}`).join('\n'))}">待批 ${s.perm.length}</span>`
    : ''
  return `<span class="pj-title">● ${esc(p.title || '项目档')}</span>`
    + `<span class="pj-id">${esc(p.id)}</span>`
    + members
    + `<span class="pj-pub" title="${esc(p.public || '')}">公共区 ${esc((p.public || '').replace(/^.*\/projects\//, ''))}</span>`
    + perm
}

function wb2NeedList(s) {
  return (s.tasks || []).filter((t) => t.status === 'blocked' || t.status === 'interrupted')
}
function wb2Stat(s) {
  /* 2026-11-03 02:2x 主人：「需你处理 5 件那个是啥啊去掉，这种应该你来处理不用放到控制台给我看」
   * → 老板自己盯的「要你处理」不上面板了，只留工坊的运行事实。 */
  const st = s.stats || {}
  const one = (n, k, cls) => `<div><b class="${cls || ''}">${n || 0}</b><span>${k}</span></div>`
  return one(st.running, '在跑') + one(st.done, '完成')
    + one(st.failed, '失败', st.failed ? 'red' : '') + one(st.stale, '卡住', st.stale ? 'red' : '') + one(st.total, '总单')
}
function wb2Need(s) {
  const list = wb2NeedList(s)
  if (!list.length) return '<div class="empty" style="padding:4px 0">没有等你点头的单。</div>'
  return list.slice(0, 6).map((t) => {
    const byStatus = t.status === 'blocked'
    return `<div class="w2-alert"><b>${esc(t.to)}</b> ${esc(t.title || t.id)}
      <span>${byStatus ? esc(t.question || t.brief || '等你拍板') : '执行器断了，可重派'} · ${esc(hhmm(t.updatedAt || t.at))}</span></div>`
  }).join('')
}

function wb2MemWorkers(s) {
  if (!wb2.mem) return new Set()
  const tags = new Set(wb2.mem.tags || [])
  if (wb2.mem.topic) tags.add(wb2.mem.topic)
  return new Set((s.workers || []).filter((w) => (w.tags || []).some((t) => tags.has(t))).map((w) => w.id))
}
function wb2FilteredTasks(s) {
  let list = (s.tasks || []).slice()
  if (wb2.who) list = list.filter((t) => t.to === wb2.who)
  const memHit = wb2MemWorkers(s)
  if (wb2.mem && memHit.size) {
    const tags = [...(wb2.mem.tags || []), ...(wb2.mem.topic ? [wb2.mem.topic] : [])]
    list = list.filter((t) => memHit.has(t.to) || tags.some((x) => `${t.title || ''}${t.brief || ''}${t.detail || ''}`.includes(x)))
  }
  return list
}
function wb2MemHtml(s) {
  if (!wb2.mem) return ''
  const hit = wb2MemWorkers(s)
  const names = [...hit].map((id) => (s.workers || []).find((w) => w.id === id)?.name || id).join(' / ')
  return `<div class="wb2-mem"><span>记忆</span><b title="${esc(wb2.mem.gist || '')}">${esc(wb2.mem.gist || wb2.mem.factKey || '选中的记忆')}</b>
    <em>${hit.size ? esc(names) : '没有对口工人'}</em><button type="button" id="w2-mem-clear" title="清除记忆筛选">×</button></div>`
}
function wb2WorkersHtml(s) {
  const ws = s.workers || []
  const hit = wb2MemWorkers(s)
  const all = `<button type="button" class="wb2-chip${wb2.who ? '' : ' on'}" data-who="">全部 <b>${(s.tasks || []).length}</b></button>`
  return all + ws.map((w) => {
    const st = w.status || 'idle'
    const dot = st === 'working' ? '#57d9d0' : st === 'stale' ? '#ff7b7b' : '#3a4a5c'
    const n = (s.tasks || []).filter((t) => t.to === w.id).length
    const stateWord = st === 'working' || st === 'running' ? '开工' : st === 'stale' ? '卡住' : '关机'
    return `<button type="button" class="wb2-chip${wb2.who === w.id ? ' on' : ''}${hit.has(w.id) ? ' hit' : ''}${st === 'idle' ? ' off' : ''}" data-who="${esc(w.id)}" title="${esc(w.role || '')} · ${stateWord}（等老板派单/叫醒）"><i style="background:${dot}"></i>${esc(w.icon)} ${esc(w.name)} <b>${n}</b></button>`
  }).join('')
}

function wb2FlowHtml(s) {
  const by = new Map((s.workers || []).map((w) => [w.id, w]))
  const nameOf = (id) => by.get(id)?.name || id
  const rank = { running: 0, working: 0, queued: 1, done: 2, failed: 2, stale: 1 }
  let list = wb2FilteredTasks(s)
  list.sort((a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3)
    || Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))
  if (!list.length) return '<div class="empty">这个工人还没有工单。</div>'
  return list.map((t) => {
    const [label, cls] = WB2_LIGHT[t.status] || [t.status || '—', 'idle']
    const art = t.artifacts || []
    const brief = String(t.brief || '').trim()
    const open = wb2.sel === t.id ? ' open' : ''
    /* 2026-11-03 01:4x 主人：「每个工人要记账消耗」——每单挂上真实花掉的 ¥ 和调用数。
     * 02:0x 又加「不同工人每次任务的消耗额度和调用上限由你来决定」：把这一单的额度也写出来，
     * 实际/上限对照着看，超没超一眼就知道（超了只提醒、不掐单）。 */
    const bud = t.budget && Number(t.budget.cny) > 0
      ? ` / ¥${Number(t.budget.cny).toFixed(2)}${t.budget.calls ? ` · ${t.budget.calls} 次` : ''}${t.budget.minutes ? ` · ${t.budget.minutes} 分` : ''}`
      : ''
    const cst = t.cost && Number(t.cost.cost) > 0 ? `<span class="wbt-cost">¥${Number(t.cost.cost).toFixed(2)} · ${t.cost.calls} 次${bud}</span>` : (bud ? `<span class="wbt-cost">额度 ¥${Number(t.budget.cny).toFixed(2)}${t.budget.calls ? ` · ${t.budget.calls} 次` : ''}</span>` : '')
    return `<article class="wbt ${esc(t.status || '')}${open}" data-id="${esc(t.id)}">
      <div class="wbt-top"><b>${esc(t.title || '(没写标题)')}</b><span class="pill ${cls}">${esc(label)}</span></div>
      <div class="wbt-meta"><span>${esc(nameOf(t.to))}</span><span>${esc(hhmm(t.updatedAt || t.createdAt))}</span>${art.length ? `<span>${art.length} 件产物</span>` : ''}${cst}${t.error ? '<span class="red">有错误</span>' : ''}</div>
      ${brief ? `<p class="wbt-brief">${esc(brief)}</p>` : (t.detail ? `<p class="wbt-brief muted">${esc(String(t.detail).slice(0, 90))}</p>` : '')}
      <div class="wbt-more">
        <div class="wbt-sec"><b>要求 · Ticket</b><div class="wbt-detail">${esc(t.detail || '（没写要求）')}</div></div>
        <div class="wbt-sec"><b>派给 · Assignment</b><div class="wbt-foot"><span>${esc(t.from || '')} → ${esc(t.to || '')}</span><span>${esc(t.status || '')}</span><span>${esc(t.id || '')}</span>${t.log ? `<span>${esc(t.log)}</span>` : ''}</div></div>
        <div class="wbt-sec"><b>回执 · Report</b><div>${brief ? esc(brief) : '（还没回执）'}</div>
          ${art.length ? `<div class="wbt-arts">${art.map((a) => `<div><b>${esc(a.label || String(a.path || '').split('/').pop())}</b><span>${esc(a.path || '')}</span></div>`).join('')}</div>` : ''}
        </div>
        ${t.error ? `<div class="wbt-err">${esc(t.error)}</div>` : ''}
      </div>
    </article>`
  }).join('')
}

const WB2_SIG = {
  queued: ['排单', 'idle'], start: ['开工', 'ok'], done: ['完成', 'ok'],
  failed: ['失败', 'bad'], stalled: ['卡住', 'bad'], 'rescue-skipped': ['没救援', 'bad'],
}
function wb2Signals(s) {
  const by = new Map((s.workers || []).map((w) => [w.id, w]))
  const evs = (s.events || []).slice(-6).reverse()
  if (!evs.length) return '<div class="empty" style="padding:5px 0">还没有信号。派一单，左边星图会亮。</div>'
  return evs.map((e) => {
    const w = by.get(e.worker) || {}
    const [label, cls] = WB2_SIG[e.kind] || [e.kind || '—', 'idle']
    return `<div class="w2-sig ${cls}"><div class="w2s-top"><b>${esc(w.icon || '·')} ${esc(w.name || e.worker || '系统')}</b>
      <span class="pill ${cls}">${esc(label)}</span><i>${esc(hhmm(e.at))}</i></div>
      <p title="${esc(e.text || '')}">${esc(e.text || e.taskId || '')}</p></div>`
  }).join('')
}

function wb2Receipts(s) {
  const by = new Map((s.workers || []).map((w) => [w.id, w]))
  const done = (s.tasks || []).filter((t) => t.status === 'done' && t.brief)
    .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0)).slice(0, 5)
  if (!done.length) return '<div class="empty" style="padding:8px 0">还没有回执。</div>'
  return done.map((t) => `<div class="w2-receipt">
    <div class="w2r-top"><b>${esc(by.get(t.to)?.name || t.to)}</b><span>${esc(hhmm(t.updatedAt))}</span></div>
    <p>${esc(t.brief)}</p>
    <div class="w2r-sub">${esc(t.title)}${(t.artifacts || []).length ? ` · ${t.artifacts.length} 件` : ''}</div>
  </div>`).join('')
}

function wb2Watch(s) {
  const al = s.alerts || []
  const wd = s.watchdog || {}
  return `<div class="w2-watch-line">${wd.last ? `上次动作 ${esc(hhmm(wd.last.at))} · 抓到 ${esc(String(wd.last.stuck || 0))} 单` : '常驻看门狗还没亲手抓过'}</div>`
    + (al.length ? al.slice(0, 3).map((a) => `<div class="w2-alert"><b>${esc(a.to || '')}</b> ${esc(a.why || '')}<span>${esc(hhmm(a.at))} · ${esc(a.title || a.id || '')}</span></div>`).join('')
      : '<div class="empty" style="padding:6px 0">没有告警。</div>')
}

/* ── 工坊聊天（2026-11-03 00:4x 主人：「工人之间互相交流」「控制台也能在群聊/私聊里发」）──
 * 主人视角看全量；发出去的话 from='owner'，老板·汐是 from='boss'。 */
const WB2_CHAT_FIXED = { boss: '老板·汐', owner: '主人', all: '群聊' }
function wb2ChatName(d, id) {
  if (WB2_CHAT_FIXED[id]) return WB2_CHAT_FIXED[id]
  const w = (d?.workers || []).find((x) => x.id === id)
  return w ? `${w.icon} ${w.name}` : String(id || '?')
}
function wb2ChatOptions(d) {
  const opts = [['*', '全部往来（只看）'], ['all', '大群聊 · 所有人'], ['boss', '老板·汐（私聊）']]
  for (const g of (d?.groups || [])) opts.push([g.id, `群 · ${g.name}（${g.members.length} 人）`])
  for (const w of (d?.workers || [])) if (w.id !== 'router') opts.push([w.id, `${w.icon} ${w.name}（私聊）`])
  return opts.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('')
}
function wb2WorkerStatus(d, id) {
  const w = (d?.workers || []).find((x) => x.id === id)
  return w?.status === 'working' || w?.status === 'running' ? '开工' : '关机'
}
function wb2ChatFeed(d, to) {
  const all = d?.messages || []
  if (to === '*') return all
  if (to === 'all') return all.filter((m) => m.to === 'all')
  if (to === 'boss') return all.filter((m) => m.kind !== 'group' && (m.to === 'boss' || m.from === 'boss'))
  if (String(to).startsWith('grp_')) return all.filter((m) => m.to === to || (m.from === to))
  return all.filter((m) => m.kind !== 'group' && (m.to === to || m.from === to))
}
function wb2ChatAvatar(d, id) {
  if (id === 'owner') return { ic: '主', color: '#e6b562' }
  if (id === 'boss') return { ic: '汐', color: '#57d9d0' }
  const w = (d?.workers || []).find((x) => x.id === id)
  return { ic: (w?.icon || '?').slice(0, 2), color: w?.color || '#8aa8e8' }
}
function wb2ChatText(t) {
  return esc(t).replace(/@([^\s@<]{1,12})/g, '<b class="w2c-at">@$1</b>')
}
function wb2ChatHtml(d, to) {
  const list = wb2ChatFeed(d, to)
  if (!list.length) return '<div class="w2c-empty">这个对话还没有消息。<span>说一句试试。</span></div>'
  let lastDay = ''
  return list.map((m) => {
    const mine = m.from === 'owner'
    const who = wb2ChatName(d, m.from)
    const av = wb2ChatAvatar(d, m.from)
    const day = new Date(m.at).toDateString()
    const sep = day !== lastDay ? `<div class="w2c-day">${esc(new Date(m.at).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' }))}</div>` : ''
    lastDay = day
    /* 2026-11-03 01:4x 主人：「私的标记要标出是私给谁」——不再只写一个「私」，
     * 直接写收件人：私 → 设计杂活 / 私 → 老板·汐。群消息照旧标「群」。 */
    const tag = (m.kind === 'group' || m.to === 'all' || String(m.to || '').startsWith('grp_'))
      ? '<span class="w2c-tag">群</span>'
      : `<span class="w2c-tag dm">私 → ${esc(wb2ChatName(d, m.to))}</span>`
    return `${sep}<div class="w2c-msg${mine ? ' mine' : ''}" data-from="${esc(m.from)}">
      <div class="w2c-ava" style="--av:${esc(av.color)}">${esc(av.ic)}</div>
      <div class="w2c-bub">
        <div class="w2c-head"><b>${esc(who)}</b>${tag}${(Array.isArray(m.mentions) && (m.mentions.includes('owner') || m.mentions.includes('all'))) ? '<span class="w2c-tag at">@你</span>' : ''}<i>${esc(hhmm(m.at))}</i></div>
        <p>${wb2ChatText(m.text)}</p>
      </div></div>`
  }).join('')
}

/* 2026-11-03 02:5x 主人：「聊天也要动态展示像真的在工作交流」——
 * 会话底部显示正在干活的工人（头像 + 正在做什么 + 呼吸小点），像对方正在输入。 */
function wb2TypingHtml(d, to) {
  const all = (wb2.data?.workers || []).filter((w) => w.status === 'working' || w.status === 'running')
  const grp = (d?.groups || []).find((g) => g.id === to)
  const rel = all.filter((w) => to === 'all' || to === w.id || (grp && (grp.members || []).includes(w.id)))
  if (!rel.length) return ''
  return `<div class="w2c-typing">${rel.slice(0, 3).map((w) => `<span class="w2c-ava sm" style="--av:${esc(w.color || '#8aa8e8')}">${esc(w.icon || '?')}</span>
    <b>${esc(w.name)}</b><span>正在做 ${esc(w.currentTask?.title || '手里的活')}</span>
    <i class="w2c-dots"><em></em><em></em><em></em></i>`).join('')}</div>`
}

/* ── 微信式会话列表（2026-11-03 01:0x 主人：「群聊能不能做成微信那样一个个点击，
 *    可以看群头像、群聊里面有哪些人，内部可以设置群公告@等权限…多个群聊可以共存」）──
 * 会话 = 大群 / 各个小组 / 老板私聊 / 每个工人私聊；点左边的条目切到那一个，右边只显示它的消息。 */
const WX_SEEN_KEY = 'wb2-chat-seen-v1'
function wxSeen() { try { return JSON.parse(localStorage.getItem(WX_SEEN_KEY) || '{}') } catch { return {} } }
function wxMarkSeen(id, at) { try { const m = wxSeen(); if (!m[id] || at > m[id]) m[id] = at; localStorage.setItem(WX_SEEN_KEY, JSON.stringify(m)) } catch { /* 隐私模式写不进就算了 */ } }
function wxUnread(d, id) { const at = wxSeen()[id] || ''; return (wb2ChatFeed(d, id) || []).filter((m) => m.at > at && m.from !== 'owner').length }
function wxConvsRaw(d) {
  const ws = (d?.workers || []).filter((x) => x.id !== 'router')
  const convs = [{
    id: 'all', name: '工坊大群', kind: 'group', icon: '潮', color: '#57d9d0',
    members: ws.map((x) => x.id), announcement: d?.announcement || null,
  }]
  for (const g of (d?.groups || [])) convs.push({ id: g.id, name: g.name, kind: 'group', icon: '群', color: '#b79cff', members: g.members || [], admin: g.admin, announcement: g.announcement || null })
  convs.push({ id: 'boss', name: '老板·汐', kind: 'dm', icon: '汐', color: '#57d9d0', members: ['boss'], bio: '本鱼：派单、验收、对外汇报' })
  for (const w of ws) convs.push({ id: w.id, name: w.name, kind: 'dm', icon: w.icon || '?', color: w.color || '#8aa8e8', members: [w.id], worker: w, bio: w.role || '' })
  return convs
}
/* 2026-11-03 01:3x 主人「重要的群聊放前面，可以上下移动」：pin=置顶顺序，order=普通顺序，
 * 都存在浏览器 localStorage；没排过的仍按最后消息时间。 */
const WX_ORDER_KEY = 'wb2-chat-order-v2'
function wxLayoutOrder() { try { const j = JSON.parse(localStorage.getItem(WX_ORDER_KEY) || '{}'); return { pin: Array.isArray(j.pin) ? j.pin : [], order: Array.isArray(j.order) ? j.order : [] } } catch { return { pin: [], order: [] } } }
function wxSaveLayout(o) { try { localStorage.setItem(WX_ORDER_KEY, JSON.stringify(o)) } catch { /* 隐私模式 */ } }
function wxApplyOrder(d, convs) {
  const st = wxLayoutOrder()
  const at = (arr, id) => { const i = arr.indexOf(id); return i < 0 ? 1e9 : i }
  const last = (id) => (wb2ChatFeed(d, id) || []).slice(-1)[0]?.at || ''
  /* 2026-11-03 01:2x 主人：「像微信一样有新消息的群聊或者聊天会自动排到上面」。
   * 置顶区永远最上（区内按最后消息时间，同时间才看手动顺序）；
   * 普通区：有未读的按最后消息时间倒序压在上面，没未读的才按手动拖过的顺序。
   * 点进去读过（未读清零）就回原位 —— 拖动仍然有用，新消息也不会被手动顺序钉死。 */
  return convs.slice().sort((a, b) => {
    const pa = st.pin.includes(a.id) ? 0 : 1, pb = st.pin.includes(b.id) ? 0 : 1
    if (pa !== pb) return pa - pb
    if (pa === 0) {
      /* 置顶区内部按手动顺序（置顶那一下 push 的顺序，拖过就是拖后的顺序），
       * 没进 pin 表的才按最后消息时间。 */
      const oa = at(st.pin, a.id), ob = at(st.pin, b.id)
      if (oa !== ob) return oa - ob
      return last(b.id).localeCompare(last(a.id))
    }
    const ua = wxUnread(d, a.id) > 0 ? 0 : 1, ub = wxUnread(d, b.id) > 0 ? 0 : 1
    if (ua !== ub) return ua - ub
    const dt = last(b.id).localeCompare(last(a.id))
    if (ua === 0) return dt || at(st.order, a.id) - at(st.order, b.id)
    const oa = at(st.order, a.id), ob = at(st.order, b.id)
    return oa !== ob ? oa - ob : dt
  })
}
function wxMoveConv(d, id, dir) {
  const st = wxLayoutOrder()
  const all = wxConvsRaw(d).map((c) => c.id)
  const pinned = st.pin.includes(id)
  if (!pinned && !st.order.length) st.order = all.filter((x) => !st.pin.includes(x))
  const arr = pinned ? st.pin : st.order
  let k = arr.indexOf(id)
  if (k < 0) { arr.push(id); k = arr.length - 1 }
  const j = k + dir
  if (j < 0 || j >= arr.length) return
  const t = arr[k]; arr[k] = arr[j]; arr[j] = t
  wxSaveLayout(st)
}
function wxPinConv(id) {
  const st = wxLayoutOrder()
  const i = st.pin.indexOf(id)
  if (i >= 0) st.pin.splice(i, 1)
  else st.pin.push(id)
  st.order = st.order.filter((x) => !st.pin.includes(x))
  wxSaveLayout(st)
}
/* 2026-11-03 01:3x 主人：「会话要可以拖动上下，而不是按键一个个移」。
 * 拖到哪就插到哪：同组内移动；拖出置顶区=取消置顶，拖进置顶区=置顶。 */
function wxReorderConv(d, src, dst) {
  if (!src || !dst || src === dst) return
  const st = wxLayoutOrder()
  const all = wxConvsRaw(d).map((c) => c.id)
  if (!st.order.length) st.order = all.filter((x) => !st.pin.includes(x))
  const sp = st.pin.includes(src), dp = st.pin.includes(dst)
  st.pin = st.pin.filter((x) => x !== src)
  st.order = st.order.filter((x) => x !== src)
  if (sp || dp) {
    const k = st.pin.indexOf(dst)
    st.pin.splice(k < 0 ? st.pin.length : k, 0, src)
  } else {
    const k = st.order.indexOf(dst)
    st.order.splice(k < 0 ? st.order.length : k, 0, src)
  }
  wxSaveLayout(st)
}
function wxConvs(d) { return wxApplyOrder(d, wxConvsRaw(d)) }
function wxLastText(d, id) {
  const m = (wb2ChatFeed(d, id) || []).slice(-1)[0]
  if (!m) return '<span class="wx-nomsg">还没说话</span>'
  const who = m.from === 'owner' ? '你：' : m.from === 'boss' ? '汐：' : ''
  return `<span>${esc(who)}${esc(String(m.text || '').replace(/\s+/g, ' ').slice(0, 30))}</span>`
}
function wxTime(d, id) {
  const m = (wb2ChatFeed(d, id) || []).slice(-1)[0]
  if (!m) return ''
  const t = Date.parse(m.at || 0)
  const today = new Date().toDateString() === new Date(t).toDateString()
  return today ? hhmm(m.at) : `${new Date(t).getMonth() + 1}/${new Date(t).getDate()}`
}
function wxListHtml(d, cur) {
  const convs = wxConvs(d)
  const pin = wxLayoutOrder().pin
  if (!convs.length) return '<div class="empty" style="padding:10px">还没有会话</div>'
  return convs.map((c) => {
    const n = wxUnread(d, c.id)
    const act = c.kind === 'dm' && c.worker ? (c.worker.active !== false) : true
    const isPin = pin.includes(c.id)
    return `<div class="wx-item${cur === c.id ? ' on' : ''}${act ? '' : ' off'}${isPin ? ' pinned' : ''}" data-conv="${esc(c.id)}" role="button" tabindex="0" draggable="true" title="${esc(c.name)}（拖动可换位置）">
      <span class="wx-ava" style="--av:${esc(c.color)}">${esc(c.icon)}${n ? `<i class="wx-ava-badge">${n > 99 ? '99+' : n}</i>` : ''}</span>
      <span class="wx-body"><b>${isPin ? '<span class="wx-pin">📌</span>' : ''}${esc(c.name)}${c.kind === 'dm' && !act ? '<i class="wx-off">离线</i>' : ''}</b><span class="wx-sub">${wxLastText(d, c.id)}</span></span>
      <span class="wx-tail"><em>${esc(wxTime(d, c.id))}</em>
        <span class="wx-ops"><button type="button" data-op="pin" title="${isPin ? '取消置顶' : '置顶'}">${isPin ? '★' : '☆'}</button></span>
      </span>
    </div>`
  }).join('')
}
function wxHeadHtml(d, c) {
  if (!c) return ''
  const who = c.kind === 'group'
    ? `${c.members.length} 人${c.admin ? ` · 管理员 ${esc(wb2ChatName(d, c.admin))}` : ''}${c.announcement?.text ? ` · 公告：${esc(String(c.announcement.text).slice(0, 26))}` : ''}`
    : esc(c.bio || (c.id === 'boss' ? '老板·汐' : ''))
  return `<span class="wx-h-ava" style="--av:${esc(c.color)}">${esc(c.icon)}</span>
    <div class="wx-h-body"><b>${esc(c.name)}</b><span>${who}</span></div>
    ${c.kind === 'group' ? `<button class="mini-btn" id="wx-setbtn">群设置</button>` : ''}`
}


/* 工人网络：神经元效果（2026-11-03 00:8x 主人：「大家的联系可以做成神经元，联络了出现信号」）。
 * 节点 = 主人 / 老板·汐 / 各工人；有人发消息，光点沿边跑一趟。点工人可直接开私聊。 */
let wb2Net = { raf: 0, cv: null, ctx: null, nodes: [], pulses: [], sig: '', w: 0, h: 0, view: { x: 0, y: 0, k: 1 }, suppress: false }
/* 2026-11-03 01:3x 主人：「工人网络可以再大一点清晰一点，我可以放大缩小移动」——
 * 画布坐标 = 布局坐标，缩放/平移只在绘制时套一层 transform；点击时反算回布局坐标。 */
function wb2NetZoomLabel() {
  const el = document.getElementById('w2c-net-k')
  if (el) el.textContent = `${Math.round(wb2Net.view.k * 100)}%`
}
function wb2NetZoomAt(f, mx, my) {
  const v = wb2Net.view || (wb2Net.view = { x: 0, y: 0, k: 1 })
  const k2 = Math.max(0.5, Math.min(3.5, v.k * f))
  if (Math.abs(k2 - v.k) < 0.001) return
  v.x = mx - (mx - v.x) * (k2 / v.k)
  v.y = my - (my - v.y) * (k2 / v.k)
  v.k = k2
  wb2NetZoomLabel()
}
function wb2NetStop() { if (wb2Net.raf) cancelAnimationFrame(wb2Net.raf); wb2Net.raf = 0 }
function wb2NetLayout(d, w, h) {
  /* 2026-11-03 01:2x 主人：「圆圈结构不好，能不能用金字塔类结构」「更加清晰」——
   * 改成组织树：主人 → 老板·汐 → 班组（横排药丸）→ 工人（点+名字）。
   * 跨班组的管理员（值守）只画一次，站在班组排最右端，虚线连到每个班组。
   * 关机的仍旧在右边暗栏。四层固定纵向，横向按列数自适应铺开。 */
  const all = (d.workers || []).filter((x) => x.id !== 'router')
  const list = all.filter((x) => x.active !== false)
  const off = all.filter((x) => x.active === false)
  const byId = new Map(list.map((x) => [x.id, x]))
  const live = (wr) => wr.status === 'working' || wr.status === 'running'
  const bad = (wr) => wr.status === 'stale'
  const offW = off.length ? Math.min(Math.max(116, w * 0.12), 188) : 0
  const mainW = Math.max(240, w - offW)
  const nodes = []

  const raw = (d.crews && d.crews.length) ? d.crews : (d.groups || [])
  const crews = raw.map((c, i) => {
    const admins = (c.admins || []).filter((id) => byId.has(id))
    const ids = [...(c.members || []), ...(c.reviewer ? [c.reviewer] : []), ...admins]
      .filter((id, k, a) => byId.has(id) && a.indexOf(id) === k)
    return { id: c.id || `c${i}`, name: c.name || `班组 ${i + 1}`, members: ids, reviewer: c.reviewer || '', admins, live: ids.some((id) => { const wr = byId.get(id); return wr && live(wr) }) }
  }).filter((c) => c.members.length)

  /* 每个班组都在的管理员（值守）：只画一次。 */
  const adminAll = new Set()
  if (crews.length > 1) for (const id of (crews[0].admins || [])) if (crews.every((c) => c.admins.includes(id))) adminAll.add(id)

  const topY = Math.max(20, h * 0.075)
  const bossY = Math.max(topY + 44, h * 0.25)
  const crewY = Math.max(bossY + 56, h * 0.47)
  const workY = Math.max(crewY + 68, h * 0.71)
  const cx = mainW / 2
  nodes.push({ id: 'owner', label: '主人', x: cx, y: topY, r: 8, color: '#ffd479', kind: 'owner', fixed: true })
  nodes.push({ id: 'boss', label: '老板·汐', x: cx, y: bossY, r: 11, color: '#57d9d0', kind: 'boss', fixed: true })

  const cols = crews.length
  /* 2026-11-03 01:2x 主人：「网络的宽度可以自适应变宽」——
   * 不再封顶 300，班组有几列就把整条画布铺满；人多了横向自己撑开。 */
  const colGap = Math.max(120, (mainW - 96) / Math.max(1, cols))
  const startX = cx - (cols - 1) * colGap / 2

  crews.forEach((c, i) => {
    const x = startX + i * colGap
    c.x = x
    c.nodeId = `crew_${c.id}`
    const mem = c.members.filter((id) => !adminAll.has(id))
    nodes.push({ id: c.nodeId, label: c.name, x, y: crewY, r: 12, kind: 'crew', crewId: c.id, live: c.live, count: mem.length })
    const n = mem.length
    const spread = Math.min(98, colGap * 0.44)
    mem.forEach((id, j) => {
      const wr = byId.get(id)
      if (!wr) return
      nodes.push({
        id, label: wr.name, x: x + (n === 1 ? 0 : (j - (n - 1) / 2) * spread), y: workY, r: 7,
        color: wr.color || '#8aa8e8', kind: 'worker', crew: c.id, crewNode: c.nodeId, on: live(wr), bad: bad(wr), mark: c.reviewer === id,
      })
    })
  })
  /* 跨班组管理员站在老板这一排的右边（监事会），虚线撒到每个班组，
   * 不从班组排横穿过去，免得线压在药丸和名字上。 */
  /* 2026-11-03 01:2x 主人：「管理员放到偏中间，当然不挡住老板的位置」——
   * 横坐标取「老板到最右班组」之间偏左，纵坐标在老板和班组两排之间偏上。 */
  const ax0 = cx + Math.max(150, (cols - 1) * colGap * 0.26)
  const adm = [...adminAll]
  adm.forEach((id, i) => {
    const wr = byId.get(id)
    if (!wr) return
    /* 多个管理员时横排摊开，间距按人数自适应（一个人居中）。 */
    const spread = 118
    nodes.push({
      id, label: wr.name, x: ax0 + (i - (adm.length - 1) / 2) * spread, y: bossY + (crewY - bossY) * 0.42,
      r: 7, color: wr.color || '#ff7b7b', kind: 'worker',
      admin: true, on: live(wr), bad: bad(wr), adminOf: crews.map((c) => c.nodeId),
    })
  })

  const offGap = off.length <= 1 ? 0 : Math.min(28, (h - 58) / (off.length - 1))
  off.forEach((wr, j) => {
    const y = off.length === 1 ? Math.max(52, h * 0.52) : 46 + offGap * j
    nodes.push({ id: wr.id, label: wr.name, x: w - offW / 2, y, r: 5, color: '#4b5666', kind: 'worker', on: false, off: true })
  })
  nodes.crews = crews
  nodes.offW = offW
  nodes.colGap = colGap
  return nodes
}
function wb2NetPulse(m) {
  if (!wb2Net.nodes.length) return
  const has = new Set(wb2Net.nodes.map((n) => n.id))
  if (!has.has(m.from)) return
  const now = performance.now()
  if (m.to === 'all') {
    for (const n of wb2Net.nodes) {
      if (n.kind !== 'worker' || n.id === m.from) continue
      wb2Net.pulses.push({ from: m.from, to: n.id, t0: now + Math.random() * 160, dur: 950, color: '#9fe3d8' })
    }
  } else if (has.has(m.to)) {
    wb2Net.pulses.push({ from: m.from, to: m.to, t0: now, dur: 900, color: m.from === 'owner' ? '#ffd479' : '#9fe3d8' })
  } else {
    /* 群消息：网络图看的就是「激活班组群里的动静」——光点从发言人沿着班组树跑给同组的人。 */
    const d = wb2Net.data || {}
    const g = (d.groups || []).find((x) => x.id === m.to)
    if (!g) return
    const crew = (d.crews || []).find((c) => c.groupId === g.id || c.name === g.name)
    const ids = crew ? [...(crew.members || []), ...(crew.reviewer ? [crew.reviewer] : []), ...(crew.admins || [])] : g.members || []
    for (const id of ids) {
      if (id === m.from || !has.has(id)) continue
      wb2Net.pulses.push({ from: m.from, to: id, t0: now + Math.random() * 140, dur: 900, color: '#ffd479' })
    }
    if (has.has('boss') && m.from !== 'boss') wb2Net.pulses.push({ from: m.from, to: 'boss', t0: now + 120, dur: 800, color: '#9fe3d8' })
  }
}
function wb2NetDraw() {
  const cv = wb2Net.cv
  const ctx = wb2Net.ctx
  if (!cv || !ctx || !cv.isConnected) { wb2NetStop(); return }
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const w = cv.clientWidth, h = cv.clientHeight
  if (!w || !h) { wb2Net.raf = requestAnimationFrame(wb2NetDraw); return }
  if (w !== wb2Net.w || h !== wb2Net.h || cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    wb2Net.w = w; wb2Net.h = h
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr)
    wb2Net.nodes = wb2NetLayout(wb2Net.data || {}, w, h)
  }
  const v = wb2Net.view || (wb2Net.view = { x: 0, y: 0, k: 1 })
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  ctx.setTransform(dpr * v.k, 0, 0, dpr * v.k, dpr * v.x, dpr * v.y)
  const FONT = '"PingFang SC",-apple-system,BlinkMacSystemFont,sans-serif'
  const by = new Map(wb2Net.nodes.map((n) => [n.id, n]))
  const crews = wb2Net.nodes.crews || []
  const offW = wb2Net.nodes.offW || 0
  const rx = wb2Net.nodes.rx || 0
  const ry = wb2Net.nodes.ry || 0
  const boss = by.get('boss')
  const own = by.get('owner')
  const now = performance.now()
  const offNodes = wb2Net.nodes.filter((n) => n.off)
  const chipRects = []

  /* 2026-11-03 01:2x 主人：「圆圈结构不好，能不能用金字塔类结构」「更加清晰」——
   * 连线就是组织关系：主人→老板、老板→各班组、班组→组里的人；
   * 跨班组的管理员用金色虚线连到它管的每个班组。 */
  const line = (a, b, style, width = 1, dash = null) => {
    if (!a || !b) return
    ctx.strokeStyle = style; ctx.lineWidth = width
    if (dash) ctx.setLineDash(dash)
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke()
    if (dash) ctx.setLineDash([])
  }
  if (own && boss) line(own, boss, 'rgba(255,212,121,.34)', 1.6)
  for (const n of wb2Net.nodes) if (n.kind === 'crew') line(boss, n, 'rgba(200,170,255,.34)', 1.2)
  for (const n of wb2Net.nodes) {
    if (n.kind !== 'worker' || n.off) continue
    if (n.crewNode) line(by.get(n.crewNode), n, 'rgba(155,170,205,.5)', 1)
    if (n.adminOf) for (const cid of n.adminOf) {
      const cn = by.get(cid)
      if (!cn) continue
      line(n, { x: cn.x, y: cn.y - 16 }, 'rgba(255,212,121,.28)', 1, [3, 4])
    }
  }

  wb2Net.pulses = wb2Net.pulses.filter((p) => now - p.t0 < p.dur)
  for (const p of wb2Net.pulses) {
    const a = by.get(p.from), b = by.get(p.to)
    if (!a || !b) continue
    const k = Math.max(0, Math.min(1, (now - p.t0) / p.dur))
    const x = a.x + (b.x - a.x) * k, y = a.y + (b.y - a.y) * k
    ctx.strokeStyle = 'rgba(159,227,216,.30)'; ctx.lineWidth = 1
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(x, y); ctx.stroke()
    ctx.beginPath(); ctx.arc(x, y, 3.2, 0, Math.PI * 2)
    ctx.fillStyle = p.color; ctx.shadowColor = p.color; ctx.shadowBlur = 14; ctx.fill(); ctx.shadowBlur = 0
  }

  const onN = wb2Net.nodes.filter((n) => n.kind === 'worker' && !n.off).length
  ctx.textAlign = 'left'; ctx.fillStyle = 'rgba(87,217,208,.62)'; ctx.font = `11px ${FONT}`
  ctx.fillText(`开机中 ${onN}`, 12, 18)
  ctx.textAlign = 'right'
  if (offNodes.length) {
    const x0 = w - offW + 6
    ctx.strokeStyle = 'rgba(120,135,160,.16)'; ctx.lineWidth = 1; ctx.setLineDash([4, 5])
    ctx.beginPath(); ctx.moveTo(x0, 26); ctx.lineTo(x0, h - 12); ctx.stroke(); ctx.setLineDash([])
    ctx.fillStyle = 'rgba(150,165,185,.55)'; ctx.font = `11px ${FONT}`
    ctx.fillText(`未激活 ${offNodes.length}`, w - 12, 18)
  } else {
    ctx.fillStyle = 'rgba(120,140,160,.4)'; ctx.font = `11px ${FONT}`
    ctx.fillText('全部开机', w - 12, 18)
  }

  /* 2026-11-03 01:2x 主人：「文字不能和图案重叠」「要自适应排布」——
   * 每个名字沿法线往外摆：先近后远试四档，撞了名字/点/班组牌子/画布边就再挪；
   * 四档都摆不下就翻到内侧（离圆心近一点）。每帧重算一次，节点/画布变了也跟得上。 */
  const labelRects = []
  const hitRect = (r) => labelRects.some((p) => !(r.x2 < p.x1 - 2 || r.x1 > p.x2 + 2 || r.y2 < p.y1 - 2 || r.y1 > p.y2 + 2))
  const hitChip = (r) => chipRects.some((p) => !(r.x2 < p.x1 - 2 || r.x1 > p.x2 + 2 || r.y2 < p.y1 - 2 || r.y1 > p.y2 + 2))
  const hitNode = (n, r) => wb2Net.nodes.some((m) => {
    if (m.off || m === n) return false
    const cx2 = Math.min(Math.max(m.x, r.x1), r.x2), cy2 = Math.min(Math.max(m.y, r.y1), r.y2)
    return Math.hypot(m.x - cx2, m.y - cy2) < m.r + 5
  })
  ctx.font = `13px ${FONT}`
  for (const n of wb2Net.nodes) {
    if (n.off || n.kind === 'crew') continue
    /* 金字塔里名字默认放点下面；下面没位置就换上面/左/右，撞上别的字或点就再试下一条。 */
    const nm = n.label.length > 8 ? n.label.slice(0, 8) : n.label
    const tw = ctx.measureText(nm).width
    const cand = [
      { dx: 0, dy: n.r + 15, align: 'center' },
      { dx: 0, dy: n.r + 33, align: 'center' },
      { dx: 0, dy: -(n.r + 9), align: 'center' },
      { dx: n.r + 9, dy: 4, align: 'left' },
      { dx: -(n.r + 9), dy: 4, align: 'right' },
    ]
    let best = null
    for (const c of cand) {
      const lx = n.x + c.dx, ly = n.y + c.dy
      const r = {
        x1: c.align === 'left' ? lx : c.align === 'right' ? lx - tw : lx - tw / 2,
        x2: c.align === 'left' ? lx + tw : c.align === 'right' ? lx : lx + tw / 2,
        y1: ly - 12, y2: ly + 3,
      }
      if (r.x1 < 4 || r.x2 > w - 4 || r.y1 < 4 || r.y2 > h - 4) continue
      if (hitRect(r) || hitChip(r) || hitNode(n, r)) continue
      best = { lx, ly, r, align: c.align }
      break
    }
    if (!best) {
      const lx = Math.min(Math.max(n.x, tw / 2 + 6), w - tw / 2 - 6)
      const ly = Math.min(Math.max(n.y + n.r + 15, 14), h - 6)
      best = { lx, ly, r: { x1: lx - tw / 2, x2: lx + tw / 2, y1: ly - 12, y2: ly + 3 }, align: 'center' }
    }
    labelRects.push(best.r)
    n._lx = best.lx; n._ly = best.ly; n._alt = best.align; n._tw = tw
  }

  for (const n of wb2Net.nodes) {
    if (n.off) {
      ctx.globalAlpha = 0.42
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2); ctx.fillStyle = n.color; ctx.fill()
      ctx.textAlign = 'left'; ctx.fillStyle = 'rgba(150,165,185,.55)'; ctx.font = `10px ${FONT}`
      ctx.fillText(n.label.length > 8 ? n.label.slice(0, 8) : n.label, n.x + 11, n.y + 3.5)
      ctx.globalAlpha = 1
      continue
    }
    if (n.kind === 'crew') {
      /* 班组画成药丸：名字写在里面，四周留白，和节点/名字都不打架。 */
      ctx.font = `13px ${FONT}`
      const label = `${n.label} · ${n.count}`
      const tw = ctx.measureText(label).width
      const bw = tw + 24, bh = 26
      ctx.beginPath()
      if (ctx.roundRect) ctx.roundRect(n.x - bw / 2, n.y - bh / 2, bw, bh, 13); else ctx.rect(n.x - bw / 2, n.y - bh / 2, bw, bh)
      ctx.fillStyle = 'rgba(32,25,52,.96)'; ctx.fill()
      ctx.strokeStyle = n.live ? 'rgba(105,214,165,.9)' : 'rgba(200,170,255,.55)'; ctx.lineWidth = n.live ? 1.6 : 1.2; ctx.stroke()
      ctx.fillStyle = n.live ? '#d8fff1' : '#e8dcff'; ctx.textAlign = 'center'
      ctx.fillText(label, n.x, n.y + 4.5)
      continue
    }
    if (n.bad) {
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 4.5, 0, Math.PI * 2)
      ctx.strokeStyle = 'rgba(255,123,123,.85)'; ctx.lineWidth = 1.6; ctx.stroke()
    }
    ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2)
    ctx.fillStyle = n.color; ctx.shadowColor = n.color; ctx.shadowBlur = n.kind === 'worker' ? 7 : 14; ctx.fill(); ctx.shadowBlur = 0
    if (n.kind === 'worker') {
      if (n.on) {
        const pulse = 0.5 + 0.5 * Math.sin(now / 420)
        ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 3.2 + pulse * 2, 0, Math.PI * 2)
        ctx.strokeStyle = `rgba(105,214,165,${0.14 + pulse * 0.24})`; ctx.lineWidth = 1.3; ctx.stroke()
      }
      ctx.beginPath(); ctx.arc(n.x + n.r + 5, n.y - n.r - 4, 2.4, 0, Math.PI * 2)
      ctx.fillStyle = n.bad ? '#ff7b7b' : n.on ? '#69d6a5' : '#5b6b80'; ctx.fill()
    }
    if (n.admin) {
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 5.2, 0, Math.PI * 2)
      ctx.strokeStyle = 'rgba(255,212,121,.5)'; ctx.lineWidth = 1.2; ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([])
    }
    const nm = n.label.length > 8 ? n.label.slice(0, 8) : n.label
    const lx = n._lx != null ? n._lx : n.x
    const ly = n._ly != null ? n._ly : n.y + n.r + 15
    ctx.textAlign = n._alt || 'center'
    ctx.fillStyle = n.bad ? 'rgba(255,190,190,.98)' : n.on ? 'rgba(224,248,240,1)' : 'rgba(205,217,230,.9)'
    ctx.font = `13px ${FONT}`
    ctx.fillText(nm, lx, ly)
    if (n.mark) { ctx.fillStyle = 'rgba(183,156,255,.75)'; ctx.font = `9px ${FONT}`; ctx.fillText('复核', lx + (n._tw || nm.length * 10.6) + 3, ly) }
    if (n.admin) { ctx.fillStyle = 'rgba(255,212,121,.9)'; ctx.font = `10px ${FONT}`; ctx.fillText('管', lx + (n._tw || nm.length * 10.6) + 3, ly) }
  }
  ctx.globalAlpha = 1
  wb2Net.raf = requestAnimationFrame(wb2NetDraw)
}
function wb2NetStart(d) {
  const cv = $('#w2c-net')
  if (!cv) return
  wb2Net.data = d
  wb2Net.cv = cv
  wb2Net.ctx = cv.getContext('2d')
  wb2Net.w = cv.clientWidth || 320; wb2Net.h = cv.clientHeight || 300
  cv.width = Math.round(wb2Net.w * Math.min(2, window.devicePixelRatio || 1))
  cv.height = Math.round(wb2Net.h * Math.min(2, window.devicePixelRatio || 1))
  wb2Net.nodes = wb2NetLayout(d, wb2Net.w, wb2Net.h)
  wb2Net.view = { x: 0, y: 0, k: 1 }
  wb2NetZoomLabel()
  /* 2026-11-03 02:3x 主人：「网络加一个锁定按钮，不然容易误触划到」——
   * 默认锁住（只认点击名片），要缩放拖动先点一下解锁；状态存 localStorage。 */
  wb2Net.locked = localStorage.getItem('wb2-net-locked') !== '0'
  const wrap = cv.closest('.w2c-net-wide')
  const tools = wrap ? wrap.querySelector('.w2c-net-tools') : null
  const lockBtn = document.getElementById('w2c-net-lock')
  const applyLock = () => {
    if (lockBtn) { lockBtn.textContent = wb2Net.locked ? '🔒 锁' : '🔓 开'; lockBtn.classList.toggle('on', wb2Net.locked) }
    cv.classList.toggle('locked', Boolean(wb2Net.locked))
  }
  applyLock()
  if (tools) {
    tools.onclick = (e) => {
      const z = e.target.closest('[data-z]')?.dataset.z
      if (!z) return
      if (z === 'lock') {
        wb2Net.locked = !wb2Net.locked
        try { localStorage.setItem('wb2-net-locked', wb2Net.locked ? '1' : '0') } catch { /* 隐身模式 */ }
        applyLock(); return
      }
      if (z === 'reset') { wb2Net.view = { x: 0, y: 0, k: 1 }; wb2NetZoomLabel(); return }
      wb2NetZoomAt(z === 'in' ? 1.25 : 1 / 1.25, cv.clientWidth / 2, cv.clientHeight / 2)
    }
  }
  cv.onwheel = (e) => {
    if (wb2Net.locked) return
    e.preventDefault()
    const r = cv.getBoundingClientRect()
    wb2NetZoomAt(e.deltaY < 0 ? 1.14 : 1 / 1.14, e.clientX - r.left, e.clientY - r.top)
  }
  cv.ondblclick = () => { wb2Net.view = { x: 0, y: 0, k: 1 }; wb2NetZoomLabel() }
  /* 拖动平移：指针按下记起点，移动只改 view；移动超过 5px 就不当点击（免得拖完弹名片）。 */
  let drag = null
  cv.addEventListener('pointerdown', (e) => {
    if (wb2Net.locked || e.button !== 0) return
    drag = { x: e.clientX, y: e.clientY, vx: wb2Net.view.x, vy: wb2Net.view.y, moved: 0 }
    cv.classList.add('dragging')
    try { cv.setPointerCapture(e.pointerId) } catch { /* 老浏览器 */ }
  })
  cv.addEventListener('pointermove', (e) => {
    if (!drag) return
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y
    drag.moved = Math.max(drag.moved, Math.abs(dx) + Math.abs(dy))
    wb2Net.view.x = drag.vx + dx
    wb2Net.view.y = drag.vy + dy
  })
  const endDrag = () => {
    if (!drag) return
    wb2Net.suppress = drag.moved > 5
    drag = null
    cv.classList.remove('dragging')
  }
  cv.addEventListener('pointerup', endDrag)
  cv.addEventListener('pointercancel', endDrag)
  cv.onclick = (e) => {
    if (wb2Net.suppress) { wb2Net.suppress = false; return }
    const v = wb2Net.view
    const wx = (e.offsetX - v.x) / v.k, wy = (e.offsetY - v.y) / v.k
    let best = null, bd = 22
    for (const n of wb2Net.nodes) {
      const dist = Math.hypot(wx - n.x, wy - n.y)
      if (dist < bd) { bd = dist; best = n }
    }
    if (!best || best.kind !== 'worker') return
    wb2ChatCard(wb2Net.data, best.id)
  }
  if (!wb2Net.raf) wb2Net.raf = requestAnimationFrame(wb2NetDraw)
}

function wb2ChatRoleName(r) { return r === 'root' ? '满权限' : r === 'admin' ? '管理员' : '普通工人' }
const WB2_CAP_NAME = { chat: '聊天', dm: '私聊', group: '群聊', announce: '发公告', roles: '改权限', see_all: '看全部', see_worker_chat: '看工人交流', rescue: '救火', create_worker: '造工人', manage_workers: '管工人' }
/* 群名片（2026-11-03 01:0x 主人：「每人一个头像简介，点进去私信」）：点成员/网络节点弹这张卡。 */
function wb2ChatCard(d, id) {
  const card = document.getElementById('w2c-card')
  if (!card || !d) return
  if (card.dataset.id === id && !card.hidden) { card.hidden = true; return }
  const m = (d.members || []).find((x) => x.id === id)
  const w = (d.workers || []).find((x) => x.id === id)
  if (!m) return
  const bio = id === 'owner' ? '人类主人：最高权限，直接对本鱼说话。' : id === 'boss' ? '本鱼：工坊的老板，派单、验收、对外汇报。' : (w?.role || '工坊成员')
  const caps = (m.caps || []).map((c) => WB2_CAP_NAME[c] || c).join(' · ')
  card.dataset.id = id
  card.hidden = false
  const st = id === 'owner' || id === 'boss' ? '开工' : wb2WorkerStatus(d, id)
  const isFixed = id === 'owner' || id === 'boss'
  const act = isFixed ? true : (w?.active !== false)
  card.innerHTML = `<button class="w2c-card-x" id="w2c-card-x">×</button>
    <div class="w2c-card-top"><span class="w2c-ava big" style="--av:${esc(m.color || '#8aa8e8')}">${esc(m.icon || '?')}</span>
      <div><b>${esc(m.name)}</b><span class="w2c-role ${esc(m.chatRole || 'worker')}">${wb2ChatRoleName(m.chatRole)}</span>
      <span class="w2c-status ${act ? 'on' : ''}">${act ? '已激活' : '未激活'}${isFixed ? '' : ` · ${st === '开工' ? '正在干活' : '待命'}`}</span></div></div>
    <p class="w2c-bio">${esc(bio)}</p>
    ${(w?.tags || []).length ? `<div class="w2c-tags">${w.tags.map((t) => `<span>${esc(t)}</span>`).join('')}</div>` : ''}
    <div class="w2c-caps"><b>权限</b>${esc(caps)}</div>
    <div class="w2c-card-foot"><button class="mini-btn" id="w2c-card-dm">私聊</button>
      ${isFixed ? '' : `<button class="mini-btn${act ? '' : ' primary'}" id="w2c-card-toggle">${act ? '关机' : '开机'}</button>`}
      ${!isFixed && st === '关机' && act ? '<button class="mini-btn" id="w2c-card-wake">开机待命</button>' : ''}
      ${m.chatRole !== 'root' && !isFixed ? `<select id="w2c-card-role"><option value="worker">普通工人</option><option value="admin">管理员</option><option value="root">满权限</option></select>` : ''}</div>`
  const sel = document.getElementById('w2c-card-role')
  if (sel) {
    sel.value = m.chatRole
    sel.onchange = async () => {
      try {
        const r = await API('/api/workbench/chat/role', { method: 'POST', body: JSON.stringify({ id, role: sel.value }) })
        if (r.ok) { wb2Chat.sig = ''; wb2Chat.redraw?.(); wb2ChatCard(d, id) } else alert(`没改成：${r.error || ''}`)
      } catch (e) { alert(`没改成：${e.message}`) }
    }
  }
  document.getElementById('w2c-card-dm').onclick = () => {
    wb2Chat.to = id
    wb2Chat.sig = ''
    card.hidden = true
    wb2Chat.redraw?.()
  }
  const toggleBtn = document.getElementById('w2c-card-toggle')
  if (toggleBtn) toggleBtn.onclick = async () => {
    toggleBtn.disabled = true
    try {
      const r = await API('/api/workbench/worker', { method: 'POST', body: JSON.stringify({ id, active: !act }) })
      if (r.ok) { card.hidden = true; wb2Chat.sig = ''; chatRefresh() } else alert(`没改成：${r.error || ''}`)
    } catch (e) { alert(`没改成：${e.message}`) }
    toggleBtn.disabled = false
  }
  const wakeBtn = document.getElementById('w2c-card-wake')
  if (wakeBtn) wakeBtn.onclick = async () => {
    wakeBtn.disabled = true
    try {
      const r = await API('/api/workbench/wake', { method: 'POST', body: JSON.stringify({ ids: [id] }) })
      wakeBtn.textContent = r.ok ? '已开机' : '没开成'
      wb2Chat.sig = ''
      setTimeout(() => chatRefresh(), 1200)
    } catch (e) { wakeBtn.textContent = '没开成' }
    wakeBtn.disabled = false
  }
  document.getElementById('w2c-card-x').onclick = () => { card.hidden = true }
}

/* 2026-11-03 01:3x 主人：「每个工人的状态可以弄一行，我可以激活和关机」——
 * 一人一行：头像 / 名字 / 状态 + 在手任务 / 开机·关机按钮（写 workers.json 的 active）。 */
function wb2RosterHtml(s) {
  const ws = (s.workers || []).filter((w) => w.id !== 'router')
  if (!ws.length) return '<div class="empty" style="padding:8px 12px">没有工人。</div>'
  return ws.map((w) => {
    const on = w.active !== false
    const st = w.status === 'working' || w.status === 'running' ? 'busy'
      : w.status === 'stale' ? 'bad' : on ? 'idle' : 'off'
    const label = st === 'busy' ? '干活中' : st === 'bad' ? '卡住' : on ? '待命' : '关机'
    const task = w.currentTask?.title ? ` · ${w.currentTask.title}` : ''
    const wcost = s.costs?.workers?.[w.id]
    const costTxt = wcost && wcost.cost > 0 ? ` · 今日 ¥${wcost.cost.toFixed(2)}（${wcost.calls} 次）` : ''
    /* 2026-11-03 01:2x 主人：「那值守是干啥的」——它没有独立进程，真正的看门狗在控制台里
     * 每 60 秒扫一遍。这一行不再给「开机/关机」这种假开关，直接显示那只狗的实时状态。 */
    if (w.id === 'watchdog') {
      const wd = s.watchdog || {}
      const at = wd.at ? hhmm(wd.at) : '还没扫过'
      const stuck = wd.last?.stuck || 0
      return `<div class="w2c-row idle" data-id="watchdog">
        <span class="w2c-ava sm" style="--av:${esc(w.color || '#ff7b7b')}">${esc(w.icon || '◐')}</span>
        <b>${esc(w.name)}</b><em>常驻看门 · 每 60 秒 · 上次 ${esc(at)} · ${stuck ? `抓到 ${stuck} 单` : '没抓到问题'}</em>
        <button type="button" class="mini-btn w2c-row-btn" data-wd-scan="1">现在扫</button></div>`
    }
    /* 2026-11-03 01:3x 主人：「你要能看到每个工人具体工作的情况，比如工具调用思考信息」。 */
    return `<div class="w2c-row ${st}" data-id="${esc(w.id)}">
      <span class="w2c-ava sm" style="--av:${esc(w.color || '#8aa8e8')}">${esc(w.icon || '?')}</span>
      <b>${esc(w.name)}</b><em>${esc(label)}${esc(task)}${esc(costTxt)}</em>
      <button type="button" class="mini-btn w2c-row-btn" data-sess="${esc(w.id)}">会话</button>
      <button type="button" class="mini-btn w2c-row-btn" data-toggle="${esc(w.id)}">${on ? '关机' : '开机'}</button></div>`
  }).join('')
}

/* 看工人会话（2026-11-03 01:3x 主人：「比如工具调用思考信息等等就像我看会话一样」）。
 * 数据源是工人自己的 dsh 会话文件（只读、本机解压），面板每 5 秒追一次。 */
let wb2SessTimer = 0
let wb2SessId = ''
function wb2SessionHtml(r) {
  if (!r?.ok) return `<div class="empty" style="padding:12px">${esc(r?.error || '读不到会话')}</div>`
  const cut = (x, n = 420) => { const t = String(x || ''); return t.length > n ? t.slice(0, n) + ' …' : t }
  return `<div class="w2s-head"><b>${esc(r.worker)}</b><span>${esc(r.sessionId || '')} · 共 ${r.total} 条 · 显示最后 ${(r.timeline || []).length}</span></div>
    <div class="w2s-body">${(r.timeline || []).map((e) => {
      const t = hhmm(e.at)
      if (e.kind === 'think') return `<div class="w2s-e think"><i>${t} 想</i><p>${esc(cut(e.text))}</p></div>`
      if (e.kind === 'say') return `<div class="w2s-e say"><i>${t} 说</i><p>${esc(cut(e.text))}</p></div>`
      if (e.kind === 'call') {
        let a = e.args
        try { const j = JSON.parse(e.args); a = j.command || j.description || e.args } catch { /* 原文 */ }
        return `<div class="w2s-e call"><i>${t} 调 ${esc(e.name)}</i><p><code>${esc(cut(a, 700))}</code></p></div>`
      }
      if (e.kind === 'result') return `<div class="w2s-e result${e.isError ? ' err' : ''}"><i>${t} ${e.isError ? '✖' : '←'}</i><p>${esc(cut(e.text, 700))}</p></div>`
      return `<div class="w2s-e think"><i>${t} 收</i><p>${esc(cut(e.text))}</p></div>`
    }).join('') || '<div class="empty" style="padding:12px">这段会话还没有事件</div>'}</div>`
}
async function wb2SessionRefresh() {
  const box = document.getElementById('w2s-panel')
  if (!box || !wb2SessId) return
  try {
    const r = await API(`/api/workbench/session?id=${encodeURIComponent(wb2SessId)}&tail=120`)
    const bodyEl = box.querySelector('.w2s-wrap')
    if (bodyEl) bodyEl.innerHTML = wb2SessionHtml(r)
  } catch (e) {
    const bodyEl = box.querySelector('.w2s-wrap')
    if (bodyEl) bodyEl.innerHTML = `<div class="empty" style="padding:12px">${esc(e.message || '读不到')}</div>`
  }
}
function openWorkerSession(id) {
  wb2SessId = id
  let box = document.getElementById('w2s-panel')
  if (!box) {
    box = document.createElement('div')
    box.id = 'w2s-panel'
    box.className = 'w2s-panel'
    box.innerHTML = `<div class="w2s-bar"><b id="w2s-title">会话</b><span id="w2s-sub"></span>
      <button type="button" class="mini-btn" id="w2s-close">关闭</button></div>
      <div class="w2s-wrap"><div class="empty" style="padding:12px">读会话…</div></div>`
    document.body.appendChild(box)
    box.querySelector('#w2s-close').onclick = () => {
      clearInterval(wb2SessTimer)
      wb2SessTimer = 0
      box.remove()
    }
  }
  const title = box.querySelector('#w2s-title')
  if (title) title.textContent = `${id} · 会话`
  wb2SessionRefresh()
  if (!wb2SessTimer) wb2SessTimer = setInterval(wb2SessionRefresh, 5000)
}

function wb2Render(body, s) {
  wb2.data = s
  wb2.sig = wb2Sig(s)
  /* 2026-11-03 01:3x 主人：「点击命令路由，那个标没过去还是在全部」——
   * 重绘签名漏了 wb2.who：点筛选后签名没变 → 工人条不重画，「全部」一直亮着。 */
  const wsig = JSON.stringify([
    wb2.who,
    (s.workers || []).map((w) => [w.id, w.status, w.currentTask?.id || '']),
    wb2.mem ? [wb2.mem.tags, wb2.mem.topic] : null,
  ])
  if (wsig !== wb2.wsig) { $('#w2-workers', body).innerHTML = wb2WorkersHtml(s); wb2.wsig = wsig }
  const rowsEl = $('#w2c-rows', body)
  if (rowsEl) {
    const rsig = JSON.stringify([(s.workers || []).map((w) => [w.id, w.active !== false, w.status, w.currentTask?.title || '']), s.watchdog?.at || '', s.watchdog?.last?.stuck || 0])
    if (rsig !== wb2.rsig) { rowsEl.innerHTML = wb2RosterHtml(s); wb2.rsig = rsig }
  }
  $('#w2-mem', body).innerHTML = wb2MemHtml(s)
  const clear = $('#w2-mem-clear', body)
  if (clear) clear.onclick = () => { wb2.mem = null; if (wb2Refresh) wb2Refresh() }
  $('#w2-stats', body).innerHTML = wb2Stat(s)
  $('#w2-project', body).innerHTML = wb2ProjectHtml(s)
  $('#w2-router', body).innerHTML = s.router
    ? `<b>命令路由</b><span>${esc(s.router)}</span>`
    : '<b>命令路由</b><span class="muted">还没派过单。右边写一单试试。</span>'
  const flow = $('#w2-flow', body)
  const top = flow.scrollTop
  flow.innerHTML = wb2FlowHtml(s)
  flow.scrollTop = top
  const who = wb2.who ? ($('#w2-workers', body).querySelector(`[data-who="${wb2.who}"]`)?.textContent.trim() || wb2.who) : '全部'
  $('#w2-flow-note', body).textContent = `${wb2FilteredTasks(s).length} 单 · 看 ${who}${wb2.mem ? ' · 记忆筛选' : ''}`
  /* 2026-11-03 02:2x 主人：「需你处理 5 件那个是啥啊去掉，这种应该你来处理不用放到控制台」→ 已从页面删掉。 */
  const rcEl = $('#w2-receipts', body); if (rcEl) rcEl.innerHTML = wb2Receipts(s)
  const doneN = (s.tasks || []).filter((t) => t.status === 'done' && t.brief).length
  const rcN = $('#w2-receipt-n', body); if (rcN) rcN.textContent = doneN ? `${doneN} 条` : ''
  const wdEl = $('#w2-watch', body); if (wdEl) wdEl.innerHTML = wb2Watch(s)
  const sgEl = $('#w2-signals', body); if (sgEl) sgEl.innerHTML = wb2Signals(s)
  $('#w2-stamp', body).textContent = `最后刷新 ${hhmm(new Date().toISOString())}${UI_BUILD ? ` · 界面 ${hhmm(new Date(UI_BUILD).toISOString())}` : ''}`
}

async function viewWorkbenchV2(body) {
  wb2 = { sig: '', wsig: '', ids: '', data: null, who: '', sel: '', busy: false }
  wb2Chat = { to: 'all', sig: '', data: null, seen: null }
  wb2NetStop()
  wb2Net = { raf: 0, cv: null, ctx: null, nodes: [], pulses: [], sig: '', w: 0, h: 0 }
  body.innerHTML = `
    <div class="page-head wb2-head">
      <h1>工坊 <span class="wb2-tag">v2</span></h1>
      <p class="lead">记忆是脑，工坊是手：工单一开工，左边对应主题亮、光点顺着突触跑；点左边任意记忆点，中间只留下碰过这块记忆的工单。一单从要求到交付整条都在，右边派单和回执。5 秒自己刷，只换内容不重铺页面。</p>
      <div class="wb2-headbar"><span id="w2-stamp" class="mini">读…</span>
        <button class="mini-btn" id="w2-refresh">刷新</button></div>
    </div>
    <section class="wb2-stats" id="w2-stats"></section>
    <section class="wb2-proj" id="w2-project"></section>
    <section class="panel wb2-chat">
      <div class="wb2-cap w2c-cap"><b>工坊群聊</b><span id="w2c-note">微信式 · 多群共存</span>
        <span class="w2c-live"><i></i>在线</span>
        <button class="mini-btn" id="w2c-power-btn">开机台</button>
        <button class="mini-btn" id="w2c-newbtn">＋ 新建群聊</button>
        <button class="mini-btn" id="w2c-refresh">刷新</button></div>
      <div class="w2c-net-wide"><canvas id="w2c-net"></canvas>
        <span class="w2c-net-tag">工人网络 · 滚轮缩放 · 按住拖动 · 双击复位 · 只画开机的</span>
        <div class="w2c-net-tools"><button type="button" data-z="lock" id="w2c-net-lock" title="锁住：不响应滚轮和拖动，防误触">🔒 锁</button><button type="button" data-z="out" title="缩小">−</button><b id="w2c-net-k">100%</b><button type="button" data-z="in" title="放大">＋</button><button type="button" data-z="reset" title="复位">复位</button></div>
      </div>
      <div class="w2c-roster" id="w2c-roster">
        <div class="w2c-roster-head"><b>工人</b><span id="w2c-roster-note">一人一行 · 状态和在手任务 · 右边按钮开机/关机</span>
          <button type="button" class="mini-btn" id="w2c-roster-toggle" title="收起/展开工人那一栏">收起</button></div>
        <div class="w2c-rows" id="w2c-rows"><div class="empty" style="padding:8px 12px">读工人…</div></div>
      </div>
      <div class="w2c-body wx">
        <aside class="wx-side">
          <div class="wx-side-head"><b>会话</b><span>📌 置顶 · ↑↓ 挪位置</span></div>
          <div class="wx-list" id="wx-list"><div class="empty" style="padding:10px">读会话…</div></div>
        </aside>
        <div class="wx-main">
          <div class="wx-head" id="wx-head"></div>
          <div class="w2c-ann" id="w2c-ann" hidden></div>
          <div class="w2c-feed wx-feed" id="w2c-feed"><div class="empty" style="padding:12px">读聊天…</div></div>
          <div class="w2c-form"><div class="w2c-atmenu" id="w2c-atmenu" hidden></div>
            <textarea id="w2c-text" maxlength="2000" rows="2" placeholder="说一句…（@ 提人，Enter 发送）"></textarea>
            <button class="mini-btn" id="w2c-send">发</button></div>
          <div class="wb-hint" id="w2c-error"></div>
        </div>
        <aside class="wx-tasks">
          <div class="wb2-cap"><b>工单</b><span id="w2-flow-note">读…</span><button class="mini-btn" id="wx-tasks-toggle" title="收起/展开工单栏">⟩</button></div>
          <div id="w2-mem"></div>
          <div class="wb2-workers" id="w2-workers"></div>
          <div class="wb2-router" id="w2-router"><b>命令路由</b><span class="muted">读…</span></div>
          <div class="wb2-flow" id="w2-flow"><div class="empty">读工单…</div></div>
        </aside>
      </div>
      <div class="w2c-card" id="w2c-card" hidden></div>
      <div class="w2c-power" id="w2c-power" hidden></div>
      <div class="w2c-group" id="w2c-group" hidden></div>
    </section>
`

  const refreshNow = () => refresh(true)
  wb2Refresh = refreshNow
  const refresh = async (force = false) => {
    if (wb2.busy) return
    const ae = document.activeElement
    if (ae && ae.closest && ae.closest('#w2-dispatch')) return
    try {
      const s = await API('/api/workbench')
      if (S.view !== 'workbench') return
      if (!force && wb2Sig(s) === wb2.sig) {
        $('#w2-stamp', body).textContent = `最后刷新 ${hhmm(new Date().toISOString())}${UI_BUILD ? ` · 界面 ${hhmm(new Date(UI_BUILD).toISOString())}` : ''}`
        chatRefresh()
        return
      }
      wb2Render(body, s)
      chatRefresh()
    } catch (e) {
      $('#w2-flow', body).innerHTML = `<div class="empty">读不到工坊：${esc(e.message)}</div>`
    }
  }

  $('#w2-refresh', body).onclick = () => refresh(true)
  $('#w2-flow', body).addEventListener('click', (e) => {
    const card = e.target.closest('.wbt')
    if (!card) return
    wb2.sel = wb2.sel === card.dataset.id ? '' : card.dataset.id
    for (const c of $$('.wbt', body)) c.classList.toggle('open', c.dataset.id === wb2.sel)
  })
  $('#w2-workers', body).addEventListener('click', (e) => {
    const chip = e.target.closest('.wb2-chip')
    if (!chip || !wb2.data) return
    wb2.who = chip.dataset.who || ''
    /* 顺手把高亮挪过去（重绘签名也带了 who，这一行是保险，别让「全部」一直亮着）。 */
    for (const c of $$('.wb2-chip', $('#w2-workers', body))) c.classList.toggle('on', (c.dataset.who || '') === wb2.who)
    // 点工人 = 把他的私聊调到聊天框（再看工单筛选）；再点一次收起筛选。
    if (wb2.who) { wb2Chat.to = wb2.who; wb2Chat.sig = '' }
    wb2Render(body, wb2.data)
    if (wb2.who) { try { chatRefresh() } catch { /* 聊天框还没铺好 */ } }
  })

  /* 工坊聊天（2026-11-03 00:5x 主人：做成微信那样、群聊做大、命令台并进来）。
   * 左：工人网络 + 会话列表；右：当前会话。会话 = 大群 / 各小组 / 私聊，各有自己的公告。 */
  const chatFeed = $('#w2c-feed', body)
  const chatRender = (d) => {
    try {
    wb2Chat.data = d
    const convs = wxConvs(d)
    if (!convs.some((c) => c.id === wb2Chat.to)) wb2Chat.to = convs[0]?.id || 'all'
    const cur = convs.find((c) => c.id === wb2Chat.to) || convs[0]
    const list = wb2ChatFeed(d, wb2Chat.to)
    const ann = cur?.announcement || null
    const listSig = convs.map((c) => `${c.id}:${(wb2ChatFeed(d, c.id) || []).slice(-1)[0]?.id || ''}:${wxUnread(d, c.id)}`).join('|')
    const sig = JSON.stringify([wb2Chat.to, ann?.at || '', ann?.text || '', listSig, list.map((m) => [m.id, m.text, m.at])])
    if (sig === wb2Chat.sig) return
    wb2Chat.sig = sig
    const listEl = $('#wx-list', body)
    if (listEl) {
      listEl.innerHTML = wxListHtml(d, wb2Chat.to)
      let dragId = null
      for (const b of $$('.wx-item', listEl)) {
        b.onclick = (ev) => {
          const op = ev.target.closest?.('[data-op]')?.dataset.op
          const id = b.dataset.conv
          if (op === 'pin') { wxPinConv(id); wb2Chat.sig = ''; chatRender(wb2Chat.data); return }
          wb2Chat.to = id
          wb2Chat.sig = ''
          chatRender(wb2Chat.data)
        }
        b.ondragstart = (ev) => { dragId = b.dataset.conv; b.classList.add('dragging'); try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', dragId) } catch { } }
        b.ondragend = () => { b.classList.remove('dragging'); for (const x of $$('.wx-item', listEl)) x.classList.remove('dropover') }
        b.ondragover = (ev) => { ev.preventDefault(); if (b.dataset.conv !== dragId) b.classList.add('dropover') }
        b.ondragleave = () => b.classList.remove('dropover')
        b.ondrop = (ev) => {
          ev.preventDefault()
          b.classList.remove('dropover')
          const src = dragId || ev.dataTransfer.getData('text/plain')
          wxReorderConv(wb2Chat.data, src, b.dataset.conv)
          wb2Chat.sig = ''
          chatRender(wb2Chat.data)
        }
      }
    }
    const headEl = $('#wx-head', body)
    if (headEl) {
      headEl.innerHTML = wxHeadHtml(d, cur)
      const sb = $('#wx-setbtn', headEl)
      if (sb) sb.onclick = () => openGroupPanel(d, cur)
    }
    /* 离底不远才自动跟到底，往上翻旧消息时不打断。 */
    const nearBottom = chatFeed.scrollHeight - chatFeed.scrollTop - chatFeed.clientHeight < 90
    chatFeed.innerHTML = wb2ChatHtml(d, wb2Chat.to) + wb2TypingHtml(d, wb2Chat.to)
    const lastMsg = chatFeed.querySelector('.w2c-msg:last-of-type')
    if (lastMsg) lastMsg.classList.add('fresh')
    if (nearBottom || !chatFeed.dataset.ready) { chatFeed.scrollTop = chatFeed.scrollHeight; chatFeed.dataset.ready = '1' }
    if (list.length) wxMarkSeen(wb2Chat.to, list[list.length - 1].at)
    $('#w2c-note', body).textContent = `${convs.length} 个会话 · ${(d.messages || []).length} 条消息`
    const annEl = $('#w2c-ann', body)
    if (annEl) {
      annEl.hidden = !ann
      if (ann) {
        annEl.innerHTML = `<b>群公告</b><span>${esc(ann.text)}</span><i>${esc(wb2ChatName(d, ann.by))} · ${esc(hhmm(ann.at))}</i><button class="mini-btn" id="w2c-ann-edit">改公告</button>`
        const ed = $('#w2c-ann-edit', annEl)
        if (ed) ed.onclick = async () => {
          const text = window.prompt(`群公告（${cur?.name || '这个群'}，进群先看到）：`, ann.text)
          if (!text || !text.trim()) return
          try {
            const r = await API('/api/workbench/chat/announce', { method: 'POST', body: JSON.stringify({ text, groupId: wb2Chat.to }) })
            if (r.ok) { wb2Chat.sig = ''; chatRefresh() } else alert(`没改成：${r.error || ''}`)
          } catch (e) { alert(`没改成：${e.message}`) }
        }
      }
    }
    // 工人网络：第一次进来起画布；之后谁发了新消息，就沿边跑一个光点。
    if (!wb2Net.cv || !wb2Net.cv.isConnected) {
      wb2NetStop()
      wb2Net = { raf: 0, cv: null, ctx: null, nodes: [], pulses: [], sig: '', w: 0, h: 0 }
      wb2NetStart(d)
    } else {
      wb2Net.data = d
      const wsig = (d.workers || []).map((x) => `${x.id}:${x.status || ''}:${x.active === false ? 0 : 1}`).join(',') + '|' + (d.groups || []).map((g) => `${g.id}:${g.members.join('.')}`).join(',')
      if (wsig !== wb2Net.sig) { wb2Net.sig = wsig; wb2Net.nodes = wb2NetLayout(d, wb2Net.w || 320, wb2Net.h || 300) }
    }
    const all = d.messages || []
    if (!wb2Chat.seen) {
      /* 2026-11-03 02:2x 主人：「点击工坊网络会出一个信号动画，去掉。要每次真的进行信息
       * 交流的时候才出现信号动画」——进场不再重放最近三条，先把 seen 对齐，之后只对真新消息放信号。 */
      wb2Chat.seen = new Set(all.map((m) => m.id))
    } else {
      for (const m of all) if (!wb2Chat.seen.has(m.id)) { wb2NetPulse(m); wb2Chat.seen.add(m.id) }
    }
    /* 主人→汐 的信号（2026-11-03 02:2x 主人：「当然我给你发消息也可以显示我和你的信号动画」）：
     * 门房每收到一句原话落一条 door-signals，这里只在**真新到**的时候让光点从「主人」跑到「老板·汐」；
     * 进场先把已有的记下来，不重放（不然点一下网络图就一片光，正是主人要删的那种假动效）。 */
    const sigs = d.doorSignals || []
    if (!wb2Chat.doorSeen) {
      wb2Chat.doorSeen = new Set(sigs.map((s) => s.ts))
    } else {
      for (const s of sigs) {
        if (!s.ts || wb2Chat.doorSeen.has(s.ts)) continue
        wb2Chat.doorSeen.add(s.ts)
        wb2NetPulse({ from: 'owner', to: 'boss' })
      }
    }
    } catch (e) { const el = $('#w2c-error', body); if (el) el.textContent = `聊天渲染错误：${e.message}`; console.error(e) }
  }
  wb2Chat.redraw = () => { wb2Chat.sig = ''; if (wb2Chat.data) chatRender(wb2Chat.data) }
  var chatRefresh = async () => {
    try { const d = await API('/api/workbench/chat?limit=120'); if (S.view === 'workbench') chatRender(d) } catch (e) { const el = $('#w2c-error', body); if (el) el.textContent = `聊天没渲染出来：${e.message}`; console.error(e) }
  }
  /* 开机台：勾人 → 开机（起短会话看消息）或 拉群（只分组，不自动开机）。 */
  const powerBtn = $('#w2c-power-btn', body)
  const powerPanel = $('#w2c-power', body)
  const renderPower = () => {
    const d = wb2Chat.data || { workers: [] }
    const ws = (d.workers || []).filter((w) => w.id !== 'router')
    const crews = d.crews || []
    powerPanel.innerHTML = `<div class="w2c-p-head"><b>开机台</b><span>勾人 → 开机 / 拉群 / 存班组</span><button class="w2c-card-x" id="w2c-p-x">×</button></div>
      ${crews.length ? `<div class="w2c-crews"><b>班组</b>${crews.map((c) => `<button data-crew="${esc(c.id)}" title="${esc(c.note || '')}">${esc(c.name)}<em>${c.members.length} 人</em></button>`).join('')}</div>` : ''}
      <div class="w2c-p-list">${ws.map((w) => {
        const st = wb2WorkerStatus(d, w.id)
        return `<label><input type="checkbox" value="${esc(w.id)}"><span class="w2c-ava sm" style="--av:${esc(w.color || '#8aa8e8')}">${esc(w.icon || '?')}</span><b>${esc(w.name)}</b><em class="${st === '开工' ? 'on' : ''}">${st}</em></label>`
      }).join('')}</div>
      <div class="w2c-p-foot"><button class="mini-btn" id="w2c-p-wake">开机选中</button>
        <input id="w2c-p-name" maxlength="40" placeholder="群名 / 班组名">
        <button class="mini-btn" id="w2c-p-group">拉群</button>
        <button class="mini-btn" id="w2c-p-crew">存班组</button></div>
      <div class="wb-hint" id="w2c-p-note">开机 = 起一个短会话看消息/待命，花模型钱；拉群只分组，不自动开机。</div>`
    document.getElementById('w2c-p-x').onclick = () => { powerPanel.hidden = true }
    for (const b of powerPanel.querySelectorAll('[data-crew]')) b.onclick = () => {
      const c = crews.find((x) => x.id === b.dataset.crew)
      if (!c) return
      for (const cb of powerPanel.querySelectorAll('input[type=checkbox]')) cb.checked = c.members.includes(cb.value)
      const nm = document.getElementById('w2c-p-name'); if (nm) nm.value = c.name
      const note = document.getElementById('w2c-p-note'); if (note) note.textContent = `已选班组「${c.name}」：${c.members.length} 人${c.reviewer ? ` · 复核 ${c.reviewer}` : ''}`
    }
    const picked = () => [...powerPanel.querySelectorAll('input[type=checkbox]:checked')].map((x) => x.value)
    document.getElementById('w2c-p-wake').onclick = async () => {
      const ids = picked()
      const note = document.getElementById('w2c-p-note')
      if (!ids.length) { note.textContent = '先勾人。'; return }
      note.textContent = `开机中：${ids.join('、')}…`
      try {
        const r = await API('/api/workbench/wake', { method: 'POST', body: JSON.stringify({ ids }) })
        const bad = (r.results || []).filter((x) => !x.ok).map((x) => x.id)
        note.textContent = bad.length ? `有失败：${bad.join('、')}${r.error ? ` · ${r.error}` : ''}` : `已开机：${ids.join('、')}`
      } catch (e) { note.textContent = `开机失败：${e.message}` }
      wb2Chat.sig = ''
      setTimeout(() => chatRefresh(), 1200)
    }
    document.getElementById('w2c-p-crew').onclick = async () => {
      const ids = picked()
      const name = document.getElementById('w2c-p-name').value.trim()
      const note = document.getElementById('w2c-p-note')
      if (!ids.length) { note.textContent = '先勾人。'; return }
      if (!name) { note.textContent = '给班组起个名字。'; return }
      try {
        const r = await API('/api/workbench/chat/crew', { method: 'POST', body: JSON.stringify({ name, members: ids }) })
        note.textContent = r.ok ? `班组已存：${name}` : `没存成：${r.error || ''}`
        if (r.ok) { wb2Chat.sig = ''; setTimeout(() => chatRefresh(), 800) }
      } catch (e) { note.textContent = `存班组失败：${e.message}` }
    }
    document.getElementById('w2c-p-group').onclick = async () => {
      const ids = picked()
      const name = document.getElementById('w2c-p-name').value.trim()
      const note = document.getElementById('w2c-p-note')
      if (!ids.length) { note.textContent = '先勾人。'; return }
      if (!name) { note.textContent = '给群起个名字。'; return }
      try {
        const r = await API('/api/workbench/chat/group', { method: 'POST', body: JSON.stringify({ name, members: ids }) })
        note.textContent = r.ok ? `群已建：${name}（${ids.length} 人）` : `没建成：${r.error || ''}`
      } catch (e) { note.textContent = `拉群失败：${e.message}` }
      wb2Chat.sig = ''
      setTimeout(() => chatRefresh(), 800)
    }
  }
  powerBtn.onclick = () => {
    if (powerPanel.hidden) { renderPower(); powerPanel.hidden = false } else powerPanel.hidden = true
  }
  /* 群设置 / 新建群（2026-11-03 00:5x 主人：微信式的——群名、成员、管理员、公告、删群；
   * 多个群可以共存，每群自己的公告）。 */
  const groupPanel = $('#w2c-group', body)
  function openGroupPanel(d, cur, isNew = false) {
    if (!d) return
    const ws = (d.workers || []).filter((w) => w.id !== 'router')
    const editing = !isNew && cur && cur.kind === 'group' && cur.id !== 'all'
    const members = new Set(editing ? cur.members : ws.map((w) => w.id))
    groupPanel.hidden = false
    groupPanel.innerHTML = `<div class="w2c-p-head"><b>${isNew ? '新建群聊' : (editing ? `群设置 · ${esc(cur.name)}` : '群设置')}</b>
      <span>${isNew ? '选人 → 起名 → 建群' : '改群名 / 成员 / 管理员 / 公告'}</span><button class="w2c-card-x" id="w2c-g-x">×</button></div>
      <div class="w2c-g-body">
        <label class="w2c-g-row"><span>群名</span><input id="w2c-g-name" maxlength="40" value="${esc(isNew ? '' : (cur?.name || ''))}" placeholder="比如：片头组"></label>
        <div class="w2c-g-sub">成员 <em id="w2c-g-cnt">${members.size} 人</em></div>
        <div class="w2c-g-members">${ws.map((w) => `<label><input type="checkbox" value="${esc(w.id)}"${members.has(w.id) ? ' checked' : ''}>
          <span class="w2c-ava sm" style="--av:${esc(w.color || '#8aa8e8')}">${esc(w.icon || '?')}</span><b>${esc(w.name)}</b>
          <em class="${w.active !== false ? 'on' : ''}">${w.active !== false ? '开机' : '关机'}</em></label>`).join('')}</div>
        <label class="w2c-g-row"><span>管理员</span><select id="w2c-g-admin"><option value="">（不限）</option>
          ${ws.map((w) => `<option value="${esc(w.id)}"${!isNew && cur?.admin === w.id ? ' selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>
        ${editing ? `<label class="w2c-g-row"><span>群公告</span><textarea id="w2c-g-ann" rows="2" maxlength="600" placeholder="进群先看到这一句">${esc(cur?.announcement?.text || '')}</textarea></label>` : ''}
      </div>
      <div class="w2c-p-foot">
        <button class="mini-btn" id="w2c-g-save">${isNew ? '建群' : '保存'}</button>
        ${editing ? '<button class="mini-btn danger" id="w2c-g-del">删群</button>' : ''}
        <span class="wb-hint" id="w2c-g-note"></span>
      </div>`
    $('#w2c-g-x', groupPanel).onclick = () => { groupPanel.hidden = true }
    const cnt = $('#w2c-g-cnt', groupPanel)
    for (const cb of $$('input[type=checkbox]', groupPanel)) cb.onchange = () => { cnt.textContent = `${$$('input[type=checkbox]:checked', groupPanel).length} 人` }
    $('#w2c-g-save', groupPanel).onclick = async () => {
      const name = $('#w2c-g-name', groupPanel).value.trim()
      const picked = $$('input[type=checkbox]:checked', groupPanel).map((x) => x.value)
      const admin = $('#w2c-g-admin', groupPanel).value
      const note = $('#w2c-g-note', groupPanel)
      if (!name) { note.textContent = '给群起个名字。'; return }
      if (!picked.length) { note.textContent = '至少拉一个工人。'; return }
      note.textContent = '保存中…'
      try {
        const body = isNew ? { name, members: picked, admin } : { id: cur.id, name, members: picked, admin }
        const r = await API('/api/workbench/chat/group', { method: 'POST', body: JSON.stringify(body) })
        if (!r.ok) { note.textContent = `没存成：${r.error || ''}`; return }
        const gid = isNew ? r.group?.id : cur.id
        const annEl = $('#w2c-g-ann', groupPanel)
        const annText = annEl ? annEl.value.trim() : ''
        if (gid && annText) {
          await API('/api/workbench/chat/announce', { method: 'POST', body: JSON.stringify({ text: annText, groupId: gid }) }).catch(() => { })
        }
        note.textContent = isNew ? `群已建：${name}` : '已保存'
        if (isNew) { wb2Chat.to = gid }
        wb2Chat.sig = ''
        setTimeout(() => { groupPanel.hidden = true; chatRefresh() }, 500)
      } catch (e) { note.textContent = `没存成：${e.message}` }
    }
    const del = $('#w2c-g-del', groupPanel)
    if (del) del.onclick = async () => {
      if (!window.confirm(`删掉群「${cur.name}」？消息还在流水里，只是不再出现在列表。`)) return
      try {
        const r = await API('/api/workbench/chat/group-delete', { method: 'POST', body: JSON.stringify({ id: cur.id }) })
        if (r.ok) { wb2Chat.to = 'all'; wb2Chat.sig = ''; groupPanel.hidden = true; chatRefresh() } else alert(`没删成：${r.error || ''}`)
      } catch (e) { alert(`没删成：${e.message}`) }
    }
  }
  /* 工单栏折叠（2026-11-03 01:5x 主人「工单可以缩起来」）。 */
  const wxBody = $('.w2c-body.wx', body)
  const tasksToggle = $('#wx-tasks-toggle', body)
  const applyTasksCollapse = (hidden) => {
    if (wxBody) wxBody.classList.toggle('tasks-hidden', hidden)
    if (tasksToggle) tasksToggle.textContent = hidden ? '⟨' : '⟩'
    try { localStorage.setItem('wb2-tasks-hidden', hidden ? '1' : '') } catch { }
  }
  applyTasksCollapse(localStorage.getItem('wb2-tasks-hidden') === '1')
  if (tasksToggle) tasksToggle.onclick = () => applyTasksCollapse(!wxBody?.classList.contains('tasks-hidden'))
  /* 工人状态行（2026-11-03 01:3x 主人：一人一行，能激活/关机）。 */
  const rowsBox = $('#w2c-rows', body)
  const rosterToggle = $('#w2c-roster-toggle', body)
  const applyRoster = (hidden) => {
    const box = $('#w2c-roster', body)
    if (box) box.classList.toggle('closed', hidden)
    if (rosterToggle) rosterToggle.textContent = hidden ? '展开' : '收起'
    try { localStorage.setItem('wb2-roster-hidden', hidden ? '1' : '') } catch { /* 隐身模式 */ }
  }
  applyRoster(localStorage.getItem('wb2-roster-hidden') === '1')
  if (rosterToggle) rosterToggle.onclick = () => applyRoster(!$('#w2c-roster', body)?.classList.contains('closed'))
  if (rowsBox) rowsBox.addEventListener('click', async (e) => {
    /* 看工人会话：思考 / 工具调用 / 输出，像看一个真会话。 */
    const sessBtn = e.target.closest('[data-sess]')
    if (sessBtn) { openWorkerSession(sessBtn.dataset.sess); return }
    /* 值守那一行：没有开机/关机，只有「现在扫」——它跑的是控制台里那只真看门狗。 */
    const scanBtn = e.target.closest('[data-wd-scan]')
    if (scanBtn) {
      scanBtn.disabled = true; scanBtn.textContent = '扫…'
      try {
        const r = await API('/api/workbench/watchdog', { method: 'POST', body: JSON.stringify({}) })
        scanBtn.textContent = r.ok ? '扫完' : '没扫成'
      } catch { scanBtn.textContent = '没扫成' }
      await refresh(true)
      setTimeout(() => { scanBtn.textContent = '现在扫'; scanBtn.disabled = false }, 1500)
      return
    }
    const b = e.target.closest('[data-toggle]')
    if (!b) return
    const id = b.dataset.toggle
    const w = (wb2.data?.workers || []).find((x) => x.id === id)
    const next = !(w && w.active !== false)
    const old = b.textContent
    b.disabled = true; b.textContent = next ? '开机中…' : '关机中…'
    try {
      const r = await API('/api/workbench/worker', { method: 'POST', body: JSON.stringify({ id, active: next }) })
      if (!r.ok) throw new Error(r.error || '没改成')
      b.textContent = next ? '已开机' : '已关机'
      await refresh(true)
    } catch (err) {
      b.textContent = '没改成'; b.title = err.message
      setTimeout(() => { b.textContent = old; b.disabled = false; b.title = '' }, 1500)
    }
  })
  const newBtn = $('#w2c-newbtn', body)
  if (newBtn) newBtn.onclick = () => openGroupPanel(wb2Chat.data, null, true)
  $('#w2c-refresh', body).onclick = () => { wb2Chat.sig = ''; chatRefresh() }
  const sendChatNow = async () => {
    const box = $('#w2c-text', body)
    const err = $('#w2c-error', body)
    const txt = box.value.trim()
    if (!txt) return
    const to = wb2Chat.to === '*' ? 'all' : wb2Chat.to
    $('#w2c-send', body).disabled = true
    try {
      const r = await API('/api/workbench/chat', { method: 'POST', body: JSON.stringify({ to, text: txt, from: 'owner' }) })
      if (r.ok) { box.value = ''; err.textContent = ''; wb2Chat.to = to; wb2Chat.sig = ''; await chatRefresh() }
      if (r.ok) { const am = $('#w2c-atmenu'); if (am) { am.hidden = true; am.innerHTML = '' } }
      else err.textContent = `没发出去：${r.error || '未知原因'}`
    } catch (e) { err.textContent = `没发出去：${e.message}` }
    $('#w2c-send', body).disabled = false
  }
  $('#w2c-send', body).onclick = sendChatNow
  /* @ 提人：输入 @ 弹出名单（主人 / 所有人 / 各工人），点一下或 Enter 选中。 */
  const ta = $('#w2c-text', body)
  const atMenu = $('#w2c-atmenu', body)
  const closeAt = () => { atMenu.hidden = true; atMenu.innerHTML = ''; atMenu._list = null }
  const atPeople = () => {
    const base = [{ id: 'all', name: '所有人', icon: '@', color: '#b79cff' }, { id: 'owner', name: '主人', icon: '主', color: '#e6b562' }]
    return base.concat((wb2Chat.data?.members || []).filter((x) => x.id !== 'owner'))
  }
  const insertAt = (p) => {
    if (!p) return
    ta.value = ta.value.replace(/@[^\s@]*$/, `@${p.name} `)
    ta.focus()
    closeAt()
  }
  ta.addEventListener('input', () => {
    const m = /(^|\s)@([^\s@]*)$/.exec(ta.value)
    if (!m) return closeAt()
    const q = m[2]
    const list = atPeople().filter((x) => !q || x.name.includes(q) || x.id.includes(q)).slice(0, 7)
    if (!list.length) return closeAt()
    atMenu._list = list
    atMenu.innerHTML = list.map((x, i) => `<button data-i="${i}"><span style="--av:${esc(x.color || '#8aa8e8')}">${esc(x.icon || '?')}</span>${esc(x.name)}</button>`).join('')
    atMenu.hidden = false
    for (const b of $$('button', atMenu)) b.onclick = () => insertAt(list[Number(b.dataset.i)])
  })
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return closeAt()
    if (e.key === 'Enter' && !e.shiftKey) {
      if (!atMenu.hidden && atMenu._list && atMenu._list.length) { e.preventDefault(); insertAt(atMenu._list[0]); return }
      e.preventDefault()
      sendChatNow()
    }
  })
  chatRefresh()

  await refresh(true)
  stopWorkbench()
  wbTimer = setInterval(() => refresh(false), 5000)
}

/* ---------- 小屋：页本体已搬走（2026-11-24 R3b） ----------
 * 挂载/卸载、定时器、在飞请求的取消，全在 pages/house/controller.js 里；
 * 这里只留两个名字，保证 route() 的调用方式不变、旧书签 #cabin 还能转过来。
 * 施工方案 §2.2：关预览不等于关游戏 —— 这里只是「离开这一页」，游戏本体在后台照旧过日子。 */
function stopHouse() {
  if (window.WE_HOUSE) window.WE_HOUSE.unmount()
}

async function viewHouse(main) {
  const H = window.WE_HOUSE
  if (!H) {
    main.innerHTML = '<div class="page-head"><h1>小屋</h1></div><p class="empty">页脚本没加载出来（pages/house/controller.js）。刷新一次；还不行就是文件没发出去。</p>'
    return
  }
  return H.mount(main)
}

async function viewWorkbench(body) {
  /* 2026-11-03 02:4x 主人：「旧版车间图可以删了」→ 只剩 v2 这一套。 */
  return viewWorkbenchV2(body)
}

boot()
