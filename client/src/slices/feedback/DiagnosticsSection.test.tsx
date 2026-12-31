// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PortError } from "../../shell/port";
import { FakeFeedbackDiagnostics, FakeFeedbackPort } from "./testing/fakeFeedbackPort";
import { FeedbackProvider } from "./context";
import { DiagnosticsSection } from "./DiagnosticsSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

async function mountSection(diagnostics: FakeFeedbackDiagnostics) {
  await act(async () => root.render(createElement(FeedbackProvider, {
    feedback: new FakeFeedbackPort(), diagnostics,
    media: { pickImages: async () => [], copyText: async () => undefined }, openExternal: () => undefined,
    enabled: true, version: "1.0.0", build: "1.0.0", boardName: "",
    children: createElement(DiagnosticsSection),
  })));
}

describe("DiagnosticsSection 窄诊断端口", () => {
  it("导出成功、取消与失败文案展示且导出中禁用按钮", async () => {
    let release!: (v: { kind: "saved"; bytes: number }) => void;
    let hold = true;
    const diagnostics = new FakeFeedbackDiagnostics();
    const baseExport = diagnostics.exportDiagnostics.bind(diagnostics);
    diagnostics.exportDiagnostics = () => hold ? new Promise((r) => { release = r; }) : baseExport();
    await mountSection(diagnostics);
    const btn = [...container.querySelectorAll("button")].find((b) => b.textContent === "导出诊断包") as HTMLButtonElement;
    expect(btn).toBeTruthy();
    await act(async () => { btn.click(); });
    const busyBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "导出中…") as HTMLButtonElement;
    expect(busyBtn).toBeTruthy();
    expect(busyBtn.disabled).toBe(true);
    await act(async () => { release({ kind: "saved", bytes: 42 }); });
    expect(container.textContent).toContain("诊断包已保存（42 字节）");

    hold = false;
    diagnostics.setExportOutcome({ kind: "cancelled" });
    await act(async () => { [...container.querySelectorAll("button")].find((b) => b.textContent === "导出诊断包")!.click(); });
    expect(container.textContent).toContain("已取消导出诊断包");

    diagnostics.setExportOutcome({ kind: "failed", message: "磁盘满了" });
    await act(async () => { [...container.querySelectorAll("button")].find((b) => b.textContent === "导出诊断包")!.click(); });
    expect(container.textContent).toContain("磁盘满了");
  });

  it("底层抛出 PortError 与空消息错误时给出对应提示或默认失败文案", async () => {
    const diagnostics = new FakeFeedbackDiagnostics();
    diagnostics.setExportError(new PortError({ kind: "failed", code: "disk", message: "目标目录不可写", status: 0 }));
    await mountSection(diagnostics);
    await act(async () => { container.querySelector("button")!.click(); });
    expect(container.textContent).toContain("目标目录不可写");

    diagnostics.setExportError(new Error(""));
    await act(async () => { container.querySelector("button")!.click(); });
    expect(container.textContent).toContain("导出诊断包失败");
  });
});
