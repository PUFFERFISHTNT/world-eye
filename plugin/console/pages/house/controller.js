/*
 * 世界之眼控制台 · 小屋页（hash #house / 旧书签 #cabin）
 *
 * 2026-11-24 R3b：这一页原来整套塞在 console/app.js 里 —— viewHouse 拼 DOM、三个模块级
 * setInterval、stopHouse() 各自清各自的表，还有 500 行决策面板。搬出来只为三件事
 * （施工方案 §2.2 / 架构落地手册 R3 那一行）：
 *
 *   1) 挂载/卸载只有 mount()/unmount() 一个口，别处不再各清各的定时器；
 *   2) 离页即停 —— 定时器、在飞的请求（AbortController）、开关的延迟回调都挂在这一次挂载上，
 *      unmount 之后再往外发一个字节都是 bug（测试：test/smoke/console-house.mjs）；
 *   3) 关预览 ≠ 关游戏 —— 离开这一页只停「看」，绝不碰 /api/house/game 的开关状态；
 *      游戏该在后台接着过日子。
 *
 * 这一版**没有**做动作协议（dispatch/runGeneration/stateRev/complete）。理由：动作的真正归属在
 * world-state 那层（下一个切片跟 Hub 一起搬），现在只在页面上造一套 runGeneration，会让下一个人
 * 以为动作已经收口了。现在页面上三个动作都自带按钮禁用 + 代次检查，够用。
 *
 * 老式脚本（index.html 没有 bundler），挂 window.WE_HOUSE。
 */
(function (root) {
  'use strict'

  var VERSION = 1
  var GEN = 0          // 每次挂载 +1；在飞的活带着自己的代次回来，代次不对就不许碰 DOM
  var MOUNTED = null   // 挂载点（main 元素）；null = 没挂
  var TIMERS = []
  var DELAYS = []
  var INFLIGHT = []

  function warn(e) { try { console.warn('[小屋]', e) } catch (e2) { } }

  /* 受管定时器：跟着这一次挂载活，unmount 全清 */
  function every(fn, ms) {
    var id = setInterval(function () {
      if (!MOUNTED) return
      try { fn() } catch (e) { warn(e) }
    }, ms)
    TIMERS.push(id)
    return id
  }

  function markErr(e, code) {
    try { e.we = code } catch (e2) { }
    return e
  }


  /* 受管请求：离页即 abort。opts.timeout 是毫秒（替掉 AbortSignal.timeout，好一起管）。 */
  function hf(url, opts) {
    var o = {}
    if (opts) for (var k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) o[k] = opts[k]
    var timeout = o.timeout
    delete o.timeout
    if (!MOUNTED) return Promise.reject(markErr(new Error('小屋页已经退出了，这次请求没发出去'), 'not-mounted'))
    var ctl = new AbortController()
    o.signal = ctl.signal
    INFLIGHT.push(ctl)
    var drop = function () { var i = INFLIGHT.indexOf(ctl); if (i >= 0) INFLIGHT.splice(i, 1) }
    if (timeout) o.signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(timeout)])
    return fetch(url, o).then(function (r) { drop(); return r }, function (e) {
      drop()
      throw markErr(e, ctl.signal.aborted ? 'cancelled' : 'network')
    })
  }

function cabinPanelHtml() {
  return `<div class="cabin-panel" id="cabin-panel">
    <section class="cp-card">
      <div class="cp-head"><h2>汐现在在做什么</h2>
        <label><input id="cp-auto-intent" type="checkbox" role="switch" disabled> 同步现实活动</label>
      </div>
      <div id="cp-now" role="status">正在读取小屋状态…</div>
      <p class="mini" id="cp-care"></p>
      <p class="mini" id="cp-qingxi" hidden></p>
      <p class="mini" id="cp-player" hidden></p>
      <p class="mini" id="cp-mood-cause" hidden></p>
      <div id="cp-queue"></div>
    </section>
    <section class="cp-card">
      <div class="cp-head"><h2>模型决策与消耗</h2><span class="mini" id="cp-sub"></span></div>
      <div id="cp-today"></div>
      <div class="cp-list" id="cp-list"></div>
    </section>
    <details class="cp-card">
      <summary>给小屋留言</summary>
      <div class="cp-world-row">
        <input id="cp-ev-text" class="cp-ev-input" aria-label="小屋留言" maxlength="120" placeholder="说一件她可以留意的事">
        <select id="cp-ev-scope" aria-label="留言范围"><option value="global">全世界</option></select>
        <button id="cp-ev-send" class="hb">广播</button>
      </div>
      <div id="cp-ev-msg" class="mini" role="status"></div>
    </details>
  </div>`
}

