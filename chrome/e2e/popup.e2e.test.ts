import { describe, expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { PanelNativeControlsScenarioResult, PopupSwitchesScenarioResult } from "./popup-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runPopupSwitchesScenario: (origin: string) => Promise<PopupSwitchesScenarioResult>;
    runPanelNativeControlsScenario: () => Promise<PanelNativeControlsScenarioResult>;
  }
}

// popup 只有状态和开关（设计说明 chrome/docs/changes/surfaces/design.md 第 2 节）；编辑在 DevTools 的 omem 面板。
describe("popup e2e", () => {
  test("switches the Mock scene and the switch for the current tab, and the login profile with a reload hint", async () => {
    const result = await commands.runPopupSwitchesScenario(window.location.origin);

    expect(result.noSetText).toContain("这一页没有 Mock 集");
    expect(result.mockSummaryOn).toContain("弹窗测试集");
    expect(result.mockSummaryOff).toContain("已暂停");
    expect(JSON.parse(result.bodyAfterScene)).toEqual({ real: false, scene: "乙" });
    expect(result).toMatchObject({
      sceneAfterSwitch: "scene-b",
      enabledAfterOff: false,
      enabledAfterOn: true,
      activeAfterSwitch: "p-b",
      reloadHintVisible: true,
      nativeControls: 0,
      pickEnabled: true
    });
    expect(result.loginSub).toContain("的档案 2 份");
  });

  test("DevTools pages moved to shared/ui have no native select, checkbox or radio", async () => {
    expect(await commands.runPanelNativeControlsScenario()).toEqual({
      network: 0,
      "user-state": 0,
      "device-emulation": 0,
      "resource-search": 0,
      mock: 0
    });
  });
});
