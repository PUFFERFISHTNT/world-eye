/**
 * lib/model-config.mjs —— 醒来 / 门房 各自用哪个模型（2026-10-30 主人要的）
 * ============================================================================
 * 主人原话：「能不能加一个功能世界之眼切换模型的功能，醒来和门房分别切换，读取模型配置页面」
 *          「实时切换立马生效」
 *
 * 真相在这儿：世界之眼醒来/门房起的是 **DSH 自己的内核**（lib/kernel.mjs），
 * 用的是 `world-eye` profile（bundles = dsh-base + dsh-headless），而 dsh-base 里那张
 * `agent-default-model` 卡**写死**了 `deepseek-official / deepseek-flash`。
 * 桌面那一套模型（DeepSeek 官方、火山方舟、HKU Bio8 …）全在 **desktop profile** 的
 * `cordis.patch.yml` 里 —— 那正是设置页「模型」那一页写的地方。
 *
 * 所以这里的做法只有两步，一步都不多：
 *   ① **读模型配置页面**：解析 `~/.dsh/profiles/desktop/cordis.patch.yml`，
 *      把 `llm-deepseek`（provider=deepseek-official）和 `llm-pi-ai` 下所有 provider×model
 *      拉成一张可选项清单，外加 agent-default-model 当前选的是哪个。
 *   ② **给这一轮单独换模型**：dsh 的 `--patch` 是**可重复的**（bin.js 里写着
 *      `--patch a.yml --patch b.yml`），所以在原来那张 headless-overlay.yml 后面再叠一张
 *      只含 `agent-default-model` 的小 overlay 就行 —— 实测 `--dump-config` 能看到覆盖生效。
 *
 * 「实时生效」的口径：醒来和门房**每次都是新 spawn 一个内核进程**，
 * 所以这里每次 spawn 前都重新生成那张小 overlay（不缓存、不看旧文件），
 * 保存那一刻起，**下一轮/下一班**就是新模型；不用重启 DSH、不用重载插件。
 * 已经在跑的那一班改不了（进程都起了），UI 上说清楚这一点。
 * ============================================================================
 */
