# dsh-world-eye-persona-memory · 人格记忆子系统插件

世界之眼的**人格 + 记忆**子系统，做成一个独立 DSH 插件：可单独安装、启用，不依赖
`plugin/` 里的其他系统（不刷视频、不发布、不接飞书/QQ、不带小屋和设备）。

它是一套完整的本地记忆栈，零第三方依赖：

| 子系统 | 是什么 |
| --- | --- |
| **记忆** | 只追加的 `memory/records.jsonl`；BM25 召回（字段加权 + IDF + 留存强度 + 来源可信度）；归档（按状态不沉底，一条不删）；待批层与写入回执（写 → 批 → 读三把钥匙）；原文回读；索引与全量文档 |
| **人格** | `self/` 那组文件（identity / anchor / style-rules / voice / privacy / questions / taste / capabilities / goals / revisions）、每轮人格卡、连续性链与人格指纹；控制台按钮启动 |
| **开局注入** | 稳定前缀（人格卡，hash 可核）+ 按需披露（记忆投影短快照，≤1200 字）；人格没启动就一个字不注入 |
| **记忆投影** | 一屏快照：心情 / 长势 / 长期事实 / 手边的事实 / 还没想通的问题 / 最近 / 和这句有关的（按 cue 挑）；每次写完自动刷新 |
| **记忆大脑** | 事实链聚节点、同前缀分团、分脑区；重要性 + 新鲜度（越重要越醒目、越新越外圈）；召回/写入记激活，图上点亮当前会话用到的记忆 |
| **心情** | 六通道（火/伤/乐/窘/趣/乏）各带半衰期；冲量与阻尼由词表和劲头算出来，不手填；30 分钟内同触发不重复计分 |
| **自进化** | 长势（四个表达旋钮在硬边界里每 10 轮缓慢漂移，只认自评/结果/明确指令；人格开着时每轮注入按 30 分钟闸自动 tick，上次 tick 后写过记忆/日记/简报算一轮；自评信号在写日记/简报时随手入队（eye_write 的 signal），自动 tick 记轮时一起带走；主人当场说「以后短点 / 再细一点」或「还是没修好 / 好了」由会话 pre-step 自动认成 owner_explicit / outcome 信号入队）＋ 能力舱（可选能力登记与开关）＋ 自我文档（revisions/questions/capabilities） |
| **体检** | 只读自愈评分：悬空引用 / 重复指纹 / 状态类没带键 / 依赖已失效的判断 / 待批积压 |

## 人格系统：按钮启动

装好插件**不等于**启用人格。人格系统默认关着：

- 控制台「人格」页有一颗 **「启动人格系统」** 按钮（`POST /api/persona/start`，也等于 `eye_persona action=start`）。
- 按下去：建 `self/` 模板 → 登记第一条连续性链（`state/continuity.jsonl`）→ `state/persona.json` 的 `enabled=true`。
- 启用之后，插件才把人格卡 + 记忆投影短快照作为 systemPrompt section 注入每一轮会话；再按一下（停用）就不再注入。

## 记忆怎么搜、怎么记

- **记**：`eye_remember` 落一行 JSON，写完立刻回读核对（`receipt.committed=true` 才算数）。
  同句（按归一后的 gist）不重复写；带 `factKey="对象.方面"` 时旧的自动被取代（不删、不覆盖，新记录写 `supersedes`）。
  状态/进度类的话没带键会在返回里提醒。`commit=false` 只进待批层，`eye_commit action=approve` 才进主库。
  `derivedFrom` 记下判断依据了哪几条，那些被取代后这条会标 `stale`。
- **搜**：`eye_recall` = BM25（gist 3 / tags 2 / why 2 / title 1 / detail 1 + IDF + 长度归一）
  × 留存强度（长期事实不衰减；`exp(-age/S)` 吃重要度/情绪/形状/回捞次数）
  × 来源可信度（推断 0.78 / 转述 0.92）+ 重要度情绪 + 共用 tag 联想 + 问数字/问现状微调。
  默认**不返回已被取代的旧事实**，`deep=true` 才翻归档和旧版本；0 条时能力舱 `degrade-search` 会砍虚词再试。
  能力舱 `semantic-recall` 开着且本地向量索引在（`memory/vectors.json`）时，字面分再和本地
  embedding（Ollama `qwen3-embedding:0.6b`）相似度按 0.6/0.4 混分；拿不到查询向量就静默退回纯 BM25。
  能力舱 `fts-index` 开着且 `memory/index.sqlite` 在时，第三路 FTS5 候选并入候选集，
  给 FTS 命中的记录一个很轻的名次加成（最多 +15%，不改写主排序；实测三路 RRF 会把
  BM25 的强字面命中压平，hit@1 从 33/40 掉到 20/40，所以不采用）；索引过期按 60 秒节流增量补建。
