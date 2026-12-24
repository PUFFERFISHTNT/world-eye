# 世界之眼服务端

Linux VPS 的设备目录、可选的会话中继和任务权威。设备目录只表示登记和最近上线；系统桌面、会话和任务分别按所支持的能力连接。局域网仍可独立运行。

- Node.js 22.13 或以上；共享记忆另需 Git。
- 新装用 `sudo bash scripts/install.sh`，默认监听回环 8091。先使用 `/api/health` 验活。
- 服务端令牌文件默认 `/etc/world-eye-server/token`。除健康检查外，管理和目录接口使用 `Authorization: Bearer <token>`，包括反代和回环请求。设备代理使用自己的凭据；URL 不接受管理令牌。
- 公网采用 HTTPS 反代到回环监听。任务接口使用请求头认证，不要在反代日志中记录认证头；代理入口需保留 `Authorization` 和 `X-We-Device` 请求头。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 进程健康 |
| GET | `/api/devices` | 设备目录 |
| POST | `/api/devices/register` | 管理员登记或续心跳 |
| GET | `/.dsh-mesh/v1/tasks/targets` | 可派目标及任务权威 ID |
| POST | `/.dsh-mesh/v1/tasks/dispatch` | 管理员派发 |
| POST | `/.dsh-mesh/v1/agent/{claim,renew,finish}` | 设备认领、续约或回传 |

## 门房对话中继（Door Relay，独立小服务，默认 127.0.0.1:8095）

手机 DSH GO 的「门房」面板和 Mac 的门房值守之间的消息中转（2026-12-25，主人第二问：消息走我们自己的服务器，不经过飞书）。它是独立进程 `src/door-relay-server.mjs`，和 8091 的设备目录不共用进程与令牌；数据是一份 append-only 的 JSONL（`/var/lib/world-eye-door-relay/messages.jsonl`），seq 从 1 起。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/v1/health` | 活着没有（不需要令牌） |
| POST | `/v1/messages` | `{from:"owner"\|"door", text, id?}` 发一条；同 `id` 幂等 |
| GET | `/v1/messages?since=<seq>&limit=&from=&wait=&tail=` | 拉 `seq` 之后的消息；`wait` 最长 25 秒长轮询，`tail=n` 取最后 n 条 |

- 鉴权：`Authorization: Bearer <token>`（或 `?token=`），令牌在 `/etc/world-eye-door-relay/token`，没有就拒起。
- 响应：`{ok, messages:[{seq,id,from,text,at}], lastSeq, now}`；`lastSeq` 是账本最大 seq（不受 from 过滤影响）。
- 文本上限 4000 字（Unicode 码点），body 上限 32 KiB；`limit` 缺省 50、最多 200。
- 公网走 nginx：`deploy/nginx/door-relay-routes.conf`（`/door-relay/` → `127.0.0.1:8095/`，另在 http 块加 `limit_req_zone … zone=door_relay:10m rate=120r/m;`）。
- 客户端在插件里：`lib/door-relay.mjs`（`readDoorRelayConfig` / `relaySend` / `relayFetch`），配置 `<world-eye>/state/door-relay.json` = `{ "url": "https://<host>/door-relay", "token": "…" }`。
- 只走中继不回飞书：`config.json` 的 `door.relayOnly: true`（控制台「设置 › 在岸」有开关，默认关）。开了以后门房这一班的回话、收到回执和交接汇报只发中继，一条都不发飞书。

## 跨网连接到已配对的 DSH 会话

在每台已安装插件的电脑，用该设备的账户运行 `node scripts/prepare-paired-relay.mjs --install /absolute/world-eye-install --origin https://device.example.invalid`。工具读取已有的配对 UUID，在该安装的 `world-eye/state/paired-relay-host.json` 保存两条随机密钥，只在终端输出 VPS 需要的两个摘要；用同一地址重跑不会换密钥或设备身份。将各台输出的 `routes` 合并到 `/etc/world-eye-paired-relay/routes.json`。文件归 `world-eye-relay` 账户、权限为 `0600`；它不包含 DSH 凭据。该账户使用 `systemd/world-eye-paired-relay.service` 运行，默认只监听 `127.0.0.1:8094`。将 `deploy/nginx/paired-relay-routes.conf` 加入设备 HTTPS 虚拟主机，先运行 `nginx -t` 再重载。关闭这个路由可以独立退回 Wi-Fi。

