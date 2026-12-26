// OMEM_TEST_BUILT_WEB=1 after building the web app. Chromium serves the assets from disk and every reply is local.
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const origin = "http://fixture.invalid";
describe.skipIf(process.env.OMEM_TEST_BUILT_WEB !== "1")("网页切换与返回", () => {
  let browser: Browser, page: Page;
  beforeAll(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM }); });
  afterAll(async () => { await browser.close(); });
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    await page.route("**/*", route => {
      const url = new URL(route.request().url()), path = url.pathname;
      if (url.origin !== origin) return route.abort();
      if (path === "/" || path.startsWith("/assets/")) return route.fulfill({ path: `web/dist${path === "/" ? "/index.html" : path}` });
      return route.fulfill({ status: 404, json: {} });
    });
  });
  afterEach(async () => { await page.close(); });

  const share = (title: string) => ({
    title, createdAt: "2026-12-20T09:00:00Z", expiresAt: null,
    items: Array.from({ length: 12 }, (_, i) => ({ i: i + 1, kind: "message", title: "消息", label: "", text: `${title}第 ${i + 1} 条` })),
  });
  it("同一分享换编号滚到相应内容，换链接清掉原副本，失效后能再打开", async () => {
    const calls: string[] = [];
    await page.route("**/api/share/*", route => {
      const token = route.request().url().split("/").at(-1)!;
      calls.push(token);
      return token === "expired" ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: share(token) });
    });
    await page.goto(origin + "/#/share/first/1");
    await page.locator("#item-1.on").waitFor();
    await page.goto(origin + "/#/share/first/12");
    await page.locator("#item-12.on").waitFor();
    expect(await page.locator("#item-12").evaluate(el => el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
    await page.goto(origin + "/#/share/expired/12");
    await page.getByText(/链接无效/).waitFor();
    expect(await page.locator(".item").count()).toBe(0);
    expect(await page.title()).not.toContain("first");
    await page.goto(origin + "/#/share/second/12");
    await page.getByText("second第 12 条", { exact: true }).waitFor();
    expect(calls).toEqual(["first", "expired", "second"]);
  });

  it("旧分享没读完就切换链接，只显示新链接的内容和标题", async () => {
    await page.route("**/api/share/slow", () => {});
    await page.route("**/api/share/next", route => route.fulfill({ json: share("新分享") }));
    const started = page.waitForRequest("**/api/share/slow");
    await page.goto(origin + "/#/share/slow");
    const old = await started;
    const stopped = page.waitForEvent("requestfailed", r => r === old);
    await page.goto(origin + "/#/share/next");
    await stopped;
    await page.getByRole("heading", { name: "新分享" }).waitFor();
    expect(await page.title()).toBe("新分享 · omem");
    expect(await page.locator("h1").textContent()).toBe("新分享");
  });

  it("评审链接只打开指定的依据，换成无效编号或问题编号时收起旧依据", async () => {
    const review = share("评审");
    const finding = { n: 1, title: "缺少检查", severity: "major", decision: "fix", file: "demo.js", line: 2, at: 1, detail: "示例" };
    await page.route("**/api/share/review", route => route.fulfill({ json: { ...review, items: [
      { kind: "review", i: 0, branches: [], findings: [finding] }, ...review.items,
    ] } }));
    await page.goto(origin + "/#/share/review/1");
    await page.getByText("评审第 1 条").waitFor();
    await page.goto(origin + "/#/share/review/99");
    await page.locator(".evidence").waitFor({ state: "hidden" });
    await page.goto(origin + "/#/share/review/f1");
    await page.locator("#finding-1.on").waitFor();
    await page.getByRole("link", { name: "demo.js:2" }).click();
    await page.getByText("评审第 1 条").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".evidence").waitFor({ state: "hidden" });
  });
});
