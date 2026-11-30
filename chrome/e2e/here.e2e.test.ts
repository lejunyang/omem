import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { GalleryScenarioResult, HereNeverScenarioResult, HereScenarioResult } from "./here-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runHereScenario: (origin: string) => Promise<HereScenarioResult>;
    runHereNeverScenario: () => Promise<HereNeverScenarioResult>;
    runGalleryScenario: (origin: string) => Promise<GalleryScenarioResult>;
  }
}

test("组件：下拉用键盘选、Esc 把焦点还给按钮、320 宽不溢出；对话框 Esc 取消并还焦点；导航 End 到最后一页", { timeout: 30_000 }, async () => {
  const result = await commands.runGalleryScenario(window.location.origin);
  expect(result.popoverInViewport).toBe(true);
  expect(result.selectedAfterKeys).toContain("平台运营");
  expect(result.focusOnTriggerAfterEscape).toBe(true);
  expect(result.dialogFocusOnOk).toBe(true);
  expect(result.answerAfterEscape).toBe("取消了");
  expect(result.focusBackOnOpener).toBe(true);
  expect(result.navFocusAfterEnd).toBe("side-tab-mock");
});

test("「这一页」：第一次问，这个站点可以后立刻查、显示计数、单子链到 omem；同站点换页不再问、不重查；另一个站点再问，所有网站都可以之后不再问", { timeout: 90_000 }, async () => {
  const result = await commands.runHereScenario(window.location.origin);
  const host = new URL(window.location.origin).host;
  // 没同意之前不查，问的是这个站点（主机加端口）
  expect(result.queriedBeforeConsent).toBe(false);
  expect(result.askedSite).toBe(host);
  // 点了同意：写进名单，不再等 3 秒的停留
  expect(result.allowedAfterSite).toEqual([host]);
  expect(result.consentToCountsMs).toBeLessThan(2500);
  // 追踪参数和普通片段去掉，查询参数排序
  expect(result.queries[0].url).toMatch(/\/e2e\/pick-fixture\.html$/);
  expect(result.queries[0].title).toBeTruthy();
  // 盯住的数以本地为准：这个浏览器上没有，omem 那边有一条别处建的，也算上
  expect(result.counts).toBe("3 原件 1 Wiki 1 技能 1 盯住");
  // 每项链到 omem 网页上对应的地方；别处建的盯住任务放在最后，链到规则页
  expect(result.links).toHaveLength(5);
  expect(result.links[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#\/sources\/s-1$/);
  expect(result.links[2]).toMatch(/#\/wiki\/project-a\/refund\/guide$/);
  expect(result.links[3]).toMatch(/#\/agents\?tab=skills&name=refund-guide$/);
  expect(result.links[4]).toMatch(/#\/rules\?id=rule-w-1$/);
  expect(result.sheetClosedByEscape).toBe(true);
  expect(result.focusBack).toBe(true);
  expect(result.askedOnSameSite).toBe(false);
  expect(result.queriesAfterRevisit).toBe(1);
  // 另一个站点再问；所有网站都可以之后，第三个站点不问、照查
  expect(result.askedOtherSite).toMatch(/^127\.0\.0\.1:\d+$/);
  expect(result.askedOtherSite).not.toBe(host);
  expect(result.allowAllAfter).toBe(true);
  expect(result.askedThirdSite).toBe(false);
  expect(result.thirdQueried).toBe(true);
  expect(result.extensionPageCounts).toBe(0);
});

test("「这一页」：这个站点不查 → 进排除名单，询问收起成只有地址的一条，不查，同站点换页也不再问", { timeout: 60_000 }, async () => {
  const result = await commands.runHereNeverScenario();
  expect(result.askedSite).toMatch(/^127\.0\.0\.1:\d+$/);
  expect(result.excludedAfter).toEqual([result.askedSite]);
  expect(result.allowedAfter).toEqual([]);
  expect(result.consentGone).toBe(true);
  expect(result.rowCounts).toBe(0);
  expect(result.queries).toBe(0);
  expect(result.askedAgain).toBe(false);
});
