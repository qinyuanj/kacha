# 图片生成与编辑使用 generations 顶层字段

Qwen 3.0 系列文生图与图片编辑统一使用 `POST /v1/images/generations`。参考图按序编码为顶层 `image` data-URL 数组，提示词、原生负向、数量、尺寸与水印分别使用顶层 `prompt`、`negative_prompt`、`n`、`size`（`WxH`）与 `watermark`，不发送 `input` / `parameters`。Qwen 3.0 系列出图以 `metadata.output.choices[].message.content[].image` 为真源。

`qwen-image-3.5` 也使用 generations 顶层字段，但有以下差异（2026-12-30 团队网关证据与官方文档证据的区分见[网关契约](../contracts/team-gateway-contract.md)）：

- **原生负向例外**：3.5 官方不支持 `negative_prompt`；客户端构造器拒绝发送该字段，能力表不声明 `inline_negative_prompt`（不新增负向内联入口），3.0 系列保持原生负向行为。
- **响应只读 `data[0].url`**：3.5 严格只读顶层 `data` 恰好一项的 `url`，要求规范 `http(s)` URL 且带 hostname；200 响应顶层与 `data[0]` 存在自有 `error` / `b64_json` 属性（含 `null`/`false`/`0`/`""`）、空、多项、畸形、base64 与非法 URL 均显式 `invalid_response`。`metadata` 中的图片不参与解析，也不能掩盖 `data` 的错误。
- **固定水印**：网关只证明 `watermark: false`；3.5 请求固定发送 `false`，即使覆盖文件写入 `fixed_params.watermark` 也不开放界面水印开关或写回 `watermark: true`；其他模型保持原有行为。
- **透明范围**：仅文生图 `1024×1024` 经 `force_rgba: true` 实测 RGBA 输出；文生图透明精确限定 `1024×1024`（`transparent_max_edge: 1024`，`1024×512`、`768×768`、`1536×1536` 等均被拦），图片编辑关闭透明（`transparent_rule: unsupported`）。能力覆盖可以收紧透明范围，编辑禁用与精确 `1024×1024` 边界始终生效。
- **尺寸范围**：只开放实测点：文生图 `1024×1024` 与 `1536×1536`，图片编辑 `1024×1024`；不开放自定义尺寸（官方输出面积边界见契约）。覆盖文件对 3.5 的 `size_rule` 只能收紧这些实测点，`custom` 恒为 `null`；`request_shape` 在能力表解析/合并入口固定为 `qwen_image_35_generations`（冲突值回落到受信内置形态），不能通过覆盖改回旧 Qwen 形态。其他模型保持原有覆盖与自定义尺寸行为。
- **参考图**：按序进入顶层 `image`，编辑 1–10 张；客户端只开放网关实测的 PNG 输入，官方输入边界（每边 1–8000、≤10MB、长短边 ≤10:1）以独立规则约束，常规提交与快照重跑均解码校验实际发送字节。
- **结果下载不重发**：仅生成 `POST` 429 保留退避重试；结果图 `GET` 失败（含 429）标记为不可重试，绝不触发二次付费 `POST`。

Flash 普通生成和参考图编辑也使用 generations 顶层有序 `image`，但解析 `data[].url` 或 `data[].b64_json`，不发送 Qwen 的元数据字段。每个生成任务只接受一个结果，图层拆分的底图和图层共同组成一个结果（ADR 0011）。

旧 edits 嵌套请求已不适用。旧夹具仍用于响应解析回放，不能当作当前请求协议；实测日期和证据等级见[网关契约](../contracts/team-gateway-contract.md)。
