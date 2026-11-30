import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { openExtensionPanel } from "./panel-page";

// 扩展管理页（options.html）的 e2e：连接的添加（真实 omem 的确认页）、切换和删除，站点名单的增删和格式校验，
// 几个开关写进 storage。另外导出 connectViaAdmin：侧边栏的连接管理搬到管理页以后，别的用例经它连 omem。

export interface AdminScenarioResult {
  /** 侧边栏点“管理连接”时打开的是管理页 */
  openedFromSide: boolean;
  /** popup 头部的齿轮、DevTools 面板导航底部的「管理页」都切到管理页 */
  openedFromPopup: boolean;
  openedFromPanel: boolean;
  /** popup 的报错胶囊要求侧边栏落到哪一页 */
  popupDiagView: string;
  connectionsAfterAdd: string[];
  activeAfterSwitch: string;
  sideNameAfterSwitch: string;
  connectionsAfterRemove: string[];
  siteError: string;
  sites: unknown;
  hereSettings: unknown;
  consoleOn: unknown;
  cdpMode: unknown;
  recordOverlay: unknown;
  /** 连接表单上的披露：概括一直在、明细默认收着、点开后三类都在、链到隐私政策页 */
  disclosure: { lead: boolean; detailHiddenAtFirst: boolean; groups: string[]; agree: string; privacyHref: string };
  /** 打开“所有网站都查”以后，同意过的站点名单置灰（输入框不能用） */
  allowedDisabled: boolean;
  hashAfterNav: string;
  shortcuts: number;
  version: string;
}

type CommandContext = { context: BrowserContext };

export function extensionIdOf(context: BrowserContext): Promise<string> {
  const worker = context.serviceWorkers()[0];
  return (worker ? Promise.resolve(worker) : context.waitForEvent("serviceworker")).then((w) => new URL(w.url()).host);
}

/**
 * 在管理页添加一条本机连接：填地址、点「连接并登录」，在打开的 omem 确认页点「允许」，等管理页显示已连上。
 * 返回连上的用户名。admin 是已经打开的一个标签页（这里会把它导到管理页）。
 */
export async function connectViaAdmin(context: BrowserContext, admin: Page, extensionId: string, url: string, name = ""): Promise<string> {
  await admin.goto(`chrome-extension://${extensionId}/options.html#connections`);
  const form = admin.getByTestId("admin-connection-form");
  await form.waitFor();
  // 已经有连接时默认是“远程地址”，地址框是空的；两种都直接填
  await form.locator("input").first().fill(url);
  if (name) await form.getByPlaceholder("可不填").fill(name);
  const confirmPage = context.waitForEvent("page");
  await form.getByRole("button", { name: "连接并登录" }).click();
  const confirm = await confirmPage;
  await confirm.getByRole("button", { name: "允许" }).click();
  await confirm.getByText("已允许").waitFor();
  await confirm.close();
  const status = admin.locator(".adm-conn-status");
  await status.filter({ hasText: "已连上" }).waitFor({ timeout: 15_000 });
  return ((await status.textContent()) ?? "").replace(/^.*已连上 · /, "").trim();
}