function mountCabinPanel(panel) {
  const gen = GEN
  const mounted = () => gen === GEN
  const el = id => panel.querySelector('#' + id)
  const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c]))
  const clock = t => Number.isFinite(new Date(t || '').getTime()) ? new Date(t).toLocaleTimeString('zh-CN', { hour:'2-digit', minute:'2-digit' }) : '—'
  const count = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—'
  const amount = n => Number.isFinite(n) ? (n === 0 ? '¥0' : n < 0.0001 ? '< ¥0.0001' : '¥' + n.toFixed(4)) : '费用未回传'
  const ago = ms => Number.isFinite(ms) ? (ms / 1000).toFixed(1) + ' 秒' : '—'
  const statusName = { running:'执行中', pending:'等待', queued:'等待', done:'完成', failed:'失败', cancelled:'已中止', skipped:'已跳过', satisfied:'条件已满足', unknown:'结果未知', unverified:'没有可核对的回执' }
  const box = el('cp-auto-intent')
  box.title = '开启后，会参考你正在工作、聊天或休息的信号；关闭后仍保留小屋自己的生活安排。'
  let labels = {}, refreshing = false, changing = false, lastModel = '', lastScope = ''
  function action(raw) {
    const [verb, obj, use, ...rest] = String(raw || '').split(/\s+/)
    if (verb === 'go') return '去' + (labels.spaces?.[obj] || (obj === 'home' ? '小屋' : obj)) +
      (use ? ' · ' + (labels.zones?.[use] || use) : '')
    if (verb === 'use') {
      const o = labels.objects?.[obj]
      const target = rest.join(' ')
      return (o?.uses?.[use] || [o?.name || obj, use].filter(Boolean).join(' · ')) +
        (target ? ' · ' + (labels.products?.[target] || target) : '')
    }
    if (verb === 'eat' || verb === 'buy') {
      const target = [obj, use, ...rest].filter(Boolean).join(' ')
      return (verb === 'buy' ? '买' : labels.productKind?.[target] === 'drink' ? '喝' : '吃') + (labels.products?.[target] || target)
    }
    return raw || '—'
  }
  function actions(j) {
    const q = j.queue || {}
    const current = j.current || {}
    const p = current.position || {}
    const at = Date.parse(p.at || '')
    const isLive = Number.isFinite(at) && Date.now() - at < 12_000
    const place = [labels.spaces?.[p.scene] || p.scene, labels.zones?.[p.zone]].filter(Boolean).join(' · ')
    el('cp-now').innerHTML = '<b>' + esc(isLive ? current.action || (p.walking ? '正在赶路' : '暂时空闲') : '游戏状态待同步') + '</b>' +
      (place ? ' <span class="mini">' + esc((isLive ? ' · ' : ' · 上次位置：') + place) + '</span>' : '')
    const stats = current.stats || {}
    const body = [['饱腹','satiety'], ['水分','hydration'], ['精力','energy'], ['开心','joy']]
      .flatMap(([name,key]) => Number.isFinite(stats[key]) ? [name + ' ' + Math.round(stats[key])] : [])
    if (stats.gameMood?.word) body.push('心情 ' + stats.gameMood.word)
    if (Number.isFinite(stats.money)) body.push('零花 ¥' + stats.money)
    if (body.length && (!stats.bridgeAt || Date.now() - Date.parse(stats.bridgeAt) >= 60_000)) body.push('上次同步')
    el('cp-care').textContent = body.join(' · ')
    const sky = current.villageWeather
    const farm = current.recentFarmWork?.[0]
    const qingxi = el('cp-qingxi')
    qingxi.textContent = [
      sky && ['清溪', sky.season, sky.condition, sky.light].filter(Boolean).join(' · '),
      farm?.completed > 0 && ['最近农活', farm.action === 'plant' ? '播种' : '收获或清理', farm.completed + ' 块', farm.last].filter(Boolean).join(' · '),
    ].filter(Boolean).join('　')
    qingxi.hidden = !qingxi.textContent
    const moodCause = el('cp-mood-cause')
    moodCause.hidden = !stats.gameMood?.cause
    moodCause.textContent = stats.gameMood?.cause ? '最近心情缘由 · ' + stats.gameMood.cause : ''
    const player = current.player
    const playerLine = el('cp-player')
    playerLine.hidden = !player || !['player', 'observe'].includes(player.mode)
    playerLine.textContent = player?.mode === 'observe' ? '你 · 观察模式' : player?.present ?
      ['你 · 玩家模式', labels.spaces?.[player.sceneId] || labels.spaces?.[player.space] || player.sceneId,
        player.place || labels.zones?.[player.zone], player.nearby ? '在汐身旁' : player.sameScene ? '和汐同场' : '', player.label,
        Number.isFinite(player.wallet) ? '你的零钱 ¥' + player.wallet : ''].filter(Boolean).join(' · ') : '你 · 正在切换场景'
    if (!changing && typeof current.auto?.enabled === 'boolean') {
      box.checked = current.auto.enabled
      box.disabled = false
    }
    const row = (s, caption) => `<li title="${esc(s.raw || s.label || '')}"><span class="mini">${esc(caption)}</span> <b>${esc(s.raw ? action(s.raw) : s.label || '游戏活动')}</b>
      ${s.group ? ' <span class="mini">' + esc(s.group) + '</span>' : ''}
      ${s.result ? '<div class="mini">' + esc(s.result) + '</div>' : ''}</li>`
    const pending = q.pending || []
    const recent = [...(q.recent || []), ...(j.gameResults || [])].sort((a, b) => new Date(b.doneAt) - new Date(a.doneAt)).slice(0, 12)
    const results = rows => '<ul>' + rows.map(s => row(s, clock(s.doneAt) + ' · ' + (statusName[s.status] || s.status))).join('') + '</ul>'
    const showOlder = Boolean(el('cp-older-results')?.open)
    el('cp-queue').innerHTML = (q.running ? '<p class="mini">队列当前一步</p><ul>' + row(q.running, '执行中') + '</ul>' : '') +
      '<p class="mini">接下来' + (pending.length ? ' · ' + pending.length + ' 步' : ' · 暂无') + '</p>' +
      (pending.length ? '<ol>' + pending.slice(0, 10).map(s => row(s, '等待')).join('') + '</ol>' : '') +
      (recent.length ? '<p class="mini">最近结果</p>' + results(recent.slice(0, 4)) : '') +
      (recent.length > 4 ? `<details id="cp-older-results"${showOlder ? ' open' : ''}><summary>再看 ${recent.length - 4} 条</summary>` + results(recent.slice(4)) + '</details>' : '')
  }
  function decisions(j) {
    const ledgers = j.usageToday?.models || []
    el('cp-today').innerHTML = '<p class="mini">今日模型用量（含有回执的失败尝试）</p>' + (ledgers.length
      ? '<div class="cp-spend">' + ledgers.map(r =>
        `<div><b>${esc(r.model)}</b> <span class="mini">${count(r.calls)} 次 · ${r.measured ? '输入 ' + count(r.input) + ' · 输出 ' + count(r.output) + ' token' : '用量未回传'} · ${esc((r.estimated ? '估算 ' : '') + (r.priced ? amount(r.cny) : '费用未回传'))}
        ${r.measured > 0 && r.measured < r.calls ? ' · ' + (r.calls - r.measured) + ' 次未回传用量' : ''}
        ${r.priced > 0 && r.priced < r.calls ? ' · 仅含有价格的请求' : ''}</span></div>`).join('') + '</div>' : '<p class="mini">今天还没有可核对的用量记录。</p>')
    const generation = j.strategy?.gen || {}
    const awaiting = generation.nextEligibleAt > Date.now()
    const pausedModel = Date.parse(generation.paidBackoffUntil || '') > Date.now()
    el('cp-sub').textContent = !j.strategy?.loop?.running ? '自主循环未运行' :
      (generation.alive ? '正在挑下一组活动' :
        awaiting ? '本地活动接续 · ' + clock(generation.nextEligibleAt) + ' 起可再问模型' : '自主循环在线') +
      (pausedModel ? ' · Terra 退避至 ' + clock(generation.paidBackoffUntil) : '')
    const planName = { unqueued: '未入队', pending: '已排队', active: '执行中', done: '完成',
      partial: '部分执行', stopped: '未完成', unknown: '有步骤待核实' }
    const source = j.decisions || []
    const fingerprint = JSON.stringify(source.slice(0, 12))
    if (lastModel === fingerprint) return
    lastModel = fingerprint
    el('cp-list').innerHTML = source.length ? source.slice(0, 12).map(d => {
      const tries = (d.tries || []).filter(t => !t.skipped)
      const selected = tries.find(t => t.ok)
      const model = d.via === 'fallback' ? (tries.length ? '本地兜底' : '本地选择') : (selected?.actualModel || d.via || '未知')
      const kept = d.execution?.steps || []
      const rejected = (d.dropped || []).map(x => [x.raw && action(x.raw), x.why].filter(Boolean).join('：'))
      const inputs = d.inputs || {}
      const details = (d.tries || []).map(t => {
        if (t.skipped) {
          const skip = { backoff: '暂时退避', unconfigured: '未配置', budget: '本轮超时预算已用完' }
          return '<li>' + esc(t.model + ' · ' + (skip[t.skipped] || '跳过') + '（未调用）') + '</li>'
        }
        const u = t.usage
        return `<li><b>${esc(t.actualModel || t.model)}</b> · ${esc(ago(t.ms))} · ${t.ok ? '有有效选择' : '未采用'}
          ${u ? ' · 输入 ' + count(u.input) + ' / 输出 ' + count(u.output) + ' token · ' + esc((u.estimated ? '估算 ' : '') + amount(u.cny)) : ' · 用量未回传'}
          ${t.error ? '<div class="mini">' + esc(t.error) + '</div>' : ''}</li>`
      }).join('')
      return `<article class="cp-item">
        <div><span class="mini">${clock(d.ts)}</span> <b>${esc((d.groups || []).filter(Boolean).join(' → ') || d.label || d.choice || '未返回选择')}</b></div>
        <div class="mini">${esc(model)} · ${esc(ago(d.durationMs ?? (tries.length ? tries.reduce((n,t) => n + (t.ms || 0), 0) : null)))}
          ${d.reason ? ' · ' + esc(d.reason) : ''}
          ${selected?.usage ? ' · ' + count(selected.usage.tokens) + ' token · ' + esc((selected.usage.estimated ? '估算 ' : '') + amount(selected.usage.cny)) : ''}</div>
        <div>执行：<b>${esc(planName[d.execution?.status] || '待核实')}</b></div>
        ${kept.length ? '<ol>' + kept.map(s => '<li>' + esc(action(s.raw)) +
          ' <span class="mini">· ' + esc(statusName[s.status] || s.status) + '</span>' +
          (s.result ? '<div class="mini">' + esc(s.result) + '</div>' : '') + '</li>').join('') + '</ol>' : ''}
        ${rejected.length ? '<div class="mini">未排入：' + esc(rejected.join('；')) + '</div>' : ''}
        ${details ? `<details><summary>模型尝试与账单</summary><ul>${details}</ul>
          ${inputs.source ? '<div class="mini">输入：' + esc(inputs.source === 'game' ? '游戏实时状态' : '本地快照') +
            (inputs.farmFresh ? ' · 清溪农场已更新' : '') + (inputs.knownBehaviors ? ' · 已知玩法 ' + count(inputs.knownBehaviors) : '') +
            ' · 可选 ' + count(d.menuSize) + '</div>' : ''}</details>` : ''}
      </article>`
    }).join('') : '<p class="mini">还没有决策记录。</p>'
  }
  async function refresh() {
    if (refreshing || !mounted()) return
    refreshing = true
    try {
      const r = await hf('/api/house/cabin-decisions', { cache:'no-store', timeout:5000 })
      if (!r.ok) throw Error('HTTP ' + r.status)
      const j = await r.json()
      if (!mounted()) return
      labels = j.labels || {}
      actions(j)
      decisions(j)
      const scope = el('cp-ev-scope')
      const rooms = Object.entries(labels.spaces || {}).filter(([id]) => id.includes('-'))
      const fingerprint = JSON.stringify(rooms)
      if (lastScope !== fingerprint) {
        lastScope = fingerprint
        scope.innerHTML = '<option value="global">全世界</option>' + rooms.map(([id,name]) =>
          '<option value="' + esc(id) + '">' + esc(name) + '</option>').join('')
      }
    } catch (err) {
      if (mounted()) el('cp-sub').textContent = '状态读取失败，稍后重试'
    } finally { refreshing = false }
  }
  box.onchange = async () => {
    changing = box.disabled = true
    try {
      const r = await hf('/api/house/cabin-intent', { method:'POST', timeout:5000, headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ auto:box.checked }) })
      const j = await r.json()
      if (!r.ok || !j.ok) throw Error()
      if (mounted()) box.checked = j.auto.enabled
    } catch {
      if (mounted()) { box.checked = !box.checked; el('cp-sub').textContent = '未能保存同步开关' }
    } finally { changing = false; if (mounted()) box.disabled = false }
  }
  el('cp-ev-send').onclick = async () => {
    const input = el('cp-ev-text'), message = el('cp-ev-msg'), button = el('cp-ev-send')
    if (!input.value.trim()) { message.textContent = '先写一句留言'; return }
    button.disabled = true
    try {
      const r = await hf('/api/world/broadcast', { method:'POST', timeout:5000, headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ text:input.value.trim(), scope:el('cp-ev-scope').value }) })
      const j = await r.json()
      if (!mounted()) return
      if (!r.ok || !j.ok) throw Error(j.error || '留言没有送达')
      message.textContent = '已广播 · ' + clock(j.event?.at)
      input.value = ''
    } catch (err) { if (mounted()) message.textContent = err.message }
    finally { if (mounted()) button.disabled = false }
  }
  refresh()
  every(refresh, 5000)
}

