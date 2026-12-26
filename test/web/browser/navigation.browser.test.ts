// OMEM_TEST_BUILT_WEB=1 after building the web app. Chromium serves the assets from disk and every reply is local.
import { chromium, type Browser, type Page, type Route } from "playwright";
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

  async function notifications(body = "") {
    const replies: Record<string, unknown> = {
      "/api/me": { id: "demo", role: "owner", perms: [], spaces: null },
      "/api/modules": [], "/api/modules/context": { activeContextIds: ["sources", "requirements"] },
      "/api/spaces": [{ id: "personal", name: "个人空间", kind: "personal" }, { id: "shop", name: "示例商城", kind: "project" }],
      "/api/notifications": { unread: 0, notifications: [{ id: "notice", title: "项目 A", body }] },
      "/api/notify-ignore-rules": { rules: [], reminds: [] }, "/api/plugins": [], "/api/remote": null,
    };
    await page.route(origin + "/api/**", route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/events") return route.fulfill({ status: 204 });
      return pathname in replies ? route.fulfill({ json: replies[pathname] }) : route.fallback();
    });
    await page.goto(origin + "/#/notifications");
    await page.getByText("项目 A", { exact: true }).waitFor();
  }

  // 让旧请求留在途中，等新的引用打开后再给它答复。
  async function hold(path: string) {
    let accept!: (route: Route) => void;
    const pending = new Promise<Route>(resolve => { accept = resolve; });
    await page.route(origin + path, r => { accept(r); }, { times: 1 });
    return { pending, async reply(json: unknown, status = 200) {
      const route = await pending;
      const done = page.waitForEvent("requestfinished", request => request === route.request());
      await route.fulfill({ json, status });
      await done;
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    } };
  }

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

  it.each([200, 503])("返回上一层时，迟到的消息（%i）不改内容、错误和加载状态", async status => {
    await notifications("[原消息](msg:first)");
    const first = { text: "第一层 [下一层](msg:next)" };
    await page.route("**/api/messages/first", route => route.fulfill({ json: first }));
    const child = await hold("/api/messages/next");
    await page.getByRole("link", { name: "原消息" }).click();
    await page.getByRole("link", { name: "下一层" }).click();
    await child.pending;
    const parent = await hold("/api/messages/first");
    await page.keyboard.press("Escape");
    await parent.pending;
    const drawer = page.locator(".drawer");
    if (status === 200) await parent.reply(first);
    await child.reply({ text: "过时消息", error: "过时错误" }, status);
    if (status === 503) {
      expect(await drawer.getByRole("status", { name: "加载中" }).count()).toBe(1);
      await parent.reply(first);
    }
    expect(await drawer.innerText()).toContain("第一层");
    expect(await drawer.innerText()).not.toContain("过时");
  });

  it("向下展开期间进入另一层，旧材料的新一页不会盖住它", async () => {
    await notifications("[查看原文](src:material)");
    const doc = { source: { kind: "doc", uri: "说明.md", spaceId: "personal", lines: 300 }, lineStart: 1, lineEnd: 200 };
    await page.route("**/api/sources/material?*", route => route.fulfill({ json: { ...doc, text: "[继续阅读](msg:next)" } }));
    await page.route("**/api/messages/next", route => route.fulfill({ json: { text: "下一层消息" } }));
    await page.getByRole("link", { name: "查看原文" }).click();
    const more = await hold("/api/sources/material?*");
    await page.getByRole("button", { name: "向下展开" }).click();
    await more.pending;
    await page.getByRole("link", { name: "继续阅读" }).click();
    await page.getByText("下一层消息").waitFor();
    await more.reply({ ...doc, lineEnd: 300, text: "旧材料的下一页" });
    expect(await page.locator(".drawer").innerText()).toContain("下一层消息");
  });

  it("分享条目展开失败保留原文，重试仍从条目读取", async () => {
    const id = "se123456789abcdef1234";
    await notifications(`[分享的材料](src:${id})`);
    const path = `/api/source-entries/${id}/text?*`;
    const entry = { entry: { id, title: "说明", spaceId: "shop" }, state: "active", lines: 300, lineStart: 1 };
    await page.route(origin + path, route => route.fulfill({ json: { ...entry, lineEnd: 200, text: "开头" } }));
    await page.getByRole("link", { name: "分享的材料" }).click();
    const more = page.getByRole("button", { name: "向下展开" });
    await more.waitFor();
    const failed = await hold(path);
    await more.click();
    await failed.pending;
    expect(await more.isDisabled()).toBe(true);
    await failed.reply({ error: "请稍后再试" }, 503);
    await page.getByText(/展开失败/).waitFor();
    expect(await page.locator(".drawer").innerText()).toContain("开头");
    const retry = await hold(path);
    await more.click();
    expect((await retry.pending).request().url()).toContain("from=1&to=320");
    await retry.reply({ ...entry, lineEnd: 300, text: "展开成功" });
    await page.getByText("展开成功").waitFor();
    expect(await more.count()).toBe(0);
  });
});
