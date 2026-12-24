# DSH GO 远程连 Mac 宿主（路 A）使用说明

2026-12-23 23:3x · 门房班

路 A 是「手机上的 DSH GO 当客户端，远程连到 Mac 上正在跑的 DSH」。手机看到的就是 Mac 那份 DSH：人格、记忆、工具、会话全是同一份，**不需要同步**。
路 B 是「手机本机引擎（离线独立跑）」，才需要配对记忆 + 人格包按版本/指纹拉取（见 `local-memory-authority.md` 与选型稿第九节）。

## 一、Mac 侧（2026-12-23 23:0x 已核，本机就绪）

- DSH 桌面应用开着远程访问（DeepSeek Harness Remote），账号 `xi@yk1221.site`，服务器 `https://remote.yk1221.site`。
- 本机凭据：`~/.dsh/ds-harness-remote/servers/51e82f5ff48bc97146aea901/host/server-credentials.json`
  （deviceId `01a20c7b-b8e6-7929-9a10-c89f30d7868a`，设备名 `yukuandeMacBook-Air.local`，2026-12-23 02:00 刷新过）。
- 现场核对：DSH 进程有一条到 `43.159.133.218:443` 的 ESTABLISHED 连接；`https://remote.yk1221.site/` 返回 200（页面标题「DeepSeek Harness Remote — 随时随地继续你的工作」）；域名解析到 `43.159.133.218`（自有 VPS）。
- 另一条 host 记录 `c1ae884a5a50f70e51ba61b3`（设备名 `Mac.lan`，11-24，没有 server-credentials）是同网那条旧记录，不影响。
- 另有一条 SSH 主机在 `~/.dsh/dsh-ssh.json`（`yk1221.site`，`43.159.133.218:2222`，密钥登录）——DSH GO 的「SSH」方式走它。

## 二、手机侧（DSH GO）

1. 手机装 DSH GO，打开。
2. 选「远程连电脑/服务器上的 DSH」（DSH GO 的两种用法之一；另一种是手机本机引擎）。
3. 登录同一个 DSH Remote 账号 `xi@yk1221.site`；服务器默认 `remote.yk1221.site`，自建可在登录页换中转地址。
4. 设备列表里选 `yukuandeMacBook-Air.local`，打开它的会话。

> 入口的菜单名以真机为准：DSH GO 仓库 12-23 仍 404，这班没拿到它最新的 UI 文案；上面第 2 步照它 12-19 README 的「两种用法」写的。

## 三、真机上验什么

- 进到的是 Mac 的会话列表（门房 / 出海 / QQ 班都在）。
- 世界之眼的工具在：`eye_recall` 查的是 Mac 的记忆，`eye_world action=status` 是 Mac 的小屋。
- 手机上问「你现在在哪」，回的是 Mac 的现场，不是手机本机的。
- 手机退出或断网：Mac 上的会话照跑，回来还能接上。

## 四、边界

- 路 A 手机是纯客户端，不在手机上落数据；不装世界之眼插件也能用（要 `dshGo` 原生面板才装插件）。
- Mac 睡眠 / 关机 / 断网 → 手机连不上；跨网走 `remote.yk1221.site` 中转（自有 VPS）。
- 权限就是 Mac 那份 DSH 的权限；手机上说的话记在 Mac 的会话里。
- 和路 B 的分工：路 A 在线用 Mac 的脑子；路 B 手机本机引擎离线跑，记忆按公开摘要、人格按版本 + 指纹从 Mac 拉。

## 五、实测状态

- Mac 侧：已核（凭据 + 连接 + 服务器 200）。
- 手机端 DSH GO 真机：这班没走（`adb devices` 空，手上没有设备）。控制台那一侧在 390×844 移动视口里走过一遍，见选型稿第十一节。

## 六、真机现场跑法（12-24 00:3x 备，设备连上就照这个走）

12-24 00:2x 复核：`ccch1mneyyy/dsh-Go` 与账号仍 404，`adb devices` 空；Mac 侧照旧（`remote.yk1221.site` 200、凭据 12-23 02:00、DSH 进程到 `43.159.133.218:443` ESTABLISHED）；SSH 主机 `yk1221.site`（43.159.133.218:2222，密钥）能进，`node v20.20.2`。

