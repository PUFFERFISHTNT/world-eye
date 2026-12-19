# 架构

`persona-memory` 只做人格 + 记忆。模块按职责分开，纯函数不碰 I/O，方便单测和离线验证。

```
index.js                DSH 插件入口：建 store、注册工具、挂设置页接口、注入 systemPrompt section（按会话开关；人格开着时顺手 maybeAutoTick 记长势，结算后刷投影）
client.js               浏览器半端：DSH 设置 →「人格记忆」页 + 会话输入框旁的会话人格按钮
tools.mjs               16 个 eye_* 工具（参数根 type:'object' + additionalProperties:false）
cordis.patch.yml        bundle patch（world-eye-persona-memory）
prompts/persona-core.md 每轮人格卡默认文本（数据目录里的同名文件可覆盖）
lib/
  store.mjs             记忆库：records.jsonl 只追加；BM25 召回；归档；待批/回执/回读；索引；体检
  memory-rank.mjs       召回留存强度（exp(-t/S)）与查询意图纯函数
  degrade-search.mjs    0 命中时的查询降级（砍虚词再搜）
  semantic.mjs          语义召回：Ollama embedding 客户端 + 向量缓存（派生层）+ 余弦混分
  fts.mjs               第三路召回：SQLite FTS5 派生索引（node:sqlite 用到才加载）+ 候选查询
  tags.mjs              标签归一（写入）与宽松匹配（查询）
  memory-doc.mjs        全量记忆 markdown（按天分组、时间倒序、含归档）
  memory-api.mjs        宿主/手机端可挂的记忆 HTTP 口（projection + POST）
  project.mjs           记忆投影（cue 线索因子；自动刷新 memory/projection.md）
  mood.mjs              六通道心情的物理层（半衰期 / 冲量 / 阻尼）
  mood-store.mjs        心情持久层（衰减、旧单轴迁移、history）
  neuron.mjs            事实链图、大脑布局（ lobes / bx-by 坐标）、激活
  day.mjs               本机日期（localDay / localStamp；别拿 UTC 的 toISOString 当「今天」）
  growth.mjs            自进化长势（四个旋钮 + 硬边界 + 10 轮结算；autoTick / maybeAutoTick 自动记轮；自评信号队列 queueSignals/pendingSignals/drainSignals；cue 说清动了哪颗旋钮）
  owner-explicit.mjs    主人的明确表达要求（「以后短点 / 再细一点」）→ owner_explicit 信号（pre-step 读 user 消息，只认在说我说话方式的小句）
  capabilities.mjs      能力舱登记表 + 开关 + 使用记录 + 索引
  persona.mjs           人格文件、模板、人格卡、连续性链、启动/停用
  session-persona.mjs   会话人格按钮的 .on/.off 标记（默认全开 / 单会话开关 / 按钮名跟人格命名走）
  settings-api.mjs      DSH 设置页宿主接口 /api/persona-memory/*（状态 / 启动停用 / 默认配置 / 会话按钮 / 拉起控制台）
  identity.mjs          连续性链（哈希链 + 人格指纹）
  context.mjs           开局注入：稳定前缀（人格卡）+ 按需披露（投影短快照）
  docs.mjs              简报/日记/信/自我文档读写
  worldview.mjs         世界观判断 + 书知识点网
  config.mjs            默认配置（通用值）+ 设置页可写
console/
  app.mjs               HTTP 路由（不监听，可单测）
  server.mjs            只负责 listen
  starmap-view.js       记忆星图纯渲染（brain / memory / facts / world；无 DOM 依赖，可单测）
  index.html            控制台单页（总览 / 记忆 / 投影 / 星图 / 自进化 / 人格；跟世界之眼控制台同一套 UI）
```

## 数据流

1. **写**：`eye_remember` → `store.remember` → 归一标签 / 算 fingerprint（归一 gist）去重 / 解析 factKey /
   写 `supersedes` → 追加 `memory/records.jsonl` → 立刻回读核对 sha256（`receipt`）→ 记激活 →
   刷 `memory/card.md` 与 `memory/projection.md`。
   `commit=false` 走 `store.stage` 进 `memory/staged.jsonl`，`eye_commit action=approve` 才回主库。
