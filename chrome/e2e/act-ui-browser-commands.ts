import type { BrowserContext, Page, Worker } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { ActuatorStep, BrowserResult } from "../src/shared/bridge/bridge-protocol.ts";
import { startBridgeFixture } from "./bridge-fixture.ts";

// 「操作」页和助手操作浏览器相关几处界面的 e2e：真实扩展、真实后台（通道、执行器、写请求判定、顶部胶囊），
// omem 换成后台 e2e 的假服务（bridge-fixture.ts：hello / poll / judge / pending / answer）。
// 在场的第一条依据（一分钟内有键鼠）和窗口焦点在无头浏览器里不可控：在 service worker 里把 chrome.idle.queryState
// 和 chrome.windows.get 的 focused 换成测试能拨的值（只在这个测试里，结束时换回去），其余照真的算。
// 侧边栏当普通标签页打开，和网页在同一个窗口：网页在前台时“被操作的是前台标签页”“侧边栏开着”两条都成立。
// 走一遍：名单为空时的引导 → 没连 omem → 空闲 → 在场 / 不在场随条件变 → 任务的步骤和进度、页面顶部的胶囊、导航的点
// → 侧边栏暂停、胶囊上继续、侧边栏停下 → 等批准（横幅、角标、popup 的胶囊）→ 批准后放行并消失 → 拒绝 → 别处先答了消失
// → 登录框停下、继续 → 胶囊不进「选择」的截图 → 最近的记录 → 管理页的状态、改名、用过几次。

export interface ActUiScenario {
  offShown: boolean;
  sitesOpened: string;
  noOmemShown: boolean;
  idleShown: boolean;
  presentOn: string;
  presentOff: string;
  idleReasonOk: string;
  stepStates: string[];
  meta: string;
  capsuleText: string;
  navDot: boolean;
  pausedPhase: string;
  capsulePaused: string;
  resumedPhase: string;
  stopResult: BrowserResult;
  capsuleGone: boolean;
  bannerText: string;
  navCount: string;
  popupChip: string;
  bannerOpensAct: boolean;
  pendingLine: string;
  approvedResult: BrowserResult;
  approvedWrite: boolean;
  pendingAfterApprove: number;
  deniedResult: BrowserResult;
  deniedWrite: boolean;
  goneAfterElsewhere: boolean;
  loginShown: string;
  capsuleLogin: string;
  loginResult: BrowserResult;
  capsuleHiddenOnCapture: boolean;
  recentRows: number;
  adminStatus: string;
  renamedHello: string;
  adminUsage: string;
}

const until = async (check: () => boolean | Promise<boolean>, timeout = 20_000) => {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};
const text = async (page: Page, testid: string) => ((await page.getByTestId(testid).first().textContent()) ?? "").replace(/\s+/g, " ").trim();

/** 在 service worker 里接管在场的两条依据：idle 状态和窗口焦点（见文件开头） */
async function patchPresence(worker: Worker): Promise<void> {
  await worker.evaluate(() => {
    const g = globalThis as typeof globalThis & { __actIdle?: string; __actRestore?: () => void };
    if (g.__actRestore) return;
    const queryState = chrome.idle.queryState;
    const getWindow = chrome.windows.get;
    g.__actIdle = "active";
    chrome.idle.queryState = ((() => Promise.resolve(g.__actIdle)) as unknown) as typeof chrome.idle.queryState;
    chrome.windows.get = (async (id: number) => ({ ...(await getWindow.call(chrome.windows, id)), focused: true })) as typeof chrome.windows.get;
    g.__actRestore = () => {
      chrome.idle.queryState = queryState;
      chrome.windows.get = getWindow;
      delete g.__actRestore;
    };
  });
}
const setIdle = (worker: Worker, idle: string) => worker.evaluate((value) => ((globalThis as typeof globalThis & { __actIdle?: string }).__actIdle = value), idle);

