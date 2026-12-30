# 图片生成与编辑使用 generations 顶层字段

Qwen 3.0 系列文生图与图片编辑统一使用 `POST /v1/images/generations`。参考图按序编码为顶层 `image` data-URL 数组，提示词、原生负向、数量、尺寸与水印分别使用顶层 `prompt`、`negative_prompt`、`n`、`size`（`WxH`）与 `watermark`，不发送 `input` / `parameters`。Qwen 3.0 系列出图以 `metadata.output.choices[].message.content[].image` 为真源。

`qwen-image-3.5` 也使用 generations 顶层字段，但有以下差异（2026-12-30 团队网关证据与官方文档证据的区分见[网关契约](../contracts/team-gateway-contract.md)）：

- **负向完全关闭**：3.5 官方不支持 `negative_prompt`；无论覆盖文件写入 `supports_negative_prompt` 还是 `inline_negative_prompt`，任务端口、发送计划、常规提交与历史快照重跑都不发送原生负向字段，也不把负向拼入正向正文；构造器拒绝原生字段，含负向文本的历史快照重跑直接拒绝。3.0 系列保持原生负向行为。
- **响应只读 `data[0].url`**：3.5 严格只读顶层 `data` 恰好一项的 `url`，要求规范 `http(s)` URL 且带 hostname；200 响应顶层与 `data[0]` 存在自有 `error` / `b64_json` 属性（含 `null`/`false`/`0`/`""`）、空、多项、畸形、base64 与非法 URL 均显式 `invalid_response`。`metadata` 中的图片不参与解析，也不能掩盖 `data` 的错误。
- **受信能力上限与协议策略分工**：内置 `qwen-image-3.5` 能力表是尺寸、透明、参考图张数、输入图规则与区域/图层声明等能力约束的上限，用户覆盖只能收紧；协议身份固定、固定 `watermark: false`、负向完全关闭、结果下载 GET 不可重试等由代码协议策略执行，不依赖覆盖 JSON 的声明。区域提示与图层拆分在内置表为未实测/不支持，覆盖写入 `supported` 也不能启用。区域提示在视图、常规提交与历史快照重跑处拦截（历史引用含 overlay/region 时重跑拒绝）；同步请求构造器不读取不存在的区域来源，只消费发送链传入的已验证引用。图层拆分则在视图、常规提交、历史快照重跑与请求构造器中拒绝显式 `layer_decomposition: true` 标志。其他模型保持原有覆盖行为。
- **固定水印**：网关只证明 `watermark: false`；3.5 请求固定发送 `false`，即使覆盖文件写入 `fixed_params.watermark` 也不开放界面水印开关或写回 `watermark: true`；其他模型保持原有行为。
- **透明范围**：仅文生图 `1024×1024` 经 `force_rgba: true` 实测 RGBA 输出；文生图透明精确限定 `1024×1024`（`transparent_max_edge: 1024`，`1024×512`、`768×768`、`1536×1536` 等均被拦），图片编辑关闭透明（`transparent_rule: unsupported`）。能力覆盖可以收紧透明范围，编辑禁用与精确 `1024×1024` 边界始终生效。
- **尺寸范围**：只开放实测点：文生图 `1024×1024` 与 `1536×1536`，图片编辑 `1024×1024`；不开放自定义尺寸（官方输出面积边界见契约）。覆盖文件对 3.5 的 `size_rule` 只能收紧这些实测点，`custom` 恒为 `null`；`request_shape` 在能力表解析入口固定为 `qwen_image_35_generations`（冲突值回落到受信内置形态），生产合并只接收解析后的覆盖表，不能通过覆盖改回旧 Qwen 形态。其他模型保持原有覆盖与自定义尺寸行为。
- **参考图**：按序进入顶层 `image`，文生图 0 张、编辑 1–10 张；客户端只开放网关实测的 PNG 输入，官方输入边界（每边 1–8000、≤10MB、长短边 ≤10:1）以独立规则约束，常规提交与快照重跑均解码校验实际发送字节。覆盖文件对张数与输入规则只能收紧，不能把编辑上限放宽到 11、增加 JPEG、把 `max_edge` 放大到 8001/9000 或放宽体积与比例；11 图在任务视图、常规提交、快照重跑与构造器均被拒绝。
- **同步构造与拟合后校验**：`buildGenerationRequest` 是同步纯构造，不做异步图片解码或拟合，调用方必须传入已验证/已拟合的引用；它只能校验协议字段、参考图张数、媒体类型与字节上限等元数据可验证的边界。实际宽高、比例、PNG 内容、透明像素等事实只能在 `prepareJob` / `prepareRegenerate` 经 `imageCodec` 拟合和严格解码后校验，或由已验证快照提供；UI 同步预览的 1 字节 placeholder 不是发送引用。
- **结果下载不重发**：仅生成 `POST` 429 保留退避重试；结果图 `GET` 失败（含 429）标记为不可重试，绝不触发二次付费 `POST`。

Flash 普通生成和参考图编辑也使用 generations 顶层有序 `image`，但解析 `data[].url` 或 `data[].b64_json`，不发送 Qwen 的元数据字段。每个生成任务只接受一个结果，图层拆分的底图和图层共同组成一个结果（ADR 0011）。

旧 edits 嵌套请求已不适用。旧夹具仍用于响应解析回放，不能当作当前请求协议；实测日期和证据等级见[网关契约](../contracts/team-gateway-contract.md)。
