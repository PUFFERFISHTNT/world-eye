/**
 * dsh-world-eye-persona-memory —— 浏览器半端：设置 → 「人格记忆」一页
 * ============================================================================
 * 自注册脚本（不是 ESM）：window.__ModuleLoader__.load({ id, factory })
 * 进「设置」的方式跟 dsh-world-eye 一样：slots.inject('settings.section', …)
 *
 * 这一页做五件事：看人格/记忆现在什么状态 / 启动或停用人格系统 /
 * 改默认配置（名字、账号、生日）/ 开关「默认所有会话都开人格」/ 打开本地控制台。
 * 另外在会话输入框旁边（模型选择旁边）挂一颗会话人格按钮（名字跟人格设置里的命名走）。
 * 所有读写都走宿主 /api/persona-memory/*（lib/settings-api.mjs）；配置的唯一真相是
 * $HOME/config.json（$HOME 默认 ~/.dsh/persona-memory）。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-world-eye-persona-memory',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const API = '/api/persona-memory'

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
[data-pm-page]{display:flex;flex-direction:column;gap:16px;padding:2px 2px 10px;max-width:680px;}
[data-pm-sec]{display:flex;flex-direction:column;gap:8px;min-width:0;}
[data-pm-h]{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-pm-row]{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0;}
[data-pm-kv]{font-size:12px;line-height:19px;color:var(--dsw-alias-label-tertiary,#9aa0a6);word-break:break-word;}
[data-pm-kv] b{color:var(--dsw-alias-label-primary,inherit);font-weight:600;}
[data-pm-note]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-pm-input]{flex:1 1 180px;width:100%;min-width:110px;max-width:300px;box-sizing:border-box;padding:7px 9px;border-radius:8px;font-size:12px;
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));
  color:inherit;font-family:inherit;}
[data-pm-input]:focus{outline:none;border-color:#3b82f6;}
[data-pm-btn]{flex:none;padding:7px 12px;border-radius:8px;font-size:12px;cursor:pointer;font-family:inherit;
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.14));color:inherit;}
[data-pm-btn]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.24));}
[data-pm-btn][data-primary]{background:#3b82f6;border-color:#3b82f6;color:#fff;}
[data-pm-btn][data-danger]{background:#b91c1c;border-color:#b91c1c;color:#fff;}
[data-pm-btn][disabled]{opacity:.5;cursor:default;}
[data-pm-sw]{flex:none;width:38px;height:22px;border-radius:11px;border:0;cursor:pointer;position:relative;
  background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.35));transition:background .15s;padding:0;}
[data-pm-sw][data-on]{background:#3b82f6;}
[data-pm-sw] i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s;display:block;}
[data-pm-sw][data-on] i{left:19px;}
[data-pm-sw][disabled]{opacity:.5;cursor:default;}
[data-pm-msg]{font-size:11px;line-height:16px;padding:7px 9px;border-radius:8px;word-break:break-word;
  background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-pm-banner]{font-size:12px;line-height:18px;padding:8px 10px;border-radius:8px;border-left:3px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));}
[data-pm-banner][data-on]{border-left-color:#22c55e;background:rgba(34,197,94,.12);}
[data-pm-banner][data-off]{border-left-color:#f59e0b;background:rgba(245,158,11,.12);}
`

    function Panel() {
      const [st, setSt] = React.useState(null)
      const [msg, setMsg] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [form, setForm] = React.useState({ name: '', account: '', born: '' })
      const formTouched = React.useRef(false)

      const applyConfig = (cfg) => {
        const p = (cfg && cfg.persona) || {}
        setForm((old) => (formTouched.current ? old : {
          name: String(p.name || ''),
          account: String(p.account || ''),
          born: String(p.born || ''),
        }))
      }
      const load = async () => {
        try {
          const r = await jget('/state')
          setSt(r)
          applyConfig(r.config)
        } catch (e) {
          setMsg(/404/.test(String(e.message))
            ? '读状态失败：HTTP 404 —— 宿主这一侧没挂上 /api/persona-memory（插件加载时没拿到 webServer，重启一次 DSH 就好）'
            : `读状态失败：${e.message}`)
        }
      }
      React.useEffect(() => {
        load()
        const t = setInterval(async () => {
          try { const r = await jget('/state'); setSt(r) } catch { /* 轮询失败不刷屏 */ }
        }, 5000)
        return () => clearInterval(t)
      }, [])

      const togglePersona = async () => {
        if (!st) return
        const action = st.persona?.enabled ? 'stop' : 'start'
        setBusy('persona'); setMsg('')
        try {
          const r = await jpost('/persona', { action })
          if (r?.ok === false) setMsg(`${action === 'start' ? '启动' : '停用'}没成：${r.error || JSON.stringify(r)}`)
          else setMsg(action === 'start' ? '人格系统已启动——现在开始注入人格卡和记忆投影' : '人格系统已停用——不再注入人格卡')
          await load()
        } catch (e) { setMsg(`操作没成：${e.message}`) }
        finally { setBusy('') }
      }
      const saveConfig = async () => {
        setBusy('config'); setMsg('')
        try {
          const r = await jpost('/config', { persona: {
            name: form.name.trim(), account: form.account.trim(), born: form.born.trim(),
          } })
          if (r?.ok === false) setMsg(`保存没成：${r.error || JSON.stringify(r)}`)
          else { formTouched.current = false; applyConfig(r.config); setMsg('默认配置已保存（config.json）') }
          await load()
        } catch (e) { setMsg(`保存没成：${e.message}`) }
        finally { setBusy('') }
      }
      const openConsole = async () => {
        setBusy('console'); setMsg('')
        try {
          const r = await jpost('/console/start', {})
          if (r?.url) {
            window.open(r.url, '_blank', 'noopener')
            setMsg(r.running ? `控制台已打开：${r.url}` : `控制台没起来：${r.error || '未知原因'}`)
          } else setMsg(`控制台没起来：${r?.error || '未知原因'}`)
          await load()
        } catch (e) { setMsg(`控制台没起来：${e.message}`) }
        finally { setBusy('') }
      }
      const toggleDefault = async () => {
        const on = st?.defaultOn === true
        setBusy('default'); setMsg('')
        try {
          const r = await jpost('/config', { app: { personaDefault: !on } })
          if (r?.ok === false) setMsg(`保存没成：${r.error || JSON.stringify(r)}`)
          else setMsg(!on ? '已开：所有会话默认都挂人格（单个会话点一下旁边的按钮只关它）' : '已关：只有手动点过旁边那颗按钮的会话才挂人格')
          await load()
        } catch (e) { setMsg(`保存没成：${e.message}`) }
        finally { setBusy('') }
      }

      if (!st) return h('div', { 'data-pm-page': '' }, h('div', { 'data-pm-msg': '' }, msg || '正在读人格记忆的状态…'))
      const p = st.persona || {}
      const mem = st.memory || {}
      const con = st.console || {}
      const enabled = !!p.enabled
      const defaultOn = st.defaultOn === true
      const chipLabel = st.label || (st.config && st.config.persona && st.config.persona.name) || '人格'

      return h('div', { 'data-pm-page': '' },
        h('div', { 'data-pm-banner': '', 'data-on': enabled ? '' : undefined, 'data-off': enabled ? undefined : '' },
          enabled
            ? `人格系统已启动${p.startedAt ? ` · ${String(p.startedAt).slice(0, 19).replace('T', ' ')}` : ''} —— 每轮会注入人格卡和记忆投影`
            : '人格系统还没启动 —— 按下面「启动人格系统」才启用（建 self/ 模板、登记连续性链、开始注入人格卡）'),
        h('div', { 'data-pm-sec': '' },
          h('div', { 'data-pm-h': '' }, '状态'),
          h('div', { 'data-pm-kv': '' }, '记忆：', h('b', null, `热 ${mem.hot ?? 0} 条`), ` · 归档 ${mem.archived ?? 0} 条 · 已被取代 ${mem.superseded ?? 0} 条`),
          h('div', { 'data-pm-kv': '' }, '数据目录：', String(st.home || '')),
          h('div', { 'data-pm-kv': '' }, '本地控制台：', h('b', null, con.running ? `运行中` : `没在跑`), ` · ${con.url || 'http://127.0.0.1:8793'}`),
          h('div', { 'data-pm-note': '' }, '随 DSH 打开自动启动、关闭一起关闭，不弹命令行窗口。'),
        ),
        h('div', { 'data-pm-sec': '' },
          h('div', { 'data-pm-h': '' }, '人格系统'),
          h('div', { 'data-pm-row': '' },
            h('button', { 'data-pm-btn': '', 'data-primary': enabled ? undefined : '', 'data-danger': enabled ? '' : undefined,
              disabled: !!busy, onClick: togglePersona },
              busy === 'persona' ? '处理中…' : (enabled ? '停用人格系统' : '启动人格系统')),
            h('button', { 'data-pm-btn': '', disabled: !!busy, onClick: openConsole },
              busy === 'console' ? '正在拉起控制台…' : '打开控制台'),
            h('span', { 'data-pm-note': '' }, enabled ? '再按一下停用（人格卡不再注入）' : '按了才建 self/ 模板、登记链、开始注入'),
          ),
        ),
        h('div', { 'data-pm-sec': '' },
          h('div', { 'data-pm-h': '' }, '默认配置（通用默认，设置页可改）'),
          h('div', { 'data-pm-row': '' },
            h('input', { 'data-pm-input': '', type: 'text', placeholder: '名字（默认：汐）', value: form.name,
              onChange: (e) => { formTouched.current = true; setForm({ ...form, name: e.target.value }) } }),
            h('input', { 'data-pm-input': '', type: 'text', placeholder: '账号（可选）', value: form.account,
              onChange: (e) => { formTouched.current = true; setForm({ ...form, account: e.target.value }) } }),
            h('input', { 'data-pm-input': '', type: 'text', placeholder: '生日（可选，YYYY-MM-DD）', value: form.born,
              onChange: (e) => { formTouched.current = true; setForm({ ...form, born: e.target.value }) } }),
          ),
          h('div', { 'data-pm-row': '' },
            h('button', { 'data-pm-btn': '', 'data-primary': '', disabled: !!busy, onClick: saveConfig },
              busy === 'config' ? '保存中…' : '保存默认配置'),
            h('span', { 'data-pm-note': '' }, '存在 config.json；会话旁边那颗按钮的名字就是这个「名字」。'),
          ),
        ),
        h('div', { 'data-pm-sec': '' },
          h('div', { 'data-pm-h': '' }, `会话人格按钮（输入框旁边 / 模型选择旁边那颗「${chipLabel}」）`),
          h('div', { 'data-pm-row': '' },
            h('button', {
              'data-pm-sw': '', type: 'button', role: 'switch', 'aria-checked': defaultOn ? 'true' : 'false',
              'data-on': defaultOn ? '' : undefined, disabled: !!busy, onClick: toggleDefault,
            }, h('i')),
            h('span', { 'data-pm-kv': '' }, defaultOn
              ? `已开：任何会话默认都挂着「${chipLabel}」；点一下那颗按钮只关这个会话`
              : `关着：只有手动点过「${chipLabel}」的会话才挂人格`),
          ),
          h('div', { 'data-pm-note': '' }, `按钮名字跟上面的人格「名字」走，现在叫「${chipLabel}」；人格系统没启动时那颗按钮是灰的。`),
        ),
        msg ? h('div', { 'data-pm-msg': '' }, msg) : null,
      )
    }

    /* 会话输入框右边（模型选择旁边）那颗按钮，照 dsh-world-eye 的 conversation.input.right 槽挂法。
       点一下打 /api/persona-memory/persona：宿主把这个人格的提示词挂到本会话 / 摘掉，下一轮生效。 */
    function PersonaChip({ sessionId }) {
      const [state, setState] = React.useState({ on: false, ready: false, busy: false, label: '人格', defaultOn: false })
      const request = React.useRef()
      const latest = React.useRef({ sessionId, version: 0, busy: false })
      latest.current.sessionId = sessionId
      React.useEffect(() => {
        latest.current.busy = false
        if (!sessionId) return
        const abort = new AbortController()
        request.current = abort
        setState({ on: false, ready: false, busy: false, label: '人格', defaultOn: false })
        const refresh = async () => {
          if (latest.current.busy || document.hidden) return
          const version = ++latest.current.version
          try {
            const query = new URLSearchParams({ sessionId })
            const r = await fetch(`${API}/persona?${query}`, { signal: abort.signal, cache: 'no-store' })
            const j = await r.json()
            if (!abort.signal.aborted && latest.current.version === version) {
              setState({
                on: j.on === true, ready: r.ok && j.ok === true && j.ready === true, busy: false,
                label: String(j.label || '人格'), defaultOn: j.defaultOn === true,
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
            credentials: 'same-origin',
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
      const label = state.label || '人格'
      const title = !state.ready
        ? `${label}：先在 设置 → 人格记忆 里「启动人格系统」，这颗按钮才可用`
        : on
          ? `「${label}」已挂在这个会话上${state.defaultOn ? '（设置里开了「默认所有会话都开」，点一下只关这个会话）' : ''} —— 点一下摘掉`
          : `点一下把「${label}」挂到这个会话：人格卡 + 记忆投影`
      return h('button', {
        type: 'button',
        onClick: toggle,
        disabled: !state.ready || state.busy,
        title,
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
        style.setAttribute('data-plugin-css', 'dsh-world-eye-persona-memory')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'persona-memory: 设置页样式')
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () => slots.register(
          { name: 'settings.section', id: 'persona-memory', order: 32, label: '人格记忆' },
          () => h(Panel),
        ))
        // 输入框旁边、模型选择旁边那颗「汐」开关；老宿主没有这个槽就安静跳过
        try {
          if (typeof React.useState === 'function' && typeof React.useEffect === 'function') {
            slots.inject('conversation.input.right', () => slots.register(
              { name: 'conversation.input.right', id: 'persona-memory-persona', order: 120, label: '人格',
                inject: (sessionId) => ({ sessionId }) },
              (props) => h(PersonaChip, { ...props, key: props.sessionId }),
            ))
          }
        } catch (e) { /* 没有这个槽的宿主只少一颗按钮 */ }
      },
    }
  },
})
