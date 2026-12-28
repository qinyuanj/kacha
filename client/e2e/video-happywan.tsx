// 受控网关替身下的 HappyWan 真实工作台端到端验收入口（#287 AC4）：
// 走真实的 Root + App + Runner + BUILTIN_TABLE + happywan_openai_video 协议；
// 不打公网或真实网关，只用受控内存 fetch 模拟团队 new-api /v1/models 与 /v1/videos 三件套。
import "@xyflow/react/dist/style.css";
import "../src/styles/index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { newBoard, serializeBoard } from "../src/core/board";
import type { FetchLike } from "../src/core/gateway";
import { createFakePort } from "../src/shell/testing/fakePort";
import { Root } from "../src/ui/Root";
import { ShellProvider } from "../src/ui/shell";

// 合法 1x1 橙色 PNG（用于参考图与静态封面图，保证真实 Chromium <img> naturalWidth > 0）。
const PNG_1X1 = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
const JPEG_STUB = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
const POSTER_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const boardPath = "/~/画板/视频验收.ugcboard.json";
const initial = newBoard("视频验收");
initial.nodes = [
  { id: "p1", type: "prompt", pos: [40, 80], size: [220, 120], extra: {}, text: "海面日出缓推镜头" },
  { id: "r1", type: "reference", pos: [40, 260], size: [180, 140], extra: {}, path: "导入参考图/ref.png", sha256: "a".repeat(64), display_name: "ref.png" },
  {
    id: "t1",
    type: "task",
    pos: [360, 100],
    size: [280, 260],
    extra: {},
    model: "doubao-seedream-5-5-261028",
    size_spec: { tier: "2K", ratio: "1:1", width: null, height: null },
    image_ports: 1,
    layer_decomposition: false,
    transparent_background: false,
    last_submitted: null,
  },
];
initial.edges = [
  { from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} },
  { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} },
];
if (new URLSearchParams(window.location.search).get("corner") === "1") {
  // 真实浏览器边缘定位验收：把任务节点放到当前窗口右下边缘附近。
  const taskNode = initial.nodes.find((node) => node.id === "t1") as { pos: [number, number] } | undefined;
  if (taskNode) taskNode.pos = [Math.max(40, window.innerWidth - 340), Math.max(40, window.innerHeight - 300)];
}

interface E2eState {
  submits: unknown[];
  downloadRequests: { url: string; headers?: Record<string, string>; sourcePrefix?: string }[];
  asks: { message: string; title?: string; okLabel?: string }[];
  askAnswers: boolean[];
  posterCalls: number;
}
const e2eState: E2eState = { submits: [], downloadRequests: [], asks: [], askAnswers: [false, true], posterCalls: 0 };
(window as unknown as { __happywanE2e?: E2eState }).__happywanE2e = e2eState;

const pollCounts = new Map<string, number>();
const taskModels = new Map<string, string>();
let taskSeq = 0;

const jsonResp = (status: number, body: unknown) => {
  const raw = JSON.stringify(body);
  return {
    status,
    headers: { get: (k: string) => (k.toLowerCase() === "x-oneapi-request-id" ? "req-e2e-happywan" : null) },
    text: async () => raw,
    arrayBuffer: async () => new TextEncoder().encode(raw).buffer,
  };
};

