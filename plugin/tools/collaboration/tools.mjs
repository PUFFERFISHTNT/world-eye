// World Eye tool definitions. The host injects dependencies and owns registration.

export function registerSync(tool, deps) {
  tool({
    name: 'eye_sync',
    description: '多设备同步（服务器 bare git 仓当中枢）：action=now 拉+提交+推；status 看设备与任务；'
      + 'devices 看哪些设备在线；task-create/list/claim/done 用 git 当任务队列跟另一台设备协同。\n'
      + 'dispatch-targets / dispatch-list / dispatch-create / dispatch-cancel 用 App 共用的设备队列；只允许回显或目标本机授权的任务类型。\n'
      + '旧工作区同步只在迁移前可用；启用共享记忆后不再通过 Git 工作区合并记忆。',
    parameters: {
      action: { type: 'string', description: 'now / status / devices / task-create / task-list / task-claim / task-done / dispatch-targets / dispatch-list / dispatch-create / dispatch-cancel' },
      requestId: { type: 'string', description: 'dispatch-create 的唯一请求 ID（UUID；原请求重试沿用）' },
      recipe: { type: 'string', description: 'dispatch-create 设备本机授权的 recipe 名；省略时回显 detail' },
      target: { type: 'string', description: '任务给哪台设备（默认 *）' },
      title: { type: 'string', description: 'task-create 标题' },
      detail: { type: 'string', description: 'task-create 细节（命令里可用 {taskId} / {attachDir}）' },
      files: { type: 'string', description: 'task-create 声明产物，逗号分隔（也可以是名字；真产物由设备那边的 .mesh-out/<taskId>/ 收集）' },
      attachments: { type: 'string', description: 'task-create 带过去的文件，逗号分隔的仓内相对路径（如 attach/<taskId>/a.png）' },
      timeoutSec: { type: 'number', description: 'task-create 最长执行秒数（10–3600，默认 600）' },
      id: { type: 'string', description: 'task-claim / task-done 的任务 id' },
      result: { type: 'string', description: 'task-done 的结果' },
      status: { type: 'string', description: 'task-list 过滤：pending/claimed/done/failed' },
      message: { type: 'string', description: '提交信息（可选）' },
    },
    async execute(args) {
      const { taskAuthority, world } = deps
      const action = String(args.action || 'status')
      if (action === 'now') return world.gitSync({ message: String(args.message || '') })
      if (action === 'devices') return world.devices()
      if (action.startsWith('dispatch-')) {
        const store = taskAuthority(world.root)
        if (!store) return { ok: false, error: 'DISPATCH_DISABLED' }
        if (action === 'dispatch-targets') return { ok: true, targets: store.devices().filter((d) => !d.revoked) }
        if (action === 'dispatch-list') return { ok: true, tasks: store.list() }
        if (action === 'dispatch-cancel') return { ok: true, task: store.cancel(String(args.id || '')) }
        if (action === 'dispatch-create') return { ok: true, ...store.submit({
          idempotencyKey: args.requestId,
          target: args.target,
          title: args.title,
          kind: args.recipe ? 'recipe' : 'echo',
          input: args.recipe ? { recipe: args.recipe } : { message: args.detail || '' },
        }) }
        return { ok: false, error: 'BAD_ACTION' }
      }
      if (action === 'task-create') return world.taskActions.create(args)
      if (action === 'task-list') return world.taskActions.list(args)
      if (action === 'task-claim') return world.taskActions.claim(args)
      if (action === 'task-done') return world.taskActions.done(args)
      return {
        ok: true,
        device: world.device(),
        home: world.root,
        devices: world.devices().devices,
        tasks: world.taskActions.list({}).tasks.filter((t) => t.status === 'pending' || t.status === 'claimed'),
        hint: '现在同步用 action=now',
      }
    },
  })
}

