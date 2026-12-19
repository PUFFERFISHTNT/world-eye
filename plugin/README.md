# 世界之眼 · World Eye

世界之眼是用于 DSH 的自托管协作插件。它提供本机记忆工具、设备台账、控制台，以及可选的定向任务投递。安装包含通用的「汐」角色模板，不附带任何人的私人档案、人格设定、会话、外部服务地址或设备凭据。

在支持的 DSH 宿主上可以为单个会话开启汐。要定制角色，把自己的核心设定放在该宿主的世界之眼数据目录 `prompts/persona-core.md`；可选的 `prompts/persona-core.extra.md` 只追加内容。这两个文件留在私人数据目录，公开发行只附通用模板。启用后，宿主会报告最终设定文本的版本摘要，同一份设定在不同宿主应得到相同摘要。

配置、记忆、人格文件等私人数据都在这个数据目录（`config.json`、`memory/`、`self/`、`prompts/`、`state/`）；安装包只带通用出厂默认（例如 `prompts/persona-core.md` 模板），升级插件只替换包里的默认文件，不会覆盖数据目录里的私人文件。

- 使用 Node.js 22.13 或以上版本。检出这份源码后运行 `npm ci` 安装依赖。
- 运行 `node test/baseline/capture-tools.mjs --check` 核对桌面、醒来、门房和 QQ 四种运行方式的工具注册。
- 运行 `node --test test/unit/*.test.mjs` 核对模块及任务协议。见 [架构与部署](ARCHITECTURE.md)。
- 通过 DSH 宿主加载本目录的 `index.js` 和 `cordis.patch.yml`；包的运行入口仍由 DSH 提供。

设备名、记忆、模型配置和频道凭据由你在自己的数据目录配置。使用 `WORLD_EYE_HOME` 可以让一个候选环境独立运行在空的数据目录。小屋、移动系统授权、第三方工具和模型均需按实际环境单独准备。

`eye_audio` 默认在本机处理。已主动配置并启用 Windows 算力设备的部署，可由 `backend=auto` 把音频交给该设备上的可选 SoundTry 依赖。部署路径从该设备的工作目录派生；也可在自己的 `config.json` 设置 `audio.windows.installPath`、`pythonPath` 和 `entryPath` 为 Windows 绝对路径。设置 `audio.windows.enabled` 为 `false` 可禁用该端，或在单次调用用 `backend=local`。这条可选媒体依赖不参与 App 的设备发现、配对或聊天。

要让 App 的「互联」显示自己的协同设备目录，须显式设置 `WORLD_EYE_DIRECTORY_AGENT_CONFIG`，指向本机已配对任务代理的 `dispatch-agent.json`（Unix 上仅本用户可读写）。目录通过该凭据向配置的 HTTPS 设备权威读取。已配对设备的别名和撤权状态来自权威；旧心跳和本地设备不凭名称合并。权威不可用时仍能看见本机及旧观测，页面说明目录未连接。

本机网页控制台的「设置 → 此设备」可以独立设置看片取样帧数（3–48）和抖音转写时长上限（15–600 秒）。只允许本机浏览器访问，不需要连接服务器；设置存入 `device.local.json`，下次打开视频生效，勾选「沿用共享默认值」即可清除本机覆盖。上一份本机设置保存在 `state/device-settings.previous.json`，它是私有文件。若在同一时间从另一入口修改，重新读取后再保存。该页面与 `node scripts/collab-dispatch.mjs settings`、可选的总控台设备代理使用同一保存逻辑。要让某台机器接受总控的两项设置，须在它本机的私有任务代理配置中显式启用 `allowLocalSettings`，并重启代理；关闭后重启代理即停止接受此类修改。

