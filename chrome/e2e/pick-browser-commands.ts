import { startBridgeFixture } from "./bridge-fixture.ts";
import { dropLocalMockSet, useLocalMockSet } from "./mock-local-set.ts";
import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";

// 不用 CDP 的默认模式与「选择」（代码里叫 pick）的 e2e：真实扩展、真实页面、真实截图。
// e2e 的 manifest 带 <all_urls>（scripts/run-e2e.mjs），相当于用户已授权所有站点。

export interface NoCdpScenarioResult {
  unavailableMockStatus: number;
  mode: string;
  attachedAfterPanelCalls: number;
  observerMode: string;
  controlsCdpDisabled: boolean;
  registered: string[];
  fetchText: string;
  xhrText: string;
  mockedStatus: boolean;
}

export interface PickScenarioResult {
  records: Array<{ seq: number; kind: string; title: string; spacings: string[]; width: number; height: number; elementCount: number }>;
  pickCards: number;
  chipText: string;
  draftIsArray: boolean;
  draftRefCount: number;
  attachedAfter: number;
  /** 浮层用了扩展的 token（构建时从 tokens.css 换来的）：工具条的底色、“标注”勾选框的底色 */
  toolbarBackground: string;
  marksBoxBackground: string;
  hint: string;
}

type CommandContext = { context: BrowserContext };

async function extensionPage(context: BrowserContext): Promise<Page> {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const page = await context.newPage();
  await page.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
  return page;
}

async function tabIdFor(page: Page, url: string): Promise<number> {
  return page.evaluate(async (target) => (await chrome.tabs.query({})).find((tab) => tab.url === target)?.id ?? -1, url);
}

async function status(page: Page): Promise<{ mode: string; attachedTabs: number[] }> {
  return page.evaluate(() => chrome.runtime.sendMessage({ type: "omem-net:get-cdp-status" }));
}

const runNoCdpScenario: BrowserCommand<[string], NoCdpScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
  const ext = await extensionPage(context);
  const page = await context.newPage();
  const connectionKeys = ["omem.connections", "omem.connection.active"];
  const before = await ext.evaluate(keys => chrome.storage.local.get(keys), connectionKeys);
  const unsupported = await startBridgeFixture({ mockUnavailable: true });
  let mockSetId = "";
  let mockTab: number | null = null;
  try {
    await ext.evaluate(origin => chrome.storage.local.set({ "omem.cdpMode": "off",
      "omem.connections": [{ id: "unsupported-mocks", name: "测试连接", url: origin, token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "unsupported-mocks" }), unsupported.origin);
    const url = `${origin}/e2e/pick-fixture.html`;
    await page.goto(url);
    const tabId = await tabIdFor(ext, url);
    const contaminated = await ext.evaluate(tabId => chrome.runtime.sendMessage({ type: "omem-mock:command", op: "state", tabId }), tabId);
    if (contaminated.ok || contaminated.status !== 404) throw new Error("未复现连接残留导致的 Mock 列表 404：" + JSON.stringify(contaminated));
    // 页面钩子的 Mock：这个标签页选一个本地 Mock 集（不用 CDP），刷新后页面最早的请求就拿到固定响应。
    mockSetId = await useLocalMockSet(ext, tabId, new URL(origin).hostname, [{ method: "GET", path: "/e2e/pick-data.json", body: '{"source":"mock"}' }]);
    mockTab = tabId;
    await page.reload();
    await page.waitForFunction(() => document.getElementById("xhr-result")?.textContent !== "loading");
    // 面板打开时会发的几条消息：都不应该连接调试器。
    const observer = await ext.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-net:enable-cdp-observer", tabId: id }), tabId);
    const controls = await ext.evaluate(
      (id) => chrome.runtime.sendMessage({ type: "omem-net:set-network-controls", tabId: id, controls: { preserveLog: false, disableCache: true, throttlingProfile: "none" } }),
      tabId
    );
    const mocked = await ext.evaluate(
      ({ id, target }) => chrome.runtime.sendMessage({ type: "omem-mock:get-status", tabId: id, method: "GET", url: target }),
      { id: tabId, target: `${origin}/e2e/pick-data.json?from=fetch` }
    );
    const current = await status(ext);
    const registered = await ext.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).map((script) => script.id).sort());
    return {
      unavailableMockStatus: contaminated.status,
      mode: current.mode,
      attachedAfterPanelCalls: current.attachedTabs.length,
      observerMode: observer?.mode ?? "",
      controlsCdpDisabled: Boolean(controls?.cdpDisabled),
      registered,
      fetchText: (await page.textContent("#result")) ?? "",
      xhrText: (await page.textContent("#xhr-result")) ?? "",
      mockedStatus: Boolean(mocked?.mocked)
    };
  } finally {
    if (mockSetId && mockTab !== null) await dropLocalMockSet(ext, mockTab, mockSetId);
    await ext.evaluate(async ({ keys, before }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(before); }, { keys: connectionKeys, before });
    await page.close();
    await ext.close();
    await unsupported.close();
  }
};

