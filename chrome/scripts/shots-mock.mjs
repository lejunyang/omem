// shots.mjs 里 Mock 的那几张：假的 omem 上一个集（示例商城 · 退款改造，虚构的），一个假的网站 shop.example.test
// （浏览器里用 route 接住，不出网），在上面真的选集、切场景、和助手说、试用、冲突；DevTools 面板用真实的 panel.html
// （补一个 chrome.devtools 替身，被检查的就是这个网站的标签页），popup 和管理页各一张。
// 演示数据全是虚构的：站点 shop.example.test、空间「退款改造」、仓库「退款前端」。

import { installDevtoolsStub } from "../e2e/panel-page.ts";

const SITE = "http://shop.example.test";
const PAGE = `${SITE}/admin/refunds`;
const EMPTY_PAGE = "http://console.example.test/settings";
const from = { kind: "sample", at: "2026-11-29T02:41:00.000Z", pageUrl: PAGE };
const list = (rows, total = rows.length) => ({ list: rows, total });
const row = (id, merchant, amount, status, extra = {}) => ({ id, merchant, amount, status, ...extra });
const REAL_LIST = list([row("r-88102", "示例商城 · 华东一店", 58, "pending"), row("r-88131", "示例商城 · 华东二店", 128.5, "pending")]);

