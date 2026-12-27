import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { extensionPage, readStore } from "./record-browser-commands";

// 录制时页面上的浮层（inject/recorder.ts，设计稿 overlay-record）的 e2e：真实扩展、真实页面。
// 控制条出现、计时在走；步骤截图里没有控制条和红框（在扩展页里解开截图量像素）；点控制条上的按钮不算一步；
// 在页面上加标记（指元素、写一句说明）；点停止能停；管理页的开关关掉以后不出现、打开立刻出现。

export interface RecordOverlayScenarioResult {
  barVisible: boolean;
  frameVisible: boolean;
  timerBefore: string;
  timerAfter: string;
  stepsText: string;
  /** 截图里控制条“停止”按钮的位置、左边红框的位置：亮度（0–255），没有浮层时是页面的浅色底 */
  shotUnderStop: number;
  shotLeftEdge: number;
  /** 没在截图时这两个位置在页面上的亮度（证明量的位置对：这时控制条和红框都在） */
  liveUnderStop: number;
  liveLeftEdge: number;
  actions: string[];
  mark: { note: string; label: string; selector: string } | null;
  stoppedStatus: string;
  barAfterStop: boolean;
  toastAfterStop: string;
  hiddenWhenOff: { bar: boolean; frame: boolean };
  barWhenTurnedOn: boolean;
  capturesAfterStop: number;
}

type CommandContext = { context: BrowserContext };

/** 在扩展页里取一步截图的几个像素的亮度（截图是 JPEG，按截图和视口的宽度比换算坐标）。 */
function shotLuminance(ext: Page, stepId: string, points: Array<{ x: number; y: number }>, viewportWidth: number): Promise<number[]> {
  return ext.evaluate(
    async ({ id, spots, width }) => {
      const blob = await new Promise<Blob | null>((resolve) => {
        const request = indexedDB.open("omem-record");
        request.onsuccess = () => {
          const db = request.result;
          const get = db.transaction("images").objectStore("images").get(id);
          get.onsuccess = () => {
            db.close();
            resolve((get.result as { blob?: Blob } | undefined)?.blob ?? null);
          };
          get.onerror = () => resolve(null);
        };
        request.onerror = () => resolve(null);
      });
      if (!blob) return spots.map(() => -1);
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      const scale = bitmap.width / width;
      return spots.map(({ x, y }) => {
        const [r, g, b] = context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data;
        return Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      });
    },
    { id: stepId, spots: points, width: viewportWidth }
  );
}

/** 页面上（不截图时）几个点的亮度：用 captureVisibleTab 截一张 */
function liveLuminance(ext: Page, points: Array<{ x: number; y: number }>, viewportWidth: number): Promise<number[]> {
  return ext.evaluate(
    async ({ spots, width }) => {
      const [tab] = await chrome.tabs.query({ url: "*://*/e2e/record-fixture.html*" });
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      const scale = bitmap.width / width;
      return spots.map(({ x, y }) => {
        const [r, g, b] = context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data;
        return Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      });
    },
    { spots: points, width: viewportWidth }
  );
}

