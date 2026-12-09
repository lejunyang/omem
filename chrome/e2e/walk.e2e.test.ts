import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { WalkScenarioResult } from "./walk-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runWalkScenario: (origin: string) => Promise<WalkScenarioResult>;
  }
}

test("走查：在测试页上采快照交给 omem，点一条问题在页面上框出元素，忽略后进已忽略，刷新后提示页面变了", { timeout: 90_000 }, async () => {
  const result = await commands.runWalkScenario(window.location.origin);
  // 先问（不带快照）拿认组件的规则，再交快照
  expect(result.requests.map((r) => r.hasProbe)).toEqual([false, true]);
  expect(result.requests[0].url).toMatch(/\/e2e\/pick-fixture\.html$/);
  expect(result.probeHasTitle).toBe(true);
  expect(result.summary).toContain("1 个错误");
  expect(result.summary).toContain("查了 12 个元素");
  expect(result.items).toBe(1);
  // 框的就是标题（框比元素各边外扩 3px）
  expect(result.markOffset).toBeLessThanOrEqual(2);
  expect(result.markText).toContain("字号、字重或行高不在档位里");
  expect(result.ignoreBody).toEqual({ updates: [{ id: "ufd-1", status: "ignored", note: "标题沿用旧版字号" }] });
  expect(result.ignoredTab).toContain("已忽略：标题沿用旧版字号");
  expect(result.staleAfterReload).toBe(true);
});
