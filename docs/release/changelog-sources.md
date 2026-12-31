# 更新说明来源与核对结果

`docs/release/changelog.md` 是当前与历史更新说明的唯一展示源；产品版本仍只由仓库根 `mygo.config.ts` 声明。本文件只记录恢复来源与核对结果，不参与构建取版本，也不另设产品版本线。

历史条目保留发布当时的语境；旧说明中关于网页版、旧桌面壳、归档、整理、自动更新和生成能力的描述，不构成当前 MyGo / Go 桌面已经交付这些能力的证据。当前能力看 `changelog.md` 的 1.8.0–1.9.18 节和桌面端口测试（2026-12-31 更正）。

2026-12-31：升版至 `1.9.18`；#368 / PR #385 (e5af689f4c4c)、#369 / PR #387 (918ed931b7e8)、#370 / PR #388 (8e783640f520)

2026-12-31：升版至 `1.9.17`；#367 / PR #380 (553f17a3e473)、#375 / PR #382 (755ac0f468a9)

2026-12-30：升版至 `1.9.16`；#354 / PR #374 (9f65bdfd93cf)、#371 / PR #376 (1332d8b770e5)、#365 / PR #377 (91738594af4a)、#366 / PR #378 (63650a8a0838)；随行维护者合入 #346 / PR #349 (4a6042e73eeb) 修复反馈脱敏误把无协议头斜杠文本替换为本地路径占位符、#345 / PR #348 (f62fb19a986a) feat: 任务节点改用可搜索、可筛选来源的模型选择浮层、#372 / PR #373 (0848d80be940) fix: 升级 MyGo 以内存句柄提供 Windows 剪贴板图片

2026-12-28：升版至 `1.9.15`；本次将 GPT Image 2.6 任务节点的保存格式、质量与复杂度改为逐行排布，避免默认节点宽度下标签与选中值被挤扁截断，并为质量与复杂度补充面向美术的白话说明（GitHub #351 / PR #352，Squash 合入 5ec9843；来源 Gitea kacha-feedback#23）。

2026-12-28：升版至 `1.9.14`；本次将高级设置里的模型来源管理改为紧凑总览与单来源详情，新增可搜索的本地预设目录与逐来源启停；来源详情按统一资格规则列出实际可用模型，停用来源不再参与自动选模并阻止新的付费提交，同时保留其已配置密钥、缓存与原有任务（GitHub #344 / PR #347，Squash 合入 7c54631；来源 Gitea kacha-feedback#22）。

2026-12-27：升版至 `1.9.13`；本次将反馈贡献者接入更新内容窗口的「感谢反馈」名单：保留离线内置基线，联网时匿名读取并去重合并通过 Kacha 提交反馈的非作者用户名，离线或读取失败时静默回退（GitHub #331 / PR #341，来源 Gitea kacha-feedback#21；Squash 合入 3c4a9d6）。

2026-12-26：升版至 `1.9.12`；本次为 #309 直发补丁：新增多模型来源管理与 GPT Image 2.6 Sunburst / Flare，支持在高级设置添加多个自带来源并分别配置前缀、地址、连接协议和密钥，逐来源测试连接与刷新模型；原有团队来源、旧画板与已存密钥继续可用。两款新模型支持文生图、最多 16 张参考图编辑、质量/复杂度调节、推荐或自定义尺寸、原生透明背景（限 PNG/WebP）及 PNG/JPEG/WebP 输出，并提供官方美元计费参考。各来源密钥独立受系统保护且不回显，同名模型标明来源并可分别选择；来源不可用时会提示并阻止提交，不会改用其他来源。修复视频任务尚在提交时取消后可能未通知服务方停止生成的问题（GitHub #309 / PR #339，最终 head cf16cee，Squash 合入 710b087）。

2026-12-26：升版至 `1.9.11`；本次集中完善画板整理与图片局部修改体验：补齐画板标签右键菜单、F2 快捷键与画板列表原地重命名入口，并改进图片区域框选预览、多下游任务切换及提示词区域引用体验（GitHub #337 / PR #338）。

2026-12-25：升版至 `1.9.10`；本次为过渡版正式发布：应用内自动更新改用更完整的签名校验与异常自动恢复机制；未接入新版内置更新器的 1.9.x 旧版用户只需手动下载安装一次最新版安装包（可跳过中间版本），原有数据根、画板与本机凭据保持不变，此后即可恢复应用内自动更新（#320；发布链 #317 / PR #332；真机验收 #319）。