/** 退款改造这个集：8 个接口、两根维度、三个开关、一个流程、四个场景 */
export const DEMO_SET = {
  id: "ms-refund",
  space: "refund",
  name: "退款改造",
  repo: "refund-web",
  sites: [{ host: "shop.example.test" }, { host: "*.staging.example.test" }],
  revision: 14,
  updatedBy: "小王",
  updatedAt: "2026-11-29T02:30:00.000Z",
  content: {
    interfaces: [
      { id: "refunds", label: "退款列表", from, match: { method: "GET", path: "/api/refunds" }, variants: [
        { id: "real", label: "真实", from, passthrough: true },
        { id: "many", label: "多条", from: { kind: "manual" }, status: 200, headers: { "content-type": "application/json; charset=utf-8" }, body: list([row("r-88102", "示例商城 · 华东一店", 58, "pending"), row("r-88117", "示例商城 · 华东二店", 300, "pending"), row("r-88120", "示例商城 · 华南店", 99, "approved"), row("r-88124", "示例商城 · 华北店", 12, "pending"), row("r-88131", "示例商城 · 华东二店", 128.5, "pending")]) },
        { id: "empty", label: "空", from: { kind: "manual" }, status: 200, body: list([]) },
        { id: "error", label: "500", from: { kind: "manual" }, status: 500, body: { error: "服务繁忙" } },
        { id: "timeout", label: "超时", from: { kind: "manual" }, fail: true, delayMs: 8000 },
        { id: "one-failed", label: "多条（含一条失败）", from: { kind: "code", ref: "src:refund-api#L12-L40" }, passthrough: true, patch: { total: 3 } }
      ] },
      { id: "approve", label: "批量通过", from, match: { method: "POST", path: "/api/refunds/batch-approve" }, variants: [
        { id: "ok", label: "成功", status: 200, body: { ok: true } }, { id: "fail", label: "500", status: 500, body: { error: "批量通过失败" } }, { id: "slow", label: "慢 3 秒", status: 200, body: { ok: true }, delayMs: 3000 }
      ] },
      { id: "detail", label: "退款详情", from, match: { method: "GET", path: "/api/refunds/:id" }, variants: [
        { id: "real", label: "真实", passthrough: true }, { id: "pending", label: "待审核", status: 200, body: { status: "pending" } }, { id: "reviewing", label: "审核中", status: 200, body: { status: "reviewing" } }, { id: "done", label: "完成", status: 200, body: { status: "done" } }
      ] },
      { id: "summary", label: "退款汇总", from, match: { method: "GET", path: "/api/refunds/summary" }, variants: [
        { id: "own", label: "只看名下商户", status: 200, body: { merchants: 3, amount: 486.5 } }, { id: "all", label: "全平台", status: 200, body: { merchants: 128, amount: 92810 } }
      ] },
      { id: "settlement", label: "结算账户", match: { method: "GET", path: "/api/merchants/:merchantId/settlement-account" }, variants: [
        { id: "ok", label: "有权限", status: 200, body: { bank: "示例银行" } }, { id: "denied", label: "403 没有权限", status: 403, body: { error: "没有权限" } }
      ] },
      { id: "limits", label: "单笔上限", match: { method: "PUT", path: "/api/merchants/:id/limits" }, variants: [
        { id: "ok", label: "成功", status: 200, body: { ok: true } }, { id: "fail", label: "保存失败", status: 500, body: { error: "保存失败" } }
      ] },
      { id: "me", label: "我", from, match: { method: "GET", path: "/api/me" }, variants: [
        { id: "merchant", label: "商家账号", status: 200, body: { role: "merchant" } }, { id: "agent", label: "代理商账号", status: 200, body: { role: "agent" } }, { id: "ops", label: "运营账号", status: 200, body: { role: "ops" } }
      ] },
      { id: "timeline", label: "退款时间线", match: { method: "POST", path: "/graphql", operationName: "RefundTimeline" }, variants: [
        { id: "real", label: "真实", passthrough: true }, { id: "long", label: "很长的时间线", status: 200, body: { data: { timeline: [] } } }
      ] }
    ],
    dimensions: [
      { id: "role", label: "账号类型", values: [
        { id: "merchant", label: "商家", variants: { me: "merchant" }, loginProfile: "测试账号 A" },
        { id: "agent", label: "代理商", variants: { me: "agent", summary: "own", settlement: "denied" }, loginProfile: "测试账号 B · 代理商" },
        { id: "ops", label: "平台运营", variants: { me: "ops", summary: "all" } }
      ] },
      { id: "list", label: "退款列表", values: [
        { id: "real", label: "真实", variants: { refunds: "real" } },
        { id: "many", label: "多条", variants: { refunds: "many" } },
        { id: "empty", label: "空", variants: { refunds: "empty" } },
        { id: "error", label: "500", variants: { refunds: "error" } },
        { id: "one-failed", label: "多条（含一条失败）", variants: { refunds: "one-failed" } }
      ] }
    ],
    switches: [
      { id: "save-fail", label: "保存失败", variants: { limits: "fail", approve: "fail" } },
      { id: "list-timeout", label: "列表超时", variants: { refunds: "timeout" } },
      { id: "slow", label: "慢 3 秒", variants: { approve: "slow" } }
    ],
    flows: [{ id: "apply", label: "退款申请流程", initial: "draft", states: [
      { id: "draft", label: "草稿", on: [{ interface: "approve", variant: "ok", goto: "submitted" }] },
      { id: "submitted", label: "已提交", variants: { detail: "pending" }, on: [{ interface: "approve", variant: "ok", goto: "reviewing" }] },
      { id: "reviewing", label: "审核中", variants: { detail: "reviewing" }, on: [{ interface: "approve", variant: "ok", goto: "done" }] },
      { id: "done", label: "完成", variants: { detail: "done" } }
    ] }],
    scenes: [
      { id: "agent-one-failed", label: "代理商看多条退款，其中一条失败", dimensions: { role: "agent", list: "many" }, switches: ["list-timeout"], entryUrl: "/admin/refunds", description: "代理商账号、列表多条", loginProfile: "测试账号 B · 代理商" },
      { id: "merchant-empty", label: "商家没有退款", dimensions: { role: "merchant", list: "empty" } },
      { id: "ops-error", label: "运营看到列表 500", dimensions: { role: "ops", list: "error" } },
      { id: "save-fail", label: "批量通过失败", dimensions: { role: "merchant", list: "many" }, switches: ["save-fail"] }
    ]
  }
};
const summary = ({ content, updatedBy, updatedAt, ...rest }) => ({ ...rest, scenes: content.scenes.map(({ id, label }) => ({ id, label })) });
const OTHER_SET = { id: "ms-onboard", space: "merchant", name: "商户入驻（从仓库的 mock 目录导入，含资质审核、对公账户验证和电子合同三段流程）", repo: null, sites: [{ host: "merchant.example.test" }], revision: 3, scenes: [] };

