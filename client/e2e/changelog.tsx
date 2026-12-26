// 更新内容弹窗浏览器验收入口：提供足够长的实时致谢名单，在真实布局中检查两个滚动区。
import "@xyflow/react/dist/style.css";
import "../src/styles/index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createFakePort } from "../src/shell/testing/fakePort";
import { Root } from "../src/ui/Root";
import { ShellProvider } from "../src/ui/shell";

const longContributors = Array.from({ length: 48 }, (_, index) => `反馈画师${String(index + 1).padStart(2, "0")}`);
const port = createFakePort({ feedbackContributors: longContributors });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ShellProvider port={port}>
      <Root />
    </ShellProvider>
  </StrictMode>,
);