2026-12-25：升版至 `1.9.9`；精简有更新时顶部工具栏的冗余状态文案（详细下载与安装进度统一由下方更新横幅展示），并让更新后的「看看改了什么」提示横幅在 8 秒后自动消失并记录已读（GitHub #330 / PR #334，来源 Gitea kacha-feedback#20）。

2026-12-25：升版至 `1.9.8`；修复自动宽高比在无参考图且当前档位不支持 1:1 时硬编码回落 1:1 导致尺寸不可解析的问题（无参考图时回落当前档首个可用预设），并按 MOSS 官方支持边界补齐 1K/2K 各 9 个常用尺寸预设及 256–2048 自定义边长区间（GitHub #325 / PR #328，来源 Gitea kacha-feedback#19）。

2026-12-24：升版至 `1.9.7`；收口 Rust 时代残留误导注释，补齐桌面存储 Go 与前端共享画板策略常量对齐测试及版本库卫生守卫（GitHub #314 / PR #322）；本版为内部工程质量改进，无业务功能变更。

2026-12-23：升版至 `1.9.6`；接入 MOSS 文生图双档模型（经济档 moss-image-base-1.0 与旗舰档 moss-image-sft-1.0，支持 1024×1024 与 2048×1024 两种尺寸，GitHub #300 / PR #310，来源 Gitea kacha-feedback#18），并修复反馈与诊断脱敏把普通网页链接误替换为占位文字的问题（GitHub #296 / PR #299，链接内敏感凭据与本机路径仍继续脱敏）。

2026-12-23：升版至 `1.9.5`；反馈提交不再匿名，改为携带 Gitea 账号名称与编号展示，便于开发者定位问题（PR #297，owner 直接升版）。

2026-12-23：升版至 `1.9.4`；修复反馈 OAuth access token 一小时过期后未自动续期、仍报「Gitea token 无效或权限不足」的问题，凭据改存 access token / refresh token / expires_at 并由 Go 侧单飞自动续期；旧版过期裸 token 与刷新被拒场景正确回到可重新授权状态，失败回执提供「重新授权 Gitea」入口。

2026-12-22：升版至 `1.9.3`；修复开启系统代理环境下桌面端访问局域网地址误走代理返回 502 的问题（PR #293，Closes #292）：将更新服务（列表/描述/安装器/签名）、反馈发送、反馈 OAuth 换取 token、模型网关请求与结果下载的默认 HTTP 客户端统一收口到共享直连策略，局域网/本地 IP、无点短主机名与 .local 域名自动直连，公网请求继续遵循系统代理（含 NO_PROXY）语义。

2026-12-12：升版至 `1.9.2`；将千问图片与 HappyWan 视频模型的官方帮助文档统一迁至 `docs.bailian.console.aliyun.com`（HappyWan 指向 `happywan-guide` 视频生成指南），并去掉视频模型分类与说明浮层中的「经济 / 旗舰」档位标签。

2026-12-12：升版至 `1.9.1`；校准全部 7 个内置模型的官方免登录说明页链接，并在模型说明、视频速度档位、生成任务运行区与运行确认弹窗上线基于能力表结构化计费规则的运行前人民币参考成本预估与大额视频不可撤回提示。

2026-12-12：升版至 `1.9.0`；合入规格 #278（#279–#287），新增 HappyWan 视频生成全链路（含文生视频、首帧/首尾帧、节点内「标准 / 极速」速度档位切换 `happywan` / `happywan-prime`、跨会话自动续轮、画板静态封面与预览播放、单视频另存与画板包导入导出），并完成真实团队网关探针与桌面真机验证。

2026-12-10：升版至 `1.8.7`；压平桌面壳死开关与冗余适配层，合并前端碎片模块与样式排版，并按主 owner 收口前后端测试，全仓代码净删约一半，功能保持不变。

2026-12-09：升版至 `1.8.6`；对照 LLM UI Smells 清单精简全界面提示文案、版本状态色、嵌套边框与图标，并重整右键菜单（新增节点复制与空白处粘贴、移除冗余及无效灰项、图片右键改用复制）。

2026-12-07：升版至 `1.8.5`；合入 #275，在生成任务节点按模型能力透出保存格式、AI 水印、提示词润色、生效提示词补充开关与默认折叠的调试详情，并同步更新悬停信息、发送确认与任务记录。

