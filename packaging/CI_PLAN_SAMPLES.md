# #291 第一阶段：历史真实 PR 样本复核（merge-base、head、计划与人工核对）

本文是 [CI_PLAN.md](CI_PLAN.md) 的历史样本复核附件，对应工单 Testing Decisions：「历史样本复核至少覆盖六组真实 PR 的 merge-base 和 head，人工核对计划与命中原因」。

## 取样与复核方法

1. 从 GitHub `qinyuanj/kacha` 读取全部 73 个历史 PR 元数据，选取 **16 个真实 PR**（覆盖 Testing Decisions 要求的六组「纯文档、前端、Go、打包、共享文件、未知文件」，并补充前端含 E2E、反馈跨语言同步、依赖清单、公钥文件类型、CI 自身、验证器自身、重命名、删除含符号链接 mode `120000`、空 diff、发布文档目录）。
2. 每个样本使用 GitHub 记录的 PR 目标分支提交 `baseRefOid` 与 PR 源分支提交 `headRefOid`（不是本机临时构造的文件列表）：部分已清理分支的 `headRefOid` 通过 `git fetch --no-tags origin refs/pull/<N>/head` 取入本地完整 Git 对象库（只写 `FETCH_HEAD`，不改任何本地分支）。
3. 在非浅克隆仓库中调用公开命令行（不 import 私有函数）：

   ```bash
   python packaging/ci_plan.py --base <baseRefOid> --head <headRefOid> --format json
   ```

4. 判定器内部自行计算 `git merge-base <base_sha> <head_sha>`，再对 `merge_base` 与 `head_sha` 执行 `git diff --raw -z -M`（读取两侧 mode 与 status）。下表 `merge-base` 与全部改动路径均直接取自命令输出；人工核对逐行比对 GitHub PR Files 变更与代码中的跨文件引用（如 `ChangelogDialog.tsx` 的 `?raw` import、`test_feedback_contract_sync.py` 等）。

> 第二阶段规则同步说明：第二阶段将精确路径 `desktop/internal/updateservice/service.go` 纳入 `shared_contract` 全量规则（跨层契约，见 [CI_PLAN.md](CI_PLAN.md) §3、§4）。已对全部 16 组样本重跑公开 CLI 核对：所有样本的整份 `mode` 与 `tasks` 结论均不变（16/16 仍与下表一致），仅涉及该文件的 #293 与 #169 的逐路径 `entries` 分类及命中全量规则条数摘要相应更新，下列明细已按重跑结果同步。

## 总览表

