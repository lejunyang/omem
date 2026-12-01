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
  expect(result.task).toMatchObject({ baselineText: "通过 token=fixture-old", state: "ok", ruleId: `rule-${result.task.id}` });
  expect(result.registration.baselineText).toBe("通过 token=[REDACTED]");
  expect(result.task.url).toMatch(/\/watch\.html\/$/);
  expect(result.tabList).toMatchObject([{ id: result.task.id }]);
  expect(result.highlighted).toBe(true);
  expect(result.unchangedReports).toBe(0);
  expect(result.changes.map(({ oldText, newText, url }) => [oldText, newText, url])).toEqual([
    ["通过 token=[REDACTED]", "失败 token=[REDACTED]", result.task.url],
    ["失败 token=[REDACTED]", "复核中 token=[REDACTED]", result.task.url],
    ["复核中 token=[REDACTED]", "已恢复 token=[REDACTED]", result.task.url],
    ["已恢复 token=[REDACTED]", "已恢复 token=[REDACTED]", result.task.url]
  ]);
  expect(result.background).toEqual({ visits: 1, tabsLeft: 0 });
  expect(result.skipped).toEqual({ outcome: "skipped", visits: 0 });
  expect(result.afterRestart).toMatchObject({ id: result.task.id, state: "ok", baselineText: "已恢复 token=fixture-old" });
  expect(result.afterSecretChange.baselineText).toBe("已恢复 token=fixture-new");
  expect(result.afterSecretChange.baselineHash).not.toBe(result.afterRestart.baselineHash);
  expect(JSON.stringify(result.changes)).not.toContain("fixture-old");
  expect(JSON.stringify(result.changes)).not.toContain("fixture-new");
  expect(result.missingCounts).toEqual([1, 2, 3]);
  expect(result.checks.map(({ state }) => state)).toEqual(["ok", "missing", "invalid"]);
  expect(result.checksAfterInvalid).toBe(3);
  expect(result.deleted).toBe(true);
  expect(result.alarmPeriod).toBe(1);
});
