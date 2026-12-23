# PR CI 分层验证计划（#291）

本文说明 Kacha PR CI 的变更判定器（`packaging/ci_plan.py`）与 `.github/workflows/pr-verification.yml` 的路径规则、任务组含义、手工全量方法和两阶段接口。历史真实 PR 样本复核见 [CI_PLAN_SAMPLES.md](CI_PLAN_SAMPLES.md)。

## 1. 两阶段边界

| 项目 | 第一阶段（本文与当前 PR） | 第二阶段（后续独立 PR，需验收通过才合入） |
|---|---|---|
| 变更判定器 `packaging/ci_plan.py` | 落地完整路径规则、计划 JSON、文本日志与 `GITHUB_OUTPUT` 输出 | 不变（或仅按第一阶段暴露的问题修正规则） |
| `PR Verify`（非 Draft `pull_request`） | **只报告建议计划**，实际仍运行完整 `verify.py` 和浏览器 E2E | `mode` 自动分档：按建议任务组选择步骤与工具安装，同时报告计划 |
| `workflow_dispatch` 手工入口 | 接受 `base_ref` 和 `mode=auto/full`，**只报告对应计划，仍执行全量** | `mode=auto` 执行显式选中任务组；`mode=full` 强制全量 |
| `main` push 全量审计 | 未新增（保持 `pull_request` 与 `workflow_dispatch`） | 新增 `push` 到 `main` 触发，强制全量审计 |
| `packaging/verify.py` | **不改行为、不加任务参数**：不传任务参数时永远是原完整命令清单、顺序与双链并发 | 增加任务选择参数、按任务条件预检/安装、`docs` 进程内预检与独立汇总状态 |
| 本机默认 `python packaging/verify.py` | 全量（完全不变） | 全量（不传任务选择参数时完全不变） |
| 变异测试 | 永不启用（ADR 0020；`--mutate` 会打崩本机，本工单与 CI 均禁止） | 永不启用 |

第一阶段的目的是在**不改变任何合并门禁强度**的前提下，让真实 PR 日志与 Job Summary 暴露建议计划，和人工核对及历史样本比对，验证路径分类是否完备。

## 2. 模式与六个任务组

计划模式（`mode`）只有三种：

- `docs`：所有改动路径都是纯文档，没有命中任何全量/未知规则。
- `tiered`（分档）：改动路径未命中任何全量/未知规则，模式按各路径贡献的任务组取并集（非纯 `docs`）。注意：`tiered` 由**判定依据**决定；如果并集恰好覆盖了全部六个任务组（见历史样本或单测 `test_mode_values_and_tiered_full_union_semantics`），模式仍是 `tiered`，不是 `full`。
- `full`（全量）：命中任意全量规则、未知路径/未识别文件类型、空 diff，或手工指定 `mode=full`。此时六个任务组全部选中，其他分档贡献被覆盖。

任务组只有六类，按固定顺序排序与去重（`TASK_ORDER`）：

1. `docs` — 文档门禁：`verify.py` 的 `preflight`（Windows 输出目录 Low 完整性标签检查）与 `documentation_preflight`（`mygo.config.ts` 唯一版本 vs `docs/release/changelog.md`、ADR 0027、`GLOSSARY.md`、`README.md` 与 token 边界契约）。**不要求安装前端依赖**。文档任务始终选中。
2. `frontend` — 前端：`npm --prefix client run typecheck`、`npm --prefix client run lint:dead`、全量 Vitest（带 LCOV 覆盖率，`client/target/coverage`）、`packaging/quality.py --use-existing-coverage`（CRAP + DRY 改动范围门禁，复用前一步 LCOV，不单独重跑覆盖率单测，不带 `--mutate`）。
3. `backend` — 后端：`go test ./...` 与 `go test -race ./desktop/internal/diagnostics/...`（诊断包 race 继续按 C 工具链真实可用性执行或明确报告未运行）。
4. `packaging` — 打包：`python -m unittest discover -s packaging/tests`（完整套件，发布、签名、版本、安装器四类契约不拆出、不删减）。
5. `build` — 构建：`python packaging/build_desktop.py --debug --skip-install`（debug 构建，嵌入 Vite 产物，不跑 release/签名/安装器构建）。
6. `e2e` — 浏览器 E2E：`npm --prefix client run e2e`（Playwright 配置只启动 Vite 与 Chromium，不是桌面 Go 服务的真机 E2E；因此纯桌面 Go 分档不自动选它）。

