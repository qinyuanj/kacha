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
- **三处统一双验签**：`desktop/cmd/verifyrelease`、`packaging/release_gate.py` 与 `packaging/publish_release.py` 共享同一套五件套门禁与 Go 侧内置公钥验签实现（`updateservice.Verify` 验 `.exe.sig`，`updateservice.VerifySignature2` 验 `signature2` 声明与 `## <版本>` 派生说明），不在 Python 侧另写第二套密码学验签。
- **Gitea `draft` 原子翻正与安全撤回**：`packaging/publish_release.py` 在任何远端写操作前先通过本地五件套双验签门禁。新建发行以 `draft: true` 创建，先上传归档、安装器、`.exe.sig` 与 `SHA256SUMS`，最后上传 `update-windows-amd64.json`，读回远端五件套核对全部字节哈希一致后，再单次 `PATCH` 为 `draft: false, prerelease: false` 原子公开。若中途上传失败，同一命令重跑会查找原草稿（`/releases/tags/{tag}` 404 时回落分页查 `draft=true`），先撤下草稿上的旧 `update-windows-amd64.json` 再替换其余资产，最后重传描述并核对翻正。脚本拒绝静默换包已转正的正式发行；需要撤包时统一将发行设为 `prerelease: true` 或 `draft: true`，**严禁单独删除 `update-windows-amd64.json` 附件**（否则 `latest` 仍指向残缺正式版，导致客户端检查持续失败）。

## Considered Options

- **仅发布 `.tar.gz` 自动更新归档、取消 NSIS 安装器**：新装机与手动修复仍依赖当前用户 NSIS 安装器，且需要独立的 `.exe.sig` 证明发布者身份，因此保留五件套并存。
- **继续由 `tools/signrelease` 生成 `update-windows-amd64.json`**：会覆盖 MyGo 构建出的 `signature2` 与归档元数据，使内置 `mygo.Updater` 验签失败，因此改为完全保留框架描述、`signrelease` 仅补签安装器与 `SHA256SUMS`。
- **在 `mygo.config.ts` 中直接填写内网 HTTP 地址**：MyGo 构建期要求更新源使用 HTTPS，且内网地址属于运行时环境映射；采用 `.invalid` 保留域名占位配 `SetSource` 映射既满足框架校验，又彻底杜绝误连公网。
- **启用 MyGo 原生更新弹窗插件**：会绕过生成任务阻塞、画板严格保存保护与数据根迁移互斥，故显式禁用。
- **通过删除 `update-windows-amd64.json` 撤回问题版本**：会导致 `latest` 指向缺少清单的正式版，破坏客户端检查与手动下载一致性，故明确禁止并统一采用 `prerelease: true` 或 `draft: true` 撤回。
