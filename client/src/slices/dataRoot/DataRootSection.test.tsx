// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DataRootSection } from "./DataRootSection";
import { DataRootProvider } from "./context";
import type { DataRootPorts } from "./ports";
import { createFakeDataRootStore } from "./testing/fakeDataRootStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe("数据根迁移设置分区", () => {
  it("直挂上下文读取当前数据位置；点击后走切片流程并显示成功结局", async () => {
    const store = createFakeDataRootStore({ root: "C:/old", moveFiles: 2 });
    store.queuePick("D:/moved");
    const reload = vi.fn();
    const ports: Omit<DataRootPorts, "store"> = {
      confirm: async () => true,
      reload,
      notify: vi.fn(),
      preferences: { remapDataRoot: async () => undefined },
      workbench: {
        pendingTasks: () => 0,
        packBusy: () => false,
        flushBoards: async () => undefined,
        hasUnsavedChanges: () => false,
        setSubmissionGuard: () => undefined,
      },
    };
    await act(async () => root.render(createElement(DataRootProvider, {
      host: store.port,
      confirm: ports.confirm,
      reload: ports.reload,
      notify: ports.notify,
      preferences: ports.preferences,
      workbench: ports.workbench,
      children: createElement(DataRootSection),
    })));
    await vi.waitFor(() => expect(container.textContent).toContain("C:/old"));
    expect(container.textContent).toContain("数据位置");
    expect(container.textContent).not.toContain("D:/moved");
    await act(async () => { container.querySelector("button")!.click(); });
    await vi.waitFor(() => expect(container.textContent).toContain("已迁移 2 个文件到 D:/moved"));
    expect(container.textContent).toContain("D:/moved");
    expect(reload).toHaveBeenCalledTimes(1);
    expect((container.querySelector("button") as HTMLButtonElement).disabled).toBe(false);
  });
});