各路径类别贡献的任务组（`docs` 始终包含在分档结果里）：

| 路径类别 | 贡献任务组（并集去重前） | 对应任务组列表 |
|---|---|---|
| 文档 | `docs` | `docs` |
| 前端包 | `frontend`, `build`, `e2e`（外加始终选中的 `docs`） | `docs, frontend, build, e2e` |
| 桌面 Go | `backend`, `build`（外加 `docs`） | `docs, backend, build` |
| 打包脚本 | `packaging`, `build`（外加 `docs`） | `docs, packaging, build` |
| 全量 / 未知回退 | 全部六组 | `docs, frontend, backend, packaging, build, e2e` |

## 3. 路径规则（唯一来源在 `ci_plan.py`）

判定算法：**先对每个分类路径应用全量规则；有任一全量/未知命中（或空 diff、`mode=full`）则整份 `full`；否则对其余路径贡献的任务组取并集。**

路径与文件模式输入来自 `git -c core.quotepath=false diff --raw -z -M --ignore-submodules=none --no-ext-diff --no-textconv <merge_base> <head_sha> --`（每条记录形如 `:<src_mode> <dst_mode> <src_sha> <dst_sha> <status>\0<path>\0[<new_path>\0]`）：

- 用三点语义（`merge-base(base, head)` 到 `head`），基线分支在分叉后新增的无关提交不会混入 PR 改动。
- `-z`（NUL 分隔）加 `core.quotepath=false`：含空格、中文等非 ASCII 的路径不会被加引号或八进制转义，也不会在空格处截断。
- 不按磁盘文件是否存在过滤：已删除（`D`）的文件照常参与分类。
- 重命名（`R*`，同时兼容 `C*`）：旧路径与新路径**各自独立分类**，JSON `entries` 分别给出 `path_role: "old" | "new"` 与 `other_path`（对端路径）。旧路径未知或新路径未知都会触发全量；跨类重命名把新旧两类任务都并入候选并集。
- **文件类型与非普通文件（高于路径规则）**：凡状态为 `T`（类型变化，`rule = type_change`），或任一侧 mode 不在普通文件集合 `{'000000', '100644', '100755'}` 内（`120000` 符号链接、`160000` 子模块/gitlink 及其他非普通模式，`rule = non_regular_file`；`000000` 仅允许出现在新增/删除的空侧），无论路径看似 `.md` 文档还是 `client/src` 源码，都**整份计划强制回退 `full`**。普通权限位变化 `100644 ↔ 100755`（状态仍为 `M`）不属于非普通文件，正常走分档。每条 `entries` 都记录 `src_mode` 与 `dst_mode`。
- **`--ignore-submodules=none` 防配置吞掉子模块变更**：仓库本地 `git config diff.ignoreSubmodules all` 或 `.gitmodules` 的 `ignore = all` 会让默认 `git diff` 把 gitlink（`160000`）指针变更隐藏起来；显式传 `--ignore-submodules=none` 后 `sub/mod` 的 `160000→160000`（状态 `M`）仍会出现在 `--raw` 输出中并命中 `non_regular_file` 全量回退。
- **引用解析防同名 tag 劫持**：`ci_plan.py` 不直接用用户输入的引用名做通用 `git rev-parse <ref>^{commit}`（git 默认 `refs/tags/` 优先于 `refs/heads/`，连 7–39 位短十六进制字符串都会被同名本地 tag 劫持）。解析顺序：
  - **7–40 位十六进制字符串（不分大小写）**：一律走只匹配对象库 OID 的 `git rev-parse --disambiguate=<lowerHex>`，要求**恰好唯一匹配 1 个** 40 位 OID，且 `git cat-file -t <oid>` 为 `commit`（不是 tag 对象）；匹配 0 个、匹配多个（歧义）或对象类型不是 `commit`（如 blob/tree/tag）均明确失败（退出码 `2`），绝不查 tag。因此本地存在 `tag <短SHA>` 指向其他 commit 也不会劫持结果。
  - `refs/...`：按完整 ref 解析；`origin/<b>`：解析为 `refs/remotes/origin/<b>`。
  - 其他裸名 `<b>`：依次尝试 `refs/heads/<b>`、`refs/remotes/<b>`、`refs/tags/<b>`（分支优先于 tag，且只把完整 refs 路径传给 `rev-parse`）。

