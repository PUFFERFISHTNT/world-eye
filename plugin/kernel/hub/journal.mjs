import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { canonicalJson, hubError, isHubError, zeroOid } from './types.mjs'
import { apply, emptySnapshot } from './decide.mjs'

/**
 * kernel/hub/journal.mjs —— 唯一真相：一个裸仓 + 一个 ref，只追加不覆盖
 * ============================================================================
 * 权威日志就是「`refs/heads/authority-v2` 这条 ref 指向的提交链」。每一批事实是一个提交，
 * 提交里只多一个 `journal/<16 位序号>.jsonl` 文件，父提交是上一批。于是：
 *
 *   · 写成功 = update-ref 成功。不是「文件写下去了」，不是「mtime 变了」，也不是
 *     「读回来看着对」。后面的自检是补刀，不是判据。
 *   · 并发保护 = git 自己给的 CAS：`update-ref <ref> <new> <old>` 里那个 <old>。
 *     两个写者拿同一个 <old> 去更新，git 只让一个成功，另一个连 ref 的锁都拿不到。
 *     我们**不用**自己造锁去做这件事 —— 自己造的锁跨机器就不可靠（NFS、
 *     两台机器各持一把都以为自己排到了），而 ref 的 CAS 是仓自己的、原子的。
 *   · 损坏可见 = 历史是哈希链。中间少一条/改一个字都对不上，`git fsck` 直接说话。
 *
 * 为什么按批（一批=一个提交）而不是一条事件一次提交：一条命令可能产出多条事实
 * （认领成功 + 审计），它们必须一起成功或一起失败。分开提交就会出现
 * 「任务认领了、审计没落地」这种半截状态，而半截状态是没法自动修的。
 *
 * 为什么文件名要 16 位补零：整数序 = 字典序。`ls`、`ls-tree` 都按字典序输出，
 * 补零之后读回来天然是有序的，不用在内存里再排一次（排序是 bug 的老家）。
 *
 * 这个卷上只允许一个写者：`journal.lock`（O_EXCL 建）里写 pid + 时间。
 * 拿不到就**立刻**回 LOCKED，不排队 —— 排队会把「谁在等」变成看不见的状态，
 * 出问题的时候没人说得清是慢还是死。陈旧锁（pid 不在了，或者文件读不懂且够老）自动回收。
 *
 * 环境的隔离见 baseEnv()：每次 git 调用都关掉用户级/系统级 config，
 * 否则某个人的 `commit.gpgsign = true` 就能让这套东西在别人的机器上一秒都跑不起来。
 */

const REF_DEFAULT = 'refs/heads/authority-v2'
const SCHEMA_PATH = 'schema.json'
const JOURNAL_DIR = 'journal'
const LOCK_FILE = 'journal.lock'
const LOCK_TTL_MS = 10 * 60 * 1000
const BATCH_RE = /^journal\/\d{16}\.jsonl$/

const SCHEMA = {
  schema: 'world-eye.authority/v2',
  version: 2,
  ref: REF_DEFAULT,
  // 版式说明放在仓里，是为了「只拿到这个裸仓的人」也能读懂里面是什么，
  // 不用去翻插件源码（半年后那个人可能是我自己）
  layout: {
    'schema.json': '这个文件。只写一次，出现即代表仓已初始化',
    'journal/<seq>.jsonl': '一批事实，一行一条事件，序号全局递增、批内连续',
  },
  event: ['v', 'seq', 'id', 'type', 'actor', 'requestKey', 'acceptedAt', 'entityId', 'data'],
}

// ---------------------------------------------------------------------------
// 进程级清理登记：临时 index 文件、锁文件
// 用 process.once 一个总钩子而不是每个 journal 挂一个 —— 测试里会造十几个 journal，
// 挂十几个 exit 监听会先触发 MaxListenersExceededWarning，把真正的报错淹掉。
// ---------------------------------------------------------------------------
const cleanupTasks = new Set()
let exitHookInstalled = false

function registerCleanup(task) {
  cleanupTasks.add(task)
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once('exit', () => {
      for (const t of cleanupTasks) {
        try {
          t()
        } catch {
          /* 退出阶段不要因为清理失败改变退出码 */
        }
      }
    })
  }
}

