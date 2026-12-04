#!/usr/bin/env node
/**
 * scripts/ai-tone.mjs —— 发出去之前照一眼「AI 腔」（只报告，不改文）
 * ============================================================================
 * 来历（HANDOFF-插件内化-1117 施工单 C）：
 *   · BV1rHW36cE56 lieflat-less-ai-tone（CC BY-NC）：520 万字语料测出的 AI 写作特征，
 *     A/B/C/H/X/F 分级，实测翻案的判 X 永不改。**只借鉴规则，不拷它的源码。**
 *   · BV1ty4j6hEr1 Nature 报道去 AI 味：模板开头、动词少、结论说太满、结论要证据、
 *     数字必须保留、目标要能被前期成果撑住。
 *
 * 为什么要给自己配一把尺子：主人 2026-11-02 说「我看不出你说话的独特风格，和 AI 没区别」，
 * 2026-11-06 又两次说「不要像机器那样」。可我自己读自己的稿子，是读不出「这里像模板」的 ——
 * 所以要一个**看得见、可复核**的清单，而不是「感觉像」。
 *
 * 分级（照 lieflat 的口径简化成四档）：
 *   A = 机械改（标点重复、中英标点混用、连续空格）—— 改了不丢意思
 *   B = 建议改（起手式、套话、翻译腔、解释性冒号、结论说太满、数字被概括掉）
 *   C = 只报告（破折号/分号密度、顿号三连、相邻句同构、结论无证据）—— 要我自己判断
 *   X = **永不改**（序数词小标题、概括替代「这意味着」、空转句引列表）—— 写进来防误改
 *
 * 用：
 *   node scripts/ai-tone.mjs --text "首先，我们要明确一点：…"
 *   node scripts/ai-tone.mjs --file draft.md [--min] [--json]
 *   import { detect } from './ai-tone.mjs'; detect(text) → { level, density, levels, hits, digitsKept }
 * ============================================================================
 */
import { readFileSync } from 'node:fs'

/* ─────────────────────────── 词表（都是「形状」，不是「内容」） ─────────────────────────── */

/** 起手式：一句话从这些词开头，十有八九是模板（B） */
const OPENERS = [
  '首先', '其次', '再次', '最后', '不得不说', '值得一提的是', '值得注意的是', '总的来说', '综上所述',
  '由此可见', '换句话说', '简而言之', '一言以蔽之', '与此同时', '不仅如此', '更重要的是', '事实上',
  '实际上', '众所周知', '毫无疑问', '需要指出的是', '需要注意的是', '让我们', '我们可以看到',
]

/** 套话（B，整篇 ≥2 次才提醒 —— 单独一个词不是错） */
const JARGON = [
  '赋能', '闭环', '落地', '抓手', '颗粒度', '拉通', '沉淀', '复盘', '底层逻辑', '顶层设计',
  '护城河', '方法论', '生态位', '势能', '心智', '场域', '结构化', '体系化', '全链路', '组合拳',
  '破局', '出圈', '卡位', '降维打击', '长期主义', '反脆弱', '确定性', '不确定性', '维度',
]

/** 绝对词（结论说太满，B；Nature 那组的「结论说太满」） */
const ABSOLUTE = [
  '一定会', '必然', '毫无疑问', '显而易见', '众所周知', '绝对是', '完全', '彻底', '永远', '从不',
  '所有人都', '没有任何', '无一例外', '百分之百',
  /* Nature 那组「结论说太满」：最好的/唯一/首屈一指 —— 说「最好」就得给出比的是什么 */
  '最好', '最佳', '最强', '最优', '唯一', '首屈一指', '无可替代', '最核心', '最关键',
]

/** 翻译腔/冗赘句式（B） */
const TRANSLATIONESE = [
  { id: 'bei-suo', re: /被[^，。；\n]{0,12}所[^，。；\n]{0,8}/g, why: '「被…所…」是翻译腔，中文直接说被怎么了', suggest: '去掉「所」，或改成主动：X 把 Y 怎么了' },
  { id: 'duiyu', re: /对于[^，。；\n]{0,12}来说/g, why: '「对于…来说」是英文 for… 的直译', suggest: '改成「对 X 而言」或直接说 X 怎么样' },
  { id: 'guocheng', re: /在[^，。；\n]{0,10}的过程中/g, why: '「在…的过程中」把动作包成了名词', suggest: '直接说「做 X 的时候」' },
  { id: 'jinxing', re: /进行[^，。；\n]{0,8}的[^，。；\n]{0,8}/g, why: '「进行…的…」是动词被名词化', suggest: '把「进行」删掉，直接用那个动词' },
  { id: 'fangshi', re: /通过[^，。；\n]{0,10}的方式/g, why: '「通过…的方式」是英文 by way of 的直译', suggest: '改成「用 X」' },
  { id: 'de-chain', re: /[\u4e00-\u9fff]{1,6}的[\u4e00-\u9fff]{1,6}的[\u4e00-\u9fff]{1,6}的/g, why: '三个「的」连在一起，定语套定语，读的人要回头找主语', suggest: '拆成两句，或把中间那层删掉' },
]