在 `/opt/world-eye-paired-relay` 用随包锁文件安装运行依赖；应用代码与依赖归 root，给服务账户读和进入目录的权限。若打包时使用了私有 umask，先检查该账户可读 `src/paired-relay.mjs`；只调整应用目录，路由摘要配置仍使用前述私有权限。启用前用 `ss -lnt` 确认 8094 只监听回环；公网上没有认证的 WebSocket 握手应返回 401。验证后再启用开机启动。用独立单元重启中继时，各宿主会重新建立连接。

打开本机「设置 → 此设备」；已开启的宿主关闭再开启设备连接后会读取此配置。待 VPS 显示可用再生成配对码。App 从配对码获得中继地址和客户端路由密钥，密钥保存在系统安全存储；证书公钥指纹、宿主 ID、用户主动确认和宿主侧配对凭据仍是最终授权。客户端先尝试同网和同一宿主的地址发现，只有传输不可达才使用 VPS。撤销配对会断开已有的会话连接并拒绝新请求。

VPS 只转发端到端 TLS 的二进制数据；没有 DSH Cookie、启动令牌、通用远程地址、系统输入或 SSH 接口。宿主侧另开仅回环可访问的 TLS 网关，按现有配对权限提供 DSH 会话和文件。每个路由的待用连接及活动连接有并发上限；泄露客户端路由密钥仍须另有宿主配对权限。通过服务端更换该路由摘要及宿主配置，可撤销整条中继；这个操作不撤销原来的 Wi-Fi 凭据。

## 启用定向任务

先选一个写入位置：在 VPS 启用后，跨网使用这个库，并让所有参与该队列的设备指向同一个 HTTPS 地址。不同机器各自创建的队列拥有不同的权威 ID。

```sh
# 在与服务相同的 Node 版本、数据路径和账户下执行：
node scripts/collab-dispatch.mjs init --db /var/lib/world-eye-server/state/dispatch.sqlite
node scripts/collab-dispatch.mjs enroll \
  --db /var/lib/world-eye-server/state/dispatch.sqlite \
  --id example-windows --label Windows \
  --url https://tasks.example.invalid --out /secure/path/windows-agent.json
```

已有任务库会在下次启动时自动加载；首次也可用 `WORLD_EYE_DISPATCH=1` 创建。凭据通过可信渠道发给目标。设备上用 `node scripts/collab-dispatch.mjs agent --config /local/path/agent.json` 启动；默认可回显，其他固定配方由本机选择开启。撤销用同一数据库执行 `revoke --id DEVICE`。管理令牌不分发给设备代理。

维护时执行 `node --test test/*.test.mjs`。插件是任务线协议和存储实现的来源，`scripts/sync-dispatch.sh ../plugin --check` 用于核对发布中的副本。
### 共享记忆权威（候选）

默认未启用。设备台账启用后，可设置 `WORLD_EYE_MEMORY_AUTHORITY_CONFIG` 指向只允许当前用户读写的 JSON 文件。该文件包含 `journalPath`（已初始化的私有裸仓绝对路径）、`generation`（恢复或替换历史时必须变更的代号）和 `grantsFile`（权限为 `0600` 的 JSON 文件）。服务通过已安装的 `dsh-world-eye/memory-authority` 加载内核；隔离开发可另设 `moduleFile` 指向本机候选内核文件。

授权文件按已配对设备 ID 和它当下的设备世代分配权限，例如 `{ "device-example": { "deviceGeneration": "a2b00000000000000000000000000001", "read": true, "write": false } }`。设备重新登记或轮换凭据后必须重新确认权限；只有同名设备 ID 的策略不赋权。客户端在 HTTPS 上使用设备凭据和固定的**记忆世代**，这和台账里的**设备世代**是两件事。服务要求回环监听；可将 `deploy/nginx/memory-authority-routes.conf` 加入自己的 HTTPS 设备入口，只转发五个记忆路由。`/world-eye/v1/memory/view` 只返回有界公开摘要；`/world-eye/v1/memory/proposals` 的重复提议用稳定事件 ID 恢复回执。新手机可在共享记忆设置中绑定同一 HTTPS 权威，使用自己的设备配对凭据；切换聊天宿主不会改变记忆写入身份。旧客户端仍可由已绑定的 DSH 宿主代理读取。

