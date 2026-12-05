import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext, Page } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";
import { waitCondition } from "./wait-condition.ts";

// 侧边栏「标签页」页的 e2e：真实扩展、真实后台（tab-tidy-service），omem 是 bridge-fixture 的假服务（整理接口按重复的出方案）。
// 侧边栏当成普通标签页打开（sidepanel.html），走一遍：快捷按钮上的数 → 「重复的」出方案 → 取消勾选时摘要和按钮跟着变 →
// 应用后真的关掉一页、结果和“最近关掉的” → 撤销打开回来 → 「让助手整理」的方案和导航角标 →「不用了」→ popup 的入口 → 管理页的开关。
// 只在点「应用」「撤销」时标签页数变化，其余步骤都核对数没变。

export interface TabsUiScenario {
  duplicateCount: string;
  planRows: number;
  summaryUnchecked: string;
  applyDisabledWhenEmpty: boolean;
  countBeforeApply: number;
  outcomeCounts: string;
  countAfterApply: number;
  closedRows: number;
  undoText: string;
  countAfterUndo: number;
  askSource: string;
  askInstruction: string | undefined;
  navBadge: string;
  countAfterAsk: number;
  badgeAfterDismiss: number;
  popupCount: string;
  allowAssistant: boolean;
}

const runTabsUiScenario: BrowserCommand<[], TabsUiScenario> = async (commandContext) => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture({});
  const worker = context.serviceWorkers().find((item) => item.url().endsWith("/assets/background.js")) ?? (await context.waitForEvent("serviceworker"));
  const extUrl = (path: string) => `chrome-extension://${new URL(worker.url()).host}/${path}`;
  const pages: Page[] = [];
  const open = async (path: string) => {
    const page = await context.newPage();
    pages.push(page);
    await page.goto(extUrl(path));
    return page;
  };
  try {
    const side = await open("sidepanel.html");
    const count = () => side.evaluate(async (origin) => (await chrome.tabs.query({})).filter((tab) => tab.url?.startsWith(origin)).length, fixture.origin);
    await side.evaluate(async (origin) => {
      await chrome.storage.local.set({
        "omem.connections": [{ id: "tabs-ui", name: "测试连接", kind: "local", url: origin, token: "om_tabs_fixture", createdAt: 1 }],
        "omem.connection.active": "tabs-ui",
        "omem.cdpMode": "off",
        "omem.sidepanel.view": "tabs"
      });
      for (const path of ["/page?doc=one", "/page?doc=one#part", "/page?doc=two"]) await chrome.tabs.create({ url: origin + path, active: false });
    }, fixture.origin);
    await waitCondition(async () => (await count()) === 3);
    await side.bringToFront();
    await side.reload();
    await side.getByTestId("tabs-page").waitFor();

    // 快捷按钮上的数（打开时取的一份清单）
    const duplicateCount = side.getByTestId("tabs-rule-duplicates").locator(".ui-count");
    await duplicateCount.waitFor();
    const result: Partial<TabsUiScenario> = { duplicateCount: (await duplicateCount.textContent())?.trim() ?? "" };

    // 「重复的」：一行关掉、默认勾着；取消勾选后摘要变 0、应用不能点
    await side.getByTestId("tabs-rule-duplicates").click();
    await side.getByTestId("tabs-plan-close").waitFor();
    result.planRows = await side.getByTestId("tabs-plan-close").locator(".tabs-row").count();
    const row = side.getByTestId("tabs-plan-close").locator(".tabs-row").first();
    await row.getByRole("checkbox").click();
    result.summaryUnchecked = (await side.getByTestId("tabs-summary").textContent())?.trim() ?? "";
    result.applyDisabledWhenEmpty = await side.getByTestId("tabs-apply").isDisabled();
    await row.getByRole("checkbox").click();
    result.countBeforeApply = await count();

    // 应用：真的关掉一页；结果、最近关掉的
    await side.getByTestId("tabs-apply").click();
    await side.getByTestId("tabs-outcome").waitFor();
    result.outcomeCounts = (await side.getByTestId("tabs-outcome-counts").textContent())?.trim() ?? "";
    await waitCondition(async () => (await count()) === 2);
    result.countAfterApply = await count();
    await side.getByTestId("tabs-closed-toggle").click();
    await waitCondition(async () => (await side.getByTestId("tabs-closed").locator(".tabs-lib-row").count()) === 1);
    result.closedRows = await side.getByTestId("tabs-closed").locator(".tabs-lib-row").count();

    // 撤销上一次：关掉的打开回来
    await side.getByTestId("tabs-undo").click();
    await side.getByTestId("tabs-undo-text").waitFor();
    result.undoText = (await side.getByTestId("tabs-undo-text").textContent())?.trim() ?? "";
    await waitCondition(async () => (await count()) === 3);
    result.countAfterUndo = await count();
    await side.bringToFront();

    // 让助手整理：带一句话，方案标“你让助手整理的”，导航上的角标是 1；不动标签页
    await side.getByTestId("tabs-ask-input").fill("关掉重复的");
    await side.getByTestId("tabs-ask").click();
    await side.getByTestId("tabs-plan-source").filter({ hasText: "你让助手整理的" }).waitFor({ timeout: 20_000 });
    result.askSource = (await side.getByTestId("tabs-plan-source").textContent())?.trim() ?? "";
    result.askInstruction = fixture.tabPlans.at(-1)?.instruction;
    await side.getByTestId("side-tab-tabs").locator(".ui-count").waitFor();
    result.navBadge = (await side.getByTestId("side-tab-tabs").locator(".ui-count").textContent())?.trim() ?? "";
    result.countAfterAsk = await count();

    // popup 的入口：几个开着、有待处理方案的点（在「不用了」之前看）
    const popup = await open("popup.html");
    await popup.getByTestId("popup-tabs-pending").waitFor();
    result.popupCount = (await popup.getByTestId("popup-tabs-count").textContent())?.trim() ?? "";
    await popup.close();

    // 不用了：方案收起，角标消失，后台没有待处理的方案
    await side.bringToFront();
    await side.getByTestId("tabs-dismiss").click();
    await side.getByTestId("tabs-plan").waitFor({ state: "detached" });
    await waitCondition(async () => (await side.getByTestId("side-tab-tabs").locator(".ui-count").count()) === 0);
    result.badgeAfterDismiss = await side.getByTestId("side-tab-tabs").locator(".ui-count").count();
    assert.equal(await count(), 3);

    // 管理页：打开“允许助手查看全部标签页”，后台的设置跟着变，再关回去
    const admin = await open("options.html#tabs");
    await admin.getByTestId("admin-tabs").waitFor();
    await admin.getByTestId("admin-tabs-assistant").click();
    await waitCondition(async () => (await admin.evaluate(async () => (await chrome.runtime.sendMessage({ type: "omem-tabs:settings:get" })).settings.allowAssistant)) === true);
    result.allowAssistant = true;
    await admin.getByTestId("admin-tabs-assistant").click();
    await waitCondition(async () => (await admin.evaluate(async () => (await chrome.runtime.sendMessage({ type: "omem-tabs:settings:get" })).settings.allowAssistant)) === false);
    return result as TabsUiScenario;
  } finally {
    // 清掉这次留下的网页、收起和关掉的记录，别的用例从干净的状态开始
    const cleaner = pages.find((page) => !page.isClosed());
    await cleaner?.evaluate(async (origin) => {
      const tabs = (await chrome.tabs.query({})).filter((tab) => tab.url?.startsWith(origin));
      if (tabs.length) await chrome.tabs.remove(tabs.map((tab) => tab.id!));
      await chrome.runtime.sendMessage({ type: "omem-tabs:closed:clear" });
    }, fixture.origin).catch(() => undefined);
    for (const page of pages) await page.close().catch(() => undefined);
    await fixture.close();
  }
};

export const tabsUiCommands = { runTabsUiScenario };
