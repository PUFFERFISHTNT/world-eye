// Experimental retrieval over confirmed memory. No model, network, or writes.
const han = /\p{Script=Han}/u
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const common = new Set(['什么', '哪个', '那个', '这个', '多少', '之前', '以前', '现在', '哪些', '不是', '还是', '已经',
  '记得', '想起', '帮我', '我们', '后来', '最早', '是啥', '结果', '当时', '一下', '继续', '说过', '说的',
  'about', 'that', 'the', 'how', 'what', 'which', 'was', 'were', 'are', 'you', 'your', 'does', 'have'])
const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase()
const tokenize = (value) => {
  const text = normalize(value)
  const tokens = new Set()
  const put = token => { if (token.length >= 2 && !common.has(token)) tokens.add(token) }
  for (const token of text.match(/[a-z][a-z0-9._-]*|\d+(?:[.:]\d+)?/g) || []) put(token)
  for (const run of text.match(/\p{Script=Han}{2,}/gu) || []) {
    for (const { segment } of segmenter.segment(run)) put(segment)
    for (let i = 0; i < run.length - 1; i++) put(run.slice(i, i + 2))
  }
  return tokens
}

const historyQuestion = /最早|起初|原本|改之前|更正之前|旧(?:值|版本|约定)|以前(?:用|是|设)|历史版本|originally|previous version|before (?:the|we) chang/i
const following = /(?:那个|这个|哪一个|刚才|上次|接着|继续|还是|到底|它|他|她)|\b(?:that|it|continue|afterwards)\b/i
const memoryQuestion = /记得|记忆|说过|我(?:当时|之前|上次)|上次|约定|之前(?:定|选|说)|还是|到底|上回|确定的|remember|last time|agreed|did (?:i|we)/i
// Explicit requests to act are not used for passive context injection.
const instruction = /^(?:请(?:帮我)?|帮我|给我|替我)?\s*(?:写一|起草|画一|翻译|搜索|查询网上|运行|部署|删除|下载|安排|新建|生成|(?:write|draft|translate|search the web)\b)/iu

export function wantsPassiveRecall(input, context = [], historical = historyQuestion.test(input)) {
  return !instruction.test(input) && (historical || memoryQuestion.test(input) ||
    (following.test(input) && Array.isArray(context) && context.length > 0))
}

function sectionTokens(row) {
  const headline = tokenize([row.gist, row.title, row.factKey, ...(Array.isArray(row.tags) ? row.tags : [])].filter(Boolean).join(' '))
  const evidence = tokenize(`${String(row.detail || '').slice(0, 6000)} ${String(row.why || '').slice(0, 2000)}`)
  return { headline, evidence, all: new Set([...headline, ...evidence]) }
}

/** Build once per confirmed checkpoint on a trusted host. Queries always pick
 * their own authorization scope. Keep evidence as data, separate from persona.
 */