- 主动回忆：可信 DSH 宿主需要 `read: true` 和 `passiveRecall: true`。HTTPS 入口同样要转发 `POST /world-eye/v1/memory/recall-context`。此接口仅匹配公开摘要，最多返回两条带来源 ID 的摘要；私密全文不能参与匹配或返回。新版宿主配置共享绑定后，只在启用汐的会话调用；可设置 `WORLD_EYE_MEMORY_PASSIVE_PILOT=0` 禁用。
- 用户主动调用 `eye_recall`：服务端配置必须打开 `allowExplicitRecall: true`，设备授权必须同时包含 `read: true` 和 `explicitRecall: true`，HTTPS 入口转发 `POST /world-eye/v1/memory/recall`。这个接口能读取私人原文，只给可信宿主单独配对；普通手机、网页和通用设备身份不应获得该权限。授权被撤回、世代不符或权威不可达时，客户端不会回退读取宿主旧库。
- 个人总控台读同一权威时，在已启用 Passkey 与 `taskSocket` 的总控台配置中加 `"memoryAuthority": true`。页面从专用 Unix socket 获取当前提交、世代、水位和最近摘要；摘要只进入已通过 Passkey 的网页，设备 API 与 App 登录后的设备列表不会取得它。断开权威时页面明确显示不可读，不会把本地旧 `brain-status.json` 当成最新。还未切换的总控台将该文件标作「旧只读副本」。

### 从独立发行包验证共享记忆

在发行源码树的 `plugin/` 生成插件包，使用该次发行清单里的 SHA-256 对照，不从个人工作仓或旧缓存取同名包。服务不需要另外一份记忆实现：

```sh
cd plugin
npm pack --ignore-scripts
cd ../vps
npm ci --ignore-scripts
# 先按发行清单独立确认插件 tarball 的 SHA-256，再执行：
npm install --ignore-scripts --no-save --package-lock=false ../plugin/dsh-world-eye-0.1.11.tgz
npm run test:memory
npm test
```

配正式 VPS 时，模块应安装在服务实际运行的安装目录；systemd 方式通常是 `/opt/world-eye-server`。可以先在隔离目录完成测试，再把同一摘要的 tarball 装到部署目录。未配置权威时无需装插件包。首次切换分两步：在原宿主停旧写入并生成经过还原验证的备份；用私有通道将 `mac-baseline.bundle` 和 `cutover.json` 传到私有目录（目录 `0700`、文件 `0600`，服务账户拥有两者），由服务账户运行插件中的 `scripts/restore-memory-cutover.mjs --staging /absolute/private-transfer --target /absolute/new-container`。成功后把 `journalPath` 指到新容器内的 `authority.git`。命令拒绝覆盖已存在的容器或装入已接收新写入的备份。配置并连通服务前，需要同一设备台账和独立授权文件；不得同时启动第二个写者。

### 潮信班次的设备任务

潮信可使用现有 VPS 任务权威，设备不用重新登记。配对宿主把 App 的指定班次映射到同一个任务库；只有在线且公布相应固定配方的设备才能接单。汐从聊天提议的任务先暂存，仍属当前班才发布待审，你从 App 审核后，代理才领到任务。回执、审核决定、结果文件及通知都用原班次的编号回查。

1. 给 VPS 回环任务服务设置 `WORLD_EYE_TIDE_TASK_POLICY`，指向服务账户持有的 `0600` JSON。字段为 `version: 1`、`workspaceId`、现有任务库的 `authorityId`，以及两枚独立随机凭据的 SHA-256（`proposalHash` 和 `ownerHash`）。两枚凭据分别使用 32 字节随机数的无填充 Base64URL 表示。
2. 在设备 HTTPS 虚拟主机中启用 `deploy/nginx/tide-task-routes.conf`。它只转发 `POST /we/v1/tide-tasks`；管理 Bearer、通用派活 API 和总控 Unix 套接字仍不外露。
3. 宿主数据根的 `state/tide-task-authority.json` 填 `version: 1`、`origin`（仅 HTTPS 源）、`workspaceId`、`authorityId` 和 `proposalToken`。在 App 配对宿主的安装数据根另放 `state/tide-task-review.json`，对应相同版本、来源、工作台及权威，并将凭据字段改为 `ownerToken`。文件均须为本机服务账户持有的 `0600`。汐的工作台工具只使用提议凭据，审核凭据由配对 App 的操作入口读取。
4. 先核对 VPS 健康检查、匿名拒绝和已登记执行器，再从 App 发只读提议测试。后端不可用时，设备任务显示不可用，不会换用另一套库；原班聊天与通知仍由配对宿主管理。

