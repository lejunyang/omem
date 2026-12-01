import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { WatchResultScenario } from "./watch-result-browser-commands.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    runWatchResultScenario(): Promise<WatchResultScenario>;
  }
}

test("盯住：变了以后 omem 怎么处理的随事件更新；别的浏览器建的任务列出来、能接手", { timeout: 120_000 }, async () => {
  const r = await commands.runWatchResultScenario();
  // 别处建的：同一页上，标出来，带那次变化的判断；底下一句说明；「这一页」的单子写条件
  expect(r.elsewhereMark).toBe("另一台浏览器上建的");
  expect(r.elsewhereVerdict).toContain("没命中：金额没超过两万");
  expect(r.elsewhereNote).toContain("1 个是另一台浏览器上建的");
  expect(r.sheetElsewhere).toContain("今日退款超过两万就叫我");
  expect(r.sheetElsewhere).toContain("另一台浏览器上建的");
  // 本地的：上报以后还在判断；omem 的结果随 browser-watch 事件更新
  expect(r.pending).toContain("还在判断");
  expect(r.matched).toContain("命中，已通知你");
  expect(r.missed).toContain("没命中：只是数字抖了一下");
  expect(r.missedReason).toContain("只是数字抖了一下");
  expect(r.noRule).toContain("没有规则处理（规则已停）");
  // 接手：本地有了这一条，omem 那边同一个 id 重新登记、补报 ok，别处的标记没了
  expect(r.adoptedLocal).toBe(true);
  expect(r.adoptedBaseline).toContain("12,486.50");
  expect(r.adoptedState).toBe("ok");
  expect(r.elsewhereAfterAdopt).toBe(0);
  // 按 omem 给的定位标出来：「这一页」的单子里本地和别处的都能闪一下；「盯住」页里别处的那条在当前页上能标出来；
  // 定位不到如实说，形状不对的不做
  expect(r.sheetLocalFlash).toBe(true);
  expect(r.sheetRemoteFlash).toBe(true);
  expect(r.markShown).toBe(true);
  expect(r.markFlash).toBe(true);
  expect(r.missingError).toBe("这一页上找不到这一块");
  expect(r.badShapeError).toBe("定位不对，没有标出来");
});
