// 更新内容弹窗浏览器验收入口：提供足够长的实时致谢名单，在真实布局中检查两个滚动区。
import "@xyflow/react/dist/style.css";
import "../src/styles/index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createFakePort } from "../src/shell/testing/fakePort";
import { Root } from "../src/ui/Root";
import { ShellProvider } from "../src/ui/shell";
import { CONTROLLED_CONTRIBUTORS } from "./changelogFixture";

const port = createFakePort({ feedbackContributors: CONTROLLED_CONTRIBUTORS });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ShellProvider port={port}>
      <Root />
    </ShellProvider>
  </StrictMode>,
);
