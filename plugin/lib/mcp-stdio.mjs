/**
 * lib/mcp-stdio.mjs —— 一个极小的 MCP stdio 客户端（只做我们需要的三件事）
 * ============================================================================
 * 为什么不用 `@deepseek-ai/dsh-mcp-client`：那是个「把 MCP 挂成 dsh 工具」的完整插件，
 * 而这里要的是**世界之眼自己在进程里起那个 Python MCP**（python 路径、登录态、家目录
 * 全在插件手里，不经过宿主的 MCP 配置）。契约 docs/douyin-integration.md §1 写的就是它。
 *
 * 协议就三句话：`initialize` → `notifications/initialized` → `tools/call`，
 * stdio 上**一行一个 JSON-RPC**。
 *
 * ⚠️ 骨架来自刷抖音插件的 lib/mcp.mjs（2026-10-29 照搬，业务一行没抄）。
 *    与它相比只改了三处，都记在下面各自的注释里：
 *    ① clientInfo 用世界之眼自己的包名（对端看日志时能分清是谁起的）；
 *    ② 多一个 onExit 回调 —— 桥要能知道「Python 半边死了」，以便下一次调用自愈；
 *    ③ call() 多一个 `retry` 布尔，但只给**读**工具用：写动作重放等于重发，绝不能重试。
 *
 * ════════════════════════════════════════════════════════════════════════════
 * 2026-10-30 09:4x —— 修「醒来轮卡死」：一个子进程把整轮钉在三小时前
 * ============================================================================
 * 事故：06:45 那轮醒来，06:47 调 eye_douyin(my_posts) 起了这个 Python 半边，
 * 06:52 本轮收尾写完最后一句，然后 **进程再也没退出**。sample 出来主线程在
 * `uv__io_poll → kevent` 空转：dsh 跑完一轮靠事件循环排空自然退出，而这个 spawn 出来的
 * 子进程（连同三个 stdio 管道）默认是 ref 的 ⇒ 循环永远不空 ⇒ 退不出去。
 * 后果连锁：`child.on('exit')` 永不触发 → state 里这一轮永远 running、租约一直续着 →
 * alarm-guard 的 agentRunning()（靠 ps 找 `--profile world-eye`）永远判「有一轮在跑」→
 * 08:30 的纸条被跳过 ×14，整个早上静默（兜底窗口还是关着的）。
 *
 * 从根上讲，问题不是「抖音卡了」，是**这个客户端从来没有「关」这一个动作**：
 *   旧的 stop() 只有两个调用点（启动失败、读工具重试），整个插件没有一个 dispose /
 *   beforeExit / SIGTERM / process.on('exit') 钩子。于是只要调过一次抖音，Python 半边
 *   就跟进程同寿命；dsh 只要不退，它就一直在；dsh 想退，它又不让。
 *
 * 所以这里补三件事（互相兜底，任何一件单独生效都能救回来）：
 *   ① **引用计数**：有请求在飞 / 正在握手 → ref 住（父进程别在等回包时跑掉）；
 *      空闲了 → 三个 stdio 管道连同子进程一起 unref（父进程可以自然退出，不被钉住）。
 *   ② **空闲回收**：连续 idleMs（默认 180 秒）没有请求 → 自己 stop()。醒来轮收尾后
 *      三分钟内 Python 半边就退干净，不留给下一轮、也不留成孤儿。
 *   ③ **退出钩子**：进程真要走（正常退出 / process.exit）时，同步把进程组 SIGKILL 掉
 *      —— unref 让父进程能走，钩子保证走的时候不留下 python + playwright + chromium。
 *
 * 另外 spawn 改成 detached（POSIX）＝子进程自成一个进程组，stop() 用 `kill(-pid)` 整组
 * 收掉：playwright driver 和 headless chromium 都是它的子孙，只杀 python 会留下两具尸体。
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

/**
 * 报给对端的身份：版本号**从 package.json 读**，别手写（手写的那份永远追不上发版）。
 * ⚠️ 2026-10-29 主人硬约束「抖音是附加功能，不许影响已有功能」：读文件这件事也挪进函数里
 *    —— import 本模块的那一刻**一个字节都不读**，这样即使 package.json 不在、家在别处，
 *    `import './douyin.mjs'` 也绝不会因为这里而抛错。
 */
let pkgCache = null
function pkg() {
  if (pkgCache) return pkgCache
  try { pkgCache = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) || {} } catch { pkgCache = {} }
  return pkgCache
}

const IS_WIN = process.platform === 'win32'

