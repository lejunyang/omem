import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { GalleryScenarioResult, HereScenarioResult } from "./here-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runHereScenario: (origin: string) => Promise<HereScenarioResult>;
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

test("「这一页」：侧边栏开着时停留 3 秒才查，带规范化地址和标题，显示计数，单子链到 omem，Esc 收起，回到同一页不重查", { timeout: 60_000 }, async () => {
  const result = await commands.runHereScenario(window.location.origin);
  expect(result.queriedEarly).toBe(false);
  expect(result.queries).toHaveLength(1);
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
  expect(result.queriesAfterRevisit).toBe(1);
  expect(result.extensionPageCounts).toBe(0);
});
