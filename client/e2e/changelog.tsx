// 更新内容弹窗浏览器验收入口：直接挂载受控更新说明与长实时致谢名单，在真实布局中检查两个滚动区。
import "../src/styles/index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createFakePort } from "../src/shell/testing/fakePort";
import { ChangelogDialog } from "../src/ui/ChangelogDialog";
import { ShellProvider } from "../src/ui/shell";
import {
  CONTROLLED_CHANGELOG,
  CONTROLLED_CONTRIBUTORS,
  CONTROLLED_CURRENT_VERSION,
} from "./changelogFixture";

const port = createFakePort({ feedbackContributors: CONTROLLED_CONTRIBUTORS });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ShellProvider port={port}>
      <ChangelogDialog
        currentVersion={CONTROLLED_CURRENT_VERSION}
        markdown={CONTROLLED_CHANGELOG}
        onClose={() => undefined}
      />
    </ShellProvider>
  </StrictMode>,
);
