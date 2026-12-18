# 更新记录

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
