import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { AdminScenarioResult } from "./admin-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runAdminScenario: (origin: string) => Promise<AdminScenarioResult>;
  }
}

test("管理页：连接的添加、切换、删除，站点名单的校验和增删，开关写进 storage；popup 和面板的入口能打开管理页、报错胶囊落到诊断页", { timeout: 180_000 }, async () => {
  const result = await commands.runAdminScenario(window.location.origin);
  expect(result.connectionsAfterAdd).toEqual(["第一台", "第二台"]);
  expect(result.activeAfterSwitch).toBe("第一台");
  expect(result.sideNameAfterSwitch).toBe("第一台");
  expect(result.connectionsAfterRemove).toEqual(["第一台"]);
  expect(result.openedFromSide).toBe(true);
  expect(result.openedFromPopup).toBe(true);
  expect(result.openedFromPanel).toBe(true);
  expect(result.popupDiagView).toBe("diagnostic");
  expect(result.siteError).toContain("协议");
  expect(result.sites).toEqual(["*.example.test", "admin.example.test:8080"]);
  expect(result.hereSettings).toEqual({ background: true, excluded: ["*.internal.example.test"], skipSearch: false });
  expect(result.consoleOn).toBe(true);
  expect(result.cdpMode).toBe("on");
  // 录制时页面上的红框关掉，控制条没动：整份写进 omem.record.overlay
  expect(result.recordOverlay).toEqual({ bar: true, frame: false });
  expect(result.hashAfterNav).toBe("#other");
  expect(result.shortcuts).toBeGreaterThanOrEqual(2);
  expect(result.version).toMatch(/^\d+\.\d+\.\d+$/);
});
