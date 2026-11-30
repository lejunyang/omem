import { createServer, type Server } from "node:http";
import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";

// 侧边栏「这一页」的 e2e：真实扩展、真实后台服务（background/context-service.ts），omem 换成一个只回答几个接口的假服务，
// 记下扩展发来的查询。另起两个只回一页 HTML 的小服务当“别的站点”（端口不同就是不同的站点，不依赖 localhost 解析到哪）。
// 一、同意和查询：侧边栏开着、切到测试页 → 没同意过，在「这一页」的位置问，不查 → 点「这个站点可以」立刻查（不再等 3 秒），
//    带去掉追踪参数的地址、标题 → 显示计数 → 点开单子，链接指向 omem 网页 → Esc 收起、焦点回到那一行 → 同站点换页不再问，
//    回到同一页不再查（15 分钟缓存）→ 另一个站点再问 → 「所有网站都可以」→ 第三个站点不问，停留 3 秒后照查。
// 二、这个站点不查：问 → 点「这个站点不查」→ 站点进排除名单、询问收起成只有地址的那一条、不查，同站点换页也不再问。

export interface HereScenarioResult {
  /** 没同意之前停够 3 秒也没查 */
  queriedBeforeConsent: boolean;
  /** 询问上写的站点 */
  askedSite: string;
  /** 点了「这个站点可以」到出计数用了多久（应短于 3 秒的停留） */
  consentToCountsMs: number;
  allowedAfterSite: unknown;
  queries: Array<{ url: string; title?: string; heading?: string }>;
  counts: string;
  links: string[];
  sheetClosedByEscape: boolean;
  focusBack: boolean;
  /** 同站点换了一页：还问不问 */
  askedOnSameSite: boolean;
  queriesAfterRevisit: number;
  /** 第二个站点：问了没有、问的是哪个站点 */
  askedOtherSite: string;
  /** 点了「所有网站都可以」以后 */
  allowAllAfter: unknown;
  /** 第三个站点：不问，照查 */
  askedThirdSite: boolean;
  thirdQueried: boolean;
  /** 扩展自己的页面（不是网页）：只显示地址，没有计数 */
  extensionPageCounts: number;
}

export interface HereNeverScenarioResult {
  askedSite: string;
  excludedAfter: unknown;
  allowedAfter: unknown;
  /** 点了以后：询问还在不在、那一条是不是只有地址 */
  consentGone: boolean;
  rowCounts: number;
  queries: number;
  /** 同站点换一页：还问不问 */
  askedAgain: boolean;
}

type CommandContext = { context: BrowserContext };

const answer = {
  groups: [
    { id: "url-sources", total: 1, items: [{ type: "source", id: "s-1", ref: "src:s-1", title: "退款操作说明", kind: "web", spaceId: "project-a", updatedAt: "2026-11-29T00:00:00Z" }] },
    { id: "site-sources", total: 2, items: [{ type: "source", id: "s-2", ref: "src:s-2", title: "订单说明", kind: "note", spaceId: "project-a", updatedAt: "2026-11-28T00:00:00Z" }] },
    { id: "wiki", total: 1, items: [{ type: "page", id: "project-a/refund/guide", slug: "refund/guide", title: "退款指南", spaceId: "project-a" }] },
    { id: "watches", total: 1, items: [{ type: "watch", id: "w-1", title: "订单状态", state: "ok", paused: false, ruleId: "rule-w-1" }] },
    { id: "skills", total: 1, items: [{ type: "skill", name: "refund-guide", description: "查询订单并核对退款状态。" }] }
  ]
};

const listen = async (server: Server) => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
};

