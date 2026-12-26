// #337 返工验收入口：真实浏览器里的改名焦点与 IME、节点缩放与动作条布局、
// 区域预览切换及提示词插入、归档 F2 提示与最终写盘内容。
import "@xyflow/react/dist/style.css";
import "../src/styles/index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { newBoard } from "../src/core/board";
import { createFakePort, type FakePort } from "../src/shell/testing/fakePort";
import { Root } from "../src/ui/Root";
import { ShellProvider } from "../src/ui/shell";

const WIDE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAIAAABM5OhcAAAAzUlEQVR42u3SMQ0AAAgEsZeDHGQjCxMMDE2q4HKZLjgXCTAWxsJYYCyMhbHAWBgLY4GxMBbGAmNhLIwFxsJYGAuMhbEwFhgLY2EsMBbGwlhgLIyFscBYGAtjgbEwFsYCY2EsjAXGwlgYC4yFsTAWGAtjYSwwFsbCWGAsjIWxwFgYC2OBsTAWxgJjYSyMBcbCWBgLjIWxMBYYC2NhLDAWxsJYYCyMhbHAWBgLY4GxMBbGAmNhLIyFsVTAWBgLY4GxMBbGAmNhLIwFxuL3WAvkea2wSCvk7wAAAABJRU5ErkJggg==";

function pngBytes(): Uint8Array {
  const binary = atob(WIDE_PNG_B64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export const MAIN_PATH = "/~/画板/主画板.ugcboard.json";
export const ARCHIVED_PATH = "/~/画板/归档/旧档.ugcboard.json";

const main = newBoard("主画板");
main.nodes = [
  { id: "r1", type: "reference", pos: [40, 90], size: [200, 100], extra: {}, path: "导入参考图/wide.png", sha256: "a".repeat(64), display_name: "wide.png" },
  { id: "p1", type: "prompt", pos: [40, 260], size: [240, 150], extra: {}, text: "把图1的背景改成浅蓝色" },
  {
    id: "t1", type: "task", pos: [470, 60], size: [300, 280], extra: {},
    model: "doubao-seedream-5-0-flash-260915",
    size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
    image_ports: 1, layer_decomposition: false, transparent_background: false, last_submitted: null,
  },
  {
    id: "t2", type: "task", pos: [470, 420], size: [300, 280], extra: {},
    model: "doubao-seedream-5-0-flash-260915",
    size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
    image_ports: 1, layer_decomposition: false, transparent_background: false, last_submitted: null,
  },
];
main.edges = [
  { from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} },
  { from: ["p1", "out"], to: ["t2", "positive"], source_layer: null, region: null, system: false, extra: {} },
  {
    from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null,
    region: { rects: [[0.1, 0.1, 0.4, 0.4], [0.5, 0.5, 0.8, 0.8]], render: "highlight_overlay" },
    system: false, extra: {},
  },
  {
    from: ["r1", "out"], to: ["t2", "image:0"], source_layer: null,
    region: { rects: [[0.2, 0.2, 0.5, 0.5]], render: "highlight_overlay" },
    system: false, extra: {},
  },
];

const archived = newBoard("旧档");
archived.nodes = [{ id: "ap1", type: "prompt", pos: [80, 80], size: [240, 120], extra: {}, text: "旧档内容" }];

const port: FakePort = createFakePort({
  boards: [
    { path: MAIN_PATH, main: JSON.stringify(main, null, 2), version: "v-main", bytes: 4096 },
    { path: ARCHIVED_PATH, main: JSON.stringify(archived, null, 2), version: "v-arch", bytes: 2048 },
  ],
  files: { "/~/导入参考图/wide.png": pngBytes() },
});
port.meta.readUiState = async () => JSON.stringify({ open_boards: [MAIN_PATH, ARCHIVED_PATH], active_board: MAIN_PATH, last_seen_version: "9.9.9" });
port.media.imageUrl = () => `data:image/png;base64,${WIDE_PNG_B64}`;
port.media.thumbUrl = () => `data:image/png;base64,${WIDE_PNG_B64}`;
port.files.inspectImage = async (absPath) => ({
  sha256: `sha-${absPath}`,
  bytes: pngBytes().length,
  width: 200,
  height: 100,
  format: "png",
  has_alpha: false,
});

interface ReworkE2eState {
  port: FakePort;
  mainPath: string;
  archivedPath: string;
  renamedPath: string;
}

(window as unknown as { __reworkE2e: ReworkE2eState }).__reworkE2e = {
  port,
  mainPath: MAIN_PATH,
  archivedPath: ARCHIVED_PATH,
  renamedPath: "/~/画板/新名字甲.ugcboard.json",
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ShellProvider port={port}>
      <Root />
    </ShellProvider>
  </StrictMode>,
);