2026-12-03：升版至 `1.8.4`；合入 #274，将 MyGo 桌面框架与 `mygo-runtime` 从 `v0.9.0` 升级至 `v0.11.1`，并适配 Windows 剪贴板 `ReadText` 的 LF 换行归一化变更。

2026-12-02：升版至 `1.8.3`；合入 #273，在任务节点悬浮信息中显示脱敏后的失败原因和网关错误码，并将详情保存在任务结局记录中，重开画板仍可查看。独立验证者复跑基线红、修复后绿和真实 Chromium 悬浮层后在 PR 留下 PASS。

2026-11-29：升版至 `1.8.2`；在 `changelog.md` 顶部新增 `qinyuanj/kacha-feedback` 贡献者实名致谢（排除作者覃远杰，当前为叶潇彬），并按保留史实、去掉技术黑话与无变化套话的原则重写 0.1.0–1.8.2 全部版本说明。

2026-11-27：当前能力改看 `changelog.md` 的 1.8.0 节——规格 #261 精简了工作台入口、图片节点悬浮操作栏、工具栏与更新区；主题收敛为浅／深两态并默认浅色，浅色统一为米色语义层级；整板结果下载及其专属前后端链路已删除，画板包导入／导出、单结果保存、迭代动作、预览和自动更新继续可用。