### 潮信接班服务（候选）

默认关闭。服务保存一个工作台的事件、运行租约和当前班次；查看归档不需要成为当值宿主。设备台账与共享记忆使用同一个注册来源。以服务账户准备权限为 `0700` 的独立数据目录和权限为 `0600` 的配置及授权文件，设置 `WORLD_EYE_PRESENCE_AUTHORITY_CONFIG` 指向配置文件。配置包含 `file`（专用 SQLite 文件绝对路径）、`workspace`（固定工作台 ID，32 位小写十六进制）、`persona`（人格版本）、`memoryGeneration`（共享记忆世代）和 `grantsFile`（设备授权文件绝对路径）。

每台允许浏览该私人工作台的设备须在授权文件中按设备 ID 设置 `deviceGeneration` 和 `view: true`。只有设了 `owner: true` 才可代主人发话或请求停止指定班次；只有显式配置 `hostPlatform` 为 `mac`、`windows`、`linux` 或 `android` 才能参与接班。授权变化即时作用于下一次提交，重新登记不会继承旧权利。宿主必须追平同一世代的历史再申领。停止请求与实际结束是两条事件；等待结束期间拒绝再向原班次发送或对外提交原班次回复。

服务从同版本插件包的 `dsh-world-eye/presence-authority` 加载内核，安装好发行包后运行 `npm run test:presence` 可核验真实回环 HTTP 和设备授权。入口要求回环监听；在完整宿主接班、运行恢复和旧写入关闭的验收通过后，才把 `deploy/nginx/presence-authority-routes.conf` 加进既有设备 HTTPS 虚拟主机。恢复本地模式前先停共享调度、撤下该路由，保留数据库。当前服务只保护自己事务里的操作；旧门房、插件的外部发信工具与记忆写入必须先接入同一判定。本候选尚不能替代整套现役调度。

## 自托管总控台

`src/control/owner.mjs` 在私有 Unix 套接字提供每台设备的视图，发布包不含个人设备清单、反代认证配置或实际记忆。参考 `systemd/world-eye-control.service` 为所用发行版设置 Node 绝对路径、独立服务账户和反代组。配置 JSON 包含 `owner`、`authority`（必须与 HTTPS 主机完全相同）、`heartbeatDir`、`stateDir` 和 `devices`；控制台按固定设备标识关联数据，不按显示名称猜测。

总控台单独安装。在独立目录（例如 `/opt/world-eye-control`）解包 VPS 发行物，保留同版的 `src/`、`package.json` 和 `package-lock.json`，用 Node.js 22.13 或以上运行 `npm ci --omit=dev --ignore-scripts`，再按服务单元指向该目录。WebAuthn 依赖由锁文件安装；总控台可以独立升级。不要在已安装共享记忆插件的运行目录上执行 `npm ci`，该命令会替换 `node_modules`。原 `scripts/install.sh` 只安装设备目录和任务入口。

未配置 `passkeys` 时，HTTPS 反代须先验证所有者身份，再覆盖 `X-World-Eye-Owner` 与 `Host`；套接字和静态资源都不能绕过反代认证。缺少近期可验证心跳或共享摘要时，页面显示未知或未同步。旧日志摘要导出是显式的本地维护入口，不默认安装定时器。

可在**独立的自有 HTTPS 域名**启用单所有者 Passkey。先在隔离部署中配置证书、固定 Host 和私有 Unix 套接字。服务配置增加：

```json
{
  "passkeys": {
    "origin": "https://console.example.invalid",
    "file": "/var/lib/world-eye-owner-auth/passkeys.sqlite"
  }
}
```

