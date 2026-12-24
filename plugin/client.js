/**
 * dsh-world-eye —— 浏览器半端：设置 → 「世界之眼」一页
 * ============================================================================
 * 自注册脚本（不是 ESM）：window.__ModuleLoader__.load({ id, factory })
 * 进「设置」的方式跟 dsh-bili-scroll 一样：slots.inject('settings.section', …)
 *
 * 这一页只做四件事：看它现在什么状态 / 改作息和额度 / 管源 / 按一下让它醒。
 * 所有读写都走 /api/world-eye/*（Host 半端），配置的唯一真相是
 * ~/.dsh/world-eye/config.json —— 这一页和 eye_config 工具改的是同一个文件。
 *
 * 2026-10-29 主人：「整理一下世界之眼设置页面的内容，放在一个设置页面里面多个栏目，
 * 堆在一起看不清。可以像刷B站那个变成多个栏目。当然第一个肯定是显示会话状态。」
 * ⇒ 把原来一整条长页面拆成四个栏目（状态 / 出海 / 内容 / 检测），做法照抄同机的
 *    dsh-bili-scroll-local：顶部 tab + 栏目「隐藏而非卸载」（data-we-away = display:none），
 *    切栏目只改一个 state —— 不丢输入、不重新请求、不打断 5 秒轮询。
 *
 * 2026-11-01 19:2x 主人：「已经迁移的可以在 DSH 设置页面删除了。」
 * ⇒ 出海（作息/额度/模型）、内容（源/发布/手动）、抖音 三整栏已经全搬进
 *    本地控制台 http://127.0.0.1:8791；这里只留「状态」和「检测」两栏 + 顶上一个
 *    「打开控制台」按钮（端口可改）。删掉的是 h() 子树，状态还是照常拉、5 秒轮询不变。
 *    检测栏留着是因为它报的是宿主自己的事（文件描述符/读账耗时/在岸闸/日志），控制台看不到。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-world-eye',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const API = '/api/world-eye'

    /* 2026-10-29 抖音接进来（契约 docs/douyin-integration.md §4）。
       这一页里的「抖音」栏要能在**宿主的 douyin 默认值还没落地**时也画得出来：
       所以这里抄了一份契约的默认值当兜底。真值以 config.json 的 douyin 块为准
       （/state 返回的 config 已经是合并过的），这里只是「缺字段别崩」。
       ⚠️ 字段名一个都不许改：lib/core.mjs 的 DEFAULT_CONFIG、lib/douyin.mjs 的默认表、
          这一页，是同一组名字。 */
    const DY_DEFAULTS = {
      enabled: true,
      home: '',
      pythonPath: '',
      cdpUrl: '',
      profilePort: 0,
      headless: false,          // ⚠️ 关着 = 带界面：抖音的评论区/发送按钮只在带界面时出现（契约 §4 实测）
      browserChannel: '',
      /* 2026-11-01 20:2x：看片三项挪到世界之眼顶层 watch.*（和 B站 共用一套），
         这一页不再单独列；页面数值从 /state 的 config.watch 读。 */
      autoLike: false,
      autoComment: false,
      autoReply: false,
      autoShare: false,
      autoDm: false,
      /* 投稿没有自己的开关（主人 2026-10-29 17:5x：「投稿这类的设置和发B站投稿一个设置」）：
         它跟 B站 的 eye_upload / eye_publish 用同一个全局 publish.video + 两步确认，
         所以这里故意**不放** autoPublish / publishDraft —— 配置里也没有了。 */
      sticker: true,
      mentionName: '',
      msgAllowTo: [],
      /* 额度六项：watch / like / comment / reply / share / dm。
         没有 publish（主人 17:5x 明确删了：投稿不按天限额，走 B站 那套两步确认）。 */
      daily: { watch: 8, like: 20, comment: 10, reply: 10, share: 10, dm: 5 },
      keywords: ['DeepSeek Harness', 'AI 智能体'],
      /* ⚠️ 2026-10-29 17:5x 主人：「成片的 comfyui 这个不要做进插件里面。因为你看看记忆，
         大肥鱼的 comfyui 在 Windows 不在 mac」——所以这一栏没有 comfy.url / comfy.outputDir，
         也不列本地成片。要发 Windows 那台的片：先 eye_win 拉回本机，再把本地路径给 publish。 */
    }
    /* 装没装的那六样（契约 §3 status().installed）。写成表是因为页面上要能说清
       「还差什么、差的东西是干嘛的」——只显示一个 false 等于让人去猜。 */
    const DY_NEED = [
      ['python', 'Python 解释器', '没找到能用的 python（要 3.12；3.15 装不了转写依赖）'],
      ['venv', 'venv（依赖装在它自己家里）', '还没建 venv —— 点「装依赖」会自己建'],
      ['mcp', 'MCP 半边（vendor/douyin-mcp）', '插件包里缺 vendor/douyin-mcp/mcp_server.py'],
      ['lab', '视频理解（抽帧 + 转写）', '缺 vendor/video-understanding-lab —— 看片会只剩字幕、没有抽帧图'],
      ['playwright', 'Playwright 浏览器', '还没 playwright install chromium —— 浏览器起不来'],
      ['asr', 'faster-whisper（转写模型，可选）', '没装 faster-whisper：看片只能读抖音自带字幕，没字幕就没转写'],
    ]

    const asJson = async (res) => {
      if (res.ok) return res.json()
      throw new Error(`HTTP ${res.status}`)
    }
    const jget = async (p) => asJson(await fetch(API + p, { credentials: 'same-origin' }))
    const jpost = async (p, body) => asJson(await fetch(API + p, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }))

    const CSS = `
[data-we-console]{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));}
[data-we-page]{display:flex;flex-direction:column;gap:16px;padding:2px 2px 10px;max-width:680px;}
[data-we-sec]{display:flex;flex-direction:column;gap:8px;min-width:0;}
[data-we-h]{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-we-row]{display:flex;align-items:center;gap:10px;flex-wrap:nowrap;min-width:0;}
[data-we-row][data-we-wrap]{flex-wrap:wrap;}
[data-we-row][data-we-stack]{flex-direction:column;align-items:stretch;gap:6px;}
[data-we-stack] [data-we-input]{flex:0 0 auto;width:100%;min-width:0;max-width:none;}
[data-we-grow]{flex:1 1 auto;min-width:0;font-size:13px;line-height:19px;overflow-wrap:break-word;}
[data-we-note]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-we-plan]{font-size:11px;line-height:17px;padding:7px 9px;border-radius:8px;border-left:3px solid #3b82f6;background:rgba(59,130,246,.12);color:var(--dsw-alias-label-secondary,#cfd4dc);word-break:break-word;}
[data-we-sw]{flex:none;width:38px;height:22px;border-radius:11px;border:0;cursor:pointer;position:relative;
  background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.35));transition:background .15s;padding:0;}
[data-we-sw][data-on]{background:#3b82f6;}
[data-we-sw] i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s;display:block;}
[data-we-sw][data-on] i{left:19px;}
[data-we-input]{flex:1 1 200px;width:100%;min-width:110px;max-width:320px;box-sizing:border-box;padding:7px 9px;border-radius:8px;font-size:12px;
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));
  color:inherit;font-family:inherit;}
[data-we-input]:focus{outline:none;border-color:#3b82f6;}
[data-we-num]{flex:0 0 88px;width:88px;min-width:0;max-width:88px;text-align:center;}
[data-we-btn]{flex:none;padding:7px 12px;border-radius:8px;font-size:12px;cursor:pointer;font-family:inherit;
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.14));color:inherit;}
[data-we-btn]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.24));}
[data-we-btn][data-primary]{background:#3b82f6;border-color:#3b82f6;color:#fff;}
[data-we-btn][disabled]{opacity:.5;cursor:default;}
[data-we-msg]{font-size:11px;line-height:16px;padding:7px 9px;border-radius:8px;word-break:break-word;
  background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));color:var(--dsw-alias-label-tertiary,#9aa0a6);}
/* 自检结果是一列一行（✓/✗ + 名字 + 耗时），要保留换行，别压成一大段 */
[data-we-msg][data-we-multi]{white-space:pre-wrap;}
[data-we-msg][data-warn]{color:#f59e0b;}
[data-we-kv]{font-size:11px;line-height:17px;color:var(--dsw-alias-label-tertiary,#9aa0a6);word-break:break-all;}
[data-we-pre]{font-size:11px;line-height:16px;max-height:220px;overflow:auto;white-space:pre-wrap;margin:0;
  padding:8px;border-radius:8px;background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));}
[data-we-bar]{height:6px;border-radius:3px;background:rgba(128,128,128,.25);overflow:hidden;}
[data-we-bar] i{display:block;height:100%;background:#3b82f6;}
[data-we-tag]{flex:none;font-size:10px;padding:1px 6px;border-radius:6px;background:rgba(128,128,128,.18);}
/* ── 栏目 tab：三段照抄 dsh-bili-scroll-local 的 [data-bd-tabs]/[data-bd-tab]/[data-bd-away]，
 *    只改前缀。颜色全部走 --dsw-alias-*（bili-scroll 里记过教训：用了不存在的 --dsw-alias-bg-layer-1
 *    这类名字，fallback 会落到硬编码深色 ⇒ 浅色主题下黑底黑字），所以每个变量都带一个中性 fallback。 */
[data-we-tabs]{display:flex;gap:4px;padding:4px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));}
[data-we-tab]{flex:1;min-width:0;cursor:pointer;font:inherit;font-size:13px;padding:7px 10px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);}
[data-we-tab]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));}
[data-we-tab][aria-selected=true]{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,inherit);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.12);}
[data-we-away]{display:none !important;}
/* 此刻卡：出海会话在不在跑 / 在岸在不在班 / 有没有被延后 —— 原来这一块埋在「作息」里，
   要滚半天才看得见它是不是在跑，现在摆到状态栏最上面，字号也比正文大一档。 */
[data-we-live]{display:flex;flex-direction:column;gap:3px;font-size:13px;line-height:19px;padding:10px 12px;border-radius:10px;word-break:break-word;
  border-left:3px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));
  color:var(--dsw-alias-label-primary,inherit);}
[data-we-live][data-tone=run]{border-left-color:#22c55e;}
[data-we-live][data-tone=wait]{border-left-color:#f59e0b;}
/* 出海失败警示：真故障，不能跟别人的提示混在一个颜色里 */
[data-we-alarm]{font-size:12px;line-height:18px;padding:8px 10px;border-radius:8px;word-break:break-word;
  border-left:3px solid #ef4444;background:rgba(239,68,68,.12);color:var(--dsw-alias-label-primary,inherit);}
[data-we-alarm] b{color:#ef4444;}
`

    /* ── 2026-12-24 15:58 主人：「控制台能不能做到应用里面而不是外面开个浏览器」──
       DSH Web 的左侧栏面板：注册 `sidebar.panellist`（图标入口）+ `main`（整页）
       两个槽，同样的 id `world-eye`，侧栏点进去是整页 iframe，装本地控制台
       （端口取 /api/world-eye/state 的 config.console.port，缺省 8791）。
       DSH GO 2.3.3 的「网页岛」会把这个 main 面板放进应用内 WebView
       （全部功能 › 插件 › 世界之眼），手机上不再跳外置浏览器。 */
    const ConsoleIcon = ({ size }) => h('span', {
      style: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: size || 20, height: size || 20,
        fontSize: Math.round((size || 20) * 0.82), lineHeight: 1,
      },
      'aria-hidden': 'true',
    }, '◉')

    function ConsoleFrame() {
      const [port, setPort] = React.useState(0)
      React.useEffect(() => {
        let alive = true
        jget('/state').then((r) => {
          const p = Number(r?.config?.console?.port) || 8791
          if (alive) setPort(p)
        }).catch(() => { if (alive) setPort(8791) })
        return () => { alive = false }
      }, [])
      if (!port) {
        return h('div', { 'data-we-console-loading': '', style: { padding: '24px', opacity: 0.65, fontSize: '13px' } },
          '正在打开控制台…')
      }
      return h('div', {
        'data-we-console-frame': '',
        style: { display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0, flex: 1 },
      }, h('iframe', {
        src: `http://127.0.0.1:${port}/`,
        title: '世界之眼控制台',
        style: { flex: 1, width: '100%', height: '100%', minHeight: 0, border: 0 },
      }))
    }

    function Panel() {
      const [st, setSt] = React.useState(null)
      const [cfg, setCfg] = React.useState(null)
      const [msg, setMsg] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [doc, setDoc] = React.useState(null)
      const [diag, setDiag] = React.useState(null)
      const [diagBusy, setDiagBusy] = React.useState(false)
      /* 2026-10-29：当前栏目。status | wake | content | diag —— 默认「状态」（主人：第一个肯定是会话状态）。
         切栏目只 setTab：栏目是「隐藏而非卸载」，所以输入框里没保存的字、已读到的日志都还在，也不会重新请求。 */
      const [tab, setTab] = React.useState('status')
      /* 2026-10-29：抖音那张状态卡。它单独一份 state（不塞进 st）——
         /api/world-eye/douyin 和 /state 是两条路，一条挂了不该把整页拖死。
         只在挂载时读一次 + 手动刷新 + 每次动作之后重读；**不跟着 5 秒轮询刷**
         （Lead 的界面规矩：轮询只有 /state 那一条，别在切栏目时重复打请求）。 */
      const [dys, setDys] = React.useState(null)
      const [dyNote, setDyNote] = React.useState('')
      const [dyMsg, setDyMsg] = React.useState('')
      const [dyBusy, setDyBusy] = React.useState('')
      const [dyQr, setDyQr] = React.useState('')
      /* ⭐ 2026-10-29 18:2x 主人：「抖音设置页面关注关键词无法修改。」
         根因：这几个输入框是「边打边存」—— 每敲一个字符就 split 成数组再 join 回来，
         逗号、空格当场被吃掉，第二个关键词永远打不进去（看着就是「删了又回来」）。
         现在改成**草稿**：打字只动草稿，失焦或回车才落配置。其它行不动。 */
      const [dyDrafts, setDyDrafts] = React.useState({})
      /* 2026-10-30 主人：「出海和在岸分别切换模型」「实时切换立马生效」。
         这一栏的数据只有一条来源：/api/world-eye/models（后端读桌面 profile 的模型配置页）。
         存一份在这儿是为了 select 有选项、有当前值；切换就是一次 POST，返回即新状态。 */
      const [models, setModels] = React.useState(null)
      const [modelMsg, setModelMsg] = React.useState('')
      const [modelBusy, setModelBusy] = React.useState('')
      /* 2026-10-30 23:3x 主人：「简单一点，点击启用、配置模型、配置思考程度、能上下移动次序」。
         加候选时先出一行空的让主人选模型；选完才落盘（不预填重复项）。 */
      const [modelAdd, setModelAdd] = React.useState('')
      /* 2026-10-30 15:11 主人：「设置里面加一个功能可以配置三个API key按照顺序用」。
         数据来自 /api/world-eye/failover（读 state/model-failover.json + 问本地中继 /health）。 */
      const [fo, setFo] = React.useState(null)
      const [foMsg, setFoMsg] = React.useState('')
      const [foBusy, setFoBusy] = React.useState(false)
      /* 会话人格按钮的名字 / 默认开没开（2026-12-19：设置页里那颗总开关） */
      const [personaInfo, setPersonaInfo] = React.useState(null)
      const pollRef = React.useRef(null)

      const load = async () => {
        try {
          const r = await jget('/state')
          setSt(r.state)
          setCfg(r.config)
        } catch (e) {
          setMsg(/404/.test(String(e.message))
            ? '读状态失败：HTTP 404 —— 宿主这一侧没挂上 /api/world-eye（插件加载时没拿到 webServer，重启一次 DSH 就好）'
            : `读状态失败：${e.message}`)
        }
      }
      const loadDiag = async () => {
        setDiagBusy(true)
        try { setDiag(await jget('/diagnostics')) }
        catch (e) { setMsg(`检测失败：${e.message}`) }
        finally { setDiagBusy(false) }
      }

      /* ── 抖音（2026-10-29 接入）─────────────────────────────────────────
         GET  /api/world-eye/douyin        → { ok, status }（形状 = 契约 §3 status()）
         POST /api/world-eye/douyin        → { action: setup|login|login_poll|selfcheck|cleanup|config }
         GET  /api/world-eye/douyin/qr.png → 二维码图片本体（本地路径不进 DOM）
         配置本身仍然走 POST /config 那一块（整块 config 深合并）—— 这套写法跟上面
         「保存设置」是同一个通道，所以保存完立刻生效，不会出现两份真相。 */
      const loadDy = async () => {
        try {
          const r = await jget('/douyin')
          setDys(r.status || null)
          setDyNote(r.status ? '' : '宿主读到了请求，但没有 status 字段（这版的抖音桥还没接上）')
        } catch (e) {
          setDys(null)
          /* 404 = 宿主这一侧还没挂上这条路由（旧进程 / Lead 还没接）。
             这是「还差什么」，不是故障：不红字，也不每 5 秒重试。 */
          setDyNote(/404/.test(String(e.message))
            ? '宿主这一侧还没有 /api/world-eye/douyin —— 抖音的后台是这一版刚接进来的，重启一次 DSH（或者等 Host 半边接完）这里才有数；那一栏里的开关和输入照样能改，保存走的是同一个 config 通道'
            : `读不到抖音状态：${e.message}（不影响别的栏目；这一栏的开关还能改，保存走同一个通道）`)
        }
      }
      const dyAct = async (action, label) => {
        setDyBusy(action); setDyMsg('')
        try {
          const r = await jpost('/douyin', { action })
          if (r?.ok === false) setDyMsg(`${label}没成：${r.error || JSON.stringify(r)}${r.hint ? `（${r.hint}）` : ''}`)
          else setDyMsg(`${label}好了`)
          await loadDy()
          return r
        } catch (e) {
          setDyMsg(`${label}没成：${e.message}`)
          return null
        } finally { setDyBusy('') }
      }
      const dyPollStop = () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null } }
      /* 扫码：POST login 出图 → 页面显示 qr.png（带时间戳防缓存）→ 每 2 秒问一次 login_poll，最多 90 秒。
         90 秒这个数是二维码自己的寿命（契约 §3：约 180 秒有效，给一半余量就够扫了），
         不是我们等得烦 —— 超时要说「过期了，重点一次」，别让主人对着死图扫。 */
      const dyLoginStart = async () => {
        setDyBusy('login'); setDyMsg('正在起浏览器出二维码…（第一次要十几秒，别连点）')
        try {
          const r = await jpost('/douyin', { action: 'login' })
          if (r?.ok === false) {
            setDyMsg(`出不了二维码：${r.error || '未知原因'}${r.hint ? `（${r.hint}）` : ''} —— 依赖没装齐就先点「装依赖」`)
            return
          }
          setDyQr(String(Date.now()))
          setDyMsg(r.hint || '二维码出来了：手机抖音 → 我 → 右上角扫一扫；约 180 秒有效')
          dyPollStop()
          let tries = 0
          pollRef.current = setInterval(async () => {
            tries += 1
            if (tries > 45) { dyPollStop(); setDyQr(''); setDyMsg('二维码过期了（90 秒没扫上）。重新点「扫码登录」出一张新的。'); return }
            try {
              const p = await jpost('/douyin', { action: 'login_poll' })
              if (p && p.loggedIn === true) {
                dyPollStop(); setDyQr('')
                setDyMsg(`登录成功${p.nickname ? `：${p.nickname}` : ''}`)
                await loadDy()
              } else if (p && (p.status === 'expired' || p.expired === true)) {
                dyPollStop(); setDyQr('')
                setDyMsg('二维码过期了，重新点「扫码登录」。')
              }
            } catch { /* 单次问不到不算失败，下一轮再问 */ }
          }, 2000)
        } catch (e) {
          setDyMsg(`出不了二维码：${e.message}`)
        } finally { setDyBusy('') }
      }
      const dySelfcheck = async () => {
        const r = await dyAct('selfcheck', '自检')
        if (!r) return
        const lines = Array.isArray(r.checks)
          ? r.checks.map((c) => `${c.ok === false ? '✗' : '✓'} ${c.name || c.step || '—'}${c.ms ? ` ${c.ms}ms` : ''}${c.error ? ` —— ${c.error}` : c.detail ? ` —— ${c.detail}` : ''}`)
          : []
        if (lines.length) setDyMsg((r.ok === false ? '自检没全过：\n' : '自检过了：\n') + lines.join('\n'))
        if (r.needLogin) setDyMsg((m) => `${m}\n（浏览器能起来，但抖音还没登录：点「扫码登录」）`)
      }
      React.useEffect(() => () => dyPollStop(), [])
      /* 运行检测只在挂载时读一次（跟原来一样）：切到「检测」栏目不会再打 /diagnostics，
         要新数据点那一栏里的「重新检测」。别为了「进栏目才拉」把它改成按 tab 触发 ——
         那会让主人每次切过去都等一次请求。 */
      React.useEffect(() => { load(); loadDiag() }, [])
      /* 抖音那条状态单独一支 effect（2026-10-29）：**不动上面那一行**——主人的硬约束是
         「附加功能不许影响已有功能」，所以原来那两句一个字节都不改，抖音自己一条路；
         它失败只写 dyNote（灰字），throw 也在 loadDy 内部吃掉，绝不会冒到整页。 */
      React.useEffect(() => { loadDy() }, [])
      /* 模型那张清单（2026-10-30 主人：出海 / 在岸分别切换）：单独一支，同样不碰上面两行 ——
         它读的是 DSH 桌面 profile 的 cordis.patch.yml（设置页「模型」写的那个文件），
         读不到就只是这一栏灰一句，整页照旧。 */
      React.useEffect(() => { loadModels() }, [])
      React.useEffect(() => { loadFailover() }, [])
      React.useEffect(() => { jget('/persona').then(setPersonaInfo).catch(() => {}) }, [])
      /* 2026-10-26 20:22 主人：「如果延后了，延后到几点，实时更新」。
         只刷状态（不碰 config），页面开着时每 5 秒一次；切到后台就不刷。
         ⭐ 2026-10-29：加「上一次还没回来就不发下一次」。原因就是这次卡顿本身 ——
         /state 以前要 12 秒，5 秒的轮询会在浏览器里堆成一串排队请求，于是越等越久、
         窗口越等越卡（而且它同步堵住宿主的事件循环，连 Hindsight 设置页一起瘫）。
         现在 /state 只要几毫秒，这条保护基本不会触发，但留着：慢的时候宁可少刷几次，
         也绝不把请求堆成雪球。 */
      React.useEffect(() => {
        let inflight = false
        let stopped = false
        const t = setInterval(() => {
          if (stopped || inflight) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          inflight = true
          jget('/state')
            .then((r) => { if (!stopped) setSt(r.state) })
            .catch(() => {})
            .finally(() => { inflight = false })
        }, 5000)
        return () => { stopped = true; clearInterval(t) }
      }, [])

      const patch = (p) => setCfg((c) => ({ ...c, ...p }))
      /* ── 模型（2026-10-30）────────────────────────────────────────────────
         GET  /api/world-eye/models → { ok, options[], selection{wake,door}, text{…}, source }
         POST /api/world-eye/models → { kind:'wake'|'door', provider, model } 或 { kind, clear:true }
         保存即写 config + 立刻重写 overlay 文件 ⇒ 下一轮出海 / 下一班在岸就是新模型。
         select 的 value 用 `provider|model`（provider 里不会有竖线），空串 = 跟内核默认。 */
      const loadModels = async () => {
        try { setModels(await jget('/models')) }
        catch (e) { setModels({ ok: false, error: String(e.message || e) }) }
      }
      const loadFailover = async () => {
        try { setFo(await jget('/failover')) }
        catch (e) { setFo({ ok: false, error: String(e.message || e) }) }
      }
      const saveFailover = async () => {
        setFoBusy(true); setFoMsg('')
        try {
          await jpost('/failover', { chain: fo?.chain || [], cooldownSec: fo?.cooldownSec || 60 })
          setFoMsg('已保存 —— 中继每次请求都重读这份配置，下一句话就走新顺序（不用重启）')
          await loadFailover()
        } catch (e) { setFoMsg(`保存失败：${e.message}`) }
        finally { setFoBusy(false) }
      }
      const updFo = (i, k, v) => setFo((f) => {
        const chain = (Array.isArray(f?.chain) ? f.chain.slice() : [])
        while (chain.length < 3) chain.push({ name: '', baseURL: '', model: '', keyMask: '' })
        chain[i] = { ...(chain[i] || {}), [k]: v }
        return { ...f, chain }
      })
      const pickModel = async (kind, value, effort) => {
        setModelBusy(kind); setModelMsg('')
        try {
          const r = value === ''
            ? await jpost('/models', { kind, clear: true })
            : await jpost('/models', { kind, ...(() => { const [provider, ...rest] = String(value).split('|'); return { provider, model: rest.join('|'), ...(effort ? { reasoningEffort: effort } : {}) } })() })
          setModels(r)
          setModelMsg(`${kind === 'wake' ? '出海' : '在岸'}：${r.text?.[kind] || ''}　—— 下一${kind === 'wake' ? '轮出海' : '班在岸'}起就是它`)
        } catch (e) { setModelMsg(`切换失败：${e.message}`) }
        finally { setModelBusy('') }
      }
      /* 2026-10-30 晚 主人：「设置模型里面加一个设置，我可以删除或者添加模型候选，总共 1~3 个（降级调用）」。
         存的是整个候选表：[0] 主力，后面按顺序降级。删掉中间一个 = 后面的往前补。 */
      const pickCandidates = async (kind, list) => {
        setModelBusy(kind); setModelMsg('')
        try {
          const r = await jpost('/models', { kind, candidates: list })
          setModels(r)
          const names = (r.candidates?.[kind] || []).map((x) => `${x.provider} / ${x.model}`).join(' → ')
          setModelMsg(`${kind === 'wake' ? '出海' : '在岸'}候选：${names || '（清空了，用内核默认）'}　—— 下一${kind === 'wake' ? '轮出海' : '班在岸'}起按顺序降级`)
        } catch (e) { setModelMsg(`保存候选失败：${e.message}`) }
        finally { setModelBusy('') }
      }
      const save = async () => {
        setBusy('save'); setMsg('')
        try {
          const r = await jpost('/config', { config: cfg })
          setCfg(r.config); setMsg('已保存（下一次心跳就用新配置）')
          await load()
        } catch (e) { setMsg(`保存失败：${e.message}`) }
        finally { setBusy('') }
      }
      const act = async (name, fn) => {
        setBusy(name); setMsg('')
        try { const r = await fn(); setMsg(r?.ok === false ? `没成：${r.error || JSON.stringify(r)}` : '好了'); await load() }
        catch (e) { setMsg(`失败：${e.message}`) }
        finally { setBusy('') }
      }
      const showDoc = async (target, days = 1) => {
        setBusy(`doc:${target}`)
        try {
          const r = await jget(`/doc?target=${encodeURIComponent(target)}&days=${days}`)
          setDoc({ target, text: r.text || (Array.isArray(r.days) ? r.days.map((d) => `## ${d.day}\n${d.text}`).join('\n\n') : '（还没有）') })
        } catch (e) { setMsg(`读不到：${e.message}`) }
        finally { setBusy('') }
      }

      if (!st || !cfg) return h('div', { 'data-we-page': '' }, h('div', { 'data-we-msg': '' }, msg || '正在读世界之眼的状态…'))

      const b = st.budget
      const wake = cfg.wake || {}
      const wakeWindows = (wake.windows?.length ? wake.windows : (wake.windowsSaved || []))
      const winText = wakeWindows.map((w) => `${w.start}-${w.end}`).join(', ')
      // ⭐ 出海这件事的真实优先级（与 index.js 的 tick() 一一对应）：
      //   ① 我自己醒着时用 eye_plan_wake 定的时间（self/next-wake.json）—— 到点就醒，不看窗口、不占次数
      //   ② 没定 / 已醒过 / 过期超过 6 小时 → 才退回下面的兜底窗口
      //   ③ 「自动出海」是总闸：关掉之后 ①② 都不自己启动（手动照样能醒）
      const winEnabled = wake.windowEnabled === true
      const wp = st.wakePlan || null
      const wpAt = wp && wp.status === 'planned' && wp.at ? Date.parse(wp.at) : NaN
      const planLive = Number.isFinite(wpAt) && wpAt > Date.now() - 60_000
      const ageText = (sec) => (sec == null ? '—' : sec < 60 ? `${sec} 秒前` : sec < 3600 ? `${Math.round(sec / 60)} 分钟前` : sec < 86400 ? `${(sec / 3600).toFixed(1)} 小时前` : `${Math.round(sec / 86400)} 天前`)
      const drow = (label, tone, text) => h('div', { 'data-we-row': '' },
        h('span', { 'data-we-grow': '' }, h('b', {}, label + ' '), text),
        h('span', {
          'data-we-tag': '',
          style: tone === 'ok' ? { color: '#22c55e' } : tone === 'warn' ? { color: '#f59e0b' } : tone === 'bad' ? { color: '#ef4444' } : undefined,
        }, tone === 'ok' ? '正常' : tone === 'warn' ? '注意' : tone === 'bad' ? '异常' : '—'))
      const clock = (ms) => {
        const d = new Date(ms)
        const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
        return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
      }
      const minsTo = (ms) => Math.max(1, Math.round((ms - Date.now()) / 60000))
      /* 2026-10-24 19:1x 主人要：同步那行原来只有「上次 fetch」（git 检查时间），
       * 现在分开写：真上传/真下载才更新，只检查另起一行。数据来自 state/sync-times.json。 */
      const syncT = diag?.sync?.times || {}
      const whenAt = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? clock(t) : '—' }
      const cntCommits = (n) => (n == null ? '' : `（${n} 个提交）`)
      const syncNote = !diag
        ? ''
        : (syncT.pushAt || syncT.pullAt)
          ? `上次真同步：上传 ${syncT.pushAt ? whenAt(syncT.pushAt) + cntCommits(syncT.pushCount) : '—'} · 下载 ${syncT.pullAt ? whenAt(syncT.pullAt) + cntCommits(syncT.pullCount) : '—'} · 上次只检查 ${ageText(diag.sync?.lastAt)}`
          : `上次真同步：还没有记录（这版之后第一次真的 push/pull 才会写，只检查不动这一行）· 上次只检查 ${ageText(diag.sync?.lastAt)}`
      const fallbackText = st.nextWindow ? `${st.nextWindow.label}${st.nextWindow.tomorrow ? '（明天）' : ''} 兜底窗口` : '（没设兜底窗口）'
      const wakeLine = !wake.enabled
        ? '自动出海已关：除非手动点，我不会自己醒'
        : planLive
          ? `下一次出海 ${clock(wpAt)}（我给自己定的，${minsTo(wpAt)} 分钟后）`
          : winEnabled
            ? `我还没给自己定 → 到点按 ${fallbackText} 醒`
            : '我还没给自己定 → 兜底窗口关着，所以不会自己醒'
      /* 「闹钟这一条」：原来在「作息」块里（跟开关混在一起），现在搬到「状态」栏 ——
         它说的是「我下次什么时候醒、为什么」，是状态不是设置。文案分支一个字没改。 */
      const planText = !wake.enabled
        ? '自动出海关着：我就算定了时间，也不会自己启动 —— 要叫醒我得手动点「现在就醒一次」。'
        : planLive
          ? `我给自己定的下一次出海：${clock(wpAt)}（${minsTo(wpAt)} 分钟后）· 为什么：${wp.why || '（没写原因）'}`
          : winEnabled
            ? `我这一轮没给自己定闹钟${wp?.status === 'fired' ? '（上一次已经按计划醒过了）' : ''} —— 到点只会按下面的兜底窗口醒。`
            : `我这一轮没给自己定闹钟${wp?.status === 'fired' ? '（上一次已经按计划醒过了）' : ''} —— 兜底窗口关着，所以不会自己醒（要醒就得我自己定时间）。`

      /* 2026-10-26 20:22 主人：「写一个状态显示，是否现在正在跑出海会话；如果延后了，延后到几点，实时更新」。
         数据来自 /state 的 wakeRunning / doorGate / wakeDefer；页面每 5 秒自己刷一次。
         2026-10-29：这一段（liveRows）从「作息」搬到「状态」栏顶部的「此刻」卡，文案分支全部保留。 */
      const wr = st.wakeRunning || null
      const dg = st.doorGate || {}
      const df = st.wakeDefer && st.wakeDefer.status === 'deferred' ? st.wakeDefer : null
      const toMs = (v) => (typeof v === 'number' ? v : Date.parse(String(v || '')))
      const sinceSec = (v) => { const t = toMs(v); return Number.isFinite(t) ? Math.max(0, Math.round((Date.now() - t) / 1000)) : null }
      const durText = (sec) => (sec == null ? '—' : sec < 60 ? `${sec} 秒` : sec < 3600 ? `${Math.round(sec / 60)} 分钟` : `${(sec / 3600).toFixed(1)} 小时`)
      const liveRows = []
      if (wr && wr.active) {
        const started = wr.since ? clock(toMs(wr.since)) : ''
        liveRows.push(`此刻：出海会话正在跑${started ? `（${started} 起，已 ${durText(wr.seconds ?? sinceSec(wr.since))}）` : '（刚开始）'}${wr.reason ? ` · ${wr.reason}` : ''}`)
      } else {
        liveRows.push('此刻：没有在跑出海会话')
      }
      if (dg.enabled && dg.blocked) {
        liveRows.push(dg.reason === 'door-running'
          ? `在岸正在这一班里${dg.startedAt ? `（${clock(toMs(dg.startedAt))} 起，已 ${durText(sinceSec(dg.startedAt))}）` : ''} → 到点的出海先不启动`
          : `在岸 ${dg.minutesLeft || 1} 分钟后才放行（最早 ${Number.isFinite(toMs(dg.resumeAt)) ? clock(toMs(dg.resumeAt)) : '—'}）`)
      }
      if (df) {
        const planClock = df.planAt ? clock(toMs(df.planAt)) : '—'
        const moved = `已推 ${durText(sinceSec(df.firstDeferredAt || df.sinceAt))}`
        if (df.etaBasis === 'median-overdue') {
          liveRows.push(`⏳ 原定 ${planClock} 的出海正在延后（${moved}）—— 在岸已经跑得比平时久（中位 ${df.etaMedianMinutes} 分钟），收工后再等 ${df.delayMinutes ?? dg.delayMinutes ?? 5} 分钟；收工后这里会变成具体时刻`)
        } else if (df.etaAt) {
          liveRows.push(`⏳ 原定 ${planClock} 的出海，延后到 ${clock(toMs(df.etaAt))}（${moved}；${df.etaBasis === 'median' ? `按在岸最近几班中位 ${df.etaMedianMinutes} 分钟估的，早收工就早醒` : `在岸收工后再等 ${df.delayMinutes ?? dg.delayMinutes ?? 5} 分钟`}）`)
        } else {
          liveRows.push(`⏳ 原定 ${planClock} 的出海正在延后（${moved}）—— 在岸一收工就再等 ${df.delayMinutes ?? dg.delayMinutes ?? 5} 分钟，收工后这里会变成具体时刻`)
        }
      }
      /* 此刻卡的左边条颜色：正在跑=绿；被在岸推开=黄（跟原来作息里那块 data-we-plan 的取色一致） */
      const liveTone = df ? 'wait' : (wr && wr.active ? 'run' : '')

      /* 2026-10-29 Lead 往 /state 里加了 lastWakeError，形状是 { at, error, reason, wakeOf }：
         at = 那次没起来的时间；error = 原始错误（这次是 spawn EBADF）；reason = 哪条路要起（self / window / speak）；
         wakeOf = 那一班属于哪种出海（是时间就按 clock 显示，不是时间就原样印）。
         「上次想出海但没起来」是唯一一种静默故障 —— 心跳还在、额度没超、程序也没报错，就是不醒，
         以前只能去翻日志才会发现。所以只要它存在，就在状态栏最上面压一条红色警示，绝不折叠进 details。 */
      const lwe = st.lastWakeError || null
      const lweAtMs = lwe && lwe.at ? toMs(lwe.at) : NaN
      const lweAt = Number.isFinite(lweAtMs) ? clock(lweAtMs) : (lwe && lwe.at ? String(lwe.at) : '')
      const lweOfMs = lwe && lwe.wakeOf ? toMs(lwe.wakeOf) : NaN
      const lweOf = lwe && lwe.wakeOf ? (Number.isFinite(lweOfMs) ? clock(lweOfMs) : String(lwe.wakeOf)) : ''
      /* reason 是这一版的正名；tag 是上一版的旧名字，留着兜一下没重启的旧进程 */
      const lweWhy = lwe ? String(lwe.reason || lwe.tag || '') : ''
      /* reason 说的是「哪条路要起」（Lead 的口径：self / window / speak）—— 直接印英文有点糊，翻一下；
         没见过的值原样印，不猜（宁可露出生词，也不要编一句错的给它） */
      const LWE_WHY = { self: '我自己定的时间', plan: '我自己定的时间', window: '兜底窗口', speak: '开口说话那条', manual: '手动点的' }
      const lweWhyText = lweWhy ? (LWE_WHY[lweWhy] || lweWhy) : ''

      /* 2026-10-29 检测栏新增（Lead 补的 /diagnostics 字段）。
         fds：宿主文件描述符水位 —— 这次「出海起不来」就是它涨到上限（spawn EBADF）。
         budgetRead：读账耗时 —— 这次卡顿的主因，所以钉在页面上，方便随时复现。
         ⚠️ 旧进程的 /diagnostics 还没有这两个字段：下面全部做空值保护，缺了不崩、显式写一行「这版没给」，
            比静默少一行好 —— 让人一眼看出是数据缺口，而不是页面丢了东西。 */
      const fds = diag && diag.fds ? diag.fds : null
      const fdOpen = fds && Number.isFinite(Number(fds.open)) ? Number(fds.open) : null
      const fdSoft = fds && Number.isFinite(Number(fds.soft)) ? Number(fds.soft) : null
      /* 2026-10-29 15:0x：原来的「百分比」算法留在这儿不用了 —— soft 是 1048575，
         67/1048575 四舍五入就是 0%，既看不出变化也永远不报警。判危险改用绝对数
         （见下面 fdLevel），soft 只在字段缺失判断里当「有没有读到数」的凭据。 */
      /* 判定色：⭐ 2026-10-29 15:0x 重启后实测，这个进程的 ulimit 是 **1048575**，
         不是 256 —— 所以「软上限的 75%」永远不会触发（258 个只占万分之三），
         按百分比算出来永远是 0%，这行就成了摆设。改成按**绝对水位**判：
         那天出事的峰值是 405，正常是 65 上下。 */
      const fdLevel = fds && Number.isFinite(Number(fds.level)) ? Number(fds.level) : 400
      const fdTone = !fds ? undefined
        : fdOpen == null && fdSoft == null ? 'warn'   /* 字段在但读不到数：别显示成「正常」 */
          : ((fdOpen != null && fdOpen >= fdLevel) || fds.warn === true ? 'warn' : 'ok')
      const fdText = !fds
        ? '这版 /diagnostics 没给 fds 字段（旧进程：重启一次 DSH 就有）'
        : fdOpen == null && fdSoft == null
          ? '读不到 /dev/fd 的数量'
          : `宿主开着 ${fdOpen ?? '?'} 个文件描述符（超过 ${fdLevel} 就要当心；那天出事时是 405）${fdOpen != null && fdOpen >= fdLevel ? ' —— 已经在高位，先看是谁在漏' : ''}`
      const read = diag && diag.budgetRead ? diag.budgetRead : null
      const readMs = read && Number.isFinite(Number(read.lastMs)) ? Number(read.lastMs) : null
      /* 读账慢到半秒以上就是这次卡顿那一类（正常是几十毫秒）—— 阈值是我定的，改这一个数就行 */
      const readTone = !read ? undefined : (readMs != null && readMs >= 500 ? 'warn' : 'ok')
      const readText = !read
        ? '这版 /diagnostics 没给 budgetRead 字段（旧进程：重启一次 DSH 就有）'
        : `读账耗时 ${readMs != null ? `${readMs} 毫秒` : '—'}${read.lastAt && Number.isFinite(toMs(read.lastAt)) ? ` · 上次 ${clock(toMs(read.lastAt))}` : ''}`

      /* ── 抖音（2026-10-29 接入）：把 config 和 status 摆成页面要的样子 ──────────
         dyCfg = config.json 里真实的那一块；dy = 叠了默认值之后的视图（缺字段不崩）。
         保存时写回完整一块 —— 契约 §4 要求 core.mjs / douyin.mjs / 这一页三处同名字，
         所以页面上看得见的每个字段都必须真的落进 config，不允许「看着改了其实没存」。 */
      const dyCfg = cfg.douyin || {}
      const dy = {
        ...DY_DEFAULTS,
        ...dyCfg,
        daily: { ...DY_DEFAULTS.daily, ...(dyCfg.daily || {}) },
      }
      const dyPatch = (p) => patch({ douyin: { ...dy, ...p } })
      /* 开关/输入的行写起来太啰嗦，抽三个小函数 —— 只影响这一栏，不动别人的栏目 */
      const sw = (on, onClick, disabled) => h('button', {
        'data-we-sw': '', 'data-on': on ? '' : undefined, disabled: disabled || undefined, onClick,
      }, h('i', {}))
      const listText = (a) => (Array.isArray(a) ? a : String(a ?? '').split(/[,，\n]/))
        .map((x) => String(x).trim()).filter(Boolean).join(', ')
      /* 名单类输入框：草稿在本地，失焦/回车才写回配置（见上面 dyDrafts 的注释）。
         留空 = 合法（主人 2026-10-29：「可以把关键词的那个设置变成空」）。 */
      const listInput = (key, list, placeholder) => h('input', {
        'data-we-input': '',
        value: dyDrafts[key] !== undefined ? dyDrafts[key] : listText(list),
        placeholder,
        onChange: (e) => setDyDrafts((d) => ({ ...d, [key]: e.target.value })),
        /* ⚠️ 落配置这件事放在 updater **外面**：React 的 setState 回调可能被调用两次
           （StrictMode / 并发），谁也不想因为一次失焦把配置写两遍。 */
        onBlur: () => {
          if (dyDrafts[key] === undefined) return
          dyPatch({ [key]: String(dyDrafts[key]).split(/[,，\n]/).map((x) => x.trim()).filter(Boolean) })
          setDyDrafts((d) => { const n = { ...d }; delete n[key]; return n })
        },
        onKeyDown: (e) => { if (e.key === 'Enter') e.currentTarget.blur() },
      })
      const numInput = (v, min, onChange, step) => h('input', {
        'data-we-input': '', 'data-we-num': '', type: 'number', min, step: step || 1, value: v ?? 0,
        onChange: (e) => onChange(Math.max(min, Number(e.target.value) || 0)),
      })
      const okv = (v) => v === true || (v && v.ok === true)
      /* 「还差什么」：把缺的那几样写成一条清单，而不是一句报错。
         缺东西 ≠ 坏了 —— 装上去一样就能用，所以这里用普通说明色，不用红。 */
      const dyMissing = dys && dys.installed ? DY_NEED.filter(([k]) => !okv(dys.installed[k])) : null
      const dyT = (dys && dys.today) || {}
      const dyC = (dys && dys.caps) || dy.daily
      const dyBrowser = !dys ? '—'
        : dys.cdp && dys.cdp.mode === 'cdp'
          ? `复用本机 Chrome（CDP ${dys.cdp.url || '—'}）${dys.cdp.ok === false ? ' · 现在连不上' : ''}`
          : `自己的 Playwright 持久 profile（登录态在它自己家里，不碰你的 Chrome）· ${dy.headless ? '无界面' : '带界面'}`
      /* 额度六项（2026-10-29 17:5x 主人删掉 publish：投稿不按天限额，走 B站 那套两步确认） */
      const dyDaily = [['watch', '看片'], ['like', '点赞'], ['comment', '一级评论'], ['reply', '回评论'], ['share', '转发'], ['dm', '私信']]
      const dyTodayText = dyDaily.map(([k, label]) => `${label} ${Number(dyT[k] ?? 0)}/${Number(dyC[k] ?? 0)}`).join(' · ')

      return h('div', { 'data-we-page': '' },
        /* ── 栏目切换：两个栏目（状态 / 检测）；其余全在本地控制台。── */
        h('div', { 'data-we-tabs': '' },
          [['status', '状态'], ['diag', '检测']].map(([v, label]) =>
            h('button', {
              key: v, 'data-we-tab': '', 'aria-selected': tab === v ? 'true' : 'false',
              onClick: () => setTab(v),
            }, label))),

        /* ── 控制台入口（2026-11-01 18:3x 主人：原设置页留一个按钮打开控制台，
              下面能改端口，免得端口冲突打不开）。端口存在 config.console.port，
              控制台每 5 秒看一次配置，改了会自己搬过去；这里保存仍走「保存设置」。 */
        (() => {
          const port = Number(cfg.console?.port) || 8791
          const url = `http://127.0.0.1:${port}`
          const setPort = (n) => {
            if (!Number.isInteger(n) || n < 1024 || n > 65535) return
            setCfg({ ...cfg, console: { ...(cfg.console || {}), port: n } })
          }
          return h('div', { 'data-we-console': '' },
            h('div', { 'data-we-row': '', 'data-we-wrap': '' },
              h('button', { 'data-we-btn': '', 'data-primary': '', onClick: () => window.open(url, '_blank', 'noopener') }, '打开控制台'),
              h('span', { 'data-we-grow': '' }, '记忆大脑 · 每日简报 · 人格 · 日记 · 文件 · 检索 · 设置，都在那个页面里。'),
            ),
            h('div', { 'data-we-row': '', 'data-we-wrap': '' },
              h('span', { 'data-we-grow': '' }, '控制台端口'),
              h('input', {
                'data-we-input': '', type: 'number', min: 1024, max: 65535, value: port,
                style: { maxWidth: '110px' },
                onChange: (e) => setPort(Number(e.target.value)),
              }),
              h('span', { 'data-we-note': '' }, '改完点下面「保存设置」；控制台 5 秒内搬过去，再点按钮。'),
            ))
        })(),

        /* 保存/刷新常驻在 tabs 下面、不塞进任何栏目：不管主人正在哪个栏目改，
           改完抬头就能看见「保存设置」（原来它在整页最底部，得像拉抽屉一样翻到底）。 */
        h('div', { 'data-we-row': '', 'data-we-wrap': '' },
          h('button', { 'data-we-btn': '', 'data-primary': '', disabled: busy === 'save', onClick: save }, busy === 'save' ? '保存中…' : '保存设置'),
          h('button', { 'data-we-btn': '', onClick: load }, '刷新状态')),
        msg ? h('div', { 'data-we-msg': '', 'data-warn': /失败|没成|见底|读不到/.test(msg) ? '' : undefined }, msg) : null,

        /* ══════════════════ 栏 1：状态（默认选中，主人：「第一个肯定是显示会话状态」） ══════════════════ */

        /* 它现在（原「它现在」整块拆到状态栏，次序：警示 → 此刻 → 下一次出海 → 心情 → 额度 → 记忆） */
        h('div', { 'data-we-sec': '', 'data-we-group': 'status', 'data-we-away': tab === 'status' ? undefined : '' },
          lwe ? h('div', { 'data-we-alarm': '' },
            h('b', {}, '上次想出海但没起来：'),
            String(lwe.error || '（没写原因）'),
            lweAt ? `（${lweAt}）` : '',
            /* reason 翻成中文（见上面 LWE_WHY）；wakeOf 是那一班的类别或时间 */
            lweWhyText ? ` · ${lweWhyText}` : '',
            lweOf ? ` · 那次出海：${lweOf}` : '') : null,
          /* 此刻卡：第一行就是「出海会话在不在跑」，被在岸推开时整条变黄 */
          h('div', { 'data-we-live': '', 'data-tone': liveTone || undefined },
            ...liveRows.map((t, i) => h('div', { key: i }, t))),
          h('div', { 'data-we-h': '', style: { 'margin-top': '2px' } }, '下一次出海'),
          h('div', { 'data-we-kv': '' }, wakeLine),
          h('div', { 'data-we-plan': '' }, planText)),

        /* 会话人格按钮（2026-12-19 04:3x 主人：「插件设置页面里面加一个按钮，如果开启就默认一直开启
           人格按钮对于任何会话，就是那个汐的按钮，当然这个可以重命名，根据人格的名字」） */
        (() => {
          const app = cfg.app || {}
          const on = app.personaDefault === true
          const labelVal = String(app.personaLabel || '')
          const resolved = personaInfo?.label || '汐'
          const setApp = (p) => setCfg((c) => ({ ...c, app: { ...(c.app || {}), ...p } }))
          return h('div', { 'data-we-sec': '', 'data-we-group': 'status', 'data-we-away': tab === 'status' ? undefined : '' },
            h('div', { 'data-we-h': '' }, '会话人格按钮（输入框右边那颗）'),
            h('div', { 'data-we-row': '', 'data-we-wrap': '' },
              sw(on, () => setApp({ personaDefault: !on })),
              h('span', { 'data-we-grow': '' }, on
                ? `已开：任何会话一开就默认挂着「${resolved}」；在某个会话里点一下只关那一个`
                : `关着：只有手动点过那颗按钮的会话才挂「${resolved}」`),
              h('span', { 'data-we-note': '' }, '改完点上面「保存设置」')),
            h('div', { 'data-we-row': '', 'data-we-wrap': '' },
              h('span', {}, '按钮名字'),
              h('input', {
                'data-we-input': '', value: labelVal, placeholder: `留空 = 用人格名（${resolved}）`,
                onChange: (e) => setApp({ personaLabel: e.target.value }),
              }),
              h('span', { 'data-we-note': '' }, `现在叫「${resolved}」——留空就从人格卡里取名字（「我叫**汐**」），填了就按你写的显示。`)))
        })(),

        /* 在岸状态（2026-10-30 19:0x 主人：「设置里面要能看到在岸状态」）。
           /state 带 door 时用详细版（pid / 这一班在干嘛 / 最后接话）；宿主还没重启拿到新接口时，
           退回 doorGate + 今日在岸花费，至少知道在不在跑、跑到哪一步。 */
        (() => {
          /* 三条来源，越靠前越新：① 新 /state 的 door；② 打开设置页时那次 /diagnostics
             的 channels.door（老宿主也有这个字段）；③ 只有 doorGate 时的退路。 */
          const sd = diag && diag.channels && diag.channels.door ? diag.channels.door : null
          const dr = st.door || (sd ? {
            locking: sd.locking, pid: sd.pid, alive: sd.alive, logAge: sd.logAge,
            active: sd.active, startedAt: sd.startedAt, task: sd.task,
            lastTs: sd.lastTs, resumes30m: sd.resumes30m, lastAbnormal: sd.lastAbnormal,
          } : null)
          const running = dr ? Boolean(dr.alive && dr.active) : dg.reason === 'door-running'
          const startedAt = dr ? dr.startedAt : dg.startedAt
          const cost = Number(b.today?.door?.cost || 0)
          const sessions = Number(b.today?.sessions || 0)
          const rows = []
          if (dr) {
            rows.push(`值守：${dr.alive ? `在跑 · pid ${dr.pid}` : dr.locking ? '有锁但进程不在了（可能刚收工）' : '现在没在跑'}`)
            if (dr.active) rows.push(`这一班：${dr.task ? `「${dr.task}」` : '刚接住'}${startedAt ? ` · 已 ${durText(sinceSec(startedAt))}` : ''}`)
            else if (startedAt) rows.push(`这一班：${clock(toMs(startedAt))} 起 · 已收工`)
            else rows.push('这一班：已收工')
            rows.push(`最后接话 ${dr.lastTs ? `${clock(toMs(dr.lastTs))}（${durText(sinceSec(dr.lastTs))}前）` : '—'}${dr.logAge != null ? ` · 值守日志 ${durText(dr.logAge)}前` : ''}`)
            rows.push(`今天 ${sessions} 班 · ¥${cost.toFixed(2)}${dr.resumes30m ? ` · 半小时内自动续班 ${dr.resumes30m} 次` : ''}`)
            if (dr.lastAbnormal) rows.push(`⚠️ 上一班被 ${dr.lastAbnormal.signal || '信号'} 掐了（${durText(sinceSec(dr.lastAbnormal.at))}前，正在自动续）`)
          } else {
            rows.push(running ? `在岸正在这一班里（${startedAt ? `${clock(toMs(startedAt))} 起，已 ${durText(sinceSec(startedAt))}` : '刚开始'}）` : '在岸现在没在跑')
            rows.push(`今天 ${sessions} 班 · ¥${cost.toFixed(2)}`)
          }
          return h('div', { 'data-we-sec': '', 'data-we-group': 'status', 'data-we-away': tab === 'status' ? undefined : '' },
            h('div', { 'data-we-h': '' }, '在岸（专用飞书窗口）'),
            h('div', { 'data-we-live': '', 'data-tone': running ? 'run' : (dr && dr.lastAbnormal ? 'wait' : undefined) },
              ...rows.map((t, i) => h('div', { key: i }, t))),
            h('div', { 'data-we-note': '' }, '在岸是专用飞书窗口里接话的短会话；它跑着的时候，到点的出海会顺延。每一班接了什么、花了多少，都记在在岸那本账上。'))
        })(),

        /* 心情（2026-10-26 主人：精力换成心情值；2026-10-27：由我说的话定，不由死代码拨） */
        h('div', { 'data-we-sec': '', 'data-we-group': 'status', 'data-we-away': tab === 'status' ? undefined : '', style: { gap: '5px' } },
          h('div', { 'data-we-h': '' }, '心情'),
          h('div', { 'data-we-kv': '' },
            `「${st.moodWord || st.mood || '—'}」 ${Number(st.moodValue ?? 55).toFixed(1)}/100 · ${st.moodBand || '—'}${st.moodStrength ? ` · 劲头 ${st.moodStrength}/3` : ''}${st.moodBaseline != null ? ` · 基线 ${Math.round(Number(st.moodBaseline))}` : ''}${Number(st.moodFloor) > 0 ? ` · 下限 ${st.moodFloor}` : ''}${st.moodAt ? ` · ${st.moodStale ? '⚠️ ' : ''}${Math.round(Number(st.moodAgeHours) || 0)} 小时前写的` : ''}`),
          h('div', { 'data-we-bar': '' }, h('i', { style: { width: `${Math.max(0, Math.min(100, Math.round(st.moodValue ?? 55)))}%` } })),
          st.lastFeeling
            ? h('div', { 'data-we-note': '' }, `上一次：${st.lastFeeling.note || '（没写原因）'}${st.lastFeeling.at ? `（${clock(Date.parse(st.lastFeeling.at))}）` : ''}`)
            : h('div', { 'data-we-note': '' }, '还没记过心情。'),
          h('div', { 'data-we-note': '' }, '这个数是连续量：我只说一个词、一句为什么、这股劲多大（1–3），词给方向，劲头给一次能走多远；没人碰的时候会慢慢往基线回落，日子里的动静（充电/评论/说话）也轻轻推一点，最多 ±6。超过 18 小时会标「该重新感受」。'),
          ...(Array.isArray(st.moodLife) && st.moodLife.length ? [
            h('div', { key: 'life-h', 'data-we-h': '', style: { 'margin-top': '6px' } }, '今天发生了什么（只是素材，不自动改心情）'),
            ...st.moodLife.slice(0, 6).map((x, i) => h('div', { key: `life-${i}`, 'data-we-note': '' }, `${clock(Date.parse(x.at))} ${x.note}`)),
          ] : []),
          h('div', { 'data-we-h': '', style: { 'margin-top': '6px' } }, '我写下的心情（新的在前）'),
          ...(Array.isArray(st.moodHistory) ? st.moodHistory.slice(-6).reverse().map((x, i) => h('div', { key: `mh-${i}`, 'data-we-note': '' },
            `${clock(Date.parse(x.at))} 「${x.mood || '—'}」${Number(x.value).toFixed(1)}（${Number(x.delta) >= 0 ? '+' : ''}${x.delta ?? 0}）${x.note ? ` ${x.note}` : ''}`)) : []),
          ...(st.lastFeeling ? [] : [h('div', { key: 'mh-none', 'data-we-note': '' }, '（还没有一条是我自己说的。）')]),
          h('div', { 'data-we-note': '' }, '心情只决定回话时自动配哪一桶表情包（正文里没写 [sticker:…] 时）。')),

        /* 额度：今天用了多少（设置那两项搬到「出海」栏，这里只报账） */
        h('div', { 'data-we-sec': '', 'data-we-group': 'status', 'data-we-away': tab === 'status' ? undefined : '' },
          h('div', { 'data-we-h': '' }, '额度（今天用了多少）'),
          h('div', { 'data-we-row': '' },
            h('div', { 'data-we-grow': '' },
              /* ⭐ 2026-10-29 23:33 主人：「出海的设置页面的账本显示0到底是不是对的啊」——
                 0 是对的（今天 0 次真醒、13 次到点没起得来一分没花，钱全在在岸），
                 但原来把「出海 ¥0.00」顶在最前面、合计丢在末尾，看着像账丢了。
                 现在改成合计在前、两项拆开，并在「出海是 0 但在岸花了钱」时直接说明原因。 */
              h('div', { 'data-we-note': '' }, [
                `我自己今天 ¥${Number(b.today.cost || 0).toFixed(2)}（${b.today.calls || 0} 次调用）＝ 出海 ¥${Number(b.today.wake?.cost || 0).toFixed(2)} / ¥${b.caps.dailyCny ?? b.caps.dailyUsd} 额度（${b.today.wakes || 0} 轮${Number(b.today.wake?.failed) > 0 ? `，另 ${Number(b.today.wake.failed)} 轮到点没起得来、一分没花（见上面红字）` : ''}）＋ 在岸 ¥${Number(b.today.door?.cost || 0).toFixed(2)}（${b.today.sessions || 0} 班）· ${b.level === 'ok' ? '还够' : b.level === 'warn' ? '要省着点' : '见底了'}`,
                Number(b.today.wake?.cost || 0) === 0 && Number(b.today.door?.cost || 0) > 0
                  ? '　进度条只看「出海」那口；今天它还是 0，不是账丢了 —— 今天一次都没真醒，花出去的钱都在在岸那栏。'
                  : '',
              ].join('')),
              h('div', { 'data-we-bar': '' }, h('i', { style: { width: `${Math.min(100, Math.round(b.ratio * 100))}%` } }))),
            h('span', { 'data-we-tag': '' }, b.level)),
          h('div', { 'data-we-note': '' }, b.tip),
          h('div', { 'data-we-note': '' }, `另外：主人那本 ¥${Number(b.chat?.cost || 0).toFixed(2)}（${b.chat?.calls || 0} 次调用）—— 宿主账本只记宿主进程自己的会话，我无头出海那几轮不在里面，所以这个数**不用再减我**（以前减了，才出现「我越醒、主人越省」的怪数）；它不计入我的额度。`)),

        /* 记忆 / 收件箱 / 家目录（原「它现在」那几行 kv 的后半段） */
        h('div', { 'data-we-sec': '', 'data-we-group': 'status', 'data-we-away': tab === 'status' ? undefined : '' },
          h('div', { 'data-we-h': '' }, '记忆 / 收件箱 / 家目录'),
          h('div', { 'data-we-kv': '' },
            `记忆 热 ${st.memory.hot ?? st.memory.total} 条 / 归档 ${st.memory.archived ?? 0} 条 / 已被取代 ${st.memory.superseded ?? 0} 条 · 今天收件箱 ${st.inbox.today} 条`,
            h('br'),
            /* ⭐ 2026-10-29 18:1x：「醒了 N 次」只数真起过的；想醒没起来的那批单独写一句，
               不合并进 N 里 —— 原来 13 次全是 spawn EBADF 没起来，页面却印「今天醒了 13 次」。 */
            `今天醒了 ${st.wakesToday} 次${Number(b.today.wake?.failed) > 0 ? `（另有 ${Number(b.today.wake.failed)} 次到点没起得来，没花钱）` : ''}`,
            h('br'),
            `家目录 ${st.home}`)),

        /* ══════════════════ 栏 2：检测（同步 / 通道 / 心跳 / 日志） ══════════════════ */

        /* 运行检测（2026-10-24 主人要：同步 / 通道 / 日志，参照 Hindsight） */
        h('div', { 'data-we-sec': '', 'data-we-group': 'diag', 'data-we-away': tab === 'diag' ? undefined : '' },
          h('div', { 'data-we-h': '' }, '运行检测（同步 / 通道 / 心跳 / 日志）'),
          !diag
            ? h('div', { 'data-we-note': '' }, diagBusy ? '正在检测…' : '还没检测')
            : h('div', { 'data-we-sec': '', style: { gap: '6px' } },
              drow('同步', diag.sync?.git?.error || (diag.sync?.git?.behind > 0) ? 'warn' : 'ok',
                `本机 ${diag.device} · 设备 ${diag.sync?.devices?.length || 0} 台 · 落后 ${diag.sync?.git?.behind ?? '?'} / 领先 ${diag.sync?.git?.ahead ?? '?'} · 未提交 ${diag.sync?.git?.dirty ?? '?'}${diag.sync?.git?.runtimeDirty ? '（另有 ' + diag.sync.git.runtimeDirty + ' 项运行文件）' : ''} · 上次检查（fetch）${ageText(diag.sync?.lastAt)}`),
              h('div', { 'data-we-note': '' }, syncNote),
              drow('飞书', diag.channels?.feishu?.configured ? 'ok' : 'bad',
                diag.channels?.feishu?.configured
                  ? `已配置${diag.channels.feishu.app ? ' · app ' + String(diag.channels.feishu.app).slice(0, 9) + '…' : ''}${diag.channels.feishu.botOn ? ' · 在岸窗口在收' : ''} · 页面 ${diag.channels.feishu.pages} 本 · 同步目标 ${diag.channels.feishu.sync} 个 · 上次写 ${ageText(diag.channels.feishu.lastSendAge)}`
                  : '飞书凭据或窗口 chat 缺（~/.config/feishu-docx/.env / config.feishu.bot）'),
              drow('在岸', diag.channels?.door?.lastAbnormal ? 'bad' : (diag.channels?.door?.alive ? 'ok' : 'warn'),
                `${diag.channels?.door?.alive ? '值守在跑 pid ' + diag.channels.door.pid : '现在没有值守进程'}`
                + `${diag.channels?.door?.active ? ` · 这一班 ${ageText((Date.now() - Number(diag.channels.door.startedAt || 0)) / 1000)}前起在干「${diag.channels.door.task || '…'}」` : ' · 这一班已收工'}`
                + `${Number(diag.channels?.door?.resumes30m) > 0 ? ` · 半小时内自动续班 ${diag.channels.door.resumes30m} 次` : ''}`
                + `${diag.channels?.door?.lastAbnormal ? ` · ⚠️ 上一班被 ${diag.channels.door.lastAbnormal.signal || '信号'} 掐了（${ageText((Date.now() - Number(diag.channels.door.lastAbnormal.at || 0)) / 1000)}前，正在自动续）` : ''}`
                + ` · 上次接话 ${diag.channels?.door?.lastTs ? new Date(diag.channels.door.lastTs).toLocaleString() : '—'} · 日志 ${ageText(diag.channels?.door?.logAge)}`),
              drow('在岸闸', !st.doorGate?.enabled ? 'warn' : (st.doorGate?.blocked ? 'warn' : 'ok'),
                !st.doorGate?.enabled
                  ? '已关（wake.doorGate=false：到点会和在岸撞车）'
                  : st.doorGate?.blocked
                    ? (st.doorGate.reason === 'door-running'
                      ? `在岸正在这一班里 → 到点的出海推迟；收工后再等 ${st.doorGate.delayMinutes} 分钟`
                      : `在岸刚收工 ${st.doorGate.minutesLeft} 分钟后才出海（${st.doorGate.delayMinutes} 分钟窗口）`)
                    : `在岸没在跑；在岸收工后 ${st.doorGate.delayMinutes} 分钟内不醒（中间又起一班就重新数）`),
              drow('B站', diag.channels?.bili?.loggedIn ? 'ok' : 'warn',
                diag.channels?.bili?.loggedIn ? `凭证在（uid ${diag.channels.bili.uid}）` : '没有凭证文件'),
              drow('心跳', diag.heartbeat?.age != null && diag.heartbeat.age < 180 ? 'ok' : 'warn',
                diag.heartbeat?.age == null ? '没有 heartbeat.json' : `${ageText(diag.heartbeat.age)}${diag.heartbeat.note ? ' · ' + diag.heartbeat.note : ''}`),
              /* 2026-10-29 主人：「DSH 为什么这么卡」—— 答案曾经是两件事，这两行把它们都摆出来：
               *   ① 宿主 fd 见底（macOS maxfiles soft 只有 256）：一撞线所有 spawn 都报 EBADF，
               *      出海会话起不来、飞书同步失败；② 读一次自己那本账要几秒（每 5 秒轮询一次 → 页面转圈，
               *      而且它是**同步**的，会把整个宿主的事件循环堵住，所以连 Hindsight 设置页也一起卡）。
               * 现在两个都修了，但**修没修好要看数**，所以留在页面上，不要再藏进日志。 */
              drow('文件描述符', fdTone, fdText),
              fdTone === 'warn'
                ? h('div', { 'data-we-note': '', style: { color: '#f59e0b' } },
                  '快到上限了 —— 再涨就会 spawn EBADF，出海会话会起不来')
                : null,
              drow('读账', readTone, readText),
              read
                ? h('div', { 'data-we-note': '' },
                  `命中缓存 ${read.cached ?? 0} 次 / 实算 ${read.computed ?? 0} 次 —— 这是「DSH 为什么这么卡」的主因（同步读账会堵住宿主事件循环），留在这里方便复现`)
                : null),
          h('div', { 'data-we-row': '' },
            h('button', { 'data-we-btn': '', disabled: diagBusy, onClick: loadDiag }, diagBusy ? '检测中…' : '重新检测'),
            h('span', { 'data-we-note': '' }, diag ? `检测于 ${new Date(diag.at).toLocaleTimeString()}` : '')),
          diag && Array.isArray(diag.logs) && diag.logs.some((x) => x.text)
            ? h('details', {},
              h('summary', { 'data-we-note': '' }, `最近日志（${diag.logs.filter((x) => x.text).length} 份，点开看尾部）`),
              ...diag.logs.filter((x) => x.text).map((x) => h('div', { key: x.name, style: { marginTop: '8px' } },
                h('div', { 'data-we-note': '' }, x.name),
                h('pre', { 'data-we-pre': '' }, x.text))))
            : null),

      )
    }

    /* 🎛 会话级「汐」开关（2026-11-26 主人第三次提的那颗按钮）：
       「加一个按钮在 Mac 的调整会话模型旁边。一按就切换到类似在岸的提示词了」
       挂在输入框右侧、模型选择旁边（conversation.input.right 是 list 槽，多一颗不影响原来的）。
       点了打 /api/world-eye/persona：宿主把 world-eye:app 那段提示词挂上/摘掉，本会话下一轮生效。 */
    function PersonaChip({ sessionId }) {
      /* 按钮文字跟着人格名走（服务端从人格卡取 / config app.personaLabel 改名），拿不到再用「汐」兜底 */
      const [state, setState] = React.useState({ on: false, ready: false, busy: false, label: '汐', defaultOn: false })
      const request = React.useRef()
      const latest = React.useRef({ sessionId, version: 0, busy: false })
      latest.current.sessionId = sessionId
      React.useEffect(() => {
        latest.current.busy = false
        if (!sessionId) return
        const abort = new AbortController()
        request.current = abort
        setState({ on: false, ready: false, busy: false })
        const refresh = async () => {
          if (latest.current.busy || document.hidden) return
          const version = ++latest.current.version
          try {
            const query = new URLSearchParams({ sessionId })
            const r = await fetch(`${API}/persona?${query}`, { signal: abort.signal, cache: 'no-store' })
            const j = await r.json()
            if (!abort.signal.aborted && latest.current.version === version) {
              setState({
                on: j.on === true, ready: r.ok && j.ok === true, busy: false,
                label: String(j.label || '汐'), defaultOn: j.defaultOn === true,
              })
            }
          } catch { /* retry on next poll */ }
        }
        refresh()
        const timer = setInterval(refresh, 2000)
        return () => { abort.abort(); clearInterval(timer) }
      }, [sessionId])
      const toggle = async () => {
        if (!sessionId || latest.current.busy || !state.ready) return
        const abort = request.current
        latest.current.version++
        latest.current.busy = true
        setState((s) => ({ ...s, busy: true }))
        try {
          const r = await fetch(`${API}/persona`, {
            method: 'POST', signal: abort.signal,
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ sessionId, on: !state.on }),
          })
          const j = await r.json()
          if (!abort.signal.aborted && r.ok && j.ok === true) {
            setState({
              on: j.on === true, ready: true, busy: false,
              label: String(j.label || state.label), defaultOn: j.defaultOn === true,
            })
          }
        } catch { /* show last confirmed state */ }
        finally {
          if (!abort.signal.aborted) {
            latest.current.busy = false
            setState((s) => ({ ...s, busy: false }))
          }
        }
      }
      const on = state.on
      const label = state.label || '汐'
      return h('button', {
        type: 'button',
        onClick: toggle,
        disabled: !state.ready || state.busy,
        title: on
          ? `${label}（在岸那套提示词）已挂在这个会话上${state.defaultOn ? '（设置里开了「默认所有会话都开」，点一下只关这个会话）' : ''} —— 点一下摘掉，回到普通 DSH`
          : `点一下把「${label}」挂到这个会话：共享硬规矩 + 人格卡 + 文风 + 小屋手册 + 记忆投影 + 工具表`,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: '5px',
          height: '26px', padding: '0 10px', marginRight: '6px',
          borderRadius: '13px', cursor: state.ready && !state.busy ? 'pointer' : 'default',
          border: `1px solid ${on ? 'rgba(76,154,255,.7)' : 'rgba(140,140,140,.35)'}`,
          background: on ? 'rgba(76,154,255,.16)' : 'transparent',
          color: on ? '#4c9aff' : 'inherit',
          fontSize: '12px', lineHeight: 1, whiteSpace: 'nowrap',
          opacity: state.ready ? (on ? 1 : 0.72) : 0.4,
          transition: 'all .15s ease',
        },
      }, h('span', { style: { fontSize: '9px' } }, '●'), label)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-world-eye')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'dsh-world-eye: 设置页样式')
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () => slots.register(
          { name: 'settings.section', id: 'world-eye', order: 31, label: '世界之眼' },
          () => h(Panel),
        ))
        /* 侧栏入口 + 整页控制台（DSH Web 左边点「世界之眼」、DSH GO 网页岛都走这儿） */
        slots.inject('main', () => slots.register(
          { name: 'main', key: 'world-eye' },
          () => h(ConsoleFrame),
        ))
        slots.inject('sidebar.panellist', () => slots.register(
          { name: 'sidebar.panellist', id: 'world-eye', order: 20, label: '世界之眼' },
          (props) => h(ConsoleIcon, props),
        ))
        // 输入框右边、模型选择旁边那颗「汐」开关；老宿主没有这个槽就安静跳过
        try {
          if (typeof React.useState === 'function' && typeof React.useEffect === 'function') {
            slots.inject('conversation.input.right', () => slots.register(
              { name: 'conversation.input.right', id: 'world-eye-persona', order: 120, label: '汐',
                inject: (sessionId) => ({ sessionId }) },
              (props) => h(PersonaChip, { ...props, key: props.sessionId }),
            ))
          }
        } catch (e) { /* 没有这个槽的宿主只少一颗按钮 */ }
      },
    }
  },
})