由启动器开的本机控制台还有「设置 → 此设备 → 接收班次任务」。管理员先在自己的任务中心登记设备，把各设备独立的授权放在该安装的私有 `world-eye/state/dispatch-agent.json`（Unix 上目录 `0700`、文件 `0600`；Windows 上放在本账户独占的目录）。字段为 `url`（HTTPS 源）、`authorityId`、`id`、`token` 和 `recipes`。可单独加入 `"system-info": true`（系统平台、架构、Node 版本）及 `"disk-space": true`（接单服务数据所在磁盘卷的总容量和可用容量，不枚举文件或删除内容），也可留空。之后在本机点「允许接单」。授权或配方变化时要重新允许；「暂停接单」会阻止新任务开始，任务中心旧的在线提示最长保留约 45 秒。在 App 的「和汐聊天」输入任务和目标；例如已经启用磁盘配方的 Mac，可说「查一下 Mac 磁盘还有多少可用空间」。确认任务卡后才执行。

要用一条命令安装到独立的 DSH 配置，先准备可运行的 DSH、Node.js 22.13 或更新版本，以及 PATH 上的 `pnpm`（DSH 用它安装插件）。先运行 `dsh --version` 和 `pnpm --version` 确认环境，再获取审查过的插件 tarball 及其 SHA-256；从候选源码打包可用 `npm pack --ignore-scripts`。

```sh
node scripts/install-world-eye.mjs --parent /path/to/installs --package /path/to/dsh-world-eye-0.1.11.tgz --sha256 SHA256
```

父目录须已存在，请选择自己的私有目录。安装器不覆盖已安装的 DSH；会创建命名为 `world-eye-dsh-*` 的新目录，装失败时清理这份新目录。Windows 的 DSH 若仅提供 npm 命令脚本，传 `--node-entry` 指向对应的 DSH Node 入口。安装器验证包摘要及配对运行依赖，安装依赖时 `pnpm` 仍需要能访问你的 npm 源。目前这一安装器交付独立的 Web 配置；桌面球和操作能力仍需配合原生宿主验证。

### 同 Wi-Fi 配对 DSH 会话主机

1. 运行安装完成时显示的 `node "/path/to/world-eye-dsh-*/start-world-eye.mjs"`（使用实际生成的完整路径），打开终端显示的本机控制台地址。
2. 打开「设置 → 此设备 → 开启同网配对」。电脑有多个私网接口时选择正和手机共用的网络。启动器自动准备证书和独立的 DSH 会话宿主，明文宿主只监听本机；私网只开放受授权的 TLS 入口。端口冲突时，可给启动器传 `--console-port`、`--pairing-port` 或 `--dsh-port`。
3. 点「生成配对码」。手机打开新版世界之眼 App 的「我的设备 → 扫码配对」，核对设备名后点「配对并连接」。之后从 App 的「切换主机」选择这台宿主。

配对默认关闭，关掉或退出启动器会断开现有连接并作废未领取的码。手机授权保留；需要让单台手机的凭据永久失效，可在同一页撤销。二维码五分钟内有效；手机用二维码内的 TLS 指纹验证宿主。DSH 启动令牌和证书私钥留在这台设备。

启动器管理的会话以安装内的私有 `workspace` 目录作为新对话的默认工作区。把希望手机文件页默认看到的文件放在这里；原有对话仍保留各自的工作区。如果附接现有宿主，继续使用该宿主自己配置的工作区。

已有独立运行的世界之眼 DSH 会话宿主时，可在安装时指定 `--attach-world-eye-home /path/to/existing/world-eye`（旧选项 `--world-eye-home` 等效）。启动器只读取宿主私有的 `state/dsh-web.json`；该登记必须属于正在运行的 `world-eye` profile，指向配置的 `127.0.0.1` 回环端口，并通过实际 DSH 登录验证。现有宿主用的端口不是 47825 时，为启动器设置相同的 `--dsh-port`。这个模式使用独立的数据、证书和配对表，默认打开本机控制台 `8792`，可与现用控制台并行。宿主不可用时页面会提示等待；启动器不会替它启动另一个记忆写入者，关闭配对也不会关掉原宿主。此前已经使用旧选项的安装升级后，应重新扫码保存新的配对身份。