/** 空闲多少毫秒回收（0 = 不回收）。环境变量可临时覆盖，方便手工排查。 */
function defaultIdleMs() {
  const fromEnv = Number(process.env.WORLD_EYE_MCP_IDLE_SECONDS)
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv * 1000
  return 180_000
}

/** 还活着的客户端集合：只为「进程退出时统一收尸」用（见 ③）。 */
const LIVING = new Set()
let exitHookInstalled = false
function installExitHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  // 'exit' 是同步阶段：只做 process.kill 这种同步动作，别在这里 await / 写文件
  process.on('exit', () => {
    for (const c of LIVING) { try { c.killNow() } catch { /* 收尸失败也不能拖住退出 */ } }
  })
}

export class McpClient {
  constructor({ command, args = [], cwd, env, log = () => {}, onExit = () => {}, idleMs }) {
    this.cfg = { command, args, cwd, env, log, onExit }
    this.proc = null
    this.buf = ''
    this.nextId = 1
    this.pending = new Map()
    this.stderr = ''
    this.starting = null
    this.ready = false
    this.generation = 0
    this.idleMs = Number.isFinite(idleMs) ? Math.max(0, idleMs) : defaultIdleMs()
    this.idleTimer = null
    /** 最近一次工具返回里带的 runtime（脚本 hash / 版本）—— 自检和 status 想显示它 */
    this.lastRuntime = null
  }

  get running() { return Boolean(this.proc) || Boolean(this.starting) }

  /* ── 生命周期：ref / unref / 空闲回收 / 收尸（2026-10-30 修卡死那段） ── */

