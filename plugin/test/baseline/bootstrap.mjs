/**
 * test/baseline/bootstrap.mjs —— R0 基线沙箱（架构落地手册 §2 R0）
 * ============================================================================
 * 把 index.js 放进一个「假宿主」里跑一次 apply(ctx)，只记录它注册了什么：
 * 工具名 / 描述全文 / JSON Schema / 输出形状，以及各车道（desktop·wake·door·qq）的暴露矩阵。
 *
 * 隔离四件事：
 *   ① 家目录：临时 root 当 HOME / DSH_HOME / WORLD_EYE_HOME —— 真配置真记忆一个字节不读；
 *   ② 效果：ctx.effect 只记录不执行；ctx.inject 只记录不回调 —— 不联网、不起子进程、不挂定时器；
 *   ③ 车道：四种环境各跑一个独立进程，环境变量不互相串；
 *   ④ 收尾：dispose() 删掉临时 root，不留半个 state 文件。
 *
 * ⚠️ 这份沙箱只做「捕获注册」；真实 effect / 网络 / 子进程要在隔离用户或虚拟机里另跑一轮
 *    （手册 §2 最后一段）。捕获不到的记 NOT_CAPTURED，不算通过。
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PLUGIN_DIR = dirname(dirname(HERE))

/** 四条车道。值就是 index.js 开头判定 isChildSession / isDoorRound / isQqLane 的那几个环境变量。 */
export const LANES = {
  desktop: { env: {}, doorCwd: false },
  wake: { env: { DSH_WORLD_EYE_WAKE: 'wake' }, doorCwd: false },
  door: { env: { DSH_WORLD_EYE_WAKE: 'door' }, doorCwd: true },
  qq: { env: { DSH_WORLD_EYE_WAKE: 'door', WORLD_EYE_DOOR_CHANNEL: 'qq' }, doorCwd: true },
}

const ENV_KEYS = [
  'HOME', 'DSH_HOME', 'WORLD_EYE_HOME', 'DSH_WORLD_EYE_WAKE', 'WORLD_EYE_DOOR_CHANNEL',
  'DSH_WORLD_EYE_SESSION_ID', 'DSH_WORLD_EYE_SESSION_FILE',
]

/**
 * 起一个沙箱。构造后 process.env / cwd 已经被换到临时目录 —— 必须在 import index.js 之前调。
 * @param {{ lane?: keyof LANES, config?: object, tempRoot?: string }} opts
 */