export function createEvidenceRecall(history, { publicSummariesOnly = false } = {}) {
  const partitions = { public: [], owner: [] }
  for (const item of history.records.values()) {
    if (item.tombstoned || item.row.consolidation) continue
    const doc = { ...sectionTokens(item.row), row: item.row, archived: item.archived, obsolete: history.superseded.has(item.row.id) }
    partitions.owner.push(doc)
    if (item.row.visibility === 'public') {
      if (!publicSummariesOnly) partitions.public.push(doc)
      else {
        // The device grant exposes a summary, so hidden detail must not even
        // affect whether a row is selected by a query.
        const row = { id: item.row.id, ts: item.row.ts, gist: [...item.row.gist].slice(0, 600).join(''), visibility: 'public' }
        partitions.public.push({ ...sectionTokens(row), row, archived: doc.archived, obsolete: doc.obsolete })
      }
    }
  }
  const index = new Map()
  for (const [scope, docs] of Object.entries(partitions)) {
    const counts = new Map()
    for (const doc of docs) for (const token of doc.all) counts.set(token, (counts.get(token) || 0) + 1)
    index.set(scope, { docs, counts })
  }
  return ({ query, context = [], scope = 'public', passive = false, slice = 'auto', limit = 5 } = {}) => {
    const input = String(query || '').trim().slice(0, 500)
    if (!input || !index.has(scope)) return { reason: 'no_query', results: [] }
    const historical = slice === 'history' || (slice === 'auto' && historyQuestion.test(input))
    const explicit = memoryQuestion.test(input) || historical
    const contextual = following.test(input) && Array.isArray(context) && context.length > 0
    if (passive && !wantsPassiveRecall(input, context, historical)) return { reason: 'new_topic', results: [] }
    const { docs, counts } = index.get(scope)
    const q = tokenize(input)
    const prior = contextual ? tokenize(String(context.at(-1) || '').slice(0, 450)) : new Set()
    if (!q.size && !prior.size) return { reason: 'no_query', results: [] }
    const weight = token => (han.test(token) && token.length === 2 ? 0.78 : 1) * Math.log1p(docs.length / (1 + counts.get(token)))
    const coverage = [...q].reduce((total, token) => total + (counts.has(token) ? weight(token) : 0), 0)
    const contextTotal = [...prior].reduce((total, token) => total + (counts.has(token) ? weight(token) : 0), 0)
    const scored = []
    for (const doc of docs) {
      if (slice !== 'all' && !historical && (doc.archived || doc.obsolete)) continue
      let direct = 0, extra = 0, matches = 0, contextMatches = 0, headlineMatches = 0
      for (const token of q) {
        if (!doc.all.has(token)) continue
        matches++
        if (doc.headline.has(token)) headlineMatches++
        direct += weight(token) * (doc.headline.has(token) ? 1 : 0.65)
      }
      for (const token of prior) {
        if (q.has(token) || !doc.all.has(token)) continue
        contextMatches++
        extra += weight(token) * (doc.headline.has(token) ? 1 : 0.55)
      }
      // A generic question alone, or a weak one-token match, isn't proof.
      if (matches === 0 && (!contextual || contextMatches < 2)) continue
      if (passive && matches + contextMatches < 2 && !(headlineMatches && q.size === 1 && explicit)) continue
      const directCoverage = direct / Math.max(coverage, 1)
      const base = directCoverage + (direct > 0 ? 0.30 : 0.72) * extra / Math.max(contextTotal, 1)
      if (passive && base < 0.25) continue
      const status = doc.obsolete ? 'superseded' : doc.archived ? 'archived' : 'current'
      const statusWeight = historical ? (doc.obsolete ? 1.10 : doc.archived ? 1.08 : 0.82) : 1
      scored.push({ doc, status, score: base * statusWeight, contextOnly: matches === 0,
        clearSubject: matches >= 2 && directCoverage >= 0.60 })
    }
    scored.sort((a, b) => b.score - a.score || Date.parse(b.doc.row.ts) - Date.parse(a.doc.row.ts) || a.doc.row.id.localeCompare(b.doc.row.id))
    const cap = Number.isInteger(limit) ? Math.min(12, Math.max(1, limit)) : 5
    // A reference such as “last time” may appear in a question about a new
    // subject. When its own words identify strong evidence, the previous
    // subject cannot independently contribute another memory.
    const anchored = passive && scored.some(item => item.clearSubject)
    const seen = new Set()
    const results = []
    for (const { doc, status, score, contextOnly } of scored) {
      if (passive && score < scored[0].score * 0.65) break
      if (anchored && contextOnly) continue
      const key = normalize(doc.row.gist).replace(/\s+/g, '')
      if (seen.has(key)) continue
      seen.add(key)
      results.push({ id: doc.row.id, ts: doc.row.ts, status, score,
        gist: doc.row.gist, detail: String(doc.row.detail || ''), visibility: doc.row.visibility })
      if (results.length === cap) break
    }
    return { reason: results.length ? 'evidence' : 'insufficient_evidence', results }
  }
}

/** Refresh only from a verified journal head. Parallel queries share the load
 * and a failed refresh never serves a previous head for a new turn. */
export function checkpointEvidenceRecall(journal, options) {
  let index, loading
  return async request => {
    const head = await journal.readRef()
    if (index?.head === head) return index.search(request)
    if (loading?.head !== head) {
      const job = { head }
      job.promise = journal.readSnapshot().then(snapshot => {
        const search = createEvidenceRecall(snapshot.memoryHistory, options)
        if (loading === job) index = { head: snapshot.head, search }
        return search
      }).finally(() => { if (loading === job) loading = null })
      loading = job
    }
    return (await loading.promise)(request)
  }
}
