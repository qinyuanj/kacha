// #337 返工浏览器验收：改名焦点与 IME、节点缩放与动作条布局、区域预览切换及提示词插入、
// 归档 F2 只读提示、以及写盘后的最终文件与内容。
import { expect, test } from "@playwright/test";

type ReworkWindow = {
  __reworkE2e: {
    port: {
      board: { read(path: string): Promise<{ main: string | null; bak: string | null; version: string | null }> };
      calls: { renameText: unknown[]; write: unknown[] };
    };
    mainPath: string;
    archivedPath: string;
    renamedPath: string;
  };
};

test("标签改名：双击全选、IME 组合期间 Enter 不提交、提交后写盘的新文件与内容正确", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/e2e/rework337.html");
  await expect(page.locator(".app")).toBeVisible();
  await expect(page.locator(".tab")).toHaveCount(2);

  const tab = page.locator(".tab").filter({ hasText: "主画板" }).first();
  await tab.locator(".tab-title").dblclick();
  const input = page.getByLabel("重命名画板");
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  // 双击进入即全选
  const sel = await input.evaluate((el) => {
    const i = el as HTMLInputElement;
    return [i.selectionStart, i.selectionEnd, i.value.length];
  });
  expect(sel[0]).toBe(0);
  expect(sel[1]).toBe(sel[2]);

  // 中文 IME：compositionstart 后改字，回车在组合态不得提交
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, "新名字甲");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
  });
  await expect(input).toBeVisible();
  await expect(input).toHaveValue("新名字甲");

  await input.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await page.keyboard.press("Enter");
  await expect(page.locator(".tab-title").filter({ hasText: "新名字甲" })).toBeVisible();
  await expect(page.getByLabel("重命名画板")).toHaveCount(0);

  const after = await page.evaluate(async () => {
    const w = (window as unknown as ReworkWindow).__reworkE2e;
    const oldRead = await w.port.board.read(w.mainPath);
    const newRead = await w.port.board.read(w.renamedPath);
    return { oldMain: oldRead.main, newMain: newRead.main };
  });
  expect(after.oldMain).toBeNull();
  expect(after.newMain).not.toBeNull();
  expect(JSON.parse(after.newMain as string).title).toBe("新名字甲");
  expect(errors).toEqual([]);
});

test("归档标签按 F2：只读提示是按键后新出现的 toast", async ({ page }) => {
  await page.goto("/e2e/rework337.html");
  await expect(page.locator(".app")).toBeVisible();
  await page.locator(".tab").filter({ hasText: "旧档" }).first().click();
  await expect(page.locator(".toast")).toHaveCount(0);
  await page.keyboard.press("F2");
  await expect(page.locator(".toast")).toContainText("只读");
  await expect(page.getByLabel("重命名画板")).toHaveCount(0);
});

test("图片节点:缩放过程中隐藏动作条，结束后恢复", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/e2e/rework337.html");
  await expect(page.locator(".app")).toBeVisible();

  const node = page.locator('.react-flow__node[data-id="r1"]');
  await expect(node).toBeVisible();
  await node.click({ position: { x: 60, y: 40 } });
  await expect(page.locator(".image-node-toolbar")).toBeVisible();

  const toolbar = page.locator(".image-node-toolbar");
  const handles = node.locator(".react-flow__resize-control.handle");
  const count = await handles.count();
  expect(count).toBeGreaterThan(0);

  const handle = handles.last();
  const hb = await handle.boundingBox();
  const tb = await toolbar.boundingBox();
  expect(hb).not.toBeNull();
  expect(tb).not.toBeNull();
  // 动作条与缩放角柄、输出端口互不重叠且留有净距
  const boxes = await node.evaluate((el) => {
    const rect = (r: DOMRect) => ({ x: r.x, y: r.y, width: r.width, height: r.height });
    const toolbarEl = document.querySelector(".image-node-toolbar")!;
    const handles = [...el.querySelectorAll(".react-flow__resize-control.handle")].map((h) => rect(h.getBoundingClientRect()));
    const ports = [...el.querySelectorAll(".react-flow__handle")].map((h) => rect(h.getBoundingClientRect()));
    return { toolbar: rect(toolbarEl.getBoundingClientRect()), handles, ports };
  });
  const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
    a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
  for (const b of [...boxes.handles, ...boxes.ports]) {
    expect(overlaps(boxes.toolbar, b)).toBe(false);
    const gap = Math.max(b.y - (boxes.toolbar.y + boxes.toolbar.height), boxes.toolbar.y - (b.y + b.height), b.x - (boxes.toolbar.x + boxes.toolbar.width), boxes.toolbar.x - (b.x + b.width));
    expect(gap).toBeGreaterThanOrEqual(8);
  }

  await page.mouse.move(hb!.x + hb!.width / 2, hb!.y + hb!.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb!.x + hb!.width / 2 + 20, hb!.y + hb!.height / 2 + 20, { steps: 3 });
  await expect(page.locator(".image-node-toolbar")).toHaveCount(0);
  await page.mouse.up();
  await expect(page.locator(".image-node-toolbar")).toBeVisible();
});

