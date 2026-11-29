import { describe, expect, test } from "vitest";
import { commands } from "vitest/browser";
import type {
  UserStateCookieStorageSyncScenarioResult,
  UserStateDeleteScenarioResult,
  UserStatePanelScenarioResult
} from "./browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runUserStateCookieStorageSyncScenario: (origin: string) => Promise<UserStateCookieStorageSyncScenarioResult>;
    runUserStateDeleteScenario: () => Promise<UserStateDeleteScenarioResult>;
    runUserStatePanelScenario: () => Promise<UserStatePanelScenarioResult>;
  }
}

// 登录态档案的编辑从 popup 搬到了 DevTools 的 omem 面板「登录态」页（popup 只剩切换，见 popup.e2e.test.ts）。
describe("DevTools 登录态页 e2e", () => {
  test("creates a profile for the inspected site with default controls and persists edits", async () => {
    const result = await commands.runUserStatePanelScenario();

    expect(result).toMatchObject({
      activeProfileId: null,
      createdPatterns: ["https://example.com/*"],
      cookieEnabled: true,
      profileCount: 1,
      profileName: "E2E 登录态",
      profilePatterns: ["http://127.0.0.1:*/*", "https://sso.example.com/*"],
      applyMode: "clear-then-apply",
      reloadedName: "E2E 登录态",
      reloadedPatterns: ["http://127.0.0.1:*/*", "https://sso.example.com/*"],
      reloadedStorageEnabled: true,
      reloadedApplyMode: "先清空再覆盖",
      invalidPatternRejected: true,
      storageEnabled: true
    });
  });

  test("deletes a user state profile without leaving storage data", async () => {
    const result = await commands.runUserStateDeleteScenario();

    expect(result).toMatchObject({
      emptyStateVisible: true,
      profileCountAfterCreate: 1,
      profileCountAfterCancel: 1,
      profileCountAfterDelete: 0
    });
  });

  test("syncs test page cookie and storage state", async () => {
    const result = await commands.runUserStateCookieStorageSyncScenario(window.location.origin);

    expect(result).toMatchObject({
      cookieOnlyProfileCookieValue: "browser-cookie",
      firstTabStorageValue: "profile-storage",
      secondTabStorageValue: "profile-storage",
      storageProfileValue: "browser-storage"
    });
    expect(result.matchedTabs).toBeGreaterThanOrEqual(2);
  });
});