/** 助手交回的提议：给“多条”换成三条、其中一条失败（依据代码和 10:41 的真实响应） */
const PROPOSAL = {
  id: "mp-1", setId: DEMO_SET.id, baseRevision: 14, status: "pending", runId: "run-assist", conversationId: "c-mock", createdAt: "2026-11-29T02:45:00.000Z", space: "refund",
  changes: [{ kind: "variant", interface: "refunds", reason: "要一条余额不足的失败退款", from: { kind: "code", ref: "src:refund-api#L12-L40" }, value: {
    id: "many", label: "多条（含一条失败）", status: 200, body: list([row("r-88102", "示例商城 · 华东一店", 58, "pending"), row("r-88117", "示例商城 · 华东二店", 300, "pending"), row("r-88131", "示例商城 · 华东二店", 128.5, "failed", { failReason: "余额不足" })])
  } }]
};
PROPOSAL.result = (() => {
  const content = structuredClone(DEMO_SET.content);
  content.interfaces[0].variants[1] = { ...PROPOSAL.changes[0].value, from: PROPOSAL.changes[0].from };
  return { name: DEMO_SET.name, sites: DEMO_SET.sites, repo: DEMO_SET.repo, content };
})();

/** 假 omem 上 Mock 的几个接口；处理了返回 true。state 控制提议有没有、保存要不要冲突。 */
export function createMockApi() {
  // messages：「和助手说」的对话（assist 写进去，GET …/conversation 读）；conversationDown 让读对话失败（截“离线”）；
  // browserIgnored：assist 回一句 omem 不认这台浏览器
  const state = { proposal: false, conflict: false, events: new Set(), messages: [], conversationDown: false, browserIgnored: false };
  function send(res, status, body) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }
  function emit(event) {
    for (const res of state.events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    if (path === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(": hi\n\n");
      state.events.add(res);
      req.on("close", () => state.events.delete(res));
      return true;
    }
    if (path === "/api/browser/site") {
      const host = new URL(url.searchParams.get("url") ?? "http://x").hostname;
      send(res, 200, { matches: host === "shop.example.test" ? [{ space: "refund", repo: "refund-web", host, source: "settings", environment: "staging" }] : [] });
      return true;
    }
    if (path === `/api/mocks/${DEMO_SET.id}/conversation`) {
      if (state.conversationDown) send(res, 503, { error: "暂时读不了对话" });
      else send(res, 200, { conversationId: state.messages.length ? "c-mock" : null, messages: state.messages,
        proposals: state.proposal ? [(({ changes, result, space, ...summary }) => summary)(PROPOSAL)] : [] });
      return true;
    }
    if (path === "/api/mocks/assist" && req.method === "POST") {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const text = (() => { try { return JSON.parse(raw).text; } catch { return ""; } })();
        if (text) state.messages.push({ role: "user", text, at: new Date().toISOString() });
        setTimeout(() => {
          state.messages.push({ role: "assistant", runId: "run-assist", at: new Date().toISOString(),
            text: "看了退款列表的接口代码（src/refund-api 第 12–40 行）和这一页 10:41 的真实响应：失败的退款在 status 里写 failed，原因放在 failReason。\n\n我给「多条」换成三条：两条审核中，一条失败、原因写余额不足。其余接口不动。\n\n改动在下面，先在这个标签页试试，没问题再存下来。" });
          emit({ type: "conversation", conversationId: "c-mock" });
        }, 200);
      });
      send(res, 200, { conversationId: "c-mock", runId: "run-assist", ...(state.browserIgnored ? { browserIgnored: "浏览器未连接或不属于当前用户，已忽略" } : {}) });
      // 助手“写好了”：过一会儿交回提议（和 omem 发的是同一种事件）
      setTimeout(() => {
        state.proposal = true;
        emit({ type: "changed", entity: "mock-proposal", id: DEMO_SET.id, proposalId: PROPOSAL.id, spaceId: "refund", runId: "run-assist", conversationId: "c-mock" });
      }, 400);
      return true;
    }
    if (path === "/api/mocks") {
      const site = url.searchParams.get("site");
      const sets = site === null ? [summary(DEMO_SET), OTHER_SET] : site === "shop.example.test" ? [summary(DEMO_SET)] : [];
      send(res, 200, { sets: url.searchParams.get("after") ? [] : sets });
      return true;
    }
    if (path === `/api/mocks/${DEMO_SET.id}` && req.method === "GET") return send(res, 200, DEMO_SET), true;
    if (path === `/api/mocks/${DEMO_SET.id}` && req.method === "PUT") {
      if (state.conflict) send(res, 409, { error: "集已经被改过", revision: 15 });
      else send(res, 200, { id: DEMO_SET.id, space: "refund", revision: 15 });
      return true;
    }
    if (path === `/api/mocks/${DEMO_SET.id}/revisions`) {
      const rows = [[14, "助手的提议：加一个多条（含一条失败）", "小王"], [13, "加场景：批量通过失败", "小林"], [12, "退款列表加 500", "小王"], [9, "从这一页存了 6 个接口", "小王"], [1, "新建集", "小林"]];
      send(res, 200, { revisions: rows.map(([revision, note, by], index) => ({ revision, note, updatedBy: by, updatedAt: new Date(Date.UTC(2026, 10, 29 - index * 2, 2, 30)).toISOString() })) });
      return true;
    }
    if (path === `/api/mocks/${DEMO_SET.id}/proposals`) {
      if (url.searchParams.get("proposal")) send(res, 200, PROPOSAL);
      else send(res, 200, { proposals: state.proposal ? [PROPOSAL] : [] });
      return true;
    }
    if (path.startsWith(`/api/mocks/${DEMO_SET.id}/proposals/`) && path.endsWith("/accept")) {
      send(res, 409, { error: "同一个目标已经被改过", revision: 15 });
      return true;
    }
    return false;
  }
  return { state, handle };
}

