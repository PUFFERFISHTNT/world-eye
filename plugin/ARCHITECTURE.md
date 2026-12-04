# 架构与部署

`index.js` 对接 DSH 生命周期；`tools/` 按职责注册工具；`lib/` 是可独立验证的业务模块；`console/` 提供控制台。框架提示词放在 `prompts/`，每个部署的私有覆盖放在 `WORLD_EYE_HOME/prompts`。未配置的推理服务或渠道保持不可用。

## 定向任务

任务数据库位于 `WORLD_EYE_HOME/state/dispatch.sqlite`，一次部署只选一个写入端。管理员可以用 `node scripts/collab-dispatch.mjs init` 初始化，用 `enroll --id DEVICE --url ORIGIN --out FILE` 签发单设备凭据，用 `devices` 查设备或用 `revoke --id DEVICE` 撤销。本机代理用 `node scripts/collab-dispatch.mjs agent --config FILE` 启动，并根据自身配置开放固定能力。凭据文件要走可信渠道，不能进源码库。

局域网和 VPS 是两种部署位置；请勿在两处各开一个独立数据库后当成同一个任务系统。公网必须通过 HTTPS。任务能力仅包括回显和代理本机配置允许的固定配方。这里的任务投递不提供屏幕共享，也不把应用输入交给系统命令解释器。桌面控制、Android 授权和跨网路径需另行配置和验收。

## 旧记忆迁移演练

先选定一台含可信完整历史的宿主。`node scripts/shadow-memory-migration.mjs --checkout REPO --device LABEL --shadow` 两次核对该宿主的热文件和月度归档，使用实际工作文件，包括未提交内容。也可用 `--repo REPO --commit FULL_OID --shadow` 复现过去某一固定提交。演练只在临时私有目录中核对原始字节、旧召回、权限投影、日志重放和独立备份的恢复，结束时删掉临时库；不切换生产。正式切换前需停止旧写入、抽查未确认队列，从指定宿主重新取本次切换的水位并保留私下可恢复的备份。

### 准备正式切换

1. 先升级或停掉所有操作旧记忆文件的进程，包括旧版 DSH、门房、定时脚本和同步任务。这些旧版本不会检查新版写入标识。保留旧库、待发原稿和一份独立备份。用影子演练确认选定的 Mac 工作副本可完整读取。
2. 在这台 Mac 上运行 `node scripts/prepare-memory-cutover.mjs --checkout /absolute/mac-checkout --staging /absolute/private-stage --freeze-legacy`。暂存目录应在 checkout 外，其父目录须存在。这个命令会实际停止新版进程向所选旧库写入；用于演练时须传临时工作副本。它从冻结后的水位捕获热库与归档，保留原字节，写入独立 `authority.git`，且只从重新克隆并核验过的 `mac-baseline.bundle` 写出 `cutover.json`。暂存目录含私有历史，只能用私有通道保存。
3. 用私有通道传输 `mac-baseline.bundle` 与 `cutover.json`，在服务端以服务账户运行 `node scripts/restore-memory-cutover.mjs --staging /absolute/private-transfer --target /absolute/new-container`。它核对 Git 结构、切换提交、原始输入摘要和日志重放，只发布到新的私有容器。再把权威的 `journalPath` 指向该容器中的 `authority.git`。传输目录与文件只允许服务账户访问。
4. 中途失败时用同一准备阶段的暂存目录重试；失败不会解除冻结，不要另开第二个权威。若暂存库已接受新事件，准备工具不再覆盖它。上线前在 VPS 权威与各客户端核对同一世代、水位、读写权限和恢复路径。上线接受新写入后，回退应先停止派发和写入，并从新权威导出已确认增量；不得恢复旧文件的独立写入。

旧私有源仓的历史、标签、数据和构建文件不属于这棵发行树。
