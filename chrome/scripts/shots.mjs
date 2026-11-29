// 改界面后截图并检查溢出：侧边栏（加载真实构建，320 和 400 宽，几种状态）、组件一览（src/ui-gallery.html）、
// popup 和 DevTools 面板（e2e harness 模拟 DevTools API）。
// 用法：pnpm run build && node scripts/shots.mjs <输出目录> [--dark] [--only=名字前缀,…] [--report-only]
//
// 溢出检查用仓库的 scripts/overflow-check.ts（和网页的 scripts/screens.ts 同一套规则）：列出超出视口、伸出自己的框、
// 被裁掉又不是省略号的元素。侧边栏和组件一览有问题就失败（退出码 1）；--report-only 或 OVERFLOW_REPORT_ONLY=1 只报告。
// popup 和 DevTools 面板还没搬到 shared/ui（设计说明第 9 节第 2 步），它们的问题只报告、不算失败。
//
// 侧边栏的数据：起一个假的 omem（只回答侧边栏会问的几个接口，演示数据是虚构的「示例商城 · 退款改造」），
// 在 e2e 的测试页上真的选两个元素、真的录一段，所以截到的是真实的组件和状态。
// 侧边栏在这里是一个普通标签页：后台的「这一页」不把它自己当成一页，显示的是它前一个网页的（context-service.ts）。
import { createServer as createHttpServer } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vue from "@vitejs/plugin-vue";
import { chromium } from "playwright";
import { createServer } from "vite";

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
const fake = createHttpServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  const answers = {
    "/api/me": { id: "owner", name: "小王", writes: null },
    "/api/spaces": [{ id: "refund", name: "退款改造" }, { id: "personal", name: "个人" }],
    "/api/demos": { current: demo.on ? { id: "d-1", goal: "给商户开通退款权限", spaceId: "refund", startedAt, entries: { pick: 2, recording: 1 } } : null, recent: [] },
    "/api/browser/context": context,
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
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const server = await createServer({ root, configFile: false, plugins: [vue()], server: { port: 0, host: "127.0.0.1" }, logLevel: "error" });
await server.listen();
const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
const profile = join(root, "node_modules", ".cache", `shots-${process.pid}`);
const browser = await chromium.launchPersistentContext(profile, {
  // 无头模式下只有完整版 chromium（不是 headless shell）能加载扩展。
  headless: true,
  channel: "chromium",
  colorScheme: dark ? "dark" : "light",
  reducedMotion: "reduce",
  args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, "--no-first-run"]
});

try {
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
    for (const name of ["nav-six-320", "nav-six-400", "nav-two-320", "here-320", "here-400"]) {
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
  await dwell(`${origin}/e2e/pick-fixture.html`);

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

  // 「这一页」点开
  await sideShots("here-{w}", async () => {
    if (!(await side.getByTestId("here-sheet").count())) await side.getByTestId("here-row").click();
    await side.getByTestId("here-sheet").waitFor();
  });
  await side.keyboard.press("Escape");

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
  await side.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" }));

  // 录制页：这个窗口没有能录的网页
  await fixture.close();
  await side.reload();
  await side.getByTestId("side-tab-record").click();
  await sideShots("record-{w}-empty");
  await side.close();

  // ---------- popup 和 DevTools 面板（还没搬到 shared/ui：只报告） ----------
  {
    const page = await browser.newPage();
    await page.setViewportSize({ width: 380, height: 600 });
    await page.goto(extUrl("popup.html"));
    await page.waitForTimeout(600);
    await shoot(page, "popup", { strict: false, fullPage: true });
    await page.close();
  }
  {
    const page = await browser.newPage();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`${origin}/e2e/panel-network-harness.html`);
    await page.waitForTimeout(800);
    for (const [method, url, body] of [
      ["GET", "https://shop.example.com/api/orders?page=1", JSON.stringify({ data: { items: [{ id: 1, amount: 12.5 }] }, ok: true })],
      ["POST", "https://shop.example.com/api/refund/apply", JSON.stringify({ ok: false, message: "余额不足" })],
      ["GET", "https://shop.example.com/static/app.js", "console.log(1)"],
      ["GET", "https://shop.example.com/api/user/profile", JSON.stringify({ name: "小王" })]
    ]) {
      await page.evaluate(([m, u, b]) => window.__omemHarness.emitRequest({ method: m, url: u, responseBody: b }), [method, url, body]);
    }
    await page.waitForTimeout(300);
    await shoot(page, "panel", { strict: false });
    const row = page.getByTestId("request-row").first();
    if (await row.count()) {
      await row.click();
      await page.waitForTimeout(300);
      await shoot(page, "panel-detail", { strict: false });
    }
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
  fake.close();
  await writeFile(manifestPath, originalManifest);
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
}

console.log(`截图已写入 ${outDir}`);
if (failed) {
  console.log(`${failed} 张有溢出${reportOnly ? "（--report-only：不算失败）" : ""}`);
  if (!reportOnly) process.exitCode = 1;
} else console.log("侧边栏和组件一览没有溢出");