### 3.1 第一步：全量回退规则（顺序即优先级，命中即返回）

| 规则标识 `rule` | 匹配路径 | 原因说明 |
|---|---|---|
| `shared_contract` | `contracts/**`、`client/fixtures/**`，以及反馈/脱敏跨语言同步文件 `client/src/core/feedback.ts`、`desktop/internal/feedbackservice/feedbackservice.go`、`client/src/ui/redaction.parity.test.ts`、`desktop/internal/redaction/parity_test.go` | 共享契约、跨语言测试夹具与反馈跨语言同步文件（前两类契约 JSON 被 TS/Go/Python 共同读取；`client/fixtures/` 被 Go 测试读取；上述 4 个反馈同步文件被 `packaging/tests/test_feedback_contract_sync.py` 跨语言断言直接读取，纯前端或纯 Go 分档不含 `packaging` 套件，故按已知共享契约回退全量） |
| `release_docs` | `docs/release/**` | 发布文档目录（`changelog.md` 被 `ChangelogDialog.tsx` `?raw` import、`changelog-sources.md` 被 `changelog.test.ts` 读取，并被构建与文档门禁检查；同目录验收文档按目录保守回退） |
| `product_config` | `mygo.config.ts`、`installer/**`、`resources/**` | 产品构建/唯一版本配置（MyGo CLI 与版本门禁读取）、NSIS 安装器钩子（`test_installer_include.py` 交叉检查）、打包图标与运行时资源 |
| `quality_config` | `uml-quality.json`、`examples/kacha.policy.edn`、`client/` 根下名称含 `.knip.` 的 `*.config.*`（如 `client/knip.config.ts`） | 质量门禁范围/阈值配置、死代码检查配置、UML 架构策略配置 |
| `dependency_manifest` | `go.mod`、`go.sum`、`go.work`、`go.work.sum`、`client/package.json`、`client/package-lock.json` | 依赖清单与模块声明（`go.mod` 还钉住 `tool mygo` 版本） |
| `ci_config` | `.github/**`、`.githooks/**` | CI workflow 与 Git 钩子配置（US 13） |
| `verifier_self` | `packaging/verify.py`、`packaging/tests/test_verify.py`、`packaging/quality.py`、`packaging/tests/test_quality.py`、`packaging/ci_plan.py`、`packaging/tests/test_ci_plan.py` | 验证器、质量门禁、变更判定器自身及其直接单测（US 13） |
| `shared_config` | `.gitattributes`、`.gitignore`、`client/.gitignore`、`client/tsconfig.json`、`client/` 根下其他 `*.config.*`（如 `vite.config.ts`、`playwright*.config.ts`） | 仓库级行尾/忽略规则与前端编译/构建/E2E 共享配置 |
| `release_tooling` | `tools/**` | 发布/签名跨层工具（`tools/signrelease` 既在 `go test ./...` 包集合内，又被 `packaging/tests/test_release_repo.py` 与 `updateservice` 测试读取） |

### 3.2 第二步：分档路径规则（仅对未命中全量规则的路径）

| 类别 `category` / `rule` | 匹配路径（需匹配后缀） | 任务组 |
|---|---|---|
| `docs` / `docs` | `AGENTS.md`、`CODING_STANDARDS.md`、`GLOSSARY.md`、`README.md`；`docs/**/*.md`（不含 `docs/release/`，**包含 `docs/contracts/*.md`**——经 spec 复审全仓 grep 证实未被任何代码/测试读取，按 US 1 属纯文档）；`packaging/*.md`（直接位于 `packaging/` 下的一层 `.md`） | `docs` |
| `frontend` / `frontend_source` | `client/src/**`，后缀为 `.ts`、`.tsx`、`.css`、`.json`、`.md` | `docs, frontend, build, e2e` |
| `frontend` / `frontend_e2e` | `client/e2e/**`，后缀为 `.ts`、`.tsx`、`.html`（`client/tsconfig.json` 的 `include` 含 `e2e`，故 E2E 改动也需 `typecheck`） | `docs, frontend, build, e2e` |
| `frontend` / `frontend_entry_html` | `client/index.html`、`client/e2e.html` | `docs, frontend, build, e2e` |
| `backend` / `desktop_go` | `desktop/` 下后缀为 `.go` 的路径，或 `desktop/**/testdata/**` 下的测试数据 | `docs, backend, build` |
| `packaging` / `packaging_script` | `packaging/` 下后缀为 `.py` 的路径（不含 3.1 中 6 个 `verifier_self` 路径） | `docs, packaging, build` |

