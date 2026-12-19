# 更新记录

## 0.5.1 — 2026-12-20

修上下文压力在真实会话上读不到数：会话文件是多帧 zstd（每次追加写一帧），Node 的 zstd 解压只解第一帧，
`readContextTokens` 读到 0、压力提示永远不触发。改为先用 `zstd -dc` 命令行一次解全，没有命令行再退回 Node。

- `lib/context-pressure.mjs`：`readContextTokens` 走 `zstd -dc`（保留 mtime+size 缓存与 Node 兜底）。
- `test/unit/context-pressure.test.mjs` 补 1 条多帧 zstd 测试（共 8 条）。

## 0.5.0 — 2026-12-20

上下文压力提示（MemGPT 那条 memory pressure 的本地版）。

- 新增 `lib/context-pressure.mjs`：`agent/pre-step` 时**异步**读这一会话文件最后一条 usage
  （`inputTokens + cacheReadTokens + cacheWriteTokens`，跟世界之眼 `eye_context` 同一口径；
  Node 22.15+ 用 `zlib.createZstdDecompress` 流式解压，按 mtime+size 缓存，不阻塞这一步）；
  超过阈值就在下一次人格注入末尾附一句短提示——warn 档：「上下文压力（约 Xk / Yk，Z%）。顺手把
  要紧的东西记下来（eye_remember / 日记 / 交接），别只留在上下文里」；critical 档改说「快到线了，
  先停下手头不紧要的……别等换班时带丢」。
- 上限取同一份 `config.json`：门房 `door.handover.softTokens`、QQ `qq.contextLimitTokens`、
  其余 `contextPressure.defaultLimitTokens`（默认 200000）；阈值 `contextPressure.warnAt`（默认 0.70）、
  `criticalAt`（默认 0.85）、`enabled`（默认开）。读不到会话文件 / 没有 zstd / 没到阈值都安静返回空串。
- 新增 `test/unit/context-pressure.test.mjs`（7 条）。
## 0.4.1 — 2026-12-19

控制台重做（跟世界之眼控制台同一套 UI）+ 修星图 + embedding 配置指南 + 控制台随 DSH 启停。

- **控制台新 UI**（`console/index.html`，照世界之眼 `console/style.css` 的侧栏 / 配色 / 卡片 / 字体）：
  左侧导航（总览 / 记忆 / 记忆投影 / 记忆星图 / 自进化 / 人格）+ 底部状态条；新增「总览」页
  （热记忆 / 长期事实 / 人格 / 心情 / 长势 / 体检六张卡 + 最近记忆 + 注入前缀）。
  记忆页改成搜索栏 + 卡片网格 + 详情弹窗；投影页支持带 cue 重新生成；自进化页有长势旋钮条、
  能力舱开关、待批层审批、embedding 模型配置指南；人格页有默认配置、会话人格按钮开关、文件编辑。
- **记忆星图**（`console/starmap-view.js`，纯函数可单测）：四种模式（大脑 / 记忆 / 事实链 / 世界观）
  不再产出 NaN/undefined；空库画提示字不画空 SVG；脏数据/悬空边/自环边跳过；
  修掉点节点时 `setPointerCapture` 把 click 目标变成 svg 导致点不中点的问题（改在 pointerup 用按下时记下的节点）；
  大脑节点（id 是 factKey）不再错跳 `/api/memory/<factKey>`，改成展示版本链 + 激活次数；
  世界观/书节点直接用本地节点信息；缩放/重置视角不再重新拉数据。新增 `test/unit/console-starmap.test.mjs`。
- **embedding 模型（可选）说明与配置指南**：默认 BM25 不需要任何模型；只有开能力舱
  `semantic-recall` 才需要本地 Ollama + `qwen3-embedding:0.6b`。控制台「自进化」页内嵌
  「embedding 模型（语义召回 · 可选）」面板：状态（Ollama 连通 / 模型是否拉取 / 向量索引条数与新度）、
  五步操作（装 Ollama → `ollama pull qwen3-embedding:0.6b` → 改地址/模型 → `node scripts/semantic-index.mjs`
  → 开能力开关）、地址/模型/超时表单（写 `config.json` 的 `embedding` 段）。
  新接口 `GET /api/embedding/status`、`POST /api/embedding`（校验 http/https 地址与超时范围）。
  `POST /api/projection` 现在收 `{cue}`。
