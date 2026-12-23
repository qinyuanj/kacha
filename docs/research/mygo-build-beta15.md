# MyGo v1.0.0-beta.15 构建、绑定、NSIS 与工厂环境研究

对应 [#303](https://github.com/qinyuanj/kacha/issues/303)。基线是 Kacha [`2c2e56c`](https://github.com/qinyuanj/kacha/tree/2c2e56cbddd98b882e77301c26e16c57a870f835)，MyGo 目标是 [`v1.0.0-beta.15`](https://github.com/egoist/mygo/releases/tag/v1.0.0-beta.15)，其 tag 指向 [`646d637b`](https://github.com/egoist/mygo/commit/646d637b824b4836faaec20f4203d08679d149e4)。

## 结论

**可以继续走纯 Go/MyGo，并生成 Windows x64 当前用户 NSIS 安装器；不需要引回 Rust。** 实测所需的 Kacha 适配只有四类：

1. 将 `go.mod` 的 `github.com/egoist/mygo` 升至 `v1.0.0-beta.15`，保留现有 `tool github.com/egoist/mygo/cmd/mygo`，刷新 `go.sum`。
2. 将 `client/package.json` 的 `mygo-runtime` 升至 `^1.0.0-beta.15`，刷新 lockfile；npm 实际解析到同号 `1.0.0-beta.15`。MyGo 自己的初始化模板也采用 `^` 加当前版本，见 [`cmd/mygo/init.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/init.go)。
3. 按 beta.15 的 breaking change，把 `mygo.FileServer` / `mygo.Protocol.Handle` 迁到 `github.com/egoist/mygo/protocol` 的 `FileServer` / `Handle`。这是发布说明明确列出的迁移，见 [beta.15 release](https://github.com/egoist/mygo/releases/tag/v1.0.0-beta.15) 与 [`protocol/protocol.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/protocol/protocol.go)。
4. 将 `packaging/build_desktop.py` 的 `MYGO_VERSION` 改为 `1.0.0-beta.15`，同时让版本正则保留预发布后缀，并补测试。旧正则对真实输出 `mygo 1.0.0-beta.15` 实测只返回 `1.0.0`，若不修会在构建后的版本核对处失败。

实验中的 `go mod tidy` 还将直接依赖 `golang.org/x/sys` 从 `v0.48.0` 升到 `v0.50.0`，并移除不再需要的间接 `golang.org/x/net`；其余产品源码未需要适配。

本报告不评估或启用 MyGo 内置 updater，更新器选型由其他研究票负责。

## 实验边界与环境

所有改动和产物都位于专用 worktree；产品试验改动在写报告前已全部还原。没有运行安装器、没有覆盖安装、没有发布、没有改工厂或系统配置、没有接触用户数据或真实私钥，也没有运行变异测试。Go 命令均限制 `GOMAXPROCS=3`。

实测开发机，不是软件工厂实测：

| 项目 | 实测值 |
| --- | --- |
| OS / 目标 | 原生 Windows / `windows/amd64` |
| Go | `go1.27.5`；仓库 `go.mod` 仍声明 `go 1.27.3` |
| Node / npm | `v26.15.1` / `12.2.3` |
| Python | `3.12.10` |
| MyGo CLI | `mygo 1.0.0-beta.15` |
| WebView2 Runtime | `160.0.4443.35` |
| NSIS | 空缓存自动下载 `v3.13` |
| gcc | 存在，但本次没有运行 `-race` |

项目构建约束以 [`packaging/README.md`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/packaging/README.md) 为准。Node 26 的结果不能代替项目约定的 Node 24 工厂复验。

## 模块、runtime、绑定与真实桥接

### 实测结果

| 验证 | 命令或方法 | 结果 |
| --- | --- | --- |
| CLI 版本 | `go tool mygo version` | 输出完整的 `mygo 1.0.0-beta.15` |
| runtime 对齐 | `npm ls mygo-runtime` | `mygo-runtime@1.0.0-beta.15` |
| 基线绑定 | 在基线归档副本运行 `go tool mygo generate` | 成功生成 `client/src/mygo.ts` |
| beta 绑定 | 升级后运行同一命令 | 成功；与基线逐字一致，无 diff |
| 绑定哈希 | 对两份生成文件算 SHA-256 | 同为 `ADB4AB4B1C6285AD0E20A83B63596FE8E73C5C31E2CB0FB82E1A64058964BB1B` |
| 类型检查 | `npm --prefix client run typecheck` | 通过 |
| Go 测试 | `go test ./...` | 全部包通过 |
| 打包定向测试 | 两个 `unittest discover` 分别跑 `test_build_desktop.py`、`test_installer_include.py` | 14 + 3 项通过 |

npm 官方 registry 的 [`mygo-runtime@1.0.0-beta.15` manifest](https://registry.npmjs.org/mygo-runtime/1.0.0-beta.15) 与下载 tarball 均存在；lockfile 实测记录的 integrity 是 `sha512-90xqNgAXPOBrGqrIlTHFKtizOZu8BpMfkQ/Ke/J33APsDYWih5zKgWQ4y4iCTz0HA36tiES4iK/o4N6gY3EP1g==`。

### 绑定不变不代表可以删掉桥接检查

生成文件虽然不变，Kacha 当前真实前端入口并未导入生成的 `client/src/mygo.ts`：

- [`desktopBoot.ts`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/client/src/shell/desktopBoot.ts) 用 `mygo-runtime` 的 `isMyGo()` 判定桌面环境。
- [`desktopBridge.ts`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/client/src/shell/desktopBridge.ts) 用 `call("Service.Method", ...)` 和 `Proxy` 实现实际桥接。
- [`mygo.config.ts`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/mygo.config.ts) 的 `bindings` 仍应保留，构建会生成并检查它；`client/tsconfig.json` 对该生成文件的排除也仍成立。

因此本次证据是：生成器输出稳定、真实入口所用 `call` / `isMyGo` 通过类型检查和前端生产构建。**尚未证明真实 WebView2 中每个 RPC 的运行时行为。**

## debug 与 release 构建

在应用上述最小适配后实跑：

```powershell
$env:GOMAXPROCS = "3"
python packaging/build_desktop.py --debug --skip-install
python packaging/build_desktop.py --skip-install
```

两者都成功，且 `build-info.json` 都完整记录 `mygo: "1.0.0-beta.15"`、`go: "go1.27.5"`、`webview2: "160.0.4443.35"` 和正确 profile / 产物路径。

| profile | 产物 | 实测大小 | 结果 |
| --- | --- | ---: | --- |
| debug | `build/debug/windows-amd64/Kacha.exe` | 15,586,304 bytes（日志显示 14.9 MB） | 构建成功，未生成安装器 |
| release | `build/windows-amd64/Kacha.exe` | 15,586,816 bytes | 构建成功 |
| release | `build/windows-amd64/kacha-setup-1.9.5-amd64.exe` | 5,015,961 bytes（日志显示 4.8 MB） | NSIS 试制成功，未执行 |

release `Kacha.exe` 的 Windows 版本资源实测为 `FileDescription=Kacha`、`ProductName=Kacha`、`FileVersion=1.9.5`、`ProductVersion=1.9.5`、`OriginalFilename=Kacha.exe`。产品版本仍只来自 [`mygo.config.ts`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/mygo.config.ts)，没有为框架 beta 修改产品版本。

## NSIS、应用身份与 `/S --relaunch`

### 生成证据

beta.15 的 [`cmd/mygo/nsis.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/nsis.go) 保留以下行为：

- 文件名是 `<slug>-setup-<version>-<arch>.exe`，所以 Kacha 的产物名不变。
- `InstallDir` 是 `$LOCALAPPDATA\Programs\Kacha`，`RequestExecutionLevel user`。
- 卸载注册键使用配置中的 `identifier`，Kacha 仍为 `app.kacha.desktop`；`InstallDirRegKey HKCU` 让后续版本找到既有安装目录。
- `windows.installerInclude` 仍被支持；`customInit` 在安装器初始化时执行，`customInstall` 在文件写入完成后执行，静默 `/S` 也会执行这些宏。

Kacha 的 [`installer/installer.nsh`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/installer/installer.nsh) 因而无需改写：`customInit` 读取 `--relaunch`，`customInstall` 只在同时满足该参数和 `/S` 时执行 `$INSTDIR\Kacha.exe`。现有 3 项安装器契约测试通过，release 试制也证明该 include 能被 NSIS 3.13 编译。

### 证据边界

- 已有证据：**安装器生成、文件名、exe 版本资源、配置与 NSIS 模板一致、hook 编译通过**。
- 没有证据：安装器实际执行、UAC 表现、开始菜单与卸载入口、覆盖安装、`/S --relaunch` 真机重启、数据保留。安装器本体的 Windows 版本资源为空不影响上述生成结论，但也不能据此推断安装后的身份展示。
- 本研究没有从压缩后的安装器中提取出可独立审计的 hook 文本；hook 的运行语义仍需隔离 Windows 交互验收，不能把编译成功写成执行成功。

## 临时密钥、签名与验签备选链

beta.15 的 [`runKeygen`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/updates.go) 默认仍生成 Ed25519 密钥。实测 `go tool mygo keygen -o <隔离目录>` 生成 64 字节私钥和 32 字节公钥，现行工具链无需修改：

1. 临时把 `desktop/internal/updateservice/publisher_key.txt` 换成临时公钥。
2. 从隔离的 `mygo-update.key` 设置进程级 `MYGO_UPDATER_PRIVATE_KEY`，不打印私钥。
3. `go run ./desktop/cmd/verifyrelease -check-private-key`：通过。
4. `go run ./tools/signrelease -installer build/windows-amd64/kacha-setup-1.9.5-amd64.exe -version 1.9.5 -notes docs/release/changelog.md -base-url https://gitea.example.invalid -out <隔离目录>`：成功。
5. `go run ./desktop/cmd/verifyrelease -installer <同一安装器> -descriptor <隔离目录>/update-windows-amd64.json`：验签通过，`.sig` 与描述内签名一致。
6. 立即恢复原有公钥；最终产品树无签名文件改动。

这证明当前 [`signrelease`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/tools/signrelease/main.go) / [`verifyrelease`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/cmd/verifyrelease/main.go) 的 Ed25519 基线可以继续作为手动安装过渡版的发布可信性备选。

**这不是 Windows Authenticode。** `Get-AuthenticodeSignature` 对本次 `Kacha.exe` 和安装器都返回 `NotSigned`。MyGo 的 Windows 代码签名配置仍是独立的 `windows.certificate` / `windows.signCommand` 链，见 [`cmd/mygo/winsign.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/winsign.go)；是否购买或配置证书不在本票范围。beta.15 新增的后量子 keygen 选项也不等于现行 Kacha 工具已支持，不能仅换 keygen 参数就启用。

## 软件工厂预检与必要环境

### 已实测的最小条件

在一个新的 `LOCALAPPDATA` 下运行以下命令，使 MyGo 看不到原有 NSIS 缓存：

```powershell
$env:GOMAXPROCS = "3"
$env:LOCALAPPDATA = "<worktree>/.scratch/fresh-local"
go tool mygo build -platform windows/amd64 -skip-build-command -o .scratch/fresh-build
```

实测依次输出 `Downloading NSIS 3.13`、`Downloaded NSIS 3.13`、`Created kacha-setup-1.9.5-amd64.exe`，随后 `makensis /VERSION` 返回 `v3.13`。因此 **Windows 工厂不必须全局安装 NSIS**。

MyGo 的 [`internal/nsis/nsis.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/nsis/nsis.go) 固定 NSIS 3.13、SHA-256 `ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8`，优先下载 MyGo GitHub release 资产，SourceForge 为后备，并写入当前用户缓存 `%LOCALAPPDATA%\mygo\nsis-3.13`。

### 工厂落地建议

- 预检 `go tool mygo version` 必须是完整 beta.15，`go version` 至少满足 `go.mod`，再核对 Node / npm / Python 和 `go tool mygo doctor`。
- 允许访问 Go module proxy、npm registry 和 MyGo 的 NSIS release 下载地址；离线工厂应预置同一 NSIS 3.13 缓存或提供 `makensis`，不要绕过其哈希校验。
- 保证当前用户对 worktree、Go 缓存和 `%LOCALAPPDATA%\mygo` 可写。无需改系统级 NSIS、Rust 或 cgo 配置。
- `signtool` 只在另行配置 Authenticode 时需要；现行 Ed25519 `signrelease` / `verifyrelease` 不依赖它。
- 本机已有缓存和 fresh-cache 两条路径都成功，但工厂镜像、代理、离线缓存及 Node 24 尚未实测。应先做上述只读预检，再决定是否调整镜像；若只是新增缓存，回滚就是撤掉这次新增的专用缓存与临时环境变量，不需要卸载系统软件。

## 实施顺序与交付前缺口

建议实现时按一个独立升级变更完成：模块与 tool 版本 → runtime 与 lockfile → 协议包迁移 → prerelease 版本解析及测试 → `go mod tidy` / `npm ci` → 类型检查、`go test ./...`、打包脚本测试 → debug → NSIS release 试制。

合入前仍需按项目规范运行 `python packaging/verify.py`；本研究没有运行完整 `verify.py`、质量门禁或变异测试。交付前另需：

- 在项目约定的 Node 24 与真实软件工厂镜像重跑同一构建矩阵。
- 用隔离测试发行做 Windows 当前用户安装、覆盖安装、卸载和 `/S --relaunch` 验收，明确数据保留与失败恢复。
- 验证真实 WebView2 前端桥接、媒体协议和窗口行为；本报告的 Go 单测与生产构建不替代这些真机证据。
- 若发布，继续分开核对 Authenticode 与应用更新验签，不把本次临时密钥或测试描述用于正式资产。
