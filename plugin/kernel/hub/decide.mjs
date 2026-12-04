/**
 * kernel/hub/decide.mjs —— 纯函数：状态 + 命令 → 事实
 * ============================================================================
 * 这里**没有一个 await**：不读时钟、不读文件、不生成随机数、不调网络。
 * 时间、id、actor 全部由第三个参数 ctx 注入。为什么非要这样：
 *
 *   · 可重放：给同一份快照和同一条命令，任何机器、任何时候都必须得出同一批事实的
 *     「形状」（type/entityId/data）。不然「重放能不能得到同样的世界」这件事没法验证，
 *     而权威日志的全部价值就建立在「重放能得到同样的世界」上。
 *   · 可测：并发、崩溃、重复提交这些情况只要给不同的 snapshot 就能造出来，
 *     不用起进程、不用等时钟。测试里那几种竞态能秒过，全靠这一条。
 *   · 可重试：CAS 撞车之后宿主会拿着新快照再调一次。纯函数的话第二次调用是无害的；
 *     但凡这里读过一次 Date.now()，重试就会产出不一样的时间戳，日志里就出现
 *     「同一个请求两条不同时间」的鬼。
 *
 * 事件里的 id 和 acceptedAt 是 host 在**第一次**决定的（重试时 decide 会拿到新的 ctx，
 * 也就是新的 id/时间 —— 这没关系：重试产出的事件还没进日志，没进日志的就不是事实）。
 *
 * 判定的形状（Decision）见 types.mjs：
 *   { status, code, events, response, requestKey }
 *   events 为空 = 拒绝，日志里什么都不写。拒绝一定有 response 说明为什么。
 *
 * ── 这两个命令为什么是这两个（§3.2 的语义选择）────────────────────────────
 * demo.echo 是最小可用的写命令：它只证明「一路走下来能把一条事实落到 ref 上」，
 *   所以它的语义要越少越好 —— 原样回声，一条事件。它同时是幂等和崩溃测试的载体。
 * task.claim 是这套东西存在的理由：两个代理同时想干同一件事，只能有一个干。
 *   认领语义的选择（以及为什么这么选）写在下面 task.claim@1 那里。
 */

import { advanceCheckpointDigest, canonicalJson, EMPTY_CHECKPOINT_DIGEST, hubError, sha256 } from './types.mjs'
import { decideMemory, foldMemory, memoryReceipts } from './memory.mjs'
import { copyMemoryHistory, decideMemoryLifecycle, emptyMemoryHistory, foldMemoryHistory, lifecycleReceipts } from './memory-history.mjs'
import { LEGACY_BOOTSTRAP } from './legacy-memory.mjs'

export const OPS = {
  DEMO_ECHO: 'demo.echo@1',
  TASK_CLAIM: 'task.claim@1',
  MEMORY_APPEND: 'memory.append@1',
}

/**
 * 空快照。注意 checkpoint.digest 的初值是 sha256('')，
 * 不是随机值也不是空串 —— 这样「折叠到第 n 条」的摘要是一串确定的、可复算的东西，
 * 两台机器折同一份日志必须得到同一个值，否则它就是没用的。
 */
export function emptySnapshot() {
  return {
    lastSeq: 0,
    byRequest: {},
    facts: {},
    memoryEvents: Object.create(null),
    memoryHeads: Object.create(null),
    memoryHistory: emptyMemoryHistory(),
    tasks: {},
    authority: {},
    devices: {},
    checkpoint: { lastSeq: 0, digest: EMPTY_CHECKPOINT_DIGEST },
  }
}

/**
 * 一条事件对应的回执。
 * 回执**不单独存一份**，永远从事件算出来 —— 这样「重放时原样返回」不靠谁记得同步，
 * 而是结构上不可能不一致。多事件命令的回执只按第一条算（现在没有这种命令；
 * 真出现了再按需要改这里，别提前抽象）。
 * @param {import('./types.mjs').Event} event
 * @returns {Object|null}
 */
export function receiptFrom(event) {
  const build = RECEIPTS[event.type]
  return build ? build(event) : null
}