/** 假网站：页面一打开就请求几个接口（命中记录和采样有东西），接口回“真实”的数据 */
async function routeSite(browser) {
  await browser.route("http://shop.example.test/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/refunds") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(REAL_LIST) });
    if (path === "/api/me") return route.fulfill({ status: 200, contentType: "application/json", body: '{"role":"merchant"}' });
    if (path === "/api/refunds/summary") return route.fulfill({ status: 200, contentType: "application/json", body: '{"merchants":3,"amount":186.5}' });
    if (path.startsWith("/api/")) return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: `<!doctype html><title>退款管理 · 示例商城后台</title><h1>退款管理</h1><pre id="out"></pre><script>
      for (const p of ["/api/me", "/api/refunds", "/api/refunds/summary"]) fetch(p).then(r => r.text()).then(t => out.textContent += p + " " + t + "\\n");
    </script>` });
  });
  await browser.route("http://console.example.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><title>控制台 · 示例</title><h1>设置</h1>" }));
}

/** 在一个标签页上对后台发 Mock 命令 */
function commander(page, tabId) {
  return async (op, args = {}) => {
    const reply = await page.evaluate((message) => chrome.runtime.sendMessage(message), { ...args, type: "omem-mock:command", tabId, op });
    if (!reply?.ok) throw new Error(`omem-mock:command ${op}：${JSON.stringify(reply)}`);
    return reply.value;
  };
}