`origin` 必须与浏览器实际打开的 HTTPS origin 相同，`authority` 必须与它的 Host 相同（含非默认端口）；迁移域名不能沿用旧凭据数据库。上面使用保留示例域名，部署时换成自己的 DNS。反代转发总控台根路径、静态文件与 `/auth/`，把 `Host` 固定为配置值，**始终覆盖**来访的 `X-World-Eye-Owner`。为 `/auth/passkey/options` 设置按来访 IP 限速，不向浏览器公布套接字文件。启用后，反代身份只可用于首把密钥登记；读取设备、记忆和任务仍须有效的 Passkey 会话。

1. 首次配置期间在**同一个 HTTPS origin**保留独立的所有者反代认证，反代只在已确认是该所有者时填 `X-World-Eye-Owner`。用总控台服务账户运行 `node src/control/owner.mjs /etc/world-eye-control/owner.json --bootstrap`，在浏览器的「首次配置」录入十分钟单用码，完成系统指纹、PIN 或安全钥匙验证。数据库目录用服务单元的私有 `StateDirectory`，不要和数据快照目录共用权限。
2. 用已验证的浏览器确认读得到设备，再用另一个会话验证可正常登录和退出。撤去仅为首登启用的反代账号认证，常规入口将所有者身份头设为空。未登录只能得到公共登录壳，直接访问快照返回 401。
3. 登记备用密钥，在服务账户下运行 `--issue-recovery` 生成离线恢复码，保存到密码管理器；不要放进命令行参数或日志。全丢时由同一服务账户用 `--recover` 从标准输入读离线码；旧密钥与会话立刻失效，返回新的首登码。再次临时启用步骤 1 的反代保护完成重绑。

登录 cookie 最长 90 天，退出和撤销即时生效。增删密钥和撤销其他会话必须为**这次操作和目标**重新验证；15 分钟内单次有效。总控台展示近期安全审计。飞书备用登录仍未接入。

### 并行部署独立的 HTTPS 总控台

现有只读入口可以继续使用。将核过摘要的 VPS 包解到 `/opt/world-eye-owner-https`，用 Node.js 24 按锁文件安装生产依赖。使用 `systemd/world-eye-owner-https.service` 和 `deploy/owner-config.example.json`：建同名专用系统账户（无登录 shell），由 root 私有保存 `/etc/world-eye-owner-https/owner.json`（0600）。服务以 systemd 授权的文件副本读取配置，认证库在另一个私有目录。反代只需访问 `/run/world-eye-owner-https/app.sock`；不应能读取配置或认证库。设备快照目录只授予服务读取权限，应进一步指定实际的心跳来源；任务权威和共享记忆在安全接线后再启用。

1. 首先添加专用域名的 DNS，签发只覆盖该主机的独立 TLS 证书。如果用 HTTP-01，在 nginx 安装 `deploy/nginx/owner-acme-http.conf` 并替换域名，创建只用于签发的 `/var/www/world-eye-owner-acme`，运行 `certbot certonly --webroot -w /var/www/world-eye-owner-acme -d <实际域名>`。证书就绪后配置 `deploy/nginx/owner-https.conf`，替换域名、证书文件及本机相应路径，然后按 HTTP 级配置装载。日常默认将 `owner-passkey-mode.conf` 安装为 `/etc/world-eye-owner-https/nginx-mode.conf`。准备首次登录时临时换成 `owner-bootstrap-mode.conf`，设置与 JSON 相同的所有者标识；密码文件只允许一名已验证的所有者，nginx 可读但不能修改。每次用 `nginx -t` 验过再 reload。
2. 启动独立服务后，管理员在可信本地终端运行以下命令取十分钟单用码。不要把码抄入命令参数、配置或日志。离线恢复沿用同样的配置权限。

   ```sh
   sudo systemd-run --quiet --wait --pty --collect \
     -p User=world-eye-owner-https -p Group=www-data -p UMask=0077 \
     -p LoadCredential=owner.json:/etc/world-eye-owner-https/owner.json \
     -p ProtectSystem=strict -p ProtectHome=true \
     -p ReadWritePaths=/var/lib/world-eye-owner-https-auth \
     /bin/sh -c 'exec /opt/node24/bin/node /opt/world-eye-owner-https/src/control/owner.mjs "$CREDENTIALS_DIRECTORY/owner.json" --bootstrap'
   ```

