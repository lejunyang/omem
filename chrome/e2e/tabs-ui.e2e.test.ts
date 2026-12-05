import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { TabsUiScenario } from "./tabs-ui-command.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    runTabsUiScenario(): Promise<TabsUiScenario>;
  }
}

test("侧边栏「标签页」：规则出方案、勾选、应用、撤销、让助手整理、不用了、popup 入口、管理页开关", { timeout: 120_000 }, async () => {
  const result = await commands.runTabsUiScenario();
  expect(result.duplicateCount).toBe("1");
  expect(result.planRows).toBe(1);
  // 取消勾选后摘要变 0、应用不能点；看方案、勾选都不动标签页
  expect(result.summaryUnchecked).toBe("分组 0 · 关掉 0 · 收起 0");
  expect(result.applyDisabledWhenEmpty).toBe(true);
  expect(result.countBeforeApply).toBe(3);
  // 点了应用才关掉一页，记进最近关掉的；撤销打开回来
  expect(result.outcomeCounts).toBe("分组 0 · 关掉 1 · 收起 0");
  expect(result.countAfterApply).toBe(2);
  expect(result.closedRows).toBe(1);
  expect(result.undoText).toContain("打开回来 1 个");
  expect(result.countAfterUndo).toBe(3);
  // 让助手整理：附的一句话发给 omem，方案只摆出来、不动标签页，导航角标 1
  expect(result.askSource).toBe("你让助手整理的");
  expect(result.askInstruction).toBe("关掉重复的");
  expect(result.navBadge).toBe("1");
  expect(result.countAfterAsk).toBe(3);
  expect(result.popupCount).toMatch(/^\d+ 个开着$/);
  expect(result.badgeAfterDismiss).toBe(0);
  expect(result.allowAssistant).toBe(true);
});
