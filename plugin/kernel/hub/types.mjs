import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto'

/**
 * kernel/hub/types.mjs —— U0 中枢的合同层：类型 + 三个纯工具 + 错误码
 * ============================================================================
 * 这一层只放「谁都要用、而且不许有自己想法」的东西：类型的 JSDoc 定义（不用 TypeScript，
 * 也就没有编译步骤 —— 这个仓里所有 .mjs 都是直接 node 跑，多一个 build 会让「拷一个文件过去
 * 就能跑」这件事失效）、canonicalJson / sha256（摘要口径全仓只有一份，不然两台机器算出来的
 * 幂等键对不上，日志就开始分叉）、eventId（时间有序的事件 id）。
 *
 * 不碰文件、不碰 git、不碰网络。唯一的「副作用」是 eventId 读时钟 —— 这是故意的：
 * 事件 id 必须按时间可排序，也就在生成那一刻知道现在几点。decide() 不许读时钟，
 * 它的时间、id 都由 ctx 注入；真正需要新 id 时也是宿主调这里的 eventId()。
 *
 * @typedef {Object} Event 一条已经落进日志的事实
 * @property {1} v          格式版本（以后改形状必须 +1，好让老代码认出「读不懂就别硬读」）
 * @property {number} seq   全局严格递增，从 1 开始；一批里连续
 * @property {string} id    eventId()，26 字符，时间有序
 * @property {string} type  业务事件名，如 demo.echoed / task.claimed
 * @property {string} actor 谁下的令（agent-id / user-id，不许由调用方在请求体里自己写）
 * @property {string} requestKey 幂等键的摘要；相同 (actor, operation, idempotencyKey) 只有一条
 * @property {string} acceptedAt ISO 时间（由 ctx.now 给，decide 不自己取）
 * @property {string} entityId 这个事件说的是哪个实体（读模型按它折叠）
 * @property {Object} data   业务字段；一律带 digest（请求内容摘要），用来判「同键同内容」
 *
 * @typedef {Omit<Event, 'seq'> & { seq?: number }} EventDraft
 *   还没定序号的事件草稿。序号是日志的事（appendBatch 里再核一遍），但 decide 会按
 *   snapshot.lastSeq 先算出来 —— 不然回执里的 seq 就没法在纯函数里给出。
 *
 * @typedef {Object} Decision decide() 的结论
 * @property {number} status  HTTP 语义状态码（200/400/404/409）
 * @property {string} code   机器可读的结论码（IDEMPOTENT_REPLAY / TASK_ALREADY_CLAIMED …）
 * @property {EventDraft[]} events 要追加的事实；空数组 = 拒绝，日志里什么都不写
 * @property {Object|null} response 回执（重放时原样再给一次，必须逐字相同）
 * @property {string|null} requestKey 这次请求的幂等键摘要
 *
 * @typedef {Object} Snapshot 把日志从头折一遍得到的读模型（可随时重建，不许当成唯一真相）
 * @property {number} lastSeq
 * @property {Object<string, {digest: string, seq: number, receipt: Object|null}>} byRequest
 * @property {Object<string, Object>} facts    实体最后的样子
 * @property {Object<string, Object>} tasks    任务状态机
 * @property {Object<string, Object>} authority 谁被授过什么权
 * @property {Object<string, Object>} devices  设备登记
 * @property {{lastSeq: number, digest: string}} checkpoint 折叠校验点
 *
 * 合同（写进 JSDoc 是为了让 JSDoc 能生成，也为了下一个我不用翻测试）：
 *   loadSnapshot(refHead) -> Snapshot     journal.readSnapshot()
 *   decide(snapshot, cmd, ctx) -> Decision 纯函数
 *   appendBatch({expectedHead, events}) -> {head, lastSeq}
 *   apply(snapshot, events) -> Snapshot
 */

/**
 * 造一个带 code 的错误。
 * 为什么不用 class 继承 Error 到每个文件各造一个：跨模块 instanceof 会假失败
 * （同一个文件被两条不同的解析路径加载时不能比），统一认 code 字段最稳。
 */
export class HubError extends Error {
  constructor(code, message, details = null) {
    super(message)
    this.name = 'HubError'
    this.code = code
    this.details = details
  }
}

/** @param {string} code @param {string} message @param {any} [details] */
export function hubError(code, message, details = null) {
  return new HubError(code, message, details)
}

/** 认 code 不认 instanceof（见上）。 */
export function isHubError(e, code) {
  return Boolean(e) && e.name === 'HubError' && (code ? e.code === code : true)
}

/**
 * 全零 OID —— 判断「这个 ref 还不存在」用的哨兵。
 * ⚠️ 长度必须跟着仓的对象格式走：sha1 是 40，sha256 是 64。硬编码 40 在 sha256 仓里
 * 既匹配不上 rev-parse 的输出，`git update-ref <ref> <new> <全零>` 也会直接报参数错，
 * 症状是「创世永远失败」，而且只在那台机器上失败 —— 所以宁可每次问一句 format。
 * @param {string} [objectFormat] 'sha1' | 'sha256'
 */
export function zeroOid(objectFormat = 'sha1') {
  return '0'.repeat(String(objectFormat).toLowerCase() === 'sha256' ? 64 : 40)
}