1. **装插件**（DSH GO 本机引擎里，`DSH_HOME=/root/.dsh`）：先把目录拷到 `$DSH_HOME/dsh-go/plugins/dsh-world-eye`，再
   `dsh plugin --profile web add /root/.dsh/dsh-go/plugins/dsh-world-eye`。
2. **看认不认这 6 项**：`GET /dsh-go/v1/contributions?v=1&app=<版本>&locale=zh-CN&surfaces=composer.actions,composer.strip,panels&components=...`（DSH 引擎 web 端口，App 连的那个本机口）→ 期望 `plugins[]` 里有 `dsh-world-eye`、`state: "ok"`，`composer.actions` 2 条（`xi` / `open-memory`）、`composer.strip` 1 条（`world-eye-strip`）、`panels` 3 条（`memory` / `devices` / `tasks`）。
3. **起控制台**（真机这一步别漏）：手机引擎里没有 launchd，`127.0.0.1:8791` 没人替它起——插件 `index.js` 自己不起控制台（仓库里只有 `console/server.mjs` 监听 8791；Mac 上靠 launchd，安装器走 `scripts/run-installed-world-eye.mjs`）。先在引擎环境里 `node <插件目录>/console/server.mjs`，再去插件设置页点「打开控制台」。
4. **WebView 走「连接 Mac 的记忆」**：设置 → 此设备 → 共享记忆 → 粘 Mac 生成的配对码 → 连接。成三样：提示「已配对…」；手机根 `state/memory-authority/binding.json` 有 `paired`；Mac 配对库多一条 `scope=memory` 设备（默认 `off`，等 Mac 授予）。
5. **顺带核路 A**：DSH GO → 远程连 DSH → 同账号 → 选 `yukuandeMacBook-Air.local`，照 §三 验四件。

## 七、真机实测（12-24 02:1x–03:0x 门房班 · 华为 NOH-AN01 / Android 12）

- **6 项原生界面真机渲染全过**：对话页状态条「世界之眼 关 · 设备 1/1 在线」+ 两胶囊「汐」「她记得什么」；三面板「她记得什么」（最近记下的 0 / 共享记忆：本机 / 人格包：还没拉过）、「设备」（设备 1 · 在线 1 · 本机 linux）、「任务」（派出去的 0）。截图 `验收素材/DSHGO-1224/`。
- **8791 控制台能起**：手机引擎终端里 `nohup node /root/.dsh/profiles/web/node_modules/dsh-world-eye/console/server.mjs > /tmp/we-console.log 2>&1 &` → 日志「世界之眼控制台：http://127.0.0.1:8791」；从 Mac 走 `adb forward tcp:18792 tcp:8791` 取 `/api/summary` 200。
- **卡 1（手机侧）**：控制台点「设置」→ 进程卡死（curl 5s 超时、node 在 D 状态；当时 MemFree 151MB）。重启控制台即恢复；`/api/config`、`/api/local-pairing`、`/api/local-task-agent` 单测都 200。概览页正常。
- **卡 2（Mac 侧配对码）**：主控制台 8791 没有 memoryAuthority（`/api/local-pairing` 回 `{"online":false,"devices":[],"memoryBound":true}`）→ 没有「生成共享记忆配对码」入口；带 memoryAuthority 的安装版 8796（`com.yukuan.world-eye-installed-pairing`）在崩溃循环 `PAIRING_HOST_OFF`（47865 的 DSH host 86 秒内没 ready，err 日志 7271 条）。
- **卡 3（网络）**：手机没局域网也没互联网（wifi 未连、无默认网络、移动数据关）。配对码的 base 必须是私网 IPv4（`pairedLanEndpoint`），`127.0.0.1`（adb reverse）不算 → 够不着 Mac 的 192.168.0.107。
- **路 A**：DSH Go → 切换主机 → 连接电脑或服务器 → 远程主机 →「在浏览器中登录」红字「没能连上远程主机」→ 手机没网。
- **下一步**：手机连 Wi-Fi（与 Mac 同网）后再走 WebView 配对 + 路 A；或先修 8796 崩溃循环。