/** 一个只回一页 HTML 的“别的站点” */
async function startSite(title: string): Promise<{ url: string; close(): void }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>${title}</title><h1>${title}</h1>`);
  });
  return { url: await listen(server), close: () => server.close() };
}

/** 假 omem、连接、清掉「这一页」的设置和缓存，打开 320 宽的侧边栏等它连上；返回发来的查询 */
async function prepare(context: BrowserContext) {
  const queries: HereScenarioResult["queries"] = [];
  const omem = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (path === "/api/browser/context") queries.push(JSON.parse(body));
      const answers: Record<string, unknown> = {
        "/api/me": { id: "owner", name: "小王", writes: null },
        "/api/spaces": [{ id: "project-a", name: "项目 A" }],
        "/api/demos": { current: null, recent: [] },
        "/api/browser/context": answer
      };
      res.writeHead(path in answers ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(answers[path] ?? {}));
    });
  });
  const omemUrl = await listen(omem);
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const side = await context.newPage();
  const page = await context.newPage();
  await side.setViewportSize({ width: 320, height: 760 });
  await side.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await side.evaluate(
    async (url) => {
      await chrome.storage.session.remove("omem.here.cache");
      await chrome.storage.local.remove("omem.here.settings");
      await chrome.storage.local.set({
        "omem.connections": [{ id: "c-here", name: "本机", kind: "local", url, token: "om_test", createdAt: 1 }],
        "omem.connection.active": "c-here"
      });
    },
    omemUrl
  );
  await side.reload();
  await side.locator(".omem-dot.is-ok").waitFor({ timeout: 10_000 });
  return { queries, omem, extensionId, side, page };
}

const hereSettings = (side: Page) => side.evaluate(async () => (await chrome.storage.local.get("omem.here.settings"))["omem.here.settings"] as { allowed?: string[]; excluded?: string[]; allowAll?: boolean } | undefined);

/** 切到一页、停够 3 秒，回到侧边栏 */
async function visit(page: Page, side: Page, url: string, wait = 3500): Promise<void> {
  await page.goto(url);
  await page.bringToFront();
  await page.waitForTimeout(wait);
  await side.bringToFront();
}

const askedSite = async (side: Page) => ((await side.getByTestId("here-consent").count()) ? ((await side.locator("[data-testid=here-consent] .here-ask-q b").textContent()) ?? "") : "");

const runHereScenario: BrowserCommand<[string], HereScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
  const { queries, omem, extensionId, side, page } = await prepare(context);
  const siteB = await startSite("另一个站点");
  const siteC = await startSite("第三个站点");
  try {
    // 切到测试页：地址带追踪参数和一个片段；没同意过，停够 3 秒也不查，在「这一页」的位置问
    await visit(page, side, `${origin}/e2e/pick-fixture.html?utm_source=mail&from=share#top`, 4000);
    await side.getByTestId("here-consent").waitFor({ timeout: 10_000 });
    const queriedBeforeConsent = queries.length > 0;
    const asked = await askedSite(side);

    // 「这个站点可以」：写进同意名单，立刻查
    const clicked = Date.now();
    await side.getByTestId("here-consent-site").click();
    await side.getByTestId("here-counts").waitFor({ timeout: 10_000 });
    const consentToCountsMs = Date.now() - clicked;
    const allowedAfterSite = (await hereSettings(side))?.allowed;
    // 几段计数之间只有间距、没有空格：逐段取再拼
    const counts = (await side.locator("[data-testid=here-counts] > span").allTextContents()).map((text) => text.replace(/\s+/g, " ").trim()).join(" ");

    await side.getByTestId("here-row").click();
    await side.getByTestId("here-sheet").waitFor();
    const links = await side.locator("[data-testid=here-sheet] a").evaluateAll((items) => items.map((a) => (a as HTMLAnchorElement).href));
    await side.keyboard.press("Escape");
    await side.getByTestId("here-sheet").waitFor({ state: "detached" });
    const sheetClosedByEscape = true;
    const focusBack = await side.evaluate(() => document.activeElement?.getAttribute("data-testid") === "here-row");

    // 同站点换一页：不再问；再回来：15 分钟内同一个规范化地址不再查
    await visit(page, side, `${origin}/e2e/record-fixture.html`, 800);
    const askedOnSameSite = (await side.getByTestId("here-consent").count()) > 0;
    await visit(page, side, `${origin}/e2e/pick-fixture.html`);
    const queriesAfterRevisit = queries.filter((q) => q.url.includes("pick-fixture")).length;

    // 另一个站点：再问；点「所有网站都可以」
    await visit(page, side, `${siteB.url}/b`, 800);
    await side.getByTestId("here-consent").waitFor({ timeout: 10_000 });
    const askedOtherSite = await askedSite(side);
    await side.getByTestId("here-consent-all").click();
    await side.getByTestId("here-counts").waitFor({ timeout: 10_000 });
    const allowAllAfter = (await hereSettings(side))?.allowAll;

    // 第三个站点：不再问，停够 3 秒照查
    await visit(page, side, `${siteC.url}/c`);
    const askedThirdSite = (await side.getByTestId("here-consent").count()) > 0;
    await side.getByTestId("here-counts").waitFor({ timeout: 10_000 });
    const thirdQueried = queries.some((q) => q.url.startsWith(siteC.url));

    // 扩展自己的页面（不是网页）：只有地址
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    await page.bringToFront();
    await page.waitForTimeout(800);
    await side.bringToFront();
    await side.waitForTimeout(300);
    const extensionPageCounts = await side.getByTestId("here-counts").count();
    return {
      queriedBeforeConsent, askedSite: asked, consentToCountsMs, allowedAfterSite, queries, counts, links, sheetClosedByEscape, focusBack,
      askedOnSameSite, queriesAfterRevisit, askedOtherSite, allowAllAfter, askedThirdSite, thirdQueried, extensionPageCounts
    };
  } finally {
    // 别的用例从没同意过的状态开始
    await side.evaluate(() => chrome.storage.local.remove("omem.here.settings")).catch(() => undefined);
    await page.close();
    await side.close();
    omem.close();
    siteB.close();
    siteC.close();
  }
};