### 3.3 未知回退（`category = unknown`）

- `unknown_path`：以上规则均未匹配的任意路径（如根目录 `CONTEXT.md`、`scripts/foo.sh`、已删除的根外未知路径等）。
- `unknown_file_type`：落在已知目录但后缀/位置不在允许集合内的新文件类型，例如 `client/src/logo.svg`、`client/e2e/data/x.png`、`desktop/internal/updateservice/publisher_key.txt`、`packaging/helper.sh`。

两者都使整份计划进入 `full`（六个任务组全选）。

### 3.4 文件类型与 mode 回退（优先于 3.2/3.3 路径分类）

- `type_change`：`status` 以 `T` 开头（例如 `100644 → 120000` 普通文件改符号链接、`120000 → 100644` 符号链接改回普通文件、`160000 ↔ 100644` 子模块与普通文件互改）。
- `non_regular_file`：`src_mode` 或 `dst_mode` 不在 `{000000, 100644, 100755}` 中（即使状态是 `A` 或 `M`，例如新增 `docs/a.md` 符号链接或修改子模块 gitlink 指针）。

以上都返回 `category = "full"`，使整份计划进入 `full`。

## 4. 已识别的跨层耦合与残余风险（第一阶段如实暴露）

路径所有权假设是工单明确指出的最脆弱假设。代码审计确认：把下面路径归为「共享」并全量回退是必要的，而剩余几处跨层读取仍需第二阶段与 owner 知晓：

1. **已用全量规则封住的跨层耦合**：
   - `contracts/*.json` ↔ TS（`board.ts`、`archive.ts`、`redaction.parity.test.ts`、`taskDir.parity.test.ts`）+ Go（`redaction/parity_test.go`、`taskref/parity_test.go`）+ Python（`test_feedback_contract_sync.py`）。
   - `docs/release/changelog*.md` ↔ 前端 bundle（`?raw`）+ `changelog.test.ts` + `verify.py` 文档门禁 + `build_desktop.py` 构建门禁。
   - `client/fixtures/packs/*.ugcpack` ↔ Go `packimport/fixtures_test.go`。
   - `tools/signrelease/main.go` ↔ `go test ./...` + `test_release_repo.py`。
   - **反馈/脱敏跨语言同步文件（已按已知契约纳入 `shared_contract` 全量）**：`test_feedback_contract_sync.py` 读取的 `client/src/core/feedback.ts`、`desktop/internal/feedbackservice/feedbackservice.go` 以及其断言检查的两端 parity 测试文件 `client/src/ui/redaction.parity.test.ts`、`desktop/internal/redaction/parity_test.go` 均已回退 `full`，因此反馈常量（截图上限、分类码、失败文案、token scope 权限说明）不会漏跑跨语言同步断言。
2. **已知残余跨层读取（低概率，如实记录供第二阶段矩阵与评审评估）**：
   - `packaging/tests/test_release_repo.py` 读取 `desktop/internal/updateservice/service.go` 的 `OwnerRepo`（另两处声明 `publish_release.py` 在 `packaging` 内、`tools/signrelease/main.go` 已全量回退）与 `test_installer_include.py` 读取同文件的 `relaunchFlag`（`installer.nsh` 与 `mygo.config.ts` 已全量回退）。单独修改 `service.go` 这两个字符串属于纯 Go 分档（不含 `packaging`），概率低但理论存在。
   - 非普通文件（symlink/submodule）与类型变化 `T` 已通过 `--raw -z` 全部强制回退 `full`（例如历史 #259 那种 `client/node_modules` symlink 一旦重新出现也会命中 `non_regular_file` 全量）。
3. **合并后全量审计是兜底而非合并前拦截**：第二阶段会加入 `main` push 全量审计。若未来要求每个合并提交在合并前必须通过全量，正确机制是 GitHub merge queue，而不是无限扩张路径猜测规则。

