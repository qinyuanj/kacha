---
status: accepted
---

# 原生 MyGo 更新器、内网静态源映射与五件套双验签发布链

Kacha 桌面端自动更新采用 MyGo 原生 `mygo.Updater`，并配合「自动更新归档 + 签名 NSIS 安装器」五件套并存发布与 Gitea `draft` 原子翻正流程；不启用 MyGo 原生更新弹窗插件，不改变单一产品版本与单一更新说明约束（[ADR 0024](0024-one-version-line-for-the-product.md)）。

## 客户端更新链路

- **保留域名占位与 `SetSource` 内网版本化映射**：`mygo.config.ts` 的 `updates` 段配置 `publicKey`（与 `desktop/internal/updateservice/publisher_key.txt` 逐字一致）、RFC 2606 保留域名占位目录 `url: "https://updates.kacha.invalid/updates"`、`deltas: 0`（不做增量包）以及 `changelog: "build/derived/updater-changelog.md"`（构建前从唯一源 `docs/release/changelog.md` 派生）。该占位地址只满足框架构建期 HTTPS 校验，绝不向外网发起请求；运行时由 `desktop/internal/updateservice` 调用 `mygo.Updater.SetSource` 接管为内网 Gitea 静态源（默认 `http://lzxsvn:3000/qinyuanj/kacha-cd`，局域网直连绕过系统代理）。选版固定从 `latest/update-windows-amd64.json` 读取清单并按 `mygo.CompareUpdateVersions` 比较；归档下载强制锁定清单版本的不可变标签路径 `v<版本>/kacha-<版本>-windows-amd64.tar.gz`，绝不走可变 `latest` 路径。
- **两阶段本地缓存与保存保护**：后台预下载先流式写入 `<数据根>/更新/kacha-<版本>-windows-amd64.tar.gz.part` 并持续上报进度；落盘前核对字节数并用内置发布者公钥验证 `signature2`（固定 `mygo-update-file-2` 声明：`app=app.kacha.desktop`、`kind=archive`、`target=windows-amd64`、`version`、`from=""`、`sha256`），通过后才原子改名落盘并进入 `ready`（清理历史更新产物时仅移除已知更新文件名）。预下载阶段不触碰安装目录。用户点击安装时，先检查是否存在在途生成任务（有则拒绝安装），再锁定新提交并严格保存全部打开画板与界面状态，任一保存失败即解除保护恢复正常创作；随后复核本地已验签缓存并通过 `SetSource.Open` 交由 `(*mygo.Update).Install(ctx, nil)` 完成原子替换与 `.mygo-previous` 回滚保护，成功后清理缓存并 `mygo.App.Relaunch()`。更新下载与替换通过 `dataroot.Roots` 租约与数据根迁移双向互斥，`ready` 静止态允许迁移。启动时读取 `mygo.Updater.RolledBack()` 感知首启回滚并跳过坏版本。
- **禁用原生更新弹窗插件**：本仓库不引入也不挂载 MyGo 原生更新弹窗插件（`plugins/updater`）。更新提示、进度展示与安装确认全部留在 React 设置页与壳端口（`BindAs "Update"`），信任判定与安装保护收口在 `desktop/internal/updateservice`，避免原生弹窗绕过生成任务阻塞、画板保存保护与数据根迁移租约。

## 发行五件套与双验签发布门禁

每次正式签名发行同时产出并发布五件套资产，兼顾应用内自动更新与手动覆盖安装：

1. `kacha-<版本>-windows-amd64.tar.gz` — MyGo 框架构建并签名的自动更新归档；
2. `update-windows-amd64.json` — MyGo 框架写出的更新描述（含归档 `signature2` 与派生自 `## <版本>` 节的 `notes`）；
3. `kacha-setup-<版本>-amd64.exe` — MyGo 生成的当前用户 NSIS 手动安装器；
4. `kacha-setup-<版本>-amd64.exe.sig` — `tools/signrelease` 用同一 Ed25519 发布私钥对安装器 SHA-256 摘要签发的独立签名；
5. `SHA256SUMS` — `tools/signrelease` 写出的前四项资产 SHA-256 校验清单（仅用于发现传输损坏，不能替代 Ed25519 签名）。

发布链按以下硬约束协作，消除旧四件套工具覆盖框架描述与无私钥静默残次发行的风险：

