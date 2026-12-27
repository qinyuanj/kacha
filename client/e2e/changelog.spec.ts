// 真实浏览器：窄窗口、长致谢名单不能挤掉版本正文，两个区域都要能用真实输入各自滚到完整末尾。
import { expect, test, type Page } from "@playwright/test";
import { THANKS_PREFIX } from "../src/core/changelog";
import {
  CONTROLLED_CONTRIBUTOR_FIRST,
  CONTROLLED_CONTRIBUTOR_LAST,
  CONTROLLED_RTL_FIRST,
  CONTROLLED_RTL_SECOND,
  CONTROLLED_RELEASE_COUNT,
  CONTROLLED_RELEASE_MARK,
  CONTROLLED_THANKS_BASELINE,
} from "./changelogFixture";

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
  await page.setViewportSize({ width: 360, height: 420 });
  await page.goto("/e2e/changelog.html");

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

  // 连续 RTL 昵称在真实浏览器 LTR 段落中经 <bdi> 隔离后必须保持「先 علي 后 بدر」的从左到右视觉顺序。
  const rtlOrder = await page.evaluate(([firstText, secondText]) => {
    const items = Array.from(document.querySelectorAll<HTMLElement>(".changelog-thanks-item"));
    const first = items.find((el) => el.textContent === firstText);
    const second = items.find((el) => el.textContent === secondText);
    if (!first || !second) throw new Error("缺少受控 RTL 致谢条目");
    const r1 = first.getBoundingClientRect();
    const r2 = second.getBoundingClientRect();
    return { tag1: first.tagName, tag2: second.tagName, left1: r1.left, right1: r1.right, top1: r1.top, left2: r2.left, top2: r2.top };
  }, [CONTROLLED_RTL_FIRST, CONTROLLED_RTL_SECOND] as const);
  expect([rtlOrder.tag1, rtlOrder.tag2]).toEqual(["BDI", "BDI"]);
  expect(Math.abs(rtlOrder.top1 - rtlOrder.top2)).toBeLessThanOrEqual(2);
  expect(rtlOrder.right1).toBeLessThanOrEqual(rtlOrder.left2);

  // 窄窗前向焦点顺序：头部动作按钮 → 致谢栏 → 版本正文。
  await expect(dialog.locator(".modal-head").getByRole("button")).toBeFocused();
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