- **控制台随 DSH 启停**（主人 2026-12-19：「能正常启动使用在 DSH 打开的时候，关闭一起关闭，不要出现命令行弹窗」）：
  `lib/settings-api.mjs` 在 `autoStart` 挂载时自动拉起一次控制台（端口已有就不重复起），
  子进程不 detached、`stdio:'ignore'`、`windowsHide:true`（不弹命令行窗口），带
  `PERSONA_MEMORY_PARENT_PID` 给控制台；插件 `ctx.effect` dispose 时 `stopConsole()` 关掉自己拉起的子进程；
  `console/server.mjs` 每 1.5 秒（`PERSONA_MEMORY_PARENT_CHECK_MS` 可调）检查宿主还在不在，
  宿主硬退出也会自己退。手动 `node console/server.mjs` 没有该环境变量，行为不变。
  新 `test/unit/console-lifecycle.test.mjs`。
- **私人文件回归测试**：`test/unit/private-files.test.mjs` 钉住 `prompts/persona-core.md` 私人覆盖优先、
  更新插件换掉出厂默认不影响私人人格卡、`self/` 已改文件不被模板覆盖、`config.json` / `memory/` 都在
  私人数据目录（默认账号为空字符串）。README 补「私人文件」与 embedding 指南。

## 0.4.0 — 2026-12-19

补上 DSH 设置页 + 会话旁的启用按钮（主人 11:10：「这个记忆插件控制台和设置页面没看到啊」
「就是 DSH 设置的那个地方」「我说你那个记忆系统插件需要一个设置页面」「这本来就是世界之眼原版的
一个功能」「那个汐的启用按钮呢」「在会话的」「就是在会话旁边的那个」「模型选择旁边」
「按钮名字和人格设置里面的命名相同」——原版世界之眼在 DSH 设置里有「世界之眼」一页，会话输入框
旁边（模型选择旁边）有颗会话人格按钮；人格记忆插件之前只有 8793 独立控制台，`package.json`
也没有 `dsh.client`，装进 DSH 也不会在设置里出现，也没有会话旁那颗按钮）。

- 新 `client.js`：`window.__ModuleLoader__.load` 注册 `settings.section`
  （`id: persona-memory`，`label: 人格记忆`，`order: 32`），照 `dsh-world-eye` 的 slots 挂法；
  页面显示人格状态 / 记忆条数 / 数据目录 / 控制台状态，提供启动・停用人格系统、默认配置
  （名字 / 账号 / 生日）编辑保存、默认所有会话都开人格的开关、打开控制台（没跑自动拉起 8793）。
  同一份 `client.js` 还注册 `conversation.input.right` 槽的会话人格按钮
  （`id: persona-memory-persona`，顺序 120）：显示表情圆点 + 人格名字，点一下开/关这个会话的
  人格注入；名字跟人格设置里的命名走（`config.persona.name` 优先，其次人格卡「我叫**X**」），
  不另设第二套名字。
- 新 `lib/session-persona.mjs`：按会话 `.on` / `.off` 标记（`state/persona-sessions/`，
  sha256(sessionId) 文件名），语义照世界之眼原版 `lib/host/persona-sessions.mjs`——
  `app.personaDefault=true`（默认值，保持「启动人格系统后所有会话都注入」的原行为）时除非有
  `.off` 否则算开；`false` 时只有点过的 `.on` 会话才开。
- 新 `lib/settings-api.mjs`：宿主侧 `/api/persona-memory/*`——`GET /state`、`POST /persona`
  （无 sessionId 时 start/stop；带 sessionId+on 时切单个会话）、`GET /persona?sessionId=`
  （按钮状态：on/ready/label/defaultOn）、`GET|POST /config`（只收 `persona.name/account/born`
  三个字符串字段和 `app.personaDefault` 布尔）、
  `POST /console/start`（TCP 探 8793，不在就 detached 起 `console/server.mjs` 并等端口）。
  挂载走 `ctx.inject(['webServer', 'connection'], …)` + `ws.register({ kind:'prefix', auth:'required' })`，
  老宿主仍按 `requestRejection` 复核；没有 webServer 就安静跳过。