test("区域预览：多下游目标顶栏切换与提示词区域芯片插入", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/e2e/rework337.html");
  await expect(page.locator(".app")).toBeVisible();

  const node = page.locator('.react-flow__node[data-id="r1"]');
  await node.click({ button: "right" });
  await page.getByRole("menuitem", { name: "框选修改区域…" }).click();
  const dialog = page.locator(".modal.modal-preview");
  await expect(dialog).toBeVisible();

  const tabs = dialog.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(dialog).toContainText("编辑区域：");
  await expect(dialog.locator(".preview-rect")).toHaveCount(2);

  // 顶栏切到第二个下游任务：标签选中切换且仍处于可编辑状态
  await tabs.nth(1).click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "false");
  await expect(dialog).toContainText("编辑区域：");
  await expect(dialog.locator(".preview-rect")).toHaveCount(1);

  // 在第二个目标直接保存（区域未变）→ 视为成功并关窗
  await dialog.getByRole("button", { name: "保存区域" }).click();
  await expect(dialog).toHaveCount(0);

  // 提示词节点的区域芯片：点击将区域N 插入提示词文本框
  const promptNode = page.locator('.react-flow__node[data-id="p1"]');
  const chips = promptNode.locator(".reference-guide-chip");
  await expect(chips.first()).toBeVisible();
  const before = await promptNode.locator("textarea").inputValue();
  await chips.first().click();
  const after = await promptNode.locator("textarea").inputValue();
  expect(after).not.toBe(before);
  expect(after).toContain("区域1");
});

test("非方图（200×100）引导缩略图：图片与区域框共用内容坐标空间，实际像素位置对齐", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/e2e/rework337.html");
  await expect(page.locator(".app")).toBeVisible();

  const promptNode = page.locator('.react-flow__node[data-id="p1"]');
  const stage = promptNode.locator(".reference-guide-thumb-stage").first();
  const img = stage.locator("img");
  const rect = stage.locator(".reference-guide-rect").first();
  await expect(img).toBeVisible();
  await expect(rect).toBeVisible();
  await expect.poll(async () => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(200);

  const geom = await stage.evaluate((el) => {
    const imgEl = el.querySelector("img")!;
    const rectEl = el.querySelector(".reference-guide-rect")!;
    const s = el.getBoundingClientRect();
    const i = imgEl.getBoundingClientRect();
    const r = rectEl.getBoundingClientRect();
    return {
      stage: { x: s.x, y: s.y, w: s.width, h: s.height },
      img: { x: i.x, y: i.y, w: i.width, h: i.height },
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    };
  });
  // 非方图保持 2:1 比例（不裁成方盒），stage 与 img 边界一致
  expect(geom.img.w / geom.img.h).toBeCloseTo(2, 1);
  expect(Math.abs(geom.stage.w - geom.img.w)).toBeLessThanOrEqual(1);
  expect(Math.abs(geom.stage.h - geom.img.h)).toBeLessThanOrEqual(1);
  // 第一个区域 [0.1, 0.1, 0.4, 0.4] 落在 img 内容坐标空间的实际像素位置
  expect(Math.abs((geom.rect.x - geom.img.x) - geom.img.w * 0.1)).toBeLessThanOrEqual(1.5);
  expect(Math.abs((geom.rect.y - geom.img.y) - geom.img.h * 0.1)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(geom.rect.w - geom.img.w * 0.3)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(geom.rect.h - geom.img.h * 0.3)).toBeLessThanOrEqual(1.5);
});