| 样本组 | PR（状态） | baseRefOid | headRefOid | merge-base | 模式 | 建议任务组 | 核对 |
|---|---|---|---|---|---|---|---|
| 纯文档 | [#134](https://github.com/qinyuanj/kacha/pull/134)（CLOSED(未合入)） | `fc10c8c81f41` | `b137957b3977` | `fc10c8c81f41` | `docs` | `docs` | 一致 |
| 前端 | [#258](https://github.com/qinyuanj/kacha/pull/258)（MERGED） | `1ee402800950` | `2e3dc7e3de0d` | `1ee402800950` | `tiered` | `docs, frontend, build, e2e` | 一致 |
| 前端（含 e2e） | [#275](https://github.com/qinyuanj/kacha/pull/275)（MERGED） | `1483b0087da5` | `c1428f99cea6` | `1483b0087da5` | `tiered` | `docs, frontend, build, e2e` | 一致 |
| Go | [#171](https://github.com/qinyuanj/kacha/pull/171)（MERGED） | `6e95612b151e` | `10a5b56256cd` | `6e95612b151e` | `tiered` | `docs, backend, build` | 一致 |
| 共享文件（反馈跨语言同步） | [#293](https://github.com/qinyuanj/kacha/pull/293)（MERGED） | `b5e974c9dcb8` | `37cc44f08e0c` | `b5e974c9dcb8` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| 打包 | [#257](https://github.com/qinyuanj/kacha/pull/257)（MERGED） | `1ee402800950` | `301af39230fa` | `1ee402800950` | `tiered` | `docs, packaging, build` | 一致 |
| 共享文件（产品配置/发布文档） | [#294](https://github.com/qinyuanj/kacha/pull/294)（MERGED） | `ed38afa9eed7` | `3464427f4982` | `ed38afa9eed7` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| 共享文件（依赖清单） | [#274](https://github.com/qinyuanj/kacha/pull/274)（MERGED） | `cdfd92a3a08b` | `f309539f611b` | `cdfd92a3a08b` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| 未知文件（未知根路径） | [#100](https://github.com/qinyuanj/kacha/pull/100)（MERGED） | `c1889c777f3e` | `57b1178c9b0e` | `c1889c777f3e` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| 未知文件类型（公钥 txt） | [#169](https://github.com/qinyuanj/kacha/pull/169)（MERGED） | `94b843f90eed` | `4a479f7be495` | `94b843f90eed` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| CI 配置 | [#199](https://github.com/qinyuanj/kacha/pull/199)（MERGED） | `5517a446a0a5` | `c1381146062f` | `5517a446a0a5` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| 验证器自身 | [#196](https://github.com/qinyuanj/kacha/pull/196)（MERGED） | `9343c8dfdea8` | `f2afa3de89d3` | `9343c8dfdea8` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| 重命名（旧路径未知 → 新路径文档） | [#117](https://github.com/qinyuanj/kacha/pull/117)（MERGED） | `e3a19f8cb2ea` | `955da2b80a7b` | `e3a19f8cb2ea` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| 删除 + 非普通文件（符号链接 120000） | [#259](https://github.com/qinyuanj/kacha/pull/259)（MERGED） | `1ee402800950` | `ae0f18664378` | `1ee402800950` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| 空 diff | [#118](https://github.com/qinyuanj/kacha/pull/118)（MERGED） | `cfaa7689b9e7` | `872b07bd35fa` | `cfaa7689b9e7` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |
| 发布文档目录 | [#200](https://github.com/qinyuanj/kacha/pull/200)（MERGED） | `00e05c49418c` | `9335e71249a9` | `00e05c49418c` | `full` | `docs, frontend, backend, packaging, build, e2e` | 一致 |

## 逐样本证据与人工核对

### 134. [纯文档] PR #134：用 MyGo 建立本地优先客户端的第一竖切（spec #124）

- PR 地址：https://github.com/qinyuanj/kacha/pull/134；状态：`CLOSED`；目标分支：`main`，源分支：`integration/spec-124`
- `baseRefOid`：`fc10c8c81f41837fe3f62597b7bcc5737f81d1da`
- `headRefOid`：`b137957b3977b6f2cb0558372984947eead0222f`
- 实际 `merge-base`：`fc10c8c81f41837fe3f62597b7bcc5737f81d1da`
- 计划模式：`docs`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs`（共 1 组）
- 模式摘要：全部为文档路径，仅运行文档门禁（Windows 完整性 + 文档/版本契约预检）

改动条目与逐路径分类：

- `M` `GLOSSARY.md` → 类别 `docs`，贡献任务 `docs`
- `M` `docs/adr/0018-web-app-replaces-desktop-client-with-server-side-task-directories.md` → 类别 `docs`，贡献任务 `docs`
- `M` `docs/adr/0021-clipboard-paste-dispatch-by-clipboard-content.md` → 类别 `docs`，贡献任务 `docs`
- `A` `docs/adr/0023-local-first-desktop-client-replaces-web.md` → 类别 `docs`，贡献任务 `docs`
- `A` `docs/research/mygo-vs-current-stack-efficiency.md` → 类别 `docs`，贡献任务 `docs`

人工核对：5 个改动文件全是文档（GLOSSARY.md、docs/adr/、docs/research/ 下的 .md，其中 ADR 0018/0021/0023 与 GLOSSARY 非 0027 门禁文件，但文档门禁本身不依赖前端）。计划为 `docs`，任务仅 `docs`，人工核对一致。
  - 状态说明：#134 是仓库真实创建的 PR（base 分支 `main`），关闭未合入；全仓 73 个 PR 中纯非 `docs/release/` 的 `.md` 改动只有 #134 与 #133（二者同源提交），故用真实 PR #134 作为纯文档样本，并另用已合入 #200 覆盖发布文档目录回退。

### 258. [前端] PR #258：fix(styles): 浅色框选虚线描边对比度达到 3:1（#247）

- PR 地址：https://github.com/qinyuanj/kacha/pull/258；状态：`MERGED`；目标分支：`main`，源分支：`fix-247-selection-contrast`
- `baseRefOid`：`1ee402800950ef5fac8ea3ae98df6ea6913ec4eb`
- `headRefOid`：`2e3dc7e3de0d79de84581c29411fadf60673a449`
- 实际 `merge-base`：`1ee402800950ef5fac8ea3ae98df6ea6913ec4eb`
- 计划模式：`tiered`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, build, e2e`（共 4 组）
- 模式摘要：未命中全量规则，对全部改动路径取任务并集（文档任务始终选中）

改动条目与逐路径分类：

- `M` `client/src/styles/tokens.contract.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/styles/tokens.css` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`

人工核对：仅修改 `client/src/styles/` 下一个测试与一个 CSS，不碰任何共享配置/契约。选中 `docs`（始终选中）+ `frontend`（typecheck/knip/Vitest LCOV/CRAP-DRY）+ `build`（debug 构建嵌入前端）+ `e2e`（浏览器交互回归），不含 `backend`/`packaging`，符合 US 3、4。

### 275. [前端（含 e2e）] PR #275：feat(canvas): 透出发往模型的提示词补充与请求参数（按模型能力收敛）

- PR 地址：https://github.com/qinyuanj/kacha/pull/275；状态：`MERGED`；目标分支：`main`，源分支：`feat/expose-send-params`
- `baseRefOid`：`1483b0087da5b484c08bf635f090de2ad833584d`
- `headRefOid`：`c1428f99cea6f3b333696739e0a6551d3315f9ba`
- 实际 `merge-base`：`1483b0087da5b484c08bf635f090de2ad833584d`
- 计划模式：`tiered`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, build, e2e`（共 4 组）
- 模式摘要：未命中全量规则，对全部改动路径取任务并集（文档任务始终选中）

改动条目与逐路径分类：

- `M` `client/e2e/edge-repro.tsx` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `A` `client/e2e/send-details.spec.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/board.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/board.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/capabilities.builtin.json` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/capabilities.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/edit.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/edit.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/gateway.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/gateway.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/hoverInfo.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/hoverInfo.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/run.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/run.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/sendPlan.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/sendPlan.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `A` `client/src/core/sendSummary.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `A` `client/src/core/sendSummary.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/submission.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/submission.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/taskDir.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/taskDir.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/taskView.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/core/taskView.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/styles/canvas.css` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/ui/SendTextDialog.tsx` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `A` `client/src/ui/TaskSendDetails.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `A` `client/src/ui/TaskSendDetails.tsx` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/ui/canvasNodes.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/ui/nodes.tsx` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/ui/useBoardKeyboard.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/ui/useBoardKeyboard.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`

人工核对：32 个文件全部在 `client/src/`（.ts/.tsx/.css/.json）与 `client/e2e/`（.tsx/.spec.ts）内。因 `client/tsconfig.json` 的 `include` 同时包含 `src` 与 `e2e`，E2E 规格改动同样需要前端 `typecheck`，因此 `docs, frontend, build, e2e` 分档正确且不混入后端/打包任务，也不漏浏览器 E2E（US 4）。

### 171. [Go] PR #171：fix(update): 附件地址改取 browser_download_url

- PR 地址：https://github.com/qinyuanj/kacha/pull/171；状态：`MERGED`；目标分支：`main`，源分支：`fix/asset-download-url`
- `baseRefOid`：`6e95612b151e5f48bf7a88bcd331a449d6379688`
- `headRefOid`：`10a5b56256cdc23370d0906da9c4dcf096a33253`
- 实际 `merge-base`：`6e95612b151e5f48bf7a88bcd331a449d6379688`
- 计划模式：`tiered`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, backend, build`（共 3 组）
- 模式摘要：未命中全量规则，对全部改动路径取任务并集（文档任务始终选中）

改动条目与逐路径分类：

- `M` `desktop/internal/updateservice/release.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `A` `desktop/internal/updateservice/release_payload_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`

人工核对：仅 `desktop/internal/updateservice/` 下 2 个 `.go` 文件（M + A）。计划选中 `docs, backend, build`：`go test ./...` 与 diagnostics `-race` 覆盖后端契约，debug 构建覆盖桌面壳链接；明确不选 `frontend` 与 `e2e`（US 5、6、7），也不跑 `packaging` 单测。符合纯 Go 分档目标。

### 293. [共享文件（反馈跨语言同步）] PR #293：fix: 修复局域网请求被系统代理拦截返回 502 (#292)

- PR 地址：https://github.com/qinyuanj/kacha/pull/293；状态：`MERGED`；目标分支：`main`，源分支：`codex/lan-proxy-direct-292`
- `baseRefOid`：`b5e974c9dcb88c4727705af889b2a56306f3f4e3`
- `headRefOid`：`37cc44f08e0c16cf1413d007113468bf9006ecda`
- 实际 `merge-base`：`b5e974c9dcb88c4727705af889b2a56306f3f4e3`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 2 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `M` `desktop/internal/feedbackauth/auth.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `A` `desktop/internal/feedbackauth/lan_proxy_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/feedbackservice/feedbackservice.go` → 类别 `full`（`shared_contract`），贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `A` `desktop/internal/feedbackservice/lan_proxy_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/gateway/download.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/gateway/gateway.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `A` `desktop/internal/gateway/lan_proxy_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/gateway/request.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `A` `desktop/internal/httpclient/client.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `A` `desktop/internal/httpclient/client_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `A` `desktop/internal/httpclient/httpclienttest/proxy.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `A` `desktop/internal/updateservice/lan_proxy_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/updateservice/service.go` → 类别 `full`（`shared_contract`），贡献任务 `docs, frontend, backend, packaging, build, e2e`

人工核对：表面上是五个 Go 包的 13 个 `.go` 文件，但其中 `desktop/internal/feedbackservice/feedbackservice.go` 被 `packaging/tests/test_feedback_contract_sync.py` 跨语言读取并与前端 `client/src/core/feedback.ts` 做常量同步断言，`desktop/internal/updateservice/service.go` 被 `packaging/tests/test_release_repo.py`（`OwnerRepo`）与 `test_installer_include.py`（`relaunchFlag`）跨层读取。按已知共享契约规则，这两个文件各自命中 `shared_contract` 并把整份计划提升为 `full`（命中 2 条全量规则），避免反馈常量或发布/安装器声明漂移漏跑跨语言同步护栏。人工核对一致。

### 257. [打包] PR #257：fix(packaging): publish_release 默认发布目录对齐正式构建输出（#246）

- PR 地址：https://github.com/qinyuanj/kacha/pull/257；状态：`MERGED`；目标分支：`main`，源分支：`fix-246-release-dir`
- `baseRefOid`：`1ee402800950ef5fac8ea3ae98df6ea6913ec4eb`
- `headRefOid`：`301af39230faa266dc9f6393a7678dc6a3fd1427`
- 实际 `merge-base`：`1ee402800950ef5fac8ea3ae98df6ea6913ec4eb`
- 计划模式：`tiered`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, packaging, build`（共 3 组）
- 模式摘要：未命中全量规则，对全部改动路径取任务并集（文档任务始终选中）

改动条目与逐路径分类：

- `M` `packaging/RELEASE_164.md` → 类别 `docs`，贡献任务 `docs`
- `M` `packaging/publish_release.py` → 类别 `packaging`，贡献任务 `docs, packaging, build`
- `M` `packaging/tests/test_publish_release.py` → 类别 `packaging`，贡献任务 `docs, packaging, build`

人工核对：`packaging/RELEASE_164.md` 是打包目录下的说明文档（归类 `docs`），`publish_release.py` 与 `test_publish_release.py` 命中打包规则（各贡献 `packaging, build`）。并集为 `docs, packaging, build` 且 `build` 只出现一次（US 8、9、10、11）。完整 `packaging` 任务运行 `packaging/tests` 全部单测，发布、签名、版本与安装器契约没有拆出或删减。人工核对一致。

### 294. [共享文件（产品配置/发布文档）] PR #294：release: 1.9.3（版本号与更新说明）

- PR 地址：https://github.com/qinyuanj/kacha/pull/294；状态：`MERGED`；目标分支：`main`，源分支：`factory/release-1.9.3`
- `baseRefOid`：`ed38afa9eed725768687599d46b47a0fbdc0a37c`
- `headRefOid`：`3464427f4982ade61bc49a359ad6932846d84235`
- 实际 `merge-base`：`ed38afa9eed725768687599d46b47a0fbdc0a37c`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 3 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `M` `client/src/core/changelog.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `docs/release/changelog-sources.md` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `docs/release/changelog.md` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `mygo.config.ts` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`

人工核对：`client/src/core/changelog.test.ts` 单看是前端文件，但同 PR 还改了 `mygo.config.ts`（产品构建与唯一版本配置）和 `docs/release/changelog.md`、`docs/release/changelog-sources.md`（发布文档，被前端 `?raw` import 并被 `changelog.test.ts` 读取比对）。全量规则先命中 3 处，整份计划回退 `full`，全部六个任务组选中。人工核对一致（US 12）。

### 274. [共享文件（依赖清单）] PR #274：chore(deps): upgrade MyGo to v0.11.1

- PR 地址：https://github.com/qinyuanj/kacha/pull/274；状态：`MERGED`；目标分支：`main`，源分支：`chore/upgrade-mygo-0.11.1`
- `baseRefOid`：`cdfd92a3a08b8a7b55f50c83ea42708c586d59b1`
- `headRefOid`：`f309539f611bf3c774468bae600f468f974f7804`
- 实际 `merge-base`：`cdfd92a3a08b8a7b55f50c83ea42708c586d59b1`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 4 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `M` `client/package-lock.json` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `client/package.json` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `desktop/internal/clipboard/clipboard.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/clipboard/service.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/clipboard/service_copy_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/clipboard/service_read_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/clipboard/service_write_text_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `go.mod` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `go.sum` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `packaging/README.md` → 类别 `docs`，贡献任务 `docs`
- `M` `packaging/RELEASE_163.md` → 类别 `docs`，贡献任务 `docs`
- `M` `packaging/build_desktop.py` → 类别 `packaging`，贡献任务 `docs, packaging, build`
- `M` `packaging/tests/test_build_desktop.py` → 类别 `packaging`，贡献任务 `docs, packaging, build`

人工核对：升级 MyGo 依赖：改了 `go.mod`、`go.sum`、`client/package.json`、`client/package-lock.json` 四个依赖/模块清单，外加 `desktop/` 与 `packaging/` 代码。依赖清单命中 4 条全量规则，尽管同时包含可分类的 Go 与打包文件，整份计划仍回退 `full`。人工核对一致（US 12）。

### 100. [未知文件（未知根路径）] PR #100：feat(#97): 接管与画板冲突的浏览器默认行为

- PR 地址：https://github.com/qinyuanj/kacha/pull/100；状态：`MERGED`；目标分支：`main`，源分支：`impl/97`
- `baseRefOid`：`c1889c777f3e20397b37e7c14f9b3bd1e2379ccb`
- `headRefOid`：`57b1178c9b0e7e9513c1d6f23309edc54bcc5e7d`
- 实际 `merge-base`：`c1889c777f3e20397b37e7c14f9b3bd1e2379ccb`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 1 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `M` `CONTEXT.md` → 类别 `unknown`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `README.md` → 类别 `docs`，贡献任务 `docs`
- `A` `client/src/core/pageInput.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `A` `client/src/core/pageInput.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/main.tsx` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `A` `client/src/shell/pageInput.test.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `A` `client/src/shell/pageInput.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/styles.css` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/ui/BoardCanvas.tsx` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `client/src/ui/useCanvasInteraction.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `A` `docs/adr/0021-clipboard-paste-dispatch-by-clipboard-content.md` → 类别 `docs`，贡献任务 `docs`

人工核对：若只看 `client/src/**` 与 `README.md`、`docs/adr/*.md`，会得到 `tiered`（`docs, frontend, build, e2e`）。但 PR 还修改了根目录 `CONTEXT.md`——不在根文档白名单（`AGENTS.md`/`CODING_STANDARDS.md`/`GLOSSARY.md`/`README.md`）内，也不属于任何已知目录，作为未知路径命中 1 条回退规则，整份计划变为 `full`。证明未知文件不会被「其余路径取并集」稀释（US 14）。

### 169. [未知文件类型（公钥 txt）] PR #169：feat(release): 内置发布者公钥，打开更新能力

- PR 地址：https://github.com/qinyuanj/kacha/pull/169；状态：`MERGED`；目标分支：`main`，源分支：`feat/163-publisher-key`
- `baseRefOid`：`94b843f90eed93f32b2bf71811a7326005e9a401`
- `headRefOid`：`4a479f7be495412e07357c67ddb2fd6e494f89f1`
- 实际 `merge-base`：`94b843f90eed93f32b2bf71811a7326005e9a401`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 2 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `M` `desktop/internal/updateservice/install_test.go` → 类别 `backend`，贡献任务 `docs, backend, build`
- `M` `desktop/internal/updateservice/publisher_key.txt` → 类别 `unknown`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `desktop/internal/updateservice/service.go` → 类别 `full`（`shared_contract`），贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `packaging/RELEASE_164.md` → 类别 `docs`，贡献任务 `docs`
- `M` `packaging/tests/test_publish_release.py` → 类别 `packaging`，贡献任务 `docs, packaging, build`

人工核对：PR 修改 `desktop/internal/updateservice/publisher_key.txt`（内置发布者公钥，`//go:embed` 嵌入二进制），扩展名为 `.txt` 且不在 `testdata/`，按未识别文件类型命中 `unknown` 回退全量；同 PR 的 `desktop/internal/updateservice/service.go` 因跨层发布/安装器契约命中 `shared_contract` 回退全量（合计命中 2 条全量规则，整份计划仍为 `full`、六个任务组全选）。同时本 PR 还改了 `packaging/RELEASE_164.md`（文档）与发布测试。计划 `full` 合理，公钥类敏感文件绝不落入窄分档（US 14）。

### 199. [CI 配置] PR #199：ci(pr): 缓存 npm 依赖与 Playwright 浏览器（缩短 PR 校验耗时）

- PR 地址：https://github.com/qinyuanj/kacha/pull/199；状态：`MERGED`；目标分支：`main`，源分支：`ci/187-cache-deps`
- `baseRefOid`：`5517a446a0a5138de794b692310ddd191ce6ab13`
- `headRefOid`：`c1381146062f1e2193ddcb1bf317edc2f35514d5`
- 实际 `merge-base`：`5517a446a0a5138de794b692310ddd191ce6ab13`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 1 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `M` `.github/workflows/pr-verification.yml` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`

人工核对：仅改 `.github/workflows/pr-verification.yml`。命中 CI 配置全量规则，`mode=full`、六个任务组全选（US 13），保证验证机制自身的改动永远用最强证据验收。

### 196. [验证器自身] PR #196：fix(verify): 依赖未按 lockfile 装全时先报原因，不再刷出假源码错误（#195）

- PR 地址：https://github.com/qinyuanj/kacha/pull/196；状态：`MERGED`；目标分支：`main`，源分支：`feat/195-verify-deps`
- `baseRefOid`：`9343c8dfdea8673eb87b728c1969303dc2f38299`
- `headRefOid`：`f2afa3de89d33009b064cd36782b573c245d589d`
- 实际 `merge-base`：`9343c8dfdea8673eb87b728c1969303dc2f38299`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 2 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `M` `packaging/README.md` → 类别 `docs`，贡献任务 `docs`
- `M` `packaging/tests/test_verify.py` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `packaging/verify.py` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`

人工核对：改动 `packaging/verify.py` 与 `packaging/tests/test_verify.py`（另有 `packaging/README.md` 文档）。虽然 `packaging/README.md` 属于文档，但验证器自身与其测试命中 2 条 `verifier_self` 全量规则，计划为 `full` 而非 `packaging` 分档。与变更判定器自身的处理（`ci_plan.py` / `test_ci_plan.py`）规则一致（US 13）。

### 117. [重命名（旧路径未知 → 新路径文档）] PR #117：chore(#106): 将推送前验证迁移为 PR CI

- PR 地址：https://github.com/qinyuanj/kacha/pull/117；状态：`MERGED`；目标分支：`main`，源分支：`integration/spec-106-pr-ci`
- `baseRefOid`：`e3a19f8cb2eab20b8177bfa91c1cea323caf805a`
- `headRefOid`：`955da2b80a7bdd6030180bcbe98f3d5c016ae799`
- 实际 `merge-base`：`e3a19f8cb2eab20b8177bfa91c1cea323caf805a`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 7 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `D` `.githooks/pre-push` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `A` `.github/workflows/pr-verification.yml` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `AGENTS.md` → 类别 `docs`，贡献任务 `docs`
- `R062` `CONTEXT.md`（重命名旧路径） → 类别 `unknown`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `R062` `GLOSSARY.md`（重命名新路径） → 类别 `docs`，贡献任务 `docs`
- `M` `README.md` → 类别 `docs`，贡献任务 `docs`
- `M` `client/e2e/web/boards.spec.ts` → 类别 `frontend`，贡献任务 `docs, frontend, build, e2e`
- `M` `docs/adr/0012-snapshot-undo-excludes-system-changes.md` → 类别 `docs`，贡献任务 `docs`
- `M` `docs/adr/0014-board-changes-are-a-closed-union-behind-one-entry.md` → 类别 `docs`，贡献任务 `docs`
- `M` `docs/adr/0018-web-app-replaces-desktop-client-with-server-side-task-directories.md` → 类别 `docs`，贡献任务 `docs`
- `M` `docs/adr/0020-quality-gate-with-crapper-dryer-and-mutator.md` → 类别 `docs`，贡献任务 `docs`
- `M` `docs/adr/0022-quality-tools-from-dsh-uml-viewer-binary.md` → 类别 `docs`，贡献任务 `docs`
- `M` `docs/agents/domain.md` → 类别 `docs`，贡献任务 `docs`
- `M` `docs/research/image-generation-harnesses.md` → 类别 `docs`，贡献任务 `docs`
- `M` `docs/research/seedream-flash-contract.md` → 类别 `docs`，贡献任务 `docs`
- `M` `packaging/README.md` → 类别 `docs`，贡献任务 `docs`
- `M` `packaging/quality.py` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `packaging/tests/test_quality.py` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `packaging/tests/test_verify.py` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `M` `packaging/verify.py` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`

人工核对：真实 Git 重命名 `R062 CONTEXT.md -> GLOSSARY.md`：新路径 `GLOSSARY.md` 是文档，旧路径 `CONTEXT.md` 是未知路径。若只按现存文件/新路径分类会漏掉旧路径；判定器对 `R` 状态输出 `path_role=old` 与 `path_role=new` 两条记录同时分类，旧路径命中未知路径规则（另有本 PR 的 CI/验证器改动也命中全量），计划为 `full`（US 15）。

### 259. [删除 + 非普通文件（符号链接 120000）] PR #259：fix(#245): 取消跟踪误提交的 client/node_modules 符号链接

- PR 地址：https://github.com/qinyuanj/kacha/pull/259；状态：`MERGED`；目标分支：`main`，源分支：`fix-245-node-modules`
- `baseRefOid`：`1ee402800950ef5fac8ea3ae98df6ea6913ec4eb`
- `headRefOid`：`ae0f18664378e7bb6263c24792b6f7634fb9c345`
- 实际 `merge-base`：`1ee402800950ef5fac8ea3ae98df6ea6913ec4eb`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 1 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `D` `client/node_modules`（mode `120000→000000`） → 类别 `full`（`non_regular_file`），贡献任务 `docs, frontend, backend, packaging, build, e2e`
- `A` `packaging/tests/test_repo_hygiene.py`（mode `000000→100644`） → 类别 `packaging`，贡献任务 `docs, packaging, build`

人工核对：删除曾被误提交的符号链接 `client/node_modules`（磁盘与 head 树中均已不存在，旧侧 git mode 为 `120000`），并新增 `packaging/tests/test_repo_hygiene.py`。通过 `git diff --raw -z` 读取 mode 后，删除项 `D client/node_modules` 直接在路径规则之前命中 `non_regular_file`（非普通文件）规则，将 `packaging` 分档提升为 `full`（US 14、15）。既证明删除项参与分类，也证明历史真实 PR 中的符号链接会被 mode 规则捕获。

### 118. [空 diff] PR #118：test(#109): PR verification behavior probe

- PR 地址：https://github.com/qinyuanj/kacha/pull/118；状态：`MERGED`；目标分支：`test/pr-ci-base`，源分支：`test/pr-ci-head`
- `baseRefOid`：`cfaa7689b9e7d5982b7e34f62cebb182db4c73cc`
- `headRefOid`：`872b07bd35fa64859e51ea8898b10e4d5cfbb8bc`
- 实际 `merge-base`：`cfaa7689b9e7d5982b7e34f62cebb182db4c73cc`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：空 diff：merge-base 与比较终点之间没有文件改动，按安全策略回退全量

改动条目与逐路径分类：

- （无文件改动，`entries` 为空列表）

人工核对：历史上真实的行为探针 PR，`merge-base` 与 `head` 之间 `git diff` 条目数为 0（不是报错，merge-base 正常求出）。计划明确给出原因 `空 diff：merge-base 与比较终点之间没有文件改动，按安全策略回退全量`，`mode=full`、六组全选（US 14），不会把空改动集误判成 `docs` 或静默通过。

### 200. [发布文档目录] PR #200：docs(release): 真机验收跑单（#179/#164/#165 一次跑完）

- PR 地址：https://github.com/qinyuanj/kacha/pull/200；状态：`MERGED`；目标分支：`main`，源分支：`docs/179-runbook`
- `baseRefOid`：`00e05c49418c8aa6abd8aad52ba46988cdfe5d88`
- `headRefOid`：`9335e71249a9eb628a0476b2a90fbffc6fad8f51`
- 实际 `merge-base`：`00e05c49418c8aa6abd8aad52ba46988cdfe5d88`
- 计划模式：`full`（请求模式 `auto`）
- 建议任务组（排序去重）：`docs, frontend, backend, packaging, build, e2e`（共 6 组）
- 模式摘要：全量优先：命中 1 条全量/未知回退规则，覆盖其余分档并集，整份计划全量

改动条目与逐路径分类：

- `A` `docs/release/ACCEPTANCE-179-RUNBOOK.md` → 类别 `full`，贡献任务 `docs, frontend, backend, packaging, build, e2e`

人工核对：仅新增 `docs/release/ACCEPTANCE-179-RUNBOOK.md`。人工核对发现：该具体 runbook 没有被代码 import；但 `docs/release/` 同目录的 `changelog.md`（前端 `?raw` import + vitest + 构建检查）与 `changelog-sources.md`（vitest 读取）属于跨层发布文档，因此规则按 `docs/release/**` 目录整体回退 `full`，不做逐文件名白名单猜测。第一阶段如实暴露这一保守点：它会让 `docs/release/` 下的纯验收记录也全量运行，属于**有意的安全侧偏差**，可在第二阶段后视真实耗时数据再决定是否细化，第一阶段不改规则。
