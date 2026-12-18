# dsh-world-eye-persona-memory · 人格记忆子系统插件

世界之眼的**人格 + 记忆**子系统，做成一个独立 DSH 插件：可单独安装、启用，不依赖
`plugin/` 里的其他系统（不刷视频、不发布、不接飞书/QQ、不带小屋和设备）。

它带三样东西：

| 子系统 | 是什么 |
| --- | --- |
| **记忆** | 只追加的 `memory/records.jsonl`、召回（关键词 + 标签 + 时间）、归档、记忆卡；工具 `eye_remember` / `eye_recall` / `eye_archive` |
| **人格** | `self/` 那组文件（identity / anchor / style-rules / voice / privacy / questions / taste / capabilities / goals / revisions）、每轮人格卡 `prompts/persona-core.md`、连续性链与人格指纹；工具 `eye_write` / `eye_read` / `eye_self` / `eye_persona` |
| **记忆星图** | 控制台一页：记忆 / 事实链 / 世界观 三种看法，点星点看那条记忆 |

另外 `eye_claim`（世界观）、`eye_feel`（心情）、`eye_state`（状态）也在。

## 人格系统：按钮启动

装好插件**不等于**启用人格。人格系统默认关着：

- 控制台「人格」页有一颗 **「启动人格系统」** 按钮（`POST /api/persona/start`，也等于 `eye_persona action=start`）。
- 按下去：建 `self/` 模板 → 登记第一条连续性链（`state/continuity.jsonl`）→ `state/persona.json` 的 `enabled=true`。
- 启用之后，插件才把 `prompts/persona-core.md`（没有就用插件自带的默认人格）作为 systemPrompt section 注入每一轮会话；再按一下（停用）就不再注入。

## 安装

需要 Node.js 22.13+。这个包没有第三方依赖。

**A. bundle 方式**（推荐，跟 DSH 的 bundle 机制走）

```sh
# 1) 放进 DSH profile 的 node_modules（或者 pnpm add 本地路径）
cp -R persona-memory "$DSH_HOME/profiles/desktop/node_modules/dsh-world-eye-persona-memory"
# 2) 在 profile 的 package.json 里把 dsh.profile.bundles 加上 "dsh-world-eye-persona-memory"
# 3) 重启 DSH（Host 启动时才会 import index.js）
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

`PERSONA_MEMORY_PORT` 改端口；只监听 127.0.0.1。页面三个 tab：**记忆**（搜索 + 详情）、
**记忆星图**（记忆 / 事实链 / 世界观）、**人格**（启动按钮、汇报、文件编辑）。

## 数据目录

`$PERSONA_MEMORY_HOME`，默认 `~/.dsh/persona-memory`；没设 `PERSONA_MEMORY_HOME` 但设了
`WORLD_EYE_HOME` 时跟着它（可以指到现有世界之眼数据目录上读同一份记忆）。

```
memory/records.jsonl             热库，一行一条
memory/archive/records-YYYY-MM.jsonl  归档（deep=true 才翻）
memory/card.md                   记忆卡
self/*.md                        人格文件
prompts/persona-core.md          每轮人格卡（可以覆盖）
state/persona.json               { enabled, startedAt }
state/identity.json / continuity.jsonl / identity-card.md   连续性链
state/mood.json                  心情
worldview/claims.jsonl           世界观判断
```

## 工具

| 工具 | 干什么 |
| --- | --- |
| `eye_remember` | 写一条记忆（kind / gist / detail / why / tags / factKey / supersedes / evidence / importance / longTerm / visibility） |
| `eye_recall` | 查记忆（query / tag / kind / days / deep / full / maxChars） |
| `eye_archive` | status / scan / run / restore |
| `eye_write` / `eye_read` | 简报 / 公开日记 / 私人日记 / 信 / 自我文档 |
| `eye_self` | 读/写「我是谁」那组文件（read / append / replace） |
| `eye_claim` | 世界观：add / list / point / build |
| `eye_feel` | 说一句此刻心情（一个词 + 为什么 + 劲头） |
| `eye_state` | 记忆条数 / 人格是否启动 / 链 / 心情 |
| `eye_persona` | status / start / stop（同控制台那颗按钮） |

## 许可

MIT（见仓库根 `LICENSE`）。`lib/identity.mjs`、`lib/mood.mjs`、`lib/worldview.mjs`、
`prompts/persona-core.md` 来自世界之眼公开仓的同一套源码。
