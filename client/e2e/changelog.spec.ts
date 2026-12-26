// 真实浏览器：窄窗口、长致谢名单不能挤掉版本正文，两个区域都要能用真实输入各自滚到完整末尾。
import { expect, test, type Page } from "@playwright/test";
import { THANKS_PREFIX } from "../src/core/changelog";
import {
  CONTROLLED_CHANGELOG,
  CONTROLLED_CONTRIBUTOR_FIRST,
  CONTROLLED_CONTRIBUTOR_LAST,
  CONTROLLED_RELEASE_COUNT,
  CONTROLLED_RELEASE_MARK,
  CONTROLLED_THANKS_BASELINE,
} from "./changelogFixture";

// 页面加载时 Vite 会把更新说明作为 ?raw 模块发给浏览器；这里只在这个模块边界换成受控长文案，
// 让窄窗滚动守卫不受发版文档长度与内容变化影响，也不给生产组件增加测试专用的可配置行为。
async function serveControlledChangelog(page: Page): Promise<void> {
  await page.route(/\/docs\/release\/changelog\.md\?[^#]*\braw\b/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/javascript; charset=utf-8",
      body: `export default ${JSON.stringify(CONTROLLED_CHANGELOG)};`,
    });
  });
}

async function scrollState(page: Page) {
  return page.evaluate(() => {
    const thanks = document.querySelector<HTMLElement>(".changelog-thanks")!;
    const releases = document.querySelector<HTMLElement>(".changelog-releases")!;
    return {
      thanksTop: thanks.scrollTop,
      thanksMax: thanks.scrollHeight - thanks.clientHeight,
      releasesTop: releases.scrollTop,
      releasesMax: releases.scrollHeight - releases.clientHeight,
    };
  });
}

test("窄窗口下长致谢名单与版本正文各自可滚动且可完整查阅", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await serveControlledChangelog(page);
  await page.setViewportSize({ width: 360, height: 420 });
  await page.goto("/e2e/changelog.html");
  await page.locator(".topbar-update-btn").click();

  const dialog = page.locator(".changelog-dialog");
  const thanks = page.locator(".changelog-thanks");
  const releases = page.locator(".changelog-releases");
  await expect(dialog).toBeVisible();
  await expect(thanks).toContainText(THANKS_PREFIX + CONTROLLED_THANKS_BASELINE);
  await expect(thanks).toContainText(CONTROLLED_CONTRIBUTOR_FIRST);
  await expect(thanks).toContainText(CONTROLLED_CONTRIBUTOR_LAST);
  await expect(releases.locator("section.changelog-release")).toHaveCount(CONTROLLED_RELEASE_COUNT);
  await expect(releases).toContainText(CONTROLLED_RELEASE_MARK);

  const layout = await page.evaluate(() => {
    const dialog = document.querySelector<HTMLElement>(".changelog-dialog")!;
    const thanks = document.querySelector<HTMLElement>(".changelog-thanks")!;
    const releases = document.querySelector<HTMLElement>(".changelog-releases")!;
    const rect = (element: Element) => {
      const r = element.getBoundingClientRect();
      return { top: r.top, right: r.right, bottom: r.bottom, left: r.left };
    };
    return {
      dialog: rect(dialog),
      thanks: { ...rect(thanks), clientHeight: thanks.clientHeight, scrollHeight: thanks.scrollHeight },
      releases: { ...rect(releases), clientHeight: releases.clientHeight, scrollHeight: releases.scrollHeight },
    };
  });
  expect(layout.dialog.top).toBeGreaterThanOrEqual(0);
  expect(layout.dialog.bottom).toBeLessThanOrEqual(421);
  expect(layout.dialog.left).toBeGreaterThanOrEqual(0);
  expect(layout.dialog.right).toBeLessThanOrEqual(361);
  expect(layout.thanks.clientHeight).toBeGreaterThan(0);
  expect(layout.thanks.scrollHeight).toBeGreaterThan(layout.thanks.clientHeight);
  expect(layout.releases.clientHeight).toBeGreaterThan(0);
  expect(layout.releases.scrollHeight).toBeGreaterThan(layout.releases.clientHeight);
  expect(layout.thanks.top).toBeGreaterThanOrEqual(layout.dialog.top);
  expect(layout.releases.top).toBeGreaterThanOrEqual(layout.thanks.bottom);
  expect(layout.releases.bottom).toBeLessThanOrEqual(layout.dialog.bottom + 1);

  // 窄窗焦点顺序保持：关闭 → 致谢 → 版本正文。
  await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeFocused();
  const initial = await scrollState(page);
  expect(initial.thanksTop).toBe(0);
  expect(initial.releasesTop).toBe(0);
  await page.keyboard.press("Tab");
  await expect(thanks).toBeFocused();

  // 焦点真实落在致谢栏时按 End：只有致谢栏滚到底，版本正文保持在顶部。
  await page.keyboard.press("End");
  await expect.poll(async () => {
    const state = await scrollState(page);
    return Math.abs(state.thanksTop - state.thanksMax);
  }).toBeLessThanOrEqual(1);
  const thanksEnd = await scrollState(page);
  expect(thanksEnd.thanksTop).toBeGreaterThan(0);
  expect(thanksEnd.releasesTop).toBe(initial.releasesTop);

  // Tab 进入版本正文后按 End：只有版本正文滚到底，致谢栏留在原位。
  await page.keyboard.press("Tab");
  await expect(releases).toBeFocused();
  await page.keyboard.press("End");
  await expect.poll(async () => {
    const state = await scrollState(page);
    return Math.abs(state.releasesTop - state.releasesMax);
  }).toBeLessThanOrEqual(1);
  const releasesEnd = await scrollState(page);
  expect(releasesEnd.releasesTop).toBeGreaterThan(0);
  expect(releasesEnd.thanksTop).toBe(thanksEnd.thanksTop);

  const scrolled = await page.evaluate(() => {
    const dialog = document.querySelector<HTMLElement>(".changelog-dialog")!;
    const thanks = document.querySelector<HTMLElement>(".changelog-thanks")!;
    const releases = document.querySelector<HTMLElement>(".changelog-releases")!;

    const walker = document.createTreeWalker(thanks, NodeFilter.SHOW_TEXT);
    let lastText: Text | null = null;
    while (walker.nextNode()) lastText = walker.currentNode as Text;
    if (!lastText) throw new Error("致谢名单没有文本节点");
    const range = document.createRange();
    range.setStart(lastText, Math.max(0, lastText.length - 4));
    range.setEnd(lastText, lastText.length);
    const thanksText = range.getBoundingClientRect();
    const thanksRect = thanks.getBoundingClientRect();

    const sections = releases.querySelectorAll<HTMLElement>("section.changelog-release");
    const lastRelease = sections[sections.length - 1].getBoundingClientRect();
    const releasesRect = releases.getBoundingClientRect();
    const dialogRect = dialog.getBoundingClientRect();
    return {
      thanksEndVisible: thanksText.top >= thanksRect.top - 1 && thanksText.bottom <= thanksRect.bottom + 1,
      releasesEndVisible: lastRelease.bottom >= releasesRect.top - 1 && lastRelease.bottom <= releasesRect.bottom + 1,
      separated: thanksRect.bottom <= releasesRect.top
        && releasesRect.bottom <= dialogRect.bottom + 1
        && thanksRect.top >= dialogRect.top,
    };
  });
  expect(scrolled.thanksEndVisible).toBe(true);
  expect(scrolled.releasesEndVisible).toBe(true);
  expect(scrolled.separated).toBe(true);
  expect(errors).toEqual([]);
});