import { existsSync, readFileSync, readdirSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** 桌面的 profile（设置页「模型」写的就是它） */
export function desktopPatchFile() {
  const explicit = String(process.env.WORLD_EYE_DSH_PROFILE || '').trim()
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  if (explicit) return join(dshHome, 'profiles', explicit, 'cordis.patch.yml')
  return join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
}

const stripQ = (s) => String(s || '').trim().replace(/^['"]|['"]$/g, '')

/* ── 读「模型配置页面」────────────────────────────────────────────────────
 * 不引 YAML 库：这个文件的形状很固定（缩进 2 层 + 列表项），扫描缩进就够，
 * 顺手忽略 description 那种跨行折叠文本（认不得的行跳过即可，不影响结构）。
 * 返回 { ok, file, options[], default, error? }，options 里每条：
 *   { provider, providerLabel, model, modelLabel, label, reasoningEfforts? }
 */
export function readModelPage({ file = desktopPatchFile() } = {}) {
  let text
  try { text = readFileSync(file, 'utf8') } catch (e) {
    return { ok: false, file, options: [], default: null, error: `读不到 ${file}：${e?.message || e}` }
  }
  const lines = text.split('\n')
  const options = []
  let top = null          // 当前顶层条目 id
  let topIndent = 0
  let inProviders = -1    // providers: 所在缩进
  let provider = null     // { id, label }
  let providerIndent = -1
  let inModels = -1       // models: 所在缩进
  let curModel = null     // { model, modelLabel, efforts }
  let effortIndent = -1   // `reasoningEfforts:` 那一行的缩进（-1 = 不在这个块里）
  let def = null          // agent-default-model 的 { provider, model, reasoningEffort }
  let defProvider = ''
  let defModel = ''
  let defEffort = ''

  const flushModel = () => {
    if (!curModel?.model) { curModel = null; return }
    const providerId = provider?.id || (top === 'llm-deepseek' ? 'deepseek-official' : '')
    const providerLabel = provider?.label || (top === 'llm-deepseek' ? 'DeepSeek 官方' : providerId)
    if (providerId) {
      const modelLabel = curModel.modelLabel || curModel.model
      options.push({
        provider: providerId,
        providerLabel,
        model: curModel.model,
        modelLabel,
        label: `${providerLabel} · ${modelLabel}`,
        source: top,
        // 2026-10-30 主人要「设置里能看思考等级，全调 max」：
        // 每个模型支持的档位就写在模型页的 reasoningEfforts 里，照抄给设置页用。
        efforts: Array.isArray(curModel.efforts) ? curModel.efforts : [],
        effortDefault: curModel.effortDefault || '',
      })
    }
    curModel = null
  }

  for (const raw of lines) {
    if (!raw.trim()) continue
    if (/^\s*#/.test(raw)) continue
    const indent = raw.length - raw.trimStart().length
    const line = raw.trim()

    // 顶层列表项：`- id: x`（缩进 0）
    const mTop = line.match(/^-\s*id:\s*(.+)$/)
    if (indent === 0 && mTop) {
      flushModel()
      top = stripQ(mTop[1])
      topIndent = 0
      inProviders = -1; provider = null; providerIndent = -1; inModels = -1
      continue
    }
    if (!top) continue
    if (indent <= topIndent && !mTop) { /* 顶层项的普通键，如 name: */ }

    // providers:
    if (/^providers:\s*$/.test(line) && top === 'llm-pi-ai') {
      flushModel(); inProviders = indent; provider = null; inModels = -1
      continue
    }
    // 某个 provider 名（`hku-bio8:` 这种，带缩进、值空）
    if (inProviders >= 0 && indent > inProviders && !provider) {
      const mProv = line.match(/^([A-Za-z0-9._-]+):\s*$/)
      if (mProv) { provider = { id: mProv[1], label: '' }; providerIndent = indent; continue }
    }
    // providers 下、缩进回到 providerIndent 的同级 → 另一个 provider
    if (inProviders >= 0 && provider && indent === providerIndent) {
      const mProv = line.match(/^([A-Za-z0-9._-]+):\s*$/)
      if (mProv) { flushModel(); provider = { id: mProv[1], label: '' }; inModels = -1; continue }
    }
    // displayName（provider 的显示名）
    if (provider && /^displayName:\s*/.test(line)) {
      provider.label = stripQ(line.replace(/^displayName:\s*/, ''))
      continue
    }
    // models:
    if (/^models:\s*$/.test(line)) {
      flushModel(); inModels = indent
      continue
    }
    // 模型项：`- id: xxx`（在 models 下面）
    if (inModels >= 0 && indent > inModels) {
      const mModel = line.match(/^-\s*id:\s*(.+)$/)
      if (mModel) { flushModel(); curModel = { model: stripQ(mModel[1]), modelLabel: '', efforts: [] }; effortIndent = -1; continue }
      if (curModel) {
        // reasoningEfforts: 块（`off: none` … `max: max`），或 `reasoningEfforts: false`
        const mEff = line.match(/^reasoningEfforts:\s*(.*)$/)
        if (mEff) {
          effortIndent = indent
          curModel.efforts = []
          const v = stripQ(mEff[1])
          if (v && v !== 'false') curModel.efforts.push(v)   // 极少见：单个档位直接写值
          continue
        }
        if (effortIndent >= 0) {
          if (indent > effortIndent) {
            const mKey = line.match(/^([A-Za-z0-9._-]+):\s*(.*)$/)
            if (mKey && mKey[1] !== 'compat') {
              curModel.efforts.push(mKey[1])
              if (mKey[2] && !curModel.effortDefault) curModel.effortDefault = stripQ(mKey[2])
            }
            continue
          }
          effortIndent = -1
        }
        const mName = line.match(/^name:\s*(.+)$/)
        if (mName) { curModel.modelLabel = stripQ(mName[1]); continue }
      }
    }
    // agent-default-model 的 config
    if (top === 'agent-default-model') {
      const mProvider = line.match(/^provider:\s*(.+)$/)
      if (mProvider) { defProvider = stripQ(mProvider[1]); continue }
      const mModel = line.match(/^model:\s*(.+)$/)
      if (mModel) { defModel = stripQ(mModel[1]); continue }
      const mEffort = line.match(/^reasoningEffort:\s*(.+)$/)
      if (mEffort) { defEffort = stripQ(mEffort[1]); continue }
    }
  }
  flushModel()
  if (defProvider && defModel) def = { provider: defProvider, model: defModel, ...(defEffort ? { reasoningEffort: defEffort } : {}) }

  // 去重（同一个 provider+model 可能在两处出现）
  const seen = new Set()
  const uniq = []
  for (const o of options) {
    const k = `${o.provider}/${o.model}`
    if (seen.has(k)) continue
    seen.add(k)
    uniq.push(o)
  }
  return { ok: true, file, options: uniq, default: def, error: '' }
}

/* ── 运行时的思考档位（2026-10-31 18:0x 主人：「候选的模型没法点开思考程度的设置」）
 * 模型页 YAML 只写了 pi-ai provider 手写的 `reasoningEfforts`；DeepSeek 官方那几支
 * 是 **adapter 自带**的档位（off / low / high / max），YAML 里根本没写 → 旧解析
 * 拿到空列表，设置页就把「思考」下拉灰掉了，点都点不开，更别说改。
 * 这里问 DSH 自己的 llm 服务（resolveModelInfo，等同设置页「模型」看到的能力）
 * 拿运行时真档位；llm 不在（headless 子会话 / 宿主没 inject）或某一个拿不到，
 * 就保留模型页 YAML 的结果，绝不因此把页面弄挂。
 * 用完不缓存：设置页每次 GET /models 都重新读，模型页一改这里立刻跟着变。 */
export async function enrichModelOptions(page, llm, { timeoutMs = 2000 } = {}) {
  if (!page?.ok || !Array.isArray(page.options)) return page
  if (!llm || typeof llm.resolveModelInfo !== 'function') return page
  const options = page.options.map((o) => ({ ...o }))
  await Promise.all(options.map(async (o) => {
    let timer = null
    try {
      const guard = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('resolveModelInfo timeout')), timeoutMs)
        timer.unref?.()
      })
      const info = await Promise.race([
        Promise.resolve(llm.resolveModelInfo(o.provider, o.model)),
        guard,
      ])
      const reasoning = info?.reasoning
      if (reasoning && Array.isArray(reasoning.efforts)) {
        const ids = reasoning.efforts.map((e) => String(e?.id || e || '')).filter(Boolean)
        o.efforts = ids
        o.effortSource = 'runtime'
        if (reasoning.defaultEffort) o.effortDefault = String(reasoning.defaultEffort)
      }
      // 运行时没报 reasoning（例如 reasoningEfforts: false）= 没有档位；
      // 但 YAML 里若写了档位就保留 YAML 的，别把本来能选的下拉反而弄灰。
    } catch { /* 这一个拿不到就保留模型页 YAML 的结果 */ }
    finally { if (timer) clearTimeout(timer) }
  }))
  return { ...page, options }
}

