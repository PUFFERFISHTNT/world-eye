/**
 * tools/memory/definitions.mjs —— R2「迁首个域：记忆」
 * ============================================================================
 * 只搬 eye_remember / eye_recall 两段工具定义，业务仍走 index.js 传进来的
 * 原 `world` 对象（lib/core.mjs），这一轮不改 memory 的读写逻辑。
 *
 * 真实资源所有者（R2 要标清的写者；本文件自己不直接碰这些文件）：
 *   · world.remember()  —— memory/records.jsonl（本机写锁串行）、
 *                          memory/projection.md、memory/card.md、memory/index.md、distilled.jsonl
 *   · world.recall()    —— 只读热记忆/归档；`learn` 学习路径会写召回学习状态（副作用在 core）
 *   · degrade-search    —— 0 命中降级，命中不使用；capabilities.mjs 记一次 markUsed
 * 以后下一个域也按这个形状搬；eye_open 等有 B站/抖音/收件箱/网页夹具后再搬。
 */

const noSharedRecall = () => ({ ok: false, code: 'SHARED_RECALL_UNAVAILABLE', records: [],
  note: '共享记忆暂时不可读，不能用本机旧记忆替代。请检查该宿主的连接或召回权限。' })

const down = () => ({ ok: false, state: 'unavailable', code: 'SHARED_MEMORY_UNAVAILABLE' })

function ownerMemory(text) {
  if (typeof text !== 'string') return null
  const prefix = /^\s*(?:请\s*)?记住\s*(?:[（(](可跨端召回)[）)]\s*)?[：:]\s*/u.exec(text)
  if (!prefix) return null
  const body = text.slice(prefix[0].length)
  if (!body.trim() || body.includes('\0') || Buffer.byteLength(body, 'utf8') > 16000) return null
  let gist = ''
  for (const char of body.trim()) {
    if (Buffer.byteLength(gist + char, 'utf8') > 600) break
    gist += char
  }
  return { gist, detail: body, visibility: prefix[1] ? 'public' : 'private' }
}

