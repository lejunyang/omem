import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { MockContent } from "../src/shared/mock/mock-set.ts";
import { extensionIdOf } from "./admin-browser-commands";
import { connectSidepanel, startOmem } from "./omem-browser-commands";
import { openExtensionPanel, showPanelPage } from "./panel-page";
import { extensionPage } from "./record-browser-commands.ts";

// Mock 新界面的 e2e：真实扩展、真实页面请求。
// - 侧边栏「Mock」页（真的 omem）：选集、切场景后页面数据变、改维度和开关、临时覆盖和清掉、命中记录、把这一页的接口存成场景、
//   和助手说（发出 → 用 omem 的工具接口交一份提议 → 改动卡 → 试试 → 存下来）、提议遇到 409 的处理。
// - DevTools 面板「Mock」页（本地集）：从这一页的请求里加接口、新变体、透传后改的差异预览、保存成新版本、冲突后重新套、回退。
// - 管理页「Mock 集」：导入（校验不过的报错）、导出、删除。
// 助手那一步不起真的 Agent：assist 的对话由测试用的假 ACP 应答，提议直接调 omem 的 propose_mock_change 工具接口（本人的令牌）。

type CommandContext = { context: BrowserContext };

/** 一个小网站：/orders 是页面，/api/items、/api/me 返回“真实”的 JSON。 */
async function startSite(): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    res.setHeader("cache-control", "no-store");
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/items") { res.setHeader("content-type", "application/json"); res.end('{"real":true,"total":2,"list":[1,2]}'); return; }
    if (path === "/api/me") { res.setHeader("content-type", "application/json"); res.end('{"role":"real"}'); return; }
    if (path === "/api/other") { res.setHeader("content-type", "application/json"); res.end('{"other":1}'); return; }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<!doctype html><title>退款管理 · 示例商城</title><h1>退款</h1>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: "http://127.0.0.1:" + (server.address() as AddressInfo).port };
}
async function stopSite(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** 测试集：退款列表三个变体、“我”两个变体，账号类型一根维度，“空列表”一个开关，两个场景。 */
export const DEMO_CONTENT: MockContent = {
  interfaces: [
    { id: "items", label: "退款列表", match: { method: "GET", path: "/api/items" }, variants: [
      { id: "real", label: "真实", passthrough: true },
      { id: "many", label: "多条", status: 200, body: { total: 5, list: [1, 2, 3, 4, 5] } },
      { id: "empty", label: "空", status: 200, body: { total: 0, list: [] } }
    ] },
    { id: "me", label: "我", match: { method: "GET", path: "/api/me" }, variants: [
      { id: "merchant", label: "商家账号", status: 200, body: { role: "merchant" } },
      { id: "agent", label: "代理商账号", status: 200, body: { role: "agent" } }
    ] }
  ],
  dimensions: [{ id: "role", label: "账号类型", values: [
    { id: "merchant", label: "商家", variants: { me: "merchant" } },
    { id: "agent", label: "代理商", variants: { me: "agent", items: "many" } }
  ] }],
  switches: [{ id: "empty", label: "空列表", variants: { items: "empty" } }],
  flows: [],
  scenes: [
    { id: "agent-many", label: "代理商看多条退款", dimensions: { role: "agent" } },
    { id: "merchant-empty", label: "商家没有退款", dimensions: { role: "merchant" }, switches: ["empty"] }
  ]
};

async function json(page: Page, path: string): Promise<unknown> {
  return page.evaluate(async (target) => (await fetch(target)).json(), path);
}
/** 页面上的请求等到返回期望的值（切换是异步下发到页面钩子的） */
async function waitFetch(page: Page, path: string, check: (value: Record<string, unknown>) => boolean, label: string): Promise<Record<string, unknown>> {
  let last: unknown;
  for (let i = 0; i < 60; i++) {
    last = await json(page, path).catch(() => null);
    if (last && check(last as Record<string, unknown>)) return last as Record<string, unknown>;
    await page.waitForTimeout(150);
  }
  throw new Error(`${label}：${path} 一直是 ${JSON.stringify(last)}`);
}

export interface SidepanelMockResult {
  navDot: boolean;
  repoLine: string;
  afterScene: [unknown, unknown];
  afterDimension: unknown;
  afterSwitchOff: unknown;
  overrideRow: string;
  afterClear: unknown;
  hitsText: string;
  sampleCount: string;
  savedScene: string | undefined;
  savedRevision: number;
  mine: string;
  waiting: boolean;
  proposalTitle: string;
  proposalDiff: string;
  cardsOnce: number;
  afterTry: unknown;
  trialNotice: boolean;
  acceptedRevision: number;
  afterAccept: unknown;
  strangerCards: number;
  conflictText: string;
  freshNotice: string;
  cardsAfterNew: number;
  cardsAfterUndo: number;
  talksBefore: number;
  talksAfter: number;
  cardsAfterReopen: number;
}

const runSidepanelMockScenario: BrowserCommand<[], SidepanelMockResult> = async (commandContext) => {
  const { context } = commandContext as unknown as CommandContext;
  // 助手那一轮要交的提议：排在这个文件里，假 ACP 每轮取一份（FAKE_MOCK_PROPOSE，test/fake-acp-agent.ts）
  const queueDir = await mkdtemp(join(tmpdir(), "omem-mock-propose-"));
  const proposeQueue = join(queueDir, "propose.json");
  await writeFile(proposeQueue, "[]");
  const omem = await startOmem({ FAKE_MOCK_PROPOSE: proposeQueue });
  const { server, origin } = await startSite();
  const extensionId = await extensionIdOf(context);
  const side = await context.newPage();
  const page = await context.newPage();
  try {
    await connectSidepanel(context, side, extensionId, omem.url);
    const token = await side.evaluate(async () => ((await chrome.storage.local.get("omem.connections"))["omem.connections"] as Array<{ token?: string }>)[0]?.token ?? "");
    const api = async (path: string, init: { method?: string; body?: unknown } = {}) => {
      const response = await fetch(omem.url + path, { method: init.method ?? (init.body ? "POST" : "GET"), headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: init.body ? JSON.stringify(init.body) : undefined });
      const text = await response.text();
      if (!response.ok) throw new Error(`${path} ${response.status} ${text}`);
      return JSON.parse(text);
    };
    const created = await api("/api/mocks", { body: { name: "退款改造", space: "personal", sites: [{ host: "127.0.0.1" }], content: DEMO_CONTENT } });
    const setId: string = created.id;

    await page.goto(origin + "/orders");
    await page.bringToFront();
    await side.evaluate(() => chrome.storage.local.set({ "omem.sidepanel.view": "mock", "omem.cdpMode": "off" }));
    await side.bringToFront();
    await side.reload();
    await side.getByTestId("mock-page").waitFor();
    await side.getByTestId("mock-set-select").waitFor({ timeout: 15_000 });

    // 选集：导航上出绿点
    await side.getByTestId("mock-set-select").click();
    await side.getByRole("option", { name: /退款改造/ }).click();
    await side.getByTestId("mock-scene-card").waitFor();
    await side.locator("[data-testid=side-tab-mock] .side-tab-dot").waitFor();
    const navDot = await side.locator("[data-testid=side-tab-mock] .side-tab-dot").isVisible();
    const repoLine = (await side.getByTestId("mock-repo").textContent()) ?? "";

    // 切场景：页面上的数据跟着变
    await side.getByTestId("mock-scene-select").click();
    await side.getByRole("option", { name: /代理商看多条退款/ }).click();
    const afterScene: [unknown, unknown] = [
      await waitFetch(page, "/api/items", (v) => v.total === 5, "切场景后列表"),
      await waitFetch(page, "/api/me", (v) => v.role === "agent", "切场景后账号")
    ];

    // 改维度：账号类型换成商家
    await side.getByTestId("mock-dimension-role").getByRole("radio", { name: "商家" }).click();
    const afterDimension = await waitFetch(page, "/api/me", (v) => v.role === "merchant", "改维度后账号");

    // 开关：打开“空列表”，再关掉回到默认（真实）
    await side.getByTestId("mock-switches").getByRole("checkbox", { name: "空列表" }).click();
    await waitFetch(page, "/api/items", (v) => v.total === 0, "开关打开后列表");
    await side.getByTestId("mock-switches").getByRole("checkbox", { name: "空列表" }).click();
    const afterSwitchOff = await waitFetch(page, "/api/items", (v) => v.real === true, "开关关掉后列表");

    // 临时覆盖（DevTools 网络页、变体列表里选的）：侧边栏列出来，能清掉
    const tabId = await side.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, origin + "/orders");
    await side.evaluate(({ tabId, setId }) => chrome.runtime.sendMessage({ type: "omem-mock:command", tabId, op: "change", mutation: { kind: "override", setId, id: "items", value: "many" } }), { tabId, setId });
    await waitFetch(page, "/api/items", (v) => v.total === 5, "临时覆盖后列表");
    await side.getByTestId("mock-overrides").waitFor();
    const overrideRow = (await side.getByTestId("mock-overrides").innerText()).replace(/\s+/g, " ");
    await side.getByTestId("mock-overrides").getByRole("button").first().click();
    const afterClear = await waitFetch(page, "/api/items", (v) => v.real === true, "清掉临时覆盖后列表");
    await side.getByTestId("mock-overrides").waitFor({ state: "detached" });

    // 命中记录
    await side.getByTestId("mock-hits-toggle").click();
    await side.getByTestId("mock-hits").getByText("/api/me").first().waitFor();
    const hitsText = (await side.getByTestId("mock-hits").innerText()).replace(/\s+/g, " ");

    // 把这一页现在的接口存成一个场景：侧边栏看得见时在采样，页面发两个请求
    await side.getByTestId("mock-sample-open").click();
    await json(page, "/api/other");
    await json(page, "/api/items");
    await side.getByTestId("mock-sample-count").getByText(/采到 [1-9]/).waitFor({ timeout: 10_000 });
    const sampleCount = (await side.getByTestId("mock-sample-count").innerText()).replace(/\s+/g, " ");
    await side.getByTestId("mock-sample-name").fill("刚才的真实数据");
    await side.getByTestId("mock-sample-save").click();
    await side.getByText(/存进了「退款改造」/).waitFor({ timeout: 15_000 });
    const afterSample = await api("/api/mocks/" + setId);
    const savedScene = (afterSample.content as MockContent).scenes.find((scene) => scene.label === "刚才的真实数据")?.id;
    const savedRevision: number = afterSample.revision;

    // 和助手说：发出后显示本人这句话和等待（这一轮助手没交改动，跑完说一句）
    const say = async (words: string) => {
      await side.getByTestId("mock-assist-text").fill(words);
      await side.getByTestId("mock-assist-send").click();
      await side.getByTestId("mock-assist-mine").filter({ hasText: words }).waitFor({ timeout: 15_000 });
    };
    await say("退款列表返回 3 条，其中一条是失败");
    const mine = (await side.getByTestId("mock-assist-mine").first().innerText()).trim();
    const waiting = await side.getByTestId("mock-assist-waiting").isVisible();
    await side.getByText(/没有交回改动/).waitFor({ timeout: 30_000 });

    // 助手在这段对话里交回提议：假 ACP 的下一轮从运行里调 propose_mock_change，提议带着这段对话的 id
    const change = (body: object) => ({ setId, changes: [{
      kind: "variant", interface: "items", reason: "要一条失败的退款", from: { kind: "code", ref: "src:refund-api#L12-L40" }, value: { id: "many", label: "多条", status: 200, body }
    }] });
    const queue = async (body: object) => writeFile(proposeQueue, JSON.stringify([change(body)]));
    await queue({ total: 3, list: [1, 2, { id: 3, status: "failed" }] });
    await say("就按这个改");
    const card = side.getByTestId("mock-proposal").first();
    await card.waitFor({ timeout: 30_000 });
    const proposalTitle = (await card.locator("h3").first().innerText()).trim();
    const proposalDiff = (await card.locator(".ui-diff").innerText()).replace(/\s+/g, " ");
    await side.getByTestId("mock-assist-waiting").waitFor({ state: "detached" });
    // 事件和“读回等着的提议”可能同时到：同一张卡只出现一次
    await side.waitForTimeout(1500);
    const cardsOnce = await side.getByTestId("mock-proposal").count();

    // 在这个标签页试试：先把列表指到“多条”，试用的改动立刻生效
    await side.getByTestId("mock-scene-line").click();
    await side.getByTestId("mock-scene-select").click();
    await side.getByRole("option", { name: /代理商看多条退款/ }).click();
    await waitFetch(page, "/api/items", (v) => v.total === 5, "试试之前的列表");
    await card.getByTestId("mock-proposal-try").click();
    const afterTry = await waitFetch(page, "/api/items", (v) => v.total === 3, "试试以后的列表");
    const trialNotice = await card.getByTestId("mock-trial-notice").isVisible();

    // 存下来：集多一个版本，页面还是这份数据
    await card.getByTestId("mock-proposal-accept").click();
    await side.getByTestId("mock-proposal").waitFor({ state: "detached", timeout: 15_000 });
    const acceptedRevision: number = (await api("/api/mocks/" + setId)).revision;
    const afterAccept = await waitFetch(page, "/api/items", (v) => v.total === 3, "存下来以后的列表");

    // 不是这段对话的提议不显示：用本人的令牌直接交一份（没有对话来源，conversationId 是 null）
    const stranger = await api("/api/tools/propose_mock_change", { body: change({ total: 7, list: [] }) });
    if (stranger?.isError) throw new Error("propose_mock_change：" + stranger.text);
    await side.waitForTimeout(2500);
    const strangerCards = await side.getByTestId("mock-proposal").count();

    // 409：这段对话里再交一份改同一个变体的提议，在本人点“存下来”之前别人把这个变体改了
    await queue({ total: 4, list: [] });
    await say("再改成 4 条");
    await side.getByTestId("mock-proposal").first().waitFor({ timeout: 30_000 });
    const latest = await api("/api/mocks/" + setId);
    const changed = structuredClone(latest.content) as MockContent;
    changed.interfaces[0].variants.find((variant) => variant.id === "many")!.body = { total: 8, list: [] };
    await api("/api/mocks/" + setId, { method: "PUT", body: { name: latest.name, sites: latest.sites, repo: latest.repo, content: changed, baseRevision: latest.revision } });
    await side.getByTestId("mock-proposal").first().getByTestId("mock-proposal-accept").click();
    await side.getByTestId("mock-proposal-conflict").waitFor({ timeout: 15_000 });
    const conflictText = (await side.getByTestId("mock-proposal-conflict").innerText()).replace(/\s+/g, " ");

    // 新对话：清掉记录和卡片，输入框上方提示下一句会开新对话；能撤销
    const mockTalks = async () => ((await api("/api/conversations")) as Array<{ channel: string }>).filter((item) => item.channel === "mock-assist").length;
    await side.getByTestId("mock-assist-new").click();
    const freshNotice = (await side.getByTestId("mock-assist-fresh").innerText()).replace(/\s+/g, " ");
    const cardsAfterNew = await side.getByTestId("mock-proposal").count();
    await side.getByTestId("mock-assist-fresh-undo").click();
    const cardsAfterUndo = await side.getByTestId("mock-proposal").count();
    await side.getByTestId("mock-assist-new").click();
    const talksBefore = await mockTalks();
    await say("换一件事：账号没有退款权限");
    await side.getByTestId("mock-assist-fresh").waitFor({ state: "detached" });
    const talksAfter = await mockTalks();
    // 关掉侧边栏再开：当前对话是新的那一段，旧对话里等着的提议和别人交的都不读回来
    await side.reload();
    await side.getByTestId("mock-assist").waitFor({ timeout: 15_000 });
    await side.waitForTimeout(2500);
    const cardsAfterReopen = await side.getByTestId("mock-proposal").count();

    return { navDot, repoLine, afterScene, afterDimension, afterSwitchOff, overrideRow, afterClear, hitsText, sampleCount, savedScene, savedRevision, mine, waiting,
      proposalTitle, proposalDiff, cardsOnce, afterTry, trialNotice, acceptedRevision, afterAccept, strangerCards, conflictText,
      freshNotice, cardsAfterNew, cardsAfterUndo, talksBefore, talksAfter, cardsAfterReopen };
  } finally {
    await side.evaluate(() => chrome.storage.local.remove(["omem.connections", "omem.connection.active", "omem.sidepanel.view"])).catch(() => undefined);
    await Promise.all([side.close(), page.close()]);
    omem.stop();
    await stopSite(server);
    await rm(queueDir, { recursive: true, force: true }).catch(() => undefined);
  }
};