- **归档**：按状态判——长期事实 / pinned / 已压进粗条 / 最近 120 天内被真回捞 ≥2 次都不沉底；
  搬走只挪进 `memory/archive/`，`deep=true` 或 `eye_commit action=read` 随时能找回来。

## 上下文压力提示

上下文用到上限的阈值时，在人格注入末尾附一句提醒（MemGPT memory pressure 的本地版）：

- 来源：`agent/pre-step` 时异步读当前会话文件最后一条 usage（`inputTokens + cacheReadTokens + cacheWriteTokens`），
  按会话 id 找 `$DSH_HOME/sessions/*/session-<id>/session.v4.jsonl.zstd`；读不到就安静跳过、不影响注入。
- 上限：门房读 `config.door.handover.softTokens`，QQ 读 `config.qq.contextLimitTokens`，其余用
  `contextPressure.defaultLimitTokens`（默认 200000）。阈值 `contextPressure.warnAt` 默认 0.70、
  `criticalAt` 默认 0.85；`enabled: false` 可关。
- 文案：warn 档提醒先把要紧的事写进 `eye_remember` / 日记 / 交接；critical 档说明快到线了、先收尾再继续。
- 会话文件是多帧 zstd（每次追加写一帧）：读它用 `zstd -dc` 命令行一次解全；没有命令行时退回 Node 22.15+ 的 zstd 解压（只拿得到第一帧）。都没有或读不出 usage 时不提示。

## 安装

需要 Node.js 22.13+。这个包没有第三方依赖。

**A. bundle 方式**（推荐，跟 DSH 的 bundle 机制走）

```sh
cp -R persona-memory "$DSH_HOME/profiles/desktop/node_modules/dsh-world-eye-persona-memory"
# 在 profile 的 package.json 里把 dsh.profile.bundles 加上 "dsh-world-eye-persona-memory"
# 重启 DSH（Host 启动时才会 import index.js）
```

**B. 插件目录 + overlay 方式**

```sh
cp -R persona-memory "$DSH_HOME/plugins/dsh-world-eye-persona-memory"
# 在 profile 的 cordis.patch.yml 里加：
#   - id: world-eye-persona-memory
#     name: ../../plugins/dsh-world-eye-persona-memory/index.js
```

装完检查：

```sh
node --test persona-memory/test/unit/*.test.mjs
```

## 控制台

```sh
node persona-memory/console/server.mjs      # → http://127.0.0.1:8793
```

`PERSONA_MEMORY_PORT` 改端口；只监听 127.0.0.1。六个页签：**总览**（六张卡 + 最近记忆 + 注入前缀）、
**记忆**（搜索 + 卡片 + 详情弹窗）、**记忆投影**（一屏快照 + 带 cue 重新生成）、
**记忆星图**（大脑 / 记忆 / 事实链 / 世界观，可缩放拖动，点节点看详情）、
**自进化**（长势 / 注入前缀 / 体检 / 能力舱开关 / 待批层 / embedding 模型指南）、
**人格**（启动按钮、汇报、默认配置、会话人格按钮开关、文件编辑）。

页面 UI 跟世界之眼控制台同一套（左侧导航 / 配色 / 卡片 / 字体）：**总览 / 记忆 / 记忆投影 /
记忆星图 / 自进化 / 人格** 六个页签；星图渲染在 `console/starmap-view.js`（纯函数，带单测）。
在 DSH 里由 `lib/settings-api.mjs` 随宿主自动拉起：DSH 打开就有，DSH 关闭（或宿主硬退出）
控制台一起关掉，不 detach、`windowsHide` 不弹命令行窗口；手动 `node console/server.mjs` 也照常可用。

## 语义召回（可选）：需要本地 embedding 模型