3. 在独立域名认证后完成首把 Passkey。将反代配置原子替换为日常模式，`nginx -t` 后 reload；在新浏览器会话确认未登录快照返回 401，再实测登录、四台设备视图和退出。Android 的正式签名关联单独启用；设备注册和任务代理仍用原设备服务域名。
4. 回退时停用这个独立 vhost、检查 nginx 配置并 reload，再停用这个单元。保留认证库供同一域名恢复；原只读入口、设备服务和记忆写入保持独立。

### 从个人总控为本机 VPS 签发会话配对码

先启用 VPS 的配对中继和世界之眼 DSH 服务。本机控制台须使用私有密钥，且安装版本须支持只在跨网入口就绪时签发配对码。建立专用系统组 `world-eye-owner-invite`，只让个人总控服务账户加入该组；不要加入反代账户。安装 `systemd/world-eye-vps-pairing.{socket,service}`，按实际部署填写 Node、本机端口和密钥文件路径。启动并启用 **socket** 单元，签发进程由它启动并使用 VPS DSH 的服务账户。该进程只有一条固定的签发路径，不把本机控制台密钥交给总控或 nginx。

在所有者配置设 `"sessionPairing": "vps"`，其中 `vps` 是实际的设备卡片 ID，且该卡片平台为 Linux、`local: true`。给个人总控服务增加 `SupplementaryGroups=world-eye-owner-invite`，保留原有任务组。更新个人 HTTPS nginx 路由至本版示例（仅新增该设备的配对路径，后端仍严格匹配配置 ID）。检查 nginx 和单元后重启总控、重载反代。匿名同源请求配对接口应返回 401，反代账户不能连接签发 socket。总控每次签发要求针对该设备的单次 Passkey 复验；二维码至多五分钟有效，签发日志只记事件和设备 ID。关停时删去 `sessionPairing` 配置并停用签发 socket，原本机配对保留。

### Android App 登录（候选）

在总控配置的 `passkeys` 对象里添加 `androidClients` 数组，每项为 `{ "packageId": "org.example.worldeye", "label": "世界之眼", "path": "/app/return", "fingerprints": ["<签名证书 SHA-256，以冒号分隔的 32 个大写十六进制字节>"] }`。字段取自审过的安装包和已有签名记录；不要把调试证书登记到正式入口。试用包与正式包使用不同的包名和回调路径 `/app/return-dev`、`/app/return`。App 构建使用 `WORLD_EYE_OWNER_HOST`（仅主机名，HTTPS 443），与总控的 `passkeys.origin` 完全一致。每个自托管域名都需相应构建；缺少配置的通用包不开放登录。

以同一 HTTPS 根域路由总控页面、`/app/authorize`、已登记的 `/app/return*`、`/app-auth.js`、`/auth/app/*`、`/we/v1/auth/app/*`、`/we/v1/app/devices` 及 `/.well-known/assetlinks.json`。Android 必须能匿名以 200 和 `application/json` 读取关联文件，不能发生跳转或进入反代登录。不要将这些路径转给设备任务服务。对 `/we/v1/auth/app/start`、`/exchange`、`/refresh` 和浏览器 Passkey options 按来源限速；代理日志不要记录请求体、认证头或响应体。相关请求回调使用片段，授权码不进 HTTP URL 的请求行。

Android 12 及以上在系统确认域名签名关联并允许 App 打开该域后，进入「互联 → 个人总控台」。App 保留发起事务的 verifier 和 state；浏览器用 Passkey 登录，用户明确确认读取设备；回调后用 PKCE S256 换取单独的 App 会话。授权码有效期最多 60 秒且单次使用；访问令牌有效期最多 10 分钟。刷新凭据只在系统安全存储，轮换单用，重放已花掉的刷新凭据会撤销对应 App 会话。绝对会话期限 90 天。浏览器「连接与安全」能识别并经 Passkey 复验撤销 App 会话；App 也能主动退出。