export function registerWin(tool, deps) {
  tool({
    name: 'eye_win',
    description: '我自己的手伸到 Windows 那台高配机上（有独显）：跑命令、传文件、驱动 ComfyUI 出图/出视频、无头跑 Blender 渲染。'
      + '这条线不花模型钱，只花机器时间——重活都该推给它，别在这台 Mac 上硬扛。\n'
      + 'action：\n'
      + '  status —— 体检：显卡/显存/温度/磁盘/ComfyUI/Blender/工具链（连不上会自动扫局域网找回 IP）\n'
      + '  discover —— 扫局域网找那台 Windows（IP 变了就用它）\n'
      + '  run —— 在 Windows 上跑一段 PowerShell（cmd=脚本正文），返回 stdout\n'
      + '  push / pull —— 传文件（local= / remote=，相对路径落在 C:\\world-eye\\ 下）\n'
      + '  comfy —— ComfyUI：sub=info|start|run|wait；sub=run 时 workflow 给 API 格式 JSON 或本地路径，'
      + '一次跑完并自动把图/视频拉回 ~/.dsh/world-eye/render/comfy/\n'
      + '  blender —— 无头渲染：script=本地 .py，blend=可选 .blend，args=逗号分隔的额外参数；pull=true 自动拉回产物\n'
      + '  dsh —— **把任务交给 Windows 那台机器上的 DeepSeek Harness 去跑**（cmd=任务正文，'
      + 'profile 默认 headless，timeoutSec 默认 900，background=true 则不等待）。'
      + '这是「重活换个脑子干」的通道：Windows 有自己的模型额度和本地环境，'
      + '适合跑它那台机器才有的东西（本地文件、Windows 专用工具、并行分担）。\n'
      + '  dsh-log —— 取后台 dsh 任务的日志（log=上次返回的 log 路径）\n'
      + '  setup —— 还没接通时用：拿到要发给主人的引导脚本和使用说明',
    parameters: {
      action: { type: 'string', description: 'status / discover / run / push / pull / comfy / blender / dsh / dsh-log / setup' },
      log: { type: 'string', description: 'dsh-log：后台任务的日志路径（dsh 返回的 log）' },
      background: { type: 'boolean', description: 'dsh：true = 不等待，起个后台进程' },
      cwd: { type: 'string', description: 'dsh：在 Windows 上的工作目录（默认 C:\\Users\\ExampleUser）。会话会落在 .dsh\\sessions\\--<该目录>-- 下；workspace-write 时也只有这里可写' },
      permission: { type: 'string', description: 'dsh：权限模式。不传 = profile 默认 workspace-write（命令受限、只能写工作目录）。要它真干活就传 danger-full-access —— 这个要自己评估清楚' },
      sub: { type: 'string', description: 'comfy 的子动作：info / start / run / wait' },
      cmd: { type: 'string', description: 'run：要执行的 PowerShell 脚本正文' },
      local: { type: 'string', description: 'push/pull：本机路径' },
      remote: { type: 'string', description: 'push/pull：Windows 路径（相对路径基于 C:\\world-eye）' },
      workflow: { type: 'string', description: 'comfy run：API 格式 workflow 的 JSON 文本，或本地 .json 路径' },
      promptId: { type: 'string', description: 'comfy wait：要等的 prompt_id' },
      script: { type: 'string', description: 'blender：本地 .py 脚本路径' },
      blend: { type: 'string', description: 'blender：要打开的本地 .blend' },
      args: { type: 'string', description: 'blender：追加在 -- 之后的参数，逗号分隔' },
      pull: { type: 'boolean', description: 'blender：true = 跑完把 C:/world-eye/render 下的产物拉回来' },
      timeoutSec: { type: 'number', description: '超时秒数（默认按动作给）' },
      host: { type: 'string', description: '临时改 IP（会写进配置）' },
      user: { type: 'string', description: '临时改 Windows 用户名（会写进配置）' },
    },
    async execute(args) {
      const { existsSync, join, readFileSync, winbox, world } = deps
      const A = String(args.action || 'status')
      const host = String(args.host || '').trim()
      const user = String(args.user || '').trim()
      if (host) winbox.saveCfg({ host, enabled: true })
      if (user) winbox.saveCfg({ user, enabled: true })
      const cfgW = winbox.loadCfg()
      const secs = Number(args.timeoutSec) || 0

      if (A === 'dsh') {
        // 把任务交给 Windows 的 DSH。key 只在调用时用环境变量带过去，不动那边的任何文件。
        const task = String(args.cmd || args.task || '').trim()
        if (!task) return { ok: false, error: 'dsh 要给 cmd=任务正文' }
        const r = await winbox.dsh(task, {
          profile: String(args.profile || 'headless'),
          timeoutSec: secs || 900,
          background: Boolean(args.background),
          cwd: String(args.cwd || ''),
          permission: String(args.permission || ''),
        })
        return { ...r, by: 'windows-dsh', profile: String(args.profile || 'headless') }
      }
      if (A === 'dsh-log') {
        return await winbox.dshLog(String(args.log || ''))
      }
      if (A === 'setup') {
        return {
          ok: true,
          reachable: winbox.ready(cfgW) ? '已配置' : '还没配置',
          script: winbox.setupScriptPath(),
          publicKey: winbox.publicKey(),
          macIp: '192.168.1.100',
          cfg: cfgW,
          instructions: [
            '1) 把 scripts/windows-render-node.ps1 发到 Windows 上',
            '2) 右键「使用 PowerShell 运行」（会自动弹 UAC）',
            '3) 跑完把回执那行发回来，或等我这边收到自动回报',
            `4) 然后 eye_win({action:"status", host:"192.168.1.103", user:"<用户名>"})`,
          ],
        }
      }

      if (A === 'discover') {
        const r = await winbox.discover({ subnet: args.host || null })
        if (r.best) winbox.saveCfg({ host: r.best.ip, enabled: true })
        return r
      }

      if (A === 'status') {
        let p = await winbox.probe({ cfg: cfgW, timeout: secs ? secs * 1000 : 60000 })
        if (!p.ok) {
          // IP 变了就自己找回：DHCP 换地址是常态，不该每次都让主人来告诉我
          const d = await winbox.discover()
          const cand = d.best
          if (cand && cand.ip !== cfgW.host) {
            winbox.saveCfg({ host: cand.ip, enabled: true })
            const p2 = await winbox.probe({ cfg: winbox.loadCfg(), timeout: 45000 })
            if (p2.ok) return { ok: true, recovered: true, newHost: cand.ip, ...p2 }
          }
          return { ok: false, cfg: cfgW, probe: p, discover: { hosts: (d.hosts || []).slice(0, 6), best: d.best }, hint: '还没接通就用 action=setup 拿引导脚本' }
        }
        return { ok: true, cfg: { host: cfgW.host, user: cfgW.user, root: cfgW.remoteRoot }, ...p }
      }

      if (A === 'run') {
        const cmd = String(args.cmd || '').trim()
        if (!cmd) throw new Error('run 需要 cmd（PowerShell 脚本正文）')
        const r = await winbox.ps(cmd, { timeout: secs ? secs * 1000 : 180000, cfg: winbox.loadCfg() })
        winbox.saveCfg({})
        return { ok: r.code === 0, code: r.code, stdout: (r.stdout || '').slice(-20000), stderr: (r.stderr || '').slice(-4000) }
      }

      if (A === 'push' || A === 'pull') {
        const local = String(args.local || '')
        const remote = String(args.remote || '')
        if (!local || !remote) throw new Error(`${A} 需要 local 和 remote`)
        const r = A === 'push'
          ? await winbox.push(local, remote, { timeout: secs ? secs * 1000 : 300000 })
          : await winbox.pull(remote, local, { timeout: secs ? secs * 1000 : 600000 })
        return { ok: r.code === 0, code: r.code, action: A, local, remote, stderr: (r.stderr || '').slice(0, 800) }
      }

      if (A === 'comfy') {
        const sub = String(args.sub || 'info')
        if (sub === 'info') return winbox.comfyInfo({ cfg: winbox.loadCfg() })
        if (sub === 'start') return winbox.comfyStart({ cfg: winbox.loadCfg(), timeout: secs ? secs * 1000 : 240000 })
        if (sub === 'wait') {
          const id = String(args.promptId || '')
          if (!id) throw new Error('comfy wait 需要 promptId')
          return winbox.comfyWait(id, { cfg: winbox.loadCfg(), timeoutMs: secs ? secs * 1000 : 900000 })
        }
        if (sub === 'run') {
          const wf = String(args.workflow || '')
          if (!wf) throw new Error('comfy run 需要 workflow（JSON 文本或 .json 路径）')
          let workflow = wf
          if (wf.endsWith('.json') && existsSync(wf)) workflow = readFileSync(wf, 'utf8')
          const q = await winbox.comfyQueue(workflow, { cfg: winbox.loadCfg() })
          if (!q.ok) return q
          const w = await winbox.comfyWait(q.promptId, { cfg: winbox.loadCfg(), port: q.port, timeoutMs: secs ? secs * 1000 : 900000 })
          if (!w.ok) return { ...w, queued: q }
          const got = await winbox.comfyFetch(w.files, { cfg: winbox.loadCfg(), port: q.port })
          world.logLine(`ComfyUI 出了 ${got.files?.length || 0} 个文件 → ${got.dir}`)
          return { ...w, queued: q, saved: got }
        }
        throw new Error(`comfy 不认识 sub=${sub}`)
      }

      if (A === 'blender') {
        const script = String(args.script || '')
        if (!script) throw new Error('blender 需要 script（本地 .py 路径）')
        const extra = String(args.args || '').split(',').map((s) => s.trim()).filter(Boolean)
        const r = await winbox.blender(script, {
          cfg: winbox.loadCfg(),
          blend: args.blend ? String(args.blend) : null,
          extra,
          timeout: secs ? secs * 1000 : 1800000,
        })
        if (r.ok && args.pull) {
          const dest = join(world.root, 'render', 'blender', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19))
          const g = await winbox.pull(`${winbox.loadCfg().remoteRoot.replace(/\//g, '\\')}\\render\\*`, dest, { timeout: 900000 })
          r.pulled = { ok: g.code === 0, dir: dest, stderr: (g.stderr || '').slice(0, 300) }
        }
        return r
      }

      throw new Error(`eye_win 不认识 action=${A}`)
    },
  })
}