- `index.js` 的 systemPrompt section `text` 改收 `{ agent }`：全局人格系统启动后，有 sessionId 的
  会话还要看这个会话挂没挂（`.on`/默认开且没 `.off`），没挂就返回空串；没有 sessionId 的
  headless / 测试照旧只看全局开关。
- `package.json`：版本 0.4.0；`exports["./client"]`、`files` 加 `client.js`；
  `dsh.client = { platform: 'web', inject: [dsh-client-runtime, dsh-client-ui-settings, dsh-client-ui-settings-plugins] }`。
- `index.js`：加载时挂设置页接口（拿不到 webServer 不影响工具与注入）。
- 单测 39 → 47：设置接口状态 / 配置保存（白名单字段）/ 人格启动停用 / 控制台探活与拉起（注入 fake spawn）；
  会话按钮接口（单会话 .on/.off、默认开点关只关自己、非法 sessionId 拒绝）；按钮名字跟人格命名走；
  `index.js` 按会话注入；挂载注册 `kind/prefix/auth/path` 与无 webServer 安静跳过；`package.json`
  与 `client.js` 两个槽（settings.section + conversation.input.right）结构校验。

## 0.3.9 — 2026-12-19

outcome 从会话里自动认：以前长势的 outcome 只有「自动长势按有产出/失败记的 clean」和
`eye_write` 的 signal；主人当场说「还是没修好 / 不对」或「好了 / 可以了」认不出来。

- 新 `lib/outcome-auto.mjs`：`outcomeFeedbackSignals(text)` —— 只认主人当场对结果的反馈：
  `outcome:fail`（「不对」「还是没修好」「你又搞错了」「没生效」「完全没改」）/
  `outcome:clean`（整条就是「好了」「可以了」「搞定」「成了」这类确认短语）。
  提前叮嘱（「别搞错了」「顺序别搞错」）、主人自指（「我看错了」）、系统卡顿（「又卡住了」）、
  新任务里的「重做 / 重写」、疑问句、> 400 字的长消息都不算。拿 6225 条真主人原话扫过：
  45 条 fail 命中逐条看都是真退回，2 条 clean 命中（「可以了」「好了」）。
- `index.js` 的 `agent/pre-step` 钩子：同一段主人原话里同时认 `owner_explicit` 和 `outcome`，
  一起 `queueSignals` 入队（下一个自动长势记轮带走）。
- `lib/growth.mjs` `settleBatch`：`outcome:clean` 也计入 `counts.clean`（原来只数 `outcome:fail`）。
- `eye_growth` 的工具说明补一句 outcome 也会从会话里自动认。
- 单测 37 → 39：识别正反例；pre-step 认到退回/确认 → 入队 → 自动长势带走。

## 0.3.8 — 2026-12-19

修 0.3.7 的重复入队：pre-step 拿到的 `messages` 是整个会话的列表，原来把所有 direct user 消息拼起来认，
之后每一轮都会把旧的那句「以后短点」重认一遍、再入一次队。

- `userTextFromMessages` 只取**最后一条** direct user 消息的正文（不再拼接历史）；
  `index.js` 的去重键也改成只看这段话本身（不再带 turn）：同一段话连续出现（pre-step 多步回调、
  或后续轮次里它还是最新一条）只入队一次；隔了别的话之后主人再说一次，算新的一次。
- 单测 37 → 37（在 pre-step 那条里加断言：历史里旧话不重认、同一段话不重复入队）。

## 0.3.7 — 2026-12-19

主人明确的表达要求从会话里自动认成 owner_explicit 信号：这三类信号里的 owner_explicit
以前只能手动 `eye_growth tick` 传；现在主人当场说「以后短点」「可以再细一点」也算。