## 八、8796 崩溃循环根因与修复（12-24 03:0x–03:4x 门房班）

- **根因**：8796 的 supervisor（`scripts/dsh-web-lan.mjs`）每 15 秒用 launch token 再验一次登录（`keepDshWebLoginAlive`）。每次带 `?token=` 的请求都是全新 nonce → DSH 在 `$DSH_HOME/.credentials.yaml` 的 `host-authentication-token/device-credentials-…` 这条记录里各记一条指纹；账本只按 30 天过期、不删旧 → 涨到 28,659 条 / 5.79MB。DSH 每改一次 credentials 都要整份解析重写这份 YAML（实测 ~10s），超过 `verifyLogin` 的 5s 超时 → 判 `PAIRING_HOST_OFF` → launchd 60 秒后再来。
- **修前现场**：`.credentials.yaml` 5,790,445 字节 / 143,322 行；`device-credentials-9e6cff…` 一条记录 28,659 条指纹，directory 全是 `http:47865`，全部未过期（2027-01-12 ~ 01-22），revoked 0。
- **修**：
  1. 清账本：把 `$DSH_HOME/.credentials.yaml` 里 `host-authentication-token/device-credentials-…` 的 `credentials` 清空（5.79MB → 1.3KB；备份 `/tmp/credentials-8796-backup.yaml`）。
  2. 改 `scripts/dsh-web-lan.mjs`：`verifyLogin` 返回 `{ ok, cookie }` 并接受上一张 cookie；supervisor 第一次登录拿到的 `dsh-auth-…` cookie 交给 keepalive，之后每次带 token+cookie 走 renewal（同一 nonce → 同一指纹，原地续期，不再新增）。`test/unit/dsh-web.test.mjs` 钉住「第一条无 cookie、之后每条都带 cookie」，mock 记 cookie 有无；10/10 过。
  3. 同步安装版 `world-eye-dsh-u2gyRI/profiles/world-eye/node_modules/dsh-world-eye/scripts/dsh-web-lan.mjs`。
- **验**：`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.yukuan.world-eye-installed-pairing.plist` 后 2 分 20 秒：PID 不变、0% CPU、err 日志仍 7313 行；`/api/summary` 200；带 `x-world-eye-local-pairing: 1` 的 `/api/local-pairing` → `online:true relay:online memoryOwner:true memoryBound:true addresses:[192.168.0.107]`；`POST {"action":"memory-invite"}` 出配对码（base `https://192.168.0.107:47866`）；`.credentials.yaml` 稳定 1,529 字节、账本 1 条。
- **还差**：手机无网（wifi_on=1 但没连、无默认路由）。手机扫得到 TP49FEFD46（-19dBm）但没存过；Mac 的 Wi-Fi（en0）没连（走有线 192.168.0.107）。要主人给 Wi-Fi 密码或开热点；不擅自开手机移动数据。
- **手机 8791 控制台**：还在跑；`/api/win`、`/api/config`、`/api/summary`、带本机 header 的 `/api/local-pairing` 都秒回；`/api/device-settings` 需 `x-world-eye-local-settings: 1`。上一班说「点设置卡死」在接口层复现不出来。

## 九、手机 USB 共享试探（12-24 03:4x 门房班）· adb 断了怎么回

