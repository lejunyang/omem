import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { WatchMessage, WatchResponse } from "../src/shared/watch/watch-messages.ts";
import type { WatchChange, WatchCheck, WatchTask } from "../src/shared/watch/watch-task.ts";

type WireCheck = Omit<WatchCheck, "at"> & { at: string };
type WireChange = Omit<WatchChange, "at"> & { at: string };
type Registration = Pick<WatchTask, "id" | "url" | "label" | "locator" | "condition" | "intervalMinutes" | "whenClosed" | "baselineText">;
type Row = Registration & { ruleId: string; paused: boolean; state: string; lastCheckedAt: string | null; lastChangedAt: string | null };

export interface WatchScenario {
  task: WatchTask;
  registration: Registration;
  tabList: WatchTask[];
  highlighted: boolean;
  unchangedReports: number;
  changes: WireChange[];
  checks: WireCheck[];
  background: { visits: number; tabsLeft: number };
  skipped: { outcome: string | undefined; visits: number };
  afterRestart: WatchTask;
  afterSecretChange: WatchTask;
  missingCounts: number[];
  checksAfterInvalid: number;
  deleted: boolean;
  alarmPeriod: number | undefined;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function startFixture() {
  const fixture = await readFile(new URL("watch-fixture.html", import.meta.url));
  let text: string | null = "通过 token=fixture-old 10:01";
  let visits = 0;
  const rows = new Map<string, Row>();
  const changes: WireChange[] = [];
  const checks: WireCheck[] = [];
  const server = createServer(async (req, res) => {
    function json(status: number, value: unknown) {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    }
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/watch.html/") {
        visits += 1;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(fixture);
      }
      if (path === "/fixture/state") {
        if (req.method === "PATCH") text = (await readJson(req) as { text: string | null }).text;
        else await new Promise((resolve) => setTimeout(resolve, 100));
        return json(200, { text });
      }
      if (req.headers.authorization !== "Bearer om_watch_fixture") return json(401, { error: "请先登录" });
      if (path === "/api/browser/watches" && req.method === "GET") return json(200, { watches: [...rows.values()] });
      if (path === "/api/browser/watches" && req.method === "POST") {
        const data = await readJson(req) as Registration;
        if (!/^[A-Za-z0-9-]{1,32}$/.test(data.id)) return json(400, { error: "id 不符合约定" });
        const ruleId = `rule-${data.id}`;
        rows.set(data.id, { ...data, ruleId, paused: false, state: "ok", lastCheckedAt: null, lastChangedAt: null });
        return json(200, { id: data.id, ruleId });
      }
      const match = /^\/api\/browser\/watches\/([^/]+)(?:\/(checked|changed))?$/.exec(path);
      const row = match && rows.get(match[1]);
      if (!match || !row) return json(404, { error: "任务不存在" });
      if (req.method === "PATCH") Object.assign(row, await readJson(req));
      else if (req.method === "DELETE") rows.delete(row.id);
      else if (req.method === "POST") {
        const body = await readJson(req) as WireCheck | WireChange;
        if (typeof body.at !== "string" || new Date(body.at).toISOString() !== body.at) return json(400, { error: "at 须为 ISO 时间" });
        if (match[2] === "checked" && "state" in body) {
          checks.push(body);
          row.state = body.state;
          row.lastCheckedAt = body.at;
        } else if (match[2] === "changed" && "newText" in body && body.url === row.url) {
          changes.push(body);
          row.baselineText = body.newText;
          row.lastChangedAt = body.at;
          return json(200, { ok: true, eventId: `event-${changes.length}` });
        } else return json(400, { error: "上报格式不对" });
      } else return json(405, {});
      return json(200, { ok: true });
    } catch {
      return json(500, { error: "测试服务未能处理请求" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    origin, visits: () => visits, rows, changes, checks,
    async setText(text: string | null) {
      const response = await fetch(`${origin}/fixture/state`, { method: "PATCH", body: JSON.stringify({ text }) });
      if (!response.ok) throw new Error("切换测试页状态失败");
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

type Success = Extract<WatchResponse, { ok: true }>;

async function send(page: Page, message: WatchMessage): Promise<Success> {
  const response = await page.evaluate((input) => chrome.runtime.sendMessage(input), message) as WatchResponse;
  if (!response?.ok) throw new Error(`${message.type}：${response?.error ?? "扩展没有回复"}`);
  return response;
}

/** CDP 只由测试控制 worker 生命周期。等待 Chrome 的 stopped / running 状态，避免把同一实例当成恢复。 */
export async function restartWorker(context: BrowserContext, page: Page, workerUrl: string, wake: () => Promise<void>) {
  const cdp = await context.newCDPSession(page);
  type Version = { versionId: string; scriptURL: string; runningStatus: string };
  const versions: Version[] = [];
  cdp.on("ServiceWorker.workerVersionUpdated", ({ versions: entries }) => {
    versions.push(...entries.filter((entry) => entry.scriptURL === workerUrl));
  });
  const wait = (status: string, from: number) => new Promise<Version>((resolve, reject) => {
    const timer = setTimeout(() => {
      cdp.off("ServiceWorker.workerVersionUpdated", check);
      reject(new Error(`扩展 worker 未进入 ${status}`));
    }, 5000);
    const check = () => {
      const latest = versions.slice(from).find((version) => version.runningStatus === status);
      if (!latest) return;
      clearTimeout(timer);
      cdp.off("ServiceWorker.workerVersionUpdated", check);
      resolve(latest);
    };
    cdp.on("ServiceWorker.workerVersionUpdated", check);
    check();
  });
  try {
    await cdp.send("ServiceWorker.enable");
    const running = await wait("running", 0);
    const from = versions.length;
    await cdp.send("ServiceWorker.stopWorker", { versionId: running.versionId });
    await wait("stopped", from);
    const afterStop = versions.length;
    await wake();
    await wait("running", afterStop);
  } finally {
    await cdp.detach();
  }
}

const runWatchScenario: BrowserCommand<[], WatchScenario> = async (commandContext) => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const fixture = await startFixture();
  const worker = context.serviceWorkers().find((item) => item.url().endsWith("/assets/background.js")) ??
    await context.waitForEvent("serviceworker", { predicate: (item) => item.url().endsWith("/assets/background.js") });
  const extension = new URL(worker.url()).host;
  const ext = await context.newPage();
  let page = await context.newPage();
  const url = `${fixture.origin}/watch.html/`;
  const keys = ["omem.connections", "omem.connection.active", "omem.watch.tasks"];
  try {
    await ext.goto(`chrome-extension://${extension}/test-page.html`);
    const before = await ext.evaluate((keys) => chrome.storage.local.get(keys), keys);
    try {
      await ext.evaluate(async (origin) => {
        await chrome.storage.local.set({
          "omem.connections": [{ id: "watch-e2e", name: "测试连接", url: origin, token: "om_watch_fixture", kind: "local", createdAt: 1 }],
          "omem.connection.active": "watch-e2e"
        });
      }, fixture.origin);
      await page.goto(`${url}?utm_source=test#top`);
      await page.locator("#status").waitFor();
      const tabId = await ext.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url?.startsWith(url))?.id, url);
      if (tabId === undefined) throw new Error("找不到测试标签页");
      const created = await send(ext, {
        type: "omem-watch:create",
        input: { url: page.url(), tabId, element: { path: "p#status", attributes: { role: "status" }, name: "通过 10:01", heading: "项目 A" },
          condition: "项目 A 失败时提醒", intervalMinutes: 5, whenClosed: "open_background" }
      });
      if (!("task" in created)) throw new Error("创建未返回任务");
      const task = created.task;
      const id = task.id;
      const registration: Registration = { ...fixture.rows.get(id)! };
      const check = async () => {
        const result = await send(ext, { type: "omem-watch:check", id });
        if (!("task" in result)) throw new Error("检查未返回任务");
        return result;
      };
      const list = await send(ext, { type: "omem-watch:list", tabId });
      const tabList = "tasks" in list ? list.tasks : [];
      const highlighted = "highlighted" in await send(ext, { type: "omem-watch:highlight", id, tabId });

      await fixture.setText("通过 token=fixture-old 10:45");
      await page.reload();
      await page.locator("#status").waitFor();
      await check();
      const unchangedReports = fixture.changes.length;
      await fixture.setText("失败 token=fixture-old 3 分钟前");
      await page.reload();
      await page.locator("#status").waitFor();
      await check();

      await page.close();
      await fixture.setText("复核中 token=fixture-old");
      const beforeBackground = fixture.visits();
      await check();
      const tabsLeft = await ext.evaluate(async (url) => (await chrome.tabs.query({})).filter((tab) => tab.url?.startsWith(url)).length, url);
      const background = { visits: fixture.visits() - beforeBackground, tabsLeft };

      await send(ext, { type: "omem-watch:update", id, patch: { whenClosed: "skip" } });
      const beforeSkip = fixture.visits();
      const skipped = { outcome: (await check()).outcome, visits: fixture.visits() - beforeSkip };
      page = await context.newPage();
      await page.goto(url);
      await page.locator("#status").waitFor();
      let afterRestart: WatchTask | undefined;
      await fixture.setText("已恢复 token=fixture-old");
      await page.reload();
      await page.locator("#status").waitFor();
      await restartWorker(context, ext, worker.url(), async () => { afterRestart = (await check()).task; });
      if (!afterRestart) throw new Error("worker 恢复后未返回任务");

      // 只有密钥值变化：网络旧新文字相同，本地原文指纹仍须触发一次上报。
      await fixture.setText("已恢复 token=fixture-new");
      await page.reload();
      await page.locator("#status").waitFor();
      const afterSecretChange = (await check()).task;

      await fixture.setText(null);
      await page.reload();
      const missingCounts = [(await check()).task.missingCount, (await check()).task.missingCount, (await check()).task.missingCount];
      const invalid = await check();
      if (invalid.outcome !== "invalid") throw new Error("任务应保持失效");
      const deleted = "id" in await send(ext, { type: "omem-watch:delete", id }) && fixture.rows.size === 0;
      const alarmPeriod = await ext.evaluate(async () => (await chrome.alarms.get("omem.watch.minute"))?.periodInMinutes);
      return { task, registration, tabList, highlighted, unchangedReports, changes: fixture.changes, checks: fixture.checks, background,
        skipped, afterRestart, afterSecretChange, missingCounts, checksAfterInvalid: fixture.checks.length, deleted, alarmPeriod };
    } finally {
      await ext.evaluate(async ({ keys, before }) => {
        await chrome.storage.local.remove(keys);
        await chrome.storage.local.set(before);
      }, { keys, before });
    }
  } finally {
    await page.close();
    await ext.close();
    await fixture.close();
  }
};

export const watchBrowserCommands = { runWatchScenario };
