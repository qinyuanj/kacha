# PR CI 分层验证计划（#291）

本文说明 Kacha PR CI 的变更判定器（`packaging/ci_plan.py`）、`.github/workflows/pr-verification.yml` 与 `packaging/verify.py` 的路径规则、任务组含义、第二阶段分档执行语义、手工全量方法和验收/回滚约定。历史真实 PR 样本复核见 [CI_PLAN_SAMPLES.md](CI_PLAN_SAMPLES.md)。

## 1. 两阶段边界

| 项目 | 第一阶段（已合入 #311，`2357acf`） | 第二阶段（本阶段实现；须矩阵与性能验收达标后才合入） |
|---|---|---|
| 变更判定器 `packaging/ci_plan.py` | 落地完整路径规则、计划 JSON、文本日志与 `GITHUB_OUTPUT` 输出 | 路径规则不变；命令映射复用 `verify.TASK_COMMANDS`（无重复清单） |
| `PR Verify`（非 Draft `pull_request`） | 只报告建议计划，实际仍运行完整 `verify.py` 和浏览器 E2E | `PLAN_MODE=auto`：按 `steps.plan.outputs.tasks` / `task_*` 选择工具安装、`verify.py` 命令与浏览器 E2E |
| `workflow_dispatch` 手工入口 | 接受 `base_ref` 和 `mode=auto/full`，只报告对应计划、仍执行全量 | `mode=auto` 按路径分档执行任务与安装；`mode=full` 强制全量执行 |
| `main` push 全量审计 | 无 `push` 触发 | 新增 `push` 到 `main` 触发，强制 `mode=full` 全量审计 |
| `packaging/verify.py` | 不加任务参数 | 新增 `--tasks`；顶层 `import ci_plan` 并定义唯一 `TASK_COMMANDS`；按任务条件预检；汇总区分 `未运行（计划未选择）` 与 `未运行（前置失败）` |
| 本机默认 `python packaging/verify.py` | 全量（完全不变） | 全量（不传 `--tasks` 时预检、顺序、双链并发、汇总与退出码 100% 不变） |
| 变异测试 | 永不启用（ADR 0020；`--mutate` 会打崩本机，本工单与 CI 均禁止） | 永不启用 |

第一阶段在不改变合并门禁强度的前提下用真实 PR 日志和 16 个历史样本验证了路径分类规则；第二阶段启用真正的分档执行，但在真实任务矩阵、同提交交替五组性能对照与双轴复审全部达标前**不合入**，合入后由 `main` push 全量审计兜底。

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
| `shared_contract` | `contracts/**`、`client/fixtures/**`，以及反馈/脱敏跨语言同步文件 `client/src/core/feedback.ts`、`desktop/internal/feedbackservice/feedbackservice.go`、`client/src/ui/redaction.parity.test.ts`、`desktop/internal/redaction/parity_test.go` 和更新服务契约文件 `desktop/internal/updateservice/service.go` | 共享契约、跨语言测试夹具与跨语言同步契约文件（前两类契约 JSON 被 TS/Go/Python 共同读取；`client/fixtures/` 被 Go 测试读取；4 个反馈同步文件被 `packaging/tests/test_feedback_contract_sync.py` 跨语言断言直接读取；`desktop/internal/updateservice/service.go` 中的 `OwnerRepo` 与 `relaunchFlag` 分别被 `packaging/tests/test_release_repo.py` 与 `test_installer_include.py` 跨层读取，该文件按精确路径单独纳入全量。纯前端或纯 Go 分档不含 `packaging` 套件，故按已知共享契约回退全量，不扩大普通 `desktop/**/*.go` 规则） |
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

## 4. 已识别的跨层耦合与残余风险（分档执行仍需关注）

路径所有权假设是工单明确指出的最脆弱假设。代码审计确认：把下面路径归为「共享」并全量回退是必要的，而剩余几处跨层读取仍需第二阶段与 owner 知晓：