/** 清空侧边栏「选择」页记下的内容（记录、编号和输入框草稿）和上次停的页面，让每个用例从 #1、从「选择」页开始，不受先跑的用例影响。 */
export async function clearPickRecords(page: Page): Promise<void> {
  await page.evaluate(() => chrome.storage.local.remove(["omem.pick.draft", "omem.sidepanel.view"]));
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open("omem-pick");
        request.onsuccess = () => {
          const db = request.result;
          const stores = ["records", "meta"].filter((name) => db.objectStoreNames.contains(name));
          if (!stores.length) {
            db.close();
            return resolve();
          }
          const tx = db.transaction(stores, "readwrite");
          for (const name of stores) tx.objectStore(name).clear();
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
        };
        request.onerror = () => resolve();
      })
  );
}

/** 记录条数（打开后立即关闭连接：开着的旧版本连接会挡住后台的版本升级）。 */
async function recordCount(ext: Page): Promise<number> {
  return ext.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const request = indexedDB.open("omem-pick");
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains("records")) {
            db.close();
            return resolve(0);
          }
          const count = db.transaction("records").objectStore("records").count();
          count.onsuccess = () => {
            db.close();
            resolve(count.result);
          };
        };
        request.onerror = () => resolve(0);
      })
  );
}

/** 等记录写进库，再等页面里选择的界面结束这次提交（提交中按键会被忽略）。 */
async function waitForRecords(ext: Page, expected: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while ((await recordCount(ext)) < expected) {
    if (Date.now() > deadline) throw new Error(`记下的内容没有达到 ${expected} 条`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}

const runPickScenario: BrowserCommand<[string], PickScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
  const ext = await extensionPage(context);
  const page = await context.newPage();
  const side = await context.newPage();
  try {
    await clearPickRecords(ext);
    await page.setViewportSize({ width: 1200, height: 760 });
    const url = `${origin}/e2e/pick-fixture.html`;
    await page.goto(url);
    const tabId = await tabIdFor(ext, url);
    await page.bringToFront();

    // 元素：主元素 + 一个次元素，Enter 记下
    const started = await ext.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id }), tabId);
    if (!started?.ok) throw new Error(`start failed: ${JSON.stringify(started)}`);
    await page.bringToFront();
    const toolbar = page.locator("omem-pick-root .toolbar");
    await toolbar.waitFor({ state: "visible" });
    const toolbarBackground = await toolbar.evaluate((element) => getComputedStyle(element).backgroundColor);
    const marksBoxBackground = await toolbar.locator('[data-role="marks"] .box').evaluate((element) => getComputedStyle(element).backgroundColor);
    await page.click("#submit");
    const hint = (await page.locator("omem-pick-root .hint-pill").textContent()) ?? "";
    await page.click("#cancel", { modifiers: ["Shift"] });
    await page.keyboard.press("Enter");
    await waitForRecords(ext, 1);

    // 区域
    await page.keyboard.press("r");
    await page.mouse.move(300, 100);
    await page.mouse.down();
    await page.mouse.move(640, 260, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.press("Enter");
    await waitForRecords(ext, 2);

    // 整页（逐屏拼接）
    await page.keyboard.press("p");
    await waitForRecords(ext, 3);
    await page.keyboard.press("Escape");

    const records = await ext.evaluate(
      () =>
        new Promise<PickScenarioResult["records"]>((resolve) => {
          const request = indexedDB.open("omem-pick");
          request.onsuccess = () => {
            const all = request.result.transaction("records").objectStore("records").getAll();
            all.onsuccess = () => {
              request.result.close();
              resolve(
                (all.result as Array<{ seq: number; kind: string; title: string; spacings: Array<{ label: string }>; imageSize: { width: number; height: number }; elements: unknown[] }>)
                  .sort((a, b) => a.seq - b.seq)
                  .map((record) => ({
                    seq: record.seq,
                    kind: record.kind,
                    title: record.title,
                    spacings: record.spacings.map((spacing) => spacing.label),
                    width: record.imageSize.width,
                    height: record.imageSize.height,
                    elementCount: record.elements.length
                  }))
              );
            };
          };
        })
    );

    // 侧边栏「选择」页：引用第一条进输入框
    await side.goto(ext.url().replace("popup.html", "sidepanel.html"));
    await side.locator(".record-card").first().waitFor();
    const pickCards = await side.locator(".record-card").count();
    await side.getByTestId("pick-composer").click();
    await side.keyboard.type("提交按钮和取消的间距 ");
    await side.locator(".record-card").last().locator(".record-cite").click();
    await side.waitForTimeout(600);
    const chipText = (await side.locator(".ref-chip").first().textContent()) ?? "";
    const draft = await side.evaluate(async () => (await chrome.storage.local.get("omem.pick.draft"))["omem.pick.draft"]);
    return {
      records,
      pickCards,
      chipText,
      draftIsArray: Array.isArray(draft),
      draftRefCount: Array.isArray(draft) ? draft.filter((segment: { type: string }) => segment.type === "ref").length : 0,
      attachedAfter: (await status(ext)).attachedTabs.length,
      toolbarBackground,
      marksBoxBackground,
      hint
    };
  } finally {
    await side.close();
    await page.close();
    await ext.close();
  }
};