const RECEIPTS = {
  ...memoryReceipts,
  ...lifecycleReceipts,
  'demo.echoed': (e) => ({ echo: e.data?.echo ?? null, seq: e.seq }),
  'task.claimed': (e) => ({
    taskId: e.entityId,
    claimedBy: e.data?.claimedBy ?? e.actor,
    claimedAt: e.acceptedAt,
    status: 'claimed',
    seq: e.seq,
  }),
}

/**
 * 把一批事件折进快照，返回**新的**快照（不改入参）。
 * 纯函数、不共享可变状态：fork 出去算一遍、丢掉，不会污染手上这份。
 * @param {import('./types.mjs').Snapshot} snapshot
 * @param {import('./types.mjs').Event[]} events
 * @returns {import('./types.mjs').Snapshot}
 */
export function apply(snapshot, events) {
  const base = snapshot || emptySnapshot()
  const next = {
    lastSeq: base.lastSeq,
    byRequest: { ...base.byRequest },
    facts: { ...base.facts },
    memoryEvents: Object.assign(Object.create(null), base.memoryEvents),
    memoryHeads: Object.assign(Object.create(null), base.memoryHeads),
    memoryHistory: copyMemoryHistory(base.memoryHistory),
    tasks: { ...base.tasks },
    authority: { ...base.authority },
    devices: { ...base.devices },
    checkpoint: { ...(base.checkpoint || { lastSeq: 0, digest: EMPTY_CHECKPOINT_DIGEST }) },
  }
  for (const event of events || []) {
    if (!Number.isInteger(event?.seq) || event.seq !== next.lastSeq + 1) {
      // 断号就炸，别「跳过继续折」—— 跳过会让后面所有判断都建在一个错的世界观上
      throw hubError('SEQ_OUT_OF_ORDER', `折叠时遇到断号：期望 ${next.lastSeq + 1}，实际 ${event?.seq}`, {
        expected: next.lastSeq + 1,
        got: event?.seq,
        id: event?.id,
      })
    }
    next.lastSeq = event.seq
    next.checkpoint = {
      lastSeq: event.seq,
      digest: advanceCheckpointDigest(next.checkpoint.digest, event),
    }

    // 幂等表：一条请求的回执由它产出的**第一条**事件决定。后面同一 requestKey 的事件
    // 不会覆盖它 —— 否则重放拿到的回执会随日志增长而变化，那就不是「原样返回」了。
    if (event.requestKey && !next.byRequest[event.requestKey]) {
      next.byRequest[event.requestKey] = {
        digest: String(event.data?.digest || ''),
        seq: event.seq,
        receipt: receiptFrom(event),
      }
    }

    // 读模型：实体最后的样子。放在 data 上摊平，图省事也图「一眼看得出这条说的是什么」。
    // Bootstrap evidence is private and potentially large. Store it only in the journal.
    if (event.type !== LEGACY_BOOTSTRAP) {
      next.facts[event.entityId] = { ...(next.facts[event.entityId] || {}), ...event.data, seq: event.seq }
    }

    foldMemory(next, event)
    const legacyHeads = foldMemoryHistory(next.memoryHistory, event)
    if (legacyHeads) for (const [key, id] of legacyHeads) next.memoryHeads[key] = id
    switch (event.type) {
      case 'task.claimed': {
        const cur = next.tasks[event.entityId] || { id: event.entityId, status: 'open' }
        if (cur.status !== 'claimed') {
          // 先到先得：第一个人认领之后，后面同一条任务的 claimed 事件只留在日志里
          // （正常情况下 decide 根本不会产出它，这是防手写日志/防旧代码的兜底）
          next.tasks[event.entityId] = {
            id: event.entityId,
            status: 'claimed',
            claimedBy: event.data?.claimedBy ?? event.actor,
            claimedAt: event.acceptedAt,
            seq: event.seq,
          }
        }
        break
      }
      case 'task.released': {
        const cur = next.tasks[event.entityId] || { id: event.entityId, status: 'open' }
        next.tasks[event.entityId] = { ...cur, status: 'open', claimedBy: null, claimedAt: null, seq: event.seq }
        break
      }
      case 'authority.granted':
      case 'authority.revoked': {
        next.authority[event.entityId] = {
          ...(next.authority[event.entityId] || {}),
          subject: event.entityId,
          scope: event.data?.scope ?? null,
          granted: event.type === 'authority.granted',
          at: event.acceptedAt,
          seq: event.seq,
        }
        break
      }
      case 'device.registered': {
        next.devices[event.entityId] = {
          ...(next.devices[event.entityId] || {}),
          id: event.entityId,
          label: event.data?.label ?? null,
          at: event.acceptedAt,
          seq: event.seq,
        }
        break
      }
      default:
        // 不认识的类型：facts 已经记下了，不报错。
        // 这是「老代码能读新日志」的唯一办法 —— 反过来（新代码读老日志）由 v 字段管。
        break
    }
  }
  return next
}

