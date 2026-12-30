# 团队网关契约

本文件记录模型请求协议与脱敏夹具证据。客户端只通过团队 new-api 网关调用模型，单份文生图已通过桌面端口与本机服务接入；合成回放和受控网关替身不代表真实网关验收，真实调用额度由整体验收统一管理。HTTP 网关仅用于可信内网或 VPN。

## 请求与结局

- 模型发现：`GET /v1/models`，Bearer 鉴权，按完整模型 ID 与本地能力表求交集，未知模型不启用。
- Qwen 文生图与编辑：`POST /v1/images/generations`，顶层 `model`、`prompt`、`negative_prompt`（仅 3.0 系列）、`n:1`、`size`（`WxH`）、`watermark`（3.5 固定 `false`），参考图为有序 `image` data-URL 数组。当前请求不使用 `input` / `parameters`。3.0 系列结果取 `metadata.output.choices[].message.content[].image`，兼容 URL 与 base64；3.5 仅取顶层 `data[0].url`，见下节。
- Seedream 文生图与编辑：同一 generations 端点，顶层有序 `image`，结果取 `data`；Flash 的具体约束见下文。
- 发送文本由发送计划统一生成，序号与区域引用在提交前校验。Qwen 3.0 系列负向走原生字段（3.5 不支持原生或内联负向），Seedream 负向拼入文本。
- 401 为鉴权失败，429 为限流，其他 4xx 为拒绝，5xx 为网关错误，连接或下载失败明确失败。生成不依赖未经证实的幂等键、网关取消、任务查询或 `Retry-After`。
- Flash 拒绝含 429 不自动重发或换模型；取消只表示客户端不再等待和落结果。

## Qwen-Image-3.5 文生图与编辑通路

完整 ID 为 `qwen-image-3.5`，上架经济档（Owner 决定）。2026-12-30 在团队网关（响应头 `X-New-Api-Version: v1.0.0-rc.53`，边界错误显示插件 `alibaba@1.5.2`）实测：团队 token 的 `GET /v1/models` 返回 17 个模型并包含该 ID，`supported_endpoint_types` 为 `["image-generation","openai"]`；`GET /api/pricing` 公开可读。既有 `qwen-image-3.0` / `qwen-image-3.0-pro` 的行为与请求不变。

