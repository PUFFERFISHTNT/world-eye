/*
 * console/pages/devices.js —— 「我的设备」页（2026-11-25 22:2x 建页，23:5x 接动作）
 * ============================================================================
 * 主人两条需求：
 *   ① 「控制台还要能多设备管理……你需要融合这个管理页面」——四路证据合成一张表，自己写一页；
 *   ② 「这些网页管理页面，APP都要内化成我们自己的，而不是先生成别人的项目」。
 * P0 只读（列表 + 三态 + 证据）；P1 接三个动作：探测 / 跑一句 / 改名。
 *
 * 低延迟的做法（主人 22:5x「记得要低延迟哦」）：
 *   · 动作只动那一张卡（按 data-key 找节点改），不整页重绘、不滚动跳位；
 *   · 探测先显示「探测中」再补结果，服务端 3 秒超时、30 秒缓存；
 *   · 跑一句先拿 taskId 立刻回话，再按 700ms 轮询，边跑边把字贴出来。
 *
 * 依赖：/api/devices（console/devices-api.mjs）、/api/devices/{probe,run,tasks,alias}、
 *       全局 esc 不在这里（本文件自带）、老式脚本无 bundler。
 * ============================================================================
 */
(function (root) {
  'use strict'

  var ONLINE_TEXT = { online: '在线', offline: '离线', unknown: '未知', revoked: '已吊销' }
  var ONLINE_CLASS = { online: 'ok', offline: 'bad', unknown: 'idle', revoked: 'bad' }
  var CHANNEL_TEXT = { self: '本机', lan: '局域网', ssh: 'SSH' }
  var POLL_MS = 700

  /* 后端可能给 online 布尔或 status 字符串（施工期两版并存），这里只认一种出口，页面不跟着抖。 */
  function statusOf(d) {
    if (d && d.revoked) return 'revoked'
    if (typeof d.online === 'boolean') return d.online ? 'online' : 'offline'
    if (typeof d.online === 'string') return d.online
    if (d && d.status) return String(d.status)
    return 'unknown'
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    })
  }

  var ago = function (d) { return d.lastSeenText || d.lastSeenAt || '没记录' }

  function chip(text, cls) {
    return '<span class="pill ' + (cls || 'idle') + '">' + esc(text) + '</span>'
  }

  function postJson(url, body) {
    return fetch(url, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().catch(function () { return {} }).then(function (j) {
        if (!j || j.ok === false) throw new Error((j && j.error) || ('接口报错 ' + r.status))
        return j
      })
    })
  }

  function actOf(d, id) {
    var list = (d && d.actions) || []
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i]
    return null
  }

  function sourceBadges(d) {
    return ((d.sources || d.evidence || [])).slice(0, 6).map(function (s) {
      var text = typeof s === 'string' ? s : (s.sourceText || s.source || '')
      var at = typeof s === 'string' ? '' : (s.atText || '')
      return '<span class="mini" style="border:1px solid var(--line,#2a3550);border-radius:10px;padding:1px 7px;margin-right:4px">' +
        esc(text) + (at ? ' · ' + esc(at) : '') + '</span>'
    }).join('')
  }

  /* 画面区（2026-11-25 23:5x 主人：「看着画面、点着鼠标键盘、还能敲命令行」）：
     只有本机和同网段 LAN 设备有；SSH / 只有台账的连画面按钮都不给，免得点了没反应。
     帧按 350ms 拉一次（服务端 200ms 缓存 + 截屏 ~250ms，实测 2~3 fps），
     用预加载换图，换帧时不闪；点图把坐标按 naturalSize 折回真实屏幕再发 click。 */
  var SCREEN_POLL_MS = 350

  function screenBox(d) {
    /* canScreen：对端自己声明的能力（老版本手机没报 screen，就别给它摆一个点了没反应的框）。
       只有服务端明确说 false 才收起来；字段缺省照旧给（兼容旧调用方与页面测试）。 */
    /* adb：手机 rootfs 没报 screen 能力，它的画面只有这台 Mac 上的 USB 调试能给（00:5x 接上）。 */
    var viaAdb = d && d.channel === 'adb'
    if (!d || (d.channel !== 'self' && !viaAdb && !(d.channel === 'lan' && d.canScreen !== false))) return ''
    return '<div class="dv-screen" data-role="screen" hidden style="margin-top:8px">' +
      '<div class="mini" style="margin-bottom:5px">画面 · ' +
      esc(d.channel === 'self' ? '本机直接截' : viaAdb ? (d.adbAuto ? '本机 adb 直连（按唯一一台自动对上）' : '本机 adb 直连') : '局域网直连') +
      ' · 点一下等于在那台点一下</div>' +
      '<img class="dv-shot" alt="设备画面" style="width:100%;max-width:1100px;border-radius:8px;border:1px solid var(--line,#2a3550);cursor:crosshair;display:block">' +
      '<div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
      '<input class="dv-type" placeholder="打字…（发到那台的焦点里）" style="flex:1;min-width:160px;padding:5px 8px;border-radius:7px;border:1px solid var(--line,#2a3550);background:#0b1219;color:inherit;font-size:12px">' +
      '<button class="mini-btn" data-act="screen-type">打字</button>' +
      '<input class="dv-key" placeholder="按键名（return/esc/tab/…）" style="width:170px;padding:5px 8px;border-radius:7px;border:1px solid var(--line,#2a3550);background:#0b1219;color:inherit;font-size:12px">' +
      '<button class="mini-btn" data-act="screen-key">发送</button>' +
      '<button class="mini-btn" data-act="screen-close">收画面</button></div>' +
      '<div style="margin-top:6px;display:flex;gap:6px;align-items:center">' +
      '<input class="dv-cmd" placeholder="在那台敲一行命令（有 token 的局域网才通）" style="flex:1;min-width:200px;padding:5px 8px;border-radius:7px;border:1px solid var(--line,#2a3550);background:#0b1219;color:inherit;font-size:12px">' +
      '<button class="mini-btn" data-act="screen-exec">运行</button></div>' +
      '<pre class="dv-cmdout" style="margin-top:6px;max-height:180px;overflow:auto;white-space:pre-wrap;font-size:11.5px"></pre>' +
      '<div class="mini dv-screenmeta"></div>' +
      '</div>'
  }

  function paintShot(section, d, state, done) {
    var img = section.querySelector('.dv-shot')
    var meta = section.querySelector('.dv-screenmeta')
    if (!img) { if (done) done(); return }
    var url = '/api/devices/screen?key=' + encodeURIComponent(d.key) + '&w=1100&t=' + Date.now()
    var probe = new Image()
    var started = Date.now()
    var finish = function () { if (done) done() }
    probe.onload = function () {
      img.src = url
      // 手机给的是原生分辨率（点图按 naturalWidth 折回像素才不偏），别在这儿另外缩。
      if (meta) meta.textContent = '帧 ' + (Date.now() - started) + 'ms · ' + probe.naturalWidth + '×' + probe.naturalHeight
      finish()
    }
    probe.onerror = function () {
      if (meta) meta.textContent = '这台的画面取不到（先点「探测」看看通不通）'
      state.stop = true
      finish()
    }
    probe.src = url
  }

  function startScreen(section, d) {
    var box = part(section, 'screen')
    if (!box) return
    box.hidden = false
    var state = { stop: false, busy: false }
    /* 自定步（00:5x）：原来 180ms 就放开 busy，慢设备会攒一串请求。改成「这一帧回来了才发下一帧」，
       快设备（局域网 ~5fps）照样跑满，手机那种一帧 ~800ms 的就自己慢下来，不会越堆越多。 */
    var tick = function () {
      if (state.stop || box.hidden) return
      if (!state.busy) {
        state.busy = true
        paintShot(section, d, state, function () { setTimeout(function () { state.busy = false }, 60) })
      }
      setTimeout(tick, SCREEN_POLL_MS)
    }
    tick()

    var img = section.querySelector('.dv-shot')
    if (img) {
      img.onclick = function (e) {
        if (!img.naturalWidth) return
        var rect = img.getBoundingClientRect()
        var x = Math.round((e.clientX - rect.left) * img.naturalWidth / rect.width)
        var y = Math.round((e.clientY - rect.top) * img.naturalHeight / rect.height)
        postJson('/api/devices/screen/input', { deviceKey: d.key, action: 'click', x: x, y: y })
          .then(function () {
            var meta = section.querySelector('.dv-screenmeta')
            if (meta) meta.textContent = '点了 ' + x + ',' + y
          })
          .catch(function (err) {
            var meta = section.querySelector('.dv-screenmeta')
            if (meta) meta.textContent = '✗ ' + (err && err.message)
          })
      }
    }

    var typeBtn = section.querySelector('[data-act="screen-type"]')
    if (typeBtn) typeBtn.onclick = function () {
      var input = section.querySelector('.dv-type')
      var text = (input.value || '')
      if (!text) { input.focus(); return }
      postJson('/api/devices/screen/input', { deviceKey: d.key, action: 'type', text: text })
        .then(function () { input.value = '' })
        .catch(function (err) { say(section, '✗ 打字失败：' + (err && err.message), 'bad') })
    }

    var keyBtn = section.querySelector('[data-act="screen-key"]')
    if (keyBtn) keyBtn.onclick = function () {
      var input = section.querySelector('.dv-key')
      var key = (input.value || '').trim()
      if (!key) { input.focus(); return }
      postJson('/api/devices/screen/input', { deviceKey: d.key, action: 'key', key: key })
        .catch(function (err) { say(section, '✗ 按键失败：' + (err && err.message), 'bad') })
    }

    var execBtn = section.querySelector('[data-act="screen-exec"]')
    if (execBtn) execBtn.onclick = function () {
      var input = section.querySelector('.dv-cmd')
      var out = section.querySelector('.dv-cmdout')
      var cmd = (input.value || '').trim()
      if (!cmd) { input.focus(); return }
      execBtn.disabled = true
      out.textContent = '$ ' + cmd + '\n…'
      postJson('/api/devices/exec', { key: d.key, cmd: cmd, timeoutSec: 20 })
        .then(function (j) {
          out.textContent = '$ ' + cmd + '\n' + (j.stdout || '') + (j.stderr ? '\n[stderr] ' + j.stderr : '') + '\n[' + (j.ms || 0) + 'ms]'
        })
        .catch(function (err) { out.textContent = '$ ' + cmd + '\n✗ ' + (err && err.message) })
        .then(function () { execBtn.disabled = false })
    }

    var closeBtn = section.querySelector('[data-act="screen-close"]')
    if (closeBtn) closeBtn.onclick = function () { state.stop = true; box.hidden = true }
  }

  function buttons(d) {
    var probe = actOf(d, 'probe')
    var run = actOf(d, 'run')
    var rename = actOf(d, 'rename')
    /* 三条都按服务端的 enabled 走；投影里没给这一条就当不可用——别在页面上写死「总能按」，
       脱敏视图里 rename 也是关的。 */
    function btn(act, label, meta) {
      var ok = meta && meta.enabled
      var title = ok ? (meta.hint || '') : ((meta && meta.reason) || '暂不可用')
      return '<button class="mini-btn" data-act="' + act + '"' +
        (ok ? ' title="' + esc(title) + '"' : ' disabled title="' + esc(title) + '"') + '>' + label + '</button>'
    }
    var screen = (d && (d.channel === 'self' || d.channel === 'lan' || d.channel === 'adb'))
      ? '<button class="mini-btn" data-act="screen" title="看画面 / 点 / 打字 / 命令行">画面</button>'
      : ''
    return btn('probe', '探测', probe) + btn('run', '跑一句', run) + btn('rename', '改名', rename) + screen +
      '<span class="mini dv-hint"></span>'
  }

  function card(d) {
    var st = statusOf(d)
    var ch = d.channel || ''
    var ev = (d.evidence || []).map(function (e) {
      return '<tr><td class="mini">' + esc(e.sourceText || e.source) + '</td><td class="mini">' + esc(e.atText || '') + '</td><td class="mini">' + esc(e.detail || '') + '</td></tr>'
    }).join('')
    return '<section class="panel dv-card" data-key="' + esc(d.key) + '">' +
      '<div class="ph-top"><b class="dv-name">' + esc(d.name || d.id) + '</b>' +
      '<span class="mini">' + esc(d.platformText || d.platform || '平台不明') + (d.roleTexts && d.roleTexts[0] ? ' · ' + esc(d.roleTexts[0]) : '') +
      (ch ? ' · ' + esc(CHANNEL_TEXT[ch] || ch) : '') + '</span>' +
      chip(ONLINE_TEXT[st] || st, ONLINE_CLASS[st] || 'idle') +
      (d.isLeaseOwner ? chip('当值', 'ok') : '') +
      (d.selected ? chip('已选中', 'idle') : '') +
      (d.alias ? chip('改过名', 'idle') : '') +
      '<span class="spacer"></span><span class="mini">最后 ' + esc(ago(d)) + '</span></div>' +
      '<div style="margin:8px 0 6px">' + sourceBadges(d) + '</div>' +
      '<div class="mini dv-probeout" data-role="probe"></div>' +
      '<div class="ph-acts dv-acts" style="margin-top:8px">' + buttons(d) + '</div>' +
      '<div class="dv-runbox" data-role="run" hidden style="margin-top:8px">' +
      '<input class="dv-prompt" placeholder="从那台跑一句什么（会花对面那台的模型钱）" style="width:70%;padding:5px 8px;border-radius:7px;border:1px solid var(--line,#2a3550);background:#0b1219;color:inherit;font-size:12px">' +
      '<button class="mini-btn" data-act="run-go">发</button>' +
      '<button class="mini-btn" data-act="run-close">收起</button>' +
      '<pre class="dv-out" style="margin-top:6px;max-height:220px;overflow:auto;white-space:pre-wrap"></pre>' +
      '<div class="mini dv-task"></div></div>' +
      '<div class="dv-renamebox" data-role="rename" hidden style="margin-top:8px">' +
      '<input class="dv-alias" maxlength="40" placeholder="新显示名（留空 = 改回原名）" style="width:40%;padding:5px 8px;border-radius:7px;border:1px solid var(--line,#2a3550);background:#0b1219;color:inherit;font-size:12px">' +
      '<button class="mini-btn" data-act="rename-save">存</button>' +
      '<button class="mini-btn" data-act="rename-cancel">算了</button></div>' +
      screenBox(d) +
      (ev ? '<details style="margin-top:8px"><summary class="mini">证据（谁在什么时候说的）</summary><table class="mini" style="width:100%">' + ev + '</table></details>' : '') +
      '</section>'
  }

  /* 动作只改这一张卡里的小块，不动整页：位置、滚动都不跳。 */
  function part(section, role) {
    return section.querySelector('[data-role="' + role + '"]')
  }

  function say(section, text, cls) {
    var out = part(section, 'probe')
    if (!out) return
    out.textContent = text
    out.style.color = cls === 'bad' ? 'var(--red,#ff7b7b)' : cls === 'ok' ? 'var(--green,#57d9d0)' : ''
  }

  function wire(section, d, refreshCard) {
    var MB = section.querySelectorAll('[data-act]')

    function show(node, yes) { if (node) node.hidden = !yes }

    MB.forEach(function (btn) {
      var act = btn.getAttribute('data-act')
      if (act === 'probe') {
        btn.onclick = function () {
          if (btn.disabled) return
          btn.disabled = true
          say(section, '探测中…（最多 3 秒）')
          postJson('/api/devices/probe', { key: d.key })
            .then(function (j) {
              var p = j.probe || {}
              if (p.ok) say(section, '✓ ' + (p.detail || '通') + (p.ms ? ' · ' + p.ms + 'ms' : '') + (p.cached ? ' · 缓存' : ''), 'ok')
              else say(section, '✗ ' + (p.error || '探测失败') + (p.ms ? ' · ' + p.ms + 'ms' : ''), 'bad')
            })
            .catch(function (e) { say(section, '✗ ' + (e && e.message), 'bad') })
            .then(function () { btn.disabled = false })
        }
      } else if (act === 'run') {
        btn.onclick = function () { show(part(section, 'run'), true); section.querySelector('.dv-prompt').focus() }
      } else if (act === 'run-close') {
        btn.onclick = function () { show(part(section, 'run'), false) }
      } else if (act === 'run-go') {
        btn.onclick = function () {
          var input = section.querySelector('.dv-prompt')
          var out = section.querySelector('.dv-out')
          var meta = section.querySelector('.dv-task')
          var prompt = (input.value || '').trim()
          if (!prompt) { input.focus(); return }
          btn.disabled = true
          out.textContent = ''
          meta.textContent = '派发中…'
          postJson('/api/devices/run', { key: d.key, prompt: prompt })
            .then(function (j) {
              meta.textContent = '任务 ' + j.task.id + ' 在跑（先回任务号，不干等）'
              poll(j.task.id, 0)
            })
            .catch(function (e) { meta.textContent = '✗ ' + (e && e.message); btn.disabled = false })

          function poll(id, fails) {
            fetch('/api/devices/tasks?id=' + encodeURIComponent(id), { cache: 'no-store' })
              .then(function (r) { return r.json() })
              .then(function (j) {
                var t = j && j.task
                if (!t) throw new Error((j && j.error) || '任务不在了')
                out.textContent = t.output || ''
                out.scrollTop = out.scrollHeight
                if (t.status === 'running') {
                  meta.textContent = '跑着… ' + Math.round((Date.now() - t.startedAt) / 1000) + 's（' + t.id + '）'
                  setTimeout(function () { poll(id, fails) }, POLL_MS)
                  return
                }
                meta.textContent = (t.ok ? '✓ 跑完 ' : '✗ 没跑成 ') + (t.ms ? (t.ms / 1000).toFixed(1) + 's' : '') + (t.error ? ' · ' + t.error : '')
                meta.style.color = t.ok ? 'var(--green,#57d9d0)' : 'var(--red,#ff7b7b)'
                btn.disabled = false
              })
              .catch(function (e) {
                // 偶发一次读不到不算失败：给三次机会。
                if (fails < 3) return setTimeout(function () { poll(id, fails + 1) }, 1200)
                meta.textContent = '✗ 读任务失败：' + (e && e.message)
                btn.disabled = false
              })
          }
        }
      } else if (act === 'rename') {
        btn.onclick = function () { show(part(section, 'rename'), true); section.querySelector('.dv-alias').focus() }
      } else if (act === 'screen') {
        btn.onclick = function () {
          var box = part(section, 'screen')
          if (!box) return
          if (box.hidden) startScreen(section, d)
          else box.hidden = true
        }
      } else if (act === 'rename-cancel') {
        btn.onclick = function () { show(part(section, 'rename'), false) }
      } else if (act === 'rename-save') {
        btn.onclick = function () {
          var input = section.querySelector('.dv-alias')
          var alias = (input.value || '').trim()
          btn.disabled = true
          postJson('/api/devices/alias', { key: d.key, alias: alias })
            .then(function () {
              // 只换这一张卡的名字，不重排整页（改完名就跳位是最烦的）。
              if (refreshCard) return refreshCard(d)
              var nameNode = section.querySelector('.dv-name')
              if (nameNode) nameNode.textContent = alias || d.name
            })
            .catch(function (e) { say(section, '✗ 改名失败：' + (e && e.message), 'bad') })
            .then(function () { btn.disabled = false; show(part(section, 'rename'), false) })
        }
      }
    })
  }

  /* 手机并进这一页（主人 2026-11-25：「把手机和我的设备可以合在一起」）：
     手机操控段是 app.js 里原来的 viewPhone，内嵌时不画整页大标题。挂不上就说明一句，别让半页空白。 */
  function mountPhone(main) {
    var host = document.createElement && document.createElement('div')
    if (!host || !main) return
    host.id = 'dv-phone'
    main.appendChild(host)
    if (typeof window.viewPhone !== 'function') {
      host.innerHTML = '<div class="empty">手机段没加载到（app.js 里的 viewPhone 不在）</div>'
      return
    }
    try { window.viewPhone(host, { embedded: true }) } catch (e) {
      host.innerHTML = '<div class="empty">手机段没挂上：' + esc(e && e.message) + '</div>'
    }
  }

  function renderSys(main) {
    main.innerHTML = '<div class="page-head"><h1>我的设备</h1><p class="lead">四路证据合成一张表：心跳台账 / LAN 邻居 / 主机表 / 租约。看见过不等于在线，在线也不等于能派活。</p></div><div class="loading">读设备…</div>'
    fetch('/api/devices', { cache: 'no-store' })
      .then(function (r) { return r.json() })
      .then(function (j) {
        if (!j || j.ok === false) throw new Error((j && j.error) || '接口报错')
        var dir = j.directory || j
        var list = dir.devices || []
        var c = dir.counts || {}
        var srcs = (dir.sources || []).map(function (s) {
          return '<span class="mini" style="margin-right:10px">' + esc(s.sourceText || s.source) + '：' + esc(s.stateText || s.state) +
            (s.observedAtText ? ' · ' + esc(s.observedAtText) : '') + '</span>'
        }).join('')
        var head = '<div class="page-head"><h1>我的设备</h1><p class="lead">四路证据合成一张表：心跳台账 / LAN 邻居 / 主机表 / 租约。看见过不等于在线，在线也不等于能派活。</p></div>'
        var bar = '<div class="panel" style="margin-bottom:12px"><b>' + esc(c.total || list.length) + ' 台</b>' +
          ' <span class="mini">在线 ' + esc(c.online || 0) + ' · 未知 ' + esc(c.unknown || 0) + ' · 离线 ' + esc(c.offline || 0) +
          (c.leaseOwner ? ' · 当值 ' + esc(c.leaseOwner) : '') + '</span>' +
          '<div style="margin-top:6px">' + srcs + '</div>' +
          '<div style="margin-top:8px"><button class="mini-btn" id="dv-refresh">刷新</button> <span class="mini" id="dv-at">' + esc(dir.atText || '') + '</span></div></div>'
        main.innerHTML = head + bar + (list.length
          ? '<div class="ph-grid">' + list.map(card).join('') + '</div>'
          : '<div class="empty">一个设备都没读到：先看 sources 里哪一路是 unavailable。</div>')
        var btn = document.getElementById('dv-refresh')
        if (btn) btn.onclick = function () { renderSys(main) }
        /* 单张卡刷新：改完名只拉这一台的显示（目录很小，但只重画一张卡，别的卡状态不丢）。 */
        var refreshCard = function (d) {
          return fetch('/api/devices', { cache: 'no-store' }).then(function (r) { return r.json() }).then(function (j) {
            var now = ((j && (j.directory || j).devices) || []).find(function (x) { return x.key === d.key })
            if (!now) return
            var old = main.querySelector('.dv-card[data-key="' + (window.CSS && CSS.escape ? CSS.escape(d.key) : d.key) + '"]')
            if (!old) return
            var tmp = document.createElement('div')
            tmp.innerHTML = card(now)
            var fresh = tmp.firstChild
            old.parentNode.replaceChild(fresh, old)
            wire(fresh, now, refreshCard)
          })
        }
        var cards = main.querySelectorAll('.dv-card')
        for (var i = 0; i < cards.length; i++) wire(cards[i], list[i], refreshCard)
        mountPhone(main)
      })
      .catch(function (e) {
        main.innerHTML = '<div class="page-head"><h1>我的设备</h1></div><div class="empty">读不到 /api/devices：' + esc(e && e.message) + '</div>'
      })
  }

  root.viewDevices = function (main) { renderSys(main) }
  /* 给单测留一个干净出口：按钮的禁用/可用与失败文案全在 card() 里定，
     不靠真浏览器也能钉住「动作能不能按、按不按得了」。和 pages/ia.js 的 WE_IA 同一套做法。 */
  /* screenBox 也挂出来：手机上那块画面框的开关（adb 通道）得有单测钉着。 */
  root.WE_DEVICES = { card: card, statusOf: statusOf, esc: esc, screenBox: screenBox, paintShotUrl: function (d) {
    return '/api/devices/screen?key=' + encodeURIComponent(d.key) + '&w=1100'
  } }
})(window)
