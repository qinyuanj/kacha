# 可信自动更新与安全重启安装（#164 / #316 / #317）

自动更新只在**内置发布者公钥**的发布构建里开放。选版、下载与签名校验都在 Go 服务
`desktop/internal/updateservice`；页面只按快照分支，自己不做信任判定。完整架构决策见 [ADR 0032](../docs/adr/0032-native-mygo-updater-and-five-asset-release.md)。

首日整体验收（#165）记录见 [ACCEPTANCE-165.md](../docs/release/ACCEPTANCE-165.md)：隔离测试发行的选版、验签与拒篡改已有可复核证据；正式发布、真机升级与 SmartScreen 观察在 2026-11-17 写下时仍阻塞，owner 2026-11-21 已确认结清。

## 已实现并已验证（MyGo 原生 Updater 客户端链路 + 五件套发布门禁）

- **可用性对齐**：`desktop/internal/updateservice` 封装 MyGo 原生 `mygo.Updater`，`Enabled()` 与 `mygo.Updater.Enabled()` 对齐并要求内置发布者公钥有效（开发模式、`--debug` 或安装目录不可写时自动关闭）；桌面壳 `Info().Features.Update` 直接读取 `updates.Enabled()`。项目禁用 MyGo 原生更新弹窗插件，避免绕过任务互斥与画板保存保护。
- **自定义静态源与选版**：`mygo.config.ts` 的 `updates.url` 使用保留域名占位地址（`https://updates.kacha.invalid/updates`），运行时通过 `mygo.Updater.SetSource` 接入内网 Gitea 静态源（默认 `http://lzxsvn:3000/qinyuanj/kacha-cd`，局域网直连绕过系统代理），从 `latest/update-windows-amd64.json` 读取 MyGo 清单，按 `mygo.CompareUpdateVersions` 选版并要求携带 `signature2`，归档下载地址锁定到不可变版本标签 `v<版本>/kacha-<版本>-windows-amd64.tar.gz`。
- **两阶段本地缓存与预验签**：后台预下载先流式写入 `<数据根>/更新/kacha-<版本>-windows-amd64.tar.gz.part` 并实时上报进度，核对字节数与内置发布者公钥的 Ed25519 `signature2` 声明后才原子改名落盘并进入 `ready`（同时清理历史更新缓存）；预下载阶段不触碰安装目录。
- **原子替换、重启与首启回滚**：只有用户确认安装时才在 `Install()` 中复核本地缓存完整性，并通过 `SetSource.Open` 把本地缓存交给 `(*mygo.Update).Install(ctx, nil)` 完成原子替换（保留 `.mygo-previous` 回滚数据），成功后清理缓存并调用 `mygo.App.Relaunch()`。替换失败时原地回退不重启，缓存完好则保持可重试并给出错误原因与手动下载页。启动时读取 `mygo.Updater.RolledBack()`，若发生首启崩溃自动回滚则写脱敏诊断日志、明确提示已恢复到上一版本并跳过坏版本。
- **数据根迁移协同**：通过 `dataroot.Roots` 原子租约（`TryUse` / `BeginMoveOrBusy`）让数据根迁移与更新下载、缓存清理及替换全程双向互斥；`ready` 静止态允许迁移，迁移后 `Install()` 自动从新数据根读取并复核已验签缓存。
- **检查时机与安装前保护**：启动后约 3 秒检查一次，每次检查结束后约 6 小时再检查，设置里随时可手动检查。有未结束的生成任务时拒绝安装并提示「任务结束后可更新」；否则拒绝新提交、等在途操作结束、严格保存全部打开的画板与界面状态；任一保存失败就解除保护、恢复正常创作。
- **五件套双验签与 `draft` 原子翻正（#317）**：`build_desktop.py --require-signing` 在构建前预检私钥配对、构建后断言框架 `.tar.gz` 归档与 MyGo `update-windows-amd64.json` 均非空；`tools/signrelease` 不再生成或改写 `update-windows-amd64.json`，只生成 NSIS 安装器 `.exe.sig` 并写出覆盖四项资产的 `SHA256SUMS`；`verifyrelease`、`release_gate.py` 与 `publish_release.py` 共享同一内置公钥与双验签路径；`publish_release.py` 以 `draft: true` 建版，最后上传 `update-windows-amd64.json`，读回核对一致后单次 `PATCH` 翻正为 `draft: false, prerelease: false`。

## 发布环境边界

自动更新是否放开取决于构建时内置的发布者公钥；当前仓库已有公钥，私钥仍在发布环境，不写入仓库、构建产物或发行资产。**旧 Tauri 的 `rsign` 密钥不能用于 MyGo Ed25519 签名。**

发布链除私钥与令牌外，真机安装、非管理员安装、开始菜单入口、升级保留画板和凭据、SmartScreen 提示仍必须在已解锁 Windows x64 会话中留证；自动化验签与构建通过不能代替这些人工证据。

## 五件套资产职责与发布步骤（发布环境）