2. **读**：`eye_recall` → 取热库（或 `deep=true` 连归档）→ 默认滤掉已被取代（显式 supersedes + 同 factKey 只认最新）→
   BM25（字段加权 tf 缓存 + IDF + 长度归一）→ 乘留存强度（`memory-rank`）→ 来源可信度 / 重要度情绪 /
   压缩降权（`compressedInto`）/ 数字与现状微调 / 共用 tag 联想 → `formatResults` 做摘要与字符预算 →
   记命中（`state/recall-hits.json`：`{n,last}`）和激活。
3. **归档**：`eye_archive` / `scripts/memory-index.mjs` → 按**状态**判（长期事实 / pinned / 已压进粗条 /
   最近窗口内被真回捞 ≥2 次不沉底）→ 原样追加进 `memory/archive/records-YYYY-MM.jsonl`，从热库移除；
   `restore` 或 `eye_commit action=read` 能按 id 找回来。
4. **注入**：`buildContextSection` 读人格卡 + `memory/projection.md` 并在预算内截断；
   人格系统未启动（`state/persona.json` enabled=false）时不注入任何字。前缀 hash 只在人格卡变化时变。
5. **大脑**：`neuron.buildGraph` 按 factKey 聚节点（版本链 + 跨键 supersedes）；
   `brainLayout` 把同对象前缀的节点分团装进脑轮廓（越新越外圈）；
   `loadActivation` 读 `state/memory-activation.jsonl`，`attachActivation` 把当前会话（`state/session.json`）
   或最近 2 小时内被召回/写入的节点点亮。

## 关键设计取舍

- **只追加**：任何"改口"都是新增一条 + `supersedes`/`factKey`，旧版本字节不动；归档也只搬不删。
- **写入不调模型**：保存原文与出处，不靠抽取摘要，避免抽取错误变成未来认知。
- **检索入口 ≠ 已提交**：待批层与主库分开；召回默认只看主库。
- **证据分层**：`evidence`（witnessed/relayed/inferred）进排序降权；缺失字段走默认，不迁移旧记录。
- **可复核**：写入回执带 sha256；`eye_commit action=read` 按 id 回读原文；体检 `action=verify` 只读。
- **自进化在边界里**：长势四旋钮硬边界写死；夸奖/批评不进参数，只进记忆；阶段只夹显示值。
- **不做**：夜间自动整理（已按用户要求关闭，不随插件分发）、小屋/世界流水、外部向量库（千条级用不上）。

## DSH 集成

`index.js` 导出 `name` / `inject=['tools']` / `apply(ctx)`。`ctx.tools.register(def)` 逐个注册工具
（注意保持 `ctx` 方法调用，不要解构后再裸调）。

- `ctx.inject(['systemPrompt'])`：注册 order 900 的 section，文本由 `buildContextSection` 现算；
  人格系统启动后，带 sessionId 的会话还要看 `session-persona` 的 `.on` / 默认开且没 `.off`，
  没挂就返回空串；没有 sessionId 的 headless 只按全局开关。
- `ctx.inject(['webServer', 'connection'])`：挂 `/api/persona-memory/*`（`auth: 'required'`），
  给 `client.js` 的设置页和会话人格按钮用；拿不到 webServer 就安静跳过。
- `client.js` 注册两个槽：`settings.section`（id `persona-memory`，标签「人格记忆」）和
  `conversation.input.right`（id `persona-memory-persona`，会话旁那颗人格按钮）。

## 测试

- `node --test test/unit/*.test.mjs`：核心记忆、召回、归档、待批/回执、信念修正、心情、长势、
  人格/注入前缀、投影、大脑、控制台 HTTP 路由、工具注册（16 个）。
- 冷装：`npm pack` → 独立 `DSH_HOME` 里 `dsh plugin add` → `--dump-config` 有
  `world-eye-persona-memory` → 起 web profile 无报错。
