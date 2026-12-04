/**
 * kernel/registry.mjs —— R1「抽注册器」
 * ============================================================================
 * 从 index.js 里把「工具怎么挂到宿主」这一小段抽出来，行为一字不变：
 *   · QQ 轻班白名单过滤（config.qq.tools，空清单回默认）
 *   · 参数表根永远 type:'object'、未知字段拒绝、嵌套 object 默认 additionalProperties:true
 *   · 输出统一走 textOutput、返回值过 safe() 变纯数据
 *   · 可选能力走 toolIfCap 闸（关着就不挂，调用时再核对一次开关）
 *   · 宿主没有 ctx.tools.register 时只告警、不抛
 *
 * 这一轮只抽注册器：不自动注册、不做 async apply、不动任何工具的业务逻辑。
 * 对照基线见 test/baseline/out/matrix.json（R0 捕获的 name/描述/Schema/output）。
 */

import { readFileSync } from 'node:fs'

/**
 * 按班解析 QQ 工具白名单。
 * @param {object} o
 * @param {boolean} o.isQqLane 不是 QQ 班 → null（不过滤）
 * @param {string} o.home 世界之眼根目录（用来读 config.json）
 * @param {string[]} o.fallback 读不到/空清单时用的默认清单
 * @param {Function} [o.readFile] 可注入，测试用
 * @returns {Set<string>|null}
 */
export function resolveQqAllowed({ isQqLane, home, fallback, readFile = readFileSync } = {}) {
  if (!isQqLane) return null
  try {
    const c = JSON.parse(readFile(`${home}/config.json`, 'utf8'))
    const list = c?.qq?.tools
    // ⭐ 空数组 = 没配 = 回默认（旧行为，别改成「什么都不挂」）
    if (Array.isArray(list) && list.length) return new Set(list.map(String))
  } catch { /* 读不到就用默认清单 */ }
  return new Set((fallback || []).map(String))
}

/**
 * 造一对注册函数 {tool, toolIfCap}。参数全部由入口注入，这里不读全局。
 * @param {object} o
 * @param {Function|null} o.register 宿主的 ctx.tools.register
 * @param {Set<string>|null} [o.qqAllowed] QQ 白名单；null = 不过滤
 * @param {(id:string)=>boolean} [o.capEnabled] 可选能力是否开着
 * @param {object} o.textOutput 宿主输出格式
 * @param {(v:any)=>any} [o.safe] 返回值纯数据化
 * @param {(msg:string)=>void} [o.warn] 告警口
 */
export function makeToolRegistrar({
  register,
  qqAllowed = null,
  capEnabled = () => true,
  textOutput,
  safe = (v) => v,
  warn = () => {},
} = {}) {
  const tool = (spec) => {
    if (qqAllowed && !qqAllowed.has(spec.name)) return null // QQ 轻班：不用的工具不挂
    // ⭐ parameters 直接给宿主的是 JSON Schema：根必须是 object，参数表放 properties，
    //    未知字段一律拒绝；嵌套 object 没写 additionalProperties 的补 true（旧行为）。
    const props = spec.parameters || {}
    for (const v of Object.values(props)) {
      if (v && v.type === 'object' && v.additionalProperties === undefined) v.additionalProperties = true
    }
    const parameters = { type: 'object', properties: props, additionalProperties: false }
    const def = {
      name: spec.name,
      description: spec.description,
      parameters,
      output: textOutput,
      async execute(args) { return safe(await spec.execute(args || {})) },
    }
    if (typeof register !== 'function') {
      warn(`ctx.tools.register 不在 —— 工具 ${spec.name} 没挂上`)
      return null
    }
    return register(def)
  }

  const enabled = id => {
    try { return capEnabled(id) === true } catch { return false }
  }
  const toolIfCap = (id, spec) => enabled(id) ? tool({
    ...spec,
    async execute(args) {
      if (!enabled(id)) return { ok: false, error: 'capability_disabled', capability: id }
      return spec.execute(args)
    },
  }) : null

  return { tool, toolIfCap }
}
