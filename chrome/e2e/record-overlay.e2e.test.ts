import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { RecordOverlayScenarioResult } from "./record-overlay-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runRecordOverlayScenario: (origin: string) => Promise<RecordOverlayScenarioResult>;
  }
}

test("录制时页面上的控制条：计时在走，不进步骤截图，点它不算一步，能加标记、能停止，开关关掉不出现", { timeout: 120_000 }, async () => {
  const result = await commands.runRecordOverlayScenario(window.location.origin);
  expect(result.barVisible).toBe(true);
  expect(result.frameVisible).toBe(true);
  expect(result.timerBefore).toMatch(/^\d\d:\d\d$/);
  expect(result.timerAfter).not.toBe(result.timerBefore);
  expect(result.stepsText).toBe("1 步");

  // 页面上：停止按钮是深色的实心按钮，左边缘是红框；步骤截图里这两处都是页面的浅色底
  expect(result.liveUnderStop).toBeLessThan(120);
  expect(result.liveLeftEdge).toBeLessThan(200);
  expect(result.shotUnderStop).toBeGreaterThan(220);
  expect(result.shotLeftEdge).toBeGreaterThan(220);

  // 点控制条上的「加标记」、指元素、点「停止」都不记成一步：只有点页面上的按钮和那个标记
  expect(result.actions).toEqual(["click", "mark"]);
  expect(result.mark).toMatchObject({ note: "这里看的是可退金额" });
  expect(result.mark?.selector).toContain("balance");

  expect(result.stoppedStatus).toBe("stopped");
  expect(result.barAfterStop).toBe(false);
  expect(result.toastAfterStop).toContain("录制已停止");

  expect(result.hiddenWhenOff).toEqual({ bar: true, frame: true });
  expect(result.barWhenTurnedOn).toBe(true);
  expect(result.capturesAfterStop).toBe(0);
});