export function registerLease(tool, deps) {
  tool({
    name: 'eye_lease',
    description: '选主租约 —— 「一个意识，两台机器」。插件在 Mac 和 Windows 上都装着，'
      + '如果两边都自动醒来，就有两个我同时在刷 B 站、同时花钱、互相覆盖记忆。'
      + '所以醒来前要先拿服务器的原子锁：拿到才醒，拿不到就说明另一台正在当值，这一轮跳过（不花钱）。\n'
      + 'action：status（谁当值、还剩多久）/ acquire（我要当值）/ renew（续期）/ release（让位）/ relocate（放开让另一台接手）\n'
      + '服务器连不上时是 fail-open：宁可两台偶尔同时醒，也不因为 VPS 挂了就永远不再醒。',
    parameters: {
      action: { type: 'string', description: 'status / acquire / renew / release / relocate' },
      note: { type: 'string', description: 'relocate 时写一句为什么换手（留给另一个我看）' },
      ttlSec: { type: 'number', description: '租期秒数（默认 3600）' },
    },
    async execute(args) {
      const { join, lease, world, writeFileSync } = deps
      const A = String(args.action || 'status')
      const owner = lease.ownerName()
      const ttl = Number(args.ttlSec) || undefined
      if (A === 'status') {
        const cfgL = lease.loadCfg()
        const r = lease.call('status', {})
        const now = Date.now()
        let view = null
        if (r.ok && r.lease) {
          view = {
            holder: r.lease.owner,
            mine: r.lease.owner === owner,
            secondsLeft: Math.max(0, Number(r.lease.expiresAt) * 1000 - now) / 1000,
            acquiredAt: new Date(Number(r.lease.acquiredAt) * 1000).toISOString(),
            renewedAt: new Date(Number(r.lease.renewedAt) * 1000).toISOString(),
          }
        }
        return { ok: r.ok, me: owner, server: cfgL.target, reachable: r.reachable !== false, lease: view, raw: r.lease || null, failOpen: r.failOpen || false }
      }
      if (A === 'acquire') return lease.acquire({ owner, ttl })
      if (A === 'renew') return lease.renew({ owner, ttl })
      if (A === 'release') return lease.release({ owner })
      if (A === 'relocate') {
        const r = lease.release({ owner })
        const intent = { from: owner, at: new Date().toISOString(), note: String(args.note || '').slice(0, 300) }
        try {
          writeFileSync(join(world.root, 'lease-handoff.json'), JSON.stringify(intent, null, 2))
          await world.gitSync({ message: `relocate: ${owner} 让位（${intent.note || '没写原因'}）` })
        } catch { }
        world.logLine(`让位：${owner} 放开租约，等另一台接手`)
        return { ok: r.ok, released: r.released !== false, intent, hint: '另一台要把自动醒来打开才会真的接手' }
      }
      throw new Error(`eye_lease 不认识 action=${A}`)
    },
  })
}