**默认不需要任何 embedding 模型**：召回只走 BM25（字面）就够用。只有打开能力舱的
`semantic-recall`（语义召回 · 本地向量）时，才需要本地 Ollama + embedding 模型，
控制台「自进化」页里有同一份状态与配置指南：

1. 安装并启动 [Ollama](https://ollama.com/download)（默认 `http://127.0.0.1:11434`，本机推理，不花 API 钱）。
2. 拉模型：`ollama pull qwen3-embedding:0.6b`（约 640MB；也可换别的 embedding 模型，改配置并重建索引）。
3. 需要改地址/模型/超时时存到数据目录 `config.json` 的 `embedding` 段（也可以在控制台表单里改）：

   ```json
   {
     "embedding": { "url": "http://127.0.0.1:11434", "model": "qwen3-embedding:0.6b", "timeoutMs": 8000 }
   }
   ```

4. 建向量索引（派生层 `memory/vectors.json` + `vectors.bin`）：
   `node scripts/semantic-index.mjs`（首次全量，之后增量；`--check` 只看状态，`--full` 全重算）。
5. 打开能力舱 `semantic-recall` 开关（等价于 `config.json` 的
   `capabilities.semantic-recall.enabled=true`）。召回按 BM25 0.6 + 语义 0.4 混分；
   拿不到向量时静默退回纯 BM25，不影响记忆读写。状态接口：`GET /api/embedding/status`。

## 设置页（DSH 设置 → 人格记忆）

装进 DSH 之后，**设置**里多一页「人格记忆」（`client.js` 注册 `settings.section`，`id: persona-memory`）：

- 看状态：人格系统启没启、记忆热/归档/已被取代各多少条、数据目录、本地控制台在不在跑；
- **启动 / 停用人格系统**（`POST /api/persona-memory/persona`，跟控制台那颗按钮同一个动作）；
- **默认配置可改**：名字 / 账号 / 生日（`POST /api/persona-memory/config` → `config.json` 的 `persona` 段）；
- **默认所有会话都开人格**开关（`config.json` 的 `app.personaDefault`，默认 true）；
- **打开控制台**：没跑就自动拉起 `console/server.mjs`（127.0.0.1:8793）再开新标签页。

宿主带 webServer 挂载设置接口时会自动起一次控制台（已在跑就不重复起），并把子进程挂在
插件生命周期上（`ctx.effect` dispose 时 `SIGTERM` 关掉）；子进程带 `PERSONA_MEMORY_PARENT_PID`
自己盯宿主，宿主硬退出也会在检查周期内退出。spawn 用 `windowsHide: true`、不 detached，
不弹命令行窗口。

同一份 `client.js` 还在会话输入框旁边（模型选择旁边）挂一颗**会话人格按钮**
（`conversation.input.right`，`id: persona-memory-persona`）：

- 按钮文字 = 人格设置里的名字（`config.persona.name`，其次人格卡「我叫**X**」），不另设名字；
- 人格系统启动后点一下：把这个会话的人格注入开/关（`state/persona-sessions/<sha256>.on|.off`，
  `GET|POST /api/persona-memory/persona?sessionId=…`）；`app.personaDefault=true` 时所有会话默认开，
  点关只关这一个会话；`false` 时只有点过的会话才开；
- 人格系统没启动时按钮灰着（先去设置页「启动人格系统」）。

宿主侧接口在 `lib/settings-api.mjs`，挂在 `/api/persona-memory/*`（`auth: 'required'`，照
`dsh-world-eye` 的 `ctx.inject(['webServer', 'connection'])` 挂法）；没有 webServer 的 headless /
子会话安静跳过，工具和注入照常。

## 数据目录

`$PERSONA_MEMORY_HOME`，默认 `~/.dsh/persona-memory`；没设 `PERSONA_MEMORY_HOME` 但设了
`WORLD_EYE_HOME` 时跟着它（可以指到现有世界之眼数据目录上读同一份记忆）。

```
memory/records.jsonl             热库，一行一条（只追加）
memory/archive/records-YYYY-MM.jsonl  归档（deep=true 才翻；一条不删）
memory/card.md                   记忆卡（兼容旧版一屏）
memory/projection.md             记忆投影（写记忆/记心情/归档/人格开关后自动刷新）
memory/index.jsonl / index.md    紧凑索引（scripts/memory-index.mjs 重建）
memory/staged.jsonl              待批层（eye_remember commit=false）
self/*.md                        人格文件
prompts/persona-core.md          每轮人格卡（可以覆盖）
state/persona.json               { enabled, startedAt }
state/identity.json / continuity.jsonl / identity-card.md   连续性链
state/mood.json                  心情（六通道 + history）
state/growth.json / growth-history.jsonl   长势（含自评信号队列 state/growth-signals.jsonl）
state/recall-hits.json           每条被回捞几次 + 最近一次
state/memory-activation.jsonl    激活记录（大脑图点亮）
state/capability-usage.json      能力舱最近使用
memory/vectors.json + vectors.bin  语义召回向量索引（派生层，删了能重建；semantic-recall 用）
memory/index.sqlite               SQLite FTS5 全文索引（派生层，删了能重建；fts-index 用）
config.json                      默认配置 + 能力舱开关
worldview/claims.jsonl           世界观判断
```

**私人文件**：上面这些都在数据目录里，不在插件包里。插件包只带 `prompts/persona-core.md`
这份通用出厂默认人格；你写的 `prompts/persona-core.md` 覆盖、`self/*.md`、`config.json`、
`memory/`、`state/` 更新插件时都不会被覆盖（`startPersona` 也只补缺的模板文件，不重写已有的）。
默认配置里 `persona.name = "汐"`，`account` 和 `born` 都是空字符串（账号没有预设）。

## 工具（16 个）

| 工具 | 干什么 |
| --- | --- |
| `eye_remember` | 写一条记忆（kind / gist / detail / why / tags / factKey / supersedes / derivedFrom / domain / evidence / confidence / importance / longTerm / visibility / commit） |
| `eye_recall` | 查记忆（query / tag / kind / days / before / after / deep / full / maxChars / domain） |
| `eye_archive` | status / scan / run / restore |
| `eye_commit` | read（按 id 回读原文 + sha256）/ list / approve / reject / verify（体检） |
| `eye_projection` | 读或重新生成记忆投影（可给 cue） |
| `eye_brain` | 大脑布局（事实链 + 脑区 + 激活）/ 记忆 / 事实链 / 世界观 星图数据 |
| `eye_memory_doc` | 全量记忆 markdown / 紧凑索引 / 写 memory/full.md |
| `eye_growth` | 自进化长势：view / tick（clean + signals）/ cue（写日记时的自评信号用 `eye_write` 的 signal 入队、主人当场说的由 pre-step 自动认成 owner_explicit，自动 tick 带走） |
| `eye_cap` | 能力舱：list / get / on / off |
| `eye_write` / `eye_read` | 简报 / 公开日记 / 私人日记 / 信 / 自我文档（write 可带 `signal` = 自评信号入队） |
| `eye_self` | 读/写「我是谁」那组文件（read / append / replace） |
| `eye_claim` | 世界观：add / list / point / build |
| `eye_feel` | 说一句此刻心情（一个词 + 为什么 + 劲头），走六通道 |
| `eye_state` | 记忆条数 / 人格 / 链 / 心情 / 长势 / 能力舱 / 体检 |
| `eye_persona` | status / start / stop（同控制台那颗按钮） |

## 脚本

```sh
node scripts/memory-index.mjs [--days 120] [--no-archive]   # 归档 + 重建索引
node scripts/semantic-index.mjs [--full] [--check]          # 语义向量索引：增量重建 / 只看状态
node scripts/fts-index.mjs [--rebuild] [--stats] [--query "词"]  # SQLite FTS5 索引：增量 / 重建 / 查询
node scripts/growth.mjs [view|cue|tick|init|auto|signal|pending]  # 长势：看 / 手动记一轮 / 初始化 / 自动 tick / 自评信号入队 / 看队列
node console/server.mjs                                    # 控制台
```

## 许可

MIT（见仓库根 `LICENSE`）。`lib/identity.mjs`、`lib/mood.mjs`、`lib/worldview.mjs`、
`lib/memory-rank.mjs`、`lib/neuron.mjs`、`lib/growth.mjs`、`lib/capabilities.mjs` 等
来自世界之眼公开仓的同一套源码；`lib/semantic.mjs`（本地向量索引 + 0.6/0.4 混分）为
能力舱 `semantic-recall` 新增。
