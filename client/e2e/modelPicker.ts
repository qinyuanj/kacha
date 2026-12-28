import type { Locator } from "@playwright/test";

/** 打开任务节点的模型选择浮层并点选指定候选。 */
export async function pickModel(task: Locator, modelId: string): Promise<void> {
  await task.getByLabel("模型", { exact: true }).click();
  await task
    .locator(".model-picker-popover")
    .locator(`[role="option"][data-model-id="${modelId}"]`)
    .click();
}