/* ── 醒来 / 门房 各自的选择（存在 world-eye 的 config.json）───────────────
 * 形状：config.model = { wake: { provider, model, reasoningEffort? }, door: {...} }
 * 空着 / 缺 = 不覆盖，用 dsh-base 的默认（deepseek-official / deepseek-flash）。
 */
export const MODEL_KINDS = ['wake', 'door', 'qq']
export const KIND_LABEL = { wake: '醒来', door: '门房', qq: 'QQ 聊天' }

export function normalizeSelection(sel) {
  if (!sel) return null
  if (typeof sel === 'string') {
    const [provider, ...rest] = sel.split('/')
    const model = rest.join('/')
    if (!provider || !model) return null
    return { provider: provider.trim(), model: model.trim() }
  }
  if (typeof sel !== 'object') return null
  const provider = String(sel.provider || '').trim()
  const model = String(sel.model || '').trim()
  if (!provider || !model) return null
  const out = { provider, model }
  const effort = String(sel.reasoningEffort || '').trim()
  if (effort) out.reasoningEffort = effort
  return out
}

/** 从 world-eye config 里取某一类（wake/door）的模型选择 */
export function selectionFromConfig(cfg, kind) {
  const block = cfg?.model || {}
  return normalizeSelection(block?.[kind])
}

