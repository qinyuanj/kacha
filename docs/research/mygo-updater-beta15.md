# MyGo v1.0.0-beta.15 内置更新器接管可行性（#304）

- 调查对象：[issue #304](https://github.com/qinyuanj/kacha/issues/304)：用户从 Gitea `qinyuanj/kacha-cd` 手动下载安装一次过渡版 A 后，MyGo `v1.0.0-beta.15` 内置更新器能否接管后继 Windows 版 B。
- Kacha 基线：`2c2e56cbddd98b882e77301c26e16c57a870f835`（[固定源码](https://github.com/qinyuanj/kacha/tree/2c2e56cbddd98b882e77301c26e16c57a870f835)），专用工作树 `.worktrees/wf-updater`。
- MyGo 基线：`v1.0.0-beta.15`（[官方 Release](https://github.com/egoist/mygo/releases/tag/v1.0.0-beta.15)，源码提交 [`646d637b824b4836faaec20f4203d08679d149e4`](https://github.com/egoist/mygo/tree/646d637b824b4836faaec20f4203d08679d149e4)）。本机模块缓存中的源码逐行核对，并用该固定版本 CLI 实际构建。
- 隔离边界：全程只读访问线上 Gitea（GET）；所有构建、解压、安装、回滚与重启实验都在 `.scratch/updater-lab` 的临时目录和临时密钥下完成，`GOMAXPROCS=2`。未使用生产私钥、未发布 Release、未安装真实 Kacha、未改动生产数据或机器环境（自签 CA 只注入实验进程的内存根池，未导入系统根证书）。实验结束后已删除临时实验目录。下文 `192.0.2.1` 是 RFC 5737 文档保留地址，不是内网主机。

## 1. 结论与决策建议

**结论：附条件可行。**

1. **接管机制本身可用，已跑通真实 A→B。** 用 beta.15 CLI 构建临时签名的 A（2.0.0）和 B（2.1.0），把 A 按归档布局安装到隔离目录后，由 beta.15 内置 `mygo.Updater` 从模拟 Gitea 路径结构的服务发现并下载 B 的 `.tar.gz`、验证 `signature2`、替换文件、清理旧文件、更新卸载版本号，随后通过真实 `App.Relaunch()` 与单实例锁重启到 B；首启崩溃恢复 A 也实测通过。
2. **默认配置不能直接消费当前的 Gitea HTTP 地址。** 存在三个彼此独立、任一都足以阻断默认链路的条件：
   - `mygo build` 拒绝 `http://lzxsvn:3000/...` 的 `updates.url`（报 `is not an https URL`）；绕过 CLI 用 `-ldflags` 注入非 loopback HTTP 后，运行时仍拒绝（`updates need HTTPS`）。`lzxsvn:3000` 的 HTTPS 探测也未成功（schannel `SEC_E_INVALID_TOKEN`）。
   - Gitea 当前的 `/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json` 返回 200，但内容仍是旧自研描述：指向 NSIS `.exe`、带旧 `signature`、没有 `signature2`、说明用 `# <版本>`。beta.15 对 1.9.4 这份描述报 `the manifest of 1.9.4 has no signature2`。
   - 默认 `mygo.Updater` 只消费静态 manifest（`<updates.url>/update-windows-amd64.json`），不消费 `/releases/latest` HTML 页面，也不调用 `/api/v1/.../releases/latest`。人下载入口与机器 feed 必须分开看。
3. **“无需改 Gitea 配置”的选项是存在的**，因为约束来自 MyGo 客户端协议和签名语义，而不是 Gitea 服务本身：

| 选项 | 做法 | 是否改 Gitea | 代价与建议 |
| --- | --- | --- | --- |
| 方案 1（首选）：外部 HTTPS feed | Gitea 只继续提供过渡版 A 的手动 NSIS 下载；A 的 MyGo 更新器指向另一个有受信证书的 HTTPS 静态 feed（例如 GitHub Releases，或独立 HTTPS 静态对象存储），B 发布 MyGo `.tar.gz` 与带 `signature2` 的 `update-windows-amd64.json` | 不改 | 最贴合 beta.15 官方默认链路。需要用户可达该 HTTPS 地址；可用自建 HTTPS 反向代理指向 Gitea 归档，但 feed 的 manifest 必须换成 MyGo 格式。 |
| 方案 2：HTTPS 反向代理/静态镜像 | 在 `lzxsvn` 之外或前端加一层带有效证书的 HTTPS 端点，静态托管/覆盖 MyGo manifest，并把归档请求代理或重定向到 Gitea 归档 | 不改 Gitea 软件配置，只加基础设施入口 | 单纯透明反代当前 Gitea 不够：`updates.url` 请求到的 manifest 仍是旧格式。必须由镜像层提供 MyGo manifest，且 HTTPS→HTTP 的回源跳转不能让客户端跳到非 loopback HTTP。 |
| 方案 3（附条件补救）：自定义 `SetSource` 走 HTTP | A 编译时仍配一个合法的 HTTPS 占位 `updates.url` 以满足 CLI，运行时调用 `mygo.Updater.SetSource` 自定义 `Manifest/Open`：从 Gitea `releases/download/latest/update-windows-amd64.json` 读 MyGo manifest，并把归档 URL 映射到 Gitea HTTP 下载地址 | 不改 | 实验已跑通本地映射 A→B（含只改 URL、走 `mygo.Updater` 的正向用例），但仍要求线上 manifest 改成 MyGo 格式，且绕过官方 HTTPS 传输保证。仅建议作为过渡预案，不作为首选。 |

若不接受以上任一外部 HTTPS/自定义源条件，则 **默认内置更新器对当前 Gitea 不可行**，应暂缓替换并保留现有自研更新链。

## 2. Gitea 只读实测：人下载入口与 updater feed 必须区分

以下命令均在 PowerShell 中执行，只发 GET，未带 token：

```powershell
$urls = @(
  'http://lzxsvn:3000/qinyuanj/kacha-cd/releases/latest',
  'http://lzxsvn:3000/qinyuanj/kacha-cd/releases/latest/download/update-windows-amd64.json',
  'http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json',
  'http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/v1.9.4/update-windows-amd64.json',
  'http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/latest/kacha-setup-1.9.4-amd64.exe',
  'http://lzxsvn:3000/api/v1/repos/qinyuanj/kacha-cd/releases?limit=2',
  'http://lzxsvn:3000/api/v1/repos/qinyuanj/kacha-cd/releases/latest'
)
foreach ($u in $urls) {
  curl.exe --noproxy lzxsvn -sS -o NUL -w '%{http_code} %{size_download} %{redirect_url} %{url_effective}\n' $u
}
curl.exe --noproxy lzxsvn -sS 'http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json' |
  ConvertFrom-Json | Select-Object version, platform, url, size, @{n='fields';e={($_.PSObject.Properties.Name -join ',')}} | Format-List
```

实测结果：

| URL（均省略公共前缀 `http://lzxsvn:3000`） | HTTP 状态 / 字节 | 结果与语义 |
| --- | --- | --- |
| `/qinyuanj/kacha-cd/releases/latest` | `303` → `.../releases/tag/v1.9.4` | 面向人的网页跳转；不是 JSON feed。 |
| `/qinyuanj/kacha-cd/releases/latest/download/update-windows-amd64.json` | `404` | GitHub 风格的 `latest/download` 在此 Gitea 不可用，不能照抄 GitHub URL。 |
| `/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json` | `200`，698 B，无跳转 | **可作 Gitea 静态“最新 manifest”路径。** 当前内容：`version=1.9.4`、`platform=windows-amd64`、`url=.../download/v1.9.4/kacha-setup-1.9.4-amd64.exe`、`size=4916956`，字段含 `signature`、`notes` 等，**无 `signature2`**，`notes` 为 `# 1.9.4...`。 |
| `/qinyuanj/kacha-cd/releases/download/v1.9.4/update-windows-amd64.json` | `200`，698 B | 与上一项字节一致的版本化描述。 |
| `/qinyuanj/kacha-cd/releases/download/latest/kacha-setup-1.9.4-amd64.exe` | `200`，4,916,956 B | `download/latest/<已存在于最新版的资产名>` 可直接 200 下载二进制；归档路径同样不需要 `latest/download`。 |
| `/api/v1/repos/qinyuanj/kacha-cd/releases?limit=2` | `200`，5,240 B | 官方 API 可用，是旧 `updateservice` 发现候选发行的方式；MyGo 默认 feed 不调用它。 |
| `/api/v1/repos/qinyuanj/kacha-cd/releases/latest` | `200`，2,692 B | 官方 API 返回最新发行 JSON；同样不是 MyGo 默认 feed 的读取方式。 |

边界说明：本轮只验证了当前最新正式版 `v1.9.4` 下 `download/latest` 的行为；未在真实 Gitea 上创建 prerelease/draft 测试解析规则。若未来用 prerelease 发布过渡版或后继版，不能假设 `latest` 会指向它，应在工厂灰度验证中确认，正式接管版建议以非 prerelease 正式发布。

beta.15 内置 feed 源按目录基址拼接 manifest 文件名（见 [`cmd/mygo/updates.go` `updateFile`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/updates.go#L155) 与 [`updater.go` `feedSource`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/updater.go#L214)）。因此若用 Gitea 静态路径，`updates.url` 应写成目录基址：

`https://<可达的HTTPS源>/qinyuanj/kacha-cd/releases/download/latest`

而不是把 `.json` 文件名或 HTML 页面地址直接当成目录基址。

## 3. MyGo beta.15 一手资料核实

以下来自固定提交 `646d637b` 的官方文档与源码，并与本地实测逐项对照：

### 3.1 构建启用条件与 `updates` 配置

- 配置与文档入口：[updates 指南](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/docs/updates.md)、[分发文档](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/docs/distribution.md)、[updater 窗口插件文档](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/docs/plugins/updater.md)。
- 构建插件通过 `mygo_updates` build tag 与链接参数写入 `packageUpdateFeed`、`packageUpdateKey`、`packageUpdateTarget`（[`cmd/mygo/updates.go` `updateFlags`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/updates.go#L171)）。`mygo build` 自动完成这些注入；普通 `go build` 或 debug 构建没有完整生产注入。
- `Updater.Enabled()` 要求：非空 feed、非空内置公钥、非 dev 构建、存在可更新的安装目标，且能向可执行文件所在目录 `MkdirTemp` 创建并删除探针目录（[`updater.go` `Enabled`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/updater.go#L137)）。它没有内建 UAC 提权流程。
- `updates.url` 在 CLI 构建期强制 HTTPS（loopback 例外见源码校验）：[`cmd/mygo/updates.go` `validate`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/updates.go#L97)。
- 私钥优先通过环境变量 `MYGO_UPDATER_PRIVATE_KEY` 提供给构建机（[`signingKeys`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/updates.go#L220)）。`go tool mygo keygen` 默认输出目录是用户 `%AppData%\mygo\update-keys`，隔离实验或工厂预检必须显式传 `-o <临时目录>`。
- **未配私钥不是构建失败**：实测 `mygo build` 退出码为 0，只打印 `Not signing an update: set MYGO_UPDATER_PRIVATE_KEY or updates.privateKey` 警告，并且不产出更新 `.tar.gz` 与 `update-windows-amd64.json`。工厂门禁必须显式断言这些文件存在、非空且签名通过，不能只看 `mygo build` 退出码。
- 增量更新 `updates.deltas` 拉取旧 feed 失败时只告警并跳过（[`writeDeltas`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/updates.go#L509)，实测警告重试 2 次后构建继续）；首发接管可设 `deltas: 0`，避免跨 NSIS/MyGo 时代生成无意义 delta。

### 3.2 manifest、`signature2` 与版本比较顺序

beta.15 写出的 `update-windows-amd64.json` 关键字段见 [`internal/update/update.go` `Manifest`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/update/update.go#L27) 与 [`writeSigned`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/updates.go#L455)：

- `version`、`platform`（如 `windows-amd64`）、`url`（完整归档 URL，由 `updates.url` 与归档文件名拼出）、`size`、`signature`、`signature2`、`date`、`notes`、`changelog`（及可选 delta 字段）。
- 旧 `signature` 只对归档 SHA-256 摘要签名；`signature2` 对 [`File.Statement`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/update/update.go#L165) 签名。签名的原文逐行绑定：

```text
mygo-update-file-2
app <identifier>
kind archive
target windows-amd64
version <目标版本>
from <delta源版本，全量为空>
sha256 <归档SHA-256十六进制>
```

- 这解释了为什么把别的版本/别的应用/旧归档或 NSIS 安装器塞进 manifest 会失败：`app`、`kind`、`target`、`version` 都在签名声明里，不只是哈希匹配。
- `checkUpdate` 顺序很关键（[`updater.go` `checkUpdate`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/updater.go#L232)）：先解析 JSON，**先比较 `m.Version <= current`**；若不大于当前版本，直接返回 `(nil, nil)`，不会检查 `signature2`；只有发现更高版本时才强制要求 `signature2` 和非空密钥算法签名。因此旧 manifest 在同版本/更低版本上表现为 `up_to_date`，在更高版本上才报缺 `signature2`。
- `notes` 来自 `updates.changelog` 中匹配的 `## <version>` 小节（[`releaseNotes`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/updates.go#L278)）。实测一级标题 `# 2.0.0` 直接构建失败：`has no notes for 2.0.0: add a "## 2.0.0" section`；`-version` 改版本号也仍受当前 changelog 小节约束。

### 3.3 传输安全、重定向与代理

默认 HTTP 实现位于 [`internal/updatehttp/updatehttp.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/updatehttp/updatehttp.go#L66)：

- 初始 URL 仅允许 `https`，或主机名为 loopback（`localhost`/`127.0.0.0/8`/`::1` 等，见 `isLoopback`）的 `http`。
- 重定向也只允许跳到 HTTPS 或 loopback HTTP（`checkRedirect`）。实测自签 HTTPS manifest `302` 到 `http://127.0.0.1` 成功，跳到 `http://192.0.2.1:3000/...` 被拒（`refusing the redirect ... updates need HTTPS`）。
- 默认请求 `User-Agent` 为 `mygo-updater`。
- 系统根证书正常生效：自签 HTTPS 在默认客户端下报 `x509: certificate signed by unknown authority`；测试用 `updater.SetHTTPClient` 注入仅含临时 CA 的 `RootCAs` 后通过。`SetHTTPClient` 同时影响 `mygo.Updater` 默认源（见 [`plugins/updater/httpclient.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/plugins/updater/httpclient.go#L9)）。
- 代理差异：MyGo 更新传输走自己的代理/直连判定（loopback 直连，其余按系统/环境代理），而 Kacha 现有更新代码在 [`desktop/internal/httpclient/client.go#L11`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/internal/httpclient/client.go#L11) 对局域网直连。本轮在本机直连 Gitea 用的是 `curl.exe --noproxy lzxsvn` 或实验进程 `NO_PROXY`；带系统代理的用户机器需真机验证 MyGo 更新请求不会被代理截走。

### 3.4 归档布局、文件替换、回滚与重启

- **A 的初始安装仍走 NSIS 安装器，B 的内置更新不再运行 NSIS。** beta.15 在 Windows 生成 `<slug>-<version>-windows-amd64.tar.gz` 更新归档、`.mygo-files` 清单、NSIS 安装器 `<slug>-setup-<version>-amd64.exe`（Kacha `slug: "kacha"` 时安装器名正好仍是 `kacha-setup-<版本>-amd64.exe`）以及 `install.ps1`。`Update.Install` 下载归档后走 `installUpdate`/`swapFiles`（[`updater.go` `Install`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/updater.go#L277)）。
- **NSIS 目录与权限规则**：默认 `$LOCALAPPDATA\Programs\<installDirName>`，并读取 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\<identifier>` 的 `InstallLocation`，`RequestExecutionLevel user`（[`cmd/mygo/nsis.go` `installerScript`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/cmd/mygo/nsis.go#L185)）。这与用户级安装一致；若旧安装是管理员全局目录或用户改到无写权限目录，内置更新不会弹 UAC。
- **卸载信息与安装器钩子**：更新后调用 `RefreshUninstallEntry` 更新控制面板的版本显示（[`internal/update/uninstall_windows.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/update/uninstall_windows.go#L23)）。它不重新执行 NSIS 段，因此 `Uninstall.exe` 本身、快捷方式或协议注册逻辑若发生结构性变更，不会自动由归档替换刷新。Kacha 的 `installer/installer.nsh` 使用标准 `customInit/customInstall` 宏，实验配置 `windows.installerInclude` 可正常构建；该钩子只为旧链 `--relaunch /S` 启动应用，内置更新接管 B 时走 `App.Relaunch()`，不依赖这个 NSIS 钩子。
- **备份、替换与确认回滚**（[`updater_rollback.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/updater_rollback.go#L161)、[`updater.go` `swapFiles`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/updater.go#L707)）：
  1. 先把旧版需要保留恢复的文件复制到安装目录下 `.mygo-previous`，标记文件 `update` 写入 `<新版本>\nfrom <旧版本>\n`，再替换/解压新文件并写入新 `.mygo-files`。
  2. 按新 `.mygo-files` 清理旧版登记但新版不再包含的文件；未登记的 `Uninstall.exe` 与用户放入安装目录的额外文件不动。
  3. 首启时标记追加 `started` 并持有 `started.lock`。源码明确：**首个窗口显示、正常退出或显式 `Updater.ConfirmStart()` 任一发生即算证明启动成功**，随后把 `.mygo-previous` 改名移走并后台删除（[`updater_rollback.go` 顶部注释与 `confirmUpdate`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/updater_rollback.go#L20)）。
  4. 若首启在证明成功前异常退出，下一次启动恢复旧文件、把 `DisplayVersion` 改回旧版、写入用户数据目录 `mygo-rolled-back` 记录并重新拉起 A；`Updater.RolledBack()` 返回被回滚版本号，之后 `Check` 跳过该版本、只接受更新版本。
- 对 Kacha 的含义：MyGo 的“启动成功”门槛是窗口出现，不等同于 React 画板完成加载、数据迁移完成或任务恢复完成。窗口已经显示后再发生的渲染层/数据损坏，不在 MyGo 自动回滚保护内；上线前必须在真实 WebView2 启动路径验收这一点。

## 4. 本地隔离实测结果

### 4.1 实验样本与方法

- 样本应用名 `KachaUpdaterLab`、`identifier: app.kacha.updaterlab.test`、`slug: kacha-updater-lab`，A=`2.0.0`、B=`2.1.0`；B 新增 `new-only.txt`、A 旧归档带 `old-only.txt`，用于验证增删替换。
- 临时 `go.mod`：`require github.com/egoist/mygo v1.0.0-beta.15` 与 `tool github.com/egoist/mygo/cmd/mygo`，并用 `go tool mygo keygen -o keys` 生成一次性 Ed25519 密钥对；公钥写入 `updates.publicKey`。
- 模拟 Gitea 路由：本地 Python `ThreadingHTTPServer` 提供
  `/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json` 与
  `/qinyuanj/kacha-cd/releases/download/<v...>/<资产名>`，并记录请求路径、状态码和 `User-Agent`。本地 loopback HTTP 是 beta.15 明确允许的开发/测试例外，不代表线上 HTTP 地址可用。
- 实验程序调用的是真实 `mygo.Updater.Check` 与 `up.Install`（无 mock 更新器），通过环境变量切换场景，把事件写入独立 `LAB_USERDATA` 目录的 JSONL；重启/回滚后核对可执行文件 SHA-256 与目录文件集合。

### 4.2 实测汇总

主实验集 8 组全部通过（`results.json` 中 8 项 `pass=true`）；另补跑 URL 映射正向用例与版本比较用例通过；ACL 拒绝写探针未构成有效拒绝边界（见下表末行）。

| 场景 | 实测结果 |
| --- | --- |
| 未配私钥构建 | `mygo build` exit 0，只有告警；无更新 `.tar.gz`、无 `update-windows-amd64.json`。证明工厂必须查产物。 |
| HTTP `updates.url` 构建 | 拒绝构建：URL `is not an https URL`，exit 1。 |
| `# <version>` changelog 构建 | 拒绝构建：`CHANGELOG-h1.md has no notes for 2.0.0: add a "## 2.0.0" section`。 |
| 普通 debug 构建 | `Enabled=false`，`Check` 返回 `mygo: updates are not enabled for this build`。 |
| `-ldflags` 强注非 loopback HTTP feed | 可编出 `Enabled=true` 的二进制，但 `Check` 返回 `refusing to download http://192.0.2.1:3000/update-windows-amd64.json: updates need HTTPS`。 |
| 自签 HTTPS 与重定向 | 默认根池拒绝未知 CA；`SetHTTPClient` 注入实验 RootCA 后 `Check` 发现 `2.1.0` 且拿到 `notes`。HTTPS→loopback HTTP 重定向允许；HTTPS→`192.0.2.1` HTTP 重定向拒绝。UA 为 `mygo-updater`。 |
| 线上 Gitea 只读 `Check`（beta.15 二进制） | 当前线上 manifest 是 1.9.4：A 侧版本 `1.0.0` 检查时报 `the manifest of 1.9.4 has no signature2: build it with this MyGo`；版本 `2.0.0` 检查时因 `1.9.4 <= 2.0.0` 返回 `check-uptodate`。同一版本号但无 `signature2` 的旧 manifest 本地也返回 `check-uptodate`。 |
| 本地完整 A→B 安装 | A 检查到 B，下载 6,127,743 字节，`install-ok`。服务端收到 `/releases/download/latest/update-windows-amd64.json` 与 `/releases/download/v2.1.0/kacha-updater-lab-2.1.0-windows-amd64.tar.gz`。替换后 exe 哈希等于 B，`old-only.txt` 删除、`new-only.txt` 新增，`Uninstall.exe` 与未登记用户文件保留，`.mygo-files` 变为 B 清单。首启确认后 `.mygo-previous` 清理；再次 `Check` 为 `check-uptodate`。 |
| `App.Relaunch()` + 单实例锁 | 旧进程 PID 40284 执行 `Install` 成功后调用 `Relaunch()`，新进程 PID 30924 以版本 `2.1.0` 启动并确认运行目标版本；无残留实验进程，`.mygo-previous` 已清理。 |
| 自定义 `SetSource` URL 改写正向用例 | `Manifest/Open` 只改下载 URL 前缀（把 HTTPS 占位前缀映射到实验 HTTP 服务的版本化路径），其余仍交给 MyGo 验签解压：结果 `rc=0`，事件序列 `started → check-available → install-ok`，安装后 exe 为 B。证明方案 3 的技术路径可通，但 manifest 本身仍需是 `signature2` 格式。 |
| 旧 `updateservice` 面对新 manifest | 用 Kacha 真实 `updateservice` 代码编译探针（当前版本设为 1.9.4）：当 API 候选同时含 manifest、NSIS exe 与 `.sig`，但 manifest 为 MyGo B 格式时，返回 `PHASE=up_to_date` 且**未下载 NSIS exe**。原因是 [`service.go` `selectCandidate`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/internal/updateservice/service.go#L300) 跳过 `validateDescriptor` 失败的候选并返回 `ErrNoUpdate`，上层映射成 `up_to_date`（MyGo 的 `url` 指向 tar.gz 而非 NSIS、且 `notes` 没有 `# <version>` 一级标题，均见 [`release.go` `validateDescriptor`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/internal/updateservice/release.go#L150)）。对照组喂旧式 manifest 时会下载 NSIS，并在发布者验签失败时拒绝安装。 |
| NTFS 拒绝写 ACL 探针 | **未验证通过（不作可行证据）**。本机当前执行上下文里，无论给目录加 `(OI)(CI)(WD,AD)` 还是仅目录 `(WD,AD)`，`icacls` 返回 0 但 `Enabled()` 仍为 `true`，随后走到 feed DNS 检查。可能是执行令牌/所有者权限或 ACL 作用范围原因，未形成有效只读目录。所有测试 ACE 均在 `finally` 中以 `icacls /remove:d` 移除（返回 0）。标准用户/非继承 ACL 下的只读安装目录需在干净非提权会话另测。 |

6 个负向包用例全部按预期拒绝，且目标目录 A 的 exe 哈希不变、未新增 B 文件、未创建 `.mygo-previous`：

| 负向用例 | 拒绝阶段与实测错误 |
| --- | --- |
| 归档翻转 1 bit（篡改内容） | `Install`：`the update is not signed with the app's key as the archive of app.kacha.updaterlab.test 2.1.0 for windows-amd64` |
| 截断归档（只给一半字节） | `Install`：`downloaded 3063871 bytes, want 6127743` |
| 篡改 manifest 版本号为 9.9.9 回放 B 归档 | `Install`：`signature2` 声明版本不符，拒绝 |
| 用旧版已签名归档配新版 manifest | `Install`：签名声明版本不符，拒绝 |
| 新版 manifest 缺 `signature2` | `Check` 阶段即拒绝：`has no signature2`，**归档请求次数为 0** |
| 把 NSIS `.exe` 用真私钥签成 `kind=archive` | `Install` 解压拒绝：`gzip: invalid header`，目标不变 |

**首启崩溃回滚实测**：

1. A 安装 B 后，磁盘 exe 哈希已为 B，`.mygo-previous/update` 为 `2.1.0\nfrom 2.0.0\n`。
2. 第一次启动 B 模拟未证明成功即 `os.Exit(42)`，标记变为 `2.1.0\nfrom 2.0.0\nstarted\n`。
3. 第二次启动由更新启动守卫恢复 A：exe 哈希恢复 A，`old-only.txt` 回来、`new-only.txt` 消失，未登记文件与 `Uninstall.exe` 保留；`RolledBack()` 报 `2.1.0`，用户数据目录 `mygo-rolled-back` 内容为 `2.1.0\ntold`（换行分隔状态），`.mygo-previous` 已删除。
4. 回滚后再 `Check` 仍指向被回滚的 `2.1.0` 时返回 `check-uptodate`，不会形成“回滚→自动重装同一坏版”的循环。

## 5. 同名 `update-windows-amd64.json` 冲突与旧客户端共存

这不是理论风险：Kacha 当前 [`mygo.config.ts`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/mygo.config.ts) 明确注释“刻意不配 updates 段（#164）”，原因就是 MyGo 会写出同名 JSON 但签的是 `.tar.gz`，而 Kacha 现有发布契约（[`packaging/RELEASE_164.md`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/packaging/RELEASE_164.md)、[`packaging/release_gate.py`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/packaging/release_gate.py#L114)）把它定义为 NSIS 安装器描述。相关代码：

- 旧构建与发布链：[`packaging/build_desktop.py#L19`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/packaging/build_desktop.py#L19)、[`packaging/publish_release.py`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/packaging/publish_release.py#L190)、[`desktop/internal/updateservice/release.go#L104`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/internal/updateservice/release.go#L104)、[`tools/signrelease/main.go`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/tools/signrelease/main.go#L66)。

同名两种语义对比：

| 项目 | 现有 Kacha 自研链 | MyGo beta.15 内置链 |
| --- | --- | --- |
| 发现 | Gitea `/api/v1/.../releases` 找正式 tag 和三项资产 | `GET <updates.url>/update-windows-amd64.json` |
| 包文件 | `kacha-setup-<版本>-amd64.exe`（NSIS） | `<slug>-<版本>-windows-amd64.tar.gz` |
| 描述 `url` | 必须等于该 release API 中 NSIS 资产 URL，路径含 `/v<版本>/` | 由 `updates.url` 拼出的 tar.gz URL |
| 签名 | 发布者密钥签 NSIS，描述内 `signature` 非空，另有 `.sig` 资产 | Ed25519 `signature` + 绑定 app/kind/target/version 的 `signature2` |
| 更新说明 | `notes` 必须含 `# <版本>` | `notes` 来自 `## <版本>` 小节正文（不含该 H2 标题本身） |

共存结论：

1. **手动 NSIS 下载入口必须永久保留在过渡发行页**：`.../releases/download/v<A>/kacha-setup-<A>-amd64.exe`（或正式 B 之后仍想提供手动安装器时同样保留）。MyGo 内置更新完全不依赖用户运行 NSIS 来升 B。
2. **同名 manifest 一旦切为 MyGo 格式，仍跑旧 `updateservice` 的老版本不会误装 tar.gz。** 实测它们把 MyGo 描述判为无效候选并报 `up_to_date`。这避免了误下载安装器的破坏，但也意味着**老客户端不会通过自研链自动升到 A 或 B**；必须在发布页、公告和应用内明确引导用户手动下载安装一次过渡版 A。
3. **绝不能让两套更新器同时驱动同一安装目录。** A 必须移除/停用旧 `updateservice` 自动下载与 `--relaunch /S` 安装路径（或只在 `!mygo.Updater.Enabled()` 的兜底构建中启用旧链），前端也不能同时展示两套更新进度。反过来，B 的 manifest 若被人工回写成旧式 JSON，新版 MyGo 对更高版本会报缺 `signature2`，对同/低版本静默视为最新。
4. **发布脚本不能直接沿用旧 `collect_assets` / `check_descriptor`。** 它们会拒绝 MyGo 描述。工厂需要新增独立的 MyGo 资产收集、签名与 manifest 校验门禁，同时保留手动 NSIS 的既有门禁。

## 6. Kacha 接管前必须完成的产品与工程适配

### 6.1 版本与单一更新说明

- 按 ADR 0024 与 [`packaging/README.md`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/packaging/README.md)，产品版本只在 `mygo.config.ts` 声明，`docs/release/changelog.md` 当前版本使用一级标题 `# <版本>` 且包含「新增 / 改进 / 修复」分组；现有门禁和前端 [`client/src/core/changelog.ts#L158`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/client/src/core/changelog.ts#L158) 也按 `# <版本>` 解析。
- 不要为 MyGo 另建一份手写 changelog。建议在打包脚本中从唯一 `docs/release/changelog.md` 提取当前版本节，生成到忽略目录（如 `build/mygo-changelog.md`），把该节的标题层级由 `# <版本>` 转为 `## <版本>`（子标题层级相应调整），再让 `updates.changelog` 指向该生成文件；发布前由门禁断言生成文件与源章节内容一致。

### 6.2 用户确认、任务拦截、严格保存与画板保护

- Kacha 现有保护在 [`client/src/core/updatePreparation.ts`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/client/src/core/updatePreparation.ts#L75) 和 [`client/src/core/updateAutoInstall.ts`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/client/src/core/updateAutoInstall.ts#L37)：执行更新前处理运行中任务、严格保存与画板保护，并在安装/重启边界做用户确认。
- **不要直接 `mygo.Use(updater.Plugin)` 就宣布替代完成。** 官方插件默认在启动后不久后台检查、每天重查，并在其原生窗口里提供安装/自动下载选项（[`plugins/updater/updater.go`](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/plugins/updater/updater.go)）；它的原生窗口绕过 Kacha React 的任务与保存门禁。`Options` 虽有 `DisableAutomaticChecks` 和 `SetAutomaticDownloads(false)`，但用户仍可能通过插件窗口直接点安装。
- 推荐接入方式：后端只暴露受控桥接口，**在安装动作真正进入 `mygo.Updater.Check` → 用户确认 → 画板/任务准备握手通过 → `up.Install(ctx, progress)` → `App.Relaunch()`** 的顺序执行。准备握手必须在 Go 侧再次确认（不能只信前端早已发出的“准备完成”通知），并在 `Install` 成功后、调用 `Relaunch()` 前确保画板数据已落盘。可不用 `plugins/updater` 的原生窗口，直接用 `mygo.Updater` 模块配合 Kacha 现有 React 更新 UI。

### 6.3 手动过渡版 A 的安装身份与路径

- 方案 1 下 A 自身也是用 beta.15 `mygo build` 产出的 NSIS 安装器（带 `updates.publicKey`、编译期生产 tag 和可写安装目录）。
- 在真机隔离环境验证：A 安装到 `%LOCALAPPDATA%\Programs\Kacha`（或 HKCU `InstallLocation` 已记录的旧自定义目录）时，`HKCU\...\Uninstall\app.kacha.desktop` 与现有快捷方式、`installer.nsh` 行为、现有 `%AppData%\Kacha\data` 画板数据根都保持不变。`Updater` 只替换程序文件，不动 `%AppData%\Kacha\data`，但迁移代码仍需独立验证。
- 不要把临时实验用的 `SetPath(mygo.PathUserData, ...)` 带进产品；Kacha 现有数据根规则见 ADR 0024/0026 与 `packaging/README.md`。

## 7. 工厂签发、上传顺序与最小环境变化

### 7.1 密钥与权限（最小环境变化）

1. **更新签名密钥与现有发布者密钥分开管理**：现有 `tools/signrelease` 签 NSIS 的发布者密钥不变；新增一套 MyGo Ed25519 更新密钥（`mygo keygen -o <受控临时目录>`）。公钥内容写入 A 编译时的 `updates.publicKey`；私钥只放工厂 secret（环境变量 `MYGO_UPDATER_PRIVATE_KEY`），不写入 `mygo.json`/`mygo.config.ts`、构建日志或仓库。
2. **密钥轮换约束**：A 的内置公钥决定它接受谁签的 B。若 A 用错公钥或 B 用另一把私钥签名，`Install` 会以 `not signed with the app's key` 拒绝；丢失该私钥会使已装 A 永远失去内置更新能力（只能再次手动 NSIS）。工厂需在发 A 前做“内置公钥指纹 == B 试签公钥”配对检查。
3. 工厂构建依赖：固定 `go.mod`/`go.sum` 中 `mygo v1.0.0-beta.15` 和 `tool github.com/egoist/mygo/cmd/mygo`，Node 前端构建、NSIS（beta.15 会在缺 NSIS 时自动获取，正式工厂建议预装并锁定版本，避免发布时联网下载工具链）。本机实验已用 beta.15 自带 NSIS 流程产出安装器，无需额外改系统安装。
4. 环境变量 `GOMAXPROCS`、代理变量（`NO_PROXY` 包含 feed 域名）和 `MYGO_UPDATER_PRIVATE_KEY` 仅在工厂构建进程作用域设置，不写机器级环境变量。构建结束清除临时私钥文件与生成配置。

### 7.2 发布顺序（不改 Gitea 配置，但要避免 `latest` 切换半套资产）

若沿用 Gitea 静态 `download/latest` 路径（例如经方案 1 的 HTTPS 镜像或方案 2 的 HTTPS 端点），Gitea 的 `latest` 按 release 切换，**不保证同时更新的多个资产原子可见**。当前 [`publish_release.py` 的 `publish`](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/packaging/publish_release.py#L208) 会先创建/更新非草稿 release、撤下描述、传其他资产、最后传描述；对“把 `latest` 从 A 推进到 B”的场景，B 非草稿刚创建而描述尚未传完时，`latest` 可能已切到 B 并短暂 404。

推荐顺序：

1. **离线构建与预检**：在临时目录生成 MyGo changelog → `mygo build`（带 `MYGO_UPDATER_PRIVATE_KEY`，A 与 B 公钥一致）→ 检查 `kacha-setup-<B>-amd64.exe`、`<slug>-<B>-windows-amd64.tar.gz`、`update-windows-amd64.json` 全部存在 → 用内置公钥验证 `signature2`、核对 `url` 指向预期下载基址、`size` 等于归档字节数、`version == mygo.config.ts` 版本、`notes` 非空 → 对 NSIS 做既有发布者签名与门禁。
2. **先建 draft 发行并传齐资产**：用 Gitea 官方 API（`POST /api/v1/repos/{owner}/{repo}/releases` 带 `draft: true`）创建 B；上传归档、手动 NSIS `.exe`、NSIS `.sig`（若继续提供旧格式校验资产则保持命名一致）、`SHA256SUMS` 等，**最后上传 MyGo `update-windows-amd64.json`**。这样 manifest 一出现，它指向的归档已存在。
3. **核对后一次性发布**：通过 API 把该 release 更新为 `draft: false`、`prerelease: false`（如需 prerelease 灰度，先验证 Gitea `latest` 与 feed 策略，不要直接假设）。发布后立刻用只读客户端 `GET` feed URL，跑通一次干净环境 `Check`。
4. **同 tag 重发修复**：若必须替换已发布 B 的描述或归档，先撤 `update-windows-amd64.json`、替换归档并重新生成/上传对应描述，最后恢复描述；同时处理反代/CDN 缓存（manifest 禁用长时间强缓存，不可变名的版本化归档才可长缓存）。由于 A 只比版本号，不允许在版本号不变的情况下换包指望客户端重升。
5. **方案 1 外部 HTTPS feed 的路径差异**：若 B 的 MyGo 归档与 manifest 直接发 GitHub Release 静态地址（`updates.url` 指向对应 GitHub `releases/latest/download` 目录），GitHub 的 `latest/download/<asset>` 与 Gitea 实测路径规则不同，必须按该托管方实测 URL 配置，不能混用两套路径模板。

回滚策略：

- **B 首启未证明成功崩溃**：beta.15 本地机制自动回滚 A，无需服务端动作；但服务端应立即停止向其他 A 客户端推送坏 B（把 feed manifest 退回 A 的 MyGo 描述或撤回有缺陷 release 的 feed 指针）。注意若回退后 feed 文件缺失，A 检查更新只会收到错误而不会自动安装旧包；镜像层应保留一份已签名的 A manifest 供紧急指回。
- **B 已被窗口显示证明成功后才暴露逻辑缺陷**：MyGo 不会自动降级到 A（且默认不降级到低于当前版本的 manifest）。只能发布更高版本号的修复版 B+1；紧急情况下走手动 NSIS 覆盖安装修复版。

## 8. 可复现步骤（报告独立复现，不依赖已删除脚本）

下面步骤在全新临时目录重建最小实验，不碰真实 Kacha。Windows PowerShell 执行，全程 `GOMAXPROCS=2`。

### 8.1 准备最小工程与临时密钥

```powershell
$env:GOMAXPROCS = '2'
$lab = Join-Path $env:TEMP ('mygo-beta15-lab-' + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $lab | Out-Null
Set-Location $lab

@'
module updaterlab

go 1.27.3

require github.com/egoist/mygo v1.0.0-beta.15

tool github.com/egoist/mygo/cmd/mygo
'@ | Set-Content -Encoding utf8 go.mod

New-Item -ItemType Directory app, resources, installer | Out-Null
Copy-Item D:\dev\github\kacha\resources\icon.png resources\icon.png
Copy-Item D:\dev\github\kacha\installer\installer.nsh installer\installer.nsh

go mod tidy
go tool mygo keygen -o keys
$pub = (Get-Content keys\mygo-update.pub -Raw).Trim()
```

把下面内容保存为 `$lab\app\main.go`（覆盖行为标记、检查、安装、重启、崩溃回滚和可选 `SetSource` 映射）：

```go
package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

type src struct{ manifest, from, to string }

func (s src) Manifest(ctx context.Context, _ bool) (io.ReadCloser, error) {
	return s.Open(ctx, s.manifest)
}
func (s src) Open(ctx context.Context, u string) (io.ReadCloser, error) {
	if s.from != "" && strings.HasPrefix(u, s.from) {
		u = s.to + strings.TrimPrefix(u, s.from)
	}
	r, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("GET %s: %s", u, resp.Status)
	}
	return resp.Body, nil
}

func logf(f string, a ...any) {
	if p := os.Getenv("LAB_LOG"); p != "" {
		fh, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
		if err == nil {
			fmt.Fprintf(fh, f+"\n", a...)
			fh.Close()
		}
	}
}

func main() {
	mygo.App.SetName("KachaUpdaterLab")
	if ud := os.Getenv("LAB_USERDATA"); ud != "" {
		mygo.App.SetPath(mygo.PathUserData, ud)
	}
	if os.Getenv("LAB_SINGLE_INSTANCE") == "1" && !mygo.App.RequestSingleInstanceLock() {
		return
	}
	mygo.App.WhenReady(func() { go runCase() })
	_ = mygo.App.Run()
}

func runCase() {
	mode, ver := os.Getenv("LAB_MODE"), mygo.App.Version()
	logf("started pid=%d version=%s enabled=%v rolled=%s", os.Getpid(), ver, mygo.Updater.Enabled(), mygo.Updater.RolledBack())
	if os.Getenv("LAB_CRASH_VERSION") == ver && ver != "" {
		m := filepath.Join(os.Getenv("LAB_USERDATA"), "crash-once")
		if _, err := os.Stat(m); os.IsNotExist(err) {
			_ = os.WriteFile(m, []byte("x"), 0o644)
			os.Exit(42)
		}
	}
	if m := os.Getenv("LAB_MANIFEST"); m != "" {
		mygo.Updater.SetSource(src{m, os.Getenv("LAB_REWRITE_FROM"), os.Getenv("LAB_REWRITE_TO")})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	up, err := mygo.Updater.Check(ctx)
	if err != nil {
		logf("check-error %v", err)
	} else if up == nil {
		logf("check-uptodate")
	} else {
		logf("check-available %s notes=%q", up.Version, up.Notes)
		if mode == "install" || mode == "relaunch" {
			err = up.Install(ctx, func(d, t int64) {})
			logf("install result target=%s err=%v", up.Version, err)
			if err == nil && mode == "relaunch" {
				mygo.App.Relaunch()
				return
			}
		}
	}
	mygo.Updater.ConfirmStart()
	mygo.App.Quit()
}
```

生成 A、B 两份 `mygo.json` 并构建（Kacha 的 `installer.nsh` 里 `Kacha.exe` 字面量只在 `--relaunch /S` 分支执行，不影响这里编译与手动解压测试）：

```powershell
$base = 'https://feed.example.invalid/kacha-cd/releases/download/latest'
$a = @{
  name = 'KachaUpdaterLab'; slug = 'kacha-updater-lab'
  identifier = 'app.kacha.updaterlab.test'; version = '2.0.0'
  main = './app'; out = 'build-A'; resourcesExclude = @('icon.png','icon.ico')
  windows = @{ installerInclude = 'installer/installer.nsh' }
  updates = @{
    publicKey = $pub; privateKey = 'keys/mygo-update.key'
    url = $base; changelog = 'CHANGELOG.md'; deltas = 0
  }
}
$a | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 mygo.json
@'
## 2.0.0

### 改进

- 过渡版 A。
'@ | Set-Content -Encoding utf8 CHANGELOG.md
' A-only ' | Set-Content -Encoding utf8 resources\only-a.txt
go tool mygo build -platform windows/amd64 -o build-A .

$cfg = Get-Content mygo.json -Raw | ConvertFrom-Json
$cfg.version = '2.1.0'
$cfg.out = 'build-B'
$cfg | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 mygo.json
@'
## 2.1.0

### 改进

- 后继版 B，验证接管。
'@ | Set-Content -Encoding utf8 CHANGELOG.md
Remove-Item resources\only-a.txt
' B-only ' | Set-Content -Encoding utf8 resources\only-b.txt
go tool mygo build -platform windows/amd64 -o build-B .

'build-A/windows-amd64/kacha-updater-lab-2.0.0-windows-amd64.tar.gz',
'build-A/windows-amd64/update-windows-amd64.json',
'build-A/windows-amd64/kacha-updater-lab-setup-2.0.0-amd64.exe',
'build-B/windows-amd64/kacha-updater-lab-2.1.0-windows-amd64.tar.gz',
'build-B/windows-amd64/update-windows-amd64.json' | ForEach-Object {
  if (-not (Test-Path $_)) { throw "missing artifact: $_" }
}
```

两个构建负例（做完用备份恢复 `mygo.json`）：

- 把 `updates.url` 改成 `http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/latest` 后运行 `go tool mygo build -platform windows/amd64 -o build-http .`：预期 exit 1，错误含 `is not an https URL`。
- 删掉 `updates.privateKey` 并不设 `MYGO_UPDATER_PRIVATE_KEY`，换一个全新 `-o` 目录重跑：预期 exit 0 但 stderr 有 `Not signing an update`，且该输出目录没有更新 `.tar.gz` 和 `update-windows-amd64.json`。
- 若把 `CHANGELOG.md` 的 `## 2.0.0` 改成 `# 2.0.0`，预期 `mygo build` 报 `add a "## 2.0.0" section`。

### 8.2 本地 A→B、重启、负向与回滚复现

用一个约 30 行的 Python `ThreadingHTTPServer`（仅绑定 `127.0.0.1` 随机端口）映射以下 GET 请求：

- `/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json` → 返回 `build-B/windows-amd64/update-windows-amd64.json` 当前测试字节；
- `/qinyuanj/kacha-cd/releases/download/v2.1.0/<文件名>` → 从 `build-B/windows-amd64/` 返回对应文件字节；
- 记录每次请求的路径到列表，供负向用例断言是否请求了归档。

运行步骤（设 `$port` 为 Python 服务实际端口，清空 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 或设 `NO_PROXY=127.0.0.1,localhost`）：

1. **准备 A 安装目录**：用 Python `tarfile.open(archive, 'r:gz')` 和 `extractall(dest, filter='data')` 把 A 归档解到 `<run>\install`，另放占位 `Uninstall.exe` 和 `portable-user-data.txt`。
2. **让 A 找到 B（二选一）**：
   - 默认源方式：另编一份 A，将其 `mygo.json` 的 `updates.url` 改为 `http://127.0.0.1:$port/qinyuanj/kacha-cd/releases/download/latest`（loopback HTTP 是官方允许的例外），运行时无需 `LAB_MANIFEST`；
   - `SetSource` 方式：直接用上面 `build-A` 二进制，设置 `LAB_MANIFEST="http://127.0.0.1:$port/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json"`、`LAB_REWRITE_FROM="https://feed.example.invalid/kacha-cd/releases/download/latest/"`、`LAB_REWRITE_TO="http://127.0.0.1:$port/qinyuanj/kacha-cd/releases/download/v2.1.0/"`。
3. **安装并核对**：运行 `<run>\install\KachaUpdaterLab.exe`，环境设 `LAB_MODE=install`、独立 `LAB_USERDATA` 和 `LAB_LOG=<ud>\events.log`。预期日志 `check-available 2.1.0` → `install result target=2.1.0 err=<nil>`；核对安装目录 exe 与 `build-B/windows-amd64/KachaUpdaterLab.exe` 哈希一致、`only-b.txt` 出现、`only-a.txt` 被按 `.mygo-files` 清理、`Uninstall.exe` 与 `portable-user-data.txt` 保留。再设 `LAB_MODE=check` 跑一次，预期 `check-uptodate` 且 `.mygo-previous` 已清理。
4. **真实重启交接**：在另一份全新 A 目录以 `LAB_MODE=relaunch`、`LAB_SINGLE_INSTANCE=1` 启动；预期日志先由旧 PID 记录 `install result ... err=<nil>`，随后新 PID 记录 `started ... version=2.1.0` 且最终无残留进程。
5. **负向包**：为每个负向用例各复制一份全新 A 安装目录，并只通过 Python 内存响应注入篡改：
   - 归档字节翻转 1 bit、或只返回前一半字节（配合原 `size`）、或 manifest `version` 改成 `9.9.9`：预期 `install result ... err=<nil>` 不出现，日志 `err=` 非空且分别为签名/字节数错误，目标 exe 哈希不变；
   - manifest 删除 `signature2`：预期 `check-error` 含 `has no signature2`，请求日志中没有 `.tar.gz`；
   - 把 A 的旧 `.tar.gz` 当作 B 归档返回：预期 `signature2` 校验拒绝；
   - 若要把 NSIS `.exe` 伪装成 `kind=archive`，用临时 `keys/mygo-update.key` 按 `File.Statement` 格式对 exe 的 SHA-256 签名并写入 manifest `signature2`：预期 `Install` 报 `gzip: invalid header` 且目标不变。
6. **回滚**：另解一份全新 A 到 `<run-rb>\install`，先以 `LAB_MODE=install` 装上 B；随后以 `LAB_CRASH_VERSION=2.1.0`、`LAB_MODE=check` 启动一次（预期 `LAB_USERDATA` 下 `crash-once` 生成、进程退出码 42，未执行到 `ConfirmStart`）；保持 `LAB_CRASH_VERSION=2.1.0` 再正常启动一次，第二次因标记文件已存在而不再崩溃。预期恢复逻辑拉起 A 进程，日志出现 A 的 `started ... version=2.0.0` 或随后一次 `check-uptodate`，安装目录 exe 哈希回到 A，`only-a.txt` 恢复，`LAB_USERDATA\mygo-rolled-back` 存在。
7. **收尾**：确认 `Get-Process KachaUpdaterLab -ErrorAction SilentlyContinue` 为空后，回到 `$lab` 外并删除整个 `$lab` 目录（私钥只在 `$lab\keys`，从未写到 `%AppData%\mygo`）。

## 9. 本轮未验证与后续验收清单

- **未做真实 Gitea 写入**：未创建 draft/prerelease、未上传资产、未测 `draft:false` 翻转瞬间 `download/latest` 的可见性和缓存头；工厂上线前需在测试仓库做一次完整 draft→publish 验证。
- **未做真实 Gitea HTTPS**：`lzxsvn:3000` 当前只有 HTTP 实测可用；方案 1/2 的 HTTPS 域名、证书链、内网客户端根证书、反向代理回源与代理绕行都需真机验证。
- **未做真实 Kacha 安装**：未在 `%LOCALAPPDATA%\Programs\Kacha` 安装 A，未验证与既有 1.9.x 用户数据、快捷方式、文件关联、卸载项的合并；需在一次性虚拟机/沙盒标准用户（非管理员令牌）里做一次“旧版→手动 A→内置 B→故障回滚”。
- **未验证 NTFS 只读目录边界**：本机 ACL 探针未触发 `Enabled()=false`，不能声称只读目录一定被 `Enabled()` 拦截或 `Install` 能优雅恢复。
- **未验证画板严格保存与 WebView2 重启时序**：本轮样本是无画板的最小 MyGo 壳；真实 Kacha 的 React 保存握手、未完成任务拦截、WebView2 数据目录锁与 `Relaunch()` 单实例交接必须联调。
- **未验证代码签名 / SmartScreen / Authenticode**：`signature2` 是 MyGo 更新包签名，不等于 Windows Authenticode 代码签名；手动 NSIS 下载的企业分发与 SmartScreen 信誉另按 `RELEASE_163.md` 处理。
- **Gitea `latest` 对 prerelease 的解析未实测**：若采用预发布通道，需单独确认 feed URL 策略。

## 10. 建议给 #304 的决策收口

建议主代理将结论归纳为 **“附条件可行”**：

1. 若团队能接受“过渡版 A 的手动 NSIS 仍在 Gitea，内置更新 feed 放到一个有受信证书的 HTTPS 静态源”，则按 beta.15 官方默认链路推进，优先做方案 1；技术风险最低，A→B 机制已有一手实测支撑。
2. 若必须让客户端继续只访问 `http://lzxsvn:3000`，则只能选方案 3（`SetSource` 自定义源 + 将线上 manifest 切为带 `signature2` 的 MyGo 格式），并接受明文 HTTP 元数据/可用性风险、URL 映射维护与任务保存门禁改造；不能宣称开箱即用。
3. 在投入产品改造前，先完成三个廉价阻塞项验证：工厂在非管理员令牌下的 NSIS A 安装与写权限、HTTPS feed（或自定义源代理策略）在目标用户网络可达、以及带 Kacha 画板保存握手的真实 `Relaunch()` 与回滚窗口测试。