1. **已用全量规则封住的跨层耦合**：
   - `contracts/*.json` ↔ TS（`board.ts`、`archive.ts`、`redaction.parity.test.ts`、`taskDir.parity.test.ts`）+ Go（`redaction/parity_test.go`、`taskref/parity_test.go`）+ Python（`test_feedback_contract_sync.py`）。
   - `docs/release/changelog*.md` ↔ 前端 bundle（`?raw`）+ `changelog.test.ts` + `verify.py` 文档门禁 + `build_desktop.py` 构建门禁。
   - `client/fixtures/packs/*.ugcpack` ↔ Go `packimport/fixtures_test.go`。
   - `tools/signrelease/main.go` ↔ `go test ./...` + `test_release_repo.py`。
   - **反馈/脱敏跨语言同步文件（已按已知契约纳入 `shared_contract` 全量）**：`test_feedback_contract_sync.py` 读取的 `client/src/core/feedback.ts`、`desktop/internal/feedbackservice/feedbackservice.go` 以及其断言检查的两端 parity 测试文件 `client/src/ui/redaction.parity.test.ts`、`desktop/internal/redaction/parity_test.go` 均已回退 `full`，因此反馈常量（截图上限、分类码、失败文案、token scope 权限说明）不会漏跑跨语言同步断言。
   - **更新服务发布/安装器契约（已按精确路径纳入 `shared_contract` 全量）**：`packaging/tests/test_release_repo.py` 跨层读取 `desktop/internal/updateservice/service.go` 的 `OwnerRepo` 校验三处发布仓库声明一致并指向 `qinyuanj/kacha-cd`，`packaging/tests/test_installer_include.py` 跨层读取同文件的 `relaunchFlag` 校验与 `installer/installer.nsh` 一致；该精确文件已纳入 `shared_contract` 回退 `full`，跨层断言由全量运行兜底，同目录其他普通 `.go` 文件仍走 `tiered`（`docs,backend,build`）。
2. **已知残余跨层读取（低概率，如实记录供第二阶段矩阵与评审评估）**：
   - 非普通文件（symlink/submodule）与类型变化 `T` 已通过 `--raw -z` 全部强制回退 `full`（例如历史 #259 那种 `client/node_modules` symlink 一旦重新出现也会命中 `non_regular_file` 全量）。
3. **合并后全量审计是兜底而非合并前拦截**：第二阶段已加入 `main` push 全量审计（`push` 到 `main` 强制 `mode=full` 跑全部命令与 E2E，且独立并发组不被取消）。若未来要求每个合并提交在合并前必须通过全量，正确机制是 GitHub merge queue，而不是无限扩张路径猜测规则。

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

唯一命令映射定义在 `verify.TASK_COMMANDS`（`packaging/verify.py`）：`docs: ()`、`frontend: (TYPECHECK, LINT_DEAD, CLIENT_TEST, QUALITY)`、`backend: (GO_TEST, RACE)`、`packaging: (PACKAGING_TESTS,)`、`build: (DEBUG_BUILD,)`。`ci_plan._task_commands()` 延迟导入 `verify` 后直接返回 `{**verify.TASK_COMMANDS, "e2e": (ci_plan.E2E_COMMAND,)}`（`e2e` 由 workflow 独立步骤执行，故不在 `TASK_COMMANDS` 里），不重复维护命令列表。

- `verify.commands(argv)` / `verify.main(argv)` 支持 `--tasks <逗号分隔任务组>`：合法集合为 `ci_plan.TASK_ORDER`，去重并按 `ci_plan.TASK_ORDER` 规范排序；空串、空段或未知任务名由 `argparse` `parser.error` 报 `SystemExit(2)`。`commands(["--tasks", "docs,e2e"]) == []`（`verify.py` 自身不执行 E2E）。
- `ci_plan.commands_for_tasks(tasks, base=None)` 供外部查看某任务组对应的命令（含 `e2e`），按 `TASK_ORDER` 展开去重，`base` 非空时给 `QUALITY` 追加 `["--base", base]`。传入未知任务组抛 `ValueError`。任何组合都不含 `--mutate`，`QUALITY` 只随 `frontend` 的 `CLIENT_TEST` 一起出现。
- `ci_plan.py` **顶层不 import `verify`**（只在函数内部延迟导入），因此 `verify.py` 在顶层 `import ci_plan` 无循环依赖（由 `test_importing_ci_plan_does_not_eagerly_import_verify` 锁定）。

### 5.5 `verify.py --tasks` 预检与汇总状态契约（US 19）

