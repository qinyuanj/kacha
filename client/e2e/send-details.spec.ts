// 真实浏览器：白话模型参数、按需白话提示词补充 + 纯文本预览、默认折叠的调试详情、连线对齐与折叠态摘要。
import { expect, test, type Locator, type Page } from "@playwright/test";

/** 量一条连线终点（右侧入端口处）与目标 Handle 圆心在屏幕坐标上的垂直偏差（px）。 */
async function edgeHandleDriftY(page: Page, edgeSelector: string, handleId: string): Promise<number> {
  return page.evaluate(({ edgeSelector, handleId }) => {
    const path = document.querySelector<SVGPathElement>(edgeSelector);
    const handle = document.querySelector<HTMLElement>(`.react-flow__node[data-id="t"] .react-flow__handle[data-handleid="${handleId}"]`);
    if (!path || !handle) return Number.NaN;
    const total = path.getTotalLength();
    const end = path.getPointAtLength(total);
    const ctm = path.getScreenCTM();
    if (!ctm) return Number.NaN;
    const screenY = end.x * ctm.b + end.y * ctm.d + ctm.f;
    const rect = handle.getBoundingClientRect();
    const handleCenterY = rect.top + rect.height / 2;
    return Math.abs(screenY - handleCenterY);
  }, { edgeSelector, handleId });
}

/** 打开任务节点的模型选择浮层并点选指定候选。 */
async function pickModel(task: Locator, modelId: string): Promise<void> {
  await task.getByLabel("模型", { exact: true }).click();
  await task
    .getByRole("listbox", { name: "可用模型" })
    .locator(`[role="option"][data-model-id="${modelId}"]`)
    .click();
}

test("画布主面板只显示白话项与生效开关，调试详情默认折叠，纯文本预览与载荷实时同步且连线不漂移", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto("/e2e/edge-repro.html");
  const task = page.locator('.react-flow__node[data-id="t"]');
  const taskTitle = task.locator(".node-title");

  // 选中任务节点标题以展开参数
  await taskTitle.click();
  await expect(task.getByLabel("保存格式")).toBeVisible();
  await expect(task.getByLabel("提示词润色")).toBeVisible();
  await expect(task.getByLabel("AI 水印")).toBeVisible();

  // 只接了 1 张普通参考图（非链式、无框选）：只显示「附带参考图说明」，不堆无关开关，也不暴露协议细节
  const assemblyBoxes = task.locator('.send-assembly input[type="checkbox"]');
  await expect(assemblyBoxes).toHaveCount(1);
  await expect(task.locator(".send-assembly")).toContainText("附带参考图说明");
  await expect(task.locator(".send-assembly")).not.toContainText("保持原图未改部分");
  await expect(task.locator(".send-assembly")).not.toContainText("附带框选区域说明");
  await expect(task.locator(".request-preview-body")).toHaveCount(0);
  await expect(task.getByLabel("返回格式")).toHaveCount(0);

  // 1. 展开纯文本预览 → 点击「只发原词」：实时剥离参考图说明，且连线终点紧贴端口
  await task.getByRole("button", { name: "预览文本" }).click();
  await expect(task.locator(".prompt-preview-body")).toContainText("本次提供一张参考图");
  await expect.poll(() => edgeHandleDriftY(page, ".react-flow__edge.edge-positive .react-flow__edge-path", "positive")).toBeLessThan(8);
  await expect.poll(() => edgeHandleDriftY(page, ".react-flow__edge.edge-image .react-flow__edge-path", "image:0")).toBeLessThan(8);

  await task.getByRole("button", { name: "只发原词" }).click();
  await expect(task.locator(".prompt-preview-body")).toHaveText("把图1变成美少女");
  await expect(task.getByRole("button", { name: "恢复默认" })).toBeVisible();
  await expect.poll(() => edgeHandleDriftY(page, ".react-flow__edge.edge-positive .react-flow__edge-path", "positive")).toBeLessThan(8);
  await expect.poll(() => edgeHandleDriftY(page, ".react-flow__edge.edge-image .react-flow__edge-path", "image:0")).toBeLessThan(8);

  // 2. 切模型到 Seedream 5.5：5.5 仅支持 standard，不显示「提示词润色」与「返回格式」；点「恢复默认」→「只发原词」后输入英文不被暗中改写
  await pickModel(task, "doubao-seedream-5-5-261028");
  await expect(task.getByLabel("模型", { exact: true })).toHaveAttribute("title", /^Seedream 5\.5/);
  await expect(task.getByLabel("提示词润色")).toHaveCount(0);
  await expect(task.getByLabel("返回格式")).toHaveCount(0);
  await task.getByRole("button", { name: "恢复默认" }).click();
  await task.getByRole("button", { name: "只发原词" }).click();
  const textarea = page.locator('.react-flow__node[data-id="p"] textarea');
  await textarea.fill("Keep Image 1 character and change sky to sunset");
  await taskTitle.click();
  await expect(task.locator(".prompt-preview-body")).toHaveText("Keep Image 1 character and change sky to sunset");

  // 3. 展开默认折叠的「调试详情」：协议开关、原始 JSON 与复制按钮全部可用
  await task.locator(".debug-toggle").click();
  await expect(task.getByLabel("返回格式")).toBeVisible();
  await expect(task.locator(".request-preview-body")).toContainText('"mode": "standard"');
  await expect(task.locator(".request-preview-body")).toContainText('"prompt": "Keep Image 1 character and change sky to sunset"');
  await task.getByRole("button", { name: "复制 JSON" }).click();
  await expect(task.getByRole("button", { name: "已复制" })).toBeVisible();

  // 4. 切模型到 Qwen：恢复默认后手动取消唯一生效的白话开关，按钮切回「恢复默认」，收起后摘要显示「只发原词」
  await pickModel(task, "qwen-image-3.0-pro");
  await expect(task.getByLabel("模型", { exact: true })).toHaveAttribute("title", /^qwen-image-3\.0-pro/);
  await expect(task.getByRole("button", { name: "恢复默认" })).toBeVisible();
  await task.getByRole("button", { name: "恢复默认" }).click();
  await expect(assemblyBoxes).toHaveCount(1);
  await assemblyBoxes.first().uncheck();
  await expect(task.getByRole("button", { name: "恢复默认" })).toBeVisible();
  await expect.poll(() => edgeHandleDriftY(page, ".react-flow__edge.edge-positive .react-flow__edge-path", "positive")).toBeLessThan(8);
  await expect.poll(() => edgeHandleDriftY(page, ".react-flow__edge.edge-image .react-flow__edge-path", "image:0")).toBeLessThan(8);

  await task.getByRole("button", { name: "收起", exact: true }).click();
  await expect(task.locator(".task-summary-meta")).toContainText("只发原词");
  await expect(task.locator(".task-summary-meta")).not.toContainText("裸发");

  expect(errors).toEqual([]);
});