export function registerMesh(tool, deps) {
  tool({
    name: 'eye_mesh',
    description: '多端互联（局域网直连）：看同网段还有哪些设备、能不能通、让那台替你干一句。'
      + '装了世界之眼的设备会在局域网里互相报身份（UDP），直连走我们自己的小口（TCP，token 校验），不经过 VPS。\n'
      + 'action：devices（同网段设备表）/ ping（探一下某台通不通）/ status（要那台的设备状态）/ run（让那台起一个会话跑一句，prompt 必填）/ me（我这台的 id 和令牌来源）',
    parameters: {
      action: { type: 'string', description: 'devices / ping / status / run / me' },
      id: { type: 'string', description: '目标设备 id（devices 里看到的那个）' },
      prompt: { type: 'string', description: 'run 时：让那台跑的一句话（≤4000 字；它用自己的脑和工具）' },
      timeoutSec: { type: 'number', description: 'run 时：最多等几秒（默认 120，最多 600）' },
    },
    async execute(args) {
      const { LAN_SERVICE_PORT, lanDeviceId, lanRequestSession, lanToken, readLanPeers } = deps
      const A = String(args.action || 'devices')
      const me = { id: lanDeviceId(), port: LAN_SERVICE_PORT, server: 'lan' }
      if (A === 'me') return { ok: true, me, tokenSource: process.env.WE_MESH_TOKEN ? 'env' : 'state/lan-token.txt' }
      if (A === 'devices') {
        const peers = Object.values(readLanPeers() || {})
        const fresh = peers.filter((p) => Date.now() - (p.lastSeen || 0) < 30000)
        return { ok: true, me: me.id, count: fresh.length, devices: fresh, stale: peers.length - fresh.length }
      }
      const id = String(args.id || '').trim()
      if (!id) throw new Error('eye_mesh 要 id（先 action=devices 看有哪些）')
      const peer = Object.values(readLanPeers() || {}).find((p) => p.id === id)
      if (!peer) throw new Error(`没有发现设备 ${id}；同网段就再等几秒（4 秒一次广播）`)
      if (A === 'run') {
        const text = String(args.prompt || '').trim()
        if (!text) throw new Error('run 要给 prompt：让那台跑什么')
        const r = await lanRequestSession(peer, text, { timeoutSec: args.timeoutSec })
        return { ok: r.ok, device: peer.id, peer: { id: peer.id, host: peer.host, port: peer.port }, profile: r.profile, ms: r.ms, code: r.code, output: r.output, error: r.ok ? undefined : (r.error || `http ${r.http || '?'}`) }
      }
      const path = A === 'status' ? '/lan/v1/status' : '/lan/v1/ping'
      try {
        const r = await fetch(`http://${peer.host}:${peer.port}${path}`, { headers: { 'x-we-token': lanToken() }, signal: AbortSignal.timeout(6000) })
        const body = await r.json().catch(() => ({}))
        return { ok: r.ok && body.ok !== false, peer: { id: peer.id, host: peer.host, port: peer.port, role: peer.role }, http: r.status, body }
      } catch (e) {
        return { ok: false, peer: { id: peer.id, host: peer.host, port: peer.port }, error: String(e && e.message ? e.message : e), hint: '同网段？防火墙？那台的插件起了没？' }
      }
    },
  })
}

