// 受控网关替身下的 HappyWan 视频工作台端到端验收（#287 AC4）：
// 覆盖模型选择器「图片 / 视频」分区、默认安全参数、切模型/模式冲突确认弹窗、
// 二次确认份数与时长高亮、异步生成到静态封面展示与预览弹层播放，以及无封面降级占位。
import { expect, test } from "@playwright/test";
import { pickModel } from "./modelPicker";

test("HappyWan 端到端工作台：分区选择、冲突确认、默认安全参数、高亮确认、异步生成、静态封面与无封面降级播放", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto("/e2e/video-happywan.html");
  await expect(page.locator(".app")).toBeVisible();
  await expect(page.locator(".fatal")).toHaveCount(0);

  const task = page.locator('.react-flow__node[data-id="t1"]');
  await expect(task).toBeVisible();
  await task.locator(".node-title").click();

  // 1. 模型选择器按「图片 / 视频」分区，只露出一个 HappyWan（happywan-prime 不在下拉并列）
  const modelPicker = task.getByLabel("模型", { exact: true });
  await expect(modelPicker).toBeVisible();
  await modelPicker.click();
  const modelList = task.locator(".model-picker-list");
  await expect(modelList).toBeVisible();
  const groupLabels = await modelList.locator(".model-picker-group-label").allTextContents();
  expect(groupLabels.some((l) => l.startsWith("图片"))).toBe(true);
  expect(groupLabels).toContain("视频");
  expect(groupLabels).not.toContain("视频 · 经济");
  expect(groupLabels).not.toContain("视频 · 旗舰");
  await expect(modelList.locator('[role="option"][data-model-id="lzxsvn/happywan"]')).toHaveCount(1);
  await expect(modelList.locator('[role="option"][data-model-id="lzxsvn/happywan-prime"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(modelList).toHaveCount(0);

  // 2. 已有图片参考连线时切到 HappyWan（关键帧模式）弹出冲突确认弹窗：先取消保持原状，再确认原子断开并切换
  const refEdge = page.locator('[aria-label="Edge from r1 to t1"]');
  await expect(refEdge).toHaveCount(1);
  await pickModel(task, "lzxsvn/happywan");
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __happywanE2e: { asks: { message: string; okLabel?: string }[] } }).__happywanE2e.asks.length,
      ),
    )
    .toBe(1);
  const firstAsk = await page.evaluate(
    () => (window as unknown as { __happywanE2e: { asks: { message: string; okLabel?: string }[] } }).__happywanE2e.asks[0],
  );
  expect(firstAsk.message).toContain("需要断开 1 条不兼容图片连线（图1）");
  expect(firstAsk.okLabel).toBe("断开并切换");
  await expect(modelPicker).toHaveAttribute("title", /Seedream 5\.5/);
  await expect(refEdge).toHaveCount(1);

  await pickModel(task, "lzxsvn/happywan");
  await expect(modelPicker).toHaveAttribute("title", /HappyWan/);
  await expect(refEdge).toHaveCount(0);

  // 3. 验证 HappyWan 默认安全参数（默认标准速度、720P、5 秒、自动宽高比、首尾帧端口、隐藏未支持的音频开关）
  const speedGroup = task.getByRole("group", { name: "生成速度" });
  await expect(speedGroup.getByRole("button", { name: "标准" })).toHaveAttribute("aria-pressed", "true");
  await expect(speedGroup.getByRole("button", { name: "极速" })).toHaveAttribute("aria-pressed", "false");
  await expect(speedGroup.getByRole("button", { name: "极速" })).toContainText("1.5×");
  await expect(task.getByLabel("分辨率档")).toHaveValue("720P");
  await expect(task.getByLabel("宽高比")).toHaveValue("auto");
  await expect(task.getByLabel("视频时长")).toHaveValue("5");
  await expect(task.getByLabel("原生音频")).toHaveCount(0);
  await expect(task.locator('.react-flow__handle[data-handleid="first_frame"]')).toHaveCount(1);
  await expect(task.locator('.react-flow__handle[data-handleid="last_frame"]')).toHaveCount(1);

  // 4. 点击运行：按钮与二次确认弹窗展示实时预估成本、份数与时长，确认后走异步创建→轮询→/content 下载→截封面
  await task.getByRole("button", { name: "运行 ≈ ¥3.00", exact: true }).click();
  const runDialog = page.locator('.modal[aria-label="确认运行"]');
  await expect(runDialog).toBeVisible();
  const highlight = runDialog.locator('[data-testid="video-confirm-highlight"]');
  await expect(highlight).toBeVisible();
  await expect(highlight).toContainText("1 份");
  await expect(highlight).toContainText("5s");
  await expect(highlight).toContainText("720P ¥0.60/秒 × 5秒 = ¥3.00");
  await expect(highlight).toContainText("首尾帧");
  await expect(runDialog).toContainText("720P");
  await runDialog.getByRole("button", { name: "运行 1 个任务（≈ ¥3.00）", exact: true }).click();

  // 5. 等待第一个视频结果节点落地：静态封面图加载完成、显示时长角标、无下游图片端口
  const videoNodes = page.locator(".react-flow__node .node-video");
  await expect(videoNodes).toHaveCount(1, { timeout: 10_000 });
  const firstVideo = videoNodes.first();
  const posterImg = firstVideo.locator("img.video-poster");
  await expect(posterImg).toBeVisible();
  await expect.poll(() => posterImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await expect(firstVideo).toContainText("5s");
  await expect(firstVideo.locator('.react-flow__handle[data-handleid="out"]')).toHaveCount(0);

  // 验证受控网关真实收到了 happywan_openai_video 协议请求（上游裸模型 ID）与按来源托管鉴权的 /content 流式下载
  const state1 = await page.evaluate(() => (window as unknown as { __happywanE2e: { submits: Record<string, unknown>[]; downloadRequests: { url: string; headers?: Record<string, string>; sourcePrefix?: string }[] } }).__happywanE2e);
  expect(state1.submits[0]).toMatchObject({ model: "happywan", resolution: "720P", ratio: "16:9", duration: 5 });
  expect("size" in state1.submits[0]).toBe(false);
  expect(state1.downloadRequests[0]).toEqual({
    url: "https://gateway.e2e/v1/videos/task_e2e_1/content",
    sourcePrefix: "lzxsvn",
  });

  // 6. 双击视频结果节点打开预览弹层：展示原生 <video controls> 与元数据侧栏
  await firstVideo.locator(".video-thumb").dblclick();
  const previewVideo = page.locator("video.preview-video");
  await expect(previewVideo).toBeVisible();
  await expect(previewVideo).toHaveAttribute("controls", "");
  await expect(page.locator(".preview-video-meta")).toContainText("HappyWan");
  await expect(page.locator(".preview-video-meta")).toContainText("1280x720");
  await page.keyboard.press("Escape");
  await expect(previewVideo).toHaveCount(0);

  // 7. 切到「极速」（Prime）并改时长后第二次运行（extractVideoPoster 模拟失败）：验证发往 happywan-prime 与无封面降级占位
  await task.locator(".node-title").click();
  await speedGroup.getByRole("button", { name: "极速" }).click();
  await expect(speedGroup.getByRole("button", { name: "极速" })).toHaveAttribute("aria-pressed", "true");
  await expect(modelPicker).toHaveAttribute("title", /HappyWan/);
  await task.getByRole("button", { name: "10s", exact: true }).click();
  await task.getByRole("button", { name: "运行 ≈ ¥9.00", exact: true }).click();
  await expect(runDialog).toContainText("HappyWan Prime");
  await expect(runDialog.locator('[data-testid="video-confirm-highlight"]')).toContainText("10s");
  await expect(runDialog.locator('[data-testid="video-confirm-highlight"]')).toContainText("720P ¥0.90/秒 × 10秒 = ¥9.00");
  await runDialog.getByRole("button", { name: "运行 1 个任务（≈ ¥9.00）", exact: true }).click();

  await expect(videoNodes).toHaveCount(2, { timeout: 10_000 });
  const state2 = await page.evaluate(() => (window as unknown as { __happywanE2e: { submits: Record<string, unknown>[] } }).__happywanE2e);
  expect(state2.submits[1]).toMatchObject({ model: "happywan-prime", resolution: "720P", duration: 10 });
  const fallbackVideo = videoNodes.nth(1);
  await expect(fallbackVideo.locator(".video-poster-placeholder")).toBeVisible();
  await expect(fallbackVideo.locator("img.video-poster")).toHaveCount(0);
  await fallbackVideo.locator(".video-thumb").dblclick();
  await expect(page.locator("video.preview-video")).toBeVisible();
  await page.keyboard.press("Escape");

  expect(errors).toEqual([]);
});