- **强制签名构建开关**：`packaging/build_desktop.py --require-signing` 在执行任何构建步骤前先调用 `desktop/cmd/verifyrelease -check-private-key` 核对 `MYGO_UPDATER_PRIVATE_KEY` 与内置公钥配对，构建后强制断言框架 `.tar.gz` 归档与 MyGo 格式 `update-windows-amd64.json`（含 `signature2`）均存在且非空；未传该开关时开发机无私钥构建照常成功。旧 Tauri `rsign` 密钥不能用于 MyGo Ed25519 签名。
- **工具职责不重叠**：`tools/signrelease` 不再生成或修改 `update-windows-amd64.json`；执行前确认同目录已存在非空的框架归档与框架描述，然后仅签发 `.exe.sig` 并写出覆盖四项资产的 `SHA256SUMS`，保持框架描述逐字节不变。
- **统一由 Go 侧做事实校验、Python 冻结快照上传**：`desktop/cmd/verifyrelease`（发布模式强制 `-changelog`）使用与客户端 `mygo.Updater` 相同的 `encoding/json/v2`（区分大小写、拒重复键、`RejectUnknownMembers` 拒未知/大小写与 Unicode 折叠键）与 1 MiB 清单体积上限（有界读取），严格限制 `deltas` 与 `changelog` 历史为空或缺省（派生说明只含当前版本一节）、不消费 `appImage`、`date` 若为值须与 MyGo `time.Now().UTC().Format(time.RFC3339)` 规范输出一致，并使用 canonical base64 与 `updateservice.VerifySignature2`（客户端与门禁同一实现）核对 `.exe.sig`（严格单一 LF 行尾）和 `signature2`，以及按 MyGo `ReleaseNotes` 标题/代码围栏规则解析的 `## <版本>` LF 正文与 `notes` 完全一致。`packaging/release_gate.py` 与 `packaging/publish_release.py` 不在 Python 侧复写半套规则，只负责限长读取并冻结五件套字节快照、在隔离暂存目录调用 `verifyrelease`，后续所有上传与远端读回核对只用这份内存快照，不重读磁盘文件（防预检后替换文件的 TOCTOU）。
- **Gitea `draft` 原子翻正与安全撤回**：`packaging/publish_release.py` 在任何远端写操作前先通过本地五件套双验签门禁。内网发布 HTTP 客户端明确直连（不走机器代理），API 请求禁止跟随任何重定向，资产读回仅在首跳同源请求携带 `GITEA_TOKEN`，跨源或同源跳转后一律以无凭据 http/https 请求跟随。Gitea 28.4.0 中持有 release 写权限 token 的凭据可通过 `/releases/tags/{tag}` 直接查询草稿（明确 404 才视为不存在，不猜测草稿列表）；新建发行前先查 `/tags/{tag}`：tag 已存在或查询状态异常（非明确 404）一律零远端写拒绝，也不对无 release 的既有 tag 静默建发布。新建发行以 `draft: true` 创建，先上传归档、安装器、`.exe.sig` 与 `SHA256SUMS`，最后上传 `update-windows-amd64.json`，读回全部五件套核对哈希一致后，再单次 `PATCH` 为 `draft: false, prerelease: false` 原子公开。仅当原草稿对应的 `v<版本>` tag 明确不存在（从未公开）时才允许重试：先撤下草稿上的旧 `update-windows-amd64.json` 再替换其余资产，最后重传描述并核对翻正。脚本拒绝静默换包已转正或已存在 tag 的发行；需要撤包时统一将发行设为 `prerelease: true` 或 `draft: true`（撤回后的版本号不可再发），**严禁单独删除 `update-windows-amd64.json` 附件**（否则 `latest` 仍指向残缺正式版，导致客户端检查持续失败）。
- **本机同标签跨进程发布排他锁与单写入者边界**：`publish_release.py` 在发起任何远端 API 调用之前，从实际 API 客户端的 `lock_scope` 读取目标并复用 `_origin_of` 归一 `(scheme, host, numeric port)`（统一大小写、默认端口显式/隐式与前导零）连同规范化 `repo` 与 `tag` 生成锁键（不提供可与网络目标漂移的独立锁参数），持有不依赖进程临时目录（`TEMP`/`TMP`/`TMPDIR`）的本机跨进程非阻塞排他锁，并叠加进程内互斥与 active key 集合防重入，直至远端五件套读回核对（`verify_remote_assets`）与 `update_release(draft=False, prerelease=False)` 翻正完成或异常退出后才在 `finally` 释放。默认锁载体按平台选用操作系统原生共享机制、不写入仓库且无需额外配置：Windows 使用当前登录会话共享的 Win32 Named Mutex（`Local\kacha-publish-<hash>`，崩溃由内核自动清理，边界限定为同一主机同一 Windows 登录会话）；Linux 使用当前主机 network namespace 内的抽象 Unix Domain Socket（`@kacha-publish-<hash>`，不落盘、进程退出或强杀由内核自动回收，边界限定为同一主机同一 network namespace）；其他 POSIX 回退为经系统 `passwd` 数据库定位的当前账号固定主目录下 `.kacha-publish-locks/` 配合 `fcntl.flock` 非阻塞锁（忽略 `TEMP`/`TMP`/`TMPDIR`/`HOME`，边界限定为同一主机同一系统账号）。同一标签锁已被占用时立即抛错退出，绝不阻塞排队，且保证零远端请求；异标签互不阻塞；查询发行或 tag 的状态响应仅接受严格 JSON（顶层与嵌套对象均拒重复键、拒 `NaN`/`Infinity` 常量）与合法字段类型，否则视为状态不明并在写操作前拒绝。跨机器并发、跨 Windows 登录会话/不同容器网络命名空间或 Gitea Web 手工修改草稿/标签不受本机锁覆盖，必须遵循**单写入者**运维前提（同一时间只由一台发布机或一名操作者在远端操作同一发行目标）。

## Considered Options

- **仅发布 `.tar.gz` 自动更新归档、取消 NSIS 安装器**：新装机与手动修复仍依赖当前用户 NSIS 安装器，且需要独立的 `.exe.sig` 证明发布者身份，因此保留五件套并存。
- **继续由 `tools/signrelease` 生成 `update-windows-amd64.json`**：会覆盖 MyGo 构建出的 `signature2` 与归档元数据，使内置 `mygo.Updater` 验签失败，因此改为完全保留框架描述、`signrelease` 仅补签安装器与 `SHA256SUMS`。
- **在 `mygo.config.ts` 中直接填写内网 HTTP 地址**：MyGo 构建期要求更新源使用 HTTPS，且内网地址属于运行时环境映射；采用 `.invalid` 保留域名占位配 `SetSource` 映射既满足框架校验，又彻底杜绝误连公网。
- **启用 MyGo 原生更新弹窗插件**：会绕过生成任务阻塞、画板严格保存保护与数据根迁移互斥，故显式禁用。
- **通过删除 `update-windows-amd64.json` 撤回问题版本**：会导致 `latest` 指向缺少清单的正式版，破坏客户端检查与手动下载一致性，故明确禁止并统一采用 `prerelease: true` 或 `draft: true` 撤回。
