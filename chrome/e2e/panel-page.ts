import type { BrowserContext, Page } from "playwright";

// e2e 里打开 DevTools 的 omem 面板。DevTools 面板本身没法在无头浏览器里自动打开，这里把 panel.html 当普通扩展页面打开，
// 先补一个 chrome.devtools 的替身；其余（storage、后台消息、权限）都是真的。

/**
 * 在真实扩展里打开 DevTools 面板（panel.html）：面板要用 chrome.devtools，普通标签页里没有，先放一个只够面板启动的替身
 * （被检查的页面当作 https://example.com/，没有请求）。storage、后台消息、权限都是真的，所以 Mock、登录态、设备模拟的编辑
 * 能在这里走一遍；网络页的请求列表用 panel-network-harness.html。
 */
export async function openExtensionPanel(context: BrowserContext, tabId = -1, inspectedUrl?: string): Promise<Page> {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const page = await context.newPage();
  await page.addInitScript(installDevtoolsStub, inspectedUrl ? { tabId, url: inspectedUrl } : tabId);
  await page.goto(`chrome-extension://${extensionId}/panel.html`);
  await page.getByTestId("panel-tab-network").waitFor();
  return page;
}

/** 点左边导航的某一页（id 见 src/panel/components/PanelNav.vue）。 */
export async function showPanelPage(page: Page, view: string): Promise<void> {
  await page.getByTestId(`panel-tab-${view}`).click();
}

/** 在页面脚本之前跑：给 chrome 补一个 devtools 替身。只放面板启动和这几页会用到的几个接口。 */
// 传对象时被检查的页面就是那个真实标签页：location.href 回它的地址，reload 真的刷新它（登录态页的“刷新当前页”要看得到效果）。
export function installDevtoolsStub(target: number | { tabId: number; url: string }): void {
  const tabId = typeof target === "number" ? target : target.tabId;
  const url = typeof target === "number" ? "https://example.com/" : target.url;
  const listeners = { addListener() {}, removeListener() {} };
  const har = { entries: [] };
  (chrome as unknown as { devtools: unknown }).devtools = {
    inspectedWindow: {
      tabId,
      eval(expression: string, callback?: (result: unknown, error?: unknown) => void) {
        callback?.(expression === "location.href" ? url : undefined, undefined);
      },
      reload() {
        if (typeof target !== "number") void chrome.tabs.reload(tabId);
      },
      getResources(callback?: (resources: unknown[]) => void) {
        callback?.([]);
      }
    },
    network: {
      getHAR(callback?: (log: unknown) => void) {
        callback?.(har);
        return Promise.resolve(har);
      },
      onRequestFinished: listeners,
      onNavigated: listeners
    },
    panels: { openResource() {} }
  };
}

