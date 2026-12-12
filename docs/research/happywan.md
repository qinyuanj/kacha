# HappyWan 视频生成调研与团队网关实测结论

> **证据状态**：已于 2026-12-12 在团队 `new-api` 网关（`http://lzxsvn:3001`，`v1.0.0-rc.52` + `alibaba_happywan@1.0.0`）完成 `happywan` 与 `happywan-prime` 授权实测，脱敏夹具归档于 [2026-12-12-team-gateway-happywan](../../contracts/fixtures/2026-12-12-team-gateway-happywan/manifest.json)，协议契约已同步写入 [团队网关契约](../contracts/team-gateway-contract.md)。遵循 [ADR 0001](../adr/0001-integrate-only-through-team-gateway.md)，客户端实现与内置上架清单严格以实测夹具为准，不将未实证的公开文档字段当作已支持能力。

## 架构与产品定稿

接入 HappyWan 的领域术语与架构取舍已定稿，见 [GLOSSARY.md](../../GLOSSARY.md) 与 [ADR 0030](../adr/0030-video-generation-and-async-tasks.md)：

- **能力表预留变体**：`happywan`（经济档 `economy`）、`happywan-prime`（旗舰档 `flagship`），产出媒体类型 `video`；最终上架哪些变体由团队网关 `GET /v1/models` 发现结果与实测夹具决定。
- **首期工作流范围**：仅「提示词 + 画板已有图片 → 视频」（文生视频、关键帧模式 `首帧 / 尾帧`、多参考模式 `图1 / 图2…`），正向提示词必填；首期不引入本地视频/音频导入、视频编辑与视频延长，视频结果节点不暴露下游图片连线与编辑类迭代动作、保留「生成变体」，首期不抽帧。
- **默认参数（防误消耗）**：分辨率档 `720P`、时长 `5 秒`（控件支持常用快捷档 + `2–45s` 整秒调节 + 可选「自动」）、宽高比 `自动`（无图回落 `16:9`）、原生音频 `开启`、水印固定 `关闭`、份数默认 `1`（二次确认高亮份数与时长）。
- **图片专属能力**：区域指示、图层拆分、透明背景一律标为 `unsupported`。
- **发送计划**：跳过图片编辑的自动参考图前缀与链式一致性固定句；无原生负向字段时沿用内联拼接；仅多参考模式保留 `图N` 引用越界与未引用校验。

## 官方公开规格（阿里云百炼 / Model Studio 口径）

- **模型 ID**：`happywan`（标准版）、`happywan-prime`（优速版，任务更快、能力对齐标准版）。
- **原生异步流程**：
  1. 创建任务：`POST .../api/v1/services/aigc/video-generation/video-synthesis`，需请求头 `X-DashScope-Async: enable`，返回 `output.task_id` 与 `output.task_status`（如 `PENDING`）。
  2. 轮询结果：`GET .../api/v1/tasks/{task_id}`（任务保留期约 24 小时），终态 `SUCCEEDED` 返回临时 `output.video_url`（需立即流式下载，不写进长期任务记录）。
- **输入结构与互斥约束**：
  - `input.prompt`：最长 25,000 字符；多参考模式下支持用 `图1`、`图2` 指代参考素材。
  - `input.media`：对象数组 `{ type, url }`，图片支持公网 URL 或 Base64 data-URL。
  - **严格互斥**：关键帧（`first_frame`、`last_frame`，支持仅首帧、仅尾帧、首尾帧）与参考图（`reference_image`，原生上限 50 张）**不能混传**，混传直接返回 HTTP 400 `InvalidParameter`。
- **主要参数与百炼按秒参考价**：
  - `resolution`：`480P`（~0.3 元/秒）、`720P`（~0.6 元/秒）、`1080P`（~1.2 元/秒）。
  - `ratio`：`16:9`、`9:16`、`1:1`、`4:3`、`3:4`、`21:9`、`adaptive` 等。
  - `duration`：`2–45` 整秒，支持 `-1`（自动时长）；默认 24 fps。
  - `audio`：布尔开关，默认 `true`（同步对白/音效/配乐，不额外加价）。
  - `watermark`：布尔开关，默认 `false`。
  - **负向提示词**：官方无原生 `negative_prompt` 字段。

## 团队 `new-api` 网关实测探测清单

在写代码接入 `request_shape` 与上架能力表之前，须在授权额度内逐项实测并沉淀脱敏夹具至 `contracts/fixtures/<日期>-team-gateway-happywan/`：

1. **模型发现**：`GET /v1/models` 返回的精确 `model_id`（确认 `happywan` / `happywan-prime` 哪些在团队网关可用）。
2. **异步端点形态**：团队 `new-api` 是映射为 `/v1/videos` 风格，还是透传 DashScope `/api/v1/services/aigc/video-generation/video-synthesis` + `/api/v1/tasks/{task_id}`；是否需要/透传 `X-DashScope-Async: enable`。
3. **请求体字段名与层级**：确认是顶层扁平字段（`prompt` / `duration` / `resolution` / `aspect_ratio` / `generate_audio`）还是嵌套 `input` + `parameters`；确认 `duration: -1` 与 `ratio: "adaptive"` 是否透传生效。
4. **图片输入方式与体积上限**：实测 Base64 data-URL 在单图（首帧）、双图（首尾帧）、仅尾帧、多参考图下的网关支持情况与实际单次请求体大小上限（决定客户端输入图片压缩规则与多参考张数上限）。
5. **互斥与错误响应**：实测关键帧与参考图混传、参数越界、401/429/5xx 以及异步任务执行期失败时的错误 JSON 形状与状态枚举（`PENDING` / `RUNNING` / `SUCCEEDED` / `FAILED` / `CANCELED` 或网关转换后的枚举）。
6. **取消端点**：确认团队网关是否支持远端取消任务（以及返回状态码），决定客户端取消按钮是否顺带发取消请求。
7. **视频成片下载**：实测 `video_url` 是否需携带鉴权头、是否会 302 跳转、实际 `Content-Type` / 容器格式（MP4/H.264/H.265）及典型 5s/15s/45s 体积，验证桌面流式直写与 WebView2 `<video>` 播放与首帧截屏兼容性。
8. **同步更新网关契约**：实测完成后将经过脱敏核对的协议结论写入 [团队网关契约](../contracts/team-gateway-contract.md)。
