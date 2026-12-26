// 真实浏览器：窄窗口、长致谢名单不能挤掉版本正文，两个区域都要能滚动到完整末尾。
import { expect, test } from "@playwright/test";

test("窄窗口下长致谢名单与版本正文各自可滚动且可完整查阅", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewportSize({ width: 360, height: 420 });
  await page.goto("/e2e/changelog.html");
  await page.getByRole("button", { name: /当前版本 9\.9\.9/ }).click();

  const dialog = page.locator(".changelog-dialog");
  const thanks = page.locator(".changelog-thanks");
  const releases = page.locator(".changelog-releases");
  await expect(dialog).toBeVisible();
  await expect(thanks).toContainText("感谢反馈：叶潇彬、反馈画师01、反馈画师02");
  await expect(thanks).toContainText("反馈画师48");
  await expect(releases.locator("section.changelog-release")).not.toHaveCount(0);

  await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(thanks).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(releases).toBeFocused();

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

  const scrolled = await page.evaluate(() => {
    const dialog = document.querySelector<HTMLElement>(".changelog-dialog")!;
    const thanks = document.querySelector<HTMLElement>(".changelog-thanks")!;
    const releases = document.querySelector<HTMLElement>(".changelog-releases")!;
    thanks.scrollTop = thanks.scrollHeight;
    releases.scrollTop = releases.scrollHeight;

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
      thanksTop: thanks.scrollTop,
      thanksMax: thanks.scrollHeight - thanks.clientHeight,
      thanksEndVisible: thanksText.top >= thanksRect.top - 1 && thanksText.bottom <= thanksRect.bottom + 1,
      releasesTop: releases.scrollTop,
      releasesMax: releases.scrollHeight - releases.clientHeight,
      releasesEndVisible: lastRelease.bottom >= releasesRect.top - 1 && lastRelease.bottom <= releasesRect.bottom + 1,
      separated: thanksRect.bottom <= releasesRect.top
        && releasesRect.bottom <= dialogRect.bottom + 1
        && thanksRect.top >= dialogRect.top,
    };
  });
  expect(scrolled.thanksMax).toBeGreaterThan(0);
  expect(Math.abs(scrolled.thanksTop - scrolled.thanksMax)).toBeLessThanOrEqual(1);
  expect(scrolled.thanksEndVisible).toBe(true);
  expect(scrolled.releasesMax).toBeGreaterThan(0);
  expect(scrolled.releasesTop).toBeGreaterThan(0);
  expect(Math.abs(scrolled.releasesTop - scrolled.releasesMax)).toBeLessThanOrEqual(1);
  expect(scrolled.releasesEndVisible).toBe(true);
  expect(scrolled.separated).toBe(true);
  expect(errors).toEqual([]);
});