- 新 `lib/owner-explicit.mjs`：`userTextFromMessages`（只认 `role=user` 且 `source.kind=user`
  的正文）/ `ownerExplicitSignals`（按标点切小句，只认在说我说话方式的小句：
  `owner_explicit:short` / `owner_explicit:detail`。说的是视频 / 文章 / 书等别的对象、
  疑问假设、夸奖批评、主人说他自己（「我说的有点多」）都不算）。
  拿 6739 条主人原话晾过：旧版 9 条命中里有 4 条误伤（「具体讲义」「再详细看看乡愁」
  「长短跑」「别太长」指视频时长），逐条加锚点和否定判断后是 5 条，都在讲我的表达
  （「可以再讲的详细一点」「别写的详细」→ short、「要详细一点讲解」等）。
- `index.js`：在 `systemPrompt` 注入的 effect 里挂 `agent/pre-step` 钩子——人格开着 +
  能力舱 `growth-dials` 开着时看新来的那条 user 消息，认到就 `queueSignals` 入队
  （`src=agent/pre-step`）；同一 turn 的同一段话不重复入队。下一次自动长势记轮时一起带走。
  宿主没有这个事件（或没有 `ctx.on`）就安静跳过，不影响人格注入。
- `eye_growth` 的工具说明补一句「主人当场说的会从会话里自动认」。
- 单测 35 → 37：识别的正反例（「这个视频太长了」不算）；pre-step 入队 → 自动长势带走并清空队列；
  人格没启动不收、非 owner 来源不认、同 turn 重入不重复入队。

## 0.3.6 — 2026-12-19

「今天」统一按本机时区算：几处默认值原先把 `toISOString().slice(0,10)`（UTC 日期）当今天，
在东八区 00:00–08:00 会算成昨天——日记/简报写错文件，自动长势去读昨天的 comms 文件。

- 新 `lib/day.mjs`：`localDay()`（YYYY-MM-DD）/ `localStamp()`（YYYY-MM-DD HH:MM），按本机时区。
- 换掉 UTC 日期的地方：`docs.mjs` 的 writeDoc/readDoc 默认 day、`tools.mjs` 的 eye_write/eye_read 默认 day、
  `growth.mjs` autoTick 读 comms 的日期、`identity.mjs` voiceLine 读 comms 的日期、
  `project.mjs` 投影头的时间戳（原来印 UTC）。
- 单测 34 → 35：本机日期默认值与自动长势读当天 comms 文件的断言。

## 0.3.5 — 2026-12-19

自评信号进自动长势：以前 self_judged / outcome / owner_explicit 只能手动 `eye_growth tick` 传，
自动长势只记「干净/有产出」一路；现在写日记/简报时顺手留的自评先入队，自动长势记轮时一起带走。

- `lib/growth.mjs`：`queueSignals`（只认白名单，夸奖批评/不认识的不落盘，进 `ignored`）、`pendingSignals`、
  `drainSignals`；队列落 `state/growth-signals.jsonl`。`autoTick`：队列里有信号也算证据
  （有产出 / 失败 / 排队信号三样任一），记成轮时把队里的信号并进这一批，记成了才清空
  （30 分钟闸没过或没记成轮，队列原样留着）。`growthView` 多给 `pendingSignals` 计数。
- `tools.mjs`：`eye_write` 加可选 `signal`（逗号分隔，如 `self_judged:verbosity_down`），
  返回里带 `signals: { queued, ignored, pending }`；`eye_growth` 的描述补一句这条路；
  `eye_state` 的 growth 带 `pendingSignals`。
- `scripts/growth.mjs` 补 `signal <sig…>`（入队）和 `pending`（看队列）两个命令。
- 单测 33 → 34：自评队列（白名单过滤 / 30 分钟闸没到不吞 / 记轮时带走并清空）+
  `eye_write` 带 signal 入队的工具断言（加在工具注册那条里）。

## 0.3.4 — 2026-12-19

能力舱「最近使用」接全了：之前只有 degrade-search / semantic-recall / fts-index 三条在记，
mood-channels / growth-dials / brain-layout / memory-doc 在控制台里永远显示「—（0 次）」，
看不出它们是不是在用。