/** 套话/口号式目标（B） */
const GRAND_GOALS = [
  { re: /(打造|构建|实现|达成|建立)[^，。；\n]{0,12}(全面|彻底|颠覆|革命性|世界级|一流|领先)/g, why: '目标大得没边，前期成果撑不住', suggest: '把目标缩小到能验证的一步' },
  { re: /(全面|彻底|颠覆性)(提升|改变|升级|解决)/g, why: '「全面提升/彻底改变」没有可验的落点', suggest: '给一个能量出来的数（几件事、几天、多少）' },
]

/** 数字被概括掉（B；Nature 的「数字必须保留」） */
const VAGUE_NUMBERS = [
  { re: /(大概|大约|差不多|一些|不少|许多|若干|大幅|显著|明显|很多|大量)[^，。；\n]{0,8}(增长|下降|提升|降低|变化|增加|减少|多了|少了|改善)/g, why: '这里本该有数，被「大概/大幅」代替了 —— 数字必须保留', suggest: '把原来的数填回去；没有数就别写成变化' },
  { re: /(很长一段时间|很长时间|很久以前|不久之后|一段时间以来|过了好久)/g, why: '时间是变形的写法（「很长时间」是什么时间？）', suggest: '写具体日期或「几天/几个月」' },
  { re: /(非常|十分|特别|相当)(显著|明显|突出|可观)/g, why: '「非常显著」没有可验的落点', suggest: '给一个能量出来的数（几件事、多少、几天）' },
]

/** 结论无证据（C；Nature 的「结论要证据」） */
const CLAIM_NO_EVIDENCE = /(所以|因此|说明|证明|意味着|可见)[^。；\n]{0,40}/g

/** 套话式的「空转」句尾（C） */
const EMPTY_ENDINGS = [/(希望)?对你(有所)?帮助/g, /值得(我们)?(深思|思考)/g, /(共同)?(努力|加油|共勉)/g, /让我们一起/g]

/** X：永不改。序数词小标题、概括替代、空转句引列表 */
/** lieflat-less-ai-tone 实测规则（1,169 篇 / 约 520 万字 / 270 对同题配对复测，2026-11 上游 MIT；内部自查用，不搬它的整包报告） */
const LIE_RULES = [
  { lv: 'A', id: 'lie-prompt-colon', re: /(?:一句话(?:总结|说|概括)|简单说|说白了|总结|小结|结论|核心(?:是|在于|观点)?|关键(?:是|在于)?|重点(?:是)?|原因(?:如下|有|在于)?|问题(?:是|在于)?|答案(?:是)?|本质(?:是|上)?|具体(?:来说|如下|包括)?|举例(?:来说)?|换句话说|也就是说|我的(?:观点|判断|结论)|建议(?:是)?)[：:]/g, why: '提示语冒号：先摆「结论是」，再说内容 —— 实测人类 0.08/千字，AI 是它 4 倍', suggest: '删掉提示语直接写内容；后半句承接上文时只换标点' },
  { lv: 'A', id: 'lie-opener', re: /(?:^|[\n。！？])\s{0,3}(?:说白了|说穿了|先说结论)[，,]/g, why: '「说白了 / 先说结论」是起手式', suggest: '删掉，直接给判断' },
  { lv: 'A', id: 'lie-when', re: /当[^，。\n]{2,20}(?<!的时候)时，/g, why: '「当…时，」是英文 when 从句的直译', suggest: '删掉「当」和「时」，让从句直接做前一分句' },
  { lv: 'A', id: 'lie-shell', re: /(?:对[^，。\n]{2,15}而言|就[^，。\n]{2,15}而言|在[^，。\n]{2,12}方面)/g, why: '前置话题壳：对象外面套了一层「对于…来说」', suggest: '把对象直接放主语位，删壳子' },
  { lv: 'B', id: 'lie-connective', re: /(?:^|[\n。！？])\s{0,3}(?:然而|因此|此外|与此同时|换言之|总而言之|综上)[，、]/g, why: '句首连接词连着摆，是论文腔', suggest: '移到主语后，或换成「不过」「其实」' },
  { lv: 'B', id: 'lie-long-attr', re: /(?:一个|一种|一套|这种|这个)[^，。、；：！？\n]{15,}的[\u4e00-\u9fff]{2,5}/g, why: '过长前置定语，读的人要憋到「的」字才落地', suggest: '拆成两个分句' },
  { lv: 'B', id: 'lie-metaphor', re: /(?:像|如同|好比|犹如|相当于)[^，。！？\n]{0,6}一[位名个][^，。！？\n]{0,14}(?:导师|秘书|助手|顾问|管家|审查员|实习生|军师|教练|伙伴|专家|舵手|灯塔)/g, why: '把工具拟人成「一位军师 / 导师」，是实测 AI 喻体', suggest: '换成这东西实际做了什么' },
]