/* ── 模型候选（2026-10-30 21:40 主人：设置里能删/加 1~3 个，用来降级调用）─────
 * 2026-11-24 00:5x 主人：「上限调成5个」——MAX_MODEL_CANDIDATES 3 → 5。
 * 存法没变：第 1 个存 model.<kind>，第 2..5 个存 model.<kind>Fallbacks（数组）。
 * 存法照着「不改老配置」来：第 1 个仍存 model.wake / model.door（旧配置、工具、
 * 设置页的主选下拉都还认它），第 2、3 个存在 model.wakeFallbacks / doorFallbacks。
 * 对外统一成 candidates 数组，[0] 是主力。
 */
export const MAX_MODEL_CANDIDATES = 5

/** 候选 2/3 的键名 */
export function fallbacksKey(kind) {
  return `${kind}Fallbacks`
}

const selKey = (s) => `${s.provider}/${s.model}/${s.reasoningEffort || ''}`

/** 某一类的完整候选表：[0] 主力，后面按顺序降级；最多 MAX_MODEL_CANDIDATES 个、去重。 */
export function candidateSelections(cfg, kind) {
  const primary = selectionFromConfig(cfg, kind)
  if (!primary) return []
  const raw = cfg?.model?.[fallbacksKey(kind)]
  const out = []
  for (const s of [primary, ...(Array.isArray(raw) ? raw : []).map(normalizeSelection).filter(Boolean)]) {
    if (out.some((x) => selKey(x) === selKey(s))) continue
    out.push(s)
  }
  return out.slice(0, MAX_MODEL_CANDIDATES)
}

/* ── 降级游标：这一轮/这一班轮到了候选表里的第几个 ─────────────────────
 * 存在 state/model-cursor.json（运行时产物，不进 git）。
 * 主力恢复后回到 0；已经在跑的任务继续用自己的渠道，除非失败换档。 */
function cursorFile(home) {
  return join(home, 'state', 'model-cursor.json')
}

export function readModelCursor(home, kind) {
  try {
    const j = JSON.parse(readFileSync(cursorFile(home), 'utf8'))
    return Math.max(0, Number(j?.[kind]) || 0)
  } catch { return 0 }
}

export function writeModelCursor(home, kind, n) {
  let j = {}
  try { j = JSON.parse(readFileSync(cursorFile(home), 'utf8')) || {} } catch { /* 没有就新建 */ }
  j[kind] = Math.max(0, Number(n) || 0)
  j[`${kind}At`] = Date.now()
  try {
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(cursorFile(home), JSON.stringify(j, null, 2), 'utf8')
  } catch { /* 写不进去也不影响这一轮 */ }
  return j[kind]
}

/** 游标上次变动的时间（没有就 0）。用来判断「该不该回头试一次主力」。 */
export function readCursorAt(home, kind) {
  try {
    const j = JSON.parse(readFileSync(cursorFile(home), 'utf8'))
    return Number(j?.[`${kind}At`]) || 0
  } catch { return 0 }
}

// First failure gets one probe on the next fresh session. Only repeated
// failures back off. Payments and credential changes can fix a route at any time.
export const PROBE_BACKOFF_MINUTES = [0, 1, 5, 15]

export function probeBackoffMs(step, failure) {
  const n = Math.max(0, Math.floor(Number(step) || 0))
  const maxIndex = failure === 'quota' || failure === 'credentials' ? 2 : PROBE_BACKOFF_MINUTES.length - 1
  const m = PROBE_BACKOFF_MINUTES[Math.min(n, maxIndex)]
  return m * 60 * 1000
}

export function readModelProbe(home, kind) {
  try {
    const j = JSON.parse(readFileSync(cursorFile(home), 'utf8')) || {}
    const at = Number(j[`${kind}ProbeAt`]) || 0
    const failure = j[`${kind}ProbeFailure`] || ''
    // Allow one new-policy probe for lanes carrying an old schedule of up to a day.
    if (at && !failure) return { at: 1, step: 1, failure: '' }
    return { at, step: Number(j[`${kind}ProbeStep`]) || 0, failure }
  } catch { return { at: 0, step: 0 } }
}

