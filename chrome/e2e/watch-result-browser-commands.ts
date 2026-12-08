import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { startFake } from "./watch-ui-browser-commands.ts";

// 「观察」变了以后怎样、别的浏览器建的任务（e2e）：真实扩展、真实后台，omem 换成 watch-ui 的假服务（带事件流）。
// 走一遍：本地一条已登记的任务 + omem 上一条别的浏览器建的（同一页上的另一块）→ 侧边栏两条，别处的那条标出来、带 omem 的判断
// →「这一页」的单子里别处的那条写条件 → 页面变了、立刻看一次：“还在判断” → omem 写好结果、发 browser-watch 事件：“命中，已通知你”
// → 再来一次没命中（展开对比时有理由）→ 规则停了：“没有规则处理（规则已停）”→「也在这台浏览器上观察」接手别处的那条。

export interface WatchResultScenario {
  elsewhereMark: string;
  elsewhereVerdict: string;
  elsewhereNote: string;
  sheetElsewhere: string;
  pending: string;
  matched: string;
  missed: string;
  missedReason: string;
  noRule: string;
  adoptedLocal: boolean;
  adoptedBaseline: string;
  adoptedState: string;
  elsewhereAfterAdopt: number;
  sheetLocalFlash: boolean;
  sheetRemoteFlash: boolean;
  markFlash: boolean;
  markShown: boolean;
  missingError: string;
  badShapeError: string;
}

