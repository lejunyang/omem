import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { openExtensionPanel, showPanelPage } from "./panel-page";

// popup 的几个开关（Mock 总开关、登录态切换）和“界面里没有原生控件”。popup 和 DevTools 面板都加载真实构建。
// popup 在普通标签页里打开时“当前标签页”是它自己：把 tabs.query 的 active+currentWindow 指到测试页上（只在测试里）。

export interface PopupSwitchesScenarioResult {
  mockSummaryOn: string;
  mockSummaryOff: string;
  groupsAfterOff: boolean[];
  pausedGroups: unknown;
  groupsAfterOn: boolean[];
  loginSub: string;
  activeAfterSwitch: unknown;
  reloadHintVisible: boolean;
  nativeControls: number;
  pickEnabled: boolean;
}

export interface PanelNativeControlsScenarioResult {
  network: number;
  "user-state": number;
  "device-emulation": number;
  "resource-search": number;
}

const commandContext = (command: unknown) => (command as { context: BrowserContext }).context;
const NATIVE = "select, input[type=checkbox], input[type=radio]";

async function openPopupFor(context: BrowserContext, url: string): Promise<Page> {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const page = await context.newPage();
  await page.addInitScript((target) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = ((info: chrome.tabs.QueryInfo) =>
      info?.active && info?.currentWindow ? query({ url: target }) : query(info)) as typeof chrome.tabs.query;
  }, url);
  await page.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
  return page;
}

async function storageGet<T>(page: Page, key: string): Promise<T> {
  return page.evaluate(async (name) => (await chrome.storage.local.get(name))[name], key) as Promise<T>;
}

async function waitStorage(page: Page, key: string, check: (value: unknown) => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check(await storageGet(page, key))) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`storage ${key} 没有等到预期的值`);
}

export const popupBrowserCommands = {
  runPopupSwitchesScenario: (async (command, origin: string) => {
    const context = commandContext(command);
    const target = await context.newPage();
    const url = `${origin}/e2e/pick-fixture.html`;
    await target.goto(url);
    const page = await openPopupFor(context, url);
    try {
      const pattern = `${new URL(origin).protocol}//${new URL(origin).host}/*`;
      await page.evaluate(
        async ({ pattern }) => {
          const now = Date.now();
          const rule = (id: string, groupId: string, enabled = true) => ({ id, groupId, name: id, enabled, scope: "global", domain: "", matcherQuery: "url:/x", method: "", url: "/x", action: "replace-body", responseHeaders: [], responseBody: "{}", script: "", createdAt: now, updatedAt: now });
          const profile = (id: string, name: string) => ({ id, name, enabled: false, matchPatterns: [pattern], controls: { cookie: true, webStorage: false }, applyMode: "patch-only", cookieJar: [], storageByScope: {}, createdAt: now, updatedAt: now });
          await chrome.storage.local.clear();
          await chrome.storage.local.set({
            "omem.mockGroups": [
              { id: "g-1", name: "组一", enabled: true, pageUrlContains: "", createdAt: now, updatedAt: now },
              { id: "g-2", name: "组二", enabled: false, pageUrlContains: "", createdAt: now, updatedAt: now },
              { id: "g-3", name: "组三", enabled: true, pageUrlContains: "", createdAt: now, updatedAt: now }
            ],
            "omem.mockRules": [rule("r-1", "g-1"), rule("r-2", "g-1", false), rule("r-3", "g-2"), rule("r-4", "g-3")],
            "omem.userStateProfiles": [profile("p-a", "测试账号 A"), profile("p-b", "测试账号 B")],
            "omem.activeUserStateProfileId": null
          });
        },
        { pattern }
      );
      await page.reload();
      const summary = page.getByTestId("popup-mock-summary");
      await summary.getByText("2 条规则生效").waitFor();
      const mockSummaryOn = await summary.innerText();

      // Mock 总开关：关掉记下开着的组，再打开只恢复那几组（组二本来就关着）
      await page.getByTestId("popup-mock-toggle").click();
      await waitStorage(page, "omem.mockGroups", (groups) => (groups as Array<{ enabled: boolean }>).every((group) => !group.enabled));
      await summary.getByText("已暂停").waitFor();
      const mockSummaryOff = await summary.innerText();
      const groupsAfterOff = (await storageGet<Array<{ enabled: boolean }>>(page, "omem.mockGroups")).map((group) => group.enabled);
      const pausedGroups = await storageGet(page, "omem.popup.mockPausedGroups");
      await page.getByTestId("popup-mock-toggle").click();
      await waitStorage(page, "omem.mockGroups", (groups) => (groups as Array<{ enabled: boolean }>).some((group) => group.enabled));
      const groupsAfterOn = (await storageGet<Array<{ enabled: boolean }>>(page, "omem.mockGroups")).map((group) => group.enabled);

      // 登录态：下拉切到 B，后台应用成功后才算切过去，给出“已打开的页面要刷新”
      const loginSub = await page.getByTestId("popup-login").locator("small").innerText();
      await page.getByTestId("popup-login-select").click();
      await page.getByRole("option", { name: /测试账号 B/ }).click();
      await page.getByTestId("popup-login-reload").waitFor({ timeout: 10_000 });
      const activeAfterSwitch = await storageGet(page, "omem.activeUserStateProfileId");

      return {
        mockSummaryOn,
        mockSummaryOff,
        groupsAfterOff,
        pausedGroups,
        groupsAfterOn,
        loginSub,
        activeAfterSwitch,
        reloadHintVisible: await page.getByText("已经打开的页面要刷新才会显示这个账号").isVisible(),
        nativeControls: await page.locator(NATIVE).count(),
        pickEnabled: await page.getByTestId("popup-pick-element").isEnabled()
      };
    } finally {
      await page.evaluate(async () => {
        await chrome.runtime.sendMessage({ type: "omem-user-state:disable-profile" });
        await chrome.storage.local.clear();
      }).catch(() => undefined);
      await page.close();
      await target.close();
    }
  }) satisfies BrowserCommand<[string], PopupSwitchesScenarioResult>,

  /** DevTools 面板里换过组件的几页（Mock 页除外：旧编辑器原样放着）没有原生的下拉、勾选框、单选框。 */
  runPanelNativeControlsScenario: (async (command) => {
    const page = await openExtensionPanel(commandContext(command));
    try {
      await page.evaluate(async () => {
        const now = Date.now();
        await chrome.storage.local.set({
          "omem.userStateProfiles": [{ id: "p-a", name: "测试账号 A", enabled: false, matchPatterns: ["https://example.com/*"], controls: { cookie: true, webStorage: false }, applyMode: "patch-only", cookieJar: [], storageByScope: {}, createdAt: now, updatedAt: now }]
        });
      });
      const counts = {} as PanelNativeControlsScenarioResult;
      for (const view of ["network", "user-state", "device-emulation", "resource-search"] as const) {
        await showPanelPage(page, view);
        await page.waitForTimeout(150);
        if (view === "network") {
          // 展开“更多”和“筛选方案”两块，它们里面的控件也算
          await page.getByTestId("panel-more").click();
          await page.getByTestId("panel-presets").click();
        }
        if (view === "device-emulation") await page.locator(".device-advanced summary").click();
        counts[view] = await page.locator(NATIVE).count();
      }
      return counts;
    } finally {
      await page.evaluate(() => chrome.storage.local.clear()).catch(() => undefined);
      await page.close();
    }
  }) satisfies BrowserCommand<[], PanelNativeControlsScenarioResult>
};