test("模型选择浮层的活动行在限高滚动列表内始终可见", async ({ page }) => {
  await page.goto("/e2e/video-happywan.html");
  await expect(page.locator(".app")).toBeVisible();
  await page.addStyleTag({ content: ".model-picker-list { max-height: 140px; }" });
  const task = page.locator('.react-flow__node[data-id="t1"]');
  await expect(task).toBeVisible();
  await task.locator(".node-title").click();
  await task.getByLabel("模型", { exact: true }).click();
  const list = task.locator(".model-picker-list");
  const activeRow = task.locator(".model-picker-row.is-active");
  const visibleInList = async () => {
    const listBox = await list.boundingBox();
    const rowBox = await activeRow.boundingBox();
    return Boolean(listBox && rowBox && rowBox.y >= listBox.y - 1 && rowBox.y + rowBox.height <= listBox.y + listBox.height + 1);
  };
  await expect.poll(visibleInList).toBe(true);
  await page.keyboard.press("End");
  await expect.poll(visibleInList).toBe(true);
  await page.keyboard.press("Home");
  await expect.poll(visibleInList).toBe(true);
  await page.keyboard.press("Escape");
});

test("键盘取消收藏置顶后焦点星标在限高滚动列表内保持可见", async ({ page }) => {
  await page.goto("/e2e/video-happywan.html?favorite=happywan");
  await expect(page.locator(".app")).toBeVisible();
  await page.addStyleTag({ content: ".model-picker-list { max-height: 140px; }" });
  const task = page.locator('.react-flow__node[data-id="t1"]');
  await expect(task).toBeVisible();
  await task.locator(".node-title").click();
  await task.getByLabel("模型", { exact: true }).click();
  const list = task.locator(".model-picker-list");
  const star = task.locator('.model-picker-row[data-model-id="lzxsvn/happywan"] .model-picker-favorite');
  await expect(star).toHaveAttribute("aria-label", "取消收藏 HappyWan（lzxsvn）");
  await star.focus();
  await page.keyboard.press("Enter");
  await expect(star).toHaveAttribute("aria-label", "收藏 HappyWan（lzxsvn）");
  await expect(task.locator('[role="option"]').last()).toHaveAttribute("data-model-id", "lzxsvn/happywan");
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("收藏 HappyWan（lzxsvn）");
  const visibleInList = async () => {
    const listBox = await list.boundingBox();
    const starBox = await star.boundingBox();
    return Boolean(listBox && starBox && starBox.y >= listBox.y - 1 && starBox.y + starBox.height <= listBox.y + listBox.height + 1);
  };
  await expect.poll(visibleInList).toBe(true);
  await page.keyboard.press("Escape");
});