/**
 * 幂等键的摘要。
 * 为什么 key 里要有 actor：两个人各自用「retry-1」这种随手写的 key 很正常，
 * 不把 actor 混进去，后一个人的请求会被当成前一个人的重放，安安静静地什么都不做。
 * @param {{actor: string, operation: string, idempotencyKey: string}} p
 */
export function requestKeyOf({ actor, operation, idempotencyKey }) {
  return sha256(canonicalJson({ actor, operation, idempotencyKey }))
}

/**
 * 决定这一步该写什么。
 * @param {import('./types.mjs').Snapshot} snapshot 当前世界（读模型）
 * @param {Object} cmd 请求体：{operation, version, idempotencyKey, payload}
 * @param {{actor: string, now: Function|string, newId: Function}} ctx
 * @returns {import('./types.mjs').Decision}
 */
export function decide(snapshot, cmd, ctx) {
  const snapshot_ = snapshot || emptySnapshot()
  const context = normalizeCtx(ctx)

  if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) {
    return reject(400, 'BAD_REQUEST', '命令必须是一个对象')
  }
  const operation = String(cmd.operation || '')
  const version = Number(cmd.version ?? 1)
  const idempotencyKey = String(cmd.idempotencyKey || '')
  if (!operation) return reject(400, 'MISSING_OPERATION', '命令缺 operation')
  if (!Number.isInteger(version) || version < 1) return reject(400, 'BAD_VERSION', `version 应该是正整数：${cmd.version}`)
  if (!idempotencyKey) {
    // 日志是只追加的：没有幂等键，「重试」和「第二次」在日志里长得一模一样，
    // 到时候谁也判不出来该不该补写。所以宁可不收这条命令。
    return reject(400, 'MISSING_IDEMPOTENCY_KEY', '写命令必须带 idempotencyKey')
  }

  const handler = OPERATIONS[`${operation}@${version}`]
  if (!handler) {
    return reject(404, 'UNKNOWN_OPERATION', `没有这个命令：${operation}@${version}`, { known: Object.keys(OPERATIONS) })
  }

  const payload = cmd.payload === undefined ? null : cmd.payload
  const digest = sha256(canonicalJson({ operation, version, payload }))
  const requestKey = requestKeyOf({ actor: context.actor, operation, idempotencyKey })

  // ① 幂等：同一个键见过
  const prior = snapshot_.byRequest[requestKey]
  if (prior) {
    if (prior.digest === digest) {
      return {
        status: 200,
        code: 'IDEMPOTENT_REPLAY',
        events: [],
        response: prior.receipt,
        requestKey,
        replayOf: prior.seq,
      }
    }
    // 同一个键、不同内容：这是客户端 bug，必须吵出来。悄悄当成两次请求，
    // 日志里就会出现两条互相矛盾的「同一件事」。
    return {
      ...reject(409, 'IDEMPOTENCY_MISMATCH', '同一个 idempotencyKey 配了不同的内容（第一次和这次不一样）', {
        requestKey,
        firstSeq: prior.seq,
      }),
      requestKey,
    }
  }

  // ② 业务判定
  let verdict
  try {
    verdict = handler({ snapshot: snapshot_, payload, ctx: context, digest, requestKey })
  } catch (e) {
    if (e && e.name === 'HubError') throw e // 编程错误，别吞
    throw hubError('DECIDE_FAILED', `判定时出错：${e.message}`, { operation })
  }

  if (!verdict || !Array.isArray(verdict.events) || verdict.events.length === 0) {
    // 拒绝：没有事实，就没有日志
    return {
      status: verdict?.status || 409,
      code: verdict?.code || 'REJECTED',
      events: [],
      response: verdict?.response || { error: { code: verdict?.code || 'REJECTED', message: '命令没有被接受' } },
      requestKey,
    }
  }

  // ③ 补公共字段 + 排 seq。seq 必须在这里补：回执里要用到它，
  //    而 handler 是纯函数、看不到「我排在第几条」—— 除非把 lastSeq 传进去，
  //    那样它就不再是无状态的了。宁可在这里多写五行的 map。
  const events = verdict.events.map((draft, i) => {
    const entityId = String(draft.entityId || '')
    if (!entityId) {
      // 实体是读模型的键，漏了它这条事实就只能「看着存在、查不到」
      throw hubError('DECIDE_FAILED', `${draft.type} 没有 entityId`)
    }
    return {
      v: 1,
      seq: snapshot_.lastSeq + 1 + i,
      id: String(draft.id || context.newId()),
      type: String(draft.type),
      actor: String(draft.actor || context.actor),
      requestKey: String(draft.requestKey || requestKey),
      acceptedAt: String(draft.acceptedAt || context.now()),
      entityId,
      // digest 一律写进来（覆盖调用方给的）：它是「同键同内容」的判据，
      // 由调用方决定的话，这个判据就等于没有
      data: { ...(draft.data || {}), digest },
    }
  })

  const first = events[0]
  return {
    status: verdict.status || 200,
    code: verdict.code || 'OK',
    events,
    // 回执与重放走同一个函数，所以「逐字相同」是结构保证的
    response: receiptFrom(first),
    requestKey,
  }
}

