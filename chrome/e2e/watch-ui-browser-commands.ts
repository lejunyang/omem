import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";

// 「观察」界面的 e2e：真实扩展、真实后台（watch-service、watch-marks），omem 换成一个假服务（观察的六个接口 + 侧边栏会问的几个），
// 网页是 e2e/watch-ui-fixture.html（要观察的那一块的文字和 id 由测试服务控制）。走一遍：
// 侧边栏「观察」页是空的 → 在页面上进入「选择」、选中一块、点「观察这里」→ 表单（标签自动填、条件必填、例子、间隔）→ 建好的提示
// → 侧边栏出现这一条、导航上的点、「这一页」那一行的“观察 1”→ 页面上的标记（选择的截图不带它）→ 页面变了以后「立刻看一次」显示变化和对比
// → 暂停 / 继续 / 改 → popup 的“观察 1”→ 元素没了三次变失效、导航上提醒色的数 →「重新选一块」恢复 → 侧边栏关了标记撤掉、
// 管理页的开关打开后关着也显示 → 删除。

type Row = Record<string, unknown> & { id: string; ruleId: string; paused: boolean; state: string; condition: string; intervalMinutes: number };

export interface WatchUiScenario {
  emptyShown: boolean;
  suggestedLabel: string;
  conditionError: boolean;
  created: { condition: string; intervalMinutes: number; whenClosed: string; label: string } | null;
  createdToast: string;
  hereItems: number;
  navDot: boolean;
  hereCounts: string;
  markTag: string;
  marksHiddenOnCapture: boolean;
  changeShown: string;
  diffLines: string[];
  reportedChanges: number;
  pausedState: string;
  pausedRemote: boolean;
  resumedState: string;
  editedCondition: string;
  popupWatch: string;
  invalidState: string;
  navWarn: string;
  relocatedState: string;
  relocatedLocator: string;
  marksAfterClose: number;
  marksAlways: number;
  deletedRows: number;
  emptyAfterDelete: boolean;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

/** 假的 omem：观察的六个接口、侧边栏会问的几个，加上事件流（/api/events，测试里用 emit 推处理结果）和「这一页」的返回 */
export async function startFake() {
  const fixture = await readFile(new URL("watch-ui-fixture.html", import.meta.url));
  let state: { text: string | null; id: string } = { text: "6", id: "status" };
  const rows = new Map<string, Row>();
  const changes: unknown[] = [];
  const streams = new Set<import("node:http").ServerResponse>();
  let contextGroups: unknown[] = [];
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/watch-ui.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(fixture);
      }
      if (path === "/fixture/state") return json(200, state);
      if (req.headers.authorization !== "Bearer om_watch_ui") return json(401, { error: "请先登录" });
      if (path === "/api/me") return json(200, { id: "owner", name: "小王", writes: null });
      if (path === "/api/spaces") return json(200, [{ id: "project-a", name: "项目 A" }]);
      if (path === "/api/demos") return json(200, { current: null, recent: [] });
      if (path === "/api/browser/context") return json(200, { groups: contextGroups });
      if (path === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": hello\n\n");
        streams.add(res);
        req.on("close", () => streams.delete(res));
        return;
      }
      if (path === "/api/browser/watches" && req.method === "GET") return json(200, { watches: [...rows.values()] });
      if (path === "/api/browser/watches" && req.method === "POST") {
        const data = await readJson(req);
        const id = String(data.id);
        const old = rows.get(id);
        rows.set(id, { ...old, ...data, id, ruleId: `rule-${id}`, paused: old?.paused ?? false, state: old?.state ?? "ok", lastCheckedAt: null, lastChangedAt: null } as Row);
        return json(200, { id, ruleId: `rule-${id}` });
      }
      const match = /^\/api\/browser\/watches\/([^/]+)(?:\/(checked|changed))?$/.exec(path);
      const row = match && rows.get(match[1]);
      if (!match || !row) return json(404, { error: "任务不存在" });
      if (req.method === "PATCH") Object.assign(row, await readJson(req));
      else if (req.method === "DELETE") rows.delete(row.id);
      else if (match[2] === "checked") {
        const body = await readJson(req);
        row.state = String(body.state);
        row.lastCheckedAt = body.at;
      } else if (match[2] === "changed") {
        const body = await readJson(req);
        changes.push(body);
        row.lastChangedAt = body.at;
        return json(200, { ok: true, eventId: `event-${changes.length}` });
      }
      return json(200, { ok: true });
    } catch {
      return json(500, { error: "测试服务没能处理请求" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    origin,
    rows,
    changes,
    setState: (next: Partial<typeof state>) => (state = { ...state, ...next }),
    setContext: (groups: unknown[]) => (contextGroups = groups),
    /** 有几条事件流连着（侧边栏订阅上了没有） */
    streams: () => streams.size,
    emit: (event: unknown) => {
      for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`);
    },
    close: () => new Promise<void>((resolve) => {
      for (const stream of streams) stream.end();
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

const runWatchUiScenario: BrowserCommand<[], WatchUiScenario> = async (commandContext) => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const fake = await startFake();
  const worker = context.serviceWorkers().find((item) => item.url().endsWith("/assets/background.js")) ??
    (await context.waitForEvent("serviceworker", { predicate: (item) => item.url().endsWith("/assets/background.js") }));
  const extensionId = new URL(worker.url()).host;
  const extUrl = (path: string) => `chrome-extension://${extensionId}/${path}`;
  const keys = ["omem.connections", "omem.connection.active", "omem.watch.tasks", "omem.watch.overlay", "omem.sidepanel.view", "omem.here.settings"];
  let side: Page = await context.newPage();
  const page = await context.newPage();
  const url = `${fake.origin}/watch-ui.html`;
  const marks = () => page.locator("omem-watch-marks .tag");
  await side.goto(extUrl("sidepanel.html"));
  const before = await side.evaluate((list) => chrome.storage.local.get(list), keys);
  try {
    await side.setViewportSize({ width: 400, height: 760 });
    await side.evaluate(async (origin) => {
      await chrome.storage.local.remove(["omem.watch.tasks", "omem.watch.overlay"]);
      await chrome.storage.local.set({
        "omem.connections": [{ id: "c-watch-ui", name: "本机", kind: "local", url: origin, token: "om_watch_ui", createdAt: 1 }],
        "omem.connection.active": "c-watch-ui",
        // 「这一页」要先同意过站点才查（这里测的是观察，同意本身在 here.e2e）
        "omem.here.settings": { allowAll: true },
        "omem.sidepanel.view": "watch"
      });
    }, fake.origin);
    await page.goto(url);
    await page.locator("#status").waitFor();
    await side.reload();
    await side.bringToFront();
    await side.locator(".omem-dot.is-ok").waitFor({ timeout: 10_000 });
    const emptyShown = await side.getByTestId("watch-empty").waitFor({ timeout: 10_000 }).then(() => true, () => false);
    const tabId = await side.evaluate(async (target) => (await chrome.tabs.query({})).find((tab) => tab.url === target)?.id ?? -1, url);

    // 在页面上进入「选择」，选中“待处理”的数，点「观察这里」
    const startPick = (relocate?: { id: string; label: string }) =>
      side.evaluate(([id, move]) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id, ...(move ? { relocate: move } : {}) }), [tabId, relocate ?? null] as const);
    await startPick();
    await page.bringToFront();
    await page.locator("omem-pick-root .toolbar").waitFor({ state: "visible" });
    await page.click("#status");
    await page.locator('omem-pick-root [data-action="watch"]').click();
    const form = page.locator("omem-pick-root .watch-form");
    await form.waitFor({ state: "visible" });
    await form.locator("p.wf-preview").waitFor({ timeout: 10_000 }).catch(() => undefined);
    const suggestedLabel = await form.locator('input[name="label"]').inputValue();
    await form.locator('[data-action="submit"]').click();
    const conditionError = await form.locator(".wf-error").isVisible();
    await form.locator('[data-action="example"]', { hasText: "数量变成 0" }).click();
    await form.locator('[data-action="interval"][data-value="5"]').click();
    await form.locator('input[name="label"]').fill("待处理的单数");
    await form.locator('[data-action="submit"]').click();
    const toast = page.locator("omem-pick-root .toast");
    await toast.filter({ hasText: "已经开始观察" }).waitFor({ timeout: 10_000 });
    const createdToast = (await toast.textContent())?.replace(/\s+/g, " ").trim() ?? "";
    const createdRow = [...fake.rows.values()][0];
    const created = createdRow ? { condition: createdRow.condition, intervalMinutes: createdRow.intervalMinutes, whenClosed: String(createdRow.whenClosed), label: String(createdRow.label) } : null;
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");

    // 侧边栏：这一页上的一条、导航上的蓝点、「这一页」那一行的“观察 1”
    await side.bringToFront();
    await side.getByTestId("watch-here").getByTestId("watch-item").waitFor({ timeout: 10_000 });
    const hereItems = await side.getByTestId("watch-here").getByTestId("watch-item").count();
    const navDot = (await side.locator("[data-testid=side-tab-watch] .side-tab-dot").count()) > 0;
    await side.getByTestId("here-counts").waitFor({ timeout: 10_000 });
    const hereCounts = ((await side.getByTestId("here-counts").textContent()) ?? "").replace(/\s+/g, " ").trim();

    // 页面上的标记：侧边栏开着就画；选择截图时整个藏起来（记下 data-capturing 的变化）
    await page.bringToFront();
    await marks().waitFor({ timeout: 10_000 });
    const markTag = ((await marks().textContent()) ?? "").trim();
    await page.evaluate(() => {
      const host = document.querySelector("omem-watch-marks")!;
      (window as unknown as { __captured: string[] }).__captured = [];
      new MutationObserver(() => (window as unknown as { __captured: string[] }).__captured.push(host.getAttribute("data-capturing") ?? "")).observe(host, { attributes: true, attributeFilter: ["data-capturing"] });
    });
    await startPick();
    await page.bringToFront();
    await page.locator("omem-pick-root .toolbar").waitFor({ state: "visible" });
    await page.click("#other");
    await page.keyboard.press("Enter");
    await page.locator("omem-pick-root .toast").filter({ hasText: "已记下" }).waitFor({ timeout: 10_000 });
    const marksHiddenOnCapture = (await page.evaluate(() => (window as unknown as { __captured: string[] }).__captured)).includes("all");
    await page.keyboard.press("Escape");

    // 页面变了：立刻看一次 → 变了、对比
    fake.setState({ text: "0" });
    await page.reload();
    await page.locator("#status").waitFor();
    await side.bringToFront();
    const item = side.getByTestId("watch-item").first();
    await item.getByTestId("watch-check").click();
    await item.getByTestId("watch-change").waitFor({ timeout: 10_000 });
    const changeShown = ((await item.getByTestId("watch-change").textContent()) ?? "").replace(/\s+/g, " ").trim();
    await item.getByTestId("watch-diff-toggle").click();
    const diffLines = (await item.locator(".ui-diff-line").allTextContents()).map((text) => text.replace(/\s+/g, " ").trim());
    await side.waitForTimeout(300);
    const reportedChanges = fake.changes.length;

    // 暂停 / 继续 / 改
    await item.getByTestId("watch-pause").click();
    await side.locator('[data-testid=watch-item][data-state="paused"]').waitFor({ timeout: 10_000 });
    const pausedState = "paused";
    const pausedRemote = [...fake.rows.values()][0]?.paused === true;
    await item.getByTestId("watch-resume").click();
    await side.locator('[data-testid=watch-item][data-state="ok"]').waitFor({ timeout: 10_000 });
    const resumedState = "ok";
    await item.getByTestId("watch-edit-open").click();
    await item.getByTestId("watch-edit-condition").fill("待处理变成 0 就叫我");
    await item.getByTestId("watch-edit-save").click();
    await item.locator(".watch-cond", { hasText: "待处理变成 0 就叫我" }).waitFor({ timeout: 10_000 });
    const editedCondition = [...fake.rows.values()][0]?.condition ?? "";

    // popup：这一页上的“观察 1”（把 popup 的“当前标签页”指到测试页上，和截图脚本同一个办法）
    const popup = await context.newPage();
    await popup.addInitScript((target) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = ((info: chrome.tabs.QueryInfo) => (info?.active && info?.currentWindow ? query({ url: target }) : query(info))) as typeof chrome.tabs.query;
    }, url);
    await popup.goto(extUrl("popup.html"));
    await popup.getByTestId("popup-watch").waitFor({ timeout: 10_000 });
    const popupWatch = ((await popup.getByTestId("popup-watch").textContent()) ?? "").replace(/\s+/g, " ").trim();
    await popup.close();

    // 元素没了：看三次变失效，导航上是提醒色的数
    fake.setState({ text: null });
    await page.reload();
    await page.waitForTimeout(300);
    await side.bringToFront();
    for (let round = 0; round < 3; round++) {
      await item.getByTestId("watch-check").click();
      await side.waitForFunction(() => !document.querySelector("[data-testid=watch-check][aria-busy=true]"), undefined, { timeout: 10_000 });
      await side.waitForTimeout(200);
    }
    await side.locator('[data-testid=watch-item][data-state="invalid"]').waitFor({ timeout: 10_000 });
    const invalidState = "invalid";
    const navWarn = ((await side.locator("[data-testid=side-tab-watch] .side-tab-count").textContent()) ?? "").trim();

    // 重新选一块：页面改版（新的 id），在原页面上进入选择、选新的那一块、点「换成这一块」
    fake.setState({ text: "7", id: "status-new" });
    await page.reload();
    await page.locator("#status-new").waitFor();
    await side.bringToFront();
    await side.getByTestId("watch-relocate").click();
    await page.locator("omem-pick-root .toolbar").waitFor({ state: "visible", timeout: 10_000 });
    await page.bringToFront();
    await page.click("#status-new");
    await page.locator('omem-pick-root [data-action="watch"]', { hasText: "换成这一块" }).click();
    await page.locator("omem-pick-root .toast").filter({ hasText: "换成这一块" }).waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await side.bringToFront();
    await side.locator('[data-testid=watch-item][data-state="ok"]').waitFor({ timeout: 10_000 });
    const relocatedState = "ok";
    const relocatedLocator = String(([...fake.rows.values()][0]?.locator as { css?: string } | undefined)?.css ?? "");

    // 侧边栏关了：标记撤掉；管理页打开“关着也显示”以后又画上
    await page.bringToFront();
    await marks().waitFor({ timeout: 10_000 });
    // 别的用例留下的侧边栏标签页（同一个窗口）也算“侧边栏开着”：一起关掉
    // 前面的用例（popup 的「打开侧边栏」）可能把 Chrome 真的侧边栏开着留在这个窗口：也关掉（chrome.sidePanel.close，Chrome 141 起有）
    const closer = await context.newPage();
    await closer.goto(extUrl("test-page.html"));
    await closer.evaluate(async (target) => {
      const tab = (await chrome.tabs.query({})).find((item) => item.url === target);
      const api = chrome.sidePanel as unknown as { close?: (options: { windowId: number }) => Promise<void> };
      if (tab && api.close) await api.close({ windowId: tab.windowId }).catch(() => undefined);
    }, url);
    await closer.close();
    for (const other of context.pages()) if (other.url().includes("/sidepanel.html")) await other.close();
    // 撤标记要等后台发现端口断了、再到页面里清掉：负载高时会超过一两秒，等到没了为止（最多 10 秒）
    await page.waitForFunction(() => !document.querySelector("omem-watch-marks")?.shadowRoot?.querySelector(".tag"), undefined, { timeout: 10_000 }).catch(() => undefined);
    const marksAfterClose = await marks().count();
    const settings = await context.newPage();
    await settings.goto(extUrl("options.html#page"));
    await settings.getByTestId("admin-watch-overlay").click();
    await page.bringToFront();
    await page.reload();
    await marks().waitFor({ timeout: 10_000 }).catch(() => undefined);
    const marksAlways = await marks().count();
    await settings.evaluate(() => chrome.storage.local.remove("omem.watch.overlay"));
    await settings.close();

    // 删除：确认框里点删除，omem 那边一起删掉
    side = await context.newPage();
    await side.setViewportSize({ width: 400, height: 760 });
    await side.goto(extUrl("sidepanel.html"));
    await side.getByTestId("side-tab-watch").click();
    await side.getByTestId("watch-item").first().getByTestId("watch-remove").click();
    await side.getByTestId("ui-dialog").waitFor();
    await side.getByTestId("ui-dialog-ok").click();
    await side.getByTestId("watch-empty").waitFor({ timeout: 10_000 });
    const emptyAfterDelete = true;
    const deletedRows = fake.rows.size;

    return {
      emptyShown, suggestedLabel, conditionError, created, createdToast, hereItems, navDot, hereCounts, markTag, marksHiddenOnCapture,
      changeShown, diffLines, reportedChanges, pausedState, pausedRemote, resumedState, editedCondition, popupWatch, invalidState, navWarn,
      relocatedState, relocatedLocator, marksAfterClose, marksAlways, deletedRows, emptyAfterDelete
    };
  } finally {
    const restore = await context.newPage();
    await restore.goto(extUrl("test-page.html"));
    await restore.evaluate(async ({ list, saved }) => {
      await chrome.storage.local.remove(list);
      await chrome.storage.local.set(saved);
    }, { list: keys, saved: before });
    await restore.close();
    await side.close().catch(() => undefined);
    await page.close();
    await fake.close();
  }
};

export const watchUiBrowserCommands = { runWatchUiScenario };