新版 App 与启动器配对后，同一网卡的私网地址变化或本机证书续期，App 可重新发现原设备并沿用配对。发现消息不携带凭据；核对原设备密钥后才连接。首次从旧格式升级可扫描一张新码以保存设备密钥。换了宿主密钥或要切到另一块网卡时，请在本机控制台重新设置连接。

跨网由自己的 HTTPS VPS 中继 DSH 会话和文件。先用已安装插件的 `scripts/prepare-paired-relay.mjs` 为设备准备中继地址，再按服务端 README 部署 `world-eye-paired-relay.service`。在本机配对页看到 VPS 可用后，扫码领取或更新已有授权；App 在同网可用时仍优先直连。重复扫码不会替已撤销的手机恢复权限，屏幕共享也不由这条会话路线开启。

Linux VPS 可同时作为会话主机。通过专用非 root 账户冷装独立 DSH，使用 [systemd 单元示例](docs/examples/world-eye-vps-dsh.service)，按实际部署配置安装目录、Node 路径和端口。服务账户先在安装的 `world-eye/state/console-token.txt` 生成一次 32 字节随机十六进制密钥（例如 `openssl rand -hex 32`，文件权限 `0600`）；其他本机账户也须经过认证。把 `scripts/wait-installed-pairing.mjs` 放到示例所需的位置，服务在配对准备好后才报告启动完成。VPS 的控制台和 DSH 继续只监听回环；通过可信管理入口在 VPS 本机生成二维码后，App 日常连接只需要已有配对。

### 潮信原生工作台（单台 macOS 或 Linux 宿主）

目前本机值守可以从配对 App 的来话启动 DSH、在同一班接收引用和后续消息、回发原班记录，并停止指定班次。它使用独立的在岸目录；标准 DSH 会话和原生工作台记录各自保存。启用前，请在隔离的工作台安装中验证模型、配对、发信和收信。此入口没有导入飞书历史的步骤。

如果潮信宿主已接到共享记忆，并有自动回忆权限，汐在回答当前班的来话前可以检索有权限的摘要；等待中的班次收到新问题也会更新证据。与新问题无关的上一主题不会直接补进检索结果。自动回忆不读取私密全文，也不会在共享库失联时改读另一份本地记忆。

配对宿主的世界目录下需要私有文件 `state/presence-history.json`，包含 `version: 1`、工作台的 `workspaceId`（32 位小写十六进制）、数据目录绝对路径 `worldRoot` 和 `appText: true`。在数据目录下另设 `state/tide-attendant.json`，内容为相同的 `version`、`workspaceId` 及 `mode: "native"`。两个文件权限均为 `0600`；已有工作台应保留原 `workspaceId`。接手已有数据目录前，先确认使用相同原生班次登记的在岸／出海入口，停止任何另行收件或外发旧班记录的值守。

```sh
node scripts/run-tide-attendant.mjs --binding-root /path/to/paired-world \
  --dsh-home /path/to/tide-dsh --dsh-bin /path/to/dsh --patch /path/to/tide.patch.yml
```

使用专用 DSH 配置和已核对的模型补丁；默认使用 `headless` profile，可用 `--profile` 指定。该工作台只显示值守可用时的发信入口。`tide_attendant=waiting_for_verified_shift` 表示发现了已登记但不能安全确认收件端的班次，应先核对原进程和任务，不要删班次数据库强行重开。此本机锁不授予跨设备主权。要撤回改动，先将配对宿主的 `appText` 改回 `false`，停止值守并确认 App 只读、在岸子进程已退出。保留原生记录、配对表和数据目录，以便追踪未完成消息。

有本地 DSH 可执行文件和 OpenSSL 时，可用 `WE_TIDE_TEST_DSH=/path/to/dsh node --test test/smoke/tide-attendant.test.mjs` 核对真实 DSH 多轮收发。测试运行在临时工作台，模型响应来自回环测试服务。

### 保留 Mac 整理前的记忆

从 0.1.15 起，如果 Mac 旧库曾整理过，可在影子演练和正式初始化中指定同一 Mac 的旧提交。在下例中把 `FULL_MAC_OID` 换成整理前在 Mac 主历史上的完整提交 ID：