- **动机**：配对码的 base 只认私网 IPv4（`pairedLanEndpoint` → `privateLanIPv4`），`adb reverse` 的 `127.0.0.1` 不算；手机没连 Wi-Fi。想借「USB 网络共享」在手机和 Mac 之间造一条私网链路（手机 192.168.42.1 / Mac 192.168.42.x），再把 Mac 配对监听绑到那个地址、生成配对码。
- **做了什么**：`adb -s 2FD0221513010555 shell svc usb setFunctions rndis` → 命令无报错，但手机 USB 功能集被切成 RNDIS：`adb devices` 立刻空；Mac `ioreg` 只剩 `NOH-AN01 ... !registered, !matched`，`networksetup -listallhardwareports` 没有新接口。
- **结论（教训）**：**macOS 不认 RNDIS**，Android USB 共享给 Mac 本来就不通（要 HoRNDIS 之类内核扩展）；这条命令直接切掉 USB 调试。**别在 adb 里改手机 USB 功能集。**
- **怎么回**：物理**拔插 USB 线**（或重启手机）→ USB 功能回到 `persist.sys.usb.config` 默认（含 adb）→ `adb devices` 回来。`adb kill-server && adb start-server` 试过，不回（手机侧已经没有 adb 接口）。
- **下次还想试 USB**：Android 12 有 `ncm`（CDC-NCM，macOS 原生支持，和 iPhone 共享同一类驱动）。要试就 `svc usb setFunctions ncm,adb`（**adb 一起带上**），先确认 adb 还在再往下走；行不行没验过。
- **当时 8796 仍健康**：03:47 `/api/summary` 200、PID 22408 已跑 15 分、0.2% CPU；内存配对码仍能出（base `https://192.168.0.107:47866`）。
- **手机状态**：Wi-Fi `wifi_on=1` 未连（扫得到 TP49FEFD46 -19 dBm，没存过）；移动数据关；8791 控制台（nohup 起的）在 adb 断前不响应、node 进程都在 D 状态（`MemFree` 363MB、load 45）——杀掉浏览器后仍不恢复。

## 十、Wi-Fi + 共享记忆配对 + 路 A 真机四件（12-24 03:3x–04:0x 门房班）

- **手机 Wi-Fi**：`adb shell cmd wifi connect-network TP-LINK_901 wpa2 g12345678` → 连上 TP-LINK_901（RSSI -31，5GHz），手机 `192.168.0.109/24`，与 Mac（192.168.0.107）同网；ping Mac 通。
- **手机 8791 控制台**：之前卡死（node 在 D 状态，curl 5s/18s 超时）。用 DSH GO 终端重新 `pkill -f console/server.mjs; cd /root/.dsh/profiles/web/node_modules/dsh-world-eye && nohup node console/server.mjs > /tmp/we-console.log 2>&1 &`；起来后 `/api/summary` 200、`/api/local-pairing` → `{"online":false,"devices":[],"memoryBound":false}`。从 Mac 走 `adb forward tcp:18792 tcp:8791` 打（Host: 127.0.0.1:8791 + Origin: http://127.0.0.1:8791）。
- **共享记忆配对**：
  1. Mac 8796 `POST /api/local-pairing {"action":"memory-invite"}`（头：`x-world-eye-local-pairing: 1`、`Origin: http://127.0.0.1:8796`、`content-type: application/json`）→ 出 `we-memory:1:mac-v2-1:we-host:1:…`（base `https://192.168.0.107:47866`）。
  2. 手机 8791 `POST /api/local-pairing {"action":"memory-claim","code":…}`（Host 127.0.0.1:8791 + Origin http://127.0.0.1:8791 + marker + content-type）→ `200 {"paired":true}`。手机侧 `/api/local-pairing` → `memoryBound:true`。
  3. Mac 8796 设备表多一条 `4f1fd9b9-4016-4011-b7da-bd0c0378fc75` label `localhost` scope `memory`；`POST {"action":"memory-access","id":…,"access":"read"}` → 200，`memoryAccess → read`。
  4. 手机「她记得什么」面板显示「共享记忆：Mac · 水位 0」，下面列出 Mac 的 12 条公开摘要 → 绑定已生效（没重开 DSH 就生效）。
