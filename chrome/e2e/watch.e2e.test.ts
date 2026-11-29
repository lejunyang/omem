import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { WatchScenario } from "./watch-browser-commands.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    runWatchScenario(): Promise<WatchScenario>;
  }
}

test("盯住：变化上报、关页后台检查或跳过、worker 恢复及定位失效", { timeout: 45_000 }, async () => {
  const result = await commands.runWatchScenario();
  expect(result.task).toMatchObject({ baselineText: "通过", state: "ok", ruleId: `rule-${result.task.id}` });
  expect(result.task.url).toMatch(/\/watch\.html\/$/);
  expect(result.tabList).toMatchObject([{ id: result.task.id }]);
  expect(result.highlighted).toBe(true);
  expect(result.unchangedReports).toBe(0);
  expect(result.changes.map(({ oldText, newText, url }) => [oldText, newText, url])).toEqual([
    ["通过", "失败", result.task.url],
    ["失败", "复核中", result.task.url],
    ["复核中", "已恢复", result.task.url]
  ]);
  expect(result.background).toEqual({ visits: 1, tabsLeft: 0 });
  expect(result.skipped).toEqual({ outcome: "skipped", visits: 0 });
  expect(result.afterRestart).toMatchObject({ id: result.task.id, state: "ok", baselineText: "已恢复" });
  expect(result.missingCounts).toEqual([1, 2, 3]);
  expect(result.checks.map(({ state }) => state)).toEqual(["ok", "missing", "invalid"]);
  expect(result.checksAfterInvalid).toBe(3);
  expect(result.deleted).toBe(true);
  expect(result.alarmPeriod).toBe(1);
});