/** Mock 的几张：侧边栏（有内容、空、有提议、试用中、冲突）、DevTools 面板、popup、管理页 */
export async function shootMock({ browser, extUrl, shoot, wanted, omemUrl, api, log = console.log }) {
  if (!["side-mock", "panel-mock", "popup-mock", "admin-mocks"].some((name) => wanted(name) || [320, 400].some((w) => wanted(`side-mock-${w}`)))) return;
  await routeSite(browser);
  const site = await browser.newPage();
  await site.setViewportSize({ width: 1280, height: 760 });
  await site.goto(PAGE);
  const side = await browser.newPage();
  await side.goto(extUrl("sidepanel.html"));
  await side.evaluate(async (url) => {
    await chrome.storage.local.set({
      "omem.connections": [{ id: "c-demo", name: "本机 omem", kind: "local", url, token: "om_demo", space: "refund", createdAt: 1 }],
      "omem.connection.active": "c-demo",
      "omem.sidepanel.view": "mock",
      // 「这一页」先同意过（截的是 Mock，询问本身在 shots.mjs 的 side-here-consent-*）
      "omem.here.settings": { allowAll: true },
      "omem.cdpMode": "off",
      // 本机的登录态档案：场景要用的「测试账号 B · 代理商」正在用，维度取值要用的「测试账号 A」本机也有
      "omem.userStateProfiles": [
        { id: "p-a", name: "测试账号 A", enabled: false, matchPatterns: ["shop.example.test"], controls: { cookie: true, webStorage: false }, applyMode: "patch-only", cookieJar: [], storageByScope: {}, createdAt: 1, updatedAt: 1 },
        { id: "p-b", name: "测试账号 B · 代理商", enabled: true, matchPatterns: ["shop.example.test"], controls: { cookie: true, webStorage: false }, applyMode: "patch-only", cookieJar: [], storageByScope: {}, createdAt: 1, updatedAt: 1 }
      ]
    });
  }, omemUrl);
  const tabId = await side.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, PAGE);
  const command = commander(side, tabId);
  // 先采一遍真实响应（还没选集，请求都发到“真实”的接口）：透传后改的预览、“从这一页的请求里加”要用
  await site.bringToFront();
  await command("sampling", { enabled: true });
  await site.reload();
  await site.waitForTimeout(800);
  // 选集、选场景、流程走到“已提交”、一个接口临时覆盖
  await command("change", { mutation: { kind: "sets", ids: [DEMO_SET.id] } });
  await command("change", { mutation: { kind: "scene", setId: DEMO_SET.id, id: "agent-one-failed" } });
  await command("change", { mutation: { kind: "flow", setId: DEMO_SET.id, id: "apply", value: "submitted" } });
  await command("change", { mutation: { kind: "override", setId: DEMO_SET.id, id: "detail", value: "reviewing" } });
  await site.reload();
  await site.waitForTimeout(800);
  // 项目自带的 Mock：页面上报一次（这一页带着项目自己的 Mock 时的提示）
  await site.evaluate(() => document.dispatchEvent(new CustomEvent("mock-control:ready", { detail: JSON.stringify({ protocol: "1", runtime: "示例 mock", version: "2.3", enabled: true }) })));
  await site.waitForTimeout(300);

  const sideShots = async (name, prepare) => {
    for (const width of [320, 400]) {
      await side.setViewportSize({ width, height: 760 });
      await prepare?.();
      await side.waitForTimeout(350);
      await shoot(side, `side-mock-${width}${name}`);
    }
  };
  await side.bringToFront();
  await side.reload();
  await side.getByTestId("mock-scene-card").waitFor({ timeout: 15_000 }).catch(() => log("侧边栏 Mock：没有等到场景卡"));
  await sideShots("");
  await side.getByTestId("mock-hits-toggle").click();
  await sideShots("-hits", () => side.getByTestId("mock-hits").scrollIntoViewIfNeeded());
  await side.getByTestId("mock-hits-toggle").click();

  // 和助手说：发出去，等提议（假 omem 过一会儿经事件交回），试用中，存下来遇到冲突
  await side.getByTestId("mock-assist-text").fill("退款列表返回 3 条，其中一条是失败，失败原因写余额不足");
  await side.getByTestId("mock-assist-send").click();
  await side.getByTestId("mock-proposal").waitFor({ timeout: 10_000 }).catch(() => log("侧边栏 Mock：没有等到提议"));
  await sideShots("-proposal", () => side.getByTestId("mock-proposal").scrollIntoViewIfNeeded());
  await side.getByTestId("mock-proposal-try").click();
  await side.getByTestId("mock-trial-notice").waitFor({ timeout: 10_000 }).catch(() => log("侧边栏 Mock：试用没有生效"));
  await sideShots("-trial", () => side.getByTestId("mock-trial-notice").scrollIntoViewIfNeeded());
  await side.getByTestId("mock-proposal-accept").click();
  await side.getByTestId("mock-proposal-conflict").waitFor({ timeout: 10_000 }).catch(() => log("侧边栏 Mock：没有出现冲突"));
  await sideShots("-conflict", () => side.getByTestId("mock-proposal-conflict").scrollIntoViewIfNeeded());
  await side.getByTestId("mock-proposal-restore").click().catch(() => undefined);
  // 新对话：下一句开一段新对话，输入框上方一行提示（能撤销）
  await side.getByTestId("mock-assist-new").click();
  await side.getByTestId("mock-assist-fresh").waitFor({ timeout: 5000 }).catch(() => log("侧边栏 Mock：没有“下一句会开一个新对话”"));
  await sideShots("-fresh", () => side.getByTestId("mock-assist-fresh").scrollIntoViewIfNeeded());
  await side.getByTestId("mock-assist-fresh-undo").click().catch(() => undefined);
  // 对话从 omem 读：重开侧边栏，本人说的和助手的回答都在（长的先收起）
  await side.reload();
  await side.getByTestId("mock-assist-reply").waitFor({ timeout: 10_000 }).catch(() => log("侧边栏 Mock：没有读回助手的回答"));
  await sideShots("-history", () => side.getByTestId("mock-assist").scrollIntoViewIfNeeded());
  // 读不了 omem 的对话：显示上次的记录，顶上标一句
  api.state.conversationDown = true;
  await side.reload();
  await side.getByTestId("mock-assist-offline").waitFor({ timeout: 10_000 }).catch(() => log("侧边栏 Mock：没有“离线，显示的是上次的记录”"));
  await sideShots("-offline", () => side.getByTestId("mock-assist").scrollIntoViewIfNeeded());
  api.state.conversationDown = false;
  // omem 不认这台浏览器：照常发问，对话里轻轻说一句
  api.state.browserIgnored = true;
  await side.reload();
  await side.getByTestId("mock-assist-reply").waitFor({ timeout: 10_000 }).catch(() => undefined);
  await side.getByTestId("mock-assist-text").fill("再加一条部分退款的");
  await side.getByTestId("mock-assist-send").click();
  await side.getByTestId("mock-assist-browser").waitFor({ timeout: 10_000 }).catch(() => log("侧边栏 Mock：没有“助手这次用不了这台浏览器”"));
  await sideShots("-browser", () => side.getByTestId("mock-assist-browser").scrollIntoViewIfNeeded());
  api.state.browserIgnored = false;
  // 登录态档案只给侧边栏这几张用：popup 那一张不带登录态一行
  await side.evaluate(() => chrome.storage.local.remove("omem.userStateProfiles"));

  // 空的：别的站点，没有集
  const other = await browser.newPage();
  await other.goto(EMPTY_PAGE);
  await other.bringToFront();
  await other.waitForTimeout(300);
  await side.bringToFront();
  await side.getByTestId("mock-empty").waitFor({ timeout: 10_000 }).catch(() => log("侧边栏 Mock：没有等到空状态"));
  await sideShots("-empty");
  await other.close();

  // popup：Mock 一行带场景下拉
  if (wanted("popup-mock")) {
    const popup = await browser.newPage();
    await popup.addInitScript((url) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (info) => (info?.active && info?.currentWindow ? query({ url }) : query(info));
    }, PAGE);
    await popup.setViewportSize({ width: 360, height: 640 });
    await popup.goto(extUrl("popup.html"));
    await popup.getByTestId("popup-mock-scene").waitFor({ timeout: 10_000 }).catch(() => log("popup：没有场景下拉"));
    await popup.waitForTimeout(300);
    await shoot(popup, "popup-mock", { element: ".popup" });
    await popup.getByTestId("popup-mock-scene").click();
    await popup.waitForTimeout(200);
    await shoot(popup, "popup-mock-scenes");
    await popup.close();
  }

  // DevTools 面板：真实的 panel.html，被检查的是这个网站的标签页
  if (wanted("panel-mock")) {
    const panel = await browser.newPage();
    await panel.addInitScript(installDevtoolsStub, tabId);
    await panel.setViewportSize({ width: 1280, height: 600 });
    await panel.goto(extUrl("panel.html"));
    await panel.getByTestId("panel-tab-mock").click();
    await panel.getByTestId("mock-interfaces").waitFor({ timeout: 10_000 }).catch(() => log("DevTools Mock：没有等到接口列表"));
    await panel.getByTestId("mock-variant-many").click();
    // 改一处：顶上出“1 处没保存”
    await panel.getByTestId("mock-variant-name").fill("多条");
    await panel.getByTestId("mock-variant-delay").fill("300");
    await panel.waitForTimeout(300);
    await shoot(panel, "panel-mock");
    await panel.getByTestId("mock-variant-one-failed").click();
    await panel.getByTestId("mock-patch-preview").locator(".ui-diff").waitFor({ timeout: 8000 }).catch(() => log("DevTools Mock：补丁预览没有真实响应"));
    await panel.waitForTimeout(300);
    await shoot(panel, "panel-mock-patch");
    await panel.getByTestId("mock-match-toggle").click();
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-mock-match");
    await panel.getByTestId("mock-match-toggle").click();
    await panel.getByTestId("mock-tab-axes").click();
    await panel.waitForTimeout(300);
    await shoot(panel, "panel-mock-axes");
    await panel.getByText("退款申请流程").first().click();
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-mock-flow");
    await panel.getByTestId("mock-tab-scenes").click();
    await panel.waitForTimeout(300);
    await shoot(panel, "panel-mock-scenes");
    await panel.getByTestId("mock-tab-history").click();
    await panel.getByTestId("mock-history").locator("li").first().waitFor({ timeout: 8000 }).catch(() => undefined);
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-mock-history");
    // 保存遇到冲突
    api.state.conflict = true;
    await panel.getByTestId("mock-tab-interfaces").click();
    await panel.getByTestId("mock-editor-save").click();
    await panel.getByTestId("mock-editor-conflict").waitFor({ timeout: 8000 }).catch(() => log("DevTools Mock：没有出现冲突"));
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-mock-conflict");
    api.state.conflict = false;
    // 窄的面板
    await panel.setViewportSize({ width: 560, height: 700 });
    await panel.waitForTimeout(300);
    await shoot(panel, "panel-mock-560");
    await panel.getByTestId("mock-editor-discard").click();
    await panel.close();
  }

  // 管理页「Mock 集」：omem 上两个、本机一个
  if (wanted("admin-mocks")) {
    await command("create", { space: null, data: { name: "临时试一下", sites: [{ host: "localhost" }], repo: null, content: { interfaces: DEMO_SET.content.interfaces.slice(0, 2), dimensions: [], switches: [], flows: [], scenes: [] } } });
    const admin = await browser.newPage();
    for (const width of [1440, 390]) {
      await admin.setViewportSize({ width, height: width > 400 ? 900 : 844 });
      await admin.goto(extUrl("options.html#mocks"));
      await admin.getByTestId("admin-mocks").locator("li").nth(2).waitFor({ timeout: 10_000 }).catch(() => log("管理页 Mock：列表没有三项"));
      await admin.waitForTimeout(300);
      await shoot(admin, `admin-mocks-${width}`, { fullPage: true });
    }
    await admin.close();
  }

  await command("change", { mutation: { kind: "sets", ids: [] } }).catch(() => undefined);
  await command("sampling", { enabled: false }).catch(() => undefined);
  await side.evaluate(() => chrome.storage.local.remove(["omem.sidepanel.view"]));
  await side.close();
  await site.close();
}