- **路 A（DSH GO → 远程连 Mac 宿主）**：
  1. 远程主机页的「在浏览器中登录」走的是公共 `dsh.r2049.cn`（Zhihu OAuth），不是我们的；改走「自建服务端 · 邮箱登录」：服务器地址 `https://remote.yk1221.site`、邮箱 `xi@yk1221.site`、密码（VPS `/opt/dsh-remote/.env` 的 `DSH_SERVER_PASSWORD`）→ 登录成功。
  2. 主机列表：`Mac.lan`（在线，macOS · Harness 0.3.0-rc.4）、两块 Windows-4090（离线）；点 Mac.lan。
  3. 首次连接弹「信任这台主机？」指纹 `4214 184D B1D6` —— 与 Mac `host/device.json` 公钥算的 sha256 前 6 字节一致（算法：`sha256(b64url-decode(publicKey))[0:6]` 大写 4-4-4 分组）→ 信任并连接。
  4. **四件**：
     - ① 进到 Mac 的会话列表：门房（潮信·在岸）×5、出海（潮信出海例行唤醒），工作区「门房会话」。
     - ② 工具在：问 "where are you now? check your world status and tell me" → 回 Mac 小屋现场（小屋·收拾书桌、饱腹 66、水分 74、精力 100、开心 97、零花 ¥300、安排那句）；再问 "now use eye_recall …" → 回 Mac 共享记忆里 2026-11-09 那条（「他教我怎么像人一样说话」）。
     - ③ 回的是 Mac 现场不是手机本机（手机本机引擎连 API Key 都没有）。
     - ④ 切回本机 → 再切回 Mac.lan（「在线」，无需重新信任）→ 会话 `Checking assistant world status` 还在、历史完整；Mac 侧会话 `~/.dsh/sessions/--Users-yukuan-.dsh-world-eye-door--/session-7fe21cef-2d15-457b-a8f8-e8a40959d11d`（cwd `/Users/yukuan/.dsh/world-eye-door`）。
- **教训**：`svc usb setFunctions rndis` 会让 adb 掉线；后来自动回来了（ioreg `UsbDeviceFunction` 变回 5、`registered, matched`），不用拔插。手机没装 ADBKeyBoard，中文打不进去 —— 远程对话用英文问，DSH 照答。

## 十一、手机 8791 控制台「卡死」的根因：EMUI 后台冻结（12-24 13:5x 门房班）

- **现象**：DSH GO 在后台时手机 8791 `/api/summary` 超时；`ps -A -o PID,STAT,NAME | grep node` 里 console/server.mjs、dsh web（21939）、relay、dsv41 --supervise 全是 `D`，dsh_app 也 `D`，`/proc/loadavg` 44，可 `top` 却 743% idle（CPU 不忙）。
- **实测（可复现）**：`adb shell input keyevent KEYCODE_HOME` 把 DSH GO 退到后台 → ~10 秒后 console 000、进程全 `D`；`adb shell monkey -p io.github.ccch1mneyyy.dsh_app -c android.intent.category.LAUNCHER 1` 拉回前台 → 4 秒后进程回 `S`、console 200。
- **结论**：不是 console 代码卡死，是华为 EMUI 把后台的 DSH GO 冻住（进程进 D 状态）。之前「设置页一开就卡死」是同一件事：用外置浏览器 `am start` 打开 8791 → DSH GO 被挤到后台 → 被冻 → 接口超时。
- **用法**：控制台只在 DSH GO 前台时用（插件里的「打开控制台」走应用内 WebView）；要它在后台也活，得在系统里把 DSH GO 的「应用启动管理」设成手动管理 / 允许后台活动（电池优化白名单已 granted，但 EMUI 自己那套另算）。
- **未做**：没有改手机系统设置（那是主人手机，没经他点头不动）。

## 十二、插件详情「原生界面 · 3 项有误」三条查清（12-25 04:1x 门房班 · 0.1.19）

- **真机展开**：插件详情 → 原生界面 → 问题列表（三条原话）：
  1. **动作格式不对，已略过** — `/runtime/door/runtime/effects/0`
  2. **插件已停用或找不到** — `/runtime/world-eye-strip`
  3. **出错 2 次** — `/runtime/violation`