export interface PanelMockResult {
  flowBind: string;
  flowLabel: string;
  dimensionLogin: string;
  sideFlow: string[];
  sideLogin: string;
  sideLoginButton: boolean;
  addedInterface: string;
  dirtyBadge: string;
  savedNote: string;
  savedRevision: number;
  savedVariant: unknown;
  previewText: string;
  conflictShown: boolean;
  rebasedRevision: number;
  rebasedHasBoth: boolean;
  revertedRevision: number;
  revertedVariants: string[];
  issueText: string;
}

const runPanelMockScenario: BrowserCommand<[], PanelMockResult> = async (commandContext) => {
  const { context } = commandContext as unknown as CommandContext;
  const { server, origin } = await startSite();
  const ext = await extensionPage(context);
  const page = await context.newPage();
  let panel: Page | undefined;
  let setId = "";
  let tabId = -1;
  const command = async (op: string, args: object = {}) => {
    const reply = await ext.evaluate((message) => chrome.runtime.sendMessage(message), { ...args, type: "omem-mock:command", tabId, op });
    if (!reply?.ok) throw new Error(op + " " + JSON.stringify(reply));
    return reply.value;
  };
  try {
    await ext.evaluate(() => chrome.storage.local.remove(["omem.connections", "omem.connection.active"]));
    // 本机一份登录态档案：维度取值可以选它
    await ext.evaluate(() => chrome.storage.local.set({ "omem.userStateProfiles": [{ id: "profile-a", name: "测试账号 A", enabled: false, matchPatterns: ["127.0.0.1"],
      controls: { cookie: true, webStorage: false }, applyMode: "patch-only", cookieJar: [], storageByScope: {}, createdAt: 1, updatedAt: 1 }] }));
    await page.goto(origin + "/orders");
    tabId = await ext.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, origin + "/orders");
    const content: MockContent = { interfaces: [{ id: "items", label: "退款列表", match: { method: "GET", path: "/api/items" }, variants: [{ id: "real", label: "真实", passthrough: true }] }], dimensions: [], switches: [], flows: [], scenes: [] };
    setId = (await command("create", { space: null, data: { name: "本地退款", sites: [{ host: "127.0.0.1" }], repo: null, content } })).id;
    await command("change", { mutation: { kind: "sets", ids: [setId] } });
    // 透传后改的预览要一条真实响应：开采样，页面发请求
    await command("sampling", { enabled: true });
    await json(page, "/api/items");
    await json(page, "/api/other");

    panel = await openExtensionPanel(context, tabId);
    await panel.setViewportSize({ width: 1280, height: 800 });
    await showPanelPage(panel, "mock");
    await panel.getByTestId("mock-interfaces").waitFor();

    // 从这一页的请求里加：/api/other 还没登记
    await panel.getByTestId("mock-add-from-request").click();
    await panel.getByTestId("mock-request-picker").getByText("/api/other").click();
    const addedInterface = (await panel.locator(".mke-api.is-on").innerText()).replace(/\s+/g, " ");

    // 回到退款列表：新变体（固定返回），写响应体
    await panel.getByTestId("mock-interface-items").click();
    await panel.getByTestId("mock-add-variant").click();
    await panel.getByTestId("mock-variant-name").fill("两条");
    await panel.getByTestId("mock-variant-body").fill('{\n  "total": 9\n}');
    // 再加一个：透传后改，补丁对着真实响应看差异
    await panel.getByTestId("mock-add-variant").click();
    await panel.getByTestId("mock-variant-name").fill("只改总数");
    await panel.getByTestId("mock-variant-kind").getByRole("radio", { name: "透传后改" }).click();
    await panel.getByTestId("mock-variant-patch").fill('{ "total": 3 }');
    await panel.getByTestId("mock-patch-preview").locator(".ui-diff").waitFor();
    const previewText = (await panel.getByTestId("mock-patch-preview").innerText()).replace(/\s+/g, " ");
    const dirtyBadge = (await panel.getByTestId("mock-editor-dirty").innerText()).trim();

    // 校验：响应体写坏了不交进草稿，路径清空时保存报出具体位置
    await panel.getByTestId("mock-match-toggle").click();
    await panel.getByTestId("mock-match-path").fill("");
    await panel.getByTestId("mock-editor-save").click();
    await panel.getByTestId("mock-editor-issues").waitFor();
    const issueText = (await panel.getByTestId("mock-editor-issues").innerText()).replace(/\s+/g, " ");
    await panel.getByTestId("mock-match-path").fill("/api/items");

    // 保存成新版本
    await panel.getByTestId("mock-editor-save").click();
    await panel.getByTestId("mock-editor-saved").waitFor();
    const savedNote = (await panel.getByTestId("mock-editor-saved").innerText()).trim();
    const saved = await command("get", { id: setId });
    const savedRevision: number = saved.revision;
    const savedVariant = (saved.content as MockContent).interfaces[0].variants.find((variant) => variant.label === "两条")?.body;

    // 冲突：别处先存了一版（加了一个场景），这里再改一处保存 → 409 → 重新套一次 → 两边的改动都在
    await command("save", { id: setId, baseRevision: savedRevision, data: { name: saved.name, sites: saved.sites, repo: saved.repo, content: { ...saved.content, scenes: [{ id: "elsewhere", label: "别处加的场景" }] } }, note: "别处" });
    await panel.getByTestId("mock-variant-name").fill("只改总数（改过）");
    await panel.getByTestId("mock-editor-save").click();
    await panel.getByTestId("mock-editor-conflict").waitFor();
    const conflictShown = true;
    await panel.getByTestId("mock-editor-rebase").click();
    await panel.getByTestId("mock-editor-save").click();
    await panel.getByTestId("mock-editor-saved").getByText(/第 4 版/).waitFor();
    const rebased = await command("get", { id: setId });
    const rebasedRevision: number = rebased.revision;
    const rebasedHasBoth = (rebased.content as MockContent).scenes.some((scene) => scene.id === "elsewhere") && (rebased.content as MockContent).interfaces[0].variants.some((variant) => variant.label === "只改总数（改过）");

    // 历史：回到第 1 版
    await panel.getByTestId("mock-tab-history").click();
    await panel.getByTestId("mock-revision-1").waitFor();
    await panel.getByTestId("mock-revision-1").getByTestId("mock-revision-revert").click();
    await panel.getByRole("alertdialog").getByRole("button", { name: "回到这一版" }).click();
    await panel.getByTestId("mock-editor-saved").getByText(/回到第 1 版/).waitFor();
    const reverted = await command("get", { id: setId });

    // 流程：新建一个，开头那一步从下拉里选“退款列表”，变体也是下拉（不手填 id）
    await panel.getByTestId("mock-tab-axes").click();
    await panel.getByRole("button", { name: "流程", exact: true }).click();
    await panel.getByRole("dialog").locator("input").fill("退款申请");
    await panel.getByRole("dialog").getByRole("button", { name: "加上" }).click();
    await panel.getByTestId("mock-flow-add-start").click();
    await panel.getByRole("option", { name: /\/api\/items/ }).click();
    const flowBind = (await panel.getByTestId("mock-flow-binds-start").innerText()).replace(/\s+/g, " ");
    // 状态起个名字（侧边栏的小段写它）
    await panel.getByTestId("mock-flow-label-start").fill("等提交");

    // 维度：加一根“账号类型”、一个取值“商家”，这个取值用本机的登录态档案「测试账号 A」
    await panel.getByTestId("mock-add-dimension").click();
    await panel.getByRole("dialog").locator("input").fill("账号类型");
    await panel.getByRole("dialog").getByRole("button", { name: "加上" }).click();
    await panel.getByTestId("mock-dimension-add-value").click();
    await panel.getByRole("dialog").locator("input").fill("商家");
    await panel.getByRole("dialog").getByRole("button", { name: "加上" }).click();
    await panel.locator("[data-testid^=mock-dimension-login-]").first().click();
    await panel.getByRole("option", { name: "测试账号 A" }).click();
    await panel.getByTestId("mock-editor-save").click();
    await panel.getByTestId("mock-editor-saved").getByText(/第 6 版/).waitFor();
    const named = (await command("get", { id: setId })).content as MockContent;
    const flowLabel = named.flows[0]?.states.find((state) => state.id === "start")?.label ?? "";
    const dimension = named.dimensions[0];
    const dimensionLogin = dimension?.values[0]?.loginProfile ?? "";

    // 侧边栏：流程那一排写名字；切到这个取值，提示要用的登录态（本机有这份，给「切过去」）
    await command("change", { mutation: { kind: "dimension", setId, id: dimension.id, value: dimension.values[0].id } });
    const side = await context.newPage();
    await side.setViewportSize({ width: 400, height: 900 });
    await side.goto(ext.url().replace(/\/[^/]*$/, "/sidepanel.html"));
    await side.evaluate(() => chrome.storage.local.set({ "omem.sidepanel.view": "mock" }));
    await page.bringToFront();
    await side.bringToFront();
    await side.reload();
    await side.getByTestId("mock-scene-card").waitFor({ timeout: 15_000 });
    const sideFlow = (await side.locator("[data-testid^=mock-flow-] .mk-flow-step").allTextContents()).map((text) => text.trim());
    const sideLogin = (await side.getByTestId("mock-login").innerText()).replace(/\s+/g, " ");
    const sideLoginButton = await side.getByTestId("mock-login-use").isVisible();
    await side.evaluate(() => chrome.storage.local.remove("omem.sidepanel.view"));
    await side.close();
    return {
      flowBind, flowLabel, dimensionLogin, sideFlow, sideLogin, sideLoginButton,
      addedInterface, dirtyBadge, savedNote, savedRevision, savedVariant, previewText, conflictShown, rebasedRevision, rebasedHasBoth, issueText,
      revertedRevision: reverted.revision,
      revertedVariants: (reverted.content as MockContent).interfaces.flatMap((item) => item.variants.map((variant) => variant.id))
    };
  } finally {
    if (setId) {
      await command("change", { mutation: { kind: "sets", ids: [] } }).catch(() => undefined);
      await command("sampling", { enabled: false }).catch(() => undefined);
      const set = await command("get", { id: setId }).catch(() => null);
      if (set) await command("delete", { id: setId, baseRevision: set.revision }).catch(() => undefined);
    }
    await ext.evaluate(() => chrome.storage.local.remove("omem.userStateProfiles")).catch(() => undefined);
    await panel?.close();
    await page.close();
    await ext.close();
    await stopSite(server);
  }
};

