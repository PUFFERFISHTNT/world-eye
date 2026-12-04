# 在 Mac 保存世界之眼的共享记忆

一个 Mac 日志接受全部已授权写入。旧记忆库是迁移来源；同一配对工作台和日常桌面分别使用自己的授权。手机通过正常配对来读公开摘要和星图，不持有 Mac 的记忆凭据。这个进程只监听本机 Unix socket。跨机器配对的 HTTPS 和自有 VPS 中继在它之外，不能把 socket 或原文库挂到公网。只有真实设备分别接通并读回同一个游标后，才算完成四端切换。

## 本机文件和启动

准备一处不参与同步的私有目录，由运行 DSH 的用户所有，权限 `0700`。把恢复好的 `authority.git` 和配置留在该目录。socket 的绝对路径最多 100 字节，例如 `/Users/<用户名>/.world-eye-private/memory.sock`。文件均用 `0600`；凭据由随机 32 字节生成并用 base64url 编码，写入私有绑定文件，不放进命令行、Git 或日志。

`authority.json` 中配置四项：

```json
{
  "socket": "/absolute/private/memory.sock",
  "journalPath": "/absolute/private/live/authority.git",
  "generation": "mac-v2-1",
  "grantsFile": "/absolute/private/grants.json"
}
```

`grants.json` 以本机设备 ID 为键。每项含 `credentialHash`（凭据文本的 SHA-256 十六进制）和明确开启的权限：`read` 读取公开摘要、列表和星图；`passiveRecall` 允许自动召回及主动检索公开摘要；`explicitRecall` 允许有权限的桌面主动检索私密原文；`write` 允许提交；`derive` 允许本机派生程序读分页摘要。用临时私有文件及同目录 rename 原子替换；撤销后新请求立即拒绝，已经确认的写入仍保留。

| 入口 | 放置绑定的位置（相对于各自的世界之眼数据根） | 授权 |
| --- | --- | --- |
| Mac 日常 DSH | `state/memory-authority/binding.json` | `read`、`write`、`explicitRecall` 和 `passiveRecall` |
| 和汐聊天的班次进程 | 正式工作台的世界之眼根 `state/memory-authority/tide-binding.json` | 独立 ID，`read`、`passiveRecall`、`write`；记忆工具验证主人的原留言 |
| 手机所连的 Mac 配对 DSH | 配对宿主自己的 `state/memory-authority/binding.json` | 独立 ID，仅 `read` 供配对客户端看摘要和星图 |
| 伙伴小屋网页／墙面 | `state/memory-authority/cabin-binding.json` | 独立 ID，仅 `read`，当前公开条数和最近十条摘要 |
| 天魂洞察 | `state/memory-authority/insights-binding.json` | 独立 ID，仅 `derive`，处理当前公开摘要 |
| Hindsight 导出 | `state/memory-authority/ledger-binding.json` | 独立 ID，仅 `derive`，处理当前公开摘要 |
| Mac 本机控制台：星系、事实链、搜索 | `state/memory-authority/console-binding.json` | 独立 ID，仅 `consoleHistory`，读取可显示的当前和已更正摘要 |

每份绑定的字段都是 `socket`、`id`、`credential`、`generation`，不得同时填写旧的 `url` 字段。各入口共用数据根也要分文件。配置目录一旦存在，旧记忆就被屏蔽；就绪后再放入该目录并重启相应宿主。专用绑定丢失或撤销后不会改用桌面凭据或回退读旧文件。切换时保留工作台 ID、配对和 DSH 目录。

本机目录使用固定水位逐页读。目录只含仍生效的公开摘要及有限的分类和排序字段；私密内容、原文、证据、已替换或归档的旧摘要不进入。天魂使用当前世代和水位验证缓存。小屋记忆失联时显示「暂时读不到共享记忆」，相册和生活仍可保留原有缓存。Hindsight 的 `--dry` 不调用服务；确认好配置与导出范围后再启动实际写入。

本机控制台的专用投影另外保留未归档的公开修订摘要，用于「事实链」显示旧版本。点开详情只显示获准的摘要；私密原文仍由获准的 Mac DSH 显式查询。撤销控制台授权时，星系、事实图和搜索显示不可用，不会回读旧库或旧搜索索引。旧事实链书签转到实时图，旧 Dream 手动巩固在共享模式下不写旧库。世界观的书籍与判断独立读取；「记忆库」继续显示 Hindsight 知识文档和小屋日志，当前记忆请从「记忆大脑」或「检索」查询。