## 5. 变更判定器公开接口

### 5.1 命令行

```bash
# 默认输出人类可读文本（模式、基线、merge-base、六组选中矩阵、命中原因）
python packaging/ci_plan.py --base origin/main

# 机器可读 JSON
python packaging/ci_plan.py --base origin/main --head HEAD --format json

# 手工强制全量计划（仍校验基线、历史与 merge-base）
python packaging/ci_plan.py --base <分支|标签|SHA> --mode full

# GitHub Actions：向 $GITHUB_OUTPUT 追加结构化输出
python packaging/ci_plan.py --base "$PLAN_BASE" --mode "$PLAN_MODE" --github-output
```

参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--base` | 必填 | 比较基线引用（分支、`origin/<分支>`、`refs/...`、标签或 commit SHA），按防 tag 劫持顺序解析为 40 位 commit SHA |
| `--head` | `HEAD` | 比较终点引用（分支、标签或 commit SHA） |
| `--mode` | `auto` | `auto` 按路径规则计算；`full` 强制全量计划 |
| `--repo` | `.` | Git 仓库目录（通常在仓库根直接运行，测试也直接以 cwd 运行） |
| `--format` | `text` | `text` 或 `json`（JSON 写到 stdout） |
| `--github-output` | 关闭 | 开启后把计划追加写入环境变量 `GITHUB_OUTPUT` 指向的文件；变量未设置则报错退出 |

退出码与失败语义（US 17）：

- 成功生成计划返回 `0`。
- 以下情况一律返回非零（`2`），stderr 写明原因，stdout 不输出伪计划，`GITHUB_OUTPUT` 不写入任何计划内容：
  - `--base` 或 `--head` 不存在、不是 commit、以 `-` 开头或含空白；
  - 仓库是浅克隆（`git rev-parse --is-shallow-repository` 为 `true`——即使基线与 head 都在浅层里，graft 边界也可能截断真实 merge-base）；
  - `base` 与 `head` 无共同祖先或 `git merge-base` 失败（多 merge-base 的 criss-cross 情形取首行，与 `quality.py` 行为一致）；
  - 目录不存在/不是 Git 仓库、PATH 中找不到 `git` 或其他 `git diff`/`git rev-parse` 失败；
  - `--github-output` 开启但 `GITHUB_OUTPUT` 未设置或文件不可写。

### 5.2 JSON 结构（`--format json`）

- `mode`：`"docs" | "tiered" | "full"`；`requested_mode`：`"auto" | "full"`。
- `tasks`：按 `docs, frontend, backend, packaging, build, e2e` 顺序排序且无重复的任务组 ID 数组。
- `summary`：一句话模式判定说明；`reasons`：字符串列表（首条即 `summary`，随后列出所有分类路径或触发回退的具体原因，包含原始路径与状态码）。
- `base` / `head`：传入引用原样；`base_sha` / `head_sha` / `merge_base`：40 位小写十六进制 SHA。
- `entries`：每个被分类路径一项；重命名拆成两项。字段：`status`（如 `M`、`D`、`T`、`R062`）、`src_mode`、`dst_mode`（6 位八进制 git 模式，如 `100644`、`120000`、`160000`）、`path`、`path_role`（`"old"`、`"new"` 或 `null`）、`other_path`（重命名对端或 `null`）、`category`、`rule`、`tasks`、`reason`。

### 5.3 `GITHUB_OUTPUT` 输出键

只写入受控枚举、SHA 与布尔字符串（不写文件路径或原因文本，杜绝换行注入，写入模式为追加）：

- `mode`（`docs` / `tiered` / `full`）、`requested_mode`（`auto` / `full`）
- `tasks`（逗号分隔，如 `docs,backend,build`）
- `merge_base`、`base_sha`、`head_sha`
- 六个任务布尔量（字符串 `'true'` / `'false'`）：`task_docs`、`task_frontend`、`task_backend`、`task_packaging`、`task_build`、`task_e2e`

### 5.4 Python 任务命令映射

`ci_plan.TASK_ORDER`、`ci_plan.TASK_DESCRIPTIONS`、`ci_plan.E2E_COMMAND` 与 `ci_plan.commands_for_tasks(tasks, base=None)` 提供任务组到命令的单一映射（复用 `verify.py` 的 `TYPECHECK`、`LINT_DEAD`、`CLIENT_TEST`、`QUALITY`、`GO_TEST`、`RACE`、`PACKAGING_TESTS`、`DEBUG_BUILD` 常量，不复制命令字符串）：

- `docs` 对应的子进程命令列表为空 `[]`，因为 `docs` 由 `verify.py` 进程内执行 `preflight` + `documentation_preflight`。
- 其他组按 `TASK_ORDER` 展开、按命令元组去重；`frontend` 始终保证 `CLIENT_TEST` 在 `QUALITY` 之前，`base` 非空时给 `QUALITY` 追加 `["--base", base]`。任何参数组合都不会产生 `--mutate`。
- 传入未知任务组名抛 `ValueError`，不静默忽略拼写错误。
- `ci_plan.py` **顶层不 import `verify`**（只在函数内部延迟导入），因此第二阶段 `verify.py` 可以在顶层安全 `import ci_plan` 而不产生循环导入。

## 6. Workflow 行为、缓存与手工全量入口

`.github/workflows/pr-verification.yml` 第一阶段保持以下契约不变：

- 唯一工作流 `PR Verification`、唯一 job、固定 check 名称 **`PR Verify`**，仍为 `windows-latest`、超时 60 分钟、`permissions: contents: read`（US 20、31）。
- 非 Draft `pull_request`（`opened, synchronize, reopened, ready_for_review, edited`）才触发；Draft PR 继续不运行（US 24）。
- `pull_request` 并发组仍是 `pr-verify-<PR 编号>` 且 `cancel-in-progress: true`（同 PR 新提交取消旧运行，US 25）。
- `workflow_dispatch` 并发组为 `pr-verify-<run_id>` 且 `cancel-in-progress: false`：每次手工运行独立成组、永不互相取消，保证第二阶段五组交替性能对照与矩阵运行不会被自己的前一次运行杀掉。
- `actions/checkout` 固定原 commit SHA（`fetch-depth: 0`），`setup-node`（npm 缓存）、`setup-go`（Go 缓存）、`setup-python`、质量工具 SHA-512 校验下载、Playwright Chromium 缓存与安装全部保留；不新增任何第三方 Action、外部服务或凭据（US 26、31）。
- 基线解析步骤 `Resolve and fetch explicit base ref`（**防同名 tag 劫持 + 严格检查 fetch 失败**）：
  - 所有 `git fetch` 都显式检查 `$LASTEXITCODE -ne 0` 并立即失败退出；不用 `2>$null` 静默吞掉远端连接/认证错误。
  - PR 事件：严格 fetch `+refs/heads/<base.ref>:refs/remotes/origin/<base.ref>`，得到完整 ref `refs/remotes/origin/<base.ref>`，再 `git rev-parse --verify` 解析为固定 **40 位 commit SHA**。写入 `PLAN_BASE=<40 位 SHA>`、`PLAN_BASE_REF=refs/remotes/origin/<base.ref>`、`PLAN_MODE=auto`。绝不传缩写 `origin/<base>`。
  - `workflow_dispatch`（`PLAN_MODE` 取输入 `mode`）：
    - **裸 7–40 位十六进制字符串（优先级最高，与 `ci_plan.py` 完全一致）**：只要输入整体匹配 `^[0-9a-fA-F]{7,40}$`，**一律**经 `Resolve-HexPrefixCommitSha`（`git rev-parse --disambiguate=<lowerHex>` 只匹配本地对象库 OID，不查任何本地/远端分支或 tag）解析为唯一 commit OID（要求恰好 1 个匹配且 `git cat-file -t <oid>` 为 `commit`，否则 `exit 1`）；因此即使远端存在同名分支/tag 或本地存在同名 tag 指向别的 commit，也不会先走 `ls-remote` 或分支解析。仅当输入为 **40 位完整 SHA** 且本地对象库中尚无匹配对象时，才先严格 `git fetch --no-tags origin <sha>`（fetch 失败立即非零退出）再做 OID 消歧。
    - `origin/<b>` 或 `refs/heads/<b>`（含 `b` 本身为 hex 的显式 `refs/heads/` 写法）：严格 fetch `+refs/heads/<b>:refs/remotes/origin/<b>` → `refs/remotes/origin/<b>`；
    - `refs/tags/<t>`：严格 fetch `+refs/tags/<t>:refs/tags/<t>` → `refs/tags/<t>`（并校验其 peel 到 commit，tag 指向 blob/tree 直接失败）；
    - 其他 `refs/...`：严格 fetch 到独立远端跟踪 ref `refs/remotes/ci-plan-dispatch/base`（避免与当前 checkout 的本地分支同名冲突）；
    - 非纯 hex 裸名 `<name>`：先用 `git ls-remote --exit-code origin refs/heads/<name>` 精确查询远端分支（退出码 `0` 存在、`2` 不存在、**其他退出码视为网络/远端错误立即失败**），分支存在则严格 fetch 分支；分支不存在再同样查询远端 tag `refs/tags/<name>`；全不匹配立即失败，不回退默认分支。
  - 解析出的完整 ref（`PLAN_BASE_REF`）统一经 `git rev-parse --verify` 固化为 40 位 SHA `PLAN_BASE`；后续 `ci_plan.py --base $PLAN_BASE` 与 `python packaging/verify.py --base $PLAN_BASE`（含 `quality.py --base`）**全部接收固定 40 位 SHA**，同名 tag 无法劫持。
- 计划报告步骤（`id: plan`）运行一次 `ci_plan.py --github-output`，打印模式/任务/命中原因并写 Job Summary；之后 `verify.py --base $env:PLAN_BASE`（质量门禁基线仍是实际目标分支的 merge-base，LCOV 复用不变，US 28、29）与 Playwright Chromium E2E **无条件执行**。

### 手工触发与复核方法

注意 GitHub 平台规则：`workflow_dispatch` 只有在包含该触发的 workflow 文件进入**默认分支 `main`** 后才能从 `gh workflow run` 或网页触发。第一阶段合并进 `main` 后即可使用以下命令：

```powershell
# 强制全量复核（显式指定比较基线；第一阶段计划与执行都是全量，第二阶段执行也是全量）
gh workflow run "PR Verification" --repo qinyuanj/kacha --ref <要验证的分支> -f mode=full -f base_ref=main

