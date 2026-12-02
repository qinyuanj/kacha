import { expect, test } from "@playwright/test";

test("重开画板后，任务悬浮层显示结局记录里的具体失败原因", async ({ page }) => {
  await page.goto("/e2e.html");
  await page.locator(".board-toolbar-right").getByRole("button", { name: "画板列表", exact: true }).click();
  await page.locator(".board-list-popover").locator(".board-list-open", { hasText: "失败原因" }).click();

  const node = page.locator(".react-flow__node .node-task");
  await expect(node).toBeVisible();
  await expect(node.locator(".status")).toHaveText("失败 · 网关拒绝");
  await node.hover();

  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("失败：网关拒绝");
  await expect(tooltip).toContainText("OutputImageSensitiveContentDetected.PolicyViolation");
});