```sh
node scripts/shadow-memory-migration.mjs --checkout /path/to/mac-world --device mac \
  --retained-commit FULL_MAC_OID --shadow
```

影子演练只读，核对两份原始快照、旧 ID、默认搜索和独立恢复。正式迁移前先停止不遵守写锁的旧写者，再用同样的 `--retained-commit` 执行 `prepare-memory-cutover.mjs`；该步骤会冻结指定的旧库。恢复时使用相同或更高版本的插件和自己的私有目录，备份含历史原文。普通检索、手机星图和自动回忆不会读取整理移出的记录。确需核对某段历史时，有原文权限的宿主可以调用 `eye_recall`，附具体词、`deep: true` 与 `retainedHistory: true`。结果只代表历史；「未确认」的记录不会被重新当作现在的事实。

### 将 Mac 自定义模型渠道导入手机

在 Mac 独立安装的本机控制台开启宿主后，可点「设置 → 此设备 → 为此 Mac 宿主配置模型」。它把桌面 DSH 里可用的自定义渠道加入这个 Web 宿主，也包括只监听 Mac 回环的代理；已有渠道和凭据保留，「天数直连」排除。此操作只在运行该宿主的 Mac 本机页面提供。配置保存在此 DSH 安装的设置与凭据库；它不会合并桌面会话或记忆。手机选中这个 Mac 后可使用这些模型。在手机「本机」也要直接使用时，按下面步骤授权可直连的渠道。

1. 在 Mac 的「设置 → 此设备 → 配对世界之眼 App」找到已授权的手机，点「生成渠道导入码」。授权给指定手机，三分钟内只能领取一次。
2. 手机保持连接已配对的 Mac，并启动手机本机引擎。打开「模型 → 从 Mac 导入渠道」，输入导入码，预览后确认「导入到手机本机」。
3. 切回「本机」，在「模型」查看已导入的渠道。现有同 ID 渠道保留；如果某条还缺密钥，界面会列出。

导入从 Mac 的桌面 DSH 配置读自定义渠道，只传可由手机直连的 HTTPS 端点。监听在 Mac 本机的渠道留在 Mac，手机应连接已配置这些渠道的 Mac DSH 使用；空白的隔离配置没有这些渠道。天数直连不出现在导入清单，其他登录账号也不复制。导入采用已配对的 TLS 连接，密钥不放在导入码内。

### 桌面共享（Mac 和 Windows）

在被控端的登录桌面里启动单独的共享工具。先在本机准备一套桌面共享专用的 TLS 证书和私钥（可自签，私钥只留在被控端），再编译原生小工具：

- Mac：`swiftc -O scripts/screenctl.swift -o bin/screenctl`。查看需要系统屏幕录制许可；操控还需要辅助功能许可。
- Windows：在 PowerShell 运行 `./bin/we-screen-build.ps1`；Node 与原生工具都必须在已登录的交互桌面中运行。

```sh
node scripts/desktop-share.mjs --bind PRIVATE_IP --port 47825 --cert desktop.crt --key desktop.key --helper NATIVE_HELPER
```

不填 `--bind` 时只监听本机。填写受信任的局域网 IP 时，防火墙应限定到控制端。保留被控端的终端，不要把含邀请的输出重定向到日志或转发到公开地址。

1. 在这个终端输入 `share view` 或 `share control`，将生成的邀请直接发给本次控制者。邀请只可领取一次，90 秒失效。App 从「我的设备 → 桌面共享」接受邀请，会验证被控端证书指纹。
2. 共享在 5 分钟后到期。任何一端都可以停止：被控端输入 `stop` 或 `quit`；App 端点「停止共享」。检测到锁屏时停止；再开需要新邀请。停止后不会返回新帧或启动新输入，已提交给系统的一次输入可以执行完。
3. 当前使用 JPEG 帧，Mac 采集主屏，Windows 采集交互虚拟桌面。此入口不执行终端命令，独立于旧 LAN 控制台。无桌面的 Linux 主机使用独立的定向任务能力。