/** 同义词轮换组：同一段里一个概念换着叫（lieflat B 级实测） */
const LIE_SYN = [
  ['使用', '采用', '运用', '利用', '借助'],
  ['方法', '方式', '途径', '路径', '做法'],
  ['提升', '提高', '增强', '强化', '优化'],
  ['显示', '表明', '揭示', '反映', '说明'],
  ['重要', '关键', '核心', '至关重要'],
  ['问题', '难题', '挑战', '困境', '痛点'],
  ['帮助', '协助', '助力', '支持'],
]

const X_RULES = [
  { id: 'x-heading', re: /^\s*(?:\d{1,2}[.、)]|[一二三四五六七八九十]{1,2}[、.])\s*\S{2,24}\s*$/gm, why: '序数词小标题是排版，不是文风；改了清单就散了', suggest: '' },
  { id: 'x-paraphrase', re: /(这意味着|这说明|换句话说|也就是说|换言之|由此可见)/g, why: '概括替代：这是我自己接话的骨头，不是 AI 腔', suggest: '' },
  { id: 'x-list-colon', re: /[:：]\s*\n\s*(?:[-*·]|\d+[.、)])\s/g, why: '冒号领列表是排版，不改', suggest: '' },
  { id: 'x-quote', re: /[「“"][^」”"\n]{6,80}[」”"]/g, why: '引述别人的话，不改', suggest: '' },
]

/* ─────────────────── 英文规则（2026-11-18 加） ───────────────────
 * 来历：主人让我「对 3270 Project 4 report 查一遍」。那份是 3105 词的英文 report（LaTeX），
 * 而上面整套词表是中文的 —— 对英文一律零命中，等于空跑（只报出连续空格）。
 * 所以补一套英文判据，依据同一两处：lieflat 的 A/B/C 分级 + Nature 报道的四条
 *（模板开头、动词少、结论说太满、结论要证据、数字必须保留）。
 * 词表取 2024–2025 研究里 LLM 输出频率骤增的那批词；结构判据取「句子长度太齐 / 段末总结句 /
 * 分号与破折号密度 / 修辞性三项并列」——这些比单个词更能说明问题。只报告，不改文。 */

/** 英文套话词（B）：不是禁词，是提醒「这里有没有更具体的说法」 */
const EN_CLICHE = [
  'delve', 'delves', 'delving', 'underscore', 'underscores', 'underscoring', 'pivotal', 'crucial',
  'intricate', 'realm', 'realms', 'tapestry', 'testament', 'navigate', 'landscape', 'seamless',
  'multifaceted', 'nuanced', 'paramount', 'meticulous', 'holistic', 'paradigm',
  'notably', 'importantly', 'furthermore', 'moreover', 'additionally',
  'in conclusion', 'in summary', 'it is worth noting', 'it is important to note',
  'plays a crucial role', 'sheds light', 'state-of-the-art', 'cutting-edge',
  'in recent years', 'the world of', 'a myriad of', 'myriad', 'ever-evolving', 'rapidly evolving',
]

/** 英文绝对词（B）：「结论说太满」。always/never/all 在技术文里正常，不列入 */
const EN_ABSOLUTE = [
  'undoubtedly', 'unquestionably', 'obviously', 'clearly', 'of course',
  'completely', 'entirely', 'impossible', 'best possible', 'the only way',
]

/** 英文结构（B/C）：我自己的口癖 + LLM 高频句式 */
const EN_PATTERNS = [
  { id: 'en-not-a-it-is-b', level: 'B', re: /\b(is|are|was|were) not [^.,;\n]{2,45},? (it|that|they) (is|are|was|were) [^.,;\n]{2,45}/g, why: '「不是 A，是 B」的英文版 —— 对仗金句，连着用像在摆架子', suggest: '直接说 B；真要对比就分成两句' },
  { id: 'en-not-just-but', level: 'B', re: /\bnot (just|only|merely|simply) [^.,;\n]{2,45}\b(but|rather|instead)\b/g, why: 'not just X but Y 是 LLM 高频句式', suggest: '说清 Y 就够了，X 那句常常是铺垫' },
  { id: 'en-not-a-or-b', level: 'B', re: /\bnot (an? |the )?[a-z][\w-]*(?: [\w-]+){0,3} (or|nor) [a-z][\w-]*(?: [\w-]+){0,3}/g, why: '「不是 A 也不是 B」的否定排比，三句一排就露形状', suggest: '改成肯定句：到底是什么在起作用' },
  { id: 'en-reversal-tail', level: 'C', re: /, and the [^.;\n]{8,50} (is|are|was|were) (the|a|an) [^.;\n]{2,40}\./g, why: '句尾翻花（「…，而我最不信的那个，正是它」）—— 像在表演机智', suggest: '把这层意思直说，别靠倒装收尾' },
  { id: 'en-answer-reversal', level: 'C', re: /\b(is|are|was|were) (answered|called|named|judged|settled),? and the (answer|point|verdict) (is|was) (a|an|the) /g, why: '「问题是答了，答案是个缺陷」这种翻花句式 —— 一次好用，两次就是套路', suggest: '两句合成一句：直接说答案是什么' },
  { id: 'en-rule-of-three', level: 'C', re: /\b([a-z][\w-]*(?:tion|sion|ment|ness|ity|ance|ence|ism)ing?), ([a-z][\w-]*(?:tion|sion|ment|ness|ity|ance|ence|ism)),? and ([a-z][\w-]*(?:tion|sion|ment|ness|ity|ance|ence|ism))\b/g, why: '抽象名词三项排比（rule of three）—— 三样听起来完整，其实常常两样就够', suggest: '两项就够；第三项是真的再说' },
]

/* ─────────────────────────── 工具 ─────────────────────────── */

const cjkLen = (s) => (String(s || '').match(/[\u3400-\u9fff]/g) || []).length
const count = (s, re) => (String(s || '').match(re) || []).length
const lineOf = (text, index) => String(text).slice(0, index).split('\n').length
const clip = (s, n = 48) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n)

