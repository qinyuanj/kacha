# Seedream 5.0 pro / 5.5 版权政策拦截（400 OutputImageSensitiveContentDetected.PolicyViolation）合规调研

本文件记录火山引擎方舟（Volcengine Ark）与 BytePlus ModelArk 一手官方文档中，关于 `Seedream 5.0 pro`、`Seedream 5.5` 模型返回 `HTTP 400` 错误码 `OutputImageSensitiveContentDetected.PolicyViolation`（`The request failed because the output image may be related to copyright restrictions`）的协议事实、合规排查与工程处理建议。

- **文档原读取日**：2026-12-02
- **调研范围与合规边界**：仅涵盖官方错误码规范、触发阶段与计费说明、减少误报的合规创作与授权申诉路径，以及客户端/服务端工程错误处理；不涉及任何规避版权保护或绕过内容审核机制的做法。
- **证据边界**：官方协议事实与仓库源码现状分开记录；模型官方支持的能力或响应字段不自动代表团队 new-api 网关已实测透传，网关边界见 [团队网关契约](../contracts/team-gateway-contract.md)。

---

## 1. Seedream 5.0 pro / 5.5 官方模型身份与生命周期

### 1.1 一手文档事实

火山引擎方舟国内站与 BytePlus ModelArk 国际站均已正式上线 `Seedream 5.0 pro` 与 `Seedream 5.5`（非虚构或未公开型号），两站点的模型 ID 前缀不同：

| 模型系列 | 火山方舟国内站 Model ID | BytePlus ModelArk 国际站 Model ID | 状态说明 |
| --- | --- | --- | --- |
| Seedream 5.5 | `doubao-seedream-5-5-261028` | `dola-seedream-5-5-261028` | 现役旗舰，支持多轮交互编辑、原生 RGBA 透明图、图层拆分（底图 + 最多 99 层及富文本 OCR） |
| Seedream 5.0 pro | `doubao-seedream-5-0-pro-260628` | `dola-seedream-5-0-pro-260628` | 现役旗舰，支持交互编辑与图层拆分（底图 + 最多 16 层） |
| Seedream 5.0 flash | `doubao-seedream-5-0-flash-260915` | `dola-seedream-5-0-flash-260915` | 现役经济档，支持交互编辑与图层拆分（底图 + 最多 16 层） |
| Seedream 5.0 lite | `doubao-seedream-5-0-lite-260128` / `doubao-seedream-5-0-260128` | `seedream-5-0-260128` / `seedream-5-0-lite-260128` | 国内站已纳入第十批模型下线公告，EOS 时间 `2026-11-24 14:00 (UTC+8)`，到期关停，建议迁移至 `doubao-seedream-5-0-pro-260628`；国际站截至 2026-12-02 仍在模型列表中 |