export function makeMemoryTools({ tool, world, degradeRecall, caps, sharedSubmit, sharedRecall, isolatedMemoryReadOnly,
  stillBound = () => true, legacyReadable = () => true, tideRemember }) {
  if (tideRemember) tool({
    name: 'eye_remember',
    description: '按主人当前潮信原话记一条。仅当前班的原留言以「记住：」或「记住（可跨端召回）：」起头才可用，不收模型改写、引用、附件或旧班消息。',
    parameters: { messageId: { type: 'string', description: '当前潮信原留言编号' } },
    async execute({ messageId }) {
      if (!sharedSubmit || !stillBound()) return down()
      let original
      try { original = tideRemember(messageId) } catch { return down() }
      const entry = ownerMemory(original?.text)
      if (!entry) return { ok: false, state: 'rejected', code: 'OWNER_MEMORY_REQUEST_REQUIRED' }
      return sharedSubmit.remember({ ...entry, kind: 'note', evidence: 'witnessed', source: 'tide-owner',
        ref: messageId, longTerm: true }, { eventId: original.eventId })
    },
  })
  else tool({
    name: 'eye_remember',
    description: '把一件事写进记忆库（只追加，不改历史）。kind：insight（想明白的）/ note（记住的事实）/ '
      + 'question（还没想通的，留给以后）/ correction（推翻旧判断，必须带 supersedes）/ preference（喜好）/ world（世界的样子）。\n'
      + 'gist 是一句话，detail 是细节，why 是「为什么这件事值得记住」—— 三样都写，未来的我才接得住。\n'
      + 'evidence 是「我怎么知道的」：witnessed（亲历/亲跑）/ relayed（别人转述、网页看来的）/ inferred（我自己推的）。'
      + '转述和推断召回时降权 —— 别把推断写成事实。',
    parameters: {
      kind: { type: 'string', description: 'insight / note / question / correction / preference / world' },
      gist: { type: 'string', description: '一句话（≤60 字最好）' },
      detail: { type: 'string', description: '细节：看到了什么、怎么想的' },
      why: { type: 'string', description: '为什么值得记住' },
      tags: { type: 'string', description: '标签，逗号分隔' },
      source: { type: 'string', description: '来源类型：bilibili / rss / github / web / life' },
      ref: { type: 'string', description: '来源标识（BV号 / URL / 条目 id）' },
      url: { type: 'string', description: '原始链接' },
      title: { type: 'string', description: '原标题' },
      supersedes: { type: 'string', description: 'kind=correction 时，被纠正的那条记录 id' },
      ...(sharedSubmit ? { parentFactId: { type: 'string', description: '共享记忆事实的上一版 ID；首次创建事实键时传空字符串。不要猜已有事实版本。' } } : {}),
      visibility: { type: 'string', description: 'public（可公开说）/ private（只给自己看）' },
      confidence: { type: 'number', description: '0–1，你有多确定' },
      longTerm: { type: 'boolean', description: 'true = 长期事实（画像/喜好/约定/设定），永远不会被自动归档' },
      factKey: { type: 'string', description: '事实键「对象.方面」（如 约定.惩罚 / 故事线.进度）：同一个键只留最新，旧的自动标「已被取代」。键里不许写具体值，拿不准就留空' },
      evidence: { type: 'string', description: '怎么知道的：witnessed（我亲历/亲跑出来的）/ relayed（别人转述、网页看来的）/ inferred（我自己推的）/ unknown。不传 = 不标；转述和推断的召回时会排在后面，别把推断写成事实' },
      importance: { type: 'number', description: '0–1：这条有多重要（1 = 长期重要）。只影响排序先后，不改变谁能被想起来' },
      emotion: { type: 'number', description: '-1–1：这件事带多强的情绪（正=开心，负=难过）。只影响排序' },
    },
    async execute(args) {
      if (sharedSubmit) {
        if (stillBound()) return sharedSubmit.remember(args)
        return { ok: false, state: 'unavailable', code: 'BAD_MEMORY_BINDING' }
      }
      if (isolatedMemoryReadOnly) return { ok: false, state: 'rejected', code: 'MEMORY_VIEW_READ_ONLY' }
      return world.remember({
        kind: args.kind,
        gist: args.gist,
        detail: args.detail,
        why: args.why,
        tags: args.tags,
        source: args.source,
        ref: args.ref,
        url: args.url,
        title: args.title,
        supersedes: args.supersedes,
        visibility: args.visibility,
        confidence: Number(args.confidence),
        longTerm: args.longTerm === true,
        factKey: args.factKey,
        evidence: args.evidence,
        importance: args.importance,
        emotion: args.emotion,
      })
    },
  })

  tool({
    name: 'eye_recall',
    description: sharedRecall
      ? '向共享记忆查过去的事实、细节和更正。先用具体关键词；默认查当前记录。摘要连接只能查仍生效的公开摘要；获准在 Mac 查原件时才使用 full、deep 或 retainedHistory。不确定时说明范围或不可用，不翻旧库兜底。'
      : '回忆：在自己的记忆库里找相关的东西（BM25 字面命中 + 本机向量意思命中混合，带时间近因加权；v4 另加量词扩展/数字答案偏好/长期事实强度）。'
      + '醒来先回忆一次 —— 带着昨天的问题出发。\n'
      + '默认只搜「热」记忆，且**不返回已被取代的旧事实**（免得过时信息当现在用）；'
      + '很久以前、已经淡掉归档的那些，传 deep=true 才翻（连被取代的一起，方便翻旧账）。\n'
      + '只有主人明确要查整理前的旧账时，才用 deep=true、retainedHistory=true 和具体关键词。结果只代表历史；unresolved 不表示仍然有效。\n'
      + '**默认给卡片**：每条只回 gist + detail/why 的摘要（标了 detailMore/whyMore 的说明截断了），省上下文；'
      + '某条值得细看再传 full:true。',
    parameters: {
      query: { type: 'string', description: '想回忆什么' },
      tag: { type: 'string', description: '只在这个标签里找' },
      kind: { type: 'string', description: '只找某一类（insight/note/question/correction/...）' },
      limit: { type: 'number', description: '返回几条（默认 8）' },
      days: { type: 'number', description: '只看最近 N 天（默认不限）' },
      before: { type: 'string', description: '翻旧账：只要这个时间以前的（YYYY-MM-DD，或「多少天前」的数字）。给了它就不再按新账的强度衰减排，按相关性排。' },
      after: { type: 'string', description: '翻旧账：只要这个时间以后的（YYYY-MM-DD，或数字=多少天前）。可和 before 一起框出一段。' },
      deep: { type: 'boolean', description: 'true = 连归档里很久以前的一起搜（默认不搜，省上下文）' },
      retainedHistory: { type: 'boolean', description: 'true = 只搜整理前、从当前库移出的 Mac 历史。需要 deep=true、关键词、共享记忆原文权限。' },
      full: { type: 'boolean', description: 'true = 返回整条记录（detail/why 不截断）；默认只给卡片摘要' },
      maxChars: { type: 'number', description: '字符预算（2026-11-20 融进腾讯那套「召回要有预算」）：整包序列化超过它就按排名从尾砍记录，至少留 1 条，并标 truncatedByChars' },
    },
    async execute(args) {
      const query = String(args.query || '')
      if (sharedRecall) {
        if (!stillBound()) return noSharedRecall()
        const integer = (value, min, max, fallback) => Number.isFinite(Number(value))
          ? Math.max(min, Math.min(max, Math.trunc(Number(value)))) : fallback
        const str = (value, limit) => String(value ?? '').slice(0, limit)
        try {
          return await sharedRecall({
            query: str(query, 600), tag: str(args.tag, 160), kind: str(args.kind, 80),
            limit: integer(args.limit, 1, 12, 8), days: integer(args.days, 0, 36500, 0),
            before: str(args.before, 64), after: str(args.after, 64), deep: args.deep === true,
            ...(args.retainedHistory === true ? { retainedHistory: true } : {}),
            full: args.full === true, maxChars: integer(args.maxChars, 0, 64000, 0),
          })
        } catch {
          return noSharedRecall()
        }
      }
      if (args.retainedHistory === true || isolatedMemoryReadOnly || !legacyReadable()) return noSharedRecall()
      const opts = {
        tag: String(args.tag || ''),
        kind: String(args.kind || ''),
        limit: Number(args.limit) || 8,
        days: Number(args.days) || 0,
        before: args.before === undefined || args.before === null ? '' : String(args.before),
        after: args.after === undefined || args.after === null ? '' : String(args.after),
        deep: args.deep === true,
        card: args.full !== true,
      }
      /* 🧩 能力舱 · degrade-search（HANDOFF 施工单 B）：只有 0 条才降级，正常命中一点不碰。
         逻辑在 lib/degrade-search.mjs 的 degradeRecall（单独拎出来，bench 量的就是它）。 */
      const { result } = await degradeRecall({
        query, opts,
        recall: (q, o) => world.recall(q, o),
        enabled: caps.on('degrade-search', world.root),
        onUsed: (n) => caps.markUsed('degrade-search', `recall ${n} hits`, world.root),
      })
      /* 召回预算（2026-11-20 11:2x 主人「好的话就用上」）：条数之外再加一道字符闸。
         学 TencentDB Agent Memory 的做法——记忆不该整库灌进上下文，超了就从排名尾部砍，
         砍掉的记数报出来，别假装全给。 */
      const budget = Number(args.maxChars) || 0
      if (budget > 0 && Array.isArray(result?.records) && result.records.length > 1) {
        let dropped = 0
        while (result.records.length > 1 && JSON.stringify(result).length > budget) {
          result.records.pop()
          dropped++
        }
        if (dropped) {
          result.returned = result.records.length
          result.truncatedByChars = dropped
          result.hint = (result.hint ? result.hint + ' · ' : '') + `字符预算 ${budget}，按排名砍掉尾部 ${dropped} 条（要看再调大 maxChars 或 reduce 查询词）`
        }
      }
      return result
    },
  })
}