function writeProbe(home, kind, at, step, failure = '') {
  try {
    let j = {}
    try { j = JSON.parse(readFileSync(cursorFile(home), 'utf8')) || {} } catch { /* 新建 */ }
    j[`${kind}ProbeAt`] = Math.max(0, Number(at) || 0)
    j[`${kind}ProbeStep`] = Math.max(0, Number(step) || 0)
    if (failure) j[`${kind}ProbeFailure`] = failure
    else delete j[`${kind}ProbeFailure`]
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(cursorFile(home), JSON.stringify(j, null, 2), 'utf8')
  } catch { /* 写不进去不影响这一轮 */ }
}

/** Record a failed primary attempt, never a failed backup attempt. */
export function noteModelFailure(home, kind, failure = 'transient') {
  try {
    const { step } = readModelProbe(home, kind)
    writeProbe(home, kind, Date.now() + probeBackoffMs(step, failure), step + 1, failure)
  } catch { /* ignore */ }
}

export function resetCursorOnSuccess(home, kind, usedIndex) {
  if (usedIndex !== 0 || readModelCursor(home, kind) !== 0) return
  try {
    writeModelCursor(home, kind, 0)
    writeProbe(home, kind, 0, 0)
  } catch { /* ignore */ }
}

export function maybeProbePrimary(home, kind, list) {
  try {
    if (!Array.isArray(list) || list.length < 2) return
    if (readModelCursor(home, kind) === 0) return
    const { at } = readModelProbe(home, kind)
    if (!at) {
      // A manual move to a backup must be honored for at least one fresh launch.
      writeProbe(home, kind, Date.now() + 60_000, 0, 'manual')
      return
    }
    if (Date.now() >= at) writeModelCursor(home, kind, 0)   // 到点了：这一班回主力试一次
  } catch { /* 回探失败不影响这一轮 */ }
}


/* ── 手动挪指针（2026-11-30 14:5x 主人：控制台要能切换指针）──────────────
 * 主人原话：「模型配置页面的控制台要能切换模型指针强制定当前模型」
 *          「切换指针回到主力或者指针切到备选…不是强制一直是那个模型，还是会报错顺延」。
 * 所以这里只做一件事：把游标挪到指定候选。**不钉死** —— 门房/QQ 下一班就从它起，
 * 起不来照样走 nextModelCursor 顺延；回探排期也一起清零，免得刚挪完又被旧排期拉回主力。 */
export function clearModelProbe(home, kind) {
  try { writeProbe(home, kind, 0, 0) } catch { /* ignore */ }
}

export function setModelPointer(home, kind, n) {
  const cfg = readWorldConfig(home)
  const list = candidateSelections(cfg, kind)
  if (!list.length) return { index: 0, selection: selectionFromConfig(cfg, kind), overlay: null, candidates: [] }
  const idx = Math.min(Math.max(0, Math.floor(Number(n) || 0)), list.length - 1)
  writeModelCursor(home, kind, idx)
  clearModelProbe(home, kind)
  const sel = list[idx]
  const f = writeModelOverlay(home, kind, sel)
  return { index: idx, selection: sel, overlay: f, candidates: list }
}

/** 失败一轮后往后挪一格 —— **环形**，走到末端回到主力（不是停在最后一个）。
 *  2026-11-06 14:2x 修的坑：原来是 Math.min(cur + 1, 最后一个)，只要最后一个候选坏了
 *  （那天候选 2「天数 V4.1」的反向隧道对面已经死），就永远粘在它上面 —— 每一班都在
 *  10~38 秒里 TRANSPORT 秒退，主力的 deepseek 再也没被轮到过，主人看到的就是
 *  「在岸会话起不来」。换了这里：死一班换下一个、头尾相接；哪天主力恢复，
 *  只要有一班正常收工（code=0）那条路又会把游标压回 0。 */
export function nextModelCursor(home, kind, length) {
  const n = Math.max(0, Number(length) || 0)
  if (n <= 1) return 0
  const cur = Math.min(readModelCursor(home, kind), n - 1)
  return (cur + 1) % n
}

/** 这一轮/这一班实际会用的那个模型（cursor 越界就压到最后一个）。 */
export function selectionForRun(home, kind, cfg, { probe = true } = {}) {
  const list = candidateSelections(cfg, kind)
  if (!list.length) return { selection: selectionFromConfig(cfg, kind), candidates: [], index: 0 }
  if (probe) maybeProbePrimary(home, kind, list)
  const index = Math.min(readModelCursor(home, kind), list.length - 1)
  return { selection: list[index], candidates: list, index }
}