本版 App 会话只有 `devices.read` 签发权限，只展示设备名称、平台、状态和最后上线，不能当所有者浏览器，也不替代设备配对。需要再次验证的 App 写操作、飞书备用登录及生产设备验证分开验收。


### 在每台设备的页面上看任务和派活

需要已启用的任务权威和 Passkey。总控台通过专用 Unix socket 访问同一个任务库，和手机 App、设备代理共用任务编号与回执。它不读取设备管理 Bearer，也不直接打开任务数据库。每台设备的页面只显示自己显式绑定的任务；重名不会建立绑定。代理已签到并开放回显或某配方，页面才提供相应操作。执行中的任务显示状态，网页只取消待领取任务。

部署时把设备登记服务与总控台的候选版本一起更新，并先在隔离环境核验：

1. 创建专用系统组（例如 `world-eye-task-console`），不要将 nginx 加入该组。由部署配置为任务权威的实际运行账户准备 `/run/world-eye-task-authority`：属主为该账户，属组为专用组，模式 `0750`。使用 tmpfiles 确保重启后仍有目录（默认权威以 root 运行时可用 `d /run/world-eye-task-authority 0750 root world-eye-task-console -`）。
2. 在设备登记服务的 EnvironmentFile 设置 `WORLD_EYE_OWNER_TASK_GROUP` 为该组的数字 GID。若权威的服务单元启用了 ProtectSystem=strict，权威单元的 [Service] 段需要 ReadWritePaths=/run/world-eye-task-authority。为总控台单元新增 `SupplementaryGroups=world-eye-task-console`，保留现有与反代共享的组以接收浏览器请求。确认总控台服务账户能连接 `console.sock`，反代账户本身不能连接。浏览器的 `/api/v1/tasks/intent`、`/api/v1/tasks/execute`、`/we/v1/device-intent`、`/we/v1/devices/<总控卡片 ID>` 转给总控台。设备凭据只读的精确路径 `GET /we/v1/devices` 转给设备登记服务，保留两个设备认证头。总控域名和设备服务域名可分开；勿把设备 API 直接指向总控的 Unix socket。
3. 总控台 JSON 增加 `"taskSocket": "/run/world-eye-task-authority/console.sock"`。在需要派活的 `devices` 项下面加 `"dispatch": {"agentId":"example-windows","recipes":["system-info"]}`。`agentId` 填实际配对的任务代理 ID，与设备台账的显示名无关；每个代理只能绑定一次。配方同时需要在代理本机明确开启。留空 `recipes` 时仍可回显。禁用时删除 `taskSocket` 和服务的 `WORLD_EYE_OWNER_TASK_GROUP`，可继续保留原来的只读页面。

派活和取消均为当前浏览器会话、目标和内容单独复验，许可最长 15 分钟且只能消费一次。重试使用同一请求标识，新一轮复验后可取回之前的任务编号；同标识改内容返回冲突。任务代理轮换凭据时，已排队的旧任务被取消，旧任务授权不能把工作转交给替换后的代理。任务队列的旧兼容 API 和代理协议仍在原路径工作。

已有旧会合服务且没有任务库时，可用 `systemd/world-eye-task-authority.service` 并行部署新权威。将同一包安装到 `/opt/world-eye-task-authority`，建单用途系统账号 `world-eye-task-authority`，以 `world-eye-task-console` 为其主组。在仅 root 可读的 `/etc/world-eye-task-authority/admin-token` 生成独立管理令牌，并在同目录的 `env` 设置 `WORLD_EYE_OWNER_TASK_GROUP` 为这个组的数字 GID。该服务只监听 `127.0.0.1:8093`，并用 systemd 管理私有状态目录和受限的 Unix socket。不要同时启用另一份正式任务库。

启动后先验证回环健康接口和 `/run/world-eye-task-authority/console.sock`。将 `deploy/nginx/authority-upstream.conf` 安装为 `/etc/world-eye-task-authority/nginx-upstream.conf`，在已有设备 HTTPS 虚拟主机内包含 `authority-routes.conf`，检查后重载。此接线仅转发使用设备凭据的目录和设备代理路由；任务管理 Bearer 接口仍只在回环，网页通过专用 socket 而非公开代理。先核验公开路由拒绝匿名和错误方法、nginx 用户读不到专用 socket、旧登记地址仍在线。回退时先移除新版虚拟主机中的 include 并重载、停掉新服务，保留私有的任务库以供恢复。打开共享记忆是另一次迁移：先停旧写入者，验 Mac 唯一基线及恢复，再配置正式记忆授权。