const runWatchResultScenario: BrowserCommand<[], WatchResultScenario> = async (commandContext) => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const fake = await startFake();
  const worker = context.serviceWorkers().find((item) => item.url().endsWith("/assets/background.js")) ??
    (await context.waitForEvent("serviceworker", { predicate: (item) => item.url().endsWith("/assets/background.js") }));
  const extensionId = new URL(worker.url()).host;
  const extUrl = (path: string) => `chrome-extension://${extensionId}/${path}`;
  const keys = ["omem.connections", "omem.connection.active", "omem.watch.tasks", "omem.watch.overlay", "omem.sidepanel.view", "omem.here.settings"];
  const side: Page = await context.newPage();
  const page = await context.newPage();
  const url = `${fake.origin}/watch-ui.html`;
  const at = new Date(Date.now() - 20 * 60_000).toISOString();
  await side.goto(extUrl("sidepanel.html"));
  const before = await side.evaluate((list) => chrome.storage.local.get(list), keys);
  const text = async (selector: ReturnType<Page["locator"]>) => ((await selector.textContent()) ?? "").replace(/\s+/g, " ").trim();
  /** 页面上这一块闪了没有（inject/watch.ts 的 highlight 用 Web Animations）：等它出现，再等它结束，免得下一次读到上一次的 */
  const flashed = async (selector: string) => {
    const running = () => page.evaluate((target) => (document.querySelector(target)?.getAnimations().length ?? 0) > 0, selector);
    let seen = false;
    for (let i = 0; i < 30 && !seen; i++) {
      seen = await running();
      if (!seen) await page.waitForTimeout(100);
    }
    for (let i = 0; i < 40 && seen && (await running()); i++) await page.waitForTimeout(100);
    return seen;
  };
  try {
    await side.setViewportSize({ width: 400, height: 760 });
    // 这台浏览器早先建的一条（omem 上也登记了），和另一台浏览器建的一条（同一页上的另一块）
    const common = { url, whenClosed: "skip", paused: false, state: "ok", space: "project-a", lastCheckedAt: null };
    fake.rows.set("local-1", { ...common, id: "local-1", label: "待处理", locator: { css: "#status" }, condition: "待处理变成 0 就叫我", intervalMinutes: 20,
      baselineText: "6", ruleId: "rule-local-1", lastChangedAt: null, lastResult: null });
    fake.rows.set("remote-1", { ...common, id: "remote-1", label: "今日退款", locator: { css: "#other > p" }, condition: "今日退款超过两万就叫我", intervalMinutes: 30,
      baselineText: "¥ 12,486.50", ruleId: "rule-remote-1", lastCheckedAt: at, lastChangedAt: at,
      lastResult: { eventId: "event-r", changedAt: at, at, status: "processed", matched: false, reason: "金额没超过两万", notified: false, handedToAssistant: false } });
    fake.setContext([{ id: "watches", total: 2, items: [
      { type: "watch", id: "local-1", title: "待处理", label: "待处理", url, locator: { css: "#status" }, condition: "待处理变成 0 就叫我", intervalMinutes: 20, state: "ok", paused: false, lastChangedAt: null, spaceId: "project-a", ruleId: "rule-local-1" },
      { type: "watch", id: "remote-1", title: "今日退款", label: "今日退款", url, locator: { css: "#other > p" }, condition: "今日退款超过两万就叫我", intervalMinutes: 30, state: "ok", paused: false, lastChangedAt: at, spaceId: "project-a", ruleId: "rule-remote-1" }
    ] }]);
    await side.evaluate(async ({ origin, target }) => {
      await chrome.storage.local.remove(["omem.watch.overlay"]);
      await chrome.storage.session.remove(["omem.here.cache", "omem.watch.elsewhere"]);
      await chrome.storage.local.set({
        "omem.connections": [{ id: "c-watch-result", name: "本机", kind: "local", url: origin, token: "om_watch_ui", createdAt: 1 }],
        "omem.connection.active": "c-watch-result",
        // 「这一页」要先同意过站点才查（这里测的是观察，同意本身在 here.e2e）
        "omem.here.settings": { allowAll: true },
        "omem.sidepanel.view": "watch",
        "omem.watch.tasks": [{ id: "local-1", url: target, label: "待处理", locator: { css: "#status" }, condition: "待处理变成 0 就叫我", intervalMinutes: 20,
          whenClosed: "skip", baselineText: "6", baselineHash: "", ruleId: "rule-local-1" }]
      });
    }, { origin: fake.origin, target: url });
    await page.goto(url);
    await page.locator("#status").waitFor();
    await side.reload();
    await side.bringToFront();
    await side.locator(".omem-dot.is-ok").waitFor({ timeout: 10_000 });

    // 别处建的那条：同一页上，标出来，带 omem 记下的那次变化和判断
    const remote = side.locator('[data-testid=watch-item][data-watch-id="remote-1"]');
    await remote.getByTestId("watch-elsewhere").waitFor({ timeout: 15_000 });
    const elsewhereMark = await text(remote.getByTestId("watch-elsewhere"));
    const elsewhereVerdict = await text(remote.getByTestId("watch-verdict"));
    const elsewhereNote = await text(side.getByTestId("watch-elsewhere-note"));

    // 「这一页」的单子：别处的那条写条件（网页停够 3 秒才查）
    await page.bringToFront();
    await page.waitForTimeout(4000);
    await side.bringToFront();
    await side.getByTestId("here-counts").waitFor({ timeout: 10_000 });
    await side.getByTestId("here-row").click();
    await side.getByTestId("here-watch-elsewhere").waitFor({ timeout: 10_000 });
    const sheetElsewhere = await text(side.getByTestId("here-watch-elsewhere"));
    // 单子里点「在页面上看」：本地的、别处建的（定位来自 omem）都在页面上滚过去闪一下
    await side.getByTestId("here-watch").getByTestId("here-watch-locate").click();
    const sheetLocalFlash = await flashed("#status");
    await side.getByTestId("here-watch-elsewhere").getByTestId("here-watch-locate").click();
    const sheetRemoteFlash = await flashed("#other > p");
    await side.keyboard.press("Escape");

    // 「观察」页：别处建的那条在当前页上，可以「在页面上标出来」
    const markShown = await remote.getByTestId("watch-mark").isVisible();
    await remote.getByTestId("watch-mark").click();
    const markFlash = await flashed("#other > p");
    // 定位不到、形状不对：如实说，不做别的
    const tabId = await side.evaluate(async (target) => (await chrome.tabs.query({})).find((tab) => tab.url === target)?.id ?? -1, url);
    const locate = (locator: unknown) => side.evaluate(([id, target, where]) => chrome.runtime.sendMessage({ type: "omem-watch:locate", tabId: id, url: target, locator: where }), [tabId, url, locator] as const);
    const missingError = String(((await locate({ css: "#nope" })) as { error?: string }).error ?? "");
    const badShapeError = String(((await locate({ css: 5 })) as { error?: string }).error ?? "");

    // 页面变了：先看一次记下基线，再变、再看：“还在判断”
    const local = side.locator('[data-testid=watch-item][data-watch-id="local-1"]');
    const checkOnce = async () => {
      await local.getByTestId("watch-check").click();
      await side.waitForFunction(() => !document.querySelector("[data-testid=watch-check][aria-busy=true]"), undefined, { timeout: 10_000 });
      await side.waitForTimeout(200);
    };
    await checkOnce();
    fake.setState({ text: "0" });
    await page.reload();
    await page.locator("#status").waitFor();
    await side.bringToFront();
    await checkOnce();
    await local.getByTestId("watch-verdict").waitFor({ timeout: 10_000 });
    const pending = await text(local.getByTestId("watch-verdict"));

    // omem 写好结果、发事件：侧边栏的订阅转给后台对账，卡片换成结果
    for (let i = 0; i < 50 && !fake.streams(); i++) await side.waitForTimeout(200);
    const change = fake.changes.at(-1) as { at: string };
    const eventId = `event-${fake.changes.length}`;
    const result = (patch: Record<string, unknown>) => {
      fake.rows.get("local-1")!.lastResult = { eventId, changedAt: change.at, at: new Date().toISOString(), status: "processed",
        matched: true, reason: "待处理变成了 0", notified: true, handedToAssistant: false, ...patch };
      fake.emit({ type: "changed", entity: "browser-watch", id: "local-1", spaceId: "project-a", eventId });
    };
    const verdictBecomes = async (pattern: string) => {
      await side.waitForFunction(([id, want]) => document.querySelector(`[data-watch-id="${id}"] [data-testid=watch-verdict]`)?.textContent?.includes(want), ["local-1", pattern] as const, { timeout: 10_000 });
      return text(local.getByTestId("watch-verdict"));
    };
    result({});
    const matched = await verdictBecomes("命中");

    result({ matched: false, notified: false, reason: "只是数字抖了一下" });
    const missed = await verdictBecomes("没命中");
    await local.getByTestId("watch-diff-toggle").click();
    const missedReason = await text(local.getByTestId("watch-reason"));
    await local.getByTestId("watch-diff-toggle").click();

    fake.rows.get("local-1")!.state = "rule_stopped";
    result({ status: "no_rule", matched: null, notified: false, reason: "没有规则处理" });
    const noRule = await verdictBecomes("没有规则处理");

    // 接手别处的那条：在这一页上按 omem 登记的定位读基线，变成本地任务
    await remote.getByTestId("watch-adopt").click();
    await remote.getByTestId("watch-elsewhere").waitFor({ state: "detached", timeout: 10_000 });
    const stored = await side.evaluate(async () => ((await chrome.storage.local.get("omem.watch.tasks"))["omem.watch.tasks"] as Array<{ id: string }>) ?? []);
    const adoptedRow = fake.rows.get("remote-1")!;
    // 接手时同一个 id 重新登记（假服务把检查时间清空），再补报一次 ok
    for (let i = 0; i < 25 && !(typeof adoptedRow.lastCheckedAt === "string" && adoptedRow.lastCheckedAt !== at); i++) await side.waitForTimeout(200);
    return {
      elsewhereMark, elsewhereVerdict, elsewhereNote, sheetElsewhere, pending, matched, missed, missedReason, noRule,
      adoptedLocal: stored.some((task) => task.id === "remote-1"),
      adoptedBaseline: String(adoptedRow.baselineText ?? ""),
      adoptedState: String(adoptedRow.state),
      elsewhereAfterAdopt: await side.getByTestId("watch-elsewhere").count(),
      sheetLocalFlash, sheetRemoteFlash, markFlash, markShown, missingError, badShapeError
    };
  } finally {
    const restore = await context.newPage();
    await restore.goto(extUrl("test-page.html"));
    await restore.evaluate(async ({ list, saved }) => {
      await chrome.storage.local.remove(list);
      await chrome.storage.local.set(saved);
      await chrome.storage.session.remove("omem.watch.elsewhere");
    }, { list: keys, saved: before });
    await restore.close();
    await side.close().catch(() => undefined);
    await page.close();
    await fake.close();
  }
};

export const watchResultBrowserCommands = { runWatchResultScenario };