  /** 有活要等 → ref 住；空闲 → 全部 unref（父进程才走得掉）。 */
  #applyRef(hold) {
    const p = this.proc
    if (!p) return
    for (const h of [p, p.stdin, p.stdout, p.stderr]) {
      if (!h) continue
      try { hold ? h.ref?.() : h.unref?.() } catch { /* 某些句柄不支持就跳过 */ }
    }
  }

  #clearIdle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
  }

  /** 空闲计时：到点还没有新请求就自己退出（① 之外的第二道闸）。 */
  #touchIdle() {
    this.#clearIdle()
    if (!this.idleMs || !this.proc || this.pending.size > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.pending.size > 0) return
      this.cfg.log(`MCP 空闲 ${Math.round(this.idleMs / 1000)} 秒，收掉 Python 半边`)
      this.stop()
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  /** 挂上/摘下「在飞请求」的引用，并同步空闲计时。 */
  #busy(delta) {
    if (delta > 0) { this.#clearIdle(); this.#applyRef(true) }
    else if (this.pending.size === 0) { this.#applyRef(false); this.#touchIdle() }
  }

  /**
   * 同步收尸：给 process.on('exit') 用，也允许外部（比如插件卸载）直接调。
   * 用 SIGKILL 整组：python、playwright driver、chromium 一起走，不留孤儿。
   */
  killNow() {
    const p = this.proc
    this.proc = null
    this.#clearIdle()
    LIVING.delete(this)
    if (!p?.pid) return
    try {
      if (IS_WIN) p.kill('SIGKILL')
      else process.kill(-p.pid, 'SIGKILL')
    } catch { /* 已经死了 / 进程组没了 */ }
  }

  /** 起进程 + 握手。已经在跑就直接返回（懒启动的唯一入口）。 */
  async start() {
    if (this.starting) return this.starting
    if (this.ready && this.proc) return
    const generation = ++this.generation
    this.starting = (async () => {
      const { command, args, cwd, env, log } = this.cfg
      this.proc = spawn(command, args, {
        cwd,
        env: { ...process.env, ...(env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        // detached：自成进程组，stop() 才能 kill(-pid) 一次收掉 python + playwright + chromium
        detached: !IS_WIN,
        windowsHide: true,
      })
      const proc = this.proc
      LIVING.add(this)
      installExitHook()
      // 握手期间必须 ref：否则父进程可能在等回包时先跑掉，promise 永远不 resolve
      this.#applyRef(true)
      const fail = (error) => {
        if (generation !== this.generation) return
        this.ready = false
        for (const [, p] of this.pending) p.reject(error)
        this.pending.clear()
        this.proc = null
        this.#clearIdle()
        LIVING.delete(this)
      }
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk) => { if (generation === this.generation) this.#onData(chunk) })
      proc.stderr.setEncoding('utf8')
      // stdout 只放协议帧，日志一律 stderr（契约 §7.8）；这里只留最后一截用来解释报错
      proc.stderr.on('data', (c) => { if (generation === this.generation) this.stderr = (this.stderr + c).slice(-4000) })
      proc.stdin.on('error', fail)
      proc.on('error', (e) => { log(`MCP 子进程启动失败：${e?.message ?? e}`); fail(e) })
      proc.on('exit', (code) => {
        log(`MCP 子进程退出（code=${code}）`)
        const err = new Error(`MCP 子进程退出（code=${code}）${this.stderr ? '：' + this.stderr.slice(-300) : ''}`)
        fail(err)
        // ② 告诉桥「半边死了」：它据此决定下一次调用要不要重起（而不是当成「动作失败」）
        try { this.cfg.onExit({ code, error: err }) } catch { /* 回调自己炸了不能连累这里 */ }
      })
      await this.#request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        // ① 用本包身份：对端日志里一眼看出是「世界之眼」起的，不是刷抖音插件
        clientInfo: { name: pkg().name || 'dsh-world-eye', version: pkg().version || '0.0.0' },
      })
      if (generation !== this.generation) throw new Error('MCP 初始化期间已停止')
      this.#notify('notifications/initialized', {})
      this.ready = true
      log('MCP 已就绪')
    })()
    try {
      await this.starting
    } catch (e) {
      if (generation === this.generation) this.stop()
      throw e
    } finally {
      if (generation === this.generation) this.starting = null
    }
  }

  stop() {
    this.generation++
    this.ready = false
    this.starting = null
    this.#clearIdle()
    for (const [, p] of this.pending) p.reject(new Error('MCP 已停止'))
    this.pending.clear()
    const proc = this.proc
    this.proc = null
    LIVING.delete(this)
    if (proc?.pid) {
      const target = IS_WIN ? proc.pid : -proc.pid   // 负数 = 整个进程组
      try { process.kill(target, 'SIGTERM') } catch { /* 已经没了 */ }
      const t = setTimeout(() => { try { process.kill(target, 'SIGKILL') } catch { /* 已经没了 */ } }, 2000)
      t.unref?.()
    }
    this.buf = ''
    this.stderr = ''
  }

  /**
   * 调一个 MCP 工具：能解析成 JSON 就返回对象，否则返回字符串。
   * ③ `retry` 只给读工具用（读重放不会产生副作用）；写动作一律 retry:false，
   *    因为「重试」在网络/进程层面等于「再发一次」，那是真的会多一条评论的。
   */
  async call(name, args = {}, { timeoutMs = 180000, retry = false } = {}) {
    try {
      await this.start()
      const result = await this.#request('tools/call', { name, arguments: args }, timeoutMs)
      const text = (result?.content ?? []).map((c) => c?.text ?? '').join('\n').trim()
      if (result?.isError) throw new Error(text || `MCP 工具 ${name} 报错`)
      try { return text ? JSON.parse(text) : {} } catch { return text }
    } catch (e) {
      if (!retry || !this.#looksDead(e)) throw e
      // 进程真的死了（不是工具自己报错）：重起一次再试。读工具专属。
      this.stop()
      await this.start()
      const result = await this.#request('tools/call', { name, arguments: args }, timeoutMs)
      const text = (result?.content ?? []).map((c) => c?.text ?? '').join('\n').trim()
      if (result?.isError) throw new Error(text || `MCP 工具 ${name} 报错`)
      try { return text ? JSON.parse(text) : {} } catch { return text }
    }
  }

  /** 这个错是不是「子进程没了」这一类（而不是工具业务报错） */
  #looksDead(e) {
    const m = String((e && e.message) || e || '')
    return /子进程退出|不在运行|EPIPE|ECONNRESET|ERR_STREAM_DESTROYED|已停止/.test(m)
  }

  #onData(chunk) {
    this.buf += chunk
    let idx
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim()
      this.buf = this.buf.slice(idx + 1)
      if (!line) continue
      let msg
      // 非 JSON 行（有些库会往 stdout 打日志）忽略，绝不因此崩
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        this.#busy(-1)
        if (msg.error) p.reject(new Error(msg.error?.message ? String(msg.error.message) : JSON.stringify(msg.error)))
        else p.resolve(msg.result)
      }
    }
  }

  #send(obj) {
    if (!this.proc?.stdin?.writable) throw new Error('MCP 子进程不在运行')
    this.proc.stdin.write(JSON.stringify(obj) + '\n')
  }

  #notify(method, params) { this.#send({ jsonrpc: '2.0', method, params }) }

  #request(method, params, timeoutMs = 60000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.#busy(-1)
        reject(new Error(`MCP ${method} 超时（${timeoutMs}ms）${this.stderr ? '：' + this.stderr.slice(-200) : ''}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      this.#busy(+1)
      try {
        this.#send({ jsonrpc: '2.0', id, method, params })
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        this.#busy(-1)
        reject(e)
      }
    })
  }
}