# Windows 安装器、签名与 Gitea 发布链（#163 / #317）

本票交付的是**可重复生成、双验签、可安全重试**的 Windows x64 五件套发布链（架构决策见 [ADR 0032](../docs/adr/0032-native-mygo-updater-and-five-asset-release.md)）；是否已在 Gitea 正式发布、是否完成双版本真机升级，须另有凭据和交互证据，不能由本地构建或脚本测试推定。

首日整体验收（#165）记录见 [ACCEPTANCE-165.md](../docs/release/ACCEPTANCE-165.md)。

## 五件套资产职责

每次正式签名发行在 `build/windows-amd64/` 产出并发布五件套，同时支持应用内自动更新与手动安装器覆盖安装：

1. `kacha-<版本>-windows-amd64.tar.gz`：MyGo 框架构建并签名的自动更新归档（供 `mygo.Updater` 下载与原子替换）；
2. `update-windows-amd64.json`：MyGo 框架写出的更新描述（含归档 `signature2` 与派生自 `## <版本>` 节的更新说明，**`tools/signrelease` 绝不改写**）；
3. `kacha-setup-<版本>-amd64.exe`：MyGo 生成的当前用户 NSIS 手动安装器（无需管理员权限，提供开始菜单与可选桌面快捷方式）；
4. `kacha-setup-<版本>-amd64.exe.sig`：`tools/signrelease` 用同一 Ed25519 发布私钥对安装器 SHA-256 摘要签发的独立签名；
5. `SHA256SUMS`：`tools/signrelease` 写出的前四项资产 SHA-256 校验清单（仅用于发现损坏，不能替代签名）。

`packaging/build_desktop.py`：

- debug 构建使用 `--debug`（内部传 `-debug -skip-installer`），产物在 `build/debug/windows-amd64`，不能与 `--require-signing` 同用；
- 默认 release 构建不传 `--require-signing` 时，开发机无私钥仍可正常产出 `Kacha.exe` 与当前用户 NSIS 安装器；
- 正式签名发布必须传 `--require-signing`：构建前先调用 `go run ./desktop/cmd/verifyrelease -check-private-key` 核对 `MYGO_UPDATER_PRIVATE_KEY` 与内置公钥配对（失败即停、不跑构建），构建后强制断言框架 `.tar.gz` 归档与 MyGo 格式 `update-windows-amd64.json`（含 `signature2`）均存在且非空；
- `build-info.json` 记录安装器路径、唯一版本、平台、MyGo / Go / WebView2 版本；私钥只存在受限发布环境，不写入仓库、`build-info.json`、日志、测试夹具或发行资产。

## 两类签名必须分开

- **Windows Authenticode / SmartScreen**：操作系统代码签名，需要购买 / 使用代码签名证书。本次未购买证书，安装器未做 Authenticode 签名，Windows 可能提示 SmartScreen；按用户明确确认放行。这不是更新包发布者签名。
- **更新包发布者签名（MyGo Ed25519）**：MyGo 用 Ed25519 私钥为归档签发 `signature2`，`tools/signrelease` 用同一私钥为安装器签发 `.exe.sig`，客户端与发布门禁均用仓库内置公钥（`desktop/internal/updateservice/publisher_key.txt`）独立验签。**旧 Tauri 的 `rsign` 密钥不能用于 MyGo Ed25519 签名。** 哈希与 `SHA256SUMS` 只能发现损坏或截断，不能替代签名。

## 构建前先核对私钥（发布第一步）

发布链的**第一步不是构建**，而是核对本次私钥与客户端内置发布者公钥配对（`build_desktop.py --require-signing` 也会自动执行这一步）：

~~~powershell
$env:MYGO_UPDATER_PRIVATE_KEY = (Get-Content "$HOME\.kacha\updater\mygo-update.key" -Raw).Trim()
go run ./desktop/cmd/verifyrelease -check-private-key
~~~

- 配对：退出码 0，打印配对公钥（绝不回显私钥），可以开始构建；
- 未设置私钥、格式不对、内置公钥为空或两者不配对：退出码非 0，stderr 写明下一步操作，不改写 `publisher_key.txt`。

## 五件套双验签门禁与 Gitea `draft` 原子翻正

`desktop/cmd/verifyrelease`、`packaging/release_gate.py` 与 `packaging/publish_release.py` 共享同一套五件套校验与 Go 内置公钥验签逻辑：

- 五件套必须齐全且全部非空，`SHA256SUMS` 严格包含 4 项（归档、更新描述、安装器、`.exe.sig`）且与磁盘字节逐一匹配；
- 用内置发布者公钥独立验证：① NSIS 安装器 `.exe.sig`；② `update-windows-amd64.json` 中的 `signature2`（固定 `mygo-update-file-2` 声明：`app=app.kacha.desktop`、`kind=archive`、`target=windows-amd64`、`version`、`from=""`、归档 `sha256`）及源自 `## <版本>` 的更新说明；
- 任一校验失败即在**零远端写操作前**失败退出；
- `publish_release.py` 从 `GITEA_TOKEN` 读取令牌，新建发行时先以 `draft: true` 创建，依次上传归档、安装器、`.exe.sig`、`SHA256SUMS`，**最后上传 `update-windows-amd64.json`**，读回全部五件套核对哈希与本地一致后，再单次 `PATCH` 为 `draft: false, prerelease: false` 原子公开；
- **同标签本机跨进程排他锁**：进入远端流程前，`publish_release.py` 直接从 API 客户端的 `lock_scope` 取目标，复用 `_origin_of` 归一 `(scheme, host, numeric port)`（含默认端口显式/隐式与前导零）、`repo` 与 `tag`，持有不依赖进程 `TEMP`/`TMP`/`TMPDIR` 的非阻塞跨进程排他锁与进程内重入互斥——Windows 为当前登录会话的 Win32 Named Mutex（`Local\kacha-publish-<hash>`），Linux 为当前主机 network namespace 的抽象 Unix Domain Socket（`@kacha-publish-<hash>`），其他 POSIX 为系统 `passwd` 主目录下的 `fcntl.flock` 锁文件；锁一直持有到 `verify_remote_assets` 读回核对与 `update_release(draft=False, prerelease=False)` 翻正全部完成（或异常/崩溃退出）才释放。同标签锁冲突立即报错退出且零远端请求，异标签互不阻塞。跨机器、跨 Windows 登录会话/容器网络命名空间或 Gitea Web 手工操作不受本机锁约束，须遵循单写入者运维前提；
- 若中途上传失败，同一命令重跑会按 Gitea 28.4.0 带写权限 token 直查 `/releases/tags/{tag}` 找到未公开草稿（只有明确 404 视为不存在，不额外分页猜草稿列表）；在确认远端 `v<版本>` tag 不存在（从未公开）后，先撤下草稿上的旧 `update-windows-amd64.json` 再替换其余资产，最后重传描述并核对翻正。若 tag 已存在（含曾公开后撤回转回 draft、或既有 tag 无 release）或查询异常状态不明，一律在任何远端写操作前拒绝；
- Python 门禁不在本地复写验签/哈希规则，而是在预检时冻结五件套字节快照、调用 Go `verifyrelease`（强制 `-changelog` 核对派生正文，canonical base64 严格匹配，1 MiB 清单上限，与客户端一致的 `encoding/json/v2` 严格 JSON 形态）统一核验，随后上传与读回核对全部使用内存快照；
- 发布 HTTP 客户端直连内网 Gitea（不走系统或环境变量代理）；API 请求禁止跟随任何重定向；附件读回仅首跳同源请求携带 `GITEA_TOKEN`，发生跳转后一律以无凭据请求跟随；
- 脚本**拒绝静默换包已转正的正式发行**（`draft: false`）。需要撤回问题版本时，统一将发行设为 `prerelease: true` 或 `draft: true`，**严禁单独删除 `update-windows-amd64.json` 附件**（否则 `latest` 仍指向残缺正式版，导致客户端检查报错且手动下载资产与清单不一致），随后以新版本号重新发版。

## 发布步骤（受限发布环境）

~~~powershell
# 1. 注入发布私钥（不回显）并预检配对
$env:MYGO_UPDATER_PRIVATE_KEY = (Get-Content "$HOME\.kacha\updater\mygo-update.key" -Raw).Trim()
go run ./desktop/cmd/verifyrelease -check-private-key

# 2. 强制签名正式构建（产出 Kacha.exe、NSIS 安装器、.tar.gz 归档与框架 update-windows-amd64.json）
python packaging\build_desktop.py --require-signing

# 3. 补签 NSIS 安装器并写出覆盖四项资产的 SHA256SUMS（绝不改写框架 update-windows-amd64.json）
go run ./tools/signrelease -installer build/windows-amd64/kacha-setup-<版本>-amd64.exe -version <版本> -out build/windows-amd64

# 4. 五件套双验签（内置公钥核验 .exe.sig + signature2 + SHA256SUMS + ## <版本> 派生说明）
go run ./desktop/cmd/verifyrelease -dir build/windows-amd64 -version <版本> -changelog build/derived/updater-changelog.md

# 5. Gitea draft 原子翻正上传（内部再次执行五件套双验签与读回核对）
$env:GITEA_TOKEN = "<token>"
python packaging\publish_release.py --base-url http://lzxsvn:3000
~~~

## 验收边界

- 本地脚本与内存替身测试通过**不代表已在真实 Gitea 发布或完成双版本真机升级验收**；
- 首次安装、非管理员安装、开始菜单/桌面快捷方式、卸载默认保留画板与凭据、自定义数据位置、升级保留数据、SmartScreen 放行，以及下载 → 验签 → 用户点击 → 重启的真实链路，必须在已解锁 Windows x64 交互会话中留证。
- 旧 0.3.x 不在原地自动升级范围内；旧用户首次手动安装后通过画板包迁入。历史正式发行不得静默覆盖。