| 版本 | 恢复来源 | 核对结果 |
| --- | --- | --- |
| 1.9.18 | #368 / PR #385 (e5af689f4c4c)、#369 / PR #387 (918ed931b7e8)、#370 / PR #388 (8e783640f520) | 集成验收 8e783640f520e732959b81ce62bb4bd835e50dbe，升版 PR 须通过 PR Verify 与同树核验 |
| 1.9.17 | #367 / PR #380 (553f17a3e473)、#375 / PR #382 (755ac0f468a9) | 集成验收 755ac0f468a9948f4c0950be2546c9ac2f8ec202，升版 PR 须通过 PR Verify 与同树核验 |
| 1.9.16 | #354 / PR #374 (9f65bdfd93cf)、#371 / PR #376 (1332d8b770e5)、#365 / PR #377 (91738594af4a)、#366 / PR #378 (63650a8a0838)；随行维护者合入 #346 / PR #349 (4a6042e73eeb) 修复反馈脱敏误把无协议头斜杠文本替换为本地路径占位符、#345 / PR #348 (f62fb19a986a) feat: 任务节点改用可搜索、可筛选来源的模型选择浮层、#372 / PR #373 (0848d80be940) fix: 升级 MyGo 以内存句柄提供 Windows 剪贴板图片 | 集成验收 63650a8a08380cca04ed74c8753e2333428a1002，升版 PR 须通过 PR Verify 与同树核验 |
| 1.9.15 | GitHub qinyuanj/kacha #351（PR #352，GPT Image 2.6 任务节点参数控件逐行排布与质量/复杂度白话说明；Squash 合入 5ec9843；来源 Gitea kacha-feedback#23） | PR #352 经本地 run-verify 与云端 PR Verify 通过后由维护者 Squash 合入；本次 Release Prep 由 factory_ctl.py 生成四文件版本同步，经 release-prep 路径门禁、release_gate 更新说明审查与云端 PR Verify 核验后发布。 |
| 1.9.14 | GitHub qinyuanj/kacha #344（PR #347，模型来源紧凑总览、预设目录、单来源启停与可用模型明细；Squash 合入 7c54631；来源 Gitea kacha-feedback#22） | PR #347 经两轮返工与冷审修订后由维护者确认 Squash 合入；本次 Release Prep 由 factory_ctl.py 生成四文件版本同步，经 release-prep 路径门禁、release_gate 更新说明审查与云端 PR Verify 核验后发布。 |
| 1.9.13 | GitHub qinyuanj/kacha #331（PR #341，合并 Kacha 反馈实时贡献者至更新内容致谢名单；Squash 合入 3c4a9d6；来源 Gitea kacha-feedback#21） | PR #341 经人工返工与独立双轴冷审通过后由 owner 批准 Squash 合入；本次 Release Prep 由 factory_ctl.py 生成四文件版本同步，经 release-prep 路径门禁、release_gate 更新说明审查、本地 changelog.test.ts 与云端 PR Verify 核验后发布。 |
| 1.9.12 | GitHub qinyuanj/kacha #309（PR #339，模型来源抽象 BYOK 与 GPT Image 2.6 Sunburst / Flare 接入；Squash 合入 710b087；负责人 2026-12-26 直接授权随下一正式补丁版发行） | PR #339 最终 head cf16cee 由负责人直接授权合入 main；本次 Release Prep 由 factory_ctl.py 生成四文件版本同步，经 release-prep 路径门禁、release_gate 更新说明审查、本地 changelog.test.ts 与云端 PR Verify 核验后发布。 |
| 1.9.11 | GitHub qinyuanj/kacha #337（PR #338，画板改名与标签管理、图片区域框选及提示词区域引用体验升级） | PR #338 经 owner 放行后 Squash 合入；本次 Release Prep PR 通过路径门禁、release_gate 审查与云端 PR Verify 后合入并签名发布。 |
| 1.9.10 | GitHub qinyuanj/kacha #320（过渡版正式发布）；含 #317 / PR #332 五件套签名发布链与 #319 真机跨代验收 | 本次 Release Prep PR 路径门禁与 release_gate 审查通过，云端 PR Verify（含 Playwright E2E）通过后合入；随后五件套签名构建、本地双验签、Gitea draft 原子翻正、匿名读回验签与一次性手动升级引导公告全部完成。 |
| 1.9.9 | GitHub qinyuanj/kacha #330（PR #334，精简工具栏更新提示与更新横幅自动消失，来源 Gitea kacha-feedback#20） | 顶栏更新入口与更新横幅自动关闭/手动关闭/卸载定时器清理测试经 PR #334 本地 verify.py 及云端 PR Verify 通过后合入；本次 Release Prep PR 路径门禁与 release_gate 审查通过，云端 PR Verify（含 Playwright E2E）通过后合入并签名发布。 |
| 1.9.8 | GitHub qinyuanj/kacha #325（PR #328，MOSS 自动宽高比回落修复与官方尺寸预设开放，来源 Gitea kacha-feedback#19） | 尺寸解析与自动回落契约测试、MOSS 尺寸请求构造与任务视图断言经 PR #328 本地 verify.py 及云端 PR Verify 通过后合入；本次 Release Prep PR 路径门禁与 release_gate 审查通过，云端 PR Verify（含 Playwright E2E）通过后合入并签名发布。 |
| 1.9.7 | GitHub qinyuanj/kacha #314（PR #322，共享画板策略契约对齐与跟踪树卫生守卫） | 内部代码清理、契约对齐测试与仓库卫生负向用例经 PR #322 云端 PR Verify 及本地 packaging/verify.py 验证合入；本次 Release Prep PR 路径门禁与 release_gate 审查通过，云端 PR Verify（含 Playwright E2E）通过后合入并签名发布。 |
| 1.9.6 | GitHub qinyuanj/kacha #300（PR #310，Gitea kacha-feedback#18 添加模型）与 #296（PR #299，链接脱敏误伤修复）；owner 2026-12-23 指令立即批量发版 | MOSS 接入已通过真实网关实测与 PR #310 云端 PR Verify，链接脱敏修复经 TS/Go parity 契约测试与 PR #299 验证合入；本次 Release Prep PR 路径门禁、release_gate 审查与 changelog.test.ts 通过，云端 PR Verify（含 Playwright E2E）通过后合入并签名发布。 |
| 1.9.5 | owner 要求反馈提交不再匿名，改为读取本机 Gitea token 解析用户 ID 与自定义名称展示到反馈里，计入下一版本并走 PR 合入 | 桌面用 token 调 `/api/v1/user` 取 `id` 与 `full_name`（空则回退 `login`），OAuth scope 补 `read:user`；解析不到身份不建单、旧 token 缺 scope 引导重新授权，预览与 issue 均展示名称与 ID。新增 Go 与前端契约测试，`python packaging\verify.py` 通过，PR CI 通过后合入。 |
| 1.9.4 | owner 2026-12-23 反馈发送报「Gitea token 无效或权限不足」，诊断后要求走 PR 合入发版 | 本机凭据 JWT `exp - iat = 3600` 且真实 Gitea 返回 401 已核实；过期自动续期、旧裸 token 可重新授权、刷新被拒回未授权与回执重新授权按钮测试先红后绿，`python packaging\verify.py --quality` 通过，PR CI（含 Playwright E2E）通过后合入并签名发布。 |
| 1.9.3 | GitHub qinyuanj/kacha #292 与 PR #293（owner 本人真机复现：系统代理开启且 NO_PROXY 不含 lzxsvn 时检查更新报「列出发行返回 502」，同源问题覆盖反馈与局域网模型网关） | 共享策略与 updateservice / feedbackservice / feedbackauth / gateway 假代理契约测试（NO_PROXY 清空、假代理返回 502 下局域网直连成功、公网仍遵循代理）由 PR #293 验证合入；本次 Release Prep PR 路径门禁与 changelog.test.ts 通过、云端 PR Verify（含 Playwright E2E）通过后合入并签名发布。 |
| 1.9.2 | owner 2026-12-12 要求：千问与 HappyWan 帮助文档迁至百炼文档站域名，并去掉视频模型分类后的「经济」标签后走 PR 合入发版 | 百炼文档链接均实测 HTTP 200 可访问；模型下拉「视频」分组与说明浮层契约通过 `python packaging\verify.py --quality` 与 Playwright E2E，走 PR CI 验证后合入并签名发布。 |
| 1.9.1 | owner 2026-12-12 要求：校准全部内置模型页面链接，并落地生成成本运行前预估方案后升版走 PR 合入 | 7 个内置模型免登录官方链接实测 HTTP 200 零跳转；结构化计费契约、节点实时预估与确认弹窗汇总均通过 `python packaging\verify.py --quality` 与 Playwright E2E，走 PR CI 验证后合入。 |
| 1.9.0 | spec #278 及子票 #279–#287（接入 HappyWan 视频生成模型与 `happywan-prime` 极速档位）；owner 验收调试版后要求升版走 PR 发布 | 已按真实团队网关探针归档 32 份脱敏夹具并完成桌面真机端到端生成、播控与重开续轮验收；`python packaging\verify.py --quality` 与 Playwright E2E 通过，走 PR CI 验证后合入。 |
| 1.8.7 | owner 2026-12-10 要求：删掉一半代码并保持功能不变，升版至 1.8.7 后走 PR 合入 | 全仓净删 41,859 行（-50.06%），`python packaging\verify.py --quality` 全量门禁通过，走 PR CI 验证后合入。 |
| 1.8.6 | owner 2026-12-09 要求：按 LLM UI Smells 清单精简界面文案、状态色、边框与图标，并优化右键菜单（增复制/粘贴、去无用项），升版至 1.8.6 | `python packaging\verify.py --quality` 全量门禁通过，走 PR 合入后发布。 |
| 1.8.5 | #275：透出发往模型的提示词补充与请求参数（按模型能力收敛） | 已按火山方舟官方接口文档收敛各模型支持选项（仅 5.0 pro 露出提示词润色且移除不存在的关闭项），`python packaging\verify.py --quality` 与 Playwright E2E 通过，PR CI 通过。 |
| 1.8.4 | #274：升级 MyGo 与 `mygo-runtime` 至 `v0.11.1` | 剪贴板读回 LF 归一化适配与回归测试通过，`python packaging\verify.py --quality` 与临时 NSIS 安装器编译均通过。 |
| 1.8.3 | #273：生成失败时尽可能把错误原因显示到界面上 | 单份与多份悬浮信息显示脱敏详情，`outcome.json` 旧记录继续兼容；独立验证者 PASS，PR CI 通过。 |
| 1.8.2 | owner 2026-11-29 要求：更新内容顶部添加 `qinyuanj/kacha-feedback` 贡献者中文名致谢，并全量重写历史更新说明 | 顶部致谢静态维护在 `changelog.md` 并常驻于弹窗标题下方；35 个版本索引、来源表与守护测试同序对齐，`python packaging\verify.py --quality` 通过。 |
| 1.8.1 | commit `1e55e71`（`ba6b6c4..0cfc66c` 修复批次）及 Gitea `qinyuanj/kacha-cd` tag `v1.8.1` | 用户可见改动按该范围提交说明核对并归纳为创作者语言；CI、验证脚本与测试清理不写入用户说明。 |
| 1.8.0 | spec #261 及子票 #262–#269；owner 要求全部完成后升版发布 | 八张票据的工作台集成测试、Go 绑定与桌面测试、真实浏览器计算色／键盘／弹层几何 e2e 均通过；`python packaging\verify.py --quality` 通过，未运行变异测试。 |
| 1.7.3 | owner 2026-11-26 要求直接处理 Gitea `kacha-feedback` 的开放反馈 #17、#16 并升版；#260 删除反馈中继并直连 Gitea | 连线修复由真实 React Flow 浏览器回归覆盖；米色画布及节点、用户连线、系统连线对比度由样式契约测试覆盖。反馈中继删除与直连改造按 owner 决定未运行测试、构建或真实反馈冒烟。 |
| 1.7.2 | owner 2026-11-24 确认：反馈 Gitea token 支持一键授权，自动更新去掉手动下载选项 | 授权链由 Go 侧 OAuth2/PKCE 单测和反馈发送 token 注入测试覆盖；更新入口由组件测试断言不再出现手动下载链接。 |
| 1.7.1 | owner 2026-11-24 要求：资源管理器粘贴画板图片直接保存，并把占横向空间的主题文字按钮换成三态图标 | 修复来自 `desktop/internal/clipboard` 的图片复制结局与剪贴板数据测试；改进来自调试版真机截图；发布链只按本机资产与 Gitea Release 证据判定。 |
| 1.7.0 | spec #248（移除阶段 / 定稿 / 整理）及 #249、#250、#251、#252、#253、#256 的实施 | 只记用户可见的移除与旧画板处理；能力边界与旧数据去向见 [ADR 0028](../adr/0028-remove-stages-finalize-and-tidy.md)。 |
| 1.6.12 | commit `2357cd7`：浅色框选填充由不透明 `--accent-soft` 换成半透明 `--selection-fill`（暗色 16% 不变、浅色 12%） | 只记用户可见的一处修复；契约守卫在 `client/src/styles/tokens.contract.test.ts`，暗色逐像素不变。 |
| 1.6.11 | #241（恢复 #218 双主题工作台）、#244（样式票 #224/#226/#242/#243）、#229（反馈预览绑定与 Bearer 脱敏）、#228（网关单图上限 30 MiB） | 只记用户可见改动；#227 与 #232–#240 是内部测试清理，不写入用户说明。 |
| 1.6.10 | #214：用户自带 Gitea token、服务端不持有统一写 token 的文档与门禁 | 直接需求，无外部文档依赖 |
| 1.6.9 | #211：反馈作为可选联网能力进入首屏，诊断包可随反馈内存上传，高级设置可覆盖中继地址 | 直接需求，无外部文档依赖 |
| 1.6.8 | owner 2026-11-21 要求：检查更新按钮跟随状态，绿=已是最新、红=有更新 | 直接需求，无外部文档依赖 |
| 1.6.7 | owner 2026-11-21 验收 1.6.6 后提出：更新入口移到首页版本号旁，空闲自动安装倒计时改 15 秒 | 直接需求，无外部文档依赖 |
| 1.6.6 | 当前桌面说明；参考图数纠正依据：火山 Ark 官方 Seedream 5.5 文档（图层拆分为单张拆解、最多 10 张属于图生 RGBA、max_images 是输出数 [2,100] 默认 30），火山引擎国际站 ModelArk API 文档交叉验证「Only one image is supported」 | 另含两项 UI 清理：折叠边、备份提示。 |
| 1.6.5 | 当前桌面说明；修复来源：真机验收发现的排程未重排（`updateScheduler.reschedule` 从未在生产代码里被调用）与下载中被插队；改进来源：owner 2026-11-20 提出的三项（更新后自动打开、图标、检查间隔 15 分钟） | 能力状态只放开 5.5；5.0 pro 保持待测。 |
| 1.6.4 | 当前桌面说明；修复来源：2026-11-20 真机验收的 `detail` 日志（`Client.Timeout exceeded while awaiting headers`），`desktop/internal/gateway/request.go` 按请求性质分超时 | 只记超时区分这一处修复；能力状态沿用 1.6.2 节。 |
| 1.6.3 | 当前桌面说明；修复来源：commit `1f85e81`（失败日志补 `detail` 字段，结果图校验报错带字节数与开头字节） | 只记诊断可读性这一处修复；能力状态沿用 1.6.2 节。 |
| 1.6.2 | 当前桌面说明；对应合入：#174（Seedream 5.5）、#177（链式编辑默认一致性）、#175（拆分图层输出张数）、#182（透明背景按声明判定）、#180（主界面更新状态）、#176（拆分场景输入约束就地拦截）、#195（依赖未装全先报原因）、#193（门禁摘掉变异测试） | 只记自 1.6.1（2026-11-17 发布）以来合入的改动；标「待验证」的条目以真实网关的真机验收为准，见 `docs/release/ACCEPTANCE-179-RUNBOOK.md`。 |
| 1.6.1 | 当前桌面说明；修复来源：PR #171 / commit `10a5b56`（`release.go` 的附件地址改取 `browser_download_url`，`release_payload_test.go` 固定真实报文） | 只记更新通道修复与 1.6.0 需手动覆盖安装的提示；其余能力沿用 1.6.0 节。 |
| 1.6.0 | 当前桌面说明；内置发布者公钥（`desktop/internal/updateservice/publisher_key.txt`）与 `packaging/RELEASE_164.md` | 只记更新通道变化；功能条目沿用 1.5.0 节，不重复转写历史能力。 |
| 1.5.0 | 当前桌面说明；迁移前同号旧稿：commit `7a8e8fe` 的 `docs/release/web-changelog.md` | 同号合并为一节；按当前桌面实际能力改写并标注尚不可用能力，旧稿不复制为当前证据。 |
| 1.4.0 | commit `7a8e8fe` 的 `docs/release/web-changelog.md`；tag `v1.4.0` | 已逐条转写为新增 / 改进分组，标题与版本一致。 |
| 1.3.1 | commit `7a8e8fe` 的 `docs/release/web-changelog.md`；tag `v1.3.1` | 已逐条转写，修复条目保留。 |
| 1.3.0 | commit `7a8e8fe` 的 `docs/release/web-changelog.md`；tag `v1.3.0` | 已逐条转写；当时的 10 块画板位与归档说明保留历史语境。 |
| 1.2.0 | commit `7a8e8fe` 的 `docs/release/web-changelog.md`；tag `v1.2.0` | 已逐条转写。 |
| 1.1.1 | commit `7a8e8fe` 的 `docs/release/web-changelog.md`；tag `v1.1.1` | 已逐条转写；管理员恢复措辞保留当时语境。 |
| 1.1.0 | commit `7a8e8fe` 的 `docs/release/web-changelog.md`；tag `v1.1.0` | 已逐条转写。 |
| 1.0.0 | commit `7a8e8fe` 的 `docs/release/web-changelog.md`；tag `v1.0.0` | 已逐条转写；网页版与服务端措辞保留当时语境。 |
| 0.3.2 | tag `v0.3.2` / commit `bcbc3c7` 的 `docs/release/release-notes-0.3.2.md`；`packaging/README.md` 同一提交 | 已核对小写输出目录变更与发布约定；历史发行资料只作来源，不恢复旧打包链。 |
| 0.3.1 | tag `v0.3.1` / commit `ea7a780` 的 `docs/release/release-notes-0.3.1.md` | 已核对 Flash、区域、透明背景、图层与 Lite 退役说明。 |
| 0.3.0 | commit `b283724` 的 `docs/release/release-notes-0.3.0.md`（该版无本地 tag） | 已核对 NSIS 安装器、签名更新、检查周期与更新前保护说明；历史流程不作为当前桌面已交付证据。 |
| 0.2.2 | tag `v0.2.2` 的 `docs/release/release-notes-0.2.2.md` | 已核对更名、不可运行原因和测试连接提示。 |
| 0.2.1 | tag `v0.2.1` 的 `docs/release/release-notes-0.2.1.md` | 已核对自动宽高比、尺寸常驻与手填比例。 |
| 0.2.0 | tag `v0.2.0` 的 `docs/release/release-notes-0.2.0.md` | 已核对 v2 首个版本、画板、模型、图层、画板包与诊断说明；安装平台措辞保留当时语境。 |
| 0.1.0 | tag `v0.1.0` 的 `docs/release/release-notes-0.1.0.md` | 历史索引继续核对后补入；已核对首个本地工作台、明文 HTTP 与未签名包的当时约束。 |

## 核对方法

- `git show <来源>` 逐版读取原文，按「新增 / 改进 / 修复」重排为用户可扫读的一条一句；不新增当时没有的功能描述。
- 一级标题只保留版本号，完整索引由 `client/src/core/changelog.test.ts` 与本表同序守护；解析器同时拒绝重复和乱序。
- 尚未发布版本只允许作为未收录的源码改动存在，正常发行时先取产品版本再写入对应标题；弹窗只显示当前及更早版本。
