# 图片生成与编辑使用 generations 顶层字段

Qwen 3.0 系列文生图与图片编辑统一使用 `POST /v1/images/generations`。参考图按序编码为顶层 `image` data-URL 数组，提示词、原生负向、数量、尺寸与水印分别使用顶层 `prompt`、`negative_prompt`、`n`、`size`（`WxH`）与 `watermark`，不发送 `input` / `parameters`。Qwen 3.0 系列出图以 `metadata.output.choices[].message.content[].image` 为真源。

`qwen-image-3.5` 也使用 generations 顶层字段，但有以下差异（2026-12-30 团队网关证据与官方文档证据的区分见[网关契约](../contracts/team-gateway-contract.md)）：

- **原生负向例外**：3.5 官方不支持 `negative_prompt`；客户端构造器拒绝发送该字段，能力表不声明 `inline_negative_prompt`（不新增负向内联入口），3.0 系列保持原生负向行为。
- **响应只读 `data[0].url`**：3.5 严格只读顶层 `data` 恰好一项的 `url`，要求规范 `http(s)` URL 且带 hostname；空、多项、畸形、`error` / `b64_json` 自有属性、base64 与非法 URL 均显式 `invalid_response`。`metadata` 中的图片不参与解析，也不能掩盖 `data` 的错误。
- **固定水印**：网关只证明 `watermark: false`；3.5 请求固定发送 `false`（不读取 `fixed_params` 覆盖），界面不开放水印开关；其他模型保持原有行为。
- **透明范围**：仅文生图经 `force_rgba: true` 实测 RGBA 输出；3.5 图片编辑关闭透明（`transparent_rule: unsupported`），不开放编辑透明开关。
- **尺寸范围**：只开放实测点：文生图 `1024×1024` 与 `1536×1536`，图片编辑 `1024×1024`；不开放自定义尺寸（官方输出面积边界见契约）。
- **参考图**：按序进入顶层 `image`，编辑 1–10 张；客户端只开放网关实测的 PNG 输入，官方输入边界（每边 1–8000、≤10MB、长短边 ≤10:1）以独立规则约束并由既有裁切/转码路径处理。

Flash 普通生成和参考图编辑也使用 generations 顶层有序 `image`，但解析 `data[].url` 或 `data[].b64_json`，不发送 Qwen 的元数据字段。每个生成任务只接受一个结果，图层拆分的底图和图层共同组成一个结果（ADR 0011）。

旧 edits 嵌套请求已不适用。旧夹具仍用于响应解析回放，不能当作当前请求协议；实测日期和证据等级见[网关契约](../contracts/team-gateway-contract.md)。
