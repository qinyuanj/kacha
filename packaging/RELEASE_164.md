# 可信自动更新与安全重启安装（#164）

自动更新只在**内置发布者公钥**的发布构建里开放。选版、下载与签名校验都在 Go 服务
`desktop/internal/updateservice`；页面只按快照分支，自己不做信任判定。

首日整体验收（#165）记录见 [ACCEPTANCE-165.md](../docs/release/ACCEPTANCE-165.md)：隔离测试发行的选版、验签与拒篡改已有可复核证据；正式发布、真机升级与 SmartScreen 观察在 2026-11-17 写下时仍阻塞，owner 2026-11-21 已确认结清。

## 已实现并已验证（#316 已迁至 MyGo 原生 Updater 客户端链路）

- **可用性对齐**：`desktop/internal/updateservice` 封装 MyGo 原生 `mygo.Updater`，`Enabled()` 与 `mygo.Updater.Enabled()` 对齐并要求内置发布者公钥有效（开发模式、`--debug` 或安装目录不可写时自动关闭）；桌面壳 `Info().Features.Update` 直接读取 `updates.Enabled()`。
- **自定义静态源与选版**：通过 `mygo.Updater.SetSource` 接入内网 Gitea 静态源（默认 `http://lzxsvn:3000/qinyuanj/kacha-cd`，局域网直连绕过系统代理），从 `latest/update-windows-amd64.json` 读取 MyGo 清单，按 `mygo.CompareUpdateVersions` 选版并要求携带 `signature2`，归档下载地址锁定到不可变版本标签 `v<版本>/kacha-<版本>-windows-amd64.tar.gz`。
- **两阶段本地缓存与预验签**：后台预下载先流式写入 `<数据根>/更新/kacha-<版本>-windows-amd64.tar.gz.part` 并实时上报进度，核对字节数与内置发布者公钥的 Ed25519 `signature2` 声明后才原子改名落盘并进入 `ready`（同时清理历史更新缓存）；预下载阶段不触碰安装目录。
- **原子替换、重启与首启回滚**：只有用户确认安装时才在 `Install()` 中复核本地缓存完整性，并通过 `SetSource.Open` 把本地缓存交给 `(*mygo.Update).Install(ctx, nil)` 完成原子替换（保留 `.mygo-previous` 回滚数据），成功后清理缓存并调用 `mygo.App.Relaunch()`。替换失败时原地回退不重启，缓存完好则保持可重试并给出错误原因与手动下载页。启动时读取 `mygo.Updater.RolledBack()`，若发生首启崩溃自动回滚则写脱敏诊断日志、明确提示已恢复到上一版本并跳过坏版本。
- **数据根迁移协同**：通过 `dataroot.Roots` 原子租约（`TryUse` / `BeginMoveOrBusy`）让数据根迁移与更新下载、缓存清理及替换全程双向互斥；`ready` 静止态允许迁移，迁移后 `Install()` 自动从新数据根读取并复核已验签缓存。
- **检查时机与安装前保护**：启动后约 3 秒检查一次，每次检查结束后约 6 小时再检查，设置里随时可手动检查。有未结束的生成任务时拒绝安装并提示「任务结束后可更新」；否则拒绝新提交、等在途操作结束、严格保存全部打开的画板与界面状态；任一保存失败就解除保护、恢复正常创作。

## 发布环境边界

自动更新是否放开取决于构建时内置的发布者公钥；当前仓库已有公钥，私钥仍在发布环境，不写入仓库、构建产物或发行资产。旧 Tauri 的 rsign 密钥不能用于 MyGo Ed25519 签名。

发布链除私钥与令牌外，真机安装、非管理员安装、开始菜单入口、升级保留画板和凭据、SmartScreen 提示仍必须在已解锁 Windows x64 会话中留证；自动化验签与构建通过不能代替这些人工证据。

## 发布步骤（发布环境）

```powershell
# 发布身份已确定：先核对本次私钥与客户端内置公钥配对；非 0 就停止发布。
go run ./desktop/cmd/verifyrelease -check-private-key
$env:MYGO_UPDATER_PRIVATE_KEY = Get-Content mygo-update.key -Raw
# 发布 PR 已完成人工更新说明复核，并在开发机通过 python packaging\verify.py 后，构建安装器。
python packaging\build_desktop.py
# 签名并写更新描述（说明取 changelog.md 的当前版本一节）
go run ./tools/signrelease -installer build/windows-amd64/kacha-setup-<版本>-amd64.exe -version <版本> -notes docs/release/changelog.md -out build/windows-amd64
# 写 SHA256SUMS（只用来发现损坏，不能代替签名），再按客户端同一路径验签
go run ./desktop/cmd/verifyrelease -installer build/windows-amd64/kacha-setup-<版本>-amd64.exe -descriptor build/windows-amd64/update-windows-amd64.json
# 上传（需要 GITEA_TOKEN；默认读 build/windows-amd64，脚本会再验一遍签名与包地址）
$env:GITEA_TOKEN = "<token>"
python packaging\publish_release.py
```

发布顺序只有四个门槛：更新说明审查、完整验证、私钥配对、资产验签。任何一步失败都停止，不直接上传，也不另写一份发布说明。

发布说明只有一个来源：`docs/release/changelog.md` 的当前版本一节（ADR 0024）。
签名工具与发布脚本都从那里取说明，不另写 `release-notes-<版本>.md`：
两份说明迟早对不上，而用户只该看到一份。

`mygo.config.ts` 已配置 `updates` 段（#316）：`publicKey` 与 `desktop/internal/updateservice/publisher_key.txt` 逐字一致，`url` 为 HTTPS 目录占位地址、`deltas: 0`、`changelog` 指向 `build/derived/updater-changelog.md`（由 `build_desktop.py` 从唯一事实源 `docs/release/changelog.md` 派生，无 `MYGO_UPDATER_PRIVATE_KEY` 时 MyGo 构建仅告警并继续产出普通安装器）。发行侧五件套切换、发布工具改写与 ADR 0032 归属后续工单 #317；当前仓库中的 `tools/signrelease` 与 `publish_release.py` 仍保持现有接口直至 #317 落地。

`desktop/internal/updateservice/release_tool_test.go` 仍保留对现有 `tools/signrelease` 签名校验的回归覆盖，直到 #317 切换发行工具链。