export function makeSandbox({ lane = 'desktop', config, tempRoot = tmpdir() } = {}) {
  const spec = LANES[lane]
  if (!spec) throw new Error(`不认识的车道：${lane}（有：${Object.keys(LANES).join(' / ')}）`)

  /* ⚠️ macOS：tmpdir() 是 /var/folders/…，但 chdir 之后 process.cwd() 会解析成
   * /private/var/folders/…。index.js 判车道用的是 `cwd === doorDir`（字符串相等），
   * 这一层软链会让 door/qq 两条车道**判不进去** —— 2026-11-23 18:0x 第一次跑 R0
   * 就是 43/45，缺的正是只在 QQ 车道注册的 eye_standby / eye_qq_handover。
   * 先把 tmpdir 解析成真路径再建沙箱，两边就用同一个字符串。 */
  const root = mkdtempSync(join(realpathSync(tempRoot), `we-r0-${lane}-`))
  const home = join(root, 'home')
  const worldEye = join(home, '.dsh', 'world-eye')
  const doorDir = join(home, '.dsh', 'world-eye-door')
  mkdirSync(join(worldEye, 'state'), { recursive: true })
  mkdirSync(join(worldEye, 'memory'), { recursive: true })
  mkdirSync(doorDir, { recursive: true })

  /* 最小配置：关掉自动醒来，免得任何代码路径把这一跑当真的作息触发点。
     其余字段由 createWorld 的默认值补齐。 */
  const cfg = { wake: { enabled: false }, ...(config || {}) }
  writeFileSync(join(worldEye, 'config.json'), JSON.stringify(cfg, null, 0), 'utf8')

  const saved = { env: {}, cwd: process.cwd() }
  for (const k of ENV_KEYS) saved.env[k] = process.env[k]
  const savedCwd = saved.cwd

  process.env.HOME = home
  process.env.DSH_HOME = join(home, '.dsh')
  process.env.WORLD_EYE_HOME = worldEye
  for (const [k, v] of Object.entries(spec.env)) process.env[k] = v
  // 车道环境不带的键要清掉，否则父进程的残留会串道
  for (const k of ['DSH_WORLD_EYE_WAKE', 'WORLD_EYE_DOOR_CHANNEL']) {
    if (!(k in spec.env)) delete process.env[k]
  }
  process.chdir(spec.doorCwd ? doorDir : PLUGIN_DIR)

  const captured = {
    lane,
    tools: [],       // ctx.tools.register 收到的 def（原样）
    effects: [],     // ctx.effect 的 label —— 只记录，不执行
    injects: [],     // ctx.inject 的服务名 —— 只记录，不回调
    sections: [],    // systemPrompt.section（只在回调被手动调用时才可能出现）
    logs: [],        // ctx.logger.info 的 [world-eye] 消息
  }

  const fakeCtx = {
    logger: {
      info: (m) => { captured.logs.push(String(m)) },
      warn: (m) => { captured.logs.push(`WARN ${m}`) },
      error: (m) => { captured.logs.push(`ERR ${m}`) },
      debug: () => {},
    },
    tools: {
      register(def) { captured.tools.push(def); return () => {} },
    },
    /* 手册：第一轮只捕获注册、不开真实 effect。返回器不保存，回调不执行。 */
    effect(fn, label) { captured.effects.push(String(label || fn?.name || 'anonymous')); return () => {} },
    inject(deps, _cb) { captured.injects.push({ deps: [...(deps || [])], called: false }); return () => {} },
    systemPrompt: { section(s) { captured.sections.push(s); return () => {} } },
    get() { return undefined },
    on() { return () => {} },
    emit() {},
    slice() { return fakeCtx },
  }

  async function capture() {
    const mod = await import(pathToFileURL(join(PLUGIN_DIR, 'index.js')).href)
    const ret = mod.apply(fakeCtx)
    return { ...captured, worldRoot: ret?.world?.root || null }
  }

  function dispose() {
    try { process.chdir(savedCwd) } catch { /* ignore */ }
    for (const k of ENV_KEYS) {
      if (saved.env[k] === undefined) delete process.env[k]
      else process.env[k] = saved.env[k]
    }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  return { lane, root, home, worldEye, doorDir, ctx: fakeCtx, captured, capture, dispose }
}

/** 把一份捕获结果压成可比较的基线：工具按名字排序，去掉 execute 函数（只留形状）。 */
export function snapshotTools(list) {
  return list
    .map((def) => ({
      name: def.name,
      description: def.description || '',
      descriptionChars: String(def.description || '').length,
      parameters: def.parameters || null,
      paramCount: Object.keys(def.parameters?.properties || {}).length,
      output: def.output ? { schema: def.output.schema, hasRender: typeof def.output.render === 'function' } : null,
      executeArity: typeof def.execute === 'function' ? def.execute.length : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** 源码里声明的工具名（只用来核对 47/47，不作为基线本体）。 */
export function declaredToolNames() {
  /* R2 起工具定义可以住在 kernel/ 和 tools/，声明扫描不能再只看 index.js */
  const names = new Set()
  const scan = (p) => {
    let st
    try { st = statSync(p) } catch { return }
    if (st.isDirectory()) {
      for (const entry of readdirSync(p)) scan(join(p, entry))
      return
    }
    if (!/\.(mjs|js)$/.test(p)) return
    const src = readFileSync(p, 'utf8')
    for (const m of src.matchAll(/name:\s*'(eye_[a-z0-9_]+)'/g)) names.add(m[1])
  }
  for (const p of [join(PLUGIN_DIR, 'index.js'), join(PLUGIN_DIR, 'kernel'), join(PLUGIN_DIR, 'tools')]) scan(p)
  return [...names].sort()
}
