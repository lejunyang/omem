import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { WatchUiScenario } from "./watch-ui-browser-commands.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    runWatchUiScenario(): Promise<WatchUiScenario>;
  }
}

test("观察的界面：从「选择」建任务、侧边栏管理、页面标记、popup 和「这一页」的数、失效后重新选一块", { timeout: 120_000 }, async () => {
  const result = await commands.runWatchUiScenario();
  expect(result.emptyShown).toBe(true);
  // 表单：标签自动填元素的名字；条件必填；例子能点；间隔 5 分钟
  expect(result.suggestedLabel).toBe("6");
  expect(result.conditionError).toBe(true);
  expect(result.created).toEqual({ condition: "数量变成 0", intervalMinutes: 5, whenClosed: "open_background", label: "待处理的单数" });
  expect(result.createdToast).toContain("已经开始观察");
  expect(result.createdToast).toContain("去侧边栏看");
  // 侧边栏：这一页上的一条、导航蓝点、「这一页」那一行的观察数
  expect(result.hereItems).toBe(1);
  expect(result.navDot).toBe(true);
  expect(result.hereCounts).toContain("1 观察");
  // 页面上的标记：胶囊写标签；选择截图时整个藏起来
  expect(result.markTag).toContain("待处理的单数");
  expect(result.marksHiddenOnCapture).toBe(true);
  // 页面变了：立刻看一次显示变化和对比，omem 收到一次变化
  expect(result.changeShown).toContain("变了");
  expect(result.diffLines.some((line) => line.includes("6"))).toBe(true);
  expect(result.diffLines.some((line) => line.includes("0"))).toBe(true);
  expect(result.reportedChanges).toBe(1);
  expect(result.pausedState).toBe("paused");
  expect(result.pausedRemote).toBe(true);
  expect(result.resumedState).toBe("ok");
  expect(result.editedCondition).toBe("待处理变成 0 就叫我");
  expect(result.popupWatch).toBe("观察 1");
  // 元素没了三次：失效，导航上提醒色的数；重新选一块后恢复，omem 那边的定位也换了
  expect(result.invalidState).toBe("invalid");
  expect(result.navWarn).toBe("1");
  expect(result.relocatedState).toBe("ok");
  expect(result.relocatedLocator).toContain("status-new");
  // 侧边栏关了标记撤掉；“关着也显示”打开后又画上
  expect(result.marksAfterClose).toBe(0);
  expect(result.marksAlways).toBe(1);
  expect(result.deletedRows).toBe(0);
  expect(result.emptyAfterDelete).toBe(true);
});