const runActUiScenario: BrowserCommand<[], ActUiScenario> = async (commandContext) => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find((item) => item.url().endsWith("/assets/background.js")) ??
    (await context.waitForEvent("serviceworker", { predicate: (item) => item.url().endsWith("/assets/background.js") }));
  const extensionId = new URL(worker.url()).host;
  const extUrl = (path: string) => `chrome-extension://${extensionId}/${path}`;
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode", "omem.sidepanel.view", "omem.bridge.identity"];
  const side = await context.newPage();
  const page = await context.newPage();
  await side.goto(extUrl("sidepanel.html"));
  const before = await side.evaluate((list) => chrome.storage.local.get(list), keys);
  const step = (id: string, action: ActuatorStep["action"], extra: Partial<ActuatorStep> = {}): ActuatorStep => ({ id, description: `第 ${id} 步的说明`, action, ...extra });
  const result = async (task: { taskId: string }) => {
    await until(() => fixture.results.has(task.taskId), 30_000);
    return fixture.results.get(task.taskId)!;
  };
  const capsule = page.locator("omem-agent-capsule [data-testid=agent-capsule]");
  const connect = (origin: string) => side.evaluate((url) => chrome.storage.local.set({
    "omem.connections": [{ id: "act-ui", name: "测试连接", url, token: "om_act_ui", kind: "local", createdAt: 1 }],
    "omem.connection.active": "act-ui"
  }), origin);
  try {
    await patchPresence(worker);
    await side.setViewportSize({ width: 400, height: 900 });
    await side.evaluate(() => chrome.storage.local.set({ "omem.assistant.sites": [], "omem.cdpMode": "off", "omem.sidepanel.view": "act" }));
    await connect(fixture.origin);
    await side.reload();

    // 名单为空：功能没开的引导，「去加站点」打开管理页的站点一类
    const offShown = await side.getByTestId("act-off").waitFor({ timeout: 10_000 }).then(() => true, () => false);
    const opened = context.waitForEvent("page");
    await side.getByTestId("act-open-sites").click();
    const admin = await opened;
    await admin.waitForLoadState();
    const sitesOpened = new URL(admin.url()).hash;
    await admin.close();

    // 名单有站点、没有 omem 连接：没连 omem
    await side.evaluate(async () => {
      await chrome.storage.local.remove(["omem.connections", "omem.connection.active"]);
      await chrome.storage.local.set({ "omem.assistant.sites": ["127.0.0.1"] });
    });
    await side.reload();
    const noOmemShown = await side.getByTestId("act-no-omem").waitFor({ timeout: 10_000 }).then(() => true, () => false);

    // 连上：空闲；网页在前台、有键鼠、侧边栏开着 → 在场；一分钟没键鼠 → 不在场，那一条打叉
    await connect(fixture.origin);
    await until(() => fixture.hellos.length > 0);
    await page.goto(fixture.origin + "/page");
    await page.locator("#text").waitFor();
    await page.bringToFront();
    const idleShown = await side.getByTestId("act-idle").waitFor({ timeout: 10_000 }).then(() => true, () => false);
    const presence = side.getByTestId("act-presence");
    await side.locator('[data-testid=act-presence][data-present="true"]').waitFor({ timeout: 10_000 });
    const presentOn = ((await presence.textContent()) ?? "").replace(/\s+/g, " ").trim();
    await setIdle(worker, "idle");
    await side.locator('[data-testid=act-presence][data-present="false"]').waitFor({ timeout: 10_000 });
    const presentOff = ((await presence.textContent()) ?? "").replace(/\s+/g, " ").trim();
    const idleReasonOk = (await side.getByTestId("act-presence-idle").getAttribute("data-ok")) ?? "";
    await setIdle(worker, "active");

    const tabId = await side.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, page.url());

    // 一个停在第 3 步（等一个不会出现的元素）的任务：步骤、进度、页面顶部的胶囊、导航上的点
    const long = fixture.task("act", tabId, { steps: [
      step("1", "fill", { locator: { css: "#controlled" }, value: "A1" }),
      step("2", "click", { locator: { css: "#show" } }),
      step("3", "wait_for", { locator: { css: "#never" }, timeoutMs: 60_000 }),
      step("4", "extract", { extract: { text: "#text" } })
    ] }, 90_000);
    const card = side.locator(`[data-testid=act-task][data-task="${long.taskId}"]`);
    await card.waitFor({ timeout: 15_000 });
    // 前两步做完、停在第 3 步（等一个不会出现的元素）
    await until(async () => (await card.locator("[data-testid=act-steps] li").nth(2).getAttribute("data-state")) === "current");
    const stepStates = await card.locator("[data-testid=act-steps] li").evaluateAll((items) => items.map((item) => item.getAttribute("data-state") ?? ""));
    const meta = ((await card.getByTestId("act-task-meta").textContent()) ?? "").trim();
    await capsule.waitFor({ timeout: 10_000 });
    const capsuleText = ((await capsule.textContent()) ?? "").replace(/\s+/g, " ").trim();
    const navDot = (await side.locator("[data-testid=side-tab-act] .side-tab-dot").count()) > 0;

    // 侧边栏暂停 → 胶囊写“已暂停”；在胶囊上点继续（本人真的点）→ 接着做；侧边栏停下 → 任务交回失败、胶囊撤掉
    await card.getByTestId("act-pause").click();
    await side.locator(`[data-testid=act-task][data-task="${long.taskId}"][data-phase="paused"]`).waitFor({ timeout: 10_000 });
    const pausedPhase = "paused";
    await capsule.filter({ hasText: "已暂停" }).waitFor({ timeout: 10_000 });
    const capsulePaused = ((await capsule.textContent()) ?? "").replace(/\s+/g, " ").trim();
    await page.bringToFront();
    await capsule.locator('[data-action="resume"]').click();
    await side.locator(`[data-testid=act-task][data-task="${long.taskId}"][data-phase="running"]`).waitFor({ timeout: 10_000 });
    const resumedPhase = "running";
    await card.getByTestId("act-stop").click();
    const stopResult = await result(long);
    const capsuleGone = await capsule.waitFor({ state: "detached", timeout: 10_000 }).then(() => true, () => false);

    // 不在场时的写请求：等批准。别的页上出横幅，导航上提醒色的数，popup 的胶囊
    await setIdle(worker, "idle");
    await side.getByTestId("side-tab-pick").click();
    const approveTask = fixture.task("act", tabId, { steps: [step("p", "click", { locator: { css: "#pending" } })] }, 60_000);
    const banner = side.getByTestId("act-banner");
    await banner.waitFor({ timeout: 15_000 });
    const bannerText = ((await banner.textContent()) ?? "").replace(/\s+/g, " ").trim();
    const navCount = ((await side.locator("[data-testid=side-tab-act] .side-tab-count").textContent()) ?? "").trim();
    const popup = await context.newPage();
    await popup.goto(extUrl("popup.html"));
    await popup.getByTestId("popup-assistant").waitFor({ timeout: 10_000 });
    const popupChip = await text(popup, "popup-assistant");
    await popup.close();
    await banner.click();
    const bannerOpensAct = await side.locator('[data-page="act"]').isVisible() && !(await banner.isVisible());
    const item = side.getByTestId("act-pending").first();
    await item.waitFor({ timeout: 10_000 });
    const pendingLine = await text(side, "act-pending-line");
    const writesBefore = fixture.writes.length;
    await item.getByTestId("act-approve").click();
    const approvedResult = await result(approveTask);
    const approvedWrite = fixture.writes.slice(writesBefore).includes("/write/pending");
    await until(async () => (await side.getByTestId("act-pending").count()) === 0, 10_000).catch(() => undefined);
    const pendingAfterApprove = await side.getByTestId("act-pending").count();

    // 拒绝：任务交回失败，请求没发
    const denyTask = fixture.task("act", tabId, { steps: [step("d", "click", { locator: { css: "#pending" } })] }, 60_000);
    await side.getByTestId("act-pending").first().waitFor({ timeout: 15_000 });
    const beforeDeny = fixture.writes.length;
    await side.getByTestId("act-pending").first().getByTestId("act-deny").click();
    const deniedResult = await result(denyTask);
    const deniedWrite = fixture.writes.length > beforeDeny;

    // 别处先答了（飞书卡片上点了）：这里跟着消失
    const elsewhere = fixture.task("act", tabId, { steps: [step("e", "click", { locator: { css: "#pending" } })] }, 60_000);
    await side.getByTestId("act-pending").first().waitFor({ timeout: 15_000 });
    const askId = (await side.getByTestId("act-pending").first().getAttribute("data-ask")) ?? "";
    fixture.asks.get(askId)!.approved = true;
    const goneAfterElsewhere = await side.getByTestId("act-pending").first().waitFor({ state: "detached", timeout: 15_000 }).then(() => true, () => false);
    await result(elsewhere);
    await setIdle(worker, "active");

    // 登录框：任务停下等本人，侧边栏一张暖色卡、胶囊写“等你登录”；处理好（去掉密码框）点继续，任务接着做完
    await page.evaluate(() => (document.querySelector("#login")!.innerHTML = '<input type="password" aria-label="密码">'));
    const loginTask = fixture.task("act", tabId, { steps: [step("l", "extract", { extract: { text: "#text" } })] }, 60_000);
    const login = side.getByTestId("act-login");
    await login.waitFor({ timeout: 15_000 });
    const loginShown = ((await login.textContent()) ?? "").replace(/\s+/g, " ").trim();
    await capsule.filter({ hasText: "等你登录" }).waitFor({ timeout: 10_000 });
    const capsuleLogin = ((await capsule.textContent()) ?? "").replace(/\s+/g, " ").trim();
    await page.evaluate(() => (document.querySelector("#login")!.innerHTML = ""));
    await login.getByTestId("act-login-resume").click();
    const loginResult = await result(loginTask);

    // 胶囊不进「选择」的截图：任务进行中进入「选择」截一张，看胶囊的宿主在截图时被藏起来
    const hold = fixture.task("act", tabId, { steps: [step("h", "wait_for", { locator: { css: "#never" }, timeoutMs: 60_000 })] }, 70_000);
    await capsule.waitFor({ timeout: 15_000 });
    await page.evaluate(() => {
      const host = document.querySelector("omem-agent-capsule")!;
      (window as unknown as { __captured: string[] }).__captured = [];
      new MutationObserver(() => (window as unknown as { __captured: string[] }).__captured.push(host.getAttribute("data-capturing") ?? "")).observe(host, { attributes: true, attributeFilter: ["data-capturing"] });
    });
    await side.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id }), tabId);
    await page.bringToFront();
    await page.locator("omem-pick-root .toolbar").waitFor({ state: "visible" });
    await page.click("#text");
    await page.keyboard.press("Enter");
    await page.locator("omem-pick-root .toast").filter({ hasText: "已记下" }).waitFor({ timeout: 10_000 });
    const capsuleHiddenOnCapture = (await page.evaluate(() => (window as unknown as { __captured: string[] }).__captured)).includes("all");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await side.locator(`[data-testid=act-task][data-task="${hold.taskId}"]`).getByTestId("act-stop").click();
    await result(hold);

    const recentRows = await side.locator("[data-testid=act-recent] li").count();

    // 管理页：已登记、改名后重新登记、站点后面写用过几次
    const options = await context.newPage();
    await options.goto(extUrl("options.html#sites"));
    await options.getByTestId("admin-sites-status").filter({ hasText: "已登记" }).waitFor({ timeout: 10_000 });
    const adminStatus = await text(options, "admin-sites-status");
    const hellos = fixture.hellos.length;
    await options.getByTestId("admin-browser-name").fill("测试用的浏览器");
    await options.getByTestId("admin-browser-rename").click();
    await until(() => fixture.hellos.length > hellos, 15_000);
    const renamedHello = String((fixture.hellos.at(-1) as { name?: string }).name ?? "");
    const adminUsage = ((await options.locator("[data-testid=admin-sites-item] .adm-host-what").first().textContent()) ?? "").trim();
    await options.close();

    return {
      offShown, sitesOpened, noOmemShown, idleShown, presentOn, presentOff, idleReasonOk, stepStates, meta, capsuleText, navDot,
      pausedPhase, capsulePaused, resumedPhase, stopResult, capsuleGone, bannerText, navCount, popupChip, bannerOpensAct, pendingLine,
      approvedResult, approvedWrite, pendingAfterApprove, deniedResult, deniedWrite, goneAfterElsewhere, loginShown, capsuleLogin, loginResult,
      capsuleHiddenOnCapture, recentRows, adminStatus, renamedHello, adminUsage
    };
  } finally {
    await worker.evaluate(() => (globalThis as typeof globalThis & { __actRestore?: () => void }).__actRestore?.()).catch(() => undefined);
    await side.evaluate(async ({ list, saved }) => {
      await chrome.storage.local.remove(list);
      await chrome.storage.local.set(saved);
    }, { list: keys, saved: before }).catch(() => undefined);
    await page.close().catch(() => undefined);
    await side.close().catch(() => undefined);
    await fixture.close();
  }
};

export const actUiBrowserCommands = { runActUiScenario };