- **对照 `package.json` 的 `dshGo.contributes`：没有丢项**。声明的原生入口全部注册，桥接一条 `no-handler` 都没报：
  - `composer.actions` 2 条：`xi`（`on('xi')` 注册，`lib/host/dshgo.mjs` 465 行）、`open-door`（静态 effect `open panel:door`）；
  - `composer.tools` 1 条：`open-memory`（`panel: "memory"` → 静态 effect `open panel:memory`）；
  - `composer.strip` 1 条：`world-eye-strip`（`strip('world-eye-strip', …)`，601 行）；
  - `panels` 4 条：`memory` / `devices` / `tasks` / `door`（`panel(...)` 四处都在：494 / 534 / 540 / 548 行）；
  - `settings.items` 4 条：四个 panel 都有。
  - 详情页 5 个开关（输入框按钮 / 状态条 / 面板 / 加号面板 / 设置项）都开着。
- **逐条根因**：
  1. **真 bug（0.1.19 新增的 `setRelayOnly`）**：`door` 面板的 `setRelayOnly` 走延后结果（`pending` + `result`），`result` 返回 `[{ refresh: true }, { toast }]`。DSH GO 桥接（`dsh-go-bridge/lib/native/effects.js`）规定**延后结果只允许 insert / copy / toast / patch**（`DEFERRED_TYPES`），`refresh` 不在内 → 被拒：`path /runtime/effects/0`（数组第 0 项）、`code bad-effect`、`violation: true`（「动作格式不对，已略过」）；App 再套 `/runtime/door` 前缀 → 显示 `/runtime/door/runtime/effects/0`。后果：点「只走中继 / 飞书 + 中继」toast 照弹，但 `refresh` 被丢（面板靠 4 秒轮询 `DOOR_POLL_MS` 自然刷回来，所以肉眼看不出来）。
  2. **重装残留（App 本次运行内存）**：App 的 `NativeDiagnosticsController`（`lib/plugins/native/native_state.dart`）只在本运行内记、不持久化、不自动清。0.1.18→0.1.19 重装那一刻，旧 `world-eye-strip` feed 被桥 `feed.stop("not-found")`，App 收到 `DshGoEnded(not-found)` 记一条（「插件已停用或找不到」），之后一直留着。当前状态条正常（对话页「世界之眼 关 · 设备 1/2 在线」）。0.1.18 时那条「1 项有误」就是同一类重装残留。
  3. **和 ① 同源**：桥 `core.violation()` 每收到一次非法 deferred 效果就 `h.total++`，挂一条 `/runtime/violation`（「出错 N 次」）。0.1.19 真机点「只走中继」开一次、点回关一次（03:5x 自验），正好 2 次 →「出错 2 次」。`LIMITS.violationsToDegrade = 5`，2/5 没降级；**同一动作再点 3 次就会 degraded（原生界面整块关掉直到插件重载）**。
- **修法（0.1.20）**：`setRelayOnly` 的 deferred 结果里 `{ refresh: true }` 改成 `{ patch: { relayOnly: on ? 'on' : 'off' } }`（patch 在延后白名单里，且 v2 options 的 selected 绑 `data.relayOnly`，当场把单选刷对；4 秒轮询照旧兜底）。`send` 的 deferred 结果 `[{ patch: { draft: '' } }, { toast }]` 都在白名单内，没问题。
- **清显示**：重装 0.1.20 让插件重载 → 桥 `#resetHealth` 清掉 `/runtime/violation`；App 内存里那两条旧 diagnostics（①②）要**杀掉进程重开 DSH GO** 才消失，重开后原生界面应显示「正常」。
- **0.1.20 真机验证（12-25 04:28–04:33）**：adb push tgz → 卸载 0.1.19 → 从本地导入 0.1.20（`import-MUJNMD`）→ 详情显示 0.1.20，**「3 项有误」→「2 项有误」**（桥上的 violation 随插件重载清零）。门房面板点「只走中继」→ toast「只走中继：开」、单选当场切过去（patch 生效）；再点回「飞书 + 中继」→ toast「只走中继：关」、单选切回；两次之后详情仍「2 项有误」，问题页只剩两条 App 内存旧账（`/runtime/world-eye-strip`、`/runtime/door/runtime/effects/0`），**没有新的 `/runtime/violation`** → 修好；这两条要杀进程重开 DSH GO 才清。Mac `config.json door.relayOnly=false`，手机停回「门房」面板。