/**
 * 测试用的故障注入点：只有显式设了 HUB_JOURNAL_FAULT 才生效，生产里等于不存在。
 * 为什么不 mock 模块（--experimental-loader / 各种 di 手法）：崩溃这件事必须真的发生在
 * 「进程死掉」这个层面，mock 出来的只是「函数返回了错误」，证明不了任何关于落盘顺序的事。
 * @param {string} point
 */
function faultPoint(point) {
  if (process.env.HUB_JOURNAL_FAULT !== point) return
  process.stderr.write(`[fault] ${point}\n`)
  process.exit(Number(process.env.HUB_JOURNAL_FAULT_EXIT || 1))
}

/**
 * 开一个日志仓的句柄。不建目录、不写任何东西 —— 真正的初始化在 init()。
 * @param {Object} options
 * @param {string} options.repoDir 裸仓路径（可以是还不存在的路径）
 * @param {string} [options.ref]
 * @param {number} [options.lockTtlMs] 锁文件读不懂时按 mtime 判陈旧的阈值
 * @param {NodeJS.ProcessEnv} [options.env] 测试注入用；默认 process.env
 */
export function createJournal({ repoDir, ref = REF_DEFAULT, lockTtlMs = LOCK_TTL_MS, env = process.env } = {}) {
  if (!repoDir || typeof repoDir !== 'string') {
    throw hubError('BAD_ARGS', 'createJournal 需要 repoDir（裸仓路径）')
  }
  if (!/^refs\/[A-Za-z0-9._\/-]+$/.test(ref) || ref.includes('..')) {
    throw hubError('BAD_ARGS', `ref 不像一个 ref：${ref}`)
  }

  const dir = path.resolve(repoDir)
  const state = {
    tmpRoot: null,
    tmpReady: null,
    lock: null,
    objectFormat: null,
    zero: null,
    indexSeq: 0,
  }

  // -------------------------------------------------------------------------
  // git 调用
  // -------------------------------------------------------------------------

  /** 建临时目录 + 空 config。第一次真正要用 git 时才建（health 探一个不存在的仓时不该留垃圾）。 */
  async function ensureTmp() {
    if (state.tmpRoot) return
    state.tmpReady ||= (async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'hub-journal-'))
      try {
        await fsp.writeFile(path.join(root, 'gitconfig-empty'), '# 隔离用户级/系统级 git 配置\n')
      } catch (error) {
        await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
        throw error
      }
      registerCleanup(() => { try { fs.rmSync(root, { recursive: true, force: true }) } catch {} })
      state.tmpRoot = root
    })().finally(() => { state.tmpReady = null })
    await state.tmpReady
  }

  /**
   * 给 git 的最小环境。
   * 三件事必须做，否则会在别人的机器上随机坏：
   *   · GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM 指向空文件 + GIT_CONFIG_NOSYSTEM=1：
   *     有人开了 commit.gpgsign、有人设了 core.hooksPath、有人装了 smudge filter，
   *     任何一条都能让 commit-tree 卡住或者产出不一样的哈希
   *   · 不继承调用方可能带进来的 GIT_DIR / GIT_INDEX_FILE / GIT_OBJECT_DIRECTORY：
   *     我们永远显式给 --git-dir，索引文件每批单独给，别让环境里的残留把事情搞乱
   *   · 作者/committer 用固定的，别让 git 去看 /etc/passwd 里的真名（不同机器不一样）
   */
  function baseEnv(extra) {
    const out = {
      PATH: env.PATH || process.env.PATH || '/usr/bin:/bin:/usr/local/bin',
      HOME: state.tmpRoot || os.tmpdir(),
      TMPDIR: state.tmpRoot || os.tmpdir(),
      GIT_CONFIG_GLOBAL: path.join(state.tmpRoot, 'gitconfig-empty'),
      GIT_CONFIG_SYSTEM: path.join(state.tmpRoot, 'gitconfig-empty'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'world-eye hub',
      GIT_AUTHOR_EMAIL: 'hub@world-eye.local',
      GIT_COMMITTER_NAME: 'world-eye hub',
      GIT_COMMITTER_EMAIL: 'hub@world-eye.local',
      LC_ALL: 'C',
    }
    if (extra) Object.assign(out, extra)
    return out
  }

  function gitArgv(args) {
    return [
      '--git-dir=' + dir,
      '--no-pager',
      // 这几个 -c 是「就算仓自己的 config 被人改过也照这个来」的兜底
      '-c',
      'commit.gpgsign=false',
      '-c',
      'gc.auto=0',
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.quotepath=false',
      ...args,
    ]
  }

  /**
   * 跑一次 git。argv 数组，永不拼字符串、永不开 shell —— 路径里带空格或者
   * 有人往路径里塞 `;` 都不会变成命令执行。
   * @param {string[]} args
   * @param {{input?: string, extraEnv?: Object, allowExit?: number[], cwd?: string}} [opts]
   */
  async function run(args, opts = {}) {
    await ensureTmp()
    const { input, extraEnv, allowExit = [], cwd } = opts
    return new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        gitArgv(args),
        {
          cwd: cwd || state.tmpRoot || os.tmpdir(),
          env: baseEnv(extraEnv),
          encoding: 'utf8',
          maxBuffer: 128 * 1024 * 1024,
          timeout: 120000,
          killSignal: 'SIGKILL',
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (!err) {
            resolve({ code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
            return
          }
          const code = typeof err.code === 'number' ? err.code : -1
          if (allowExit.includes(code)) {
            resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') })
            return
          }
          const detail = {
            argv: ['git', ...args],
            exitCode: code,
            signal: err.signal || null,
            stderr: String(stderr || '').slice(0, 4000),
          }
          if (err.killed || err.signal) {
            reject(hubError('GIT_TIMEOUT', `git ${args[0]} 超时或被信号打断`, detail))
            return
          }
          reject(hubError('GIT_FAILED', `git ${args[0]} 失败（退出码 ${code}）`, detail))
        },
      )
      // 子进程可能先死（比如 hash-object 提前退出），这时 stdin 的 EPIPE 不能变成
      // 未捕获的 error 事件把整个进程带走
      child.stdin.on('error', () => {})
      if (input === undefined) child.stdin.end()
      else writeInput(child, input)
    })
  }

  /**
   * 把内容写进子进程 stdin；检测到 mid-content 故障点时故意只写一半就退。
   * 「只写一半」是最难处理的一种半截：对端读到的是合法 JSON 的前缀，
   * 除了「我们不认它」之外没有别的办法 —— 所以这一批必须在 ref 之外，
   * 死了就跟没发生过一样。
   */
  function writeInput(child, input) {
    const fault = process.env.HUB_JOURNAL_FAULT === 'mid-content' ? process.env.HUB_JOURNAL_FAULT_SCOPE : null
    if (fault && fault === 'batch' && input.length > 4) {
      child.stdin.write(input.slice(0, Math.floor(input.length / 2)))
      faultPoint('mid-content') // 走不到下一行：这里 process.exit
    }
    child.stdin.end(input)
  }

  // -------------------------------------------------------------------------
  // 仓 + 对象格式
  // -------------------------------------------------------------------------

  async function ensureObjectFormat() {
    if (state.objectFormat) return state.objectFormat
    const probe = await run(['rev-parse', '--show-object-format'], { allowExit: [1, 128] })
    if (probe.code !== 0) {
      throw hubError('NOT_INITIALIZED', `这里还不是一个 git 仓：${dir}`, { repoDir: dir })
    }
    state.objectFormat = probe.stdout.trim() === 'sha256' ? 'sha256' : 'sha1'
    state.zero = zeroOid(state.objectFormat)
    return state.objectFormat
  }

  /**
   * 确认（必要时创建）一个裸仓。
   * 为什么不接受普通仓：普通仓有工作区，工作区里 `git status` 一跑就可能因为脏文件
   * 影响我们对别的命令的判断；而且普通仓的 HEAD/索引是跟人共用的，我们每批还要换索引文件，
   * 混在一起迟早互相踩。这个日志也不需要人看 diff —— 用 `git show` 一样看。
   */
  async function ensureRepo() {
    await ensureTmp()
    let probe = await run(['rev-parse', '--show-object-format'], { allowExit: [1, 128] })
    if (probe.code !== 0) {
      await fsp.mkdir(dir, { recursive: true })
      // 目录里已经有一个普通仓的 .git → 说明有人指错了地方，宁可停下
      if (fs.existsSync(path.join(dir, '.git'))) {
        throw hubError('NOT_BARE', `${dir} 看起来是一个普通仓的工作区，不是裸仓`, { repoDir: dir })
      }
      await run(['init', '--bare', '--quiet', dir])
      probe = await run(['rev-parse', '--show-object-format'])
    }
    state.objectFormat = probe.stdout.trim() === 'sha256' ? 'sha256' : 'sha1'
    state.zero = zeroOid(state.objectFormat)
    return state.objectFormat
  }

  /** @returns {Promise<string|null>} ref 指向的提交，不存在返回 null */
  async function revParse() {
    const res = await run(['rev-parse', '--verify', '--quiet', ref], { allowExit: [1, 128] })
    if (res.code !== 0) return null
    const oid = res.stdout.trim()
    return /^[0-9a-f]{40,64}$/.test(oid) ? oid : null
  }

  /** 某个提交里有没有这个路径（用 cat-file -e：退出码 0 = 有，128 = 没） */
  async function pathExistsAt(commit, filePath) {
    const res = await run(['cat-file', '-e', `${commit}:${filePath}`], { allowExit: [1, 128] })
    return res.code === 0
  }

  // -------------------------------------------------------------------------
  // 锁
  // -------------------------------------------------------------------------

  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (e) {
      // EPERM = 进程在，只是没权限给它发信号
      return e.code === 'EPERM'
    }
  }

  async function inspectLock(lockPath) {
    let raw = ''
    try {
      raw = await fsp.readFile(lockPath, 'utf8')
    } catch (e) {
      if (e.code === 'ENOENT') return { alive: false, holder: null, reason: 'vanished' }
      throw hubError('LOCK_FAILED', `读不了锁文件：${e.message}`, { lockPath })
    }
    let holder = null
    try {
      holder = JSON.parse(raw)
    } catch {
      holder = null
    }
    if (holder && Number.isInteger(Number(holder.pid)) && Number(holder.pid) > 0) {
      const pid = Number(holder.pid)
      if (pid === process.pid) return { alive: true, holder, reason: 'self' }
      if (pidAlive(pid)) return { alive: true, holder, reason: 'pid-alive' }
      return { alive: false, holder, reason: 'pid-dead' }
    }
    // 内容读不懂（写了一半就崩了）：只能按时间判
    const st = await fsp.stat(lockPath)
    const age = Date.now() - st.mtimeMs
    return { alive: age < lockTtlMs, holder: null, reason: `unreadable(age=${Math.round(age / 1000)}s)` }
  }

  async function acquireLock() {
    if (state.lock) return state.lock
    const lockPath = path.join(dir, LOCK_FILE)
    for (let attempt = 0; attempt < 4; attempt++) {
      const mine = { pid: process.pid, at: new Date().toISOString(), token: randomUUID() }
      let fd = null
      try {
        // wx = O_CREAT|O_EXCL：只有这一下是原子的，抢锁全靠它
        fd = await fsp.open(lockPath, 'wx')
      } catch (e) {
        if (e.code !== 'EEXIST') throw hubError('LOCK_FAILED', `建锁失败：${e.message}`, { lockPath })
        const verdict = await inspectLock(lockPath)
        if (verdict.alive) {
          throw hubError('LOCKED', `这个卷上已经有写者（pid ${verdict.holder?.pid ?? '?'}，${verdict.holder?.at ?? '时间不明'}）`, {
            lockPath,
            holder: verdict.holder,
            reason: verdict.reason,
          })
        }
        // 陈旧锁：回收。可能和别人同时回收 —— 那就下一轮抢，谁先拿到谁写
        await fsp.rm(lockPath, { force: true })
        continue
      }
      try {
        await fd.writeFile(JSON.stringify(mine))
      } finally {
        await fd.close()
      }
      state.lock = { ...mine, path: lockPath }
      const lock = state.lock
      registerCleanup(() => removeLockIfMineSync(lock))
      return state.lock
    }
    throw hubError('LOCKED', '连抢 4 次都没拿到锁（可能有人在反复回收这把锁）', { lockPath })
  }

  function removeLockIfMineSync(lock) {
    try {
      const current = JSON.parse(fs.readFileSync(lock.path, 'utf8'))
      if (current.token !== lock.token) return false // 锁已经被别人重建了，绝不能删
      fs.rmSync(lock.path, { force: true })
      return true
    } catch {
      return false
    }
  }

  async function release() {
    const lock = state.lock
    if (!lock) return { released: false }
    state.lock = null
    return { released: removeLockIfMineSync(lock) }
  }

  /**
   * 锁此刻的状态（health 用，不改任何东西）。
   * 注意它跟「我持没持锁」是两件事：这里回答的是「这个卷现在能不能写」。
   */
  async function lockStatus() {
    if (state.lock) {
      return { locked: true, mine: true, holder: { pid: state.lock.pid, at: state.lock.at }, reason: 'self' }
    }
    const lockPath = path.join(dir, LOCK_FILE)
    if (!fs.existsSync(lockPath)) return { locked: false, mine: false, holder: null, reason: 'absent' }
    try {
      const verdict = await inspectLock(lockPath)
      return { locked: verdict.alive, mine: false, holder: verdict.holder, reason: verdict.reason }
    } catch (e) {
      return { locked: true, mine: false, holder: null, reason: e.code || 'error' }
    }
  }

  // -------------------------------------------------------------------------
  // 提交
  // -------------------------------------------------------------------------

  async function nextIndexFile() {
    state.indexSeq += 1
    // 每批一个独立索引文件：两个人同时写也不会互相把对方的暂存区搅了。
    // 用完就删，不留「上次写到一半」的残留（有残留的话 read-tree 会把它当基线，直接串味）
    const p = path.join(state.tmpRoot, `index-${process.pid}-${state.indexSeq}`)
    return p
  }

  async function hashObject(content) {
    const res = await run(['hash-object', '-w', '--stdin'], { input: content })
    const oid = res.stdout.trim()
    if (!/^[0-9a-f]{40,64}$/.test(oid)) {
      throw hubError('GIT_FAILED', 'hash-object 没给出对象 id', { stdout: res.stdout.slice(0, 200) })
    }
    return oid
  }

  function dateEnv(iso) {
    const t = typeof iso === 'string' && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toISOString() : new Date().toISOString()
    // 时间进提交：让 `git log` 能直接看出这一批是什么时候落的（但不是判据）
    return { GIT_AUTHOR_DATE: t, GIT_COMMITTER_DATE: t }
  }

  /**
   * 造一个提交，**不改 ref**。
   * 拆成「造提交」和「推 ref」两半，是因为崩溃点正好在这两者之间：
   * 造完没推 = 一段没人引用的垃圾对象（下次 gc 会收），日志完全没变；
   * 推成功 = 这一批生效。中间没有第三种状态，这是这套设计最要紧的性质。
   * @param {{base: string|null, files: {path: string, content: string}[], message: string, at: string}} p
   */
  async function buildCommit({ base, files, message, at }) {
    const indexPath = await nextIndexFile()
    try {
      if (base) await run(['read-tree', base], { extraEnv: { GIT_INDEX_FILE: indexPath } })
      for (const f of files) {
        const oid = await hashObject(f.content)
        await run(['update-index', '--add', '--cacheinfo', `100644,${oid},${f.path}`], {
          extraEnv: { GIT_INDEX_FILE: indexPath },
        })
      }
      const tree = (await run(['write-tree'], { extraEnv: { GIT_INDEX_FILE: indexPath } })).stdout.trim()
      const args = ['commit-tree', tree]
      if (base) args.push('-p', base)
      args.push('-m', message)
      const commit = (await run(args, { extraEnv: dateEnv(at) })).stdout.trim()
      if (!/^[0-9a-f]{40,64}$/.test(commit)) {
        throw hubError('GIT_FAILED', 'commit-tree 没给出提交 id', { stdout: commit.slice(0, 200) })
      }
      return { tree, commit }
    } finally {
      await fsp.rm(indexPath, { force: true }).catch(() => {})
    }
  }

  async function ensureSchema() {
    const head = await revParse()
    if (head && (await pathExistsAt(head, SCHEMA_PATH))) return head
    const content = JSON.stringify(SCHEMA, null, 2) + '\n'
    const built = await buildCommit({
      base: head,
      files: [{ path: SCHEMA_PATH, content }],
      message: head ? 'hub: 补写 schema.json' : 'hub: genesis（schema.json）',
      at: new Date().toISOString(),
    })
    // 这里也用 CAS：如果另一个进程刚好同时初始化了，我们认输但不报错 ——
    // 两种结局（schema 在 / 我写的是同一个内容）对调用方是一样的
    const res = await run(['update-ref', ref, built.commit, head || state.zero], { allowExit: [1, 128] })
    if (res.code !== 0) {
      const now = await revParse()
      if (now && (await pathExistsAt(now, SCHEMA_PATH))) return now
      throw hubError('GIT_FAILED', '写 schema 失败', { stderr: res.stderr.slice(0, 2000), head: now })
    }
    return built.commit
  }

  // -------------------------------------------------------------------------
  // 读
  // -------------------------------------------------------------------------

  function journalPath(seq) {
    return `${JOURNAL_DIR}/${String(seq).padStart(16, '0')}.jsonl`
  }

  /** 一个批次文件里的最后一条事件的 seq（文件坏了要报，不许当成 0 继续写） */
  async function lastSeqInBatch(commit, filePath) {
    const res = await run(['cat-file', 'blob', `${commit}:${filePath}`])
    const lines = res.stdout.split('\n').filter((l) => l.trim() !== '')
    if (lines.length === 0) throw hubError('CORRUPT_JOURNAL', `${filePath} 是空的`, { file: filePath })
    let last
    try {
      last = JSON.parse(lines[lines.length - 1])
    } catch (e) {
      throw hubError('CORRUPT_JOURNAL', `${filePath} 最后一行不是 JSON：${e.message}`, { file: filePath })
    }
    if (!Number.isInteger(last?.seq) || last.seq < 1) {
      throw hubError('CORRUPT_JOURNAL', `${filePath} 最后一条没有合法的 seq`, { file: filePath, last })
    }
    return last.seq
  }

  /**
   * @returns {Promise<{head: string, lastSeq: number, files: string[]}>}
   *   ref 不存在时 head 是全零 OID、lastSeq 0、files []（不是抛错 —— 「还没开始」是正常状态）
   */
  async function readHead() {
    await ensureObjectFormat()
    const head = await revParse()
    if (!head) return { head: state.zero, lastSeq: 0, files: [] }
    const out = await run(['ls-tree', '-r', '--name-only', head])
    const files = out.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    const batches = files.filter((f) => BATCH_RE.test(f))
    let lastSeq = 0
    if (batches.length) {
      // 文件名是定宽补零的，字典序最大就是序号最大
      lastSeq = await lastSeqInBatch(head, batches[batches.length - 1])
    }
    return { head, lastSeq, files }
  }

  async function readRef() {
    await ensureObjectFormat()
    return (await revParse()) || state.zero
  }

  // Pin every batch read to one Git commit so a writer can advance the ref
  // without changing the history observed by an in-flight reader.
  async function readEvents() {
    const head = await readHead()
    const batches = head.files.filter((f) => BATCH_RE.test(f)).sort()
    const events = []
    for (const file of batches) {
      const res = await run(['cat-file', 'blob', `${head.head}:${file}`])
      for (const line of res.stdout.split('\n')) {
        if (line.trim() === '') continue
        try {
          events.push(JSON.parse(line))
        } catch (e) {
          throw hubError('CORRUPT_JOURNAL', `${file} 里有一行不是 JSON：${e.message}`, { file })
        }
      }
    }
    for (let i = 0; i < events.length; i++) {
      // 断号 = 有人动过历史。宁可读不出来，也不能把半份历史当完整历史用来做决定
      if (events[i].seq !== i + 1) {
        throw hubError('JOURNAL_GAP', `第 ${i + 1} 条事件的 seq 是 ${events[i].seq}，历史断号`, {
          index: i,
          seq: events[i].seq,
        })
      }
    }
    return { head: head.head, ref, files: batches, events }
  }

  /** Fold the authority state from the verified history, without cache files. */
  async function readSnapshot() {
    const { head, files, events } = await readEvents()
    const snap = apply(emptySnapshot(), events)
    return { ...snap, head, ref, files }
  }

  // -------------------------------------------------------------------------
  // 写
  // -------------------------------------------------------------------------

  function normalizeBatch(events) {
    if (!Array.isArray(events) || events.length === 0) {
      throw hubError('INVALID_BATCH', '一个批次至少要有一条事件（空批次没有意义，而且会白推一次 ref）')
    }
    const out = []
    const seen = new Set()
    for (const raw of events) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw hubError('INVALID_BATCH', '事件必须是一个对象', { got: typeof raw })
      }
      if (Number(raw.v) !== 1) throw hubError('INVALID_BATCH', `不认识的格式版本 v=${raw.v}`, { id: raw.id })
      const seq = Number(raw.seq)
      if (!Number.isInteger(seq) || seq < 1) throw hubError('INVALID_BATCH', `seq 必须是正整数：${raw.seq}`)
      if (out.length > 0 && seq !== out[out.length - 1].seq + 1) {
        throw hubError('SEQ_NOT_MONOTONIC', `批内 seq 必须连续：...${out[out.length - 1].seq} → ${seq}`, { seq })
      }
      const id = String(raw.id || '')
      if (!id) throw hubError('INVALID_BATCH', '事件缺 id')
      if (seen.has(id)) throw hubError('DUPLICATE_EVENT_ID', `同一批里 id 重复：${id}`, { id })
      seen.add(id)
      const type = String(raw.type || '')
      if (!type) throw hubError('INVALID_BATCH', `事件 ${id} 缺 type`)
      const actor = String(raw.actor || '')
      if (!actor) throw hubError('INVALID_BATCH', `事件 ${id} 缺 actor（日志里必须看得出是谁下的令）`)
      const acceptedAt = String(raw.acceptedAt || '')
      if (Number.isNaN(Date.parse(acceptedAt))) {
        throw hubError('INVALID_BATCH', `事件 ${id} 的 acceptedAt 不是能解析的时间：${acceptedAt}`)
      }
      const entityId = String(raw.entityId || '')
      if (!entityId) throw hubError('INVALID_BATCH', `事件 ${id} 缺 entityId`)
      if (!raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) {
        throw hubError('INVALID_BATCH', `事件 ${id} 的 data 必须是对象`)
      }
      // 逐字段重建：一是不让调用方塞进来的奇怪字段混进日志（只追加的东西改不了），
      // 二是键序固定，写出来的文件对人和对 diff 都好看
      out.push({
        v: 1,
        seq,
        id,
        type,
        actor,
        requestKey: String(raw.requestKey || ''),
        acceptedAt,
        entityId,
        data: raw.data,
      })
    }
    return out
  }

  /**
   * 追加一批事实。**成功由 update-ref 的退出码说了算**，别的一概不算。
   * @param {{expectedHead: string, events: Object[]}} p
   * @returns {Promise<{head: string, lastSeq: number, path: string}>}
   */
  async function appendBatch({ expectedHead, events } = {}) {
    if (!state.lock) {
      // 没锁就写 = 「同一秒有两个进程在写同一个卷」的开头，宁可拒绝
      throw hubError('LOCK_REQUIRED', 'appendBatch 之前必须先 init() 拿到写锁')
    }
    await ensureObjectFormat()
    if (typeof expectedHead !== 'string' || !/^[0-9a-f]{40,64}$/.test(expectedHead)) {
      throw hubError('MISSING_EXPECTED_HEAD', 'appendBatch 必须给 expectedHead（没它就是无保护的写，并发时会静默丢数据）')
    }
    const list = normalizeBatch(events)

    const current = await readHead()
    // 序号必须接着当前 head 的最后一条往下写。这一条和 CAS 是两件事：
    // CAS 管「我读到的世界还是不是现在这个世界」，序号管「这一批能不能接上去」。
    // 两者都过了才写；只靠 CAS 的话，一个算错 seq 的调用方会在并发里第一次就写歪。
    if (list[0].seq !== current.lastSeq + 1) {
      throw hubError('EXPECTED_SEQ', `批次的 seq 应该从 ${current.lastSeq + 1} 开始，给的是 ${list[0].seq}`, {
        expectedSeq: current.lastSeq + 1,
        got: list[0].seq,
      })
    }
    const batchPath = journalPath(list[0].seq)
    if (current.files.includes(batchPath)) {
      // 同一段序号已经存在 = 有人重放了同一批。绝不覆盖（覆盖就是改历史）
      throw hubError('BATCH_EXISTS', `${batchPath} 已经存在，不许覆盖`, { path: batchPath })
    }

    const content = list.map((e) => canonicalJson(e)).join('\n') + '\n'
    const at = list[0].acceptedAt
    const base = expectedHead === state.zero ? null : expectedHead

    if (process.env.HUB_JOURNAL_FAULT_SCOPE === 'batch') faultPoint('before-write')
    const built = await buildCommit({
      base,
      files: [{ path: batchPath, content }],
      message: `hub: ${list.length} 条事实 #${list[0].seq}${list.length > 1 ? '..' + list[list.length - 1].seq : ''} ${list.map((e) => e.type).join(',')}`.slice(0, 200),
      at,
    })
    faultPoint('before-ref')

    const upd = await run(['update-ref', ref, built.commit, expectedHead], { allowExit: [1, 128] })
    if (upd.code !== 0) {
      // 先别急着说 CAS —— 万一是别的错。重新读一次 head：它变了就是别人抢在前头
      const now = await revParse()
      if ((now || state.zero) !== expectedHead) {
        throw hubError('CAS_CONFLICT', '别人先写了一步：expectedHead 已经不是当前 head', {
          expectedHead,
          actualHead: now || state.zero,
        })
      }
      throw hubError('GIT_FAILED', 'update-ref 失败，而且 ref 没动过', {
        stderr: upd.stderr.slice(0, 2000),
        commit: built.commit,
      })
    }
    faultPoint('after-ref')

    await selfCheck({ commit: built.commit, file: batchPath, list })
    return { head: built.commit, lastSeq: list[list.length - 1].seq, path: batchPath }
  }

  /**
   * 写后自检：从 ref 上把刚写的那一批读回来，逐条解析、核 seq/id。
   * 这一步**不负责判成败**（成败在 update-ref 那一下就定了），它抓的是另一类问题：
   * 对象写进去了但内容不是我以为的那样（磁盘坏了、有人手改过 loose object、filter 搞了事）。
   * 这类问题不会让写失败，只会让日志悄悄变成别的东西 —— 最坏的一种坏。
   */
  async function selfCheck({ commit, file, list }) {
    let text
    try {
      text = (await run(['cat-file', 'blob', `${commit}:${file}`])).stdout
    } catch (e) {
      throw hubError('SELFCHECK_FAILED', `写完读不回来：${file}`, { file, cause: e.message })
    }
    const lines = text.split('\n')
    if (lines[lines.length - 1] !== '') {
      throw hubError('SELFCHECK_FAILED', `${file} 末尾没有换行（可能被截断了）`, { file })
    }
    lines.pop()
    if (lines.length !== list.length) {
      throw hubError('SELFCHECK_FAILED', `${file} 应该有 ${list.length} 条，读回来 ${lines.length} 条`, { file })
    }
    let prev = null
    lines.forEach((line, i) => {
      let ev
      try {
        ev = JSON.parse(line)
      } catch (e) {
        throw hubError('SELFCHECK_FAILED', `${file} 第 ${i + 1} 行不是 JSON：${e.message}`, { file })
      }
      if (ev.seq !== list[i].seq || ev.id !== list[i].id) {
        throw hubError('SELFCHECK_FAILED', `${file} 第 ${i + 1} 行和写进去的对不上`, { file, expected: list[i].id, got: ev.id })
      }
      if (prev !== null && ev.seq !== prev + 1) {
        throw hubError('SELFCHECK_FAILED', `${file} 第 ${i + 1} 行 seq 断号`, { file })
      }
      prev = ev.seq
    })
  }

  // -------------------------------------------------------------------------

  /**
   * 初始化：建仓（如需要）→ 抢锁 → 保证 schema 在 → 回当前 head。
   * 幂等：已经初始化过的仓再调一次只是拿锁 + 读一遍。
   */
  async function init() {
    await ensureRepo()
    await acquireLock()
    await ensureSchema()
    const head = await readHead()
    return { repoDir: dir, ref, head: head.head, lastSeq: head.lastSeq, files: head.files, objectFormat: state.objectFormat }
  }

  /** 同步可读的静态信息（不碰 git）。 */
  function info() {
    return { repoDir: dir, ref, objectFormat: state.objectFormat, zero: state.zero, lockPath: path.join(dir, LOCK_FILE) }
  }

  return { init, readRef, readHead, readEvents, readSnapshot, appendBatch, release, lockStatus, info, ref, repoDir: dir, journalPath }
}

export { REF_DEFAULT, SCHEMA_PATH, JOURNAL_DIR, LOCK_FILE }
// 让 `import { isHubError }` 的调用方也能从这里拿到（journal 的错误码最常用）
export { hubError, isHubError }