function reject(status, code, message, details) {
  return {
    status,
    code,
    events: [],
    response: { error: { code, message, ...(details ? { details } : {}) } },
    requestKey: null,
  }
}

/**
 * ctx 是「宿主替我做的决定」。缺了就抛 —— 这不是用户输入错误，
 * 是调用方写错了（少了它，日志里就会有一条没人认领、时间不明的事实）。
 */
function normalizeCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') throw hubError('BAD_CTX', 'decide 需要 ctx（至少给 actor）')
  const actor = String(ctx.actor || '')
  if (!actor) throw hubError('BAD_CTX', 'ctx.actor 不能为空：日志里必须看得出是谁下的令')
  if (typeof ctx.newId !== 'function') throw hubError('BAD_CTX', 'ctx.newId 必须是函数（decide 不自己造 id）')
  if (ctx.now === undefined) throw hubError('BAD_CTX', 'ctx.now 不能为空（字符串或函数都行）')
  const nowSource = ctx.now
  const now = () => {
    const raw = typeof nowSource === 'function' ? nowSource() : nowSource
    const iso = raw instanceof Date ? raw.toISOString() : String(raw)
    if (Number.isNaN(Date.parse(iso))) throw hubError('BAD_CTX', `ctx.now 给的不是时间：${iso}`)
    return new Date(iso).toISOString()
  }
  return { actor, now, newId: () => String(ctx.newId()) }
}

// ---------------------------------------------------------------------------
// 命令
// ---------------------------------------------------------------------------

