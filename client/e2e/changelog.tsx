// 更新内容弹窗浏览器验收入口：直接挂载受控更新说明与长实时致谢名单，在真实布局中检查两个滚动区。
import "../src/styles/index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ChangelogDialog, UpdateProvider } from "../src/slices/update";
import { createFakeUpdateEnvironment } from "../src/slices/update/testing/fakeUpdateEnvironment";
import {
  CONTROLLED_CHANGELOG,
  CONTROLLED_CONTRIBUTORS,
  CONTROLLED_CURRENT_VERSION,
} from "./changelogFixture";

const environment = createFakeUpdateEnvironment();
environment.host.queueContributors([...CONTROLLED_CONTRIBUTORS]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <UpdateProvider host={environment.host.port} preferences={environment.preferences} workbench={environment.workbench}>
      <ChangelogDialog
        currentVersion={CONTROLLED_CURRENT_VERSION}
        markdown={CONTROLLED_CHANGELOG}
        onClose={() => undefined}
      />
    </UpdateProvider>
  </StrictMode>,
);
