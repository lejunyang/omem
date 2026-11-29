import { createServer } from "node:http";
import type { BrowserContext } from "playwright";
import type { BrowserCommand } from "vitest/node";

// 侧边栏「这一页」的 e2e：真实扩展、真实后台服务（background/context-service.ts），omem 换成一个只回答几个接口的假服务，
// 记下扩展发来的查询。走一遍：侧边栏开着、切到测试页 → 先只有地址和骨架 → 停留 3 秒后查一次（带去掉追踪参数的地址、标题、h1）
// → 显示计数 → 点开单子，链接指向 omem 网页 → Esc 收起、焦点回到那一行 → 回到同一页不再查（15 分钟缓存）。

export interface HereScenarioResult {
  /** 停留够 3 秒之前就查了 */
  queriedEarly: boolean;
  queries: Array<{ url: string; title?: string; heading?: string }>;
  counts: string;
  links: string[];
  sheetClosedByEscape: boolean;
  focusBack: boolean;
  queriesAfterRevisit: number;
  /** 扩展自己的页面（不是网页）：只显示地址，没有计数 */
  extensionPageCounts: number;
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

const runHereScenario: BrowserCommand<[string], HereScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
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
  await new Promise<void>((ok) => omem.listen(0, "127.0.0.1", ok));
  const omemUrl = `http://127.0.0.1:${(omem.address() as { port: number }).port}`;
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const side = await context.newPage();
  const page = await context.newPage();
  try {
    await side.setViewportSize({ width: 320, height: 760 });
    await side.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await side.evaluate(
      async (url) => {
        await chrome.storage.session.remove("omem.here.cache");
        await chrome.storage.local.set({
          "omem.connections": [{ id: "c-here", name: "本机", kind: "local", url, token: "om_test", createdAt: 1 }],
          "omem.connection.active": "c-here"
        });
      },
      omemUrl
    );
    await side.reload();
    await side.locator(".omem-dot.is-ok").waitFor({ timeout: 10_000 });

    // 切到测试页：地址带追踪参数和一个片段；停够 3 秒才查
    await page.goto(`${origin}/e2e/pick-fixture.html?utm_source=mail&from=share#top`);
    await page.bringToFront();
    await page.waitForTimeout(1500);
    const queriedEarly = queries.length > 0;
    await page.waitForTimeout(2500);
    await side.bringToFront();
    await side.getByTestId("here-counts").waitFor({ timeout: 10_000 });
    // 几段计数之间只有间距、没有空格：逐段取再拼
    const counts = (await side.locator("[data-testid=here-counts] > span").allTextContents()).map((text) => text.replace(/\s+/g, " ").trim()).join(" ");

    await side.getByTestId("here-row").click();
    await side.getByTestId("here-sheet").waitFor();
    const links = await side.locator("[data-testid=here-sheet] a").evaluateAll((items) => items.map((a) => (a as HTMLAnchorElement).href));
    await side.keyboard.press("Escape");
    await side.getByTestId("here-sheet").waitFor({ state: "detached" });
    const sheetClosedByEscape = true;
    const focusBack = await side.evaluate(() => document.activeElement?.getAttribute("data-testid") === "here-row");

    // 换一页再回来：15 分钟内同一个规范化地址不再查
    await page.goto(`${origin}/e2e/record-fixture.html`);
    await page.waitForTimeout(500);
    await page.goto(`${origin}/e2e/pick-fixture.html`);
    await page.bringToFront();
    await page.waitForTimeout(3500);
    const queriesAfterRevisit = queries.filter((q) => q.url.includes("pick-fixture")).length;

    // 扩展自己的页面（不是网页）：只有地址
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    await page.bringToFront();
    await page.waitForTimeout(800);
    await side.bringToFront();
    await side.waitForTimeout(300);
    const extensionPageCounts = await side.getByTestId("here-counts").count();
    return { queriedEarly, queries, counts, links, sheetClosedByEscape, focusBack, queriesAfterRevisit, extensionPageCounts };
  } finally {
    await page.close();
    await side.close();
    omem.close();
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

export const hereBrowserCommands = { runHereScenario, runGalleryScenario };