const runHereNeverScenario: BrowserCommand<[], HereNeverScenarioResult> = async (commandContext) => {
  const { context } = commandContext as unknown as CommandContext;
  const { queries, omem, side, page } = await prepare(context);
  const site = await startSite("不查的站点");
  try {
    await visit(page, side, `${site.url}/a`, 800);
    await side.getByTestId("here-consent").waitFor({ timeout: 10_000 });
    const asked = await askedSite(side);
    await side.getByTestId("here-consent-never").click();
    await side.getByTestId("here-consent").waitFor({ state: "detached", timeout: 10_000 });
    await side.getByTestId("here-row").waitFor();
    const settings = await hereSettings(side);
    const consentGone = (await side.getByTestId("here-consent").count()) === 0;
    // 排除的站点停够 3 秒也不查
    await side.waitForTimeout(3500);
    const rowCounts = await side.getByTestId("here-counts").count();
    await visit(page, side, `${site.url}/b`);
    const askedAgain = (await side.getByTestId("here-consent").count()) > 0;
    return { askedSite: asked, excludedAfter: settings?.excluded, allowedAfter: settings?.allowed, consentGone, rowCounts, queries: queries.length, askedAgain };
  } finally {
    await side.evaluate(() => chrome.storage.local.remove("omem.here.settings")).catch(() => undefined);
    await page.close();
    await side.close();
    omem.close();
    site.close();
  }
};

export interface GalleryScenarioResult {
  selectedAfterKeys: string;
  focusOnTriggerAfterEscape: boolean;
  popoverInViewport: boolean;
  dialogFocusOnOk: boolean;
  answerAfterEscape: string;
  focusBackOnOpener: boolean;
  navFocusAfterEnd: string;
}

/** 组件一览页（src/ui-gallery.html）上用键盘走一遍：下拉、对话框、六格导航。 */
const runGalleryScenario: BrowserCommand<[string], GalleryScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: 320, height: 760 });
    await page.goto(`${origin}/src/ui-gallery.html`);
    const select = page.getByRole("combobox", { name: "登录态档案" });
    await select.focus();
    // 打开、往下两项（第三项之后的停用项会被跳过）、回车选中
    await page.keyboard.press("ArrowDown");
    await page.getByRole("listbox", { name: "登录态档案" }).waitFor();
    // 弹层先按按钮宽度放，画出来以后按实际宽度夹回视口：等一帧再量
    await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => ok(undefined))));
    const box = await page.getByRole("listbox", { name: "登录态档案" }).locator("xpath=..").boundingBox();
    const popoverInViewport = !!box && box.x >= 0 && box.x + box.width <= 320;
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const selectedAfterKeys = ((await select.textContent()) ?? "").trim();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    const focusOnTriggerAfterEscape = await select.evaluate((element) => element === document.activeElement);

    const opener = page.getByTestId("gallery-confirm");
    await opener.click();
    await page.getByTestId("ui-dialog").waitFor();
    const dialogFocusOnOk = await page.getByTestId("ui-dialog-ok").evaluate((element) => element === document.activeElement);
    await page.keyboard.press("Escape");
    await page.getByTestId("ui-dialog").waitFor({ state: "detached" });
    const answerAfterEscape = ((await page.getByTestId("gallery-answer").textContent()) ?? "").trim();
    const focusBackOnOpener = await opener.evaluate((element) => element === document.activeElement);

    const nav = page.locator("[data-shot=nav-six-320] [role=tablist]");
    await nav.locator("[role=tab]").first().focus();
    await page.keyboard.press("End");
    const navFocusAfterEnd = (await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))) ?? "";
    return { selectedAfterKeys, focusOnTriggerAfterEscape, popoverInViewport, dialogFocusOnOk, answerAfterEscape, focusBackOnOpener, navFocusAfterEnd };
  } finally {
    await page.close();
  }
};

export const hereBrowserCommands = { runHereScenario, runHereNeverScenario, runGalleryScenario };