export interface SidepanelScenarioResult {
  initial: string;
  savedAfterClick: unknown;
  afterReload: string;
  afterRequestWhileOpen: string;
  afterRequestOnLoad: string;
  staleRequestIgnored: string;
}

/**
 * 侧边栏的壳：记住上次停的页面（chrome.storage.local），打开时要求的页面（chrome.storage.session）优先，
 * 侧边栏开着时从 onChanged 收到、刚加载时读一次；过期的要求不生效。chrome.sidePanel.open 要用户手势，这里直接打开页面。
 */
const runSidepanelScenario: BrowserCommand<[], SidepanelScenarioResult> = async (commandContext) => {
  const { context } = commandContext as unknown as CommandContext;
  const ext = await extensionPage(context);
  const side = await context.newPage();
  const active = async () => ((await side.locator(".side-tab.is-active").getAttribute("data-testid")) ?? "").replace("side-tab-", "");
  const waitActive = (id: string) => side.locator(`.side-tab.is-active[data-testid="side-tab-${id}"]`).waitFor({ timeout: 5000 });
  const request = (view: string, at: number) =>
    ext.evaluate(([v, t]) => chrome.storage.session.set({ "omem.sidepanel.pendingView": { view: v, at: t } }), [view, at] as const);
  try {
    await ext.evaluate(() => chrome.storage.local.remove("omem.sidepanel.view"));
    await ext.evaluate(() => chrome.storage.session.remove("omem.sidepanel.pendingView"));
    await side.goto(ext.url().replace("popup.html", "sidepanel.html"));
    await side.locator(".side-tab.is-active").waitFor();
    const initial = await active();

    await side.getByTestId("side-tab-record").click();
    await side.waitForTimeout(300);
    const savedAfterClick = await side.evaluate(async () => (await chrome.storage.local.get("omem.sidepanel.view"))["omem.sidepanel.view"]);
    await side.reload();
    await waitActive("record");
    const afterReload = await active();

    // 开着时被要求显示「选择」页（页面里的「侧边栏」按钮走的就是这条）
    await request("pick", Date.now());
    await waitActive("pick");
    const afterRequestWhileOpen = await active();

    // 刚加载时读一次：上次停在录制，但打开时要的是「选择」
    await ext.evaluate(() => chrome.storage.local.set({ "omem.sidepanel.view": "record" }));
    await request("pick", Date.now());
    await side.reload();
    await waitActive("pick");
    await side.waitForTimeout(300);
    const afterRequestOnLoad = await active();

    // 过期的要求不算：回到上次停的录制
    await request("pick", Date.now() - 60_000);
    await ext.evaluate(() => chrome.storage.local.set({ "omem.sidepanel.view": "record" }));
    await side.reload();
    await waitActive("record");
    await side.waitForTimeout(300);
    const staleRequestIgnored = await active();
    return { initial, savedAfterClick, afterReload, afterRequestWhileOpen, afterRequestOnLoad, staleRequestIgnored };
  } finally {
    await ext.evaluate(() => chrome.storage.local.remove("omem.sidepanel.view")).catch(() => undefined);
    await ext.evaluate(() => chrome.storage.session.remove("omem.sidepanel.pendingView")).catch(() => undefined);
    await side.close();
    await ext.close();
  }
};

export const pickBrowserCommands = { runNoCdpScenario, runPickScenario, runSidepanelScenario };