先在隔离副本以绝对路径启动 `node scripts/serve-local-memory.mjs /absolute/private/authority.json`，确认只有此用户能访问 socket，再配置用户级 LaunchAgent：`ProgramArguments` 使用 Node、脚本与私有配置三个绝对路径，`RunAtLoad` 和 `KeepAlive` 为真，`ThrottleInterval` 可设为 10 秒。通过登录和服务退出重启各核一次。生产环境将凭据文件权限、socket、客户端世代和进程日志分别检查，日志只记就绪和错误码。

## 切换及恢复

1. 先用 Mac 真实源的隔离复制演练，不把私人原文发往 VPS。正式冻结前，核对旧写入者版本、等待在跑的值守结束并排空待发稿。`prepare-memory-cutover.mjs` 要同时保留指定的整理前提交；校验摘要、原 ID、冷热状态、未确认历史和独立恢复。再用 `restore-memory-cutover.mjs` 将初始备份恢复到私有新根。
2. 绑定前核对正式设备身份，启动本机进程，部署桌面、班次、配对视图、控制台和三个 Mac 辅助绑定。更新小屋服务、天魂与日志导出脚本后，分别确认有效绑定能读、撤权后停读；小屋或导出无法升级时，在切换前停用该入口。用公开测试事实、显式私密测试事实和带父版本的更正，逐端核验权限、真实回复、同游标和断网回执。潮信同时验自动召回与主动 `eye_recall`：两者都只能查公开摘要。切换 VPS 方案前要先证明对应入口的来源确实是 Mac 这份日志。
3. 暂停新写入并停止 LaunchAgent（避免 KeepAlive 同时拉起）。用 `node scripts/checkpoint-local-memory.mjs --source /private/live/authority.git --target /private/new-checkpoint` 生成离线副本；日志被占用时命令直接拒绝。保存返回的完整 checkpoint 和序号。确认过新写入后，禁止用只含初始水位的迁移包覆盖。
4. 需要恢复时，保留旧卷，将离线副本通过同一命令复制到一个新目录，传入已核对的 `--expected <完整 checkpoint>`。命令检查 Git 对象和全部事件重放，不会覆盖目录，也不会生成远程 Git 配置。再原子更新服务端 `journalPath`，保持世代、scope 和本机 socket 位置，启动唯一写者。核对原游标、待发稿和重复回执后，恢复接单。普通程序升级回退也使用这个日志；不要解除旧库冻结或启用第二个写者。

## Windows 或 Linux 从 Mac 读写

1. 在 Mac 运行权威进程。给 Mac 配对安装的 `start-world-eye.mjs` 加上 `--memory-gateway-authority /absolute/private/authority.json`，其余配对端口和参数照旧。如果由 LaunchAgent 启动，在它的 `ProgramArguments` 添加这两个参数，重载此启动项；原地升级会保留启动器和配对数据。该参数仅给本机网页配对管理使用，环境变量不授予权限。配对 DSH 仍只用它独立的只读绑定；Windows 和 Linux 无需加该参数。希望跨网时先为这套配对入口启用自己的 VPS；无需在 VPS 运行第二个记忆权威。
2. Mac 的本机控制台打开「设置 → 此设备 → 共享记忆」，点「生成共享记忆配对码」。在目标设备的本机控制台打开同一项，粘贴并点「连接 Mac 的记忆」。回到 Mac 刷新设备，对这台设备选「只读公开摘要」或「读公开摘要并记录」。原有主机连接不受影响。重开这台设备的 DSH，`eye_recall` 和 `eye_remember` 才开始使用新绑定。
3. 每台设备单独领一次码，默认无记忆权限。这类配对也没有普通 DSH 会话、文件、渠道、键鼠或屏幕权限。更新某台设备到「暂停」立即拒绝该端记忆请求；撤销整个配对后旧凭据不会恢复。外端查询只返回当前公开摘要，原文及整理前的私密历史只在获准的 Mac 本机查找。新稿包括用户允许保存的私密稿，端到端加密后提交给 Mac；在收到确认前留在发起设备的待发稿，不算已记住。

直连优先。设备地址变更时，先在同一网络找已配对的设备，再拿原公钥验证；无法直连才经 VPS。中继只转发这一层 TLS 的密文。切回同一网络后新请求恢复 Wi-Fi。握手后的不确定写入不会由网络层自动重发，而由记忆待发稿用同一事件 ID 对账。

没有桌面页面的 Linux 可把自己的配对码经标准输入交给 `scripts/pair-shared-memory.mjs claim --root ABSOLUTE_PATH --label DEVICE`；Mac 仍在本机设置授权。自动化也可用同一脚本的 `grant` 子命令管理单台已配对设备。原有绑定不会被覆盖。手机继续用 App 内「她记得什么 → 共享记忆来源」绑定配对宿主。手机独立写入和跨宿主接班需另外验收。
