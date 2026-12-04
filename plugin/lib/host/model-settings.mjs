import { KIND_LABEL, MAX_MODEL_CANDIDATES, MODEL_KINDS, checkSelection, describeSelection, enrichModelOptions, fallbacksKey, normalizeSelection, readModelPage, writeModelCursor, writeModelOverlay } from '../model-config.mjs'

export function setupModelSettings({ ctx, cfg, world }) {
  /* ── 运行时思考档位（2026-10-31 18:0x 主人：「候选的模型没法点开思考程度的设置」）──
   * DeepSeek 官方的思考档位是 adapter 自带的（off/low/high/max），模型页 YAML 里
   * 没写 reasoningEfforts —— 只读 YAML 会拿到空列表，设置页就把「思考」下拉灰掉。
   * 这里拿 DSH 自己的 llm 服务，等同设置页「模型」看到的那份能力；拿不到就退回
   * 模型页 YAML（enrichModelOptions 内部兜底），不影响设置页其他部分。 */
  let liveLlm = null
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['llm'], (lctx) => {
        try { liveLlm = lctx?.llm || lctx?.get?.('llm') || null } catch { liveLlm = null }
      })
    } else {
      liveLlm = ctx?.llm || ctx?.get?.('llm') || null
    }
  } catch { /* 没有 llm 服务就只用模型页 YAML */ }
  /** 模型页 + 运行时档位：设置页、eye_model 的选项都从这一份来 */
  const modelPageLive = () => enrichModelOptions(readModelPage(), liveLlm)
  /** 拿一份「带运行时档位」的模型页来验选择（保存前用，避免把不支持的档位写进去） */
  const checkSelectionLive = async (sel) => checkSelection(sel, { page: await modelPageLive() })

  /* ── 模型候选（2026-10-30 21:40 主人：设置里能删/加 1~3 个，用来降级调用）────
   * 第 1 个仍存 model.wake / model.door（旧配置、工具、主选下拉都还认它），
   * 第 2、3 个存 model.wakeFallbacks / doorFallbacks。设置页和 eye_model 共用这一条保存路径：
   * 先逐个验（模型页里有没有、provider 定义抄不抄得到），再写 config + overlay，游标归零。 */
  /* 2026-11-01 17:4x（门房连续秒退事故）：config 是 core.updateConfig 的 deepMerge 写的，
   * patch 里**没带**的键会保留旧值。所以把门房从「带思考档位的模型」换成不报档位的免费
   * 模型时，旧的 reasoningEffort:'max' 会悄悄跟着留下来，下一班直接
   *   provider "zhipu-glm" model "glm-4.5-flash" does not support reasoning effort "max"
   * 秒退（门房一声不吭，看起来像"起不来"）。
   * 写 config 前统一过一道：档位要么有值、要么显式 null（deepMerge 用 null 覆盖掉旧值，
   * 读回来 normalizeSelection 会把 null 当空丢掉）。 */
  const stampEffort = (sel) => (sel ? { ...sel, reasoningEffort: sel.reasoningEffort || null } : null)
  const saveModelCandidates = async (kind, rawList = []) => {
    if (!MODEL_KINDS.includes(kind)) return { ok: false, error: `kind 只能是 ${MODEL_KINDS.join(' / ')}` }
    const list = []
    for (const raw of Array.isArray(rawList) ? rawList : []) {
      const s = normalizeSelection(raw)
      if (!s) continue
      const k = `${s.provider}/${s.model}/${s.reasoningEffort || ''}`
      if (list.some((x) => `${x.provider}/${x.model}/${x.reasoningEffort || ''}` === k)) continue
      list.push(s)
    }
    if (list.length > MAX_MODEL_CANDIDATES) return { ok: false, error: `最多放 ${MAX_MODEL_CANDIDATES} 个候选` }
    // 2026-10-31 18:0x：验的时候用「模型页 + 运行时档位」那份，DeepSeek 官方的
    // off/low/high/max 才不会因为 YAML 里没写就被拒（主人要能改思考程度并保存成功）。
    const livePage = await modelPageLive()
    for (const [i, s] of list.entries()) {
      const chk = checkSelection(s, { page: livePage })
      if (!chk.ok) return { ok: false, error: `第 ${i + 1} 个候选：${chk.error}` }
    }
    const cur = cfg()
    const nextBlock = { ...(cur.model || {}) }
    nextBlock[kind] = stampEffort(list[0])
    nextBlock[fallbacksKey(kind)] = list.slice(1).map(stampEffort)
    world.updateConfig({ model: nextBlock })
    const f = writeModelOverlay(world.root, kind, list[0] || null)
    writeModelCursor(world.root, kind, 0)
    world.logLine(`${KIND_LABEL[kind] || kind}模型候选 → ${list.map((s) => describeSelection(s)).join(' → ') || '（清空）'}${f ? `（${f}）` : ''}`)
    return { ok: true, file: f, candidates: list }
  }
  return { modelPageLive, checkSelectionLive, saveModelCandidates }
}