来源：
- [火山方舟模型列表](https://docs.volcengine.com/docs/ark/model-list)
- [火山方舟模型下线公告](https://docs.volcengine.com/docs/ark/model-deprecation-notice)
- [BytePlus ModelArk Model List](https://docs.byteplus.com/en/docs/ModelArk/model-list)

### 1.2 与本仓库能力表对照

本仓库 `client/src/core/capabilities.builtin.json` 已登记上述三个国内站现役模型 ID（`doubao-seedream-5-0-flash-260915`、`doubao-seedream-5-0-pro-260628`、`doubao-seedream-5-5-261028`）；各模型在当前桌面端是否开放生成以能力表与 [团队网关契约](../contracts/team-gateway-contract.md) 为准。

---

## 2. 官方错误码定义与安全审核分类体系

### 2.1 目标错误码的官方定义（一手文档事实）

在火山方舟与 BytePlus ModelArk 的官方错误码表中，目标报错的完整定义完全一致：

| 字段 | 官方取值 |
| --- | --- |
| HTTP 状态码 | `400` |
| 错误类型 (`type`) | `BadRequest` |
| 错误码 (`error.code`) | `OutputImageSensitiveContentDetected.PolicyViolation` |
| 错误信息 (`error.message`) | `The request failed because the output image may be related to copyright restrictions. Request ID: {id}.` |
| 官方中文含义 / 建议 | 「生成的图片可能涉及版权限制，请您更换输入内容后重试。」 |
| 官方英文说明（BytePlus） | "The generated image may be related to copyright restrictions. Please replace the input content and try again." |

来源：
- [火山方舟错误码](https://docs.volcengine.com/docs/ark/error-codes)
- [BytePlus ModelArk Error Codes](https://docs.byteplus.com/en/docs/ModelArk/error-codes)

### 2.2 同族内容审核错误码对照（一手文档事实）

火山方舟将内容安全审核错误按**触发阶段（Input / Output）**、**内容模态（Text / Image / Video / Audio / File）**和**违规子类型（无后缀 / `.PolicyViolation` / `.PrivacyInformation` / `.DeepFake`）**拆分为结构化错误码，同时为“自定义内容安全护栏（火山风控）”定义了独立的 `*RiskDetection` 系列：

| 错误码 (`code`) | HTTP / Type | 触发阶段与模态 | 官方含义 |
| --- | --- | --- | --- |
| `InputTextSensitiveContentDetected` | 400 / `BadRequest` | 输入文本 | 输入文本可能包含敏感信息，请更换后重试 |
| `InputImageSensitiveContentDetected` | 400 / `BadRequest` | 输入图片 | 输入图像可能包含敏感信息，请更换后重试 |
| `OutputImageSensitiveContentDetected` | 400 / `BadRequest` | 输出图片 | 生成的图像可能包含敏感信息，请更换输入内容后重试 |
| `InputTextSensitiveContentDetected.PolicyViolation` | 400 / `BadRequest` | 输入文本（版权） | 输入文本可能涉及版权限制，请更换后重试 |
| `InputImageSensitiveContentDetected.PolicyViolation` | 400 / `BadRequest` | 输入图片（版权） | 输入图片可能涉及版权限制，请更换后重试 |
| `OutputImageSensitiveContentDetected.PolicyViolation` | 400 / `BadRequest` | **输出图片（版权）** | **生成的图片可能涉及版权限制，请更换输入内容后重试** |
| `InputImageSensitiveContentDetected.PrivacyInformation` | 400 / `BadRequest` | 输入图片（肖像/真人） | 输入图片可能包含真人，请更换后重试 |
| `OutputImageSensitiveContentDetected.DeepFake` | 400 / `BadRequest` | 输出图片（伪造证件） | 输出图片可能涉及伪造证件/凭证风险，请更换后重试 |
| `InputTextRiskDetection` / `InputImageRiskDetection` / `OutputImageRiskDetection` | 400 / `BadRequest` | 自定义护栏（火山风控） | 命中企业配置的火山引擎内容风险识别策略；消息体包含 `ARKRequest ID`、`CSDRequestId`、`Label`、`SubLabel` |

来源：
- [火山方舟错误码](https://docs.volcengine.com/docs/ark/error-codes)
- [BytePlus ModelArk Error Codes](https://docs.byteplus.com/en/docs/ModelArk/error-codes)
- [内容安全护栏](https://docs.volcengine.com/docs/ark/content-safety-guardrails)

---

## 3. 触发阶段、计费边界与官方合规机制

### 3.1 输入审核 vs 输出后置审核

从官方错误码体系与响应结构可以确认（[错误码](https://docs.volcengine.com/docs/ark/error-codes)、[图片生成 API](https://docs.volcengine.com/docs/ark/image-generation-api)）：

1. **后置拦截特征**：返回 `OutputImageSensitiveContentDetected.PolicyViolation`（而非 `InputText*` 或 `InputImage*`）说明输入的提示词与参考图已经通过了前置输入审核，模型实际执行了图像生成，但**最终生成的图像产物在输出审核阶段命中了平台的版权限制检测**。
2. **错误载体形态**：
   - 在常规单图生成（以及 `Seedream 5.0 pro` / `5.5` 当前默认调用方式）下，整个请求未能产出有效图片时，响应返回 HTTP `400` 并在顶层返回 `error` 对象（`error.code`、`error.message`）。
   - 在组图生成场景下（官方 API 文档当前标注 `data.error` 仅 `Seedream 4.0` 支持），若单张图因审核不通过失败，该项返回 `data.error`，同请求内其余图片仍会继续生成；若为内部服务异常（500）则中止后续任务。

### 3.2 计费规则与未明示边界（一手文档事实）

根据 [火山方舟模型定价](https://docs.volcengine.com/docs/ark/model-pricing)、[BytePlus ModelArk Pricing](https://docs.byteplus.com/en/docs/ModelArk/model-pricing) 与 [图片生成 API](https://docs.volcengine.com/docs/ark/image-generation-api)：

- **输出图不计费**：中英文官方定价文档均明确写明——「因审核等原因未成功输出的图片不计费」（"Images that are not successfully output due to reasons such as content moderation are not billed."）。API 响应字段 `usage.generated_images` 也注明「模型成功生成的图片张数，不包含生成失败的图片。仅对成功生成图片按张数进行计费」。
- **输入图单价差异与边界**：
  - 火山方舟国内站：`doubao-seedream-5-5` 输入图按 `0.05 元/张` 计费；`doubao-seedream-5-0-pro` 首张输入图免费、第 2 张起 `0.02 元/张`；`doubao-seedream-5-0-flash` 输入图免费。
  - BytePlus 国际站：`dola-seedream-5-5-261028` 输入图 `$0.008/张`；`dola-seedream-5-0-pro-260628` 首张免费、第 2 张起 `$0.003/张`；`dola-seedream-5-0-flash-260915` 免费。
  - 计费公式为 `单次请求费用 = Σ（每张输入图片 × 输入图单价）+ Σ（每张输出图片 × 对应档位的输出图单价）`。
  - **公开文档未明确点**：当整个请求因 `OutputImageSensitiveContentDetected.PolicyViolation` 返回 HTTP `400` 且无 `usage` 字段时，`Seedream 5.5` / `5.0 pro` 的多张输入图费用是否一并免除，公开定价与 API 文档未作明文说明，需以账单明细或向火山引擎技术支持工单核实为准。

### 3.3 平台现有合规机制核查（一手文档事实）

在火山方舟公开文档中，与内容安全、版权合规直接相关的机制共有三项，各自适用边界清晰：

1. **终端用户风控标识 `safety_identifier`**（[图片生成 API](https://docs.volcengine.com/docs/ark/image-generation-api)）
   - **支持模型**：明确支持 `Seedream 5.5`、`Seedream 5.0 pro`、`Seedream 5.0 flash`。
   - **作用**：传入不超过 64 字符的单个终端用户唯一哈希标识（如用户名、用户 ID 或邮箱的哈希，避免泄露隐私），用于协助平台识别应用内可能违反使用政策的特定终端用户，避免将个别用户的违规风险扩散到整个企业账号；响应会原样回传该字段。
   - **边界**：它用于风控归因与隔离，**不会**放宽或关闭模型的版权限制审核。
2. **内容安全护栏——自定义方案**（[内容安全护栏](https://docs.volcengine.com/docs/ark/content-safety-guardrails)、[自定义内容审核机制承诺函](https://docs.volcengine.com/docs/ark/commitment-for-custom-content-moderation-mechanism)）
   - **适用范围**：当前仅支持**推理 API** 的**生图、生视频、生 3D 模型**，且要求火山方舟、火山引擎内容风险识别（火山风控）与 TOS 对象存储在同一火山引擎主账号下。
   - **机制与法律责任**：企业订购火山风控服务、在推理点绑定自定义策略并签署《自定义内容审核机制承诺函》后，由企业自行承担内容合法合规审核责任，拦截错误码变为 `Input*RiskDetection` / `Output*RiskDetection`。
   - **公开文档未明确点**：《内容安全护栏》写明「在豆包模型原生安全能力之上」提供护栏能力，而《承诺函》提及「接入自定义内容审核策略并关闭方舟模型安全内容审核策略」；公开文档未明示开启自定义护栏后，Seedream 模型的 `.PolicyViolation` 版权后置检测是否随之关闭或仍作为模型底层/平台底线保留。**注意**：任何绕过平台合规审核或侵权使用的行为均违反服务条款，自定义护栏仅用于企业具备自建合规风控能力时的正规配置，且生效范围必须向火山风控/方舟客户经理核实。
3. **方舟版权库与版权和人像素材**（[版权和人像素材使用规则](https://docs.volcengine.com/docs/ark/copyright-and-portrait-material-usage-rules)、[使用版权库生成视频](https://docs.volcengine.com/docs/ark/generate-copyright-video)）
   - **当前公开范围**：公开教程仅覆盖方舟体验中心基于 `Doubao Seedance 2.0 / 2.5` 的视频生成（真人版权与视觉版权，需先在控制台「开通管理 → 版权 IP 商用」开通并领用授权素材）。
   - **规则约束**：《版权和人像素材使用规则》第 4 条明确规定，包括「超出标签限定的使用场景、使用限制账号类型的素材、在免费使用阶段商业化使用、**绕过平台审核机制**」在内的违规行为均由用户独立承担全部法律与赔偿责任，平台有权暂停或终止账号并追偿。
   - **公开文档未明确点**：截至 2026-12-02，公开文档中未见面向 `Seedream 5.0 pro` / `5.5` 的独立「版权库 API」或「自有授权 IP 生图白名单自助接入」文档。

---

## 4. 合规排查、减少误报与申诉流程

> 以下区分「一手文档给出的官方处置路径」与「面向原创创作的合规排查建议」。所有建议均以尊重第三方知识产权为前提，旨在定位为何合法创作会意外命中输出版权检测并降低误报率。

### 4.1 常见触发与误报成因分析（工程实践归纳）

由于 `OutputImageSensitiveContentDetected.PolicyViolation` 发生在**图像生成之后**，即使提示词里没有明写受保护品牌名，只要生成画面在视觉特征上与受版权/商标保护资产高度重合，仍可能被后置检测拦截：

1. **直接或间接指向受保护 IP / 角色 / 作品**：提示词包含动漫/游戏/影视角色名、作品名、标志性服装配色与专属道具组合，导致生成图在人物外形或设定上落入知名 IP 范围。
2. **商标、品牌包装与标志性视觉资产**：画面中出现知名商业 Logo、品牌字标、特定消费品包装外观、知名汽车外观或具有高辨识度的受保护 IP 衍生形象。
3. **特定画师或工作室风格指向**：指定特定商业工作室或受保护视觉体系名称，模型生成的构图、角色脸型或渲染特征容易与受版权保护原作高度相似。
4. **图生图 / 多轮编辑中的参考图继承**：输入参考图本身包含受保护角色、带有水印/Logo 的素材或二次创作元素；在 `Seedream 5.0 pro` / `5.5` 的多轮连续编辑、局部重绘或图层拆分中，即使本轮只改背景或文字，未编辑区域保留了受保护主体，输出整图仍可能触发输出版权审核。
5. **组合特征无意撞车（假阳性 / 误报）**：完全原创的通用描述（例如特定配色 + 动物拟人 + 服饰组合）在采样后偶然生成与某知名卡通形象高度相似的外观，触发后置检测。

### 4.2 合规排查与内容改进要点

1. **排查输入参考图来源**：优先对多图/编辑任务做最小隔离——确认每张参考图均为自有原创或已获清晰授权的无商标、无第三方 IP 图像；清理参考图角落的品牌 Logo、水印或海报背景元素。
2. **将 IP / 品牌指代替换为原创视觉要素**：改用客观、通用的外观属性描述（材质、几何造型、色彩搭配、光影、时代/艺术流派等通用特征），确保最终视觉设计属于原创而非既有受保护角色/品牌的再现。
3. **多轮编辑与图层拆分时检查保留区域**：若多轮编辑中某一轮开始触发输出版权拦截，回溯上一轮结果是否出现了与受保护视觉元素趋同的细节，从干净的中间版本重新迭代。
4. **拥有合法商业 IP 授权的场景**：若业务本身已获得某品牌/IP 权利人的书面商用授权，**不要**试图通过改写提示词规避检测，而应携带授权证明文件与失败请求的 `Request ID`，通过火山引擎控制台工单或商务客户经理确认是否存在官方合规授权核验或专有部署方案。

### 4.3 疑似误判的官方申诉路径（一手文档依据）

火山方舟错误码文档在多处版权/敏感拦截说明中（如 `InputFileSensitiveContentDetected.PolicyViolation`）给出了统一的误判反馈方式（[错误码](https://docs.volcengine.com/docs/ark/error-codes)）：

- 确认内容本身完全原创且无侵权风险时，**完整保留响应中的 `Request ID`**（位于 `error.message` 末尾 `Request ID: {id}.`），通过火山引擎工单系统或联系平台管理员提交误判复核申请。

---

## 5. 本仓库现状与工程错误处理建议

### 5.1 本仓库源码现状（第一手源码依据）

检查 `kacha` 当前网关与运行器实现，确认现状如下：

1. **所有非 401/429 的 4xx 均归入通用 `rejected`**：
   - `client/src/core/gateway.ts`（L155-L185）中，`categoryForStatus` 将 HTTP `400` 统一映射为 `rejected`，任务节点失败徽标通过 `ERROR_CATEGORY_LABELS` 显示为「网关拒绝」，尚未区分版权政策拦截（`.PolicyViolation`）、一般敏感内容拦截与参数错误。
2. **未解析 `error.code`，且 120 字符截断可能裁掉上游 `Request ID`**：
   - `client/src/core/gateway.ts`（L458-L462）的 `httpFailure` 仅读取 `parsed?.error?.message`，并截断为前 `120` 字符（`message.slice(0, 120)`），**未读取 `parsed?.error?.code`**。
   - `OutputImageSensitiveContentDetected.PolicyViolation` 的标准报错消息为 `The request failed because the output image may be related to copyright restrictions. Request ID: {id}.`（不含 ID 已约 100 字符），经 new-api 网关转发若额外拼装前缀或附加字段，`slice(0, 120)` 会直接截断末尾的方舟上游 `Request ID`，导致误判排查与工单申诉缺少上游追踪号。
   - 当前仅从响应头采集网关侧 `X-Oneapi-Request-Id`（`client/src/core/gateway.ts` L475），并在 `client/src/core/runner.ts`（L230-L233）记为 `gateway_request_id`。
3. **重试边界与契约一致**：
   - `docs/contracts/team-gateway-contract.md` 与 `client/src/core/runner.ts`（L220-L221）已明确不对 `400` 拒绝做自动重发或自动换模型（仅特定 429 路径存在退避，且 Flash 拒绝含 429 均不自动重发）。这一点与内容安全/版权拦截的最佳实践一致。

### 5.2 工程错误处理建议（未在当前桌面实现，供后续排期参考）

> 说明：以下为基于官方错误码规范与 `kacha` 架构整理的设计建议，**不代表当前桌面端已实现**。若团队 new-api 网关对上游 `error.code` 有重写或封装，实施前应先采集一份真实脱敏 400 夹具核对报文形状。

1. **结构化解析 `error.code`（主码 + 子码）**：
   - 优先解析响应体中的 `error.code`（以及可选的 `error.type`），按 `.` 拆分为主码与子码（如主码 `OutputImageSensitiveContentDetected`，子码 `PolicyViolation`），避免仅靠匹配英文 `error.message` 子串产生脆弱耦合。
   - 分类映射建议（同时面向用户给出可执行、不泄密的中文提示）：
     - `OutputImageSensitiveContentDetected.PolicyViolation`：提示「输出图片可能涉及版权限制，请修改提示词或更换参考图后重试」，保留当前任务草稿与参考图链接以便用户调整。
     - `InputTextSensitiveContentDetected.PolicyViolation` / `InputImageSensitiveContentDetected.PolicyViolation`：明确指向「输入文本」或「输入参考图」涉及版权限制，缩小用户排查范围。
     - `InputImageSensitiveContentDetected.PrivacyInformation`：提示「输入参考图可能包含真人肖像限制，请更换参考图」。
     - `OutputImageSensitiveContentDetected.DeepFake`：提示「输出内容触发伪造证件/凭证风险拦截，请修改输入」。
     - `*SensitiveContentDetected`（无子码）或 `*RiskDetection`：提示「内容未通过安全审核，请调整提示词或参考图后重试」。
2. **先提取上游追踪号，再做日志截断**：
   - 在 `httpFailure` 截断 `error.message` 之前，单独保存 `error.code`（脱敏枚举/白名单字符串）并正则提取 `Request ID:\s*([A-Za-z0-9_-]+)`（以及自定义护栏可能返回的 `ARKRequest ID` / `CSDRequestId`）写入诊断日志字段（如 `upstream_error_code`、`upstream_request_id`），同时维持现有不记录完整提示词与密钥的脱敏纪律。
3. **严格的重试与批量队列边界**：
   - **禁止对相同输入自动重试**：对 `400` 审核/版权拦截不做后台自动重发，也不应静默切换其他模型代发（避免违反模型身份契约、引发重复违规风控或产生非预期结果）。
   - **仅在用户修改输入后允许再次提交**：允许用户调整提示词或替换参考图后手动重新生成；如未来存在批量任务并发队列，命中连续政策拦截时应中止后续相同模板任务而非持续刷错。
4. **多用户网关场景下的 `safety_identifier` 考量**：
   - `kacha` 当前为单机优先客户端并通过团队统一 new-api 网关出口访问模型。若团队网关面向多名内部成员共用同一火山方舟主账号，建议在**团队网关层**（而非客户端明文配置）为每个登录/持钥成员注入稳定的不可逆哈希 `safety_identifier`（≤ 64 字符），以便火山方舟进行终端用户级风控隔离；是否支持透传该字段需结合网关实测确认。

---

## 6. 公开一手文档未明确 / 待核实事项

截至 2026-12-02，以下 4 项在火山方舟与 BytePlus ModelArk 公开一手文档中未见明文定论，需通过实测账单或火山引擎工单 / 商务渠道确认：

1. **400 输出拦截时的输入图计费归属**：官方文档明确「因审核等原因未成功输出的图片不计费」，但未明文写明在 `Seedream 5.5`（输入图 0.05 元/张）或 `Seedream 5.0 pro`（第 2 张起 0.02 元/张）整次请求因输出版权拦截返回 HTTP `400` 时，输入图部分是否免收。
2. **自定义内容安全护栏与 `.PolicyViolation` 的覆盖关系**：《内容安全护栏》与《自定义内容审核机制承诺函》未明示接入火山风控自定义护栏后，Seedream 模型底层的版权限制检测（`.PolicyViolation`）是否仍会独立触发。
3. **Seedream 生图专属的商用授权 IP 白名单通道**：公开文档仅记录了 `Doubao Seedance 2.0 / 2.5` 在体验中心使用「版权库」的流程，未公开面向 `Seedream 5.0 pro` / `5.5` 的生图版权库 API 或企业自有授权 IP 核验接口。
4. **团队 new-api 网关对 `error.code` 与上游 `Request ID` 的透传形态**：仓库现有夹具尚未包含 `OutputImageSensitiveContentDetected.PolicyViolation` 的真实脱敏 400 响应样本，实施精细化错误解析前需确认团队网关是否原样透传 `error.code` 及 `error.message`。

---

## 7. 一手来源索引

火山引擎国内站文档原文通过官网文档中心公开接口读取（读取日：2026-12-02）：

```text
https://www.volcengine.com/api/doc/getDocDetail?LibraryCode=ark&DocumentCode=<code>
```

下表 SHA-256 对应当日抓取保存的原始 Markdown UTF-8 字节（用于核验原协议依据，不代表团队网关实测）：

| 平台与官方页面 | DocumentCode / 路径 | 原始 Markdown SHA-256 |
| --- | --- | --- |
| 火山方舟 · [错误码](https://docs.volcengine.com/docs/ark/error-codes) | `error-codes` | `12b33ad574f8bde89b4ad093fab09b917e32749175f153b81aa901c1f4bbd0c4` |
| 火山方舟 · [图片生成 API](https://docs.volcengine.com/docs/ark/image-generation-api) | `image-generation-api` | `38dfe27f7a1269c7ac5fe29969af16ea9af7dca61b8c62cbb4b711d742a16b58` |
| 火山方舟 · [模型列表](https://docs.volcengine.com/docs/ark/model-list) | `model-list` | `a56f0e87e4120a1b78b1c9a700953b375044148140ae46a738501663f2a0022a` |
| 火山方舟 · [模型定价](https://docs.volcengine.com/docs/ark/model-pricing) | `model-pricing` | `fe63b8ebdfd39959f058694fef77f7ff15ed48213dd9b7054cd597e1a308490d` |
| 火山方舟 · [模型下线公告](https://docs.volcengine.com/docs/ark/model-deprecation-notice) | `model-deprecation-notice` | `a5c6be6b30c145d12ae7280acddbd6093cd45deda0a442dca2950deff10843cf` |
| 火山方舟 · [Seedream 5.0 pro 教程](https://docs.volcengine.com/docs/ark/seedream-5-0-pro) | `seedream-5-0-pro` | `5867d610292cdf8c700fccf43f72306330f642c9a228803e714a4d634fdd82ae` |
| 火山方舟 · [Seedream 5.5 教程](https://docs.volcengine.com/docs/ark/seedream-5-5) | `seedream-5-5` | `b49e9470941764e8272ba1f5fe94ca3feded3f4fb6155d727e1f1f1a589ab408` |
| 火山方舟 · [内容安全护栏](https://docs.volcengine.com/docs/ark/content-safety-guardrails) | `content-safety-guardrails` | `059d79158d62400b62711eea9f6c59fdb6bd1435d24b7ca02beef0b0e7679b0d` |
| 火山方舟 · [自定义内容审核机制承诺函](https://docs.volcengine.com/docs/ark/commitment-for-custom-content-moderation-mechanism) | `commitment-for-custom-content-moderation-mechanism` | `1072d1c097beb6ff7472af493ac270e1b954b70322ee3789695260034764fc8a` |
| 火山方舟 · [版权和人像素材使用规则](https://docs.volcengine.com/docs/ark/copyright-and-portrait-material-usage-rules) | `copyright-and-portrait-material-usage-rules` | `1e753e9008e0e4efa86ac33fe1bd144d6a329d3db12333a7d90fb706e23a6035` |
| 火山方舟 · [使用版权库生成视频](https://docs.volcengine.com/docs/ark/generate-copyright-video) | `generate-copyright-video` | `bdf44a31851ea375b87f9554c9133390f638d8e6f21255706d02e5828349d1d8` |
| BytePlus · [ModelArk Error Codes](https://docs.byteplus.com/en/docs/ModelArk/error-codes) | `error-codes` | `3ba17d3f3eeae59588ba3e716f3b63b56d30b4d5d7243e7864805cbcd5ab050c` |
| BytePlus · [ModelArk Model List](https://docs.byteplus.com/en/docs/ModelArk/model-list) | `model-list` | `9a110e907e7899f1c2598f46a14808a862f0db5f084b91e591c82a68abcffff4` |
| BytePlus · [ModelArk Pricing](https://docs.byteplus.com/en/docs/ModelArk/model-pricing) | `model-pricing` | `6ee80b3105ec8c30f7b1c0483e6eeaea9d78a3b4a6723bb6e9a53db1702549f2` |
| BytePlus · [Image Generation API](https://docs.byteplus.com/en/docs/ModelArk/image-generation-api) | `image-generation-api` | `9e2d9875f8e7af19dce178ce83a5c206ed4e4457c747d4ee069f4031b5ed725d` |

本仓库源码与契约参考：
- `client/src/core/capabilities.builtin.json`
- `client/src/core/gateway.ts`
- `client/src/core/run.ts`
- `client/src/core/runner.ts`
- `docs/contracts/team-gateway-contract.md`
- `docs/research/seedream-5.md`
- `docs/research/seedream-flash-contract.md`