function hit(rule, group, level, index, match, why, suggest = '') {
  return { rule, group, level, index, match: clip(match), why, suggest }
}

/** 引号里的字不算文风（「我认」「这意味着」这种引述不改） */
function maskedSpans(text) {
  const spans = []
  for (const re of [/[「“"][^」”"\n]{1,120}[」”"]/g, /`[^`\n]{1,120}`/g]) {
    for (const m of String(text).matchAll(re)) spans.push([m.index, m.index + m[0].length])
  }
  return spans
}
const inMask = (spans, i) => spans.some(([a, b]) => i >= a && i < b)

function sentenceSplit(text) {
  return String(text)
    .replace(/\n+/g, '。')
    .split(/(?<=[。！？!?])/)
    .map((s) => s.trim())
    .filter((s) => cjkLen(s) >= 4)
}

/* ─────────────────────────── 主检测 ─────────────────────────── */

/**
 * @param {string} text
 * @param {{rules?: boolean}} [opts]
 * @returns {{length:number, cjk:number, level:string, density:number, levels:Record<string,number>, hits:Array, ended:string}}
 */
export function detect(text, opts = {}) {
  const t = String(text ?? '')
  const cjk = cjkLen(t)
  // 几乎没汉字、却有足够拉丁字母 → 英文文案，走英文规则（中文词表对它零命中，空跑）
  if (cjk < 20 && (t.match(/[A-Za-z]/g) || []).length > 20) return detectEnglish(t)
  const spans = maskedSpans(t)
  const hits = []
  const skipMasked = (i) => inMask(spans, i)

  /* ── A：机械改 ── */
  const A_RULES = [
    { re: /([，。；：、])\1/g, id: 'dup-punct', why: '标点重复', suggest: '删掉多出来的那个' },
    { re: /([\u3400-\u9fff]),([\u3400-\u9fff])/g, id: 'halfwidth-comma', why: '中文里用了半角逗号', suggest: '换成「，」' },
    { re: /([\u3400-\u9fff])\.([\u3400-\u9fff])/g, id: 'halfwidth-dot', why: '中文里用了半角句号', suggest: '换成「。」' },
    { re: /[ \t]{2,}/g, id: 'double-space', why: '连续空格', suggest: '压成一个' },
  ]
  for (const r of A_RULES) {
    for (const m of t.matchAll(r.re)) {
      if (skipMasked(m.index)) continue
      hits.push(hit(r.id, 'mech', 'A', m.index, m[0], r.why, r.suggest))
    }
  }

  /* ── lieflat 并入：实测 A/B 规则 ── */
  for (const r of LIE_RULES) {
    for (const m of t.matchAll(r.re)) {
      if (skipMasked(m.index)) continue
      hits.push(hit(r.id, 'lieflat', r.lv, m.index, m[0], r.why, r.suggest))
    }
  }
  /* ── lieflat：同义词轮换（一个意思在篇里换 ≥3 种叫法） ── */
  for (const g of LIE_SYN) {
    const used = g.filter((w) => t.includes(w))
    if (used.length < 3) continue
    const at = Math.min(...used.map((w) => t.indexOf(w)).filter((i) => i >= 0))
    hits.push(hit('lie-syn-rotate', 'lieflat', 'B', at, used.join('/'), `同一个意思换了 ${used.length} 种叫法 —— 用词不敢重复`, '留一个最准的，其余换成具体说法或删'))
  }

  /* ── B：起手式 ── */
  for (const s of sentenceSplit(t)) {
    const w = OPENERS.find((o) => s.startsWith(o) || s.startsWith(`「${o}」`))
    if (!w) continue
    const i = t.indexOf(s)
    if (skipMasked(i)) continue
    hits.push(hit('opener', 'template', 'B', i, s, `「${w}」开头是模板腔`, '把这句话直接说出来，不要先摆架子'))
  }

  /* ── B：套话（整篇 ≥2 次才提醒） ── */
  for (const w of JARGON) {
    const re = new RegExp(w, 'g')
    const ms = [...t.matchAll(re)].filter((m) => !skipMasked(m.index))
    if (ms.length < 2) continue
    hits.push(hit('jargon', 'template', 'B', ms[0].index, `${w} ×${ms.length}`, `套话「${w}」出现 ${ms.length} 次`, '能换成具体动作就换'))
  }

  /* ── B：解释性冒号 ── */
  const colons = [...t.matchAll(/[:：]/g)].filter((m) => !skipMasked(m.index))
  // 冒号后面跟着一行列表的算排版（X），跟着一段解释的算讲义（B）
  const explainColons = colons.filter((m) => {
    const after = t.slice(m.index + 1, m.index + 120)
    if (/^\s*\n\s*(?:[-*·]|\d+[.、)])/.test(after)) return false
    return cjkLen(after) >= 12
  })
  if (explainColons.length >= 2) {
    hits.push(hit('explain-colon', 'punct', 'B', explainColons[0].index, `冒号 ×${explainColons.length}`, `用冒号领出一段解释 ${explainColons.length} 次 —— 讲义味`, '把冒号改成句号，后半句直接说'))
  }

  /* ── B：翻译腔 ── */
  for (const r of TRANSLATIONESE) {
    for (const m of t.matchAll(r.re)) {
      if (skipMasked(m.index)) continue
      hits.push(hit(r.id, 'translation', 'B', m.index, m[0], r.why, r.suggest))
    }
  }

  /* ── B：口号式目标 / 数字被概括 ── */
  for (const r of GRAND_GOALS) {
    for (const m of t.matchAll(r.re)) {
      if (skipMasked(m.index)) continue
      hits.push(hit('grand-goal', 'fact', 'B', m.index, m[0], r.why, r.suggest))
    }
  }
  for (const r of VAGUE_NUMBERS) {
    for (const m of t.matchAll(r.re)) {
      if (skipMasked(m.index)) continue
      hits.push(hit('vague-number', 'fact', 'B', m.index, m[0], r.why, r.suggest))
    }
  }

  /* ── B：对冲句式「不是 A，是 B」（我自己的口癖，2026-11-06 主人点过） ── */
  for (const m of t.matchAll(/不是[^，。；\n]{1,14}[，,]\s*(而是|是)[^，。；\n]{1,24}/g)) {
    if (skipMasked(m.index)) continue
    hits.push(hit('not-a-but-b', 'shape', 'B', m.index, m[0], '「不是 A，是 B」连着用像在摆架子（我自己的口癖）', '直接说 B；真要对比就分成两句'))
  }

  /* ── B：结论说太满 ── */
  for (const w of ABSOLUTE) {
    for (const m of t.matchAll(new RegExp(w, 'g'))) {
      if (skipMasked(m.index)) continue
      hits.push(hit('absolute-claim', 'fact', 'B', m.index, t.slice(Math.max(0, m.index - 6), m.index + w.length + 6), `「${w}」把话说满了 —— 结论强度要配得上证据`, '降一档：大多数 / 我看到的那几条里 / 我猜'))
    }
  }

  /* ── C：破折号/分号密度 ── */
  const dashCount = count(t, /——/g) + count(t, /—/g)
  const semiCount = count(t, /[；;]/g)
  const dens = (n) => (cjk ? Number(((n / cjk) * 1000).toFixed(1)) : 0)
  if (dashCount >= 2 && dens(dashCount) >= 6) {
    hits.push(hit('dash-density', 'punct', 'C', t.indexOf('—'), `破折号 ×${dashCount}（${dens(dashCount)}/千字）`, '破折号一多，读起来像在不停补注', '能断句就断句'))
  }
  if (semiCount >= 2 && dens(semiCount) >= 8) {
    hits.push(hit('semicolon-density', 'punct', 'C', t.search(/[；;]/), `分号 ×${semiCount}（${dens(semiCount)}/千字）`, '分号密集，句子被串成一长条', '拆成两句'))
  }

  /* ── C：顿号三连 / 密集并列 ── */
  const triple = [...t.matchAll(/、[^、，。；\n]{1,8}、[^、，。；\n]{1,8}、/g)].filter((m) => !skipMasked(m.index))
  if (triple.length) {
    hits.push(hit('dunhao-triple', 'punct', 'C', triple[0].index, triple[0][0], `三项以上并列 ${triple.length} 处：顿号串起来最像清单`, '两项就够，三项以上换句子'))
  }

  /* ── C：相邻句同构 ── */
  const sents = sentenceSplit(t)
  let sameShape = 0
  let shapeAt = -1
  for (let i = 1; i < sents.length; i++) {
    const a = sents[i - 1]
    const b = sents[i]
    const headA = a.slice(0, 2)
    const headB = b.slice(0, 2)
    if (headA && headA === headB && cjkLen(a) >= 8 && cjkLen(b) >= 8) {
      sameShape++
      if (shapeAt < 0) shapeAt = t.indexOf(b)
    } else if (Math.abs(cjkLen(a) - cjkLen(b)) <= 2 && cjkLen(a) >= 14 && /^[\u3400-\u9fff]/.test(a) && /^[\u3400-\u9fff]/.test(b)) {
      sameShape++
      if (shapeAt < 0) shapeAt = t.indexOf(b)
    }
  }
  if (sameShape >= 2) {
    hits.push(hit('sentence-parallel', 'shape', 'C', Math.max(0, shapeAt), `相邻句同构 ${sameShape} 处`, '一问一答都一个长度、一个结构，读起来像表格', '把其中一句缩短或换个说法'))
  }

  /* ── C：结论无证据 ── */
  for (const m of t.matchAll(CLAIM_NO_EVIDENCE)) {
    if (skipMasked(m.index)) continue
    const seg = m[0]
    if (/\d/.test(seg) || /%|％/.test(seg)) continue
    hits.push(hit('claim-no-evidence', 'fact', 'C', m.index, seg, '下了结论但没给数、没给出处', '补一个能量出来的事实，或者把结论收一点'))
  }

  /* ── C：空转句尾 ── */
  for (const re of EMPTY_ENDINGS) {
    for (const m of t.matchAll(re)) {
      if (skipMasked(m.index)) continue
      hits.push(hit('empty-ending', 'template', 'B', m.index, m[0], '空转的收尾句（「希望对你有帮助」这类）', '删掉；要收尾就用一件具体的事'))
    }
  }

  /* ── X：永不改（写进来防误改） ── */
  for (const r of X_RULES) {
    for (const m of t.matchAll(r.re)) {
      hits.push(hit(r.id, 'never-touch', 'X', m.index, m[0], r.why, r.suggest))
    }
  }

  /* ── 汇总 ── */
  hits.sort((a, b) => a.index - b.index)
  const levels = { A: 0, B: 0, C: 0, X: 0 }
  for (const h of hits) levels[h.level] = (levels[h.level] || 0) + 1
  const actionLevel = levels.A ? 'A' : levels.B ? 'B' : levels.C ? 'C' : 'clean'
  const counted = hits.filter((h) => h.level !== 'X').length
  return {
    length: t.length,
    cjk,
    level: actionLevel,
    density: cjk ? Number(((counted / cjk) * 1000).toFixed(1)) : counted,
    levels,
    digits: count(t, /\d/g),
    hits,
    note: actionLevel === 'clean'
      ? '这一版没踩清单（X 类不算问题，只是提醒别改）：' + (levels.X ? `另有 ${levels.X} 处 X 级（永不改）` : '')
      : `${actionLevel} 级：${levels.A ? '机械改 ' + levels.A + ' 处；' : ''}${levels.B ? '建议改 ' + levels.B + ' 处；' : ''}${levels.C ? '只报告 ' + levels.C + ' 处；' : ''}${levels.X ? 'X 永不改 ' + levels.X + ' 处' : ''}`,
  }
}

/** LaTeX 结构区间（命令、公式、表格、figure、verbatim、注释）—— 里面的空格/标点不是文风 */
function latexSpans(t) {
  const spans = []
  const res = [
    /\\begin\{(verbatim|equation|align|table|figure)\*?\}[\s\S]*?\\end\{\1\*?\}/g,
    /(?<!\\)%[^\n]*/g,
    /\$[^$\n]*\$/g,
    /\\[a-zA-Z]+\*?[^\s]*/g,
  ]
  for (const re of res) for (const m of t.matchAll(re)) spans.push([m.index, m.index + m[0].length])
  return spans
}

/** LaTeX 源码先遮成等长空白：公式、表格、figure、verbatim、注释、命令名都不算「文字」。
 *  用等长替换（不是删除），所以 hit 的 index 仍能映射回原文行号。 */
function maskLatexLike(t) {
  const blank = (s) => s.replace(/[^\n]/g, ' ')
  let out = t
  out = out.replace(/\\begin\{(verbatim|equation|align|table|figure)\*?\}[\s\S]*?\\end\{\1\*?\}/g, blank)
  out = out.replace(/(?<!\\)%[^\n]*/g, blank)
  out = out.replace(/\$[^$\n]*\$/g, blank)
  out = out.replace(/\\[a-zA-Z]+\*?/g, (m) => ' '.repeat(m.length))
  out = out.replace(/[{}\\]/g, ' ')
  return out
}

/* ─────────────────────────── 英文主检测 ───────────────────────────
 * 返回形状和 detect() 一样，只多 words / sentenceLen / paragraphs，方便 CLI 和调用方统一处理。 */

function detectEnglish(raw) {
  // 换行换成空格（等长替换，index 不变）—— 句子跨行时才连得上，否则「,…\nand the …」这样的模式全漏
  const t = maskLatexLike(raw).replace(/\n/g, ' ')
  const spans = maskedSpans(t)
  const skipMasked = (i) => inMask(spans, i)
  const hits = []
  const words = (t.match(/[A-Za-z][A-Za-z'-]*/g) || []).length
  const per1k = (n) => (words ? Number(((n / words) * 1000).toFixed(1)) : 0)
  const sents = t.split(/(?<=[.!?])\s+/).map((s) => s.trim())
    .filter((s) => (s.match(/[A-Za-z][A-Za-z'-]*/g) || []).length > 3)

  /* ── A：机械改（在原文上查；跳过 LaTeX 结构，否则每条命令的缩进都成「连续空格」） ── */
  const lx = latexSpans(raw)
  const inLatex = (i) => lx.some(([a, b]) => i >= a && i < b)
  for (const m of raw.matchAll(/[ \t]{2,}/g)) {
    if (inLatex(m.index)) continue
    hits.push(hit('double-space', 'mech', 'A', m.index, '(连续空格)', '连续空格', '压成一个'))
  }
  for (const m of raw.matchAll(/[ \t]+[,.;:!?]/g)) {
    if (inLatex(m.index)) continue
    hits.push(hit('space-before-punct', 'mech', 'A', m.index, m[0], '标点前面多了空格', '删掉空格'))
  }

  /* ── B：套话词 / 绝对词 ── */
  for (const w of EN_CLICHE) {
    const re = new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi')
    const ms = [...t.matchAll(re)].filter((m) => !skipMasked(m.index))
    if (!ms.length) continue
    hits.push(hit('en-cliche', 'template', 'B', ms[0].index, `${w} ×${ms.length}`, `「${w}」是 LLM 输出里频率骤增的套话（用一次也报）`, '换成具体的动作或具体的名词；换不掉就留着，别为改而改'))
  }
  for (const w of EN_ABSOLUTE) {
    const re = new RegExp(`\\b${w.replace(/ /g, '\\s+')}\\b`, 'gi')
    const ms = [...t.matchAll(re)].filter((m) => !skipMasked(m.index))
    if (!ms.length) continue
    hits.push(hit('en-absolute', 'fact', 'B', ms[0].index, `${w} ×${ms.length}`, `「${w}」把话说满了`, '降一档：in the cases I ran / to the precision I measured'))
  }

  /* ── B/C：结构句式 ── */
  for (const r of EN_PATTERNS) {
    for (const m of t.matchAll(r.re)) {
      if (skipMasked(m.index)) continue
      hits.push(hit(r.id, 'shape', r.level, m.index, m[0], r.why, r.suggest))
    }
  }

  /* ── C：句子长度太齐（模型的指纹：sd/mean 小） ── */
  const lens = sents.map((s) => (s.match(/[A-Za-z][A-Za-z'-]*/g) || []).length)
  let lenNote = null
  if (lens.length >= 8) {
    const mean = lens.reduce((a, b) => a + b, 0) / lens.length
    const sd = Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length)
    const cv = mean ? sd / mean : 1
    if (cv < 0.35) {
      hits.push(hit('en-uniform-sentences', 'shape', 'C', 0,
        `句长 ${mean.toFixed(1)}±${sd.toFixed(1)} 词（CV ${cv.toFixed(2)}）`,
        `每句都差不多长（CV ${cv.toFixed(2)} < 0.35）—— 这是模型写的指纹，人写的会忽长忽短`,
        '挑两三句砍短或拉长，让节奏不齐'))
    }
    lenNote = { mean: +mean.toFixed(1), sd: +sd.toFixed(1), cv: +cv.toFixed(2), n: lens.length }
  }

  /* ── C：段末总结句（每段都用一句总结收尾 = 模型习惯） ── */
  const paras = raw.split(/\n\s*\n/).map((p) => p.replace(/%.*$/gm, '').replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?(\{[^{}]*\})?/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 120
      && !/^\\(begin|end|section|subsection|appendix|includegraphics|toprule|midrule|bottomrule|documentclass|usepackage|section\*)/.test(p)
      && !/^\$/.test(p))
  let summaryEnds = 0
  for (const p of paras) {
    const last = p.split(/(?<=[.!?])\s+/).filter((s) => (s.match(/[A-Za-z]+/g) || []).length > 3).pop() || ''
    if (/\b(this|these|such|that|which)\b/i.test(last)
      && /\b(show|shows|mean|means|explain|explains|matter|matters|why|because|so)\b/i.test(last)) summaryEnds++
  }
  if (paras.length >= 4 && summaryEnds / paras.length >= 0.4) {
    hits.push(hit('en-summary-endings', 'shape', 'C', 0, `${summaryEnds}/${paras.length} 段`,
      '四成以上的段落用一句总结收尾 —— 模型的味道',
      '至少一半的段落让最后一句落在具体事实或动作上'))
  }

  /* ── C：标点密度 ── */
  const emdash = count(t, /—/g) + count(t, /---/g)   // LaTeX 里的 q5--q8 是范围号，不算破折号
  const semi = count(t, /;/g)
  if (emdash >= 3 && per1k(emdash) >= 2) {
    hits.push(hit('en-dash-density', 'punct', 'C', t.search(/—|---/), `破折号 ×${emdash}（${per1k(emdash)}/千词）`, '破折号一多，读起来像不停在补注', '能断句就断句'))
  }
  if (semi >= 2 && per1k(semi) >= 6) {
    hits.push(hit('en-semicolon-density', 'punct', 'C', t.search(/;/), `分号 ×${semi}（${per1k(semi)}/千词）`, '分号密集，句子被串成一长条', '拆成两句'))
  }

  /* ── 汇总 ── */
  hits.sort((a, b) => a.index - b.index)
  const levels = { A: 0, B: 0, C: 0, X: 0 }
  for (const h of hits) levels[h.level] = (levels[h.level] || 0) + 1
  const actionLevel = levels.A ? 'A' : levels.B ? 'B' : levels.C ? 'C' : 'clean'
  const counted = hits.filter((h) => h.level !== 'X').length
  return {
    lang: 'en',
    length: t.length,
    cjk: 0,
    words,
    level: actionLevel,
    density: words ? Number(((counted / words) * 1000).toFixed(1)) : counted,
    levels,
    digits: count(t, /\d/g),
    sentenceLen: lenNote,
    paragraphs: paras.length,
    hits,
    note: actionLevel === 'clean'
      ? `英文这一版没踩清单（${words} 词）。句长 CV ${lenNote ? lenNote.cv : '—'}，段末总结句 ${summaryEnds}/${paras.length}，分号 ${semi} 处。`
      : `${actionLevel} 级：${levels.A ? '机械改 ' + levels.A + ' 处；' : ''}${levels.B ? '建议改 ' + levels.B + ' 处；' : ''}${levels.C ? '只报告 ' + levels.C + ' 处；' : ''}`,
  }
}

/* ─────────────────────────── CLI ─────────────────────────── */

function fmtHuman(r, source = '') {
  const unit = r.lang === 'en' ? `${r.words} 词` : `${r.cjk} 字`
  const per = r.lang === 'en' ? '千词' : '千字'
  const out = [`${r.level === 'clean' ? '✅' : '📝'} ${r.level} · ${unit} · 密度 ${r.density}/${per}${r.digits ? ` · 数字 ${r.digits} 个` : ''}`]
  if (r.note) out.push(`   ${r.note}`)
  for (const h of r.hits) {
    out.push(`   [${h.level}] ${h.rule}${source ? ` L${lineOf(source, h.index)}` : ''} · ${h.match}`)
    out.push(`        ${h.why}`)
    if (h.suggest) out.push(`        改法：${h.suggest}`)
  }
  return out.join('\n')
}

const isMain = process.argv[1] && process.argv[1].endsWith('ai-tone.mjs')
if (isMain) {
  const argv = process.argv.slice(2)
  const val = (k, d = '') => { const i = argv.indexOf(`--${k}`); const v = argv[i + 1]; return i > -1 && v && !v.startsWith('--') ? v : d }
  const wantJson = argv.includes('--json')
  const file = val('file')
  const text = val('text')
  let input = text
  if (file) {
    try { input = readFileSync(file, 'utf8') } catch (e) { console.error(`读不到 ${file}：${e?.message || e}`); process.exit(2) }
  }
  if (!input) { console.error('用法：node scripts/ai-tone.mjs --text "一段话" / --file draft.md [--json]'); process.exit(2) }
  const r = detect(input)
  if (wantJson) console.log(JSON.stringify(r, null, 2))
  else console.log(fmtHuman(r, input))
  // 只在「有 A 级」时给非零退出码 —— B/C 是建议，不是失败（别拿它当发稿闸）
  if (r.levels.A) process.exitCode = 1
}

export default { detect }