export function describeSelection(sel) {
  if (!sel) return '跟内核默认（deepseek-official / deepseek-flash）'
  return `${sel.provider} / ${sel.model}${sel.reasoningEffort ? `（思考 ${sel.reasoningEffort}）` : ''}`
}

/* ── provider 的定义必须一起带过去（2026-10-30 12:5x 实测踩到的坑）─────────
 * 只写 `provider: aliyun-token-plan` 是不够的：world-eye 这个内核 profile 只
 * bundle 了 dsh-base + dsh-headless，`llm-pi-ai` 是**空配置**挂进来的 ——
 * 桌面那份 provider 名单（阿里百炼 / 火山 / HKU）在 desktop profile 的
 * cordis.patch.yml 里，不在内核里。于是模型解析时找不到适配器，内核秒退：
 *
 *     dsh: NO_ADAPTER: no adapter registered for provider "aliyun-token-plan"
 *
 * 表现：醒来 12:05 / 12:21 / 12:40 连续三轮 exit=1、花费 ¥0；门房每一班
 * 都只有 73 字节日志、接单后立刻「这一班结束 exit=1」，飞书那边只看到收到回执、
 * 永远等不到回复。
 *
 * 所以这里从桌面那份名单里把选中 provider 的整块定义抠出来，一起写进 overlay
 * （键名、api、baseURL、apiKeyEnv、models 全部照抄，不做二次解释）。
 */
/** 把桌面模型页里 `llm-pi-ai` 的 providers 块拆成一个个 provider：
 *  返回 { keyIndent, entries: [{ name, lines }] }；lines 已把 provider 名对齐到第 0 列，
 *  子键相对缩进 2 —— 调用方按自己的目标缩进加前缀即可。 */