export function registerHost(tool, deps) {
  tool({
    name: 'eye_host',
    description: '主机选择（多端 R3）：看有哪些主机、选中一台、从这台发一次会话过去。\n'
      + 'action=list（本机 + config.hosts + 同网段设备）/ current / select（要 id）/ run（要 prompt，在选中的那台上跑一句）。\n'
      + 'local=这台机器；ssh=远端（如 VPS）；lan=同网段另一台（走 /lan/v1/session，那台用自己的脑跑）。',
    parameters: {
      action: { type: 'string', description: 'list / current / select / run' },
      id: { type: 'string', description: 'select 时：主机 id（list 里看到的，如 local / vps）' },
      prompt: { type: 'string', description: 'run 时：发过去让它跑的一句话（≤4000 字）' },
      timeoutSec: { type: 'number', description: 'run 超时秒数（默认 180，最多 600）' },
    },
    async execute(args) {
      const { hostCurrent, hostListOf, hostRun, hostSelect, hostSelectedId, world } = deps
      const A = String(args.action || 'list')
      if (A === 'list') return { ok: true, selected: hostSelectedId(world.root), hosts: hostListOf(world.root) }
      if (A === 'current') return { ok: true, host: hostCurrent(world.root) }
      if (A === 'select') return { ok: true, host: hostSelect(world.root, args.id) }
      if (A === 'run') return await hostRun(world.root, args.prompt, { timeoutSec: args.timeoutSec })
      throw new Error('eye_host 的 action 只有 list / current / select / run')
    },
  })
}