- **未传 `--tasks`**：预检（完整性 `preflight` → 前端依赖 `dependencies_preflight` → 文档 `documentation_preflight`）、Phase 1 同步顺序、Phase 2 双链并发（`max_workers=2`）、`commands([])` 顺序、汇总格式与退出码**完全不变**。
- **传了 `--tasks`**：
  - `preflight(ROOT)` 与 `documentation_preflight(ROOT)` **始终执行**（包括 `--preflight --tasks docs`）；`dependencies_preflight(ROOT)` 仅当所选任务组与 `{"frontend", "build"}` 有交集时执行。预检失败在启动任何验证命令前返回非零（`2`）。
  - 预检通过后打印 **`文档与完整性预检：通过`**；`--preflight` 同时传入时只跑预检并返回 `0`。
  - 汇总 `=== 汇总` 按规范顺序列出全部 **8 条** `verify.py` 命令，且汇总查找键与执行结果键由**同一个 `--base` 参数**构造（`--base` 非空时 `QUALITY` 行的命令与查找键都带 `--base`，绝不因键不匹配而误标 `未运行（计划未选择）`，汇总中 `packaging/quality.py` 恰好只有 1 行）：
    - 本次选中且执行过的：`通过` / `失败`（无 C 工具链时选中的 `-race` 标 `未运行`）；
    - 本次选中但因前置失败跳过的：**`未运行（前置失败）`**（`0.0s`，例如 Phase 1 失败后的后续选中命令、或 `CLIENT_TEST` 失败后的 `QUALITY`）；
    - 本次未被 `--tasks` 选中的：**`未运行（计划未选择）`**（`0.0s`，绝不打印 `通过`）。
  - 退出码：存在 `失败` 或 `未运行（前置失败）` 返回 `1`；仅 `未运行（计划未选择）`（或无 C 工具链的 `未运行`）不影响通过，返回 `0`。
  - 当选中命令集合为空（如 `--tasks docs` 或 `--tasks e2e`）时**不启动 `ThreadPoolExecutor`**，预检通过后直接打印汇总并返回 `0`。

## 6. Workflow 行为、缓存与手工全量入口

`.github/workflows/pr-verification.yml` 第二阶段保持以下门禁身份与平台契约不变：

- 唯一工作流 `PR Verification`、唯一 job、固定 check 名称 **`PR Verify`**，仍为 `windows-latest`、超时 60 分钟、`permissions: contents: read`（US 20、31）。
- 触发事件：`pull_request`（`opened, synchronize, reopened, ready_for_review, edited`；仅非 Draft PR 运行，Draft PR 不运行，US 24）、`workflow_dispatch`、以及 `push` 到 **`main`** 分支（第二阶段新增全量审计）。非 `main` 分支的 push 不触发。
- 并发与取消：
  - `pull_request` 并发组仍是 `pr-verify-<PR 编号>` 且 `cancel-in-progress: true`（同 PR 新提交取消旧运行，US 25）。
  - `push` 与 `workflow_dispatch` 并发组分别为 `pr-verify-push-<run_id>` 与 `pr-verify-workflow_dispatch-<run_id>`，且 `cancel-in-progress: false`：每次 `main` 合并全量审计和手工矩阵/性能对照都独立成组、永不互相取消。