const runAdminScenario: BrowserCommand<[string], AdminScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
  const { startOmem } = await import("./omem-browser-commands");
  const first = await startOmem();
  const second = await startOmem();
  const extensionId = await extensionIdOf(context);
  const admin = await context.newPage();
  const side = await context.newPage();
  try {
    await admin.setViewportSize({ width: 1440, height: 900 });
    await admin.goto(`chrome-extension://${extensionId}/options.html`);
    await admin.evaluate(() => chrome.storage.local.remove(["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.here.settings", "omem.diagnostic.console", "omem.cdpMode", "omem.record.overlay"]));

    // 0. 连接表单上的披露（Chrome 应用商店要求的“收集什么、点了即同意”）
    await admin.goto(`chrome-extension://${extensionId}/options.html#connections`);
    const disclose = admin.getByTestId("connection-disclosure");
    await disclose.waitFor();
    const lead = await disclose.locator(".adm-disclose-lead").isVisible();
    const detailHiddenAtFirst = !(await admin.getByTestId("connection-disclosure-detail").isVisible());
    await disclose.getByRole("button", { name: "具体会发什么" }).click();
    await admin.getByTestId("connection-disclosure-detail").waitFor();
    const disclosure = {
      lead,
      detailHiddenAtFirst,
      groups: await admin.locator("[data-testid=connection-disclosure-detail] h3").allTextContents(),
      agree: ((await disclose.locator(".adm-disclose-agree").textContent()) ?? "").replace(/\s+/g, " ").trim(),
      privacyHref: (await admin.getByTestId("connection-privacy-link").getAttribute("href")) ?? ""
    };

    // 1. 连接：加两条，第二条加完自动用它；在列表里切回第一条，侧边栏跟着变；删掉第二条
    await connectViaAdmin(context, admin, extensionId, first.url, "第一台");
    await connectViaAdmin(context, admin, extensionId, second.url, "第二台");
    const names = () => admin.locator("[data-testid=admin-connection] b").allTextContents();
    const connectionsAfterAdd = await names();
    await side.setViewportSize({ width: 400, height: 760 });
    await side.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await side.locator(".omem-dot.is-ok").waitFor({ timeout: 15_000 });
    await admin.bringToFront();
    await admin.locator("[data-testid=admin-connection]", { hasText: "第一台" }).getByRole("button", { name: "用这条" }).click();
    await admin.locator("[data-testid=admin-connection].is-active", { hasText: "第一台" }).waitFor();
    const activeAfterSwitch = (await admin.locator("[data-testid=admin-connection].is-active b").textContent()) ?? "";
    await side.locator(".omem-chip-name", { hasText: "第一台" }).waitFor({ timeout: 10_000 });
    const sideNameAfterSwitch = (await side.locator(".omem-chip-name").textContent()) ?? "";
    await admin.locator("[data-testid=admin-connection]", { hasText: "第二台" }).getByTestId("admin-connection-remove").click();
    await admin.getByRole("alertdialog").getByRole("button", { name: "删除" }).click();
    await admin.locator("[data-testid=admin-connection]", { hasText: "第二台" }).waitFor({ state: "detached" });
    const connectionsAfterRemove = await names();

    // 侧边栏：点连接名弹出快速切换，「管理连接」打开管理页
    await side.bringToFront();
    await side.getByTestId("omem-connection").click();
    await side.getByTestId("connection-menu").waitFor();
    await side.getByTestId("manage-connections").click();
    // openOptionsPage：管理页已经开着时切到那个标签页（不开新的），没开时开一个；看当前标签页是不是管理页
    await side.waitForTimeout(500);
    const activeIsAdmin = () => side.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url?.includes("/options.html") ?? false);
    const openedFromSide = await activeIsAdmin();

    // popup 和 DevTools 面板里的「管理页」入口（manifest 有 options_page 才出现）、popup 的报错胶囊
    const diagUrl = `${origin}/e2e/diagnostic-fixture.html`;
    const target = await context.newPage();
    await target.goto(diagUrl);
    await target.click("#trigger");
    const openPopup = async () => {
      const popup = await context.newPage();
      // popup 在普通标签页里打开时“当前标签页”是它自己：把 active+currentWindow 指到测试页上（同 scripts/shots.mjs）
      await popup.addInitScript((url) => {
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = ((info: chrome.tabs.QueryInfo) => (info?.active && info?.currentWindow ? query({ url }) : query(info))) as typeof chrome.tabs.query;
      }, diagUrl);
      await popup.goto(`chrome-extension://${extensionId}/popup.html`);
      return popup;
    };
    let popup = await openPopup();
    await popup.getByTestId("popup-manage").click();
    await side.waitForTimeout(500);
    const openedFromPopup = await activeIsAdmin();
    if (!popup.isClosed()) await popup.close();
    await target.bringToFront();
    const panel = await openExtensionPanel(context);
    await panel.getByTestId("panel-manage").click();
    await side.waitForTimeout(500);
    const openedFromPanel = await activeIsAdmin();
    await panel.close();
    await side.evaluate(() => chrome.storage.session.remove("omem.sidepanel.pendingView"));
    await side.waitForFunction(
      async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        const reply = tab?.id === undefined ? null : await chrome.runtime.sendMessage({ type: "omem-diag:summary", tabId: tab.id });
        return (reply?.summary?.errorCount ?? 0) > 0;
      },
      diagUrl,
      { timeout: 10_000, polling: 300 }
    );
    popup = await openPopup();
    await popup.getByTestId("popup-diag").click();
    await side.waitForTimeout(500);
    const popupDiagView = await side.evaluate(async () => ((await chrome.storage.session.get("omem.sidepanel.pendingView"))["omem.sidepanel.pendingView"] as { view?: string } | undefined)?.view ?? "");
    if (!popup.isClosed()) await popup.close();
    await target.close();
    // 开着的侧边栏收到“要显示诊断页”会把它记成上次停的页：清掉，别的用例打开侧边栏时仍从「选择」开始
    await side.evaluate(async () => {
      await chrome.storage.session.remove("omem.sidepanel.pendingView");
      await chrome.storage.local.remove("omem.sidepanel.view");
    });

    // 2. 站点名单：带协议的拒绝并说明，主机模式规范化后存进去，移除一条
    await admin.bringToFront();
    await admin.getByTestId("admin-nav-sites").click();
    const input = admin.getByTestId("admin-sites-input");
    await input.fill("https://shop.example.test/admin");
    await admin.getByTestId("admin-sites-add").click();
    const siteError = (await admin.getByTestId("admin-sites-error").textContent()) ?? "";
    for (const pattern of ["*.Example.test", "finance.example.test", "admin.example.test:8080"]) {
      await input.fill(pattern);
      await admin.getByTestId("admin-sites-add").click();
    }
    await admin.getByRole("button", { name: "移除 finance.example.test" }).click();
    await admin.getByTestId("admin-sites-item").nth(1).waitFor();

    // 3. 这一页和诊断：三个开关、排除一个站点
    await admin.getByTestId("admin-nav-page").click();
    await admin.getByTestId("admin-here-background").click();
    await admin.getByTestId("admin-here-search").click();
    await admin.getByTestId("admin-here-excluded-input").fill("*.internal.example.test");
    await admin.getByTestId("admin-here-excluded-add").click();
    // 同意过的站点：手动加一条，再打开“所有网站都查”，名单置灰
    await admin.getByTestId("admin-here-allowed-input").fill("Shop.Example.com");
    await admin.getByTestId("admin-here-allowed-add").click();
    await admin.getByTestId("admin-here-allowed-item").first().waitFor();
    await admin.getByTestId("admin-here-allow-all").click();
    await admin.locator("[data-testid=admin-here-allowed].is-disabled").waitFor();
    const allowedDisabled = await admin.getByTestId("admin-here-allowed-input").isDisabled();
    await admin.getByTestId("admin-console").click();

    // 4. 其他：录制时页面上的红框关掉、CDP 增强、快捷键、版本
    await admin.getByTestId("admin-nav-other").click();
    await admin.getByTestId("admin-record-frame").click();
    await admin.getByTestId("admin-cdp").click();
    const shortcuts = await admin.locator("[data-testid=admin-other] ~ .adm-card .ui-setrow").count();
    const version = (await admin.getByTestId("admin-version").textContent()) ?? "";
    const hashAfterNav = await admin.evaluate(() => location.hash);
    await admin.waitForTimeout(300);

    const stored = await admin.evaluate(() => chrome.storage.local.get(["omem.assistant.sites", "omem.here.settings", "omem.diagnostic.console", "omem.cdpMode", "omem.record.overlay"]));
    // CDP 关回去：别的用例默认不连调试器
    await admin.evaluate(() => chrome.storage.local.set({ "omem.cdpMode": "off" }));
    return {
      openedFromSide,
      openedFromPopup,
      openedFromPanel,
      popupDiagView,
      connectionsAfterAdd,
      activeAfterSwitch,
      sideNameAfterSwitch,
      connectionsAfterRemove,
      siteError,
      sites: stored["omem.assistant.sites"],
      hereSettings: stored["omem.here.settings"],
      consoleOn: stored["omem.diagnostic.console"],
      cdpMode: stored["omem.cdpMode"],
      recordOverlay: stored["omem.record.overlay"],
      disclosure,
      allowedDisabled,
      hashAfterNav,
      shortcuts,
      version
    };
  } catch (error) {
    await admin.screenshot({ path: "e2e/__screenshots__/admin-failure.png" }).catch(() => undefined);
    throw error;
  } finally {
    await admin.evaluate(() => chrome.storage.local.remove(["omem.assistant.sites", "omem.here.settings", "omem.diagnostic.console", "omem.record.overlay"])).catch(() => undefined);
    await side.close();
    await admin.close();
    first.stop();
    second.stop();
  }
};

export const adminBrowserCommands = { runAdminScenario };