如果 VPS 自身也是受控设备，为它创建独立系统账号 `world-eye-vps-agent`，使用 `systemd/world-eye-vps-agent.service`。按前面的登记命令在任务权威上签发新的凭据，地址填设备 HTTPS 入口。把凭据放在代理账户的私有状态目录 `/var/lib/world-eye-vps-agent/agent.json`，文件权限 `0600`，目录权限 `0700`。设置 `"recipes": {"system-info": true}` 可回显平台、架构与 Node 版本；默认不公布文件目录或接受设置修改。代理只访问设备 HTTPS 接口，不加入任务套接字组、不读取管理令牌或总控配置。确认代理签到后，在拥有者控制台的 VPS 卡片配置对应的 `dispatch.agentId` 与允许的配方，再启用 `taskSocket`。正式总控至少需要一项真实的卡片与代理绑定。

设备页面的别名和协同撤权只作用于显式绑定的代理。已验证的代理代际、页面修订号、别名和操作均绑定到单次 Passkey 复验；心跳不会改掉别名。撤权会停止该凭据读目录和共享记忆、取消待领任务，并将未回执的在途任务标为结果未知。旧 Remote、屏幕会话、共享局域网令牌和 SSH 分别管理。配对代理可读同一权威的有限设备目录（显示名、平台、是否在线／已撤、最近心跳和修订号）；令牌和代际不随此目录返回。生产仅为同一所有者的配对设备发放这些凭据。

### 让 Android 手机接收班次任务

启用上面的任务套接字后，可在总控台私有配置里加 `phoneTaskOrigin`，值是设备代理的 HTTPS 源（例如 `https://tasks.example.org`，不带路径）。同时更新 `deploy/nginx/owner-https.conf` 和 `deploy/nginx/authority-routes.conf` 对应路由。总控台的「连接与安全 → 添加接单手机」用 Passkey 限时签发；App「我的设备 → 手机接收任务」到编译时配置的总控域领取。配对码三分钟一次有效，服务端只保留摘要。App 保存设备凭据后还要在手机上开启相应能力及接单。手机只能按本机批准读取系统版本或打开事先选定的一个应用，并能回执原任务。

通过配对建立的 Android 设备从权威任务库进入总控设备卡。已配置的静态卡片不会因重名被替换。解绑可从手机发起，或在总控对应卡片撤销；待领取工作取消，已经开始且没有回执的工作记为结果未知。本入口只负责接收明确批准的任务；屏幕共享／输入、聊天宿主、记忆访问各自按对应授权实施。

### 在设备页面修改本机看片设置

参与设备在私有 `dispatch-agent.json` 里加 `"allowLocalSettings": true` 后重启其代理；未开启的设备不会上报设置或接受修改。代理用 `WORLD_EYE_HOME` 确认它所管的世界之眼数据目录，应该与该设备的插件一致。路由 `/we/v1/settings/schema`、`/we/v1/settings-intent` 和 `/we/v1/devices/<总控卡片 ID>/settings` 转发给总控台；设备代理的 `/.dsh-mesh/v1/agent/settings/{poll,start,finish}` 转给设备登记服务并保留设备认证头。旧代理可继续使用任务功能。

目前开放 `watch.frames`（看片取样帧数，3–48）和 `watch.seconds`（抖音转写时长上限，15–600 秒）。改动写入目标的 `device.local.json`，下次打开视频时使用；勾选「沿用共享默认值」清除此设备的覆盖。不会修改共享默认值，也不会回传其他配置或密钥。

修改需要基于近期设备读回值，使用 `If-Match` 并对目标、配对代际、修订号和改动内容复验。提交后显示等待领取，只有收到配对设备回执才显示已应用。若设备改过设置则显示冲突，重新读取后复核；出发前过期不会执行。若设备已经获得短期开始许可却未送回回执，页面标记结果未知，重新读取设备再决定是否修改。撤销或轮换凭据时，旧操作不能继续取得许可或提交新旧配对混用的回执。