/**
 * 稳定的 JSON 序列化：对象键排序、无空白、undefined 按 JSON 的规矩处理。
 * 为什么非要它：幂等键和事件摘要都是「对内容求 hash」。同一个对象换个键序就换个摘要，
 * 于是同一个请求重试一次会被判成「换了内容」→ 409，或者反过来把两次不同请求判成同一条。
 * 这个坑在 memory/ 那边踩过（同一条事实两个 gist），这里一开始就钉死。
 *
 * 规则（跟 JSON.stringify 对齐，只有键序不同）：
 *   · 对象键按 code unit 升序；对象里 undefined 的字段整条丢掉（JSON 也是）
 *   · 数组里的 undefined → null（JSON 也是）
 *   · Date / 带 toJSON 的对象先 toJSON()
 *   · NaN / Infinity / BigInt / 函数 / Symbol 直接抛：JSON 会把它们悄悄改成 null，
 *     摘要就会和内容对不上 —— 宁可当场炸，也不要一个看着成功、其实换了内容的摘要。
 * @param {any} value
 * @returns {string}
 */
export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value))
}

function canonicalize(value) {
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'boolean') return value
  if (t === 'number') {
    if (!Number.isFinite(value)) throw hubError('NON_CANONICAL_VALUE', `数字 ${String(value)} 不能进摘要`)
    return value
  }
  if (t === 'bigint') throw hubError('NON_CANONICAL_VALUE', 'BigInt 不能进摘要（JSON 里没有这个类型）')
  if (t === 'function' || t === 'symbol') throw hubError('NON_CANONICAL_VALUE', `${t} 不能进摘要`)
  if (t === 'undefined') return null
  if (typeof value.toJSON === 'function') return canonicalize(value.toJSON())
  if (Array.isArray(value)) return value.map((v) => canonicalize(v))
  if (t === 'object') {
    const out = Object.create(null)
    for (const k of Object.keys(value).sort()) {
      if (value[k] === undefined) continue
      out[k] = canonicalize(value[k])
    }
    return out
  }
  throw hubError('NON_CANONICAL_VALUE', `不认识的值：${t}`)
}

/** @param {string} text @returns {string} 64 位小写 hex */
export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

export const EMPTY_CHECKPOINT_DIGEST = sha256('')
export const advanceCheckpointDigest = (digest, event) => sha256(`${digest}\n${canonicalJson(event)}`)

// Crockford base32：去掉了 I L O U，肉眼不容易认错（要在日志里被读几万次的东西）
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const RAND_BYTES = 10 // 80 bit → 16 个字符，跟 10 位时间戳凑成 26

let lastMs = 0
let lastRand = null

/**
 * ULID 风格的可排序 id：10 位时间（毫秒，base32）+ 16 位随机，共 26 字符。
 * 为什么自己写而不是装 ulid 包：一是这个仓不加依赖，二是我们要的两条它默认不给：
 *   · **同毫秒单调**：同一毫秒里连发两条，第二条的随机位 +1，所以字典序 = 生成顺序；
 *     日志按 id 排序也不会把两条事件的先后排反（测试里靠这个判「谁先写的」）
 *   · **时钟回拨不外退**：机器校时往回跳时钉在上一毫秒，宁可 id 晚一点，也不许出现
 *     「后写的 id 更小」——那会让「按 id 排序 = 按时间排序」当场失效
 * 随机源用 crypto，不图安全性，图的是多进程同时生成也不会撞（80 bit）。
 * @param {number} [nowMs] 测试用；生产不传
 * @returns {string} 26 字符
 */
export function eventId(nowMs = Date.now()) {
  const asked = Number(nowMs)
  let ms = Number.isFinite(asked) ? Math.floor(asked) : Date.now()
  if (ms < lastMs) ms = lastMs // 时钟回拨：钉住，不许退
  if (lastRand && ms === lastMs) {
    if (!incrementRandom(lastRand)) {
      // 80 位随机位加满了（现实中不会发生）：借一毫秒重新取随机
      ms = lastMs + 1
      lastRand = nodeRandomBytes(RAND_BYTES)
    }
  } else {
    lastRand = nodeRandomBytes(RAND_BYTES)
  }
  lastMs = ms
  return encodeTime(ms) + encodeRandom(lastRand)
}

function encodeTime(ms) {
  let out = ''
  let v = ms
  for (let i = 0; i < 10; i++) {
    out = B32[v % 32] + out
    v = Math.floor(v / 32)
  }
  return out
}

function encodeRandom(bytes) {
  let out = ''
  let buf = 0
  let bits = 0
  for (let i = 0; i < bytes.length && out.length < 16; i++) {
    buf = (buf << 8) | bytes[i]
    bits += 8
    while (bits >= 5 && out.length < 16) {
      out += B32[(buf >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  return out
}

/** 80 位随机位 +1；加满了返回 false。 */
function incrementRandom(bytes) {
  for (let i = bytes.length - 1; i >= 0; i--) {
    if (bytes[i] < 0xff) {
      bytes[i] += 1
      return true
    }
    bytes[i] = 0
  }
  return false
}