- `actions/checkout` 固定原 commit SHA（`fetch-depth: 0`），`setup-node`（npm 缓存）、`setup-go`（Go 缓存）、`setup-python`、质量工具 SHA-512 校验下载、Playwright Chromium 缓存与安装逻辑保留；不新增任何第三方 Action、外部服务或凭据（US 26、31）。
- **步骤顺序（先算计划，再按 `task_*` 条件安装，YAML 中零路径规则）**：
  1. `Check out PR and full history`（`fetch-depth: 0`，无 `if`）
  2. `Set up Python 3.12`（无 `if`，计划判定与 `verify.py` 都需要 Python）
  3. `Resolve and fetch explicit base ref`（无 `if`，`shell: pwsh`）：
     - 所有 `git fetch` 显式检查 `$LASTEXITCODE` 非零立即失败退出；`ls-remote` 退出码非 `0`/`2`（网络/远端故障）也立即失败，绝不降级到 tag。
     - `pull_request`：严格 fetch `+refs/heads/<base.ref>:refs/remotes/origin/<base.ref>`，`PLAN_BASE` 取 `refs/remotes/origin/<base.ref>` 解析出的 40 位 commit SHA，`PLAN_MODE=auto`。
     - `push`（`PUSH_BEFORE` 来自 `github.event.before`）：强制 `PLAN_MODE=full`；`PUSH_BEFORE` 为非全零 40 位 hex 时本地对象库缺失先严格 fetch、再经 `Resolve-HexPrefixCommitSha` 固化为 40 位 `PLAN_BASE`；`PUSH_BEFORE` 全零（初始推送）时取 `HEAD~1^{commit}`（无父提交则取 `HEAD^{commit}`）。
     - `workflow_dispatch`（`PLAN_MODE` 取 `inputs.mode`）：
       - **裸 7–40 位纯十六进制最高优先级**走 `Resolve-HexPrefixCommitSha`（`git rev-parse --disambiguate=<lowerHex>` 只查对象库 OID，`cat-file -t` 须为 `commit`，唯一匹配否则失败）；仅 40 位 SHA 本地对象库缺失时才严格 `git fetch --no-tags origin <sha>`；
       - `origin/<b>` / `refs/heads/<b>` → `refs/remotes/origin/<b>`；`refs/tags/<t>` → `refs/tags/<t>`（须 peel 到 commit）；其他 `refs/...` → 独立 `refs/remotes/ci-plan-dispatch/base`；
       - 非纯 hex 裸名先用 `git ls-remote --exit-code` 查远端 `refs/heads/<name>` 再查 `refs/tags/<name>`，全不匹配立即失败。
     - 写入 `PLAN_BASE`（固定 40 位 SHA）、`PLAN_BASE_REF`（完整 ref 或 hex 展示）与 `PLAN_MODE` 到 `$GITHUB_ENV`。
  4. `Compute verification plan`（`id: plan`，无 `if`）：运行 `ci_plan.py --base "$PLAN_BASE" --mode "$PLAN_MODE" --github-output --format json`，把 `mode`、`tasks` 与 `task_*` 写入 `steps.plan.outputs` 与 `$GITHUB_OUTPUT`，打印计划模式/请求模式/选中任务组/基线/单行化命中原因并写第二阶段 Job Summary；计划失败非零退出、不继续执行。
  5. **按 `steps.plan.outputs.task_*` 条件安装**（YAML 中没有任何文件路径规则）：
     - `Set up Node 24 LTS`：`if: steps.plan.outputs.task_frontend == 'true' || steps.plan.outputs.task_build == 'true' || steps.plan.outputs.task_e2e == 'true'`
     - `Set up Go from the module manifest`：`if: steps.plan.outputs.task_backend == 'true' || steps.plan.outputs.task_build == 'true'`
     - `Install locked client dependencies`：`if: steps.plan.outputs.task_frontend == 'true' || steps.plan.outputs.task_build == 'true' || steps.plan.outputs.task_e2e == 'true'`
     - `Install the integrity-checked quality tool`：`if: steps.plan.outputs.task_frontend == 'true'`
  6. `Run planned verification against resolved base`（**无 `if`，始终执行**以运行 `docs` 门禁）：`PLAN_TASKS: ${{ steps.plan.outputs.tasks }}`，执行 `python packaging/verify.py --base $env:PLAN_BASE --tasks $env:PLAN_TASKS`。质量门禁基线仍是实际目标分支的 40 位提交（`--base` 继续透传给 `quality.py`），LCOV 复用不变（US 28、29）。
  7. Playwright E2E 四步按 `task_e2e` 条件执行：`Configure Playwright browser cache path`、`Cache Playwright Chromium`、`Run browser end-to-end tests` 均为 `if: steps.plan.outputs.task_e2e == 'true'`；`Install Playwright Chromium` 为 `if: steps.plan.outputs.task_e2e == 'true' && steps.playwright-cache.outputs.cache-hit != 'true'`。

### 手工触发与复核方法

`workflow_dispatch` 可以指定 `--ref` 运行该分支上的 workflow 文件（默认分支 `main` 上已有含 `workflow_dispatch` 的 workflow）：

```powershell
# 强制全量执行（--ref 选择运行哪个分支的代码与 workflow）
gh workflow run "PR Verification" --repo qinyuanj/kacha --ref <要验证的分支> -f mode=full -f base_ref=main

# 按路径规则分档执行
gh workflow run "PR Verification" --repo qinyuanj/kacha --ref <要验证的分支> -f mode=auto -f base_ref=<分支名|origin/分支|标签|40位commit SHA>
```