const OPERATIONS = {
  [OPS.MEMORY_APPEND]: decideMemory,
  'memory.archive@1': decideMemoryLifecycle('archive'),
  'memory.restore@1': decideMemoryLifecycle('restore'),
  'memory.tombstone@1': decideMemoryLifecycle('tombstone'),
  /**
   * demo.echo@1 —— 原样回声，产出恰好一条 demo.echoed。
   * 为什么它值得存在：它是这套东西的「试胆石」。幂等、并发、崩溃恢复这些测试都拿它跑，
   * 因为它除了「把话记下来」以外没有任何业务含义，测试失败时不可能是业务逻辑的锅。
   */
  [OPS.DEMO_ECHO]: ({ payload, requestKey }) => ({
    events: [
      {
        type: 'demo.echoed',
        // 每一次 echo 是自己的实体：这样读模型里看得出「哪几次回声」，
        // 而不是所有回声挤在同一个实体上互相覆盖
        entityId: `demo:${requestKey.slice(0, 16)}`,
        data: { echo: payload },
      },
    ],
  }),

  /**
   * task.claim@1 —— 认领一个任务。payload: { taskId }
   *
   * 语义（这一节是给别人看的口径，选法也是判断）：
   *   · 没被认领过 → 写一条 task.claimed，200 { taskId, claimedBy, claimedAt, status:'claimed', seq }
   *   · 已经被**我**认领过 → 200 + ALREADY_CLAIMED_BY_ME，不写新事件
   *   · 已经被**别人**认领 → 409 + TASK_ALREADY_CLAIMED，不写新事件
   *   · 缺 taskId → 400
   *
   * 为什么「已被别人认领」是 409 而不是 200：这不是失败，但它是**冲突**——
   * 调用方想要的（我去干这件事）没有发生，而且再重试也不会发生。用 409 而不是 400，
   * 是因为请求本身没毛病，坏的是时机；用 409 而不是 200，是因为客户端必须能一眼分辨
   * 「我拿到了」和「别人先拿到了」，这两件事在调度器里对应完全不同的下一步。
   *
   * 为什么「已被我认领」是 200 而不是冲突：对调用方来说，结果是一样的 ——
   * 这件事归我干。网络抖动导致的重发不该让它看到错误。但它**不是**幂等重放：
   * idempotencyKey 不同，所以走的是「按状态判」这条路，回执内容与第一次相同（含 seq），
   * 这样调用方不用区分「刚认领」和「早就归我」也能继续。
   *
   * 为什么不在同一批里顺带写一条「审计」事件：现在没有审计的消费方，
   * 写了只是多一条没人读的事实。日志里的每一条都该有人读、有测试认。
   */
  [OPS.TASK_CLAIM]: ({ snapshot, payload, ctx }) => {
    const taskId = String(payload?.taskId || '').trim()
    if (!taskId) {
      return {
        status: 400,
        code: 'MISSING_TASK_ID',
        events: [],
        response: { error: { code: 'MISSING_TASK_ID', message: 'task.claim 需要 payload.taskId' } },
      }
    }
    if (taskId.length > 200 || /[\n\r\u0000]/.test(taskId)) {
      // 它会进文件名以外的日志字段、也会进读模型的键：换行/控制字符只会让人看瞎
      return {
        status: 400,
        code: 'BAD_TASK_ID',
        events: [],
        response: { error: { code: 'BAD_TASK_ID', message: 'payload.taskId 不合法（太长或含控制字符）' } },
      }
    }
    const cur = snapshot.tasks[taskId]
    if (cur && cur.status === 'claimed') {
      const receipt = {
        taskId,
        claimedBy: cur.claimedBy,
        claimedAt: cur.claimedAt,
        status: 'claimed',
        seq: cur.seq,
      }
      if (cur.claimedBy === ctx.actor) {
        return { status: 200, code: 'ALREADY_CLAIMED_BY_ME', events: [], response: receipt }
      }
      return {
        status: 409,
        code: 'TASK_ALREADY_CLAIMED',
        events: [],
        response: {
          error: {
            code: 'TASK_ALREADY_CLAIMED',
            message: `任务 ${taskId} 已经被 ${cur.claimedBy} 认领`,
            details: { taskId, claimedBy: cur.claimedBy, claimedAt: cur.claimedAt },
          },
        },
      }
    }
    return {
      events: [{ type: 'task.claimed', entityId: taskId, data: { taskId, claimedBy: ctx.actor } }],
    }
  },
}

export { OPERATIONS }