- **请求字段**：`POST /v1/images/generations`，Bearer 鉴权，顶层 JSON。本轮只发送并证实 `model`、`prompt`、`n: 1`、`size`（`WxH`）、`watermark: false`，参考图用有序 `image` data-URL 数组（文生图省略该字段），透明输出用顶层 `force_rgba: true`（仅文生图 `1024×1024`）。3.5 构造器固定发送 `watermark: false`，且 `supportsWatermarkParam` / `defaultOutputOptions` / `effectiveOutputOptions` 对 3.5 始终禁用并归一为 `false`，即使覆盖文件写入 `fixed_params.watermark` 也不露出水印开关。未发送 `negative_prompt`、`prompt_extend`、`prompt_extend_mode`、`enable_thinking`、`consistent_edit`、`seed`、`response_format`、`input`、`parameters`。3.5 恒不支持原生或内联负向：即使覆盖文件写入 `supports_negative_prompt` 或 `inline_negative_prompt`，任务端口与发送计划也不产生原生字段、不把负向拼入正文；常规提交拒绝负向连线，历史快照含非空负向文本时重跑直接拒绝，构造器拒绝原生字段；3.0 系列保持原生负向。官方 OpenAI 兼容文档写明 `negative_prompt` 仅 3.0 系列支持、3.5 不支持；`prompt_extend` 默认 `true`，本轮所有 200 响应均带 `metadata.output.rewrite_status: "success"`，显式开关行为未实测。`consistent_edit` 未实测，官方说明其与 `force_rgba` 互斥。
- **响应 JSON 与客户端解析**：200 响应顶层键为 `created`、`data`、`metadata`（没有顶层 `model` 或 `usage`）。`data` 恰 1 项且该项仅含 `url`；`metadata.output.choices[].message.content[]` 含 `{"type":"image","image":"<url>"}`；`metadata.usage` 为 `{input_image_count, input_image_type, output_height, output_image_count, output_image_type, output_width}`；另有 `metadata.request_id` 与 `metadata.output.rewrite_status`。网关实测 `data[0].url` 与 content 内的 image 是同一 URL。客户端 3.5 严格只读顶层 `data` 恰好一项的 `url`，要求规范 `http(s)` URL 且带 hostname；200 顶层对象与 `data[0]` 存在自有 `error` / `b64_json` 属性（含 `null`/`false`/`0`/`""`）、空 `data`、多项、非对象项、缺少或非法 URL（含无主机 `https://`、非 http/https、data/base64、% 非规范转义）均 `invalid_response`，不下载、不落盘、不重发 POST。`metadata` 中的合法图不参与解析，也不能掩盖 `data` 的错误；结果图 GET 下载失败（含 HTTP 429）明确失败且不可重试，绝不触发重发付费 POST（仅生成 POST 429 保留退避重试），也不自动换模型。
- **结果解码**：3.5 普通非透明输出经现有 `imageCodec` 实际解码校验（不再仅嗅探魔数）；真实截断的 8 字节 PNG 头会在落盘前 `invalid_response`，不写 `result.png`、不重发 POST。透明输出校验 PNG 与真实像素透明通道（alpha < 255，完全不透明的 RGBA PNG 也会被拒绝）。
- **参考图证据与客户端范围**：**网关实测**仅确认 PNG data-URL 参考图 1 张与 10 张均返回 200，`metadata.usage.input_image_count` 分别为 1 与 10；11 张在网关插件 `buildSubmitRequest` 处以 `400 {"error":{"code":"plugin_request_invalid",..."too many input images for this model"...}}` 拒绝，未进入生成，上限 10 与官方一致。**官方文档证据**（非网关逐项实测）列出六种输入格式、每边 1–8000 px、≤10MB、长短边 ≤10:1。客户端保守仅开放 `formats: ["png"]`（其他格式由既有 `fitImage` 路径转码为 PNG），并约束 `max_bytes: 10485760`、`min_edge: 1`、`max_edge: 8000`、`min_aspect_ratio: 0.1`、`max_aspect_ratio: 10`、`max_total_pixels: 64000000`；单边 8000 由独立 `max_edge` 执行并进入既有裁剪/缩放计划，不能用 6400 万总像素替代（如 10000×1000 会先缩至 8000×800 再发送）。覆盖文件对编辑参考图上限与输入规则只能收紧：`max_references` 不能放宽到 11，`formats` 只能收窄为 PNG 子集，`max_bytes`、`max_edge`、总像素与比例上限逐项与内置受信基线取更严一侧；真实 JPEG 与 8001×1000 PNG 在上述恶化覆盖下仍会被转码/缩放到合规 PNG 后发送。常规提交（`prepareJob`）与快照重跑（`prepareRegenerate`）均对实际发送字节做 PNG 格式、解码尺寸、体积与比例校验，处理失败不可退回不合规原字节；构造器同步拒绝参考图超 10 张、非 PNG 媒体类型与超过 10MB 的字节。`buildGenerationRequest` 是同步纯构造，不做异步解码/拟合，调用方须传入已验证/已拟合引用；实际宽高、比例、PNG 内容与透明像素只能在 `prepareJob` / `prepareRegenerate` 经 `imageCodec` 严格解码后校验，或由已验证快照提供；UI 同步预览的 1 字节 placeholder 不是发送引用。 区域来源不在 `GenerationInput` 内，构造器不读取不存在的区域来源，也不能据此拒绝；它只能拒绝显式 `layer_decomposition` 标志。
- **透明背景**：**网关实测**仅覆盖顶层 `force_rgba: true` 的 `1024x1024` 文生图请求（返回 200，下载为 1024x1024 RGBA PNG，alpha 极值 `[0,255]`）；未传该字段的成功请求输出 RGB PNG（无 alpha）。`force_rgba` 为 3.5 能力（官方），不能与 `consistent_edit` 同时开启。客户端仅在 `text_to_image` 工作流且精确 `1024×1024`（`transparent_max_edge: 1024`）时开放透明（`transparent_rule: native`），`1024×512`、`768×768`、`1536×1536` 等透明被界面、提交、快照重跑与构造器一致拦截；`image_edit` 透明未实测，`transparent_rule: unsupported`，界面不开放编辑透明开关。用户已勾选透明后连入参考图进入编辑时，保留勾选与原因提示以便取消；切换到不支持该工作流透明的模型时清理，构造器与提交前校验均拒绝编辑透明请求。
- **尺寸与计费**：**官方文档证据**（非网关逐项实测）把输出 `size` 约束定义为**总像素面积** `512x512`（262,144 像素）至 `2048x2048`（4,194,304 像素）、宽高比 1:8 至 8:1，不是每边 512–2048 的边长约束；`output_image_type` 按总像素不超过 2,250,000 为 `qima_output_1k`、超过为 `qima_output_2k`。**网关实测**只覆盖 `1024x1024`（`qima_output_1k`）与 `1536x1536`（`qima_output_2k`）；阈值边界与其他尺寸未逐一实测。客户端因此只开放实测点：文生图 `1K·1:1 = 1024×1024`、`2K·1:1 = 1536×1536`，图片编辑仅 `1K·1:1 = 1024×1024`；`custom: null` 不开放自定义尺寸/比例。覆盖文件只能收紧这些已批准实测点（`1024×512`、`768×768`、编辑 `1536×1536` 或非空 `custom` 都会被忽略），请求构造器校验 `size` 属于当前工作流生效规则。`/api/pricing` 的 `billing_expr` 为 `qima_output_1k ? image_count*0.010958904110 + input_image_count*0.006849315068 : image_count*0.021917808219 + input_image_count*0.006849315068`，`model_ratio: 0`，`default` / `中级` / `高级` 组倍率均为 1；`/api/status` 的 `usd_exchange_rate` 为 7.3、`quota_display_type` 为 CNY，换算后与官方人民币价一致：1K 输出 `¥0.08/张`、2K 输出 `¥0.16/张`、输入图 `¥0.05/张`。能力表 `pricing` 按上述口径表达为 `input_per_image: 0.05`、`max_pixels: 2250000` 对应 1K `¥0.08`、`max_pixels: null` 对应 2K `¥0.16`；阈值由官方文档与网关 usage 档位支持，未做边界探测。不修改网关定价表达式或倍率。官方口径见 [Qwen OpenAI 兼容图像生成](https://platform.qianwenai.com/docs/api-reference/image-generation/qwen-text-to-image-openai) 与 [qwen-image-3.5 模型页](https://platform.qianwenai.com/docs/models/qwen-image-3-5)。
- **未实测能力**：内置 `model_id: qwen-image-3.5` 的 `request_shape` 在 `parseCapabilityTable` 解析入口固定为 `qwen_image_35_generations`，覆盖文件写入旧 `qwen_images_edits` 时回落到受信内置形态；生产 `mergeOverride` 只接收先经解析的覆盖表（接口预条件），不重复固定身份。来源发现、任务视图、常规提交、快照重跑与请求构造统一按该形态执行。3.5 的内置能力表是尺寸、透明、参考图张数（文生 0、编辑 1–10）、输入图规则与区域/图层声明等能力约束的上限，覆盖只能收紧；协议身份固定、固定水印 `false`、负向完全关闭与下载 GET 不可重试由代码协议策略执行，不依赖覆盖 JSON。区域提示与图层拆分内置为未实测/不支持，覆盖写入 `supported` 也不能启用。区域提示在视图、常规提交与历史快照重跑处拦截（历史引用含 overlay/region 时重跑拒绝）；同步请求构造器不读取不存在的区域来源，只消费发送链传入的已验证引用，不因区域信息拒绝请求。图层拆分在视图、常规提交、历史快照重跑与请求构造器中拒绝显式 `layer_decomposition: true` 标志；其他模型保持原有覆盖行为。区域高亮、原生蒙版、图层拆分、原生负向（3.5 官方不支持）、图片编辑透明、水印开启、自定义尺寸与其他比例、`n > 1`、`b64_json`、`consistent_edit`、显式 `prompt_extend` 与 Agentic 联网搜索均未在 3.5 上取得网关证据，不能沿用 3.0 的结论；没有真实夹具前保守标为 `untested` / `unsupported` 或关闭入口，不发送猜测参数。是否上架仍遵循既有三条件：能力表 `tier` 非空、`/v1/models` 发现该模型、来源协议支持其 `request_shape`。
- **本轮授权与成本**：6 次付费 POST（5 次 200、1 次插件钩子 400 拒绝），0 重试，按上述换算参考合计 `¥1.03`，在授权上限 `¥2.00` 内。夹具不含密钥、完整提示词、输入图片、有效签名 URL 或账务信息。

## Flash 普通通路

完整 ID 为 `doubao-seedream-5-0-flash-260915`。普通文生图与编辑使用精确 `WxH`，默认 url/png/无水印，提示词优化只用 standard。最多 10 张实际参考图，叠加图也占名额。单图保守上限为 30000000 字节，像素、边长、比例和格式均按能力表校验实际发送快照，处理失败不可退回不合规原字节。

不发送 `n`、原生 `negative_prompt`、`seed`、`mask`、`input.messages`、组图、流式或搜索参数。普通响应必须恰好一项有效 URL 或 base64 图片，多项、空项、坏项及下载失败均失败。临时 URL 立即下载，不写进长期任务记录。

区域可使用高亮叠加或提示文本中的 `<point>` / `<bbox>`，提示坐标范围 0 至 999。透明背景只用于恰好一张确认带 alpha 的实际参考图，输出必须 PNG；叠加把输入展开成两张时不满足该条件。

图层拆分使用 `layer_decomposition:true`，单张 PNG/JPEG 输入，尺寸仅 `1K` / `1.5K` / `2K` / `auto`，不发普通精确像素。输出按 `z_index` 识别底图与排序，位置来自 `bounding_box.absolute`，`normalized` 范围 0 至 1000。名称和描述可选，关键定位或任一图层无效则整体失败。没有真实 Flash 图层夹具，不把合成回放当网关实测。

## 富文本 OCR（5.5 拆分专属）

官方文档口径，仓库内没有 5.5 OCR 的独立回放夹具；#178 当时只有单元测试里的内联 fetch 桩与合成响应。5.5 的 `text_recognition` 已随 #179 真机验收放开，界面开关可点；仍未取得可复查的原始网关夹具，因此不把合成响应写成新的真实网关或视觉证据。

拆分时在 `layer_decomposition_options` 里发 `{"text_recognition":true}`，关掉开关时请求体里不出现这个键。返回里文字图层的 `text_recognition` 带整段 `text`、逐行 `bounding_box` 与 `runs[].style`（`similar_font_family`、`foreground_color`、`bold`、`italic`、`underline`、`strikethrough`、`shadow`、`translucent`）。非文字层、艺术字、手写体不返回；形状不完整或空结果按「没拿到」处理，不影响已经出好的图。识别结果随图层元数据写入 `layers.json`，只在预览侧栏展示。

## HappyWan 视频通路

完整 ID 为 `happywan`（标准版，经济档）与 `happywan-prime`（优速版，旗舰档）；团队网关（`new-api v1.0.0-rc.52` + `alibaba_happywan@1.0.0`）两者均已在 `/v1/models` 暴露并共用同一插件与校验规则。

主协议为 OpenAI `/v1/videos` 三件套，仅需 `Authorization: Bearer <token>`，不发自定义请求头：

- 创建：`POST /v1/videos`（JSON）。顶层必填 `model`（`"happywan"` 或 `"happywan-prime"`）、`prompt`，始终显式发送 `resolution`（`480P` / `720P` / `1080P`，省略将按 `1080P` 预授权）与 `duration`（`2–45` 整数，省略或 `-1` 按 `45s` 预授权；自动时长未做计费实测，内置清单默认关闭）；固定比例或自动比例走 `ratio`（`16:9` / `9:16` / `1:1` / `4:3` / `3:4` / `21:9` / `adaptive`），**不发 `size`**。首尾帧仅经顶层 `first_frame_url` / `last_frame_url` 以 `data:image/<mime>;base64,...` 传入，支持文生、仅首帧、仅尾帧、首尾帧；多参考图（`reference_image`）及与关键帧混传均被插件返回 `400` 硬拒，内置清单关闭多参考模式。输入图按单图 ≤ 2 MiB、总像素 ≤ 1,638,400（约 1280 边长量级）缩放压缩以避开网关 90% CPU/内存保护；网关过载时返回 `503 {"code":"system_cpu_overloaded"}`（可退避重试）。实测两个变体传 `audio: false` 均仍产出 AAC 音轨，原生音频开关与原生负向字段均按未支持处理（负向沿用内联拼接）。
- 轮询：`GET /v1/videos/{id}`。`400 {"code":"task_not_exist"}` 视为任务不存在/过期（`expired`）；`200` 按 `status`（兼容 `task_status`）映射：`queued` → `pending`、`in_progress` → `running`、`unknown` → 非终态继续轮询、`completed` → `succeeded`（`seconds` 为字符串或数字、`size`、临时 `video_url`）、`failed` → `failed`（`error: {code, message}`）。不走 DashScope 原生 `/api/v1/tasks/{id}`（缺任务返回 `200 UNKNOWN`）。
- 成片下载：默认走 `GET /v1/videos/{id}/content`（**必须携带网关 Bearer 鉴权**，网关直接流式转发 `video/mp4`，无 302 跳转，带 `Content-Length` 与 `Accept-Ranges: bytes`）；响应内 `video_url` 为 24 小时有效期的上游预签名直链（不带 Bearer），仅作兜底。实测成片为 `isom` 容器 H.264 High@L3.0（`avc1`）+ AAC（`mp4a`），可直接流式落盘并在 WebView2 原生播放与截首帧。任务记录在网关侧长期可查，产物链接 24 小时后失效。
- 远端取消：不支持（`POST /v1/videos/{id}/cancel` 返回 `404`，`DELETE /v1/videos/{id}` 返回 `405`），客户端取消仅本地停等并写取消结局，不发远端取消请求。

## MOSS 文生图通路

完整 ID 为 `moss-image-base-1.0`（Base，上架经济档）与 `moss-image-sft-1.0`（SFT，上架旗舰档）。2026-12-23 在 `new-api v1.0.0-rc.52` 实测：团队 token 的 `GET /v1/models` 返回 15 个模型并同时包含这两个 ID（条目 `supported_endpoint_types` 标 `["openai"]`，但**实际文生图端点是同步 `POST /v1/images/generations`**，不是 `/v1/chat/completions`）。

- **请求字段**：顶层 `model`、`prompt`、`size`（精确 `WxH`）、`n: 1`、`response_format: "url"`、`output_watermark: {"enabled": false}`，Bearer 鉴权，无异步任务、流式或远端查询。**不发** `image`、`watermark`、`output_format`、`negative_prompt`、`prompt_enhance`、`seed` 等本轮未发送的字段。原生 `negative_prompt` 在官方文档中存在但本轮未实测，能力表标 `untested`（界面等同不支持，请求构造拒绝非空 `nativeNegativePrompt`）。
- **`size` 与内置尺寸表（官方支持范围 vs 网关实测证据严格分级）**：
  - **Owner 决策与官方文档依据**：Owner 2026-12-24 指示「联网搜索，选项只给出模型实际支持的」。据 MOSS 官方接口文档（`https://platform.moss.cn/docs/reference/images-generations` 与 `moss-image-base-1.0` / `moss-image-sft-1.0` 模型页），`size` 格式为 `宽x高`、默认 `1024x1024`，支持每边 **256–2048** 且为 **16 的倍数**、总像素 **≤ 2,097,152**。
  - **内置 `size_rule`**（`workflows.text_to_image.size_rule` 与 `workflows.image_edit.size_rule` 相同）据此扩充为：
    - `1K` 档 9 个预设（对象键首位 `1:1`，默认尺寸仍为 `1K · 1:1` = `1024×1024`，与官方默认一致）：`1:1` 1024×1024、`4:3` 1152×864、`3:4` 864×1152、`16:9` 1360×768、`9:16` 768×1360、`3:2` 1248×832、`2:3` 832×1248、`2:1` 1408×704、`1:2` 704×1408。总像素全部 **≤ 1,048,576**（低价档）。
    - `2K` 档 9 个预设（首位 `1:1` = 1440×1440，切换 `2K` 保持自动时落在合法 `1440×1440`）：`1:1` 1440×1440、`4:3` 1664×1248、`3:4` 1248×1664、`16:9` 1920×1088、`9:16` 1088×1920、`3:2` 1728×1152、`2:3` 1152×1728、`2:1` 2048×1024、`1:2` 1024×2048。总像素全部 **> 1,048,576 且 ≤ 2,097,152**（高价档）。
    - `custom`：`{ "min_total_pixels": 65536, "max_total_pixels": 2097152, "min_edge": 256, "max_edge": 2048, "min_aspect_ratio": 0.125, "max_aspect_ratio": 8 }`（`PixelRange` 新增可选单边 `min_edge` / `max_edge`）。手填非预设比例换算为 16 倍数像素时同时受总像素、边长与宽高比范围约束；请求构造接受表内预设及满足 `custom` 与 16 倍数约束的非预设 `WxH`。
  - **证据等级与未实测声明**：截至 #325 落地（预算 ¥0，本轮未做任何付费网关生图探测、未新增或伪造夹具），已实测成功并落盘夹具的网关尺寸**仍然只有** `1024x1024`（1:1，1,048,576 像素）与 `2048x1024`（2:1，2,097,152 像素）——即 2026-12-23 两模型各 1 张共 **4 次真实 200 响应**（`contracts/fixtures/2026-12-23-team-gateway-moss/`）。上述其余内置预设像素与 `custom` 非预设尺寸均来自 **MOSS 官方文档明确支持边界**与 Owner 拍板，**尚未逐一做团队网关生成实测**。
  - **计费口径不变**：仍按总像素 `≤ 1,048,576` 为低档（`1K`）、`> 1,048,576` 且 `≤ 2,097,152` 为高档（`2K`）两档计费，`pricing` 单价与网关倍率均未修改。
- **响应 JSON 与严格单图**：200 响应顶层键为 `created`、`data`、`usage`（**无顶层 `model` 字段**），`data` 恰 1 项且该项仅含 `url`，`usage` 为 `{generated_images: 1, output_width, output_height}`。客户端只取 `data[0].url`：空数组、≥2 项、非对象、存在自有属性 `error` 或 `b64_json`（即使值为 `null`/`false`/`0`/`""`）一律抛 `invalid_response`，不以 `parseImageUrls` 的宽松过滤放行。`url` 还必须在解析层满足严格规范：显式以 `http://` 或 `https://` 开头且紧跟非空 authority（不以 `/`、`?`、`#` 开头）、每个 `%` 后均为两位十六进制转义（拒绝 `%zz`、`%` 等非法转义）、且 `new URL(url).href === url`（拒绝被 WHATWG 补齐或改写的 `https:host/a`、`https:/host/a`、反斜杠、`/../`、首尾空白/内嵌制表符等非规范串）。不满足时在解析层抛 `invalid_response`，执行链不进入下载、不写 `result.png`、不重发 POST；返回给下载器的字符串即校验通过的同一字符串（与实际下载走 Go `net/url` / `http.NewRequest` 的边界一致）。
- **下载落盘与水印**：`data[0].url` 为 `https://img.mosi.cn/...` 带签名查询参数的临时直链（带签名参数的事实已记录，签名本体脱敏）。四张均**不带网关 Bearer** 立即下载返回 `200 image/png`，落盘为 `RGB` PNG（无 alpha 通道，`transparent_background` 关闭）；`output_watermark.enabled: false` 实测四张均无可见水印（原采集者目视核对），尺寸与请求 `WxH` 完全一致。临时 URL 不写进长期任务记录。下载 HTTP 错误、空字节或非图片字节按既有 `fetchResultImage` / `validateDownloadedImage` 明确失败，不换模型。
- **参考计费（不修改网关倍率）**：`/api/pricing` 公开实测两者均为 `tiered_expr`：`size` 像素乘积 `> 1048576` 时 `0.0410958904109589` 元/张，否则 `0.027397260273972605` 元/张（`default`/`中级`/`高级` 组倍率均为 `1`），按 `image_count` 计。能力表 `pricing` 写 `input_per_image: 0` 与两档 `max_pixels: 1048576`（`0.02739726` 元/张，含边界）/ `max_pixels: null`（`0.04109589` 元/张）。本轮 4 次生成（两模型各 1024×1024 与 2048×1024 一张）全部 200、0 重试，参考合计 `¥0.1369863`（约 ¥0.137）；账务配额数字不入库。
- **工作流与上架边界**：`workflows.text_to_image` 与 `workflows.image_edit` 的参考图范围均为 `min_references: 0, max_references: 0`（schema 要求 `max >= min`，故 `image_edit.min_references` 也写 `0`）。`max_references = 0` 使节点不露出空参考图端口与「拖图进来」，`canConnect` 拒绝接图并返回「模型不支持图片编辑」；若旧画板或粘贴绕过连线守卫产生 ≥1 条图片线，`taskView` 与 `submissionBlockers` 报 `imageEditUnsupported`，`prepareJob` 在发请求前抛 `LocalError`。默认编辑模型与「以此继续编辑」回落（`defaultEditModel` / `canInheritEditModel`）均要求 `image_edit.max_references > 0`，不会把 MOSS 选作编辑目标。负向、图层拆分、透明背景、区域指示、原生蒙版与水印/润色开关均不露出。选择器只在 `tier` 非空且与网关 `/v1/models` 发现结果命中时上架，分组为 `图片 · 经济`（Base）与 `图片 · 旗舰`（SFT）。
- **错误映射**：当日实测无效 Bearer 的 `GET /v1/models` 返回 `401 {"error":{"code":"","message":"Invalid token (...)","type":"new_api_error"}}`；为避免把 4xx 探测计入付费预算，未另发 MOSS POST 401 探测。4 次生成全部 200，MOSS 的 429/其他 4xx/5xx 未触发，统一按既有 `categoryForStatus`（401 `auth`、429 `rate_limited`、其余 4xx `rejected`、5xx `server`）与 `send` 脱敏（API key 替换为 `[REDACTED]`）处理；生成层不重发，429 在运行器层沿用 ADR 0015 非 Flash 模型的既有退避策略且不自动换模型。

## 证据与限制

- `contracts/fixtures/2026-08-17-team-gateway/`：模型发现、Qwen 文生图和错误响应。
- `contracts/fixtures/2026-08-29-team-gateway-edit-json/` 与 `2026-08-31-team-gateway-edit-boundaries/`：旧嵌套编辑协议，仅保留响应回放与边界证据，不作为当前请求模板。旧 Qwen 3.0 系列夹具中元数据与顶层 data 数量曾不一致，因此 3.0 不能用顶层 data 统计出图数量；3.5 的 2026-12-30 夹具实测 data 恰 1 项，客户端按上节严格只读 `data[0].url`。
- `contracts/fixtures/2026-09-16-team-gateway-multiturn-refs-mask/`：Qwen 不支持多轮消息，结果回灌可用；图 N 与 Image N 指代、高亮叠加有实际证据，原生 mask 猜测字段被忽略。
- `contracts/fixtures/2026-09-17-team-gateway-seedream/`：当时 pro/Lite 参考图和区域行为。不能直接用来证明 Flash 能力，Lite 不再上架。
- [Flash 夹具](../../contracts/fixtures/2026-10-09-team-gateway-flash/manifest.json)：1024x1024 文生图、双图高亮叠加、1536x1536 透明三组真实脱敏交互。视觉结论来自原采集者，替代图片字节和合成测试只证明客户端处理。
- [HappyWan 夹具](../../contracts/fixtures/2026-12-12-team-gateway-happywan/manifest.json)：`new-api v1.0.0-rc.52` + `alibaba_happywan@1.0.0` 实测脱敏交互，覆盖模型发现、`happywan` 与 `happywan-prime` 480P/2s 端到端提交-轮询-流式下载与 MP4 编解码校验（含文生/仅首帧/仅尾帧/首尾帧）、异步执行期失败、401/404/405/400 参数越界与多参考拒绝。
- [Qwen-Image-3.5 夹具](../../contracts/fixtures/2026-12-30-team-gateway-qwen-image-3-5/manifest.json)：`new-api v1.0.0-rc.53` + `alibaba@1.5.2` 实测脱敏交互，覆盖 `/v1/models` 可见、公开 `/api/pricing` 与 `/api/status` 汇率口径、`1024x1024` 文生图、`force_rgba:true` 透明 RGBA、1 图编辑、10 图编辑 200 与 11 图 400 拒绝、`1536x1536` 2K 文生图；5 次成功响应均免 Bearer 下载为 PNG 并校验尺寸与 alpha，不含密钥、完整提示词、输入图片、有效签名 URL 或账务信息。
- [MOSS 夹具](../../contracts/fixtures/2026-12-23-team-gateway-moss/manifest.json)：`new-api v1.0.0-rc.52` 实测脱敏交互，覆盖 `/v1/models` 双模型可见与 401、公开 `/api/pricing` 两档像素计费口径，以及 `moss-image-base-1.0` / `moss-image-sft-1.0` 各 `1024x1024`、`2048x1024` 共 4 次真实文生图 200 响应与免 Bearer PNG 下载校验（尺寸、RGB 无 alpha、无可见水印目视结论来自原采集者）；不含密钥、完整提示词、签名 URL 或账务信息。

默认只有真实夹具确认的能力才准入。已批准的例外：Flash 允许官方明确支持、客户端实现与自动化验证齐备的能力开放；MOSS 尺寸范围按 Owner 2026-12-24 拍板开放官方文档明确支持的预设与 `custom` 边界（见上方「MOSS 文生图通路」与 ADR 0001 顶部补充说明）。官方支持、网关实测和实现证据仍分别记录，见 [ADR 0001](../adr/0001-integrate-only-through-team-gateway.md) 与 [Flash 依据](../research/seedream-flash.md)。未知协议保持未知，不将发现列表当生成成功，也不将官方文档支持尺寸写成网关实测夹具。

夹具不得包含密钥、完整提示词、输入图片或有效签名 URL。记录新交互前需明确授权载荷与费用，整理后人工核对脱敏；现有夹具不因文档精简而改写。