# 自动模式手工运行（第一阶段只报告自动建议计划并执行全量；第二阶段执行计划选中的任务组）
gh workflow run "PR Verification" --repo qinyuanj/kacha --ref <要验证的分支> -f mode=auto -f base_ref=<分支名|origin/分支|标签|40位commit SHA>
```

第二阶段相对某个固定 commit（例如二阶段基线 commit）验证临时分支时：

```powershell
gh workflow run "PR Verification" --repo qinyuanj/kacha --ref <临时分支> -f mode=auto -f base_ref=<二阶段40位commit SHA>
gh workflow run "PR Verification" --repo qinyuanj/kacha --ref <临时分支> -f mode=full -f base_ref=<二阶段40位commit SHA>
```

`base_ref` 传分支名（如 `main`）时取远端分支最新提交作为起点再求 `merge-base`；传 commit SHA 时直接以该提交与 checkout 的 `HEAD` 求 `merge-base`（若 `base_ref` 本身就是 `HEAD` 的祖先，`merge-base` 即该提交本身）。

## 7. 第二阶段接口契约（交接给第二阶段实现与验收）

第二阶段在同一工作流、同一 job、同一 `PR Verify` check 上启用分档时，按以下已就绪接口对接，不重复发明参数或输出：

1. **输入映射**：
   - `workflow_dispatch`：`mode=auto` → `ci_plan.py --mode auto`；`mode=full` → `ci_plan.py --mode full`（第一阶段 workflow 已按此映射传给 `ci_plan.py` 并写入 `steps.plan.outputs`）。第二阶段只需让执行步骤消费 `steps.plan.outputs`。
   - `pull_request`：`PLAN_MODE=auto`（自动分档，覆盖直接合入 `main` 的 PR）；`PLAN_BASE` 为目标分支 `refs/remotes/origin/<base.ref>` 解析出的 40 位固定 SHA（`PLAN_BASE_REF` 为对应完整 ref）。
   - `push`（第二阶段新增，仅 `branches: [main]`）：强制全量（`ci_plan.py --mode full`，`PLAN_BASE` 取 `github.event.before` 或 `origin/main`；注意 push 事件并发组建议为 `pr-verify-push-main-${{ github.run_id }}` 或固定 `main` 审计组且 `cancel-in-progress: false`，确保每个合并提交都有一次完整审计，不被下一次 push 取消漏审）。
2. **消费计划输出**：
   - 需要条件执行的步骤使用 `if:` 读取布尔字符串输出，例如：
     - `task_frontend == 'true'`：安装 npm 依赖（若未装）、安装质量工具、执行前端步骤；
     - `task_backend == 'true'` 或 `task_build == 'true'`：安装 Go 工具链并跑后端/构建（注意 debug 构建内部会执行前端 `npm run build`，因此 `task_build == 'true'` 也需要 `npm ci` 与 Node 环境！）；
     - `task_e2e == 'true'`：配置 Playwright 缓存、安装 Chromium（`cache-hit != 'true'` 时）、运行 `npm --prefix client run e2e`；
     - `task_docs` 恒为 `true`（`docs` 任务始终选中）。
   - **路径规则不得在 YAML 或 `verify.py` 里再写一份**：所有路径判断只来自 `ci_plan.py` 输出的 `task_*`；命令清单由 `verify.py` 与 `ci_plan.commands_for_tasks` 共用同一来源。建议第二阶段在 `verify.py` 中实现任务选择参数 `--tasks <逗号分隔任务组>`（未传 `--tasks` 时 `commands([])`、`main([])` 与本地双链并发完全不变），并让 `ci_plan.commands_for_tasks` 委托给 `verify` 的同一实现（`ci_plan` 顶层未 import `verify`，无循环依赖），删除重复映射。
   - `docs` 任务在 `verify.py` 中执行 `preflight(ROOT)` 与 `documentation_preflight(ROOT)`；`dependencies_preflight`（前端 `node_modules` 与 lockfile 一致性检查）只在任务涉及前端命令（`frontend`/`build`/`e2e`）时执行——纯文档分档不能因为没装 `client/node_modules` 而报依赖预检失败。同理 `desktop` 纯 Go 分档（`docs, backend, build`）若含 `build`，debug 构建需要前端依赖与 Vite build，故 `npm ci` 与 `dependencies_preflight` 条件要包含 `build`（不要仅按 `frontend` 判断依赖安装，否则 Go 改动会因缺 `node_modules` 在 debug 构建失败！）。
   - 质量门禁 `quality.py --use-existing-coverage` 只能与 `CLIENT_TEST` 一起运行，并继续传 `--base`（基线引用与实际目标分支 merge-base 一致），不可脱离 LCOV 单测单独执行。
3. **汇总状态语义（区分计划裁剪与前置失败）**：
   - 计划未选择的步骤：汇总标 **`未运行（计划未选择）`**，不打印 `通过`，也不计入已执行测试。
   - 前置失败跳过的步骤：继续标 **`未运行（前置失败）`**（现有 `verify.py` 行为），使整体返回非零（退出码 `1`）。
   - 计划未选择本身不使 `verify.py` 失败；前置失败与命令失败继续使 `verify.py` 返回非零。
4. **第二阶段真实验收门槛（未达标不合入自动分档）**：
   - 临时分支矩阵：纯文档、前端、Go、打包、共享文件、未知文件六类改动 × `mode=auto` / `mode=full` 真实手工 workflow run；`auto` 核对每个选中命令有成功日志、未选中工具/测试未运行；`full` 核对完整命令与 E2E 全部执行；`main` push 观察全量审计真实发生。
   - 性能对照：先预热缓存，对**同一提交**交替运行 `auto` 与 `full` 至少五组（使用独立并发组避免互杀），记录 run ID、结论、整 job 耗时、步骤耗时与缓存命中，报告中位数、范围和最长剩余步骤。前端样本中位耗时至少降低 **15%** 且节省幅度超过两侧波动范围（范围重叠则结论为不可证实），才合入 PR 自动分档。
   - 回滚方式：第二阶段自动分档由 workflow 是否把 `steps.plan.outputs.task_*` 传给执行入口控制。若发现路径漏配，回退一个启用 commit（或让 `verify.py` 回到不带 `--tasks` 调用）即恢复全量，无需任何数据迁移或分支保护改名。
