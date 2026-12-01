import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext, type Page } from "playwright";
import type { BrowserCommand } from "vitest/node";

// 「和助手说」的对话以 omem 为准（e2e）：真实扩展、真实后台，omem 换成一个假服务（Mock 集、assist、对话读取、事件流、
// 助手通道的几个接口）。走一遍：
// 资料目录 A：发一句话，请求里带着这台浏览器在通道里登记的 id，助手的回答从 omem 读回来显示 → omem 不认这台浏览器时
// 对话里轻轻说一句 → 对话接口坏了，重开侧边栏显示上次的缓存并标“离线” →
// 资料目录 B（干净的，连同一个假 omem）：打开同一个集，看到 A 说过的话和助手的回答 → 新对话之后只剩新的那一段。

const SET_ID = "set-history";
const TOKEN = "om_mock_history";
const KNOWN_BROWSER = "browser-e2e-a";

interface Message { role: "user" | "assistant"; text: string; at: string; runId?: string }

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

/** 假的 omem：一个 Mock 集、assist 记下请求并写对话、对话读取（可以让它坏掉）、事件流、通道的几个接口 */
async function startFake() {
  const assists: Record<string, unknown>[] = [];
  const talks = new Map<string, Message[]>();
  let current: string | null = null;
  let seq = 0;
  const state = { knownBrowser: KNOWN_BROWSER as string | null, conversationDown: false };
  const streams = new Set<ServerResponse>();
  const emit = (event: unknown) => { for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`); };
  const set = {
    id: SET_ID, space: "project-a", name: "退款改造", repo: null, sites: [{ host: "127.0.0.1" }], revision: 1, scenes: [],
    content: { interfaces: [{ id: "items", label: "退款列表", match: { method: "GET", path: "/api/items" }, variants: [{ id: "real", label: "真实", passthrough: true }] }],
      dimensions: [], switches: [], flows: [], scenes: [] },
    updatedBy: "小王", updatedAt: "2026-12-01T02:00:00.000Z"
  };
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      if (path === "/orders") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end("<!doctype html><title>退款管理 · 示例商城</title><h1>退款</h1>");
      }
      if (path === "/api/items") return json(200, { real: true });
      if (req.headers.authorization !== "Bearer " + TOKEN) return json(401, { error: "请先登录" });
      if (path === "/api/me") return json(200, { id: "owner", name: "小王", writes: null });
      if (path === "/api/spaces") return json(200, [{ id: "project-a", name: "项目 A" }]);
      if (path === "/api/demos") return json(200, { current: null, recent: [] });
      if (path === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": hello\n\n");
        streams.add(res);
        req.on("close", () => streams.delete(res));
        return;
      }
      // 助手通道：登记、轮询都给空的，只为让这台浏览器“登记过”
      if (path === "/api/browser/bridge/hello" || path === "/api/browser/bridge/presence" || path === "/api/browser/bridge/ack") return json(200, { ok: true });
      if (path === "/api/browser/bridge/poll") { await new Promise((resolve) => setTimeout(resolve, 200)); return json(200, { tasks: [] }); }
      if (path === "/api/browser/bridge/watch") return json(200, { revision: "1", watch: [], siteWriteMethods: ["POST", "PUT", "PATCH", "DELETE"] });
      if (path === "/api/browser/bridge/pending") return json(200, { pending: [] });
      if (path === "/api/browser/watches") return json(200, { watches: [] });
      if (path === "/api/browser/site") return json(200, { matches: [] });
      if (path === "/api/mocks") {
        const { content: _content, updatedBy: _by, updatedAt: _at, ...summary } = set;
        return json(200, { sets: url.searchParams.get("after") ? [] : [summary] });
      }
      if (path === `/api/mocks/${SET_ID}`) return json(200, set);
      if (path === `/api/mocks/${SET_ID}/proposals`) return json(200, { proposals: [] });
      if (path === `/api/mocks/${SET_ID}/conversation`) {
        if (state.conversationDown) return json(503, { error: "暂时读不了对话" });
        return json(200, { conversationId: current, messages: current ? talks.get(current) ?? [] : [], proposals: [] });
      }
      if (path === "/api/mocks/assist" && req.method === "POST") {
        const body = await readJson(req);
        assists.push(body);
        if (body.fresh === true || !current) {
          current = `c-history-${++seq}`;
          talks.set(current, []);
        }
        const conversationId = current;
        const runId = `r-history-${assists.length}`;
        const list = talks.get(conversationId)!;
        list.push({ role: "user", text: String(body.text), at: new Date().toISOString() });
        // 助手“答了”：写进对话、发 conversation 事件，再说这一轮结束了
        setTimeout(() => {
          list.push({ role: "assistant", text: `收到：${String(body.text)}。这一轮先不改集。`, at: new Date().toISOString(), runId });
          emit({ type: "conversation", conversationId });
          setTimeout(() => emit({ type: "run", runId, status: "done" }), 300);
        }, 300);
        const ignored = typeof body.browser === "string" && body.browser !== state.knownBrowser;
        return json(200, { conversationId, runId, ...(ignored ? { browserIgnored: "浏览器未连接或不属于当前用户，已忽略" } : {}) });
      }
      return json(404, { error: "测试服务没有这个接口" });
    } catch {
      return json(500, { error: "测试服务没能处理请求" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    assists,
    state,
    close: () => new Promise<void>((resolve) => {
      for (const stream of streams) stream.end();
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

export interface MockHistoryScenario {
  sentBrowser: unknown;
  firstReply: string;
  ignoredNote: string;
  ignoredBrowser: unknown;
  offlineNote: string;
  offlineTexts: string[];
  otherProfileTexts: string[];
  otherProfileSentBrowser: boolean;
  afterFreshTexts: string[];
  freshSent: unknown;
}

type Fake = Awaited<ReturnType<typeof startFake>>;

/** 打开侧边栏的 Mock 页，连着假 omem、选上测试集；extra 是额外要写的 storage（通道名单、浏览器 id） */
async function openMock(context: BrowserContext, fake: Fake, extra: Record<string, unknown> = {}) {
  const worker = context.serviceWorkers().find((item) => item.url().endsWith("/assets/background.js")) ??
    (await context.waitForEvent("serviceworker", { predicate: (item) => item.url().endsWith("/assets/background.js") }));
  const extensionId = new URL(worker.url()).host;
  const side = await context.newPage();
  const page = await context.newPage();
  await side.setViewportSize({ width: 400, height: 900 });
  await side.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await side.evaluate(async ({ origin, token, more }) => {
    await chrome.storage.local.remove(["omem.mock.conversations"]);
    await chrome.storage.local.set({
      "omem.connections": [{ id: "c-mock-history", name: "本机", kind: "local", url: origin, token, createdAt: 1 }],
      "omem.connection.active": "c-mock-history",
      "omem.sidepanel.view": "mock",
      "omem.cdpMode": "off",
      ...more
    });
  }, { origin: fake.origin, token: TOKEN, more: extra });
  const url = fake.origin + "/orders";
  await page.goto(url);
  const tabId = await side.evaluate(async (target) => (await chrome.tabs.query({})).find((tab) => tab.url === target)?.id ?? -1, url);
  const reply = await side.evaluate(({ id, setId }) => chrome.runtime.sendMessage({ type: "omem-mock:command", tabId: id, op: "change", mutation: { kind: "sets", ids: [setId] } }), { id: tabId, setId: SET_ID });
  if (!reply?.ok) throw new Error("选集失败：" + JSON.stringify(reply));
  // 网页在前：侧边栏当普通标签页开时，Mock 页和通道都认这个窗口里最近看过 / 当前的网页
  await page.bringToFront();
  await side.reload();
  await side.locator(".omem-dot.is-ok").waitFor({ timeout: 15_000 });
  await side.getByTestId("mock-assist").waitFor({ timeout: 15_000 });
  return { side, page, extensionId };
}

/** 对话区里本人和助手的话（按显示的先后） */
async function texts(side: Page): Promise<string[]> {
  return (await side.locator("[data-testid=mock-assist-mine], [data-testid=mock-assist-reply] .mk-reply-text").allTextContents()).map((text) => text.trim());
}

async function say(side: Page, words: string): Promise<void> {
  await side.getByTestId("mock-assist-text").fill(words);
  await side.getByTestId("mock-assist-send").click();
  await side.getByTestId("mock-assist-mine").filter({ hasText: words }).waitFor({ timeout: 15_000 });
}

const runMockHistoryScenario: BrowserCommand<[], MockHistoryScenario> = async (commandContext) => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const fake = await startFake();
  const keys = ["omem.connections", "omem.connection.active", "omem.sidepanel.view", "omem.cdpMode", "omem.assistant.sites", "omem.bridge.identity", "omem.mock.conversations"];
  const opened = await openMock(context, fake, { "omem.assistant.sites": ["127.0.0.1"], "omem.bridge.identity": { id: KNOWN_BROWSER, name: "测试浏览器 A" } });
  const { side, page } = opened;
  let other: BrowserContext | undefined;
  try {
    // A：发一句话，请求里带着这台浏览器；助手的回答从 omem 读回来
    await say(side, "退款列表返回 3 条");
    await side.getByTestId("mock-assist-reply").filter({ hasText: "收到：退款列表返回 3 条" }).waitFor({ timeout: 15_000 });
    const sentBrowser = fake.assists[0]?.browser;
    const firstReply = ((await side.getByTestId("mock-assist-reply").first().textContent()) ?? "").trim();

    // omem 不认这台浏览器：照常发问，对话里轻轻说一句
    fake.state.knownBrowser = null;
    await say(side, "再加一条失败的");
    await side.getByTestId("mock-assist-browser").waitFor({ timeout: 10_000 });
    const ignoredNote = ((await side.getByTestId("mock-assist-browser").textContent()) ?? "").trim();
    const ignoredBrowser = fake.assists[1]?.browser;
    await side.getByTestId("mock-assist-reply").filter({ hasText: "收到：再加一条失败的" }).waitFor({ timeout: 15_000 });

    // 对话接口坏了：重开侧边栏，显示上次的缓存，标“离线”
    fake.state.conversationDown = true;
    await side.reload();
    await side.getByTestId("mock-assist-offline").waitFor({ timeout: 15_000 });
    const offlineNote = ((await side.getByTestId("mock-assist-offline").textContent()) ?? "").trim();
    const offlineTexts = await texts(side);
    fake.state.conversationDown = false;

    // B：干净的资料目录，连同一个假 omem，打开同一个集：看得到 A 说过的话
    const extensionPath = fileURLToPath(new URL("../dist", import.meta.url));
    const executablePath = process.env.E2E_BROWSER_EXECUTABLE_PATH || undefined;
    other = await chromium.launchPersistentContext("", {
      channel: executablePath ? undefined : "chromium", executablePath, headless: true,
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, "--no-default-browser-check", "--no-first-run"]
    });
    const b = await openMock(other, fake);
    await b.side.getByTestId("mock-assist-reply").filter({ hasText: "收到：再加一条失败的" }).waitFor({ timeout: 15_000 });
    const otherProfileTexts = await texts(b.side);

    // B 里点「新对话」再说一句：omem 另起一段，重开以后只剩新的那一段
    await b.side.getByTestId("mock-assist-new").click();
    await say(b.side, "换一件事：账号没有退款权限");
    await b.side.getByTestId("mock-assist-reply").filter({ hasText: "收到：换一件事" }).waitFor({ timeout: 15_000 });
    await b.side.reload();
    await b.side.getByTestId("mock-assist-reply").filter({ hasText: "收到：换一件事" }).waitFor({ timeout: 15_000 });
    const afterFreshTexts = await texts(b.side);
    return {
      sentBrowser, firstReply, ignoredNote, ignoredBrowser, offlineNote, offlineTexts,
      otherProfileTexts,
      otherProfileSentBrowser: fake.assists.slice(2).some((body) => "browser" in body),
      afterFreshTexts, freshSent: fake.assists.at(-1)?.fresh
    };
  } finally {
    await other?.close().catch(() => undefined);
    // 先把这一页的集取消选择（还连着时），再删掉这条用例写的 storage
    await side.evaluate((url) => chrome.tabs.query({}).then((tabs) => {
      const tab = tabs.find((item) => item.url === url);
      return tab?.id === undefined ? undefined : chrome.runtime.sendMessage({ type: "omem-mock:command", tabId: tab.id, op: "change", mutation: { kind: "sets", ids: [] } });
    }), fake.origin + "/orders").catch(() => undefined);
    await side.evaluate((list) => chrome.storage.local.remove(list), keys).catch(() => undefined);
    await Promise.all([side.close(), page.close()]);
    await fake.close();
  }
};

export const mockHistoryBrowserCommands = { runMockHistoryScenario };