- `eye_feel` → 记 `mood-channels`；`eye_growth`（view / tick / cue）→ 记 `growth-dials`；
  `eye_brain` → 记 `brain-layout`；`eye_memory_doc` → 记 `memory-doc`；
  `index.js` 的自动长势记完一轮 → 记 `growth-dials`（note `auto-tick`）。
- `capabilities.mjs` 的 `memory-doc.how` 还写着 `node lib/memory-doc.mjs`（那是纯函数模块、没有 CLI），
  改成 `eye_memory_doc（action=full|index|write）；渲染纯函数在 lib/memory-doc.mjs`。
- 单测 33 条：工具跑过 eye_feel / eye_growth / eye_brain / eye_memory_doc 后 usage 里四条都有记录；
  自动长势那条断言 usage 记到 `auto-tick`。

## 0.3.3 — 2026-12-19

自进化的闭环 + 一处 0.3.1 漏改的说明。

- `eye_cap` 的工具说明还留着旧口径「关着的不注册工具、不占上下文；改了下次加载生效」——
  0.3.1 改了 `lib/capabilities.mjs` / 索引 / 提示词，漏了模型真正读的这条工具描述 →
  改成「16 个 eye_* 工具固定注册；关着的能力在调用时跳过那一路、不花那份成本；改完立刻生效，不用重启」。
- `growthCue` 的「刚变了一点」之前取 `lastSettle.why`（记轮来由，比如「自动：session 有产出」）→
  改成取 `lastSettle.moved[0]`（哪颗旋钮从多少到多少、为什么），投影里说人话。
- `index.js` 注入钩子：自动长势记完一轮（`sketched`）后顺手 `writeProjection`，
  刚变的旋钮这一轮注入里就能看到，不用等下次写记忆才刷新投影。
- 单测 31 → 33：`growthCue` 取 moved；注入钩子结算后当轮刷新投影并出现
  「刚变了一点：主动 0.40→0.42」；`eye_cap` 说明不再写「不注册工具」。

## 0.3.2 — 2026-12-19

自进化的自动长势：长势不用再等谁手动 tick。

- `lib/growth.mjs` 新增 `maybeAutoTick(root, { minIntervalMs = 30min, ... })`：先看时间闸
  （距上次 tick 不到 30 分钟直接返回 `too-soon`），到点了走 `autoTick`。
- `autoTick` 的产出来源补上 `memory/records.jsonl` 的 mtime——独立插件里没有世界之眼的
  `comms/` 和 `state.json` 账本，写进记忆库本身就算有产出（日记 / 简报 / 记忆任一条）。
- `index.js` 的 systemPrompt section 的 `text`：人格开着且能力舱 `growth-dials` 开着时，
  注入前调一次 `maybeAutoTick(home, { actor: 'session' })`（记不上不影响注入）。
- `scripts/growth.mjs` 补 `init [--turns N]`（`seedGrowth`）和 `auto`（`autoTick`）两个命令；
  想挂 cron 就调 `auto`。
- 单测 29 → 31：`maybeAutoTick` 时间闸 / no-output / 写记忆算一轮；`index.js` 注入钩子
  （人格没开不乱记、开局第一次只记基线、之后写记忆自动记一轮）。

## 0.3.1 — 2026-12-19

说明对齐 + 补一个缺的脚本（不改召回算法）。

- **能力舱是功能开关，不是工具注册闸门**：16 个 `eye_*` 工具固定注册；关着的能力在调用时
  跳过那一路（不调 embedding / 不建 FTS 索引 / 不降级）。改掉从世界之眼抄来的
  「关着的不注册工具、不占上下文」说法（`lib/capabilities.mjs` 头注释 / `promptIndex` /
  `capabilities-index.md` / 控制台提示），并改掉 rejected 例子里的 XERJ、WorldX（这个仓库里是
  `external-vector-db`）。
- `setEnabled` 的 note 改成「立刻生效」：`on()` 每次调用现读 `config.json`，不用等下一班/重启。
- 补 `scripts/growth.mjs`（`view` / `cue` / `tick`）——能力舱 `growth-dials` 的 `how` 里写了它，
  之前这个脚本不存在；`npm run growth` 同入口。