五件套均落在 `build/windows-amd64/`：

- `kacha-<版本>-windows-amd64.tar.gz`：MyGo 自动更新归档（内含 `signature2` 保护的应用包）；
- `update-windows-amd64.json`：MyGo 框架更新描述（含 `signature2` 与派生自 `## <版本>` 节的说明，后续工具保持其逐字节不变）；
- `kacha-setup-<版本>-amd64.exe`：MyGo 当前用户 NSIS 手动安装器；
- `kacha-setup-<版本>-amd64.exe.sig`：`tools/signrelease` 生成的安装器 Ed25519 签名；
- `SHA256SUMS`：`tools/signrelease` 写出的前四项资产 SHA-256 校验清单（仅用于发现损坏，不能替代签名）。

```powershell
# 1. 注入发布私钥（不回显）并预检与客户端内置公钥配对；非 0 即停止。
$env:MYGO_UPDATER_PRIVATE_KEY = (Get-Content "$HOME\.kacha\updater\mygo-update.key" -Raw).Trim()
go run ./desktop/cmd/verifyrelease -check-private-key

# 2. 发布 PR 已完成人工更新说明复核并在开发机通过 python packaging\verify.py 后，执行强制签名 release 构建。
#    （--require-signing 会先复跑私钥预检，并在构建后断言 .tar.gz 与 MyGo 格式 update-windows-amd64.json 非空）
python packaging\build_desktop.py --require-signing

# 3. 仅签发 NSIS 安装器 .exe.sig 并写出覆盖四项资产的 SHA256SUMS（绝不改动框架 update-windows-amd64.json）。
go run ./tools/signrelease -installer build/windows-amd64/kacha-setup-<版本>-amd64.exe -version <版本> -out build/windows-amd64

# 4. 按客户端同一内置公钥与算法做五件套双验签（.exe.sig + signature2 + SHA256SUMS + ## <版本> 派生说明）。
go run ./desktop/cmd/verifyrelease -dir build/windows-amd64 -version <版本> -changelog build/derived/updater-changelog.md

# 5. Gitea draft 原子翻正上传（默认读 build/windows-amd64；上传前先完整双验签，读回核对后单次 PATCH 翻正）。
$env:GITEA_TOKEN = "<token>"
python packaging\publish_release.py
```

## 失败重试与撤回规范

- **草稿中途失败重试**：若第 5 步中途网络或上传报错，远端停留在 `draft: true` 且对应 `v<版本>` tag 尚未生成；直接重跑同一条 `publish_release.py` 命令即可（按 Gitea 28.4.0 写权限 token 直查原草稿并确认 tag 明确 404 不存在，先撤下旧 `update-windows-amd64.json`，替换其余四项资产，最后重传描述并在读回全部 5 份核对通过后单次 `PATCH` 翻正）。
- **禁止静默换包与 tag 不可变**：对已翻正的正式发行（`draft: false`）、远端已存在 `v<版本>` tag（含既有 tag 无 release、或曾公开后撤回转回 `draft: true` 的版本），`publish_release.py` 一律在任何远端写操作前报错退出；查询 tag 返回非 404 异常（状态不明）也拒绝写入。
- **本机跨进程发布锁与单写入者前提**：`publish_release.py` 在任何远端 API 调用前直接依据客户端 `lock_scope` 与 `_origin_of` 归一后的 `(scheme, host, numeric port, repo, tag)` 获取本机跨进程非阻塞排他锁（不依赖进程 `TEMP`/`TMP`/`TMPDIR`：Windows 为当前登录会话 Win32 Named Mutex，Linux 为当前主机 network namespace 抽象 Unix Domain Socket，其他 POSIX 为账号 `passwd` 主目录 `fcntl.flock`），并持有至远端五件套读回核对与 `draft: false` 翻正完成（或异常/崩溃退出）后才释放；同标签锁冲突立即失败退出且零远端请求，异标签互不阻塞。跨机器、跨 Windows 登录会话/容器网络命名空间或 Gitea Web 手工修改发行须遵循单写入者运维前提，不与发布脚本同时操作同一标签。
- **撤回问题版本**：统一将对应 Gitea Release 修改为 `prerelease: true` 或 `draft: true`（撤回后的版本号/tag 不可再次发布），**严禁单独删除 `update-windows-amd64.json` 附件来撤包**（单删清单会让 `latest` 指向残缺正式版，导致客户端持续报错且手动安装器与元信息不一致）；修复后必须使用新版本号重新发版。

发布顺序只有四个门槛：更新说明审查、完整验证、私钥配对、五件套双验签。任何一步失败都停止，不直接上传，也不另写一份发布说明。

发布说明只有一个来源：`docs/release/changelog.md` 的当前版本一节（ADR 0024）；`build/derived/updater-changelog.md` 由 `build_desktop.py` 构建前自动派生并字节级核对，位于 `.gitignore` 忽略目录，不提交到仓库，也不另写 `release-notes-<版本>.md`。
