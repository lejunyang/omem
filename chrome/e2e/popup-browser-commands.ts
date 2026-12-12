import { waitCondition } from "./wait-condition.ts";
import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { MockReply } from "../src/shared/mock/mock-messages";
import { openExtensionPanel, showPanelPage } from "./panel-page";

// popup 的几个开关（Mock 总开关和场景下拉、登录态切换）和“界面里没有原生控件”。popup 和 DevTools 面板都加载真实构建。
// popup 在普通标签页里打开时“当前标签页”是它自己：把 tabs.query 的 active+currentWindow 指到测试页上（只在测试里）。

export interface PopupSwitchesScenarioResult {
  mockSummaryOn: string;
  mockSummaryOff: string;
  enabledAfterOff: boolean;
  enabledAfterOn: boolean;
  sceneAfterSwitch: string | undefined;
  bodyAfterScene: string;
  noSetText: string;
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
  mock: number;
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

async function mockEnabled(page: Page, tabId: number): Promise<boolean> {
  const reply: MockReply<"state"> = await page.evaluate(id =>
    chrome.runtime.sendMessage({ type: "omem-mock:command", tabId: id, op: "state" }), tabId);
  if (!reply.ok) throw new Error(reply.error);
  return reply.value.state.enabled;
}

export const popupBrowserCommands = {
  runPopupSwitchesScenario: (async (command, origin: string) => {
    const context = commandContext(command);
    const target = await context.newPage();
    const url = `${origin}/e2e/pick-fixture.html`;
    const apiPath = "/e2e/popup-mock-fixture";
    await target.route(`**${apiPath}`, route => route.fulfill({ json: { real: true } }));
    await target.goto(url);
    const page = await openPopupFor(context, url);
    try {
      const pattern = `${new URL(origin).protocol}//${new URL(origin).host}/*`;
      await page.evaluate(
        async ({ pattern }) => {
          const now = Date.now();
          const profile = (id: string, name: string) => ({ id, name, enabled: false, matchPatterns: [pattern], controls: { cookie: true, webStorage: false }, applyMode: "patch-only", cookieJar: [], storageByScope: {}, createdAt: now, updatedAt: now });
          await chrome.storage.local.clear();
          await chrome.storage.local.set({
            "omem.userStateProfiles": [profile("p-a", "测试账号 A"), profile("p-b", "测试账号 B")],
            "omem.activeUserStateProfileId": null
          });
        },
        { pattern }
      );
      await page.reload();
      const tabId = await page.evaluate(async targetUrl => (await chrome.tabs.query({ url: targetUrl }))[0].id!, url);
      const command = async (op: string, args: object = {}) => {
        const reply = await page.evaluate(message => chrome.runtime.sendMessage(message), { ...args, type: "omem-mock:command", tabId, op });
        if (!reply?.ok) throw new Error(op + " " + JSON.stringify(reply));
        return reply.value;
      };
      // 还没有集时：一句“这一页没有 Mock 集”和“去侧边栏”
      const noSetText = await page.getByTestId("popup-mock").innerText();

      // 这一页的本地集：一个接口两个变体，场景乙打开一个开关换成第二个变体
      const variant = (id: string, scene: string) => ({ id, label: id, status: 200, headers: { "content-type": "application/json" }, body: { real: false, scene } });
      const saved = await command("create", { space: null, data: { name: "弹窗测试集", sites: [{ host: new URL(origin).hostname }], repo: null, content: {
        interfaces: [{ id: "api", label: "测试接口", match: { method: "GET", path: apiPath }, variants: [variant("a", "甲"), variant("b", "乙")] }],
        dimensions: [], flows: [], switches: [{ id: "to-b", label: "换成乙", variants: { api: "b" } }],
        scenes: [{ id: "scene-a", label: "场景甲" }, { id: "scene-b", label: "场景乙", switches: ["to-b"] }]
      } } });
      await command("change", { mutation: { kind: "sets", ids: [saved.id] } });
      await command("change", { mutation: { kind: "scene", setId: saved.id, id: "scene-a" } });
      const responseIs = (expect: string) => waitCondition(() => target.evaluate(async ({ apiPath, expect }) => {
        const response = await fetch(apiPath);
        const data = await response.json();
        return (data.real ? "real" : data.scene) === expect;
      }, { apiPath, expect }), 10_000, 100);
      const summary = page.getByTestId("popup-mock-summary");
      await summary.getByText("弹窗测试集").waitFor();
      const mockSummaryOn = await summary.innerText();
      await responseIs("甲");

      // 场景下拉：切到场景乙，页面上的请求跟着换
      await page.getByTestId("popup-mock-scene").click();
      await page.getByRole("option", { name: /场景乙/ }).click();
      await responseIs("乙");
      const sceneAfterSwitch = (await command("state")).state.selections[saved.id]?.scene;
      const bodyAfterScene = await target.evaluate(async path => (await fetch(path)).text(), apiPath);

      // 总开关：关掉以后请求发到真实接口，再开回到所选场景
      await page.getByTestId("popup-mock-toggle").click();
      await summary.getByText("已暂停").waitFor();
      const mockSummaryOff = await summary.innerText();
      const enabledAfterOff = await mockEnabled(page, tabId);
      await responseIs("real");
      await page.getByTestId("popup-mock-toggle").click();
      await summary.getByText("个接口用 Mock").waitFor();
      const enabledAfterOn = await mockEnabled(page, tabId);
      await responseIs("乙");
      await command("change", { mutation: { kind: "sets", ids: [] } });
      await command("delete", { id: saved.id, baseRevision: saved.revision });

      // 登录态：下拉切到 B，后台应用成功后才算切过去，给出“已打开的页面要刷新”
      const loginSub = await page.getByTestId("popup-login").locator("small").innerText();
      await page.getByTestId("popup-login-select").click();
      await page.getByRole("option", { name: /测试账号 B/ }).click();
      await page.getByTestId("popup-login-reload").waitFor({ timeout: 10_000 });
      const activeAfterSwitch = await storageGet(page, "omem.activeUserStateProfileId");

      return {
        mockSummaryOn,
        mockSummaryOff,
        enabledAfterOff,
        enabledAfterOn,
        sceneAfterSwitch,
        bodyAfterScene,
        noSetText,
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

  /** DevTools 面板里的各页（Mock 页是新编辑器）没有原生的下拉、勾选框、单选框。 */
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
      for (const view of ["network", "user-state", "device-emulation", "resource-search", "mock"] as const) {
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