const controlledFetch: FetchLike = async (url, init) => {
  if (url.endsWith("/v1/models")) {
    return jsonResp(200, {
      object: "list",
      data: [
        { id: "doubao-seedream-5-5-261028", object: "model" },
        { id: "doubao-seedream-5-0-flash-260915", object: "model" },
        { id: "happywan-prime", object: "model" },
        { id: "happywan", object: "model" },
      ],
    });
  }
  if (init.method === "POST" && url.endsWith("/v1/videos")) {
    const body = JSON.parse(String(init.body)) as { model?: string };
    const model = body.model ?? "happywan";
    e2eState.submits.push(body);
    const id = `task_e2e_${++taskSeq}`;
    pollCounts.set(id, 0);
    taskModels.set(id, model);
    return jsonResp(200, { id, object: "video", model, status: "queued", progress: 0, created_at: 1797054623 });
  }
  const match = /\/v1\/videos\/([^/?]+)$/.exec(url);
  if (init.method === "GET" && match) {
    const id = decodeURIComponent(match[1]);
    const model = taskModels.get(id) ?? "happywan";
    const step = (pollCounts.get(id) ?? 0) + 1;
    pollCounts.set(id, step);
    if (step === 1) return jsonResp(200, { id, object: "video", model, status: "queued", task_status: "PENDING", progress: 0 });
    if (step === 2) return jsonResp(200, { id, object: "video", model, status: "in_progress", task_status: "RUNNING", progress: 30 });
    return jsonResp(200, {
      id,
      object: "video",
      model,
      status: "completed",
      task_status: "SUCCEEDED",
      progress: 100,
      seconds: "5",
      size: "1280x720",
      output_format: "mp4",
      video_url: "https://example.invalid/redacted.mp4",
    });
  }
  return jsonResp(404, { error: { code: "not_found", message: `unexpected ${init.method} ${url}` } });
};

const port = createFakePort({
  boards: [{ path: boardPath, main: serializeBoard(initial), version: "v1", bytes: 1024 }],
  files: { "/~/导入参考图/ref.png": PNG_1X1 },
  extractVideoPoster: async () => {
    e2eState.posterCalls += 1;
    // 第 1 次成功抽出合法 JPEG 封面；第 2 次故意抛错验证无封面降级占位。
    if (e2eState.posterCalls === 1) return { posterBytes: JPEG_STUB, durationSec: 5, resolution: "1280x720" };
    throw new Error("decoder unavailable in fallback probe");
  },
});

const baseDownload = port.core.runDeps.downloadToFile!;
port.core.runDeps.downloadToFile = async (req) => {
  e2eState.downloadRequests.push({
    url: req.url,
    ...(req.headers ? { headers: req.headers } : {}),
    ...(req.sourcePrefix ? { sourcePrefix: req.sourcePrefix } : {}),
  });
  return baseDownload(req);
};
port.core.runDeps.fetch = controlledFetch;
port.core.runDeps.now = () => new Date(1797054623000 + e2eState.submits.length * 1000);
port.core.runDeps.videoPollPolicy = { initialIntervalMs: 10, maxIntervalMs: 20, transientBackoffMs: [10], maxWaitMs: 5000 };
port.core.settingsPorts.fetch = controlledFetch;
port.core.settingsPorts.defaultBaseUrl = async () => "https://gateway.e2e";
port.core.settingsPorts.readSettings = async () => JSON.stringify({ format_version: 1, base_url: "https://gateway.e2e", concurrency: 2 });
port.core.settingsPorts.hasApiKey = async (prefix) => prefix === "lzxsvn";
port.ui.ask = async (message, options) => {
  e2eState.asks.push({ message, title: options?.title, okLabel: options?.okLabel });
  return e2eState.askAnswers.shift() ?? true;
};
const favoriteModels = new URLSearchParams(window.location.search).get("favorite") === "happywan" ? ["lzxsvn/happywan"] : [];
port.meta.readUiState = async () => JSON.stringify({
  open_boards: [boardPath],
  active_board: boardPath,
  last_seen_version: "9.9.9",
  ...(favoriteModels.length > 0 ? { favorite_models: favoriteModels } : {}),
});
port.media.thumbUrl = (p) => (p.endsWith(".jpg") || p.endsWith(".png") ? POSTER_DATA_URL : `fake://thumb${p}`);
port.media.imageUrl = (p) => (p.endsWith(".jpg") || p.endsWith(".png") ? POSTER_DATA_URL : `fake://video${p}`);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ShellProvider port={port}>
      <Root />
    </ShellProvider>
  </StrictMode>,
);