function piAiProviderEntries(file = desktopPatchFile()) {
  let lines
  try { lines = readFileSync(file, 'utf8').split('\n') } catch { return null }
  const ind = (l) => l.length - l.trimStart().length
  // ① 找 `- id: llm-pi-ai` 这一块（到下一个顶层 `- id:` 为止）
  let start = -1
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    if (/^-\s*id:\s*/.test(lines[i])) {
      if (start >= 0) { end = i; break }
      if (/^-\s*id:\s*['"]?llm-pi-ai['"]?\s*$/.test(lines[i])) start = i
    }
  }
  if (start < 0) return null
  // ② 块里的 `providers:`
  let provLine = -1
  for (let i = start; i < end; i++) {
    if (/^\s*providers:\s*$/.test(lines[i])) { provLine = i; break }
  }
  if (provLine < 0) return null
  const provIndent = ind(lines[provLine])
  const keyIndent = provIndent + 2
  // ③ providers 的直接子键就是 provider 名；每个块到下一个同级键为止
  const entries = []
  let cur = null
  for (let i = provLine + 1; i < end; i++) {
    const l = lines[i]
    if (!l.trim()) continue
    const d = ind(l)
    if (d <= provIndent) break
    if (d === keyIndent) {
      const m = l.trim().match(/^([A-Za-z0-9._-]+):\s*$/)
      if (m) { cur = { name: m[1], rows: [] }; entries.push(cur); continue }
    }
    if (cur) cur.rows.push(l)
  }
  return {
    provIndent,
    keyIndent,
    entries: entries.map((e) => ({
      name: e.name,
      lines: [`${e.name}:`, ...e.rows.map((l) => l.slice(keyIndent))],
    })),
  }
}

/** 单个 provider 的整块定义（provider 名在第 0 列，子键相对缩进 2） */
export function providerDefLines(providerId, { file = desktopPatchFile() } = {}) {
  const want = String(providerId || '').trim()
  if (!want) return null
  const box = piAiProviderEntries(file)
  const hit = box?.entries.find((e) => e.name === want)
  return hit ? hit.lines : null
}

/** 整份 provider 名单（headless-overlay.yml 的 llm-pi-ai 段）。
 *  ⚠️ 2026-10-30 13:1x：以前这份名单是**手工**补进 headless-overlay.yml 的，
 *  可 ensureOverlay() 每一轮醒来都会把那个文件整份重写 —— 手补的名单当场被冲掉，
 *  下一次醒来/门房又 `NO_ADAPTER` 秒退。现在改成每次生成时从桌面模型页重抄：
 *  设置页加了新 provider，醒来这边下一轮就自动有。 */
export function providerListOverlayBlock({ file = desktopPatchFile() } = {}) {
  const box = piAiProviderEntries(file)
  if (!box || !box.entries.length) return []
  const out = [
    '# 模型 provider 名单：从桌面模型页（DSH 设置 →「模型」）自动抄过来，每轮重写，别手改。',
    '# 不抄这一段，切到阿里百炼/火山/HKU 时内核会 NO_ADAPTER 秒退（2026-10-30 事故）。',
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    '    providers:',
  ]
  for (const e of box.entries) for (const l of e.lines) out.push(`      ${l}`)
  out.push('')
  return out
}

/** 保存前先验一遍：模型页里有没有这个选项、provider 定义能不能抄到。
 *  没有就别写进 config —— 写了也是下一轮醒来/下一班门房秒退的定时炸弹。
 *  page 可传入 enrichModelOptions() 处理过的那一份（带运行时思考档位）；
 *  不传就现读模型页 YAML。 */
export function checkSelection(sel, { file = desktopPatchFile(), page = null } = {}) {
  const s = normalizeSelection(sel)
  if (!s) return { ok: false, error: '需要 provider + model' }
  const p = Array.isArray(page?.options) ? page : readModelPage({ file })
  const hit = p.ok ? p.options.find((o) => o.provider === s.provider && o.model === s.model) : null
  if (p.ok && p.options.length && !hit) {
    return { ok: false, error: `桌面模型页里没有 ${s.provider} / ${s.model} —— 先在 DSH 设置页「模型」里加上，或换一个` }
  }
  if (s.provider !== 'deepseek-official' && !providerDefLines(s.provider, { file })) {
    return { ok: false, error: `找不到 provider「${s.provider}」的定义，内核会 NO_ADAPTER 起不来 —— 这个选项先别用（桌面模型页里补上它的 provider 配置再切）` }
  }
  // 2026-10-30 主人：「设置里面加一个配置看模型思考等级，都调成 max」。
  // 档位以模型页 + 运行时（DSH 设置页同一份能力）为准，写一个它不支持的档位会在上游 400。
  if (s.reasoningEffort) {
    const efforts = Array.isArray(hit?.efforts) ? hit.efforts : []
    if (efforts.length && !efforts.includes(s.reasoningEffort)) {
      return { ok: false, error: `${s.model} 不支持思考档位「${s.reasoningEffort}」—— 可选：${efforts.join(' / ')}` }
    }
    if (!efforts.length) {
      return { ok: false, error: `模型页和运行时都没报 ${s.model} 的思考档位，先别给它指定思考程度` }
    }
  }
  return { ok: true, option: hit || null }
}

/* ── 生成那一张小 overlay（每次 spawn 前重写）─────────────────────────────
 * 路径放 state/ 下（运行时产物，不进 git 的正文）。写完立刻返回路径；
 * 调用方只在真的有选择时才把它挂到 --patch 后面。
 */
export function overlayFile(home, kind) {
  return join(home, 'state', `model-overlay-${kind}.yml`)
}

export function writeModelOverlay(home, kind, sel) {
  const s = normalizeSelection(sel)
  if (!s) {
    // 没选 = 不插这张 overlay（留在原地也不影响，但删掉更干净，避免旧选择阴魂不散）
    const f = overlayFile(home, kind)
    try { if (existsSync(f)) writeFileSync(f, '# 世界之眼：这一类没有指定模型，用内核默认\n[]\n', 'utf8') } catch { /* ignore */ }
    return null
  }
  const f = overlayFile(home, kind)
  // 桌面上那张名单里的 provider（llm-pi-ai）必须连定义一起带过来，否则内核没有适配器：
  // 只写 provider 名字 → `NO_ADAPTER` → 醒来/门房刚起就 exit=1（2026-10-30 事故）。
  const def = providerDefLines(s.provider)
  const lines = [
    `# 世界之眼 · ${KIND_LABEL[kind] || kind}用的模型（由 lib/model-config.mjs 自动生成，别手改）`,
    `# 生成时间：${new Date().toISOString()}`,
    `# 生效方式：这一轮 spawn 内核时作为第二个 --patch 叠进去（--patch 可重复）`,
  ]
  /* ⭐ 2026-11-26 16:2x 主人：「16:13 切到腾讯云 Sub2API，但 World-Eye 没读到该入口的密钥，请求没发出去」
   * 根因：门房/醒来的 overlay 只带了 provider 定义，没打开内核的三个账号服务，
   * 于是 `apiKeyEnv: XXX_API_KEY` 这种「从凭证库取钥匙」的入口一律读不到钥匙（euueu 是
   * 写死 headers 的所以一直没事）—— 备用入口白切一次。工坊的 worker-overlay.yml 第一段
   * 就是这三行，这里照抄。 */
  lines.push(
    '# 打开 headless 默认禁掉的三个账号服务：否则 apiKeyEnv 这种入口读不到凭证（2026-11-26）。',
    '- id: credentials',
    '  disabled: false',
    '',
    '- id: authorization',
    '  disabled: false',
    '',
    '- id: deepseek-account',
    '  disabled: false',
    '',
  )
  if (def && def.length) {
    lines.push(
      `# 下面这段是从桌面 profile 的模型页抄过来的 provider 定义（${s.provider}）：`,
      '# 内核 profile 里 llm-pi-ai 是空配置，只报名字不报定义就会 NO_ADAPTER。',
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
    )
    for (const l of def) lines.push(l ? `      ${l}` : '')
  } else if (s.provider !== 'deepseek-official') {
    lines.push(
      `# ⚠️ 没在桌面模型页里找到 provider「${s.provider}」的定义，这一轮只能靠内核自带的适配器。`,
      '#    如果这一轮起不来（NO_ADAPTER），说明这个 provider 内核里没有 —— 回设置页换一个。',
    )
  }
  lines.push(
    '- id: agent-default-model',
    "  name: '@deepseek-ai/dsh-agent-default-model'",
    '  config:',
    `    provider: '${s.provider}'`,
    `    model: '${s.model}'`,
  )
  if (s.reasoningEffort) lines.push(`    reasoningEffort: '${s.reasoningEffort}'`)
  lines.push('')
  mkdirSync(join(home, 'state'), { recursive: true })
  writeFileSync(f, lines.join('\n'), 'utf8')
  return f
}

/** 给 spawn 用的参数尾巴：['--patch', <overlay>] 或 []（没选就不加）
 *  2026-10-30 晚：从一个候选表里取（降级游标决定轮到第几个），不再只认单个 model.wake/door。 */
export function modelPatchArgs(home, kind, cfg, { index = null } = {}) {
  const list = candidateSelections(cfg, kind)
  let sel
  if (list.length) {
    if (index == null) maybeProbePrimary(home, kind, list)
    const want = index == null ? readModelCursor(home, kind) : Number(index) || 0
    sel = list[Math.min(Math.max(0, want), list.length - 1)]
  } else {
    sel = selectionFromConfig(cfg, kind)
  }
  const f = writeModelOverlay(home, kind, sel)
  return f && existsSync(f) ? ['--patch', f] : []
}

/** 读世界之眼自己的 config.json（各家 spawn 点共用，省得每处写一遍 try/catch） */
export function readWorldConfig(home) {
  try { return JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) || {} } catch { return {} }
}

/** 状态页/工具要看的一句话 */
export function modelSummary(home, cfg, kind) {
  const list = candidateSelections(cfg, kind)
  const run = selectionForRun(home, kind, cfg, { probe: false })
  const sel = list.length ? list[0] : selectionFromConfig(cfg, kind)
  return {
    kind,
    label: KIND_LABEL[kind] || kind,
    selection: sel,
    candidates: list,
    runIndex: run.index,
    runText: describeSelection(run.selection),
    // 2026-11-30 14:5x：控制台/状态页要看「指针现在指着哪个模型」，不只是第几个。
    pointer: run.selection,
    pointerIndex: run.index,
    pointerText: describeSelection(run.selection),
    text: describeSelection(sel),
    overlay: sel ? overlayFile(home, kind) : null,
  }
}