/** 等页面藏好浮层再停录，随后放开截图队列。用前后两条消息定时序，不靠恰好在某毫秒停止。 */
async function stopBeforeCapture(context: BrowserContext, ext: Page, page: Page): Promise<number> {
  const gate = await context.serviceWorkers()[0].evaluateHandle(() => {
    const { sendMessage, captureVisibleTab } = chrome.tabs;
    let ready!: () => void, release!: () => void, restored!: () => void;
    const hidden = new Promise<void>(resolve => { ready = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const done = new Promise<void>(resolve => { restored = resolve; });
    let captures = 0;
    Object.assign(chrome.tabs, {
      async sendMessage(...args: [number, { type?: string; hidden?: boolean }]) {
        const result = await Reflect.apply(sendMessage, chrome.tabs, args);
        if (args[1]?.type === "omem-record:capture") {
          if (args[1].hidden) { ready(); await wait; }
          else restored();
        }
        return result;
      },
      captureVisibleTab(...args: unknown[]) {
        captures++;
        return Reflect.apply(captureVisibleTab, chrome.tabs, args);
      }
    });
    return { hidden, release, done, count: () => captures, reset: () => Object.assign(chrome.tabs, { sendMessage, captureVisibleTab }) };
  });
  try {
    await page.click("#grant");
    await gate.evaluate(state => state.hidden);
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:stop" }));
    return await gate.evaluate(async state => { state.release(); await state.done; return state.count(); });
  } finally {
    await gate.evaluate(state => { state.release(); state.reset(); });
    await gate.dispose();
  }
}

const runRecordOverlayScenario: BrowserCommand<[string], RecordOverlayScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
  const ext = await extensionPage(context);
  const page = await context.newPage();
  const viewport = { width: 1000, height: 700 };
  try {
    await page.setViewportSize(viewport);
    const url = `${origin}/e2e/record-fixture.html`;
    await page.goto(url);
    const tabId = await ext.evaluate(async (target) => (await chrome.tabs.query({})).find((tab) => tab.url === target)?.id ?? -1, url);
    await ext.evaluate(() => chrome.storage.local.remove("omem.record.overlay"));
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" }));
    await ext.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-record:start", goal: "看控制条", tabId: id }), tabId);
    await page.bringToFront();

    // 控制条和红框出现，计时在走（Playwright 的定位穿透 open 的 Shadow DOM）
    const bar = page.locator("omem-record-root .rec-bar");
    await bar.waitFor({ state: "visible", timeout: 10_000 });
    const frameVisible = await page.locator("omem-record-root .rec-frame").isVisible();
    const timerBefore = (await bar.locator(".rec-time").textContent()) ?? "";
    await page.waitForTimeout(2200);
    const timerAfter = (await bar.locator(".rec-time").textContent()) ?? "";

    // 停止按钮的中点、左边红框上的一点：先在页面上量（这时浮层在），再看步骤截图里那里是不是页面的底色
    const stopBox = (await bar.locator('[data-action="stop"]').boundingBox())!;
    const spots = [
      { x: stopBox.x + stopBox.width / 2, y: stopBox.y + stopBox.height / 2 },
      { x: 0, y: viewport.height / 2 }
    ];
    const [liveUnderStop, liveLeftEdge] = await liveLuminance(ext, spots, viewport.width);

    // 点页面上的按钮：记一步并截图
    await page.waitForTimeout(1200);
    await page.click("#grant");
    let shotStep = "";
    for (let i = 0; i < 60 && !shotStep; i++) {
      const steps = (await readStore(ext, "steps")) as Array<{ id: string; screenshot?: string; action: { kind: string } }>;
      shotStep = steps.find((step) => step.action.kind === "click" && step.screenshot)?.id ?? "";
      if (!shotStep) await page.waitForTimeout(100);
    }
    const [shotUnderStop, shotLeftEdge] = shotStep ? await shotLuminance(ext, shotStep, spots, viewport.width) : [-1, -1];
    await bar.locator(".rec-steps").filter({ hasText: "1 步" }).waitFor({ timeout: 5000 }).catch(() => undefined);
    const stepsText = (await bar.locator(".rec-steps").textContent()) ?? "";

    // 控制条上的「加标记」：指 #balance，写一句说明，回车记下（点控制条、指元素这两下都不算一步）
    await page.waitForTimeout(1200);
    await bar.locator('[data-action="mark"]').click();
    await page.locator("omem-record-root .point-hint").waitFor({ state: "visible" });
    await page.click("#balance");
    const input = page.locator("omem-record-root .mark-pop input");
    await input.waitFor({ state: "visible" });
    await input.fill("这里看的是可退金额");
    await input.press("Enter");
    let mark: RecordOverlayScenarioResult["mark"] = null;
    for (let i = 0; i < 50 && !mark; i++) {
      const steps = (await readStore(ext, "steps")) as Array<{ action: { kind: string; note?: string; label?: string; selector?: string } }>;
      const found = steps.find((step) => step.action.kind === "mark");
      if (found) mark = { note: found.action.note ?? "", label: found.action.label ?? "", selector: found.action.selector ?? "" };
      else await page.waitForTimeout(100);
    }

    // 停止
    await page.waitForTimeout(600);
    await bar.locator('[data-action="stop"]').click();
    await page.locator("omem-record-root .rec-toast").waitFor({ state: "visible", timeout: 5000 });
    const stoppedStatus = ((await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:state" }))) as { session?: { status?: string } })?.session?.status ?? "";
    await page.waitForTimeout(400);
    const barAfterStop = await bar.isVisible();
    const toastAfterStop = (await page.locator("omem-record-root .rec-toast").textContent()) ?? "";
    const actions = ((await readStore(ext, "steps")) as Array<{ at: number; action: { kind: string } }>).sort((a, b) => a.at - b.at).map((step) => step.action.kind);

    // 管理页的两个开关都关掉：再录，控制条和红框都不出现；打开控制条立刻出现
    await ext.evaluate(() => chrome.storage.local.set({ "omem.record.overlay": { bar: false, frame: false } }));
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" }));
    await ext.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-record:start", goal: "不要控制条", tabId: id }), tabId);
    await page.bringToFront();
    await page.waitForTimeout(1500);
    const hiddenWhenOff = { bar: !(await bar.isVisible()), frame: !(await page.locator("omem-record-root .rec-frame").isVisible()) };
    await ext.evaluate(() => chrome.storage.local.set({ "omem.record.overlay": { bar: true, frame: false } }));
    const barWhenTurnedOn = await bar.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false);

    return {
      barVisible: true,
      frameVisible,
      timerBefore,
      timerAfter,
      stepsText,
      shotUnderStop,
      shotLeftEdge,
      liveUnderStop,
      liveLeftEdge,
      actions,
      mark,
      stoppedStatus,
      barAfterStop,
      toastAfterStop,
      hiddenWhenOff,
      barWhenTurnedOn,
      capturesAfterStop: await stopBeforeCapture(context, ext, page)
    };
  } catch (error) {
    await page.screenshot({ path: "e2e/__screenshots__/record-overlay-failure.png" }).catch(() => undefined);
    throw error;
  } finally {
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" })).catch(() => undefined);
    await ext.evaluate(() => chrome.storage.local.remove("omem.record.overlay")).catch(() => undefined);
    await page.close();
    await ext.close();
  }
};

export const recordOverlayBrowserCommands = { runRecordOverlayScenario };
