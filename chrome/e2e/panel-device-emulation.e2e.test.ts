import { describe, expect, test } from "vitest";
import { commands } from "vitest/browser";
import type {
  DeviceEmulationCdpScenarioResult,
  DeviceEmulationPanelProfileScenarioResult
} from "./browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runDeviceEmulationPanelProfileScenario: () => Promise<DeviceEmulationPanelProfileScenarioResult>;
    runDeviceEmulationCdpScenario: (origin: string) => Promise<DeviceEmulationCdpScenarioResult>;
  }
}

// 设备模拟的细项从 popup 搬到了 DevTools 的 omem 面板「设备模拟」页（popup 只剩开关和当前设备）。
describe("DevTools 设备模拟页 e2e", () => {
  test("creates and reloads custom device profiles", async () => {
    const result = await commands.runDeviceEmulationPanelProfileScenario();

    expect(result).toMatchObject({
      createdProfileName: "E2E Device",
      createdProfileWidth: 375,
      reloadedProfileVisible: true
    });
    expect(result.profileCount).toBeGreaterThan(3);
  });

  test("applies device emulation to one tab through CDP and clears background state", async () => {
    const result = await commands.runDeviceEmulationCdpScenario(window.location.origin);

    expect(result).toEqual({
      enableOk: true,
      widthApplied: true,
      touchApplied: true,
      userAgentApplied: true,
      layoutMetricsReasonable: true,
      reloadWidthApplied: true,
      reloadTouchApplied: true,
      reloadUserAgentApplied: true,
      stateEnabled: true,
      disabledStateCleared: true
    });
  });
});