export interface AdminMockResult {
  badImport: string;
  importedRow: string;
  exported: unknown;
  rowsAfterDelete: number;
}

const runAdminMockScenario: BrowserCommand<[], AdminMockResult> = async (commandContext) => {
  const { context } = commandContext as unknown as CommandContext;
  const extensionId = await extensionIdOf(context);
  const admin = await context.newPage();
  const dir = await mkdtemp(join(tmpdir(), "omem-mock-import-"));
  try {
    await admin.setViewportSize({ width: 1440, height: 900 });
    await admin.goto(`chrome-extension://${extensionId}/options.html#mocks`);
    await admin.evaluate(() => chrome.storage.local.remove(["omem.connections", "omem.connection.active"]));
    await admin.reload();
    await admin.getByTestId("admin-mocks").waitFor();

    // 校验不过：场景指到不存在的开关
    const bad = join(dir, "bad.json");
    await writeFile(bad, JSON.stringify({ name: "坏的", sites: [{ host: "shop.example.test" }], content: { ...DEMO_CONTENT, scenes: [{ id: "x", label: "坏场景", switches: ["nope"] }] } }));
    await admin.getByTestId("admin-mock-file").setInputFiles(bad);
    await admin.getByTestId("admin-mock-error").waitFor();
    const badImport = (await admin.getByTestId("admin-mock-error").innerText()).trim();

    // 好的：建成本地集
    const good = join(dir, "good.json");
    await writeFile(good, JSON.stringify({ name: "导入的退款改造", sites: [{ host: "shop.example.test" }], repo: null, content: DEMO_CONTENT }));
    await admin.getByTestId("admin-mock-file").setInputFiles(good);
    await admin.getByTestId("admin-mock-done").waitFor();
    const row = admin.locator("[data-testid^=admin-mock-local-]").filter({ hasText: "导入的退款改造" });
    await row.waitFor();
    const importedRow = (await row.innerText()).replace(/\s+/g, " ");

    // 导出：下载的文件能原样再导入
    const [download] = await Promise.all([admin.waitForEvent("download"), row.getByTestId("admin-mock-export").click()]);
    const file = join(dir, "export.json");
    await download.saveAs(file);
    const exported = JSON.parse(await readFile(file, "utf8"));

    // 删除（确认框）
    await row.getByTestId("admin-mock-delete").click();
    await admin.getByRole("alertdialog").getByRole("button", { name: "删除" }).click();
    await row.waitFor({ state: "detached" });
    const rowsAfterDelete = await admin.locator("[data-testid^=admin-mock-local-]").filter({ hasText: "导入的退款改造" }).count();
    return { badImport, importedRow, exported, rowsAfterDelete };
  } finally {
    await admin.close();
    await rm(dir, { recursive: true, force: true });
  }
};

export const mockUiBrowserCommands = { runSidepanelMockScenario, runPanelMockScenario, runAdminMockScenario };