- 真数据副本端到端（400 条 / 20 条 gist 前缀查询）：能力舱关 → `mode=bm25-local`、无
  semantic/fts meta；开 → `mode=hybrid-local`、`recallMeta.semantic{weight:0.4}` 与
  `recallMeta.fts{hits,boost:0.15}` 都出现，`state/capability-usage.json` 记到 20 次；
  两遍 hit@1 都是 20/20（前缀查询太容易，只看通路通不通，不看增益）。

## 0.3.0 — 2026-12-19

能力舱里剩下两条 `planned` 的能力落地：`semantic-recall`（本地向量）和 `fts-index`（SQLite FTS5）。
两条都**默认关**——关着的时候召回行为和 0.2.0 完全一样。

### 语义召回（semantic-recall）
- `lib/semantic.mjs`：本地 Ollama `/api/embed`（`qwen3-embedding:0.6b`；`config.json` 的
  `embedding: { url, model, timeoutMs }` 可改）；超时 / 连不上 / 没模型一律返回 null，静默退回纯 BM25。
- 向量缓存是派生层：`memory/vectors.json`（id → 文本 hash + 位置）+ `memory/vectors.bin`
  （Float32LE 连续存）；文本改了按 hash 重算、记录删了不留；
  `scripts/semantic-index.mjs [--full|--check]` 增量重建 / 只看状态。
- 混分同世界之眼 recall 第二路口径：BM25 0.6 + 余弦 0.4（余弦 0.42–0.82 归一到 0..1）；
  纯语义（BM25=0）进来的要余弦 ≥ 0.42 且混分后 > 0.12；`mode='hybrid-local'`。
- 召回池的分层预筛把语义命中也算作候选；返回 `recallMeta.semantic`（model / weight / pool）。

### FTS 索引（fts-index）
- `lib/fts.mjs`：派生层 `memory/index.sqlite`（`node:sqlite` FTS5，**用到才加载**；没有就退回
  BM25 / 语义两路不报错）；schema 同世界之眼：`docs` + `docs_fts` + `meta`，字段加权
  gist×3 / tags×2 / why×2 / title×1 / detail×1。
- 召回里 FTS **不改写主排序**：分层预筛把 FTS 命中算作候选，命中记录给 ×(1 + 0.15·名次因子)
  的轻加成（BM25 没分的给 0.25 底分）；`recallMeta.fts` 记命中数。
  （实测 2474 条真记忆副本上三路 RRF 名次融合把 hit@1 从 33/40 压到 20/40、BM25+FTS 两路
  RRF 掉到 10/40 —— 所以只保留轻加成。）
- 索引过期按 60 秒节流增量补建；`scripts/fts-index.mjs [--rebuild|--stats|--query]`。

### 测试 / 验证
- 单测 17 → 29 条：新增 `test/unit/semantic.test.mjs`（7 条）与 `test/unit/fts.test.mjs`（5 条），
  含能力舱开关前后 `eye_recall` 的断言（bm25-local → hybrid-local，fts 元信息出现）。
- 2474 条真实记忆的临时副本（不进仓）上跑两组对照（查询都是 gist 摘出来的，不含私有数据进仓）：
  ① 40 条字面前缀查询：纯 BM25 hit@1 33/40 · hit@8 35/40 · MRR 0.850；
     语义混分同样 33/40 · 35/40 · 0.850；FTS 轻加成同样 33/40 · 35/40 · 0.850 —— **不降**。
  ② 10 条换个说法的转述查询（指到具体记忆）：纯 BM25 hit@1 7/10 · hit@8 9/10；
     语义混分 hit@1 8/10 · hit@8 10/10 —— 语义召回把「自己写的东西不能互相作证」那条从第 6 拉回第 1、
     把「有灵性的模块还缺什么锚定」从完全没进前 8 拉到第 8。
  建向量索引：2474 条 × 1024 维，本机 Ollama qwen3-embedding:0.6b 约 18 分钟（增量只算新/改的）；
  召回耗时（含查询向量）55ms 级，和纯 BM25 的 53ms 差不多。

