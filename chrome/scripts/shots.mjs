// 改界面后截图并检查溢出：侧边栏（加载真实构建，320 和 400 宽，几种状态）、组件一览（src/ui-gallery.html）、
// 页面浮层（src/overlay-demo.html 这张假的商家后台上真的进入「选择」、真的录制，浅色和深色网页各一张；?agent=1 是浮层小库的两种现成画法）、
// 居中模拟器（simulator.html，1280 和 640 宽）、
// 管理页（options.html，1440 和 390 宽，各分类）、popup（真实构建，360 宽）和 DevTools 面板（e2e 的 harness 模拟 DevTools API，1280×600 和 560 宽）。
// 浮层的深浅跟着系统：加 --dark 时浏览器是深色，浮层也是深色。
// 用法：pnpm run build && node scripts/shots.mjs <输出目录> [--dark] [--only=名字前缀,…] [--report-only]
//
// 溢出检查用仓库的 scripts/overflow-check.ts（和网页的 scripts/screens.ts 同一套规则）：列出超出视口、伸出自己的框、
// 被裁掉又不是省略号的元素。有问题就失败（退出码 1）；--report-only 或 OVERFLOW_REPORT_ONLY=1 只报告。
// Mock 的几张（侧边栏 side-mock-*、DevTools panel-mock-*、popup-mock、admin-mocks-*）在 shots-mock.mjs：假的 omem 上一个演示集，
// 一个用 route 接住的假网站 shop.example.test，在上面真的选集、切场景、和助手说、试用、冲突。
// 登录态两样设定的几张（panel-login-who、panel-login-settings*、panel-login-pick、panel-login-switched）在 shots-login.mjs。
// 「选择」页「走查」分段的几张（side-walk-*）和页面上的标记（overlay-walk）在 shots-walk.mjs。
//
// 侧边栏的数据：起一个假的 omem（只回答侧边栏会问的几个接口，演示数据是虚构的「示例商城 · 退款改造」），
// 在 e2e 的测试页上真的选两个元素、真的录一段、真的出几次错（诊断页），所以截到的是真实的组件和状态。
// 诊断页“站点没授权”那一张要换一个没有主机权限的浏览器：最后另起一个，只给 omem 的地址授权，测试页用 localhost 打开。
// 侧边栏在这里是一个普通标签页：后台的「这一页」不把它自己当成一页，显示的是它前一个网页的（context-service.ts）。
import { createServer as createHttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vue from "@vitejs/plugin-vue";
import { chromium } from "playwright";
import { createServer } from "vite";
import { createActApi, shootAct } from "./shots-act.mjs";
import { createMockApi, shootMock } from "./shots-mock.mjs";
import { shootLogin } from "./shots-login.mjs";
import { createWalkApi, shootWalk } from "./shots-walk.mjs";
import { createTabsApi, shootTabs } from "./shots-tabs.mjs";
import { fillRecording } from "../e2e/record-steps.ts";

/** 诊断测试页上两个接口和那张图：真实的失败状态码（和 e2e/diagnostic-panel-commands.ts 一样）。 */
async function routeDiagnosticFixture(page) {
  await page.route("**/e2e/api/refunds/check", route => route.fulfill({ status: 200, contentType: "application/json",
    headers: { "X-Request-Id": "demo-42" }, body: JSON.stringify({ ok: false, message: "余额不足", available: 120, requested: 300 }) }));
  await page.route("**/e2e/api/refunds/batch-approve", (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"批量通过失败"}' }));
  await page.route("**/e2e/api/merchants/**", (route) => route.fulfill({ status: 403, contentType: "application/json", body: '{"error":"没有权限"}' }));
  await page.route("**/e2e/static/img/**", (route) => route.fulfill({ status: 404, body: "" }));
}

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const outDir = resolve(args.find((arg) => !arg.startsWith("--")) ?? "shots");
const dark = args.includes("--dark");
const only = args.find((arg) => arg.startsWith("--only="))?.slice(7).split(",").filter(Boolean) ?? [];
const reportOnly = args.includes("--report-only") || !!process.env.OVERFLOW_REPORT_ONLY;
const suffix = dark ? "-dark" : "";
const extensionPath = join(root, "dist");
const manifestPath = join(extensionPath, "manifest.json");
const { overflowIssues, overflowReport } = await import(pathToFileURL(join(root, "..", "scripts", "overflow-check.ts")).href);
await mkdir(outDir, { recursive: true });

const wanted = (name) => !only.length || only.some((prefix) => name.startsWith(prefix));
let failed = 0;
/** 截一张并检查溢出；strict 为 false 的只报告。 */
async function shoot(page, name, { strict = true, fullPage = false, element = null } = {}) {
  const file = `${name}${suffix}`;
  if (!wanted(name)) return;
  const issues = await overflowIssues(page);
  if (issues.length) {
    console.log(overflowReport(`[${file}]${strict ? "" : "（只报告）"}`, issues));
    if (strict) failed++;
  }
  if (element) await page.locator(element).screenshot({ path: join(outDir, `${file}.png`) });
  else await page.screenshot({ path: join(outDir, `${file}.png`), fullPage });
}

// ---------- 假的 omem：侧边栏会问的几个接口 ----------
const demo = { on: false };
const startedAt = new Date(Date.now() - 12 * 60_000).toISOString();
const context = {
  groups: [
    { id: "url-sources", total: 2, items: [
      { type: "source", id: "s-1", title: "退款列表的错位，窄屏下按钮挤成两行", kind: "image", spaceId: "refund", updatedAt: "2026-11-27T02:00:00Z" },
      { type: "source", id: "s-2", title: "退款管理页 · 字段说明", kind: "web", spaceId: "refund", updatedAt: "2026-11-20T02:00:00Z" }
    ] },
    { id: "site-sources", total: 2, items: [
      { type: "source", id: "s-3", title: "商户权限设置页 · 单笔上限和审批人的关系，以及代理商账号看到的差别", kind: "web", spaceId: "refund", updatedAt: "2026-11-18T02:00:00Z" },
      { type: "source", id: "s-4", title: "批量通过以后抽屉白屏", kind: "note", spaceId: "refund", updatedAt: "2026-11-17T02:00:00Z" }
    ] },
    { id: "wiki", total: 1, items: [{ type: "page", id: "refund/approval", slug: "approval", title: "退款审批流程", spaceId: "refund" }] },
    { id: "related", total: 1, items: [{ type: "memory", id: "m-1", ref: "mem:m-1", title: "代理商账号只能看自己名下商户的退款", spaceId: "refund", snippet: "退款改造 · 记忆" }] },
    { id: "skills", total: 2, items: [
      { type: "skill", name: "approve-small-refund", description: "批准小额退款 · 固定步骤 7 步" },
      { type: "skill", name: "export-weekly-refunds", description: "导出本周退款明细" }
    ] }
  ]
};
const mockApi = createMockApi();
/** 助手浏览器通道的几个接口（shots-act.mjs）：「操作」页那几张用 */
const actApi = createActApi();
/** 整理标签页的两个接口（shots-tabs.mjs）：「让助手整理」那几张用 */
const tabsApi = createTabsApi();
/** 「选择」页「走查」分段的接口（shots-walk.mjs） */
const walkApi = createWalkApi();
/** 观察的六个接口（方案第五节）：登记、列表、改、删、检查、变化；down 为真时整个假 omem 都答 502（“没连上 omem”的截图） */
const watches = { rows: new Map(), down: false };
async function answerWatch(req, res, path) {
  const send = (status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  if (path === "/api/browser/watches") {
    if (req.method === "GET") return send(200, { watches: [...watches.rows.values()] });
    const old = watches.rows.get(body.id);
    watches.rows.set(body.id, { ...old, ...body, ruleId: `rule-${body.id}`, paused: old?.paused ?? false, state: "ok", lastCheckedAt: null, lastChangedAt: null });
    return send(200, { id: body.id, ruleId: `rule-${body.id}` });
  }
  const [, id, sub] = /^\/api\/browser\/watches\/([^/]+)(?:\/(checked|changed))?$/.exec(path) ?? [];
  const row = watches.rows.get(id);
  if (!row) return send(404, { error: "任务不存在" });
  if (req.method === "DELETE") watches.rows.delete(id);
  else if (req.method === "PATCH") Object.assign(row, body);
  else if (sub === "changed") return send(200, { ok: true, eventId: `event-${id}` });
  return send(200, { ok: true });
}
const fake = createHttpServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (watches.down) {
    res.writeHead(502, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: "omem 没有响应" }));
  }
  if (mockApi.handle(req, res)) return;
  if (actApi.handle(req, res)) return;
  if (tabsApi.handle(req, res)) return;
  if (walkApi.handle(req, res)) return;
  if (path.startsWith("/api/browser/watches")) return answerWatch(req, res, path);
  const answers = {
    "/api/me": { id: "owner", name: "小王", writes: null },
    "/api/spaces": [{ id: "refund", name: "退款改造" }, { id: "refund-web", name: "退款前端" }, { id: "personal", name: "个人" }],
    "/api/demos": { current: demo.on ? { id: "d-1", goal: "给商户开通退款权限", spaceId: "refund", startedAt, entries: { pick: 2, recording: 1 } } : null, recent: [] },
    "/api/browser/context": context,
    "/api/clips": { mode: "ask", conversationId: "demo-diag", messageId: "question" },
    "/api/conversations/demo-diag": { messages: [
      { id: "question", role: "user", text: "为什么接口返回 200，退款还是失败了？\n\n## 网页诊断\n\nPOST /api/refunds/check" },
      { id: "reply", role: "assistant", text: "退款校验接口 `POST /api/refunds/check` 返回了 **HTTP 200**，但响应体里写着 `ok: false`。\n\n```json\n{\n  \"message\": \"余额不足\",\n  \"available\": 120,\n  \"requested\": 300\n}\n```\n\n可用余额只有 120 元，低于申请的 300 元。可以用响应头里的 `X-Request-Id: demo-42` 核对这次请求。" }
    ] },
    "/api/listen": [],
    "/api/items": []
  };
  const body = answers[path];
  res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
  res.end(JSON.stringify(body ?? { error: "没有这个接口" }));
});
await new Promise((ok) => fake.listen(0, "127.0.0.1", ok));
const omemUrl = `http://127.0.0.1:${fake.address().port}`;