`base_ref` 传分支名（如 `main`）时取远端分支最新提交作为起点再求 `merge-base`；传 commit SHA（7–40 位 hex）时直接以该提交与 checkout 的 `HEAD` 求 `merge-base`（若 `base_ref` 本身就是 `HEAD` 的祖先，`merge-base` 即该提交本身）。

## 7. 第二阶段验收门槛与回滚（未达标不合入）

第二阶段在实现上已具备 `--tasks`、`TASK_COMMANDS`、条件安装、`main` push 审计和按输出条件执行 E2E；**是否合入自动分档由以下真实验收决定**：

1. **真实临时分支矩阵（六类改动 × `mode=auto` / `mode=full`）**：
   - 六类改动：纯文档、纯前端、纯 Go、纯打包、共享文件/契约、未知路径（可加 `T` 类型变化/非普通文件用例）。
   - **基线选择要点**：临时矩阵提交基于第二阶段分支固定 commit `P` 创建，每个矩阵分支只含**一个样本提交**，并以 `-f base_ref=<P 的 40 位 SHA>` 触发 `workflow_dispatch`（`--ref <矩阵分支>`）。这样 `ci_plan.py` 求 `merge-base(base_ref, head)` 时 diff 恰好只有该样本改动；若对未合并的第二阶段分支直接用 `main` 做 PR 基线，`diff` 会包含第二阶段自身的 CI 与判定器改动而命中全量规则，失去矩阵区分度。
   - `auto` 核对：计划模式与选中任务组符合预期；选中任务对应命令在 `verify.py` 日志中实际执行且为 `通过`（或 `-race` 按 C 工具链规则）；未选中的工具未安装（如纯 `docs` 日志无 `npm ci`、`setup-go` 被 skip）、未选中的 `verify.py` 命令在汇总中明确标 **`未运行（计划未选择）`** 且绝不出现在已启动进程日志中；`task_e2e == 'false'` 时浏览器 E2E 步骤被跳过，`task_e2e == 'true'` 时 E2E 实际执行。
   - `full` 核对：六个任务组全部执行（`verify.py` 8 条命令无 `未运行（计划未选择）`、E2E 步骤实际执行），证明 `mode=full` 完全恢复一阶段强度。
2. **`main` push 全量审计观察**：本 PR 合入 `main` 后，观察合入提交触发 `push` 事件 `PR Verification` 运行：计划 `mode=full`（`requested_mode=full`）、`verify.py` 全命令执行、E2E 执行，且不与随后的 push 互相取消。
3. **同一提交交替性能对照（至少五组 `auto` / `full`）**：
   - 选一个**非全量规则**的前端改动矩阵提交（`task_frontend=true`、`task_e2e=true` 或对应前端样本）作为代表样本（纯文档样本天然差异更大，前端样本是规格给定的 15% 基准门槛；也可附记纯文档对照）。先用 `mode=full` 预热缓存。
   - 在**同一提交 SHA** 上以独立并发组交替运行 `mode=auto` 与 `mode=full` 至少 5 组（`auto, full` 各至少 5 次），记录每个 run ID、结论、整 job 耗时、各步骤耗时与缓存命中情况，报告中位数、最小–最大范围与最长剩余步骤。
   - 达标条件：前端样本整 job 中位耗时相对 `full` **至少降低 15%**，且两组耗时分布范围**不重叠**（节省幅度超过两侧波动范围；若范围重叠则结论为不可证实，不合入自动分档）。
4. **一键回滚方式（双向门，低成本回退）**：
   - 分档执行完全由 workflow 中 `Run planned verification against resolved base` 传入 `--tasks` 以及各安装/E2E 步骤的 `if: steps.plan.outputs...` 控制，不涉及分支保护 check 名称变更（始终是 `PR Verify`）或数据迁移。
   - 若发现路径漏配需要立即恢复全量：revert 第二阶段启用提交，或将 `Run planned verification against resolved base` 的 `python packaging/verify.py --base $env:PLAN_BASE --tasks $env:PLAN_TASKS` 改回不带 `--tasks` 的 `python packaging/verify.py --base $env:PLAN_BASE` 并去掉安装与 E2E 步骤的 `if`，即恢复每次全量安装与全量验证。`ci_plan.py` 判定规则与 `verify.py` 默认（未传 `--tasks`）行为不受影响。