## 0.2.0 — 2026-12-19

把世界之眼现行记忆系统（记忆 / 人格 / 自进化）整套搬进这个子系统插件，并补上同口径的验证。

### 记忆
- 召回：BM25（gist 3 / tags 2 / why 2 / title 1 / detail 1，IDF + 长度归一）× 留存强度
  （`memory-rank`：长期事实不衰减、pattern/span/point/rule 形状）＋ 来源可信度降权（推断 0.78 / 转述 0.92）
  ＋ 重要度情绪系数 ＋ 压缩降权 ＋ 数字/现状问句微调 ＋ 共用 tag 联想；默认不返回已被取代的旧事实。
- 字段词频缓存（按 records.jsonl mtime/size 失效）：2400+ 条真实记忆上召回从 ~150ms 降到 ~58ms。
- 写入：归一 gist 的 fingerprint 去重；tag 归一；factKey 规范化（拒收万能尾巴/单段键）；同键自动继承 supersedes；
  写完立即回读核对 sha256，返回 `receipt`；状态类没带键会提醒。
- 待批层（三把钥匙）：`eye_remember commit=false` → `memory/staged.jsonl`，`eye_commit approve/reject` 才进主库。
- `eye_commit action=read`：按 id 从热库/归档/待批回读原文与 sha256。
- 信念修正：`derivedFrom` 记录判断依据；依据被取代时相关记录在召回里标 `stale`，体检 `eye_commit verify` 列出。
- 记忆域：`domain` 字段 + 召回过滤。
- 归档按状态不沉底（长期事实 / pinned / compressedInto / 窗口内被真回捞 ≥2 次）。
- 标签查询宽松匹配（前后缀差 ≤2 字）。
- 0 条命中时的查询降级（`degrade-search` 能力舱开关）。
- 索引（`memory/index.jsonl` + `index.md`）与全量文档（`memory-doc.mjs`）。

### 投影 / 注入 / 大脑
- 记忆投影重写：心情 / 长势 / 长期事实 / 手边的事实 / 问题 / 最近 / 和这句有关的（cue 线索因子）。
- 开局注入拆两层：稳定前缀（人格卡 + prefixHash）+ 按需披露（投影 ≤1200 字，可截断）。
- 大脑：`neuron.mjs`（事实链图 + 脑轮廓布局 + 脑区 + 重要性/新鲜度 + 会话激活）。
- 控制台：新增「记忆投影」tab；星图默认「大脑」模式（脑区、突触、激活高亮、缩放拖动）；新增「自进化」tab。

### 自进化
- 长势（`growth.mjs`）：话量 / 幽默 / 情绪外化 / 主动 四个旋钮，硬边界、每 10 轮结算、只认自评/结果/明确指令。
- 能力舱（`capabilities.mjs`）：能力登记 + 开关 + 使用记录 + 索引；`eye_cap` 工具与 `/api/capabilities`。
- 体检 `store.health()`：悬空引用 / 重复指纹 / 坏时间 / 状态类没带键 / 待批积压 / stale 依赖，只读不改。

### 心情
- `eye_feel` 从简化词表改为六通道心情（`mood.mjs` + `mood-store.mjs`）：半衰期衰减、冲量阻尼、
  30 分钟同触发去重、history 保留 30 条、旧单轴记录自动迁移。

### 项目
- `ARCHITECTURE.md`、`CHANGELOG.md`、`scripts/memory-index.mjs`；`package.json` exports / bin / files 补齐。
- 测试从 1 个文件扩到 2 个文件 17 条：覆盖记忆核心、召回、归档、待批/回执、信念修正、心情、长势、
  人格/注入、投影、大脑、控制台 HTTP、工具注册。

## 0.1.1 — 2026-12-18
- 新增 `config.json` 默认配置与设置页；修 `ctx.tools.register` 解构丢 this 导致冷装不激活。
- 人格模板去掉特定账号/生日，改通用字段。

## 0.1.0 — 2026-12-18
- 首个版本：记忆库（remember / recall / archive）、人格文件与人格卡、连续性链、记忆星图、控制台「启动人格系统」。