// e2e 一样临时给构建的 manifest 加上主机权限（相当于本人授权了所有网站：「选择」截图要 <all_urls>）
const originalManifest = await readFile(manifestPath, "utf8");
const manifest = JSON.parse(originalManifest);
manifest.host_permissions = [...new Set([...(manifest.host_permissions ?? []), "http://127.0.0.1/*", "<all_urls>"])];
let scratch, server, browser;
try {
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  // Vite 缓存和扩展资料按进程分开，避免其他工作树的录制或截图影响这次数据。
  scratch = await mkdtemp(join(tmpdir(), "omem-shots-"));
  server = await createServer({ root, configFile: false, cacheDir: join(scratch, "vite"), plugins: [vue()], server: { port: 0, host: "127.0.0.1" }, logLevel: "error" });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
  const profile = join(scratch, "profile");
  browser = await chromium.launchPersistentContext(profile, {
    // 无头模式下只有完整版 chromium（不是 headless shell）能加载扩展。
    headless: true,
    channel: "chromium",
    colorScheme: dark ? "dark" : "light",
    reducedMotion: "reduce",
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, "--no-first-run"]
  });
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const extUrl = (path) => `chrome-extension://${extensionId}/${path}`;

  // ---------- 组件一览 ----------
  {
    const page = await browser.newPage();
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.goto(`${origin}/src/ui-gallery.html?theme=${dark ? "dark" : "light"}`);
    await page.locator(".gallery-box").first().waitFor();
    await page.waitForTimeout(400);
    await shoot(page, "ui-gallery", { fullPage: true });
    for (const name of ["nav-six-320", "nav-six-400", "nav-two-320", "here-consent-320", "here-320", "here-400"]) {
      await shoot(page, `ui-gallery-${name}`, { element: `[data-shot="${name}"]` });
    }
    // 下拉在 320 宽里打开：弹层不超出视口
    await page.setViewportSize({ width: 320, height: 760 });
    await page.getByRole("combobox", { name: "登录态档案" }).click();
    await page.waitForTimeout(150);
    await shoot(page, "ui-gallery-select-320");
    await page.keyboard.press("Escape");
    await page.close();
  }

  // ---------- 页面浮层：假的商家后台上真的选、真的录（浅色网页、深色网页各一组） ----------
  if (["overlay", "simulator"].some((prefix) => !only.length || only.some((item) => item.startsWith(prefix) || prefix.startsWith(item)))) {
    const ext = await browser.newPage();
    await ext.goto(extUrl("popup.html"));
    const page = await browser.newPage();
    await page.setViewportSize({ width: 1280, height: 760 });
    const tabOf = (url) => ext.evaluate(async (target) => (await chrome.tabs.query({})).find((tab) => tab.url === target)?.id ?? -1, url);
    // 「观察这里」要连着 omem：先连上假的 omem（侧边栏那一段会重新设一遍）
    await ext.evaluate(async (url) => {
      await chrome.storage.local.remove("omem.watch.tasks");
      await chrome.storage.local.set({ "omem.connections": [{ id: "c-demo", name: "本机 omem", kind: "local", url, token: "om_demo", space: "refund", createdAt: 1 }], "omem.connection.active": "c-demo" });
    }, omemUrl);
    for (const bg of ["", "dark"]) {
      const tag = bg ? "-darkpage" : "";
      const url = `${origin}/src/overlay-demo.html${bg ? "?bg=dark" : ""}`;
      await page.goto(url);
      await page.locator("#bulk").waitFor();
      const tabId = await tabOf(url);

      // 选择：主元素“审核中”，Shift 加选“批量通过”量距离（稿子 overlay-pick）
      await ext.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id }), tabId);
      await page.bringToFront();
      await page.locator("omem-pick-root .toolbar").waitFor({ state: "visible" });
      await page.click("#tag-2");
      await page.click("#time-2", { modifiers: ["Shift"] });
      // 鼠标停在主元素上：悬停框不画（主元素本身不画盒模型）
      await page.hover("#tag-2");
      await page.waitForTimeout(200);
      await shoot(page, `overlay-pick${tag}`);
      // 悬停另一个元素：盒模型和到主元素的距离
      await page.hover("#query");
      await page.waitForTimeout(150);
      await shoot(page, `overlay-pick-hover${tag}`);
      // 记下：右下角“已记下 #N · 去侧边栏看”
      await page.keyboard.press("Enter");
      await page.locator("omem-pick-root .toast").waitFor({ state: "visible", timeout: 10_000 });
      // 鼠标移到提示上（浮层上不画悬停框）
      await page.hover("omem-pick-root .toast");
      await page.waitForTimeout(200);
      await shoot(page, `overlay-pick-saved${tag}`);
      // 区域
      await page.keyboard.press("r");
      await page.mouse.move(230, 70);
      await page.mouse.down();
      await page.mouse.move(700, 170, { steps: 4 });
      await page.mouse.up();
      await page.waitForTimeout(150);
      await shoot(page, `overlay-pick-region${tag}`);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");

      // 观察这里：选中“待处理”那张卡，点「观察这里」，就地出表单；点一个例子；建好以后右下角的提示
      await ext.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id }), tabId);
      await page.bringToFront();
      await page.locator("omem-pick-root .toolbar").waitFor({ state: "visible" });
      await page.click("#stat-pending");
      await page.locator('omem-pick-root [data-action="watch"]').click();
      const watchForm = page.locator("omem-pick-root .watch-form");
      await watchForm.locator(".wf-preview").waitFor({ timeout: 10_000 }).catch(() => console.log("浮层：观察表单没有等到预览"));
      await watchForm.locator('input[name="label"]').fill("待处理的单数");
      await watchForm.locator('[data-action="example"]', { hasText: "数量变成 0" }).click();
      await page.mouse.move(640, 700);
      await page.waitForTimeout(200);
      await shoot(page, `overlay-watch-form${tag}`);
      await watchForm.locator('[data-action="submit"]').click();
      await page.locator("omem-pick-root .toast").filter({ hasText: "已经开始观察" }).waitFor({ timeout: 10_000 }).catch(() => console.log("浮层：没有等到“已经开始观察”"));
      await page.hover("omem-pick-root .toast");
      await page.waitForTimeout(200);
      await shoot(page, `overlay-watch-saved${tag}`);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      // 页面上的标记：截图时没有侧边栏，临时打开“关着也显示”
      await ext.evaluate(() => chrome.storage.local.set({ "omem.watch.overlay": { always: true } }));
      await page.reload();
      await page.locator("omem-watch-marks .tag").waitFor({ timeout: 10_000 }).catch(() => console.log("浮层：没有等到观察的标记"));
      await page.mouse.move(640, 700);
      await page.waitForTimeout(300);
      await shoot(page, `overlay-watch-marks${tag}`);
      await ext.evaluate(async () => {
        await chrome.storage.local.remove("omem.watch.overlay");
        const listed = await chrome.runtime.sendMessage({ type: "omem-watch:list" });
        for (const task of listed?.tasks ?? []) await chrome.runtime.sendMessage({ type: "omem-watch:delete", id: task.id });
      });

      // 录制：右下角的控制条和细红框；点一下“查询”算一步；控制条上「加标记」，指“待处理”，写一句（稿子 overlay-record）
      await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" }));
      await ext.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-record:start", goal: "看退款管理页", tabId: id }), tabId);
      await page.bringToFront();
      await page.locator("omem-record-root .rec-bar").waitFor({ state: "visible", timeout: 10_000 });
      await page.click("#query");
      await page.locator("omem-record-root .rec-steps").filter({ hasText: "1 步" }).waitFor({ timeout: 10_000 }).catch(() => console.log("浮层：控制条没有等到 1 步"));
      await page.waitForTimeout(2200);
      await shoot(page, `overlay-record${tag}`);
      await page.locator('omem-record-root [data-action="mark"]').click();
      await page.hover("#stat-pending");
      await page.waitForTimeout(150);
      await shoot(page, `overlay-record-point${tag}`);
      await page.click("#stat-pending");
      await page.locator("omem-record-root .mark-pop input").fill("这里看的是待处理的单数");
      await page.waitForTimeout(150);
      await shoot(page, `overlay-record-mark${tag}`);
      await page.locator("omem-record-root .mark-pop input").press("Escape");
      await page.locator('omem-record-root [data-action="stop"]').click();
      await page.locator("omem-record-root .rec-toast").waitFor({ state: "visible", timeout: 5000 }).catch(() => undefined);
      await page.waitForTimeout(150);
      await shoot(page, `overlay-record-stopped${tag}`);
      await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" }));

      // 助手在操作：正在点的元素、观察的那一块、页面顶部的胶囊（演示页自己调同一套画法）
      await page.goto(`${url}${bg ? "&" : "?"}agent=1`);
      await page.locator("omem-agent-demo .callout").waitFor({ state: "visible" });
      await page.waitForTimeout(200);
      await shoot(page, `overlay-agent${tag}`);
      // 顶部胶囊在等你批准时的样子（扩展里由后台按任务状态画，演示页自己调）
      await page.goto(`${url}${bg ? "&" : "?"}agent=1&capsule=pending`);
      await page.locator("omem-agent-capsule .capsule").waitFor({ state: "visible" });
      await page.waitForTimeout(200);
      await shoot(page, `overlay-agent-pending${tag}`);
    }

    // 居中模拟器：1280 和 640 宽
    await page.goto(extUrl(`simulator.html?${new URLSearchParams({ url: `${origin}/e2e/pick-fixture.html`, profile: "iphone-15" })}`));
    await page.getByTestId("simulator-frame").waitFor({ timeout: 10_000 }).catch(() => console.log("模拟器：没有等到画布"));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(800);
    await shoot(page, "simulator");
    await page.setViewportSize({ width: 640, height: 800 });
    await page.waitForTimeout(400);
    await shoot(page, "simulator-640");
    await page.close();
    await ext.close();
  }

  // ---------- 侧边栏 ----------
  const side = await browser.newPage();
  const fixture = await browser.newPage();
  const widths = [320, 400];
  const sideShots = async (name, prepare) => {
    for (const width of widths) {
      await side.setViewportSize({ width, height: 760 });
      await prepare?.();
      await side.waitForTimeout(300);
      await shoot(side, `side-${name.replace("{w}", width)}`);
    }
  };
  /** 让「这一页」查一次：网页切到前面停 3 秒多，后台查完，再把侧边栏切回来（侧边栏自己不算一页）。 */
  const dwell = async (url) => {
    await fixture.goto(url);
    await fixture.bringToFront();
    await fixture.waitForTimeout(3800);
    await side.bringToFront();
    await side.locator("[data-testid=here-counts]").waitFor({ timeout: 8000 }).catch(() => console.log("「这一页」没有等到计数"));
  };

  await side.goto(extUrl("sidepanel.html"));
  await side.evaluate(
    async (url) => {
      await chrome.runtime.sendMessage({ type: "omem-record:discard" }).catch(() => undefined);
      await new Promise((ok) => {
        const request = indexedDB.deleteDatabase("omem-pick");
        request.onsuccess = request.onerror = request.onblocked = () => ok(undefined);
      });
      await chrome.storage.local.set({
        "omem.connections": [{ id: "c-demo", name: "本机 omem", kind: "local", url, token: "om_demo", space: "refund", createdAt: 1 }],
        "omem.connection.active": "c-demo",
        "omem.sidepanel.view": "pick"
      });
    },
    omemUrl
  );
  await side.reload();
  await side.locator(".omem-dot.is-ok").waitFor({ timeout: 10_000 });
  // 「这一页」第一次到一个站点：先在原位问（没同意过不查），截问的样子，再点「这个站点可以」立刻查
  await side.evaluate(() => chrome.storage.local.remove("omem.here.settings"));
  await fixture.goto(`${origin}/e2e/pick-fixture.html`);
  await fixture.bringToFront();
  await fixture.waitForTimeout(800);
  await side.bringToFront();
  await side.getByTestId("here-consent").waitFor({ timeout: 8000 });
  await sideShots("here-consent-{w}");
  await side.getByTestId("here-consent-site").click();
  await side.locator("[data-testid=here-counts]").waitFor({ timeout: 8000 }).catch(() => console.log("「这一页」同意后没有等到计数"));
  await sideShots("here-consent-{w}-allowed");

  // 选择页：空的
  await sideShots("pick-{w}-empty");

  // 选择页：记下两条、写一句引用一条、展开一条；演示中（横幅）
  const tabId = await side.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, `${origin}/e2e/pick-fixture.html`);
  for (const [selector, count] of [["#refund-card", 1], ["#submit", 2]]) {
    await side.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id }), tabId);
    await fixture.bringToFront();
    await fixture.click(selector);
    await fixture.keyboard.press("Enter");
    await side.waitForFunction((n) => document.querySelectorAll(".record-card").length >= n, count, { timeout: 15_000 });
    await fixture.waitForTimeout(400);
    await fixture.keyboard.press("Escape");
  }
  demo.on = true;
  await side.bringToFront();
  await side.reload();
  await side.locator(".demo-bar.is-live").waitFor({ timeout: 10_000 });
  await side.locator(".record-card").first().waitFor();
  await side.getByTestId("pick-composer").click();
  await side.keyboard.type("这两处在窄屏下都错位了 ");
  await side.locator(".record-cite").first().click();
  await side.keyboard.type("帮我看看是不是同一个样式引起的");
  await side.locator(".record-row").nth(1).click();
  await sideShots("pick-{w}");
  // 删除一条：扩展自己的确认框（不是浏览器的 confirm），点「取消」不删
  await sideShots("pick-{w}-confirm", async () => {
    if (!(await side.getByTestId("ui-dialog").count())) await side.getByTestId("pick-remove").click();
    await side.getByTestId("ui-dialog").waitFor();
  });
  await side.getByTestId("ui-dialog-cancel").click();

  // 「这一页」点开
  await sideShots("here-{w}", async () => {
    if (!(await side.getByTestId("here-sheet").count())) await side.getByTestId("here-row").click();
    await side.getByTestId("here-sheet").waitFor();
  });
  await side.keyboard.press("Escape");

  // 「这一页」另一个站点（假 omem 的地址）：问 → 点「这个站点不查」→ 收起成只有地址的一条；截完回到测试页
  await fixture.goto(`${omemUrl}/`);
  await fixture.bringToFront();
  await fixture.waitForTimeout(800);
  await side.bringToFront();
  await side.getByTestId("here-consent").waitFor({ timeout: 8000 });
  await side.getByTestId("here-consent-never").click();
  await side.getByTestId("here-consent").waitFor({ state: "detached" });
  await sideShots("here-consent-{w}-never");
  await side.evaluate(async (url) => {
    const settings = (await chrome.storage.local.get("omem.here.settings"))["omem.here.settings"];
    await chrome.storage.local.set({ "omem.here.settings": { ...settings, excluded: settings.excluded.filter((item) => item !== new URL(url).host) } });
  }, omemUrl);
  await dwell(`${origin}/e2e/pick-fixture.html`);

  // 录制页：没在录
  demo.on = false;
  await side.reload();
  await side.getByTestId("side-tab-record").click();
  await sideShots("record-{w}");

  // 录制页：录制中（在 e2e 的录制测试页上真的填两个框、加一个标记）
  const recordUrl = `${origin}/e2e/record-fixture.html`;
  await fixture.goto(recordUrl);
  const recordTab = await side.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, recordUrl);
  await side.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-record:start", goal: "给商户开通退款权限", tabId: id }), recordTab);
  await fixture.bringToFront();
  await fixture.fill("#merchant", "B-1001");
  await fixture.locator("#merchant").blur();
  await fixture.waitForTimeout(600);
  await fixture.click("#grant");
  await fixture.waitForTimeout(1500);
  await side.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:mark", note: "这里看的是可退金额", element: null }));
  // 停够 3 秒，「这一页」查完再切回侧边栏
  await fixture.waitForTimeout(3800);
  await side.bringToFront();
  await side.locator(".rec-step").first().waitFor({ timeout: 10_000 });
  await sideShots("record-{w}-live");
  await side.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:stop" }));
  await side.waitForTimeout(500);
  await sideShots("record-{w}-stopped");
  // 录制越过上限时，核对控制条、每段范围和失败后重试。沿用同一个假服务和临时录制库。
  if (!only.length || only.some(prefix => prefix.startsWith("side-record-long") || "side-record-long".startsWith(prefix))) {
    const command = op => side.evaluate(({ op, tabId }) => chrome.runtime.sendMessage({
      type: "omem-record:" + op, tabId, note: "核对可退金额", element: null
    }), { op, tabId: recordTab });
    const capture = async (page, name, sizes = [320, 400]) => {
      for (const width of sizes) {
        await page.setViewportSize({ width, height: 840 });
        await page.waitForTimeout(200);
        await shoot(page, `side-record-long-${name}-${width}`);
      }
    };
    await command("resume");
    await fillRecording(side, recordTab, 899);
    await command("mark");
    await side.getByTestId("record-limit").waitFor();
    await fixture.locator("omem-record-root .rec-limit").waitFor();
    await capture(side, "warning");
    await capture(fixture, "bar", [390, 1440]);
    await fillRecording(side, recordTab, 1249);
    await command("mark");
    await command("stop");
    await side.getByTestId("record-part").nth(1).waitFor();
    await capture(side, "preview", [320, 390, 400, 1440]);
    const path = omemUrl + "/api/remote/recordings/import";
    let failedOnce = false;
    await side.route(path, route => {
      const index = route.request().postDataJSON().segment.index;
      if (index === 2 && !failedOnce) {
        failedOnce = true;
        return route.fulfill({ status: 503, json: { error: "服务暂时不可用。" } });
      }
      return route.fulfill({ json: { recording: { id: "rec-example-" + index }, conversationId: null } });
    });
    await side.getByTestId("record-save-parts").click();
    await side.getByText(/第 2 段未确认保存/).waitFor();
    await capture(side, "retry");
    await side.getByTestId("record-save-parts").click();
    await side.getByText(/全部 2 段已保存/).waitFor();
    await capture(side, "saved");
    await side.unroute(path);
  }
  await side.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" }));

  // 录制页：这个窗口没有能录的网页
  await fixture.close();
  await side.reload();
  await side.getByTestId("side-tab-record").click();
  await sideShots("record-{w}-empty");

  // 诊断页：测试页上点一下（同一处异常三次、console.warn、两个失败的接口、一张图 404），展开那条异常，去掉一条
  await side.evaluate(() => chrome.storage.local.set({ "omem.diagnostic.console": true }));
  const diagPage = await browser.newPage();
  await routeDiagnosticFixture(diagPage);
  await diagPage.goto(`${origin}/e2e/diagnostic-page-fixture.html`);
  await diagPage.click("#trigger");
  await diagPage.waitForTimeout(3800);
  await side.bringToFront();
  await side.getByTestId("side-tab-diagnostic").click();
  await side.waitForFunction(() => document.querySelectorAll("[data-testid=diag-item]").length >= 5, undefined, { timeout: 15_000 });
  await side.getByTestId("diag-item").filter({ hasText: "TypeError" }).first().getByTestId("diag-toggle").click();
  await side.getByTestId("diag-item").filter({ hasText: "merchant-logo" }).filter({ hasText: "GET" }).getByTestId("diag-remove").click();
  await side.getByTestId("diag-text").fill("点批量通过以后抽屉白屏");
  await sideShots("diag-{w}", () => side.evaluate(() => (document.querySelector("[data-page=diagnostic] .side-scroll").scrollTop = 0)));
  if (wanted("side-diag-320-request") || wanted("side-diag-400-request") || wanted("side-chat-320") || wanted("side-chat-400")) {
    await diagPage.evaluate(() => fetch("./api/refunds/check", {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"amount":300}'
    }).then(r => r.json()));
    await side.getByTestId("diag-filter").getByRole("radio", { name: /请求/ }).click();
    await side.getByTestId("diag-search").fill("/check");
    await side.getByTestId("diag-item").filter({ hasText: "refunds/check" }).getByTestId("diag-toggle").click();
    await side.getByTestId("diag-only").click();
    await side.getByTestId("diag-text").fill("为什么接口返回 200，退款还是失败了？");
    await sideShots("diag-{w}-request", () => side.evaluate(() => (document.querySelector("[data-page=diagnostic] .side-scroll").scrollTop = 0)));
    await side.getByTestId("diag-ask").click();
    await side.getByTestId("conversation-assistant").waitFor({ timeout: 10_000 });
    await sideShots("chat-{w}");
    await side.getByTestId("conversation-sheet").getByRole("button", { name: "收起（Esc）" }).click();
    await side.getByTestId("conversation-open").locator("..").getByText("清空输入框").click();
  }

  // 诊断页：另一个标签页，没有报错
  const quiet = await browser.newPage();
  await quiet.goto(`${origin}/e2e/diagnostic-fixture.html`);
  await quiet.waitForTimeout(600);
  await side.bringToFront();
  await side.locator(".diag-empty").waitFor({ timeout: 10_000 });
  await sideShots("diag-{w}-empty");
  await side.evaluate(() => chrome.storage.local.remove("omem.diagnostic.console"));
  await quiet.close();
  await diagPage.close();

  // 观察页：空的 → 四条（这一页上两条，一条变过；别的页面一条暂停、一条失效）→ 展开对比 → 失效和没权限 → 没连上 omem
  {
    await side.evaluate(() => chrome.storage.local.remove("omem.watch.tasks"));
    watches.rows.clear();
    const refundUrl = `${origin}/e2e/pick-fixture.html`;
    const otherUrl = `${origin}/e2e/record-fixture.html`;
    const other = await browser.newPage();
    await other.goto(otherUrl);
    const here = await browser.newPage();
    await here.goto(refundUrl);
    await here.waitForTimeout(3800);
    await side.bringToFront();
    await side.reload();
    await side.getByTestId("side-tab-watch").click();
    await side.getByTestId("watch-empty").waitFor({ timeout: 10_000 }).catch(() => console.log("观察页：没有等到空的样子"));
    await sideShots("watch-{w}-empty");

    const ids = await side.evaluate(async ({ refundUrl, otherUrl }) => {
      const tabs = await chrome.tabs.query({});
      const tabOf = (url) => tabs.find((tab) => tab.url === url)?.id;
      const create = async (url, path, name, heading, label, condition, intervalMinutes, whenClosed) => {
        const response = await chrome.runtime.sendMessage({
          type: "omem-watch:create",
          input: { url, tabId: tabOf(url), element: { path, attributes: {}, name, heading }, label, condition, intervalMinutes, whenClosed }
        });
        if (!response?.ok) throw new Error(response?.error ?? "建不了");
        return response.task.id;
      };
      return [
        await create(refundUrl, "#refund-card", "", "", "退款列表 · 待处理", "出现状态是“失败”的行就叫我，顺便说说原因", 20, "open_background"),
        await create(refundUrl, "#submit", "", "", "顶部统计卡 · 今日退款", "今日退款总额超过五万时提醒我", 30, "open_background"),
        await create(otherUrl, "#merchant", "", "", "商户结算账户", "商户 m-20931 的结算账户审核结果出来了就告诉我", 60, "skip"),
        await create(otherUrl, "#grant", "", "", "工单回复", "工单里有新回复就叫我", 20, "open_background")
      ];
    }, { refundUrl, otherUrl }).catch((error) => {
      console.log(`观察页：建任务失败 ${error.message}`);
      return [];
    });
    // 演示数据：第一条十点半变过一次（审核中 → 失败，omem 判断命中、已通知），第三条暂停，第四条连续三次找不到（失效）；
    // 另有一条是另一台浏览器建的（omem 上有、这台浏览器没有），也在观察退款页，上午变过一次、已交给助手
    const changedAt = new Date();
    changedAt.setHours(10, 32, 0, 0);
    const resultAt = new Date(changedAt.getTime() + 40_000).toISOString();
    const elsewhereAt = new Date();
    elsewhereAt.setHours(9, 15, 0, 0);
    const elsewhereRow = {
      id: "elsewhere-1", url: refundUrl, label: "批量通过按钮", locator: { css: "#cancel" }, condition: "「批量通过」按钮变成不能点时提醒我，交给助手查一下原因",
      intervalMinutes: 60, whenClosed: "open_background", baselineText: "", space: "refund", ruleId: "rule-elsewhere-1", paused: false, state: "ok",
      lastCheckedAt: new Date(Date.now() - 8 * 60_000).toISOString(), lastChangedAt: elsewhereAt.toISOString(),
      lastResult: { eventId: "event-demo-9", changedAt: elsewhereAt.toISOString(), at: new Date(elsewhereAt.getTime() + 30_000).toISOString(), status: "processed",
        matched: true, reason: "按钮变灰，可能是额度用完了", notified: false, handedToAssistant: true }
    };
    if (ids[0] && watches.rows.get(ids[0])) {
      watches.rows.get(ids[0]).lastResult = { eventId: "event-demo-1", changedAt: changedAt.toISOString(), at: resultAt, status: "processed", matched: true,
        reason: "r-88117 从审核中变成失败，渠道说余额不足", notified: true, handedToAssistant: false };
    }
    watches.rows.set(elsewhereRow.id, elsewhereRow);
    context.groups.push({ id: "watches", total: 3, items: [
      ...ids.slice(0, 2).map((id) => ({ type: "watch", id, title: watches.rows.get(id)?.label ?? "", label: watches.rows.get(id)?.label ?? "", url: refundUrl, locator: watches.rows.get(id)?.locator,
        condition: watches.rows.get(id)?.condition ?? "", intervalMinutes: 20, state: "ok", paused: false, lastChangedAt: null, spaceId: "refund", ruleId: `rule-${id}` })),
      { type: "watch", id: elsewhereRow.id, title: elsewhereRow.label, label: elsewhereRow.label, url: refundUrl, locator: elsewhereRow.locator, condition: elsewhereRow.condition, intervalMinutes: 60,
        state: "ok", paused: false, lastChangedAt: elsewhereRow.lastChangedAt, spaceId: "refund", ruleId: elsewhereRow.ruleId }
    ] });
    await side.evaluate(async ([first, , third, fourth, changed]) => {
      const at = new Date(changed);
      await chrome.runtime.sendMessage({ type: "omem-watch:pause", id: third, paused: true });
      const { "omem.watch.tasks": tasks = [] } = await chrome.storage.local.get("omem.watch.tasks");
      const now = Date.now();
      for (const task of tasks) {
        task.lastCheckedAt = task.lastAttemptAt = now - 3 * 60_000;
        if (task.id === first) {
          task.lastChangedAt = at.getTime();
          task.lastChange = { at: at.getTime(), url: task.url, oldText: "r-88102 华东一店 ¥ 58.00 审核中 r-88117 华东二店 ¥ 300.00 审核中 退款渠道返回“处理中”", newText: "r-88102 华东一店 ¥ 58.00 审核中 r-88117 华东二店 ¥ 300.00 失败 退款渠道返回“余额不足”", eventId: "event-demo-1" };
        }
        if (task.id === fourth) Object.assign(task, { state: "invalid", missingCount: 3, stateReason: "找不到要观察的元素" });
      }
      await chrome.storage.local.set({ "omem.watch.tasks": tasks });
      // 读回 omem 的处理结果和别处的任务（和收到 browser-watch 事件时一样）
      await chrome.runtime.sendMessage({ type: "omem-watch:sync" });
      // 「这一页」重新查一次（前面的截图查过这一页，那时还没有观察组）
      await chrome.storage.session.remove("omem.here.cache");
    }, [...ids, changedAt.getTime()]);
    await side.reload();
    await here.bringToFront();
    await here.waitForTimeout(3800);
    await side.bringToFront();
    await side.reload();
    await side.getByTestId("side-tab-watch").click();
    await side.getByTestId("watch-item").first().waitFor({ timeout: 10_000 }).catch(() => console.log("观察页：没有等到任务"));
    await sideShots("watch-{w}", () => side.evaluate(() => (document.querySelector("[data-page=watch] .side-scroll").scrollTop = 0)));
    await sideShots("watch-{w}-diff", async () => {
      const toggle = side.getByTestId("watch-diff-toggle").first();
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    });
    // 别的浏览器建的那条：当前页就是它登记的那一页，可以按 omem 给的定位「在页面上标出来」；页面上闪的虚线框也截一张
    await sideShots("watch-{w}-elsewhere", () => side.locator('[data-watch-id="elsewhere-1"]').scrollIntoViewIfNeeded().catch(() => undefined));
    await here.bringToFront();
    await side.locator('[data-watch-id="elsewhere-1"]').getByTestId("watch-mark").click().catch(() => console.log("观察页：没有「在页面上标出来」"));
    await here.waitForTimeout(300);
    await shoot(here, "watch-elsewhere-marked");
    await side.bringToFront();
    await sideShots("here-watch-{w}", async () => {
      if (!(await side.getByTestId("here-sheet").count())) await side.getByTestId("here-row").click();
      await side.getByTestId("here-sheet").waitFor();
      // 观察这一页的在单子最后：滚到底
      await side.evaluate(() => {
        const sheet = document.querySelector("[data-testid=here-sheet]");
        sheet.scrollTop = sheet.scrollHeight;
      });
    });
    await side.keyboard.press("Escape");

    // 变了以后的几种说法：第一条的规则停了（没有规则处理），第二条刚变、omem 还在判断，别处那条没命中（带理由）
    {
      const first = watches.rows.get(ids[0]);
      if (first) Object.assign(first, { state: "rule_stopped", lastResult: { ...first.lastResult, status: "no_rule", matched: null, reason: "没有规则处理", notified: false } });
      elsewhereRow.lastResult = { ...elsewhereRow.lastResult, matched: false, reason: "按钮还能点，只是文字从“批量通过”换成了“全部通过”", handedToAssistant: false };
      await side.evaluate(async ([second, at]) => {
        const { "omem.watch.tasks": tasks = [] } = await chrome.storage.local.get("omem.watch.tasks");
        for (const task of tasks) {
          if (task.id !== second) continue;
          task.lastChangedAt = at;
          task.lastChange = { at, url: task.url, oldText: "今日退款 ¥ 48,210.00", newText: "今日退款 ¥ 51,960.00", eventId: "event-demo-2" };
        }
        await chrome.storage.local.set({ "omem.watch.tasks": tasks });
        await chrome.runtime.sendMessage({ type: "omem-watch:sync" });
      }, [ids[1], Date.now() - 60_000]);
      await side.reload();
      await side.getByTestId("side-tab-watch").click();
      await side.getByTestId("watch-verdict").first().waitFor({ timeout: 10_000 }).catch(() => console.log("观察页：没有等到处理结果"));
      await sideShots("watch-{w}-verdicts", async () => {
        const toggle = side.locator('[data-watch-id="elsewhere-1"]');
        await toggle.scrollIntoViewIfNeeded().catch(() => undefined);
      });
    }

    // 失效和没权限：第二条换成没权限（站点没授权时后台写的状态）
    await side.evaluate(async ([, second]) => {
      const { "omem.watch.tasks": tasks = [] } = await chrome.storage.local.get("omem.watch.tasks");
      for (const task of tasks) if (task.id === second) Object.assign(task, { state: "no_permission", stateReason: "请先授权这个站点" });
      await chrome.storage.local.set({ "omem.watch.tasks": tasks });
    }, ids);
    await side.reload();
    await side.getByTestId("side-tab-watch").click();
    await side.locator('[data-state="no_permission"]').waitFor({ timeout: 10_000 }).catch(() => console.log("观察页：没有等到没权限"));
    await sideShots("watch-{w}-attention");

    // 没连上 omem：假 omem 不答了，立刻看一次让后台发现
    watches.down = true;
    await side.evaluate(async (list) => {
      for (const id of list) await chrome.runtime.sendMessage({ type: "omem-watch:check", id });
    }, ids.slice(0, 1));
    await side.reload();
    await side.getByTestId("side-tab-watch").click();
    await side.getByTestId("watch-offline").waitFor({ timeout: 10_000 }).catch(() => console.log("观察页：没有等到没连上"));
    await sideShots("watch-{w}-offline");
    watches.down = false;
    await side.evaluate(async (list) => {
      for (const id of list) await chrome.runtime.sendMessage({ type: "omem-watch:delete", id }).catch(() => undefined);
      await chrome.storage.local.remove("omem.watch.tasks");
      await chrome.storage.session.remove("omem.watch.elsewhere");
    }, ids);
    watches.rows.clear();
    context.groups = context.groups.filter((group) => group.id !== "watches");
    await here.close();
    await other.close();
  }
  await side.close();

  // ---------- Mock：侧边栏、DevTools 面板、popup、管理页（shots-mock.mjs） ----------
  await shootMock({ browser, extUrl, shoot, wanted, omemUrl, api: mockApi });

  // ---------- 「操作」：侧边栏各状态、横幅、popup 的胶囊（shots-act.mjs） ----------
  await shootAct({ browser, extUrl, shoot, wanted, omemUrl, api: actApi });

  // ---------- 「选择」页的「走查」：还没走查、走查中、结果、忽略、出错，页面上的标记（shots-walk.mjs） ----------
  await shootWalk({ browser, extUrl, shoot, wanted, omemUrl, origin, api: walkApi });

  // ---------- 登录态的两样设定、现在是谁、切换后的提示（shots-login.mjs） ----------
  await shootLogin({ browser, extUrl, shoot, wanted });

  // ---------- 整理标签页：侧边栏「标签页」、popup 的入口、管理页（shots-tabs.mjs，另起一个浏览器） ----------
  await shootTabs({ extensionPath, manifestPath, profile, dark, shoot, wanted, omemUrl, api: tabsApi, widths });

  // ---------- 管理页：1440 和 390，各分类（整页） ----------
  {
    const page = await browser.newPage();
    await page.goto(extUrl("options.html"));
    await page.evaluate(() =>
      chrome.storage.local.set({
        "omem.assistant.sites": ["*.example.test", "admin.example.test:8080"],
        "omem.here.settings": { background: false, excluded: ["*.internal.example.test"], skipSearch: true, allowAll: false, allowed: ["shop.example.com", "*.example.test"] }
      })
    );
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width > 400 ? 900 : 844 });
      for (const category of ["connections", "sites", "page", "other"]) {
        await page.goto(extUrl(`options.html#${category}`));
        await page.reload();
        await page.locator(".adm-card").first().waitFor();
        if (category === "connections") await page.locator(".adm-conn-status").filter({ hasText: "已连上" }).waitFor({ timeout: 10_000 }).catch(() => console.log("管理页没有等到连上"));
        if (category === "sites") {
          await page.getByTestId("admin-sites-input").fill("https://finance.example.test/admin");
          await page.getByTestId("admin-sites-add").click();
        }
        await page.waitForTimeout(300);
        await shoot(page, `admin-${category}-${width}`, { fullPage: true });
        // 连接表单上的披露：点开明细再截一张；「这一页」打开“所有网站都查”再截一张（同意过的站点置灰）
        if (category === "connections") {
          await page.getByTestId("connection-disclosure").getByRole("button", { name: "具体会发什么" }).click();
          await page.getByTestId("connection-disclosure-detail").waitFor();
          await shoot(page, `admin-connections-${width}-disclosure`, { fullPage: true });
        }
        if (category === "page") {
          await page.getByTestId("admin-here-allow-all").click();
          await page.locator("[data-testid=admin-here-allowed].is-disabled").waitFor();
          await shoot(page, `admin-page-${width}-allow-all`, { fullPage: true });
          await page.getByTestId("admin-here-allow-all").click();
        }
      }
    }
    await page.evaluate(() => chrome.storage.local.remove(["omem.assistant.sites", "omem.here.settings"]));
    await page.close();
  }

  // ---------- popup（360 宽） ----------
  // popup 在普通标签页里打开时，“当前标签页”就是它自己。截图时把 tabs.query 的 active+currentWindow 指到测试页上
  // （只在这个脚本里，addInitScript 在扩展页面的脚本之前跑），这样截到的是“这一页”有内容的样子。
  {
    const diagUrl = `${origin}/e2e/diagnostic-fixture.html`;
    const page = await browser.newPage();
    const target = await browser.newPage();
    await target.goto(diagUrl);
    await target.click("#trigger");
    await page.addInitScript((url) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (info) => (info?.active && info?.currentWindow ? query({ url }) : query(info));
    }, diagUrl);
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto(extUrl("popup.html"));
    // 演示数据：这个站点的三份登录态档案（第二份在用）、「这一页」查过的结果（Mock 那一行带集和场景的样子见 popup-mock）
    await page.evaluate(
      async ({ url, context }) => {
        const now = Date.now();
        const profile = (id, name, enabled) => ({ id, name, enabled, matchPatterns: ["http://127.0.0.1:*/*"], controls: { cookie: true, webStorage: true }, applyMode: "patch-only", cookieJar: [], storageByScope: {}, createdAt: now, updatedAt: now });
        await chrome.storage.local.set({
          "omem.userStateProfiles": [profile("p-a", "测试账号 A", false), profile("p-b", "测试账号 B · 代理商", true), profile("p-c", "平台运营（只读）", false)],
          "omem.activeUserStateProfileId": "p-b"
        });
        await chrome.storage.session.set({ "omem.here.cache": [{ key: `c-demo ${new URL(url).href}`, at: now, result: context }] });
      },
      { url: diagUrl, context }
    );
    await page.waitForFunction(async () => (await chrome.runtime.sendMessage({ type: "omem-diag:summary", tabId: (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id }))?.summary?.errorCount > 0, null, { timeout: 10_000 }).catch(() => console.log("popup：诊断没有等到报错"));
    // 这一页上观察着一块：popup 里的“观察 1”
    await page.evaluate(async (url) => {
      const tab = (await chrome.tabs.query({})).find((item) => item.url === url);
      const response = await chrome.runtime.sendMessage({ type: "omem-watch:create", input: { url, tabId: tab?.id, element: { path: "#trigger", attributes: {}, name: "", heading: "" }, label: "批量通过", condition: "按钮变成不能点时提醒我", intervalMinutes: 20, whenClosed: "skip" } });
      if (!response?.ok) console.warn(response?.error);
    }, diagUrl);
    await page.reload();
    await page.locator(".pop-conn .ui-dot.is-ok").waitFor({ timeout: 10_000 }).catch(() => console.log("popup：没有连上假的 omem"));
    await page.getByTestId("popup-diag").waitFor({ timeout: 5000 }).catch(() => console.log("popup：没有报错角标"));
    await page.getByTestId("popup-watch").waitFor({ timeout: 5000 }).catch(() => console.log("popup：没有“观察”角标"));
    await page.waitForTimeout(300);
    await shoot(page, "popup", { element: ".popup" });
    await page.evaluate(async () => {
      const listed = await chrome.runtime.sendMessage({ type: "omem-watch:list" });
      for (const task of listed?.tasks ?? []) await chrome.runtime.sendMessage({ type: "omem-watch:delete", id: task.id });
    });

    // 切换登录态以后：提示“已经打开的页面要刷新”
    await page.getByTestId("popup-login-select").click();
    await page.getByRole("option", { name: /测试账号 A/ }).click();
    await page.getByTestId("popup-login-reload").waitFor({ timeout: 10_000 }).catch(() => console.log("popup：切换登录态没有出提示"));
    await page.waitForTimeout(200);
    await shoot(page, "popup-login-switched", { element: ".popup" });
    await page.evaluate(() => chrome.runtime.sendMessage({ type: "omem-user-state:disable-profile" }));

    // 没连上 omem、正在录制
    const targetId = await page.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, diagUrl);
    await page.evaluate(async (id) => {
      await chrome.storage.local.set({ "omem.connections": [{ id: "c-off", name: "本机 omem", kind: "local", url: "http://127.0.0.1:9", token: "om_demo", createdAt: 1 }], "omem.connection.active": "c-off" });
      await chrome.runtime.sendMessage({ type: "omem-record:start", goal: "", tabId: id });
    }, targetId);
    await page.reload();
    await page.getByTestId("popup-recording").waitFor({ timeout: 10_000 }).catch(() => console.log("popup：没有等到录制中"));
    await page.locator(".pop-conn .ui-dot.is-danger").waitFor({ timeout: 10_000 }).catch(() => undefined);
    await page.waitForTimeout(1200);
    await shoot(page, "popup-offline", { element: ".popup" });
    await page.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: "omem-record:discard" });
      await chrome.storage.local.remove(["omem.userStateProfiles", "omem.activeUserStateProfileId"]);
    });
    await target.close();
    await page.close();
  }

  // ---------- DevTools 面板（1280×600，e2e 的 harness 模拟 DevTools API 和 storage） ----------
  {
    const page = await browser.newPage();
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto(`${origin}/e2e/panel-network-harness.html`);
    await page.getByTestId("panel-tab-network").waitFor();
    // 网络页：几条请求（一条 500），点开第一条看响应
    for (const [method, url, body] of [
      ["GET", "https://shop.example.test/api/refunds?status=pending&page=2", JSON.stringify({ list: [{ id: "r-88102", amount: 58, status: "pending" }, { id: "r-88117", amount: 300, status: "pending" }, { id: "r-88131", amount: 128.5, status: "failed", failReason: "余额不足" }], total: 3 })],
      ["POST", "https://shop.example.test/api/refunds/batch-approve", JSON.stringify({ ok: false, message: "余额不足" })],
      ["GET", "https://shop.example.test/api/merchants/m-20931/settlement-accounts?include=bank,limits", JSON.stringify({ accounts: [] })],
      ["GET", "https://shop.example.test/api/me", JSON.stringify({ data: { user: { name: "测试账号B" } } })],
      ["GET", "https://shop.example.test/static/js/refund.8c1d2e.js", "console.log(1)"],
      ["GET", "https://shop.example.test/api/refunds/summary", JSON.stringify({ pending: 3 })]
    ]) {
      await page.evaluate(([m, u, b]) => window.__omemHarness.emitRequest({ method: m, url: u, responseBody: b }), [method, url, body]);
    }
    await page.getByTestId("request-row").first().click();
    await page.getByTestId("detail-tab-response").click();
    await page.getByTestId("response-json-tree").waitFor();
    await page.waitForTimeout(300);
    await shoot(page, "panel-network");

    // 网络页：更多、筛选方案展开，存一个方案
    await page.getByTestId("panel-filter").fill("url:/api/refunds method:GET");
    await page.getByTestId("panel-presets").click();
    await page.getByTestId("panel-save-preset").click();
    await page.getByTestId("save-preset-name").fill("退款接口");
    await shoot(page, "panel-network-save");
    await page.getByTestId("save-preset-confirm").click();
    await page.getByTestId("panel-more").click();
    await page.waitForTimeout(200);
    await shoot(page, "panel-network-more");
    await page.getByTestId("panel-more").click();
    await page.getByTestId("panel-presets").click();
    await page.getByTestId("panel-filter").fill("");

    // 添加筛选条件的对话框，下拉打开
    await page.getByRole("button", { name: "添加筛选条件" }).click();
    await page.getByRole("combobox", { name: "字段" }).click();
    await page.waitForTimeout(150);
    await shoot(page, "panel-network-builder");
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "添加筛选条件" }).getByRole("button", { name: "取消" }).click();

    // 登录态：空的，再放三份档案（第二份在用、存了几样）
    await page.getByTestId("panel-tab-user-state").click();
    await page.waitForTimeout(200);
    await shoot(page, "panel-login-empty");
    await page.evaluate(() => {
      const now = Date.now();
      const day = 86_400_000;
      const scope = { origin: "https://shop.example.test", topLevelSite: "https://example.test", frameUrl: "https://shop.example.test/admin" };
      const cookie = (name, length, httpOnly = false) => ({ name, value: "x".repeat(length), domain: ".example.test", path: "/", secure: true, httpOnly });
      const profile = (id, name, patterns, enabled, updatedAt, cookies, local) => ({
        id, name, enabled, matchPatterns: patterns, controls: { cookie: true, webStorage: !!local }, applyMode: "patch-only",
        cookieJar: cookies, storageByScope: local ? { s: { scope, localStorage: local, sessionStorageByTab: {} } } : {}, createdAt: updatedAt, updatedAt
      });
      return chrome.storage.local.set({
        "omem.userStateProfiles": [
          profile("p-a", "测试账号 A", ["*.example.test"], false, now - 3 * day, [cookie("session_id", 64, true)], null),
          profile("p-b", "测试账号 B", ["*.example.test", "https://sso.example.test/*"], true, now - day, [cookie("session_id", 64, true), cookie("csrf_token", 32), cookie("_ga", 26)], { "auth.accessToken": "y".repeat(412), "refund.table.columns": "z".repeat(188) }),
          profile("p-c", "平台运营（只读，查账专用，不要在上面点批准）", ["*.example.test"], false, now - 9 * day, [cookie("session_id", 64, true)], null),
          profile("p-d", "小王自己", ["https://console.example.test/*"], false, now - day, [], null)
        ],
        "omem.activeUserStateProfileId": "p-b"
      });
    });
    await page.getByTestId("user-state-keys").waitFor({ timeout: 5000 }).catch(() => console.log("登录态：没有等到存了什么"));
    await page.waitForTimeout(200);
    await shoot(page, "panel-login");

    await page.getByTestId("panel-tab-device-emulation").click();
    await page.waitForTimeout(300);
    await shoot(page, "panel-device");
    await page.locator(".device-advanced summary").click();
    await page.locator(".device-advanced").scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await shoot(page, "panel-device-advanced");

    await page.getByTestId("panel-tab-resource-search").click();
    await page.waitForTimeout(300);
    await shoot(page, "panel-resource");

    // 窄的面板（DevTools 停在右边）：导航收成图标
    await page.setViewportSize({ width: 560, height: 700 });
    await page.getByTestId("panel-tab-user-state").click();
    await page.waitForTimeout(200);
    await shoot(page, "panel-login-560");
    await page.getByTestId("panel-tab-network").click();
    await page.waitForTimeout(200);
    await shoot(page, "panel-network-560");
    await page.close();
  }

  // ---------- 诊断页：站点没授权（另起一个浏览器，只给 omem 的地址授权） ----------
  if (wanted("side-diag-320-ungranted") || wanted("side-diag-400-ungranted")) {
    const limited = JSON.parse(originalManifest);
    limited.host_permissions = ["http://127.0.0.1/*"];
    await writeFile(manifestPath, `${JSON.stringify(limited, null, 2)}\n`);
    const profile2 = `${profile}-ungranted`;
    const browser2 = await chromium.launchPersistentContext(profile2, {
      headless: true,
      channel: "chromium",
      colorScheme: dark ? "dark" : "light",
      reducedMotion: "reduce",
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, "--no-first-run"]
    });
    try {
      const worker2 = browser2.serviceWorkers()[0] ?? (await browser2.waitForEvent("serviceworker"));
      const id2 = new URL(worker2.url()).host;
      const side2 = await browser2.newPage();
      await side2.goto(`chrome-extension://${id2}/sidepanel.html`);
      await side2.evaluate(
        async (url) =>
          chrome.storage.local.set({
            "omem.connections": [{ id: "c-demo", name: "本机 omem", kind: "local", url, token: "om_demo", space: "refund", createdAt: 1 }],
            "omem.connection.active": "c-demo",
            "omem.sidepanel.view": "diagnostic"
          }),
        omemUrl
      );
      const page2 = await browser2.newPage();
      await page2.goto(`${origin.replace("127.0.0.1", "localhost")}/e2e/diagnostic-fixture.html`);
      await page2.waitForTimeout(500);
      await side2.bringToFront();
      await side2.reload();
      await side2.getByTestId("diag-grant").waitFor({ timeout: 10_000 }).catch(() => console.log("没授权的诊断页没有出现授权提示"));
      for (const width of widths) {
        await side2.setViewportSize({ width, height: 760 });
        await side2.waitForTimeout(300);
        await shoot(side2, `side-diag-${width}-ungranted`);
      }
    } finally {
      await browser2.close();
      await rm(profile2, { recursive: true, force: true }).catch(() => undefined);
    }
  }
} finally {
  // 依赖或浏览器启动失败时，也不能把测试权限留在待加载的扩展里。
  await Promise.allSettled([browser?.close(), server?.close()]);
  fake.close();
  await writeFile(manifestPath, originalManifest);
  if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
}

console.log(`截图已写入 ${outDir}`);
if (failed) {
  console.log(`${failed} 张有溢出${reportOnly ? "（--report-only：不算失败）" : ""}`);
  if (!reportOnly) process.exitCode = 1;
} else console.log("都没有溢出");
