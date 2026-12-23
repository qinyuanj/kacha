# MyGo v0.11.1 → v1.0.0-beta.15 运行时连续性研究

- 对应工作票：[#302 验证 Windows 数据根、单实例与本机媒体协议的升级连续性](https://github.com/qinyuanj/kacha/issues/302)。
- 研究基线：`2c2e56cbddd98b882e77301c26e16c57a870f835`。研究只在专用分支的隔离工作树中完成，报告完成后已删除探针源码、临时二进制、测试数据与 Go 缓存；主工作树和其他研究分支未改动。
- 实测平台：Windows 11 专业版 Insider Preview `10.0.26220`（build `26220`），x64；Go `1.27.5 windows/amd64`；WebView2 Runtime `160.0.4443.35`。
- Go 构建和测试均设 `GOMAXPROCS=2`。`APPDATA`、`LOCALAPPDATA`、`TEMP`、`TMP` 指向实验目录；测试应用使用独立名称或精确名称 `Kacha` 加隔离 `APPDATA`，没有触碰真实安装、`%AppData%\Kacha`、真实数据根、私钥或系统剪贴板。

## 结论摘要

在常规用户临时目录路径长度下，**数据根连续性、同版/跨版单实例、窗口激活、本机媒体协议都可行**。Kacha 升级时必须做的运行时代码适配只有协议公开 API 的导入位置：

```go
// MyGo v0.11.1 当前写法
mygo.Protocol.Handle(assetScheme, handler)
mygo.FileServer(fsys)

// MyGo v1.0.0-beta.15
import "github.com/egoist/mygo/protocol"

protocol.Handle(assetScheme, handler)
protocol.FileServer(fsys)
```

有一个不能隐瞒的边界：**beta.15 在其单实例 socket 找不到短于 100 字节的候选目录时会 fail-open，返回“已取得锁”而不持锁**。实验长路径下，v0.11.1 会退到另一个候选路径，两版可能同时运行。若升级规格要求任意自定义长 `TEMP` 环境也维持单实例，需要额外的、两版过渡二进制都执行的 Kacha 级共享锁，不能只靠升级 Go API。

| 事项 | 结论 | 证据性质 |
| --- | --- | --- |
| `PathUserData`、`shell-state.json`、默认/迁移后数据根 | 同应用名下两版定位一致；Kacha 自己的 JSON 与回退逻辑未变 | 两版实测 + 源码 |
| 同版/跨版单实例 | 短路径下四种组合全部转发并退出；退出再启动四种组合全部重新取得锁 | 两版进程实测 |
| 实际窗口激活 | 四种组合的 `OnSecondInstance` 均触发，外部 Win32 API 均确认测试窗口在前台 | 真实 WebView2/Win32 实测 |
| 打包标识符参与单实例 key | 两版规则相同；注入 `app.kacha.desktop` 后四组互斥仍通过 | 链接参数模拟 + 源码；未做真实 NSIS 安装 |
| `kacha.localhost`、中文/空格、Range、CORS、换根 | Go handler 与真实 WebView2 均通过；媒体播放、封面截帧、恢复播放也通过 | 两版实测 |
| 剪贴板占用、透明 PNG、换行 | 公共 API、重试/占用映射、换行和位图格式基本未变；fake 契约测试两版通过 | 源码推断 + fake 测试；未碰系统剪贴板 |
| 文件对话框 | 公开和 Windows 实现源码相同；`CreateDirectories` 仍标注为仅 macOS | 源码；未弹真实对话框 |

## 一手源码与版本锚点

两版源码均从 Go module 官方分发渠道按 tag 下载，`go mod download -json` 返回的 origin 如下；本报告不引用二手文章。

| 版本 | tag | commit | module sum |
| --- | --- | --- | --- |
| MyGo v0.11.1 | [v0.11.1](https://github.com/egoist/mygo/releases/tag/v0.11.1) | `a6b1443931c10e6308c5fec726ec9544ee54bba5` | `h1:rbPpwg532rFy+ZMYJq8OsY/2W1b9UdVi/zhCBJSyArU=` |
| MyGo v1.0.0-beta.15 | [v1.0.0-beta.15](https://github.com/egoist/mygo/releases/tag/v1.0.0-beta.15) | `646d637b824b4836faaec20f4203d08679d149e4` | `h1:td46pVP1Sg49AETthIay9Dy0QLgZqptZaue7WibU0Dc=` |

下文永久链接使用这两个 commit，不用会漂移的分支链接。Kacha 侧链接固定在上述 `2c2e56c` 基线。

## 1. 数据根定位

### 源码核对

- Kacha 先执行 `mygo.App.SetName("Kacha")`，再请求单实例锁；锁失败后直接返回，不读取或改写数据根（[desktop/main.go](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/main.go#L16)）。
- 两版 `PathUserData` 都是 `filepath.Join(os.UserConfigDir(), App.Name())` 并创建目录；Windows 的 `os.UserConfigDir()` 对应 `%AppData%`。两版的 `Application.Path` 与 `PathUserData` 分支行号也一致（[v0 paths.go](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/paths.go#L90)、[beta.15 paths.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/paths.go#L90)）。`PathUserData` 的少量差异只在其他路径类型（例如 Windows known folder），不改变它。
- `shell-state.json` 是 Kacha 自己的文件，位置是 `filepath.Join(PathUserData, "shell-state.json")`，不在默认数据根 `data` 子目录内。字段是 `root` 和可选 `previous`，写入时使用 `/` 路径分隔符（[dataroot.go](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/internal/dataroot/dataroot.go#L12)）。这部分只依赖 Go 标准库，不调用 MyGo。
- 默认数据根为 `<userData>\data`。迁移记录指向的新位置不存在且 `previous` 存在时，`Resolve` 回到 `previous` 并重写状态；其余情况创建 `root` 并写状态（[Resolve](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/internal/dataroot/dataroot.go#L23)、[fallbackRoot](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/internal/dataroot/dataroot.go#L50)）。与 [ADR 0026](../adr/0026-data-root-migration-copies-then-switches.md) 的复制校验后切换、保留旧位置一致。

### 隔离实测

探针直接调用 Kacha 的 `dataroot.StatePath` 和 `dataroot.Resolve`，不是另写一套 JSON 解析器。

| 场景 | v0.11.1 结果 | beta.15 结果 |
| --- | --- | --- |
| 独立应用名默认启动 | `%AppData%\<探针名>` 和 `<...>\data` | 完全相同 |
| 精确应用名 `Kacha` 默认启动 | `<隔离 APPDATA>\Kacha` 与 `<...>\data` | 完全相同 |
| 写入含中文和空格的迁移目录后换版读取 | 读到同一迁移根 | 读到同一迁移根 |
| 状态记录的新目标不存在、`previous` 有效 | 共享 `dataroot` 测试通过 | 实测回到默认根，并改写 `shell-state.json` 清除失效切换 |

结论：只要升级后仍保持 `SetName("Kacha")` 和相同 Windows 用户环境，两版读写的是同一份 `shell-state.json` 和同一份数据根。改变产品 `slug`、`identifier` 不会直接改变 `PathUserData`；改变 `App.Name()` 才会改变默认位置。

## 2. 单实例、跨版锁与窗口激活

### 两版机制和标识

- v0.11.1 先向 socket 转发命令行，失败才尝试 `LockFileEx`；持锁进程存活期间监听 socket 并回复 1 字节 ack。第二实例连接成功并写入消息后调用 `AllowForeground()`，返回 `false`（[v0 RequestSingleInstanceLock](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/single_instance.go#L67)、[forwardToFirstInstance](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/single_instance.go#L152)）。
- 锁 key 是 `packageInfo.Identifier + "\n" + App.Name()`；无打包标识符时只是 `App.Name()`（[v0 singleInstanceKey](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/single_instance.go#L268)、[beta.15 singleInstanceKey](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/single_instance.go#L338)）。Kacha 配置的 identifier 是 `app.kacha.desktop`（[mygo.config.ts](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/mygo.config.ts#L5)）。
- Windows 下两版的 socket 文件名都是 `mygo--1-<SHA-256(key) 前 6 字节十六进制>.sock`。beta.15 的 Windows 实现专门说明该名字来自旧版、保证版本间互相找到（[single_instance_windows.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/single_instance_windows.go#L14)）。
- beta.15 还加入 Windows AF_UNIX 对端 PID 与用户 SID 检查；无法查询对端时退回目录访问保护（[single_instance_windows.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/single_instance_windows.go#L84)）。本次只测试同一 Windows 用户，没有测试跨用户或提权差异。
- Windows 文件锁本身都是同一字节上的排他 `LockFileEx`，进程退出或崩溃后释放；锁文件不删除，避免不同进程锁不同文件（[v0 document_windows.go](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/document_windows.go#L44)、[beta.15 document_windows.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/document_windows.go#L44)）。

### 常规短路径实测

为避免把研究目录本身的长路径混进应用行为，使用 `subst X:` 把工作树映射到短盘符，再让测试进程的 `TEMP`、`APPDATA` 等从 `X:\.scratch\...` 开始。探针进程均正常退出，没有操作真实 Kacha。

四组顺序分别是 `v011→v011`、`v011→beta15`、`beta15→v011`、`beta15→beta15`：

| 测试 | 四组结果 |
| --- | --- |
| 第一实例持锁 1.8 秒，第二实例调用锁 API | 4/4 第二实例返回 `forwarded: true` 并退出，第一实例正常退出 |
| 精确名称 `Kacha`、链接时注入 `packageIdentifier=app.kacha.desktop` | 4/4 仍全部转发；证明打包 key 下的跨版互斥，不只是无打包 name key |
| 第一实例退出后启动另一版本 | 4/4 新实例都取得锁，无残留互斥 |
| 第一实例真实创建 WebView2 窗口，注册与 Kacha 相同的 Restore/Show/Focus 回调 | 4/4 收到回调；外部 `GetForegroundWindow` + `GetWindowTextW` 均读到测试窗口标题 `Kacha Runtime Compatibility Probe`，`firstExit=0` |

锁互斥和窗口激活是分开观察的：无窗口 hold 测试只证明 `RequestSingleInstanceLock` 和转发；窗口测试才证明回调及前台切换。外部 Win32 标题读取也不只依赖探针自报。

### 长路径下的 fail-open 实测与风险

beta.15 Windows 的 `singleInstanceSocket` 依次检查 `os.TempDir()`、其 8.3 short path、`LocalAppData`、其 short path，只接受完整 socket 路径长度 `< 100` 的已存在目录；全部失败则返回错误（[single_instance_windows.go#L25](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/single_instance_windows.go#L25)）。`RequestSingleInstanceLock` 收到这个错误后记录日志并返回 `true`，即调用方把本实例当成第一实例（[RequestSingleInstanceLock](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/single_instance.go#L102)）。即使目录找到，打开锁文件失败也仍返回 `true`（两版相同的行为）。

我的初始实验 `TEMP` 长 90 字符，完整 socket 路径长 116，`LocalAppData` 目录本身长 98 字符，无 short path 可用。实测结果：

| 长路径组合 | 结果 |
| --- | --- |
| `v011→v011` | 通过转发；v0 回退到 `/tmp`，在本机解析为 `D:\tmp` |
| `v011→beta15` | beta.15 日志明确写 `runs without the single instance lock`，随后返回已取得锁；没有转发，两个进程可同时运行 |
| `beta15→v011` | beta.15 第一实例先 fail-open；第二实例互斥不成立 |
| `beta15→beta15` | 两个实例都走 fail-open，互斥不成立 |

v0.11.1 的候选顺序和回退也不同：先试 `XDG_RUNTIME_DIR`、`os.TempDir()`，再试 `/tmp`（[v0 singleInstanceSocket](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/single_instance.go#L277)）。因此这不是简单地把两版的回退位置都改短就能解释的：长 `TEMP` 下 v0 可能持有 `D:\tmp` 的锁，而 beta.15 根本不取锁。

**适配判断**：

- 常规 `%UserProfile%\AppData\Local\Temp` 且路径不超过阈值时，MyGo 原生机制已足够，Kacha 的 `if !RequestSingleInstanceLock() { return }` 不用改。
- 若规格只承诺常规 Windows 配置，必须把“长 `TEMP`/无 short path 时可多开”写进已知风险，并检查真实目标机器配置。
- 若规格要求长路径也多开不了，需要一个**不依赖 socket 文件路径的共享锁**，例如固定名称 Windows named mutex；过渡版 v0 和 beta.15 版都必须执行同一个锁名与获取规则。只在 beta.15 新增一把新锁，挡不住已在运行的旧 v0。`SetPath(PathUserData, ...)` 不影响单实例 socket 选择，改它解决不了这个问题。

## 3. `protocol.Handle` / `protocol.FileServer` 与 `http://kacha.localhost`

### API 变化和必须适配项

beta.15 把面向应用 net/http handler 的公开协议包移到了 `github.com/egoist/mygo/protocol`，根包 `mygo` 不再导出 `Protocol` 或 `FileServer`。子包的 `Handle` 仍负责小写、合法 scheme、保留 scheme 检查和注册（[protocol.Handle](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/protocol/protocol.go#L50)）；`FileServer` 与 v0 实现相同，都是 `http.FileServerFS` 加无扩展路径回退到 `index.html`（[v0 FileServer](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/protocol.go#L349)、[beta.15 FileServer](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/protocol/protocol.go#L152)）。

直接以 beta.15 编译当前桌面代码得到：

```text
desktop\wiring.go:110:8: undefined: mygo.FileServer
desktop\wiring.go:115:14: undefined: mygo.Protocol
```

临时在 [desktop/wiring.go](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/wiring.go#L98) 加上 `github.com/egoist/mygo/protocol` 导入并替换上述两处后，`go test ./desktop` 全部通过，包括 `TestAssetProtocolVideoRange`。临时修改随后已还原。未看到其他 Kacha 运行时 API 编译适配。

### `http://kacha.localhost` 的真实映射

两版 Windows WebView2 都把自定义 scheme 暴露为 `http://<scheme>.localhost/` 和 `http://<host>.<scheme>.localhost/`，通过 WebResourceRequested filter 拦截后，再把请求 URL 映射回 `<scheme>://<host>/...` 交给 Go handler（[v0 映射与 filter](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/internal/windows/webview.go#L29)、[beta.15 映射与 filter](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/webview.go#L30)）。Kacha 的 `kacha` 映射因此是 `http://kacha.localhost/`。

媒体请求中，WebView2 对开放式 `Range: bytes=X-` 会先压到最多 `4 << 20` 字节再交给 handler，让播放器分段请求。两版都是 4 MiB（[v0](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/internal/windows/webview.go#L1401)、[beta.15](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/webview.go#L1586)）。这不改变直接 Go handler 测试，因为 handler 测试没有经过该 WebView2 层。

### Go handler 实测

夹具：167 字节的 RGBA PNG，路径为 `目录 空/图 片.png`；3,052 字节 MP4，路径为 `media space/rgb.mp4`；根切换文件 `probe.txt`。两版各跑同一组 `httptest` 请求，结果逐字节一致：

| 请求 | 两版共同结果 |
| --- | --- |
| 中文和空格图片 GET | `200`，`image/png`，167 字节，PNG 签名正确，`Access-Control-Allow-Origin: *` |
| 同一图片 HEAD | `200`，响应体 0 字节，`image/png` |
| 显式 OPTIONS（带 Range 相关允许头逻辑） | `204`，`Allow-Methods: GET, HEAD, OPTIONS`，`Allow-Headers: Range` |
| MP4 `Range: bytes=2-17` | `206`，16 字节，`Content-Range: bytes 2-17/3052`，`video/mp4` |
| MP4 `Range: bytes=16-` | `206`，3,036 字节，`Content-Range: bytes 16-3051/3052` |
| `Roots.Switch(root-b)` 后请求同一相对路径 | 立即从根 B 读取并返回新内容，不需重新 `protocol.Handle` |

协议保持动态根的关键是 Kacha handler 每次请求都调用 `os.DirFS(roots.Current())`，而不是启动时把 `DirFS` 固定下来（[assetProtocolHandler](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/wiring.go#L98)）。页面自身的 URL、已加载图片和内部状态不会因 Go handler 换根自动刷新；ADR 0026 的“换根后重新载入界面”仍需保留。

### 真实 WebView2 实测

探针在真实窗口里从 `mygo` 前端 origin 访问 `http://kacha.localhost`，用 `crossOrigin="anonymous"` 图片/视频、fetch Range、`canvas` 像素和 `toBlob("image/jpeg", 0.85)` 测试，不只是回放 Go handler。两版输出一致：

| 项目 | v0.11.1 与 beta.15 的实测值 |
| --- | --- |
| 图片 | `200 image/png`、167 字节、PNG 签名 `[137,80,78,71,13,10,26,10]`；尺寸 `64x48` |
| 图片像素 | `(0,0)` 为 `[255,0,0,255]`；透明像素 `(32,0)` 保持 `[0,0,255,128]`，alpha 128 未丢 |
| Range fetch | `206`，16 字节，`Content-Range: bytes 0-15/167`，跨源 fetch 成功且能读到 `Content-Range` |
| 视频元数据/解码 | `64x48`、时长 `1.2s`，帧像素 `[253,0,0,255]` |
| 播放与恢复 | 初始播放成功；暂停、seek 后 `seeked=true`；再播放 150 ms 后 `currentTime` 前进，`resumed=true` |
| 封面截帧 | canvas 导出 JPEG 成功，`780` 字节，前缀为 JPEG magic `[255,216]`（`FF D8`） |
| 换根 | `Roots.Switch` 后同一协议 origin 的 `probe.txt?root=b` 返回 `200` 和 `root-b` 内容 |

浏览器 fetch 的 `response.headers.get("Access-Control-Allow-Origin")` 显示 `null` 不是 CORS 失败：Kacha 在 `Access-Control-Expose-Headers` 里只列出 Range 和实体头，没有把 `Access-Control-Allow-Origin` 本身列入暴露清单；按 [Fetch 规范的暴露头规则](https://fetch.spec.whatwg.org/#cors-exposed-header-name)，浏览器处理完 CORS 后不会把这个头交给脚本。跨源 fetch 本身成功、`Content-Range` 可读、canvas 导出没有被 taint 污染，才是实际 CORS 证据。

MyGo 自身还对“受信任页面 origin”做一层 CORS 处理，并在带合法预检信息的 OPTIONS 上直接回 `204`（[v0 allowCORS](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/protocol.go#L191)、[beta.15 allowCORS](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/protocol.go#L207)）。Kacha 的显式 CORS 包装与这一层在两版中都能工作，没有观察到 beta.15 回退。

这里测试的是与产品等价的核心 DOM 顺序，不是把 React 画板或编译后的 `extractVideoPoster` 原样打包进去。产品实现同样是 offscreen video、loadeddata、drawImage、JPEG 编码，最后清理 `src` 并 `load()` 释放资源（[videoPoster.ts](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/client/src/shell/videoPoster.ts#L1)）；`servedFileUrl` 的编码规则与探针使用的中文路径一致（[desktopStores.ts](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/client/src/shell/desktopStores.ts#L105)）。

## 4. 剪贴板与文件对话框

### 剪贴板：源码结论

为遵守不触碰用户剪贴板的要求，没有运行任何会调用 `OpenClipboard`、`EmptyClipboard`、`OleSetClipboard` 或系统粘贴的测试。下面结论属于源码推断；fake 测试只验证 Kacha 自己的映射和规范化。

| 关注点 | 两版对比和 Kacha 影响 |
| --- | --- |
| 占用与重试 | 两版 Windows 都在会话锁上重试 1 秒，并处理消息避免互相等待（[v0 system.go](https://github.com/egoist/mygo/blob/a6b1443931c10e6308c5fec726ec9544ee54bba5/internal/windows/system.go#L40)、[beta.15 system.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/system.go#L40)）。OLE 写失败仍经 `hresultError` 格式化为含 `HRESULT 0x...` 的字符串（[beta.15 com.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/com.go#L63)）。 |
| Kacha 占用映射 | Kacha 继续识别 `ErrClipboardChanged`、`ErrClipboardReentrant`、`0x800401d0`、`busy` 等（[service.go isBusy](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/internal/clipboard/service.go#L244)）。`ErrClipboardChanged` 和 `ErrClipboardReentrant` 在 [beta.15 clipboard.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/clipboard.go#L35) 仍存在。 |
| 文本写失败与换行 | 根包 `clipboard.go` 两版 SHA-256 相同。Windows 写入把 CRLF 保持、 lone CR/LF 统一成 CRLF（[surface_drag.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/surface_drag.go#L50)），读取统一回 LF（[system.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/system.go#L130)）。Kacha 的 `WriteText` 再读回并统一 `\r\n` 为 `\n` 校验，逻辑不变。 |
| 透明 PNG | 写入仍提供注册 PNG、CF_DIBV5、CF_DIB、CF_BITMAP；CF_DIBV5 保留 alpha，CF_DIB 系为白底回退（[beta.15 surface_drag.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/surface_drag.go#L396)）。读取 DIB 到 PNG 只抽成 `dibToPNG` 函数，错误文案略改，编码路径不变（[beta.15 clipboard.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/clipboard.go#L307)）。 |
| 图片附带文件列表 | beta.15 `Data.Files()` 的 URL 解析略收紧（忽略 user info/query/fragment，scheme/host 大小写不敏感），但 Kacha 自己用 `url.URL{Scheme:"file", Path:...}` 生成的 file URL 满足这些条件，不影响该路径（[transfer/data.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/transfer/data.go#L313)）。 |

未运行、也不应在本研究中运行的 MyGo 系统剪贴板测试包括其实际 `EmptyClipboard` / `SetClipboardData` 用例（[MyGo clipboard_test.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/clipboard_test.go#L248)）。它的 alpha 测试源码明确检查 CF_DIBV5 像素和透明色（[同文件 L132](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/clipboard_test.go#L132)），这可作为后续隔离验收依据，不替代本次真机互操作。

### 文件对话框：源码结论

- 两版根包 `dialog.go` 和 Windows `internal/windows/dialog.go` 无 diff。`OpenDialogOptions`、取消返回 `(nil, nil)`、多选、过滤器和路径规范化均相同。
- Windows `Directory: true` 使用 `FOS_PICKFOLDERS`，不带 `FOS_FORCEFILESYSTEM`，非文件系统项由 folder check 拒绝，最终 `fileSystemPaths` 过滤空路径（[openDialogOptions](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/internal/windows/dialog.go#L247)）。这个设计涉及 WSL 网络路径冻结规避，两版一致。
- Kacha 数据位置选择传 `Directory: true, CreateDirectories: true`（[storage.go](https://github.com/qinyuanj/kacha/blob/2c2e56cbddd98b882e77301c26e16c57a870f835/desktop/internal/storage/storage.go#L42)），但 MyGo 注释明确 `CreateDirectories` 只控制 macOS 的“New Folder”按钮（[dialog.go](https://github.com/egoist/mygo/blob/646d637b824b4836faaec20f4203d08679d149e4/dialog.go#L54)）。不能把该字段当成 Windows 跨版行为承诺，也没有这次升级带来的新增差异。

## 5. 已运行测试汇总

| 测试 | v0.11.1 | beta.15 |
| --- | --- | --- |
| 两版独立 module 的探针构建 | 通过 | 通过（使用子包 `protocol`） |
| `desktop/internal/clipboard`、`dataroot`、`moveroot`、`storage`、`shellapp` 全部测试 | 全部通过 | 全部通过 |
| 未修改 Kacha 的 `./desktop` 编译 | 基线本身通过；本研究只额外编译了独立探针 | 只因两个根包协议符号失败 |
| 临时改子包 `protocol` 后 `go test ./desktop` | 未重复改 v0 | 全部通过 |
| 数据根默认/迁移/回退 | 通过 | 通过 |
| 常规短路径同版/跨版锁、退出再启动 | 全部通过 | 全部通过 |
| 打包 identifier 注入后的跨版互斥 | 4/4 通过 | 与对应组合 4/4 通过 |
| 窗口回调与外部 Win32 前台标题 | 4/4 组合通过 | 4/4 组合通过 |
| Go handler 中文、空格、Range、OPTIONS、CORS、换根 | 全部通过 | 全部通过 |
| 真实 WebView2 图片 alpha、视频 Range、播放、seek、恢复、JPEG 截帧、换根 | 全部通过 | 全部通过 |

没有运行全仓 `python packaging\verify.py`、真实 NSIS 构建/安装、跨机器或外部软件剪贴板互操作；本报告也不把这些标成已通过。

## 6. 仍需真机验收的事项与建议条件

以下操作应在专用测试账户或测试虚拟机、已解锁交互会话中进行，使用合成图片和临时文本，不用用户的真实内容：

1. **长路径与命名互斥策略**：先决定产品是否承诺长 `TEMP` 下也单实例。若承诺，先在过渡版和新版同时加入相同的 Kacha 级锁，再重跑四组跨版矩阵；若不承诺，记录已知环境限制，并考虑在诊断包记录 MyGo 的 `runs without the single instance lock` 日志。
2. **真实打包产物**：用 MyGo CLI/NSIS 对过渡版和 beta.15 过渡候选各做一次真实安装到隔离测试机器，核对 identifier 编译进二进制、`App.Name()` 不变、先旧后新、先新后旧和回退顺序。研究探针只做了 `ldflags` identifier 注入，没有执行安装器。
3. **剪贴板外部互操作**：
   - 用受控测试进程占用剪贴板超过 1 秒，再松开，分别验证 `WriteImage`、`WriteImageWithFile` 和 `WriteText` 的 busy/failed 分类、重试后恢复；确认错误里仍能被 Kacha 识别。
   - 带 alpha 的 PNG 在本应用、画图/照片应用、浏览器和 Explorer 之间往返，检查 alpha、透明像素是否被黑底化以及文件粘贴是否被误当图片。
   - 中文、多行 LF、CRLF、行尾空行和尾随换行在 Kacha、记事本、Office/浏览器之间核对，外部内容不能被旧 Kacha 内存标记误判。
4. **真实文件对话框**：人工测试目录选择、库/This PC 等非普通目录、取消、多选图片、保存目标已存在、网络路径/WSL 路径；新建文件夹能力按 Windows 对话框实际 UI 验收，不依赖 `CreateDirectories` 字段。
5. **大视频与异常恢复**：本次视频只有 3,052 字节，未覆盖大于 4 MiB 的多次 Range 流、拖动进度条后的多段请求、长时间播放和磁盘中断。另需测试 >4 MiB MP4/WebM、视频解码失败后的恢复、迁移后跨盘重启、目标盘脱机回退，以及封面提取后视频文件句柄确实释放（能改名/覆盖/删除测试文件）。
6. **数据根与任务恢复**：跨版进程直接读写同一画板和媒体只证明路径与读取连续，不证明写并发安全。确保单实例后再做旧版写入、正常关闭、新版读取并补封面/恢复续查；不要用多开数据根的方式模拟升级。

## 7. 可复现步骤

下面给出核心探针和运行参数。临时目录名使用 `.scratch/mygo-rt302-repro`，不要指向真实 `%AppData%\Kacha`。

### 7.1 准备两版源码与依赖缓存

在基线 `2c2e56c` 的专用工作树执行（PowerShell）：

```powershell
$ErrorActionPreference = 'Stop'
$env:GOMAXPROCS = '2'
$repro = Join-Path (Get-Location) '.scratch/mygo-rt302-repro'
New-Item -ItemType Directory -Force -Path "$repro/gomod","$repro/gocache","$repro/gotmp" | Out-Null
$env:GOMODCACHE = Join-Path $repro 'gomod'
$env:GOCACHE = Join-Path $repro 'gocache'
$env:GOTMPDIR = Join-Path $repro 'gotmp'
go mod download -json github.com/egoist/mygo@v0.11.1
go mod download -json github.com/egoist/mygo@v1.0.0-beta.15
```

核对 JSON 中的 `Origin.Hash` 分别等于文首两个 commit。创建两个替代 mod 文件（源码编译时 `-modfile` 用空格传值）：

`.scratch/mygo-rt302-repro/v011.go.mod`：

```go
module github.com/qinyuanj/kacha

go 1.27.3

require github.com/egoist/mygo v0.11.1
```

`.scratch/mygo-rt302-repro/beta15.go.mod` 只把版本换成 `v1.0.0-beta.15`。不要把替代 mod 文件放成默认 `go.mod`，也不要让真实桌面构建读到它们。

### 7.2 数据根与无窗口单实例探针

在 `desktop/cmd/rtprobe/main.go` 临时放入下面程序（结束后删除整个 `desktop/cmd/rtprobe`）：

```go
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/egoist/mygo"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func main() {
	mode := flag.String("mode", "path", "path, hold, second")
	name := flag.String("name", "KachaRuntimeProbe302", "application name")
	base := flag.String("base", ".", "marker base directory")
	duration := flag.Duration("duration", time.Second, "hold duration")
	flag.Parse()
	mygo.App.SetName(*name)
	userData, err := mygo.App.Path(mygo.PathUserData)
	if err != nil { panic(err) }
	root, err := dataroot.Resolve(dataroot.StatePath(userData), filepath.Join(userData, "data"))
	if err != nil { panic(err) }
	first, _ := json.Marshal(map[string]string{"userData": userData, "root": root})
	fmt.Println(string(first))
	if *mode == "path" { return }
	acquired := mygo.App.RequestSingleInstanceLock()
	result, _ := json.Marshal(map[string]any{"acquired": acquired, "forwarded": !acquired})
	fmt.Println(string(result))
	switch *mode {
	case "hold":
		if acquired { time.Sleep(*duration) }
	case "second":
		if acquired { os.Exit(3) }
	default:
		panic("unknown mode")
	}
}
```

构建两版：

```powershell
go build -mod=mod -modfile .scratch/mygo-rt302-repro/v011.go.mod -o .scratch/mygo-rt302-repro/probe-v011.exe ./desktop/cmd/rtprobe
go build -mod=mod -modfile .scratch/mygo-rt302-repro/beta15.go.mod -o .scratch/mygo-rt302-repro/probe-beta15.exe ./desktop/cmd/rtprobe
```

要复现打包 key，再给两个 `go build` 都加同一个参数：

```powershell
go build -mod=mod -modfile .scratch/mygo-rt302-repro/v011.go.mod '-ldflags=-X github.com/egoist/mygo.packageIdentifier=app.kacha.desktop' -o .scratch/mygo-rt302-repro/probe-id-v011.exe ./desktop/cmd/rtprobe
go build -mod=mod -modfile .scratch/mygo-rt302-repro/beta15.go.mod '-ldflags=-X github.com/egoist/mygo.packageIdentifier=app.kacha.desktop' -o .scratch/mygo-rt302-repro/probe-id-beta15.exe ./desktop/cmd/rtprobe
```

数据根复现：

1. 对每轮测试新建独立的 `APPDATA`、`LOCALAPPDATA`、`TEMP`、`TMP` 目录，并把进程当前环境变量指向它们。
2. 用 `-name Kacha -mode path` 先后运行 `probe-v011.exe` 和 `probe-beta15.exe`；检查两者首行 JSON 的 `userData` 和 `root` 完全相同，且 `shell-state.json` 在 `<userData>` 下。
3. 在 `<userData>\shell-state.json` 写 `{"root":"<迁移根>","previous":"<默认根>"}`，迁移根放在实验目录并含中文/空格；分别用两版 `-mode path` 读取，应都返回迁移根。
4. 把 `root` 改成不存在的实验子目录，`previous` 保持存在的默认根；运行 beta.15 应返回默认根，文件中的 `previous` 随后为空。不要把这个步骤指向真实根。

短路径互斥复现：

1. 检查一个未使用的盘符（本研究用 `X:`），执行 `subst X: <当前工作树>`；结束必须执行 `subst X: /d`。把测试进程 `APPDATA` 等指向 `X:\.scratch\...`，避免研究路径本身超过 100 字节。
2. 用 `Start-Process` 启动第一版 `-mode hold -duration 1800ms`；确认其输出出现 `"acquired":true` 后，在前台运行第二版 `-mode second`。
3. 第二版退出码应为 `0` 且输出 `"forwarded":true`，不应出现退出码 `3`。依次跑四种 `(first, second)` 组合。
4. 用较长生命周期和真实窗口复现时，把 `hold` 换成 `App.WhenReady` 中创建 `mygo.NewWindow`，并按 Kacha 的 `OnSecondInstance` 调 `Restore/Show/Focus`。第二实例运行后调用 user32 `GetForegroundWindow` 和 `GetWindowTextW`，验证第一实例窗口标题在前台；不能只看两个布尔值。
5. 退出再启动：让第一版正常结束后再启动第二版 `-mode hold -duration 200ms`，后者也应取得锁。四种组合各跑一次。

长路径风险复现：不做 `subst`，把 `TEMP`、`TMP` 指向完整路径超过 100 字节（且没有可用短路径）的实验目录。beta.15 应打印 `runs without the single instance lock`；`-mode second` 会返回 `acquired:true` 并以退出码 `3` 结束。对比同环境 v0.11.1 选择的 `/tmp` 锁路径，可看到跨版互斥失配。测试后删除该实验目录中由测试创建的 `.lock` 文件，不删除既有 `/tmp` 或其他用户文件。

### 7.3 Go handler 与真实 WebView2 媒体复现

1. 准备两个根 `root-a`、`root-b`：
   - 把 `desktop/internal/clipboard/testdata/alpha.png` 复制为 `root-a/目录 空/图 片.png`。
   - 在 `go mod download` 得到的 beta.15 源码目录中找到 `ui/video/testdata/rgb.mp4`，复制为 `root-a/media space/rgb.mp4`（本研究用字节大小为 3,052）。
   - `root-a/probe.txt` 写 `root-a\n`，`root-b/probe.txt` 写 `root-b\n`。
2. 用 Kacha `assetProtocolHandler` 的同一逻辑包装文件服务：设置 `Access-Control-Allow-Origin: *`，暴露 `Accept-Ranges, Content-Length, Content-Range, Content-Type`；OPTIONS 返回 204；其他请求交给当前根上的 `FileServer(os.DirFS(roots.Current()))`。
   - v0 用 `mygo.Protocol.Handle` / `mygo.FileServer`。
   - beta.15 用 `protocol.Handle` / `protocol.FileServer`。
3. 直接以 `httptest.NewRequest` 请求 `http://kacha.localhost/...`，按上表核对状态码、`Content-Type`、`Content-Range`、字节数和 CORS；随后 `roots.Switch(root-b)` 再请求 `/probe.txt`。
4. 在真实 `mygo` 窗口中同样注册 `kacha` scheme，`mygo.SetFrontend(os.DirFS(<仅含简单 index.html 的目录>))`，创建 `WindowOptions{URL:"/", Title:<独立标题>}`。等首次页面加载完成后再执行 `win.Page().EvalContext`，不要在与首次导航竞争时立刻 Eval。核心 JS 顺序为：

```javascript
// 在 Page.Eval 中作为 async 函数体执行；URLs 用与上文一致的 percent-encoding。
const imageURL = "http://kacha.localhost/%E7%9B%AE%E5%BD%95%20%E7%A9%BA/%E5%9B%BE%20%E7%89%87.png";
const videoURL = "http://kacha.localhost/media%20space/rgb.mp4";
const range = await fetch(imageURL, { headers: { Range: "bytes=0-15" } });
const image = new Image();
image.crossOrigin = "anonymous";
image.src = imageURL;
await image.decode();
const canvas = document.createElement("canvas");
canvas.width = image.naturalWidth;
canvas.height = image.naturalHeight;
const ctx = canvas.getContext("2d");
ctx.drawImage(image, 0, 0);
const transparentPixel = Array.from(ctx.getImageData(32, 0, 1, 1).data);
const video = document.createElement("video");
video.crossOrigin = "anonymous";
video.muted = true;
video.preload = "auto";
video.src = videoURL;
document.body.appendChild(video);
await new Promise((ok, bad) => { video.onloadeddata = ok; video.onerror = bad; });
await video.play();
video.pause();
await new Promise((ok, bad) => { video.onseeked = ok; video.onerror = bad; video.currentTime = 0.1; });
canvas.width = video.videoWidth;
canvas.height = video.videoHeight;
ctx.drawImage(video, 0, 0);
const blob = await new Promise((ok) => canvas.toBlob(ok, "image/jpeg", 0.85));
return { rangeStatus: range.status, contentRange: range.headers.get("content-range"),
  transparentPixel, duration: video.duration, width: video.videoWidth, height: video.videoHeight,
  jpegSize: blob.size };
```

随后在 Go 中 `roots.Switch(root-b)`，再用 `EvalContext` 执行 `fetch("http://kacha.localhost/probe.txt?root=b", {cache:"no-store"}).then(r => r.text())`，应返回 `root-b`。结束测试时关闭窗口并调用 `App.Quit`，再用删除临时目录的方式清理；若 Windows 报文件占用，先确认所有测试 `msedgewebview2`/探针进程已经退出，不要直接强制删除任何非实验目录。

### 7.4 不触碰剪贴板的契约测试和编译验证

```powershell
go test -mod=mod -modfile .scratch/mygo-rt302-repro/v011.go.mod ./desktop/internal/clipboard ./desktop/internal/dataroot ./desktop/internal/moveroot ./desktop/internal/storage ./desktop/internal/shellapp
go test -mod=mod -modfile .scratch/mygo-rt302-repro/beta15.go.mod ./desktop/internal/clipboard ./desktop/internal/dataroot ./desktop/internal/moveroot ./desktop/internal/storage ./desktop/internal/shellapp
```

验证最小协议适配时，临时修改 `desktop/wiring.go` 的两处调用为 `protocol.FileServer` 和 `protocol.Handle` 并导入子包，运行：

```powershell
go test -mod=mod -modfile .scratch/mygo-rt302-repro/beta15.go.mod ./desktop
```

复现完用 `apply_patch` 恢复 `desktop/wiring.go`、删除临时探针与 `.scratch/mygo-rt302-repro`，并以 `git status --short` 确认只剩预期改动。验证前先读 `packaging/README.md`，不要在输出目录带 Low 完整性标签时强行写临时文件。