async function mount(main) {
  if (!main) throw new Error('WE_HOUSE.mount：没有挂载点')
  unmount()          // 连着挂两次也只留一个活着的页面
  GEN += 1
  MOUNTED = main
  main.innerHTML = `
    <div class="page-head page-head-row"><h1>小屋</h1>
      <div class="house-bar">
        <span class="hb-group"><span class="hb-label">游戏</span>
          <button class="hb" id="game-on" title="启动游戏本体（世界服务）"><span class="dot" id="game-dot"></span><span id="game-on-t">打开</span></button>
          <button class="hb" id="game-off" title="关掉游戏本体，存档保留">关闭</button>
        </span>
        <span class="hb-group">
          <button class="hb" id="house-wall" title="显示或隐藏桌面壁纸">🖥 壁纸</button>
          <a class="hb" id="house-web" href="http://127.0.0.1:53022/site/house-host.html?v=1.2-player" target="_blank" rel="noopener" title="打开同一个小屋，切换玩家模式或观察模式">🎮 进入小屋 / 操控 ↗</a>
        </span>
      </div>
      <p class="lead">可以旁观汐，也可以从「进入小屋 / 操控」亲自走进去。<span id="game-state" class="mini" role="status">正在读取游戏状态…</span> <span id="house-switch-result" class="mini" role="status"></span></p>
    </div>
    ${cabinPanelHtml()}`
  const q = (x) => main.querySelector(x)

  const gen = GEN
  const active = () => gen === GEN
  const gameOnBtn = q('#game-on')
  const gameOffBtn = q('#game-off')
  const gameDot = q('#game-dot')
  const gameOnT = q('#game-on-t')
  const gameStateEl = q('#game-state')
  const wallBtn = q('#house-wall')
  const resultEl = q('#house-switch-result')
  let gameBusy = false, wallBusy = false, readingGame = false, readingWall = false
  let gameRev = 0, wallRev = 0, show = null
  let game = { state: 'checking' }

  async function houseRequest(path, body) {
    const r = await hf('/api/house/' + path, body === undefined ? { cache: 'no-store', timeout: 3000 }
      : { method: 'POST', timeout: 30000, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const data = await r.json()
    if (!r.ok || data.ok !== true) throw Error(data.error || '服务没有确认操作')
    return data
  }
  function paint() {
    if (!active()) return
    const running = game.running === true
    gameOnBtn.disabled = gameBusy || wallBusy || running || game.state === 'checking' || game.state === 'stopping'
    gameOffBtn.disabled = gameBusy || wallBusy || game.state === 'off' || game.state === 'checking' || game.state === 'stopping'
    wallBtn.disabled = gameBusy || wallBusy || !running || typeof show !== 'boolean'
    wallBtn.textContent = wallBusy ? '🖥 切换壁纸…' : '🖥 壁纸：' + (show === null ? '未连上' : show ? '开' : '关')
    if (show !== null) wallBtn.setAttribute('aria-pressed', String(show))
    else wallBtn.removeAttribute('aria-pressed')
    wallBtn.title = !running ? '游戏运行后可切换壁纸' : show ? '隐藏桌面壁纸，游戏继续运行' : '恢复显示桌面壁纸'
    gameDot.className = 'dot ' + (running ? 'live' : 'dead')
    const desktop = game.desktop
    const presentation = desktop?.state === 'visible' ? '桌面直绘' + (desktop.fps > 0 ? ' · ' + Math.round(desktop.fps) + ' 帧/秒' : '')
      : desktop?.state === 'hidden' ? '壁纸已隐藏，角色仍在活动'
      : game.profile === 'idle' ? '画面已休眠，角色仍在活动' : '画面、位置与存档实时同步'
    gameStateEl.textContent = gameBusy ? '正在等待游戏确认…' : running ? '游戏在后台运行 · ' + presentation
      : { checking: '正在读取游戏状态…', off: '游戏已关闭 · 存档保留', stopping: '游戏正在关闭…',
          'stop-incomplete': '仍有后台未停止 · 可以重试关闭' }[game.state] || '游戏暂未连上 · 可以重试打开'
  }
  async function syncGameState() {
    if (gameBusy || readingGame) return
    readingGame = true
    const rev = gameRev
    try {
      const state = await houseRequest('game')
      if (active() && rev === gameRev) game = state
    } catch { if (active() && rev === gameRev) game = { state: 'unavailable' } }
    finally { readingGame = false; paint() }
  }
  async function syncWallBtn() {
    if (wallBusy || gameBusy || readingWall) return
    if (!game.running) { show = null; paint(); return }
    readingWall = true
    const rev = wallRev
    try {
      const data = await houseRequest('wall')
      if (active() && rev === wallRev) show = typeof data.show === 'boolean' ? data.show : null
    } catch { if (active() && rev === wallRev) show = null }
    finally { readingWall = false; paint() }
  }
  async function gameSwitch(on) {
    if (gameBusy || wallBusy) return
    gameBusy = true; gameRev++; wallRev++
    resultEl.textContent = ''
    gameOnT.textContent = on ? '启动中…' : '打开'
    gameOffBtn.textContent = on ? '关闭' : '关闭中…'
    paint()
    try {
      const data = await houseRequest('game', { on })
      if (active()) { game = data; if (!on) show = null }
    } catch (e) { if (active()) resultEl.textContent = e.message }
    if (!active()) return
    gameBusy = false
    gameOnT.textContent = '打开'; gameOffBtn.textContent = '关闭'
    paint()
    await syncGameState()
    await syncWallBtn()
  }
  gameOnBtn.onclick = () => gameSwitch(true)
  gameOffBtn.onclick = () => gameSwitch(false)
  wallBtn.onclick = async () => {
    if (wallBusy || gameBusy || typeof show !== 'boolean') return
    wallBusy = true; wallRev++
    resultEl.textContent = ''
    paint()
    try {
      const state = await houseRequest('wall', { show: !show })
      if (active()) show = state.show
    } catch (e) { if (active()) resultEl.textContent = e.message }
    if (!active()) return
    wallBusy = false
    paint()
    await syncWallBtn()
    await syncGameState()
  }
  const syncSwitches = async () => { await syncGameState(); if (active()) await syncWallBtn() }
  paint()
  syncSwitches()
  every(syncSwitches, 5000)
  mountCabinPanel(main)
}

  function state() {
    return { version: VERSION, mounted: !!MOUNTED, gen: GEN, timers: TIMERS.length, delays: DELAYS.length, inflight: INFLIGHT.length }
  }

  function unmount() {
    GEN += 1
    MOUNTED = null
    for (var i = 0; i < TIMERS.length; i++) clearInterval(TIMERS[i])
    TIMERS.length = 0
    for (var j = 0; j < DELAYS.length; j++) clearTimeout(DELAYS[j])
    DELAYS.length = 0
    for (var k = 0; k < INFLIGHT.length; k++) { try { INFLIGHT[k].abort() } catch (e) { } }
    INFLIGHT.length = 0
    try { if (document.fullscreenElement) document.exitFullscreen() } catch (e) { }
  }

  root.WE_HOUSE = { version: VERSION, mount: mount, unmount: unmount, state: state }
})(window)
