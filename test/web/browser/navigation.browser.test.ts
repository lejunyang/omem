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

  async function notifications(body = "", path = "/notifications", spaces?: unknown[]) {
    const replies: Record<string, unknown> = {
      "/api/me": { id: "demo", role: "owner", perms: [], spaces: null },
      "/api/modules": [], "/api/modules/context": { activeContextIds: ["sources", "requirements"] },
      "/api/spaces": spaces ?? [{ id: "personal", name: "个人空间", kind: "personal" }, { id: "shop", name: "示例商城", kind: "project" }],
      "/api/notifications": { unread: 0, notifications: [{ id: "notice", title: "项目 A", body }] },
      "/api/notify-ignore-rules": { rules: [], reminds: [] }, "/api/plugins": [], "/api/remote": null,
    };
    await page.route(origin + "/api/**", route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/events") return route.fulfill({ status: 204 });
      return pathname in replies ? route.fulfill({ json: replies[pathname] }) : route.fallback();
    });
    await page.goto(origin + "/#" + path);
    await page.getByText("项目 A", { exact: true }).waitFor();
  }

  it("Wiki 保留整组问题计数，已有提纲可混选模板和当场核对助手的删除提议", async () => {
    const section = (id: string, name: string) => ({ id, name, folder: id, answers: "怎么查", collect: "", skip: "", when: "查流程", readers: [], body: "## 示例", kind: "guide", base: id, pages: 0 });
    const sections = [section("old", "临时入口")];
    const outlineViews: string[] = [];
    const product = section("product", "产品手册"), extra = section("extra", "客服排查");
    const space = { level: "space", spaceId: "shop" };
    let picks: unknown, request: unknown;
    await page.addInitScript(() => localStorage.setItem("omem-space", "shop"));
    await page.route(origin + "/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      const reply = (json: unknown) => route.fulfill({ json });
      if (path === "/api/me") return reply({ id: "demo", role: "owner", perms: [], spaces: null, wiki: null, manages: null });
      if (path === "/api/modules") return reply([{ id: "wiki" }, { id: "metrics" }]);
      if (path === "/api/modules/context") return reply({ activeContextIds: ["pages", "sources", "definitions"] });
      if (path === "/api/spaces") return reply([{ id: "shop", name: "示例商城", kind: "project" }]);
      if (path === "/api/plugins" || path === "/api/wiki/kinds" || path === "/api/wiki/shop/shelved") return reply([]);
      if (path === "/api/events") return route.fulfill({ status: 204 });
      if (path === "/api/runs") return reply({ runs: [] });
      if (path === "/api/wiki/shop") return reply({ pages: [], nav: [], stalePages: [], aliases: [] });
      if (path === "/api/wiki/shop/questions") return reply({ counts: { open: 2345 }, lapsed: 12345, questions: [] });
      if (path === "/api/wiki/shop/sections") {
        const view = new URL(route.request().url()).searchParams.get("view") ?? "full";
        outlineViews.push(view);
        const data = view === "summary" ? { count: sections.length, names: sections.slice(0, 6).map(s => s.name), problemCount: 0 } : { sections, problems: [] };
        return reply({ ...data, ...(request ? { progress: { step: "proposed", proposalId: "draft" } } : {}) });
      }
      if (path === "/api/wiki/outlines") return reply([{ key: "/团队", name: "团队", sections: [product] }, { key: "demo/服务", name: "服务", plugin: "示例插件", sections: [extra] }]);
      if (path === "/api/wiki/shop/sections/template") {
        picks = route.request().postDataJSON();
        sections.push(product, extra);
        return reply(sections);
      }
      if (path === "/api/wiki/shop/sections/derive") {
        request = route.request().postDataJSON();
        return reply({ id: "run" });
      }
      if (path === "/api/proposals/wiki-outline/draft") return reply({
        proposal: { ref: { kind: "wiki-outline", id: "draft" }, title: "删除临时入口", from: space, to: space, state: "pending", version: "one", change: { spaceId: "shop", revision: { base: "old" } },
          createdAt: new Date().toISOString(), evidence: { refs: [] }, origin: { type: "agent", userId: "demo" }, resultRefs: [] },
        diff: [{ label: "删除栏目「临时入口」", before: "临时入口", after: null }], actions: ["adopt", "reject"], originView: {},
      });
      return route.fallback();
    });
    await page.goto(origin + "/#/wiki/shop");
    await page.getByRole("button", { name: "目录", exact: true }).click();
    const label = page.locator(".question-label");
    await label.getByText("已过期 12345").waitFor();
    expect(await label.evaluate(el => Array.from(el.children).every(row => row.getBoundingClientRect().height <= 22 && row.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1))).toBe(true);
    const entry = page.getByRole("button", { name: /目录提纲.*1 个栏目/ });
    await entry.waitFor();
    expect(outlineViews).toEqual(["summary"]);
    await entry.click();
    await page.getByRole("button", { name: "从模板添加栏目" }).click();
    expect(outlineViews.at(-1)).toBe("full");
    for (const name of ["产品手册", "客服排查"]) await page.getByRole("checkbox", { name }).click();
    await page.getByRole("button", { name: "添加所选栏目" }).click();
    await page.getByText("共 3 个栏目", { exact: true }).waitFor();
    expect(picks).toEqual({ picks: [{ key: "/团队", id: "product", base: "product" }, { key: "demo/服务", id: "extra", base: "extra" }] });
    await page.getByLabel("让助理调整栏目").fill("删除临时入口");
    await page.getByRole("button", { name: "起草改动" }).click();
    const drawer = page.getByRole("dialog", { name: "目录提纲" });
    expect(await page.locator(".wiki").evaluate(el => (el as HTMLElement).inert)).toBe(true);
    await drawer.getByRole("button", { name: "核对提议" }).click();
    await page.getByText("删除栏目「临时入口」", { exact: true }).waitFor();
    expect(request).toEqual({ focus: "删除临时入口" });
    expect(page.url()).toContain("/#/wiki/shop?outline=1");
    await page.keyboard.press("Escape");
    await drawer.getByRole("button", { name: "核对提议" }).waitFor();
    expect(sections[0].id).toBe("old");
  });

  it("空间选择逐级缩进，记住的空间被隐藏时切回自己的个人空间", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const spaces = [
      { id: "member", name: "成员个人空间", kind: "personal", hiddenInNavigation: true },
      { id: "mall", name: "商城", kind: "topic" },
      { id: "personal", name: "个人", kind: "personal" },
      { id: "web", name: "结算前端", kind: "repo", parentId: "pay" },
      { id: "pay", name: "结算", kind: "project", businessParentId: "orders" },
      { id: "orders", name: "交易", kind: "project", businessParentId: "mall" },
    ];
    await page.addInitScript(() => localStorage.setItem("omem-space", "member"));
    await notifications("", "/notifications", spaces);
    const picker = page.getByRole("combobox", { name: "当前空间" });
    expect(await picker.textContent()).toContain("个人");
    await picker.click();
    const options = page.getByRole("option");
    expect(await options.count()).toBe(5);
    expect(await options.allTextContents()).not.toEqual(expect.arrayContaining([expect.stringContaining("成员个人空间")]));
    const left = await options.evaluateAll(items => items.map(item => parseFloat(getComputedStyle(item).paddingLeft)));
    expect(left[0]).toBe(left[4]);
    for (let i = 1; i <= 3; i++) expect(left[i]).toBeGreaterThan(left[i - 1]);
    await options.nth(3).click();
    expect(await picker.textContent()).toContain("结算前端");
  });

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
    await page.goto(origin + "/#/share/review/1");
    await page.locator(".evidence").getByText("评审第 1 条").waitFor();
    await page.goto(origin + "/#/share/review/f1");
    await page.locator("#finding-1.on").waitFor();
    expect(await page.locator(".evidence").count()).toBe(0);
    await page.getByRole("link", { name: "demo.js:2" }).click();
    await page.getByText("评审第 1 条").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".evidence").waitFor({ state: "hidden" });
  });

  it("Wiki 正文和预览按各自页面解析路径，跨空间页链保留小节", async () => {
    const body = [
      "[到账规则](../rules/time.md#例外) [另一空间](omem://spaces/other/wiki/rules/time.md#例外) [[rules/time|旧写法]]",
      "[材料](omem://spaces/shop/sources/渠道说明.md#L2-L3) [不可见](omem://spaces/hidden/wiki/one.md)",
      "[迁出原件](omem://spaces/other/sources/渠道说明.md#L2-L3) [错误改向](omem://spaces/shop/wiki/wrong.md)",
      '<a href="#" data-omem="javascript:alert(1)">无效协议</a> [错误](omem://spaces/shop/wiki/%2e%2e/secret.md)',
      "[越界](../../private.md) [代码](demo.ts:12) [行号](./README.md:12) \\[转义](./escaped.md)",
      "`[[示例]] [示例](./demo.md)`", "~~~", "[示例](omem://spaces/shop/wiki/demo.md) [[示例]]", "~~~",
    ].join("\n");
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { document.body.dataset.copied = text; } } });
    });
    const copied = () => page.locator("body").getAttribute("data-copied");
    const holders: string[] = [];
    await page.route(origin + "/api/**", route => {
      const url = new URL(route.request().url()), path = url.pathname;
      const reply = (json: unknown) => route.fulfill({ json });
      if (path === "/api/me") return reply({ id: "demo", role: "owner", perms: [], spaces: null, wiki: ["shop"], manages: null });
      if (path === "/api/modules") return reply([{ id: "wiki" }]);
      if (path === "/api/modules/context") return reply({ activeContextIds: ["pages", "sources", "people"] });
      if (path === "/api/wiki/other/directory/people") return reply([
        { type: "person", id: "example", title: "示例", facts: [], href: "omem://spaces/other/profiles/人物/示例" },
        { type: "chat", id: "other", title: "缺少地址", facts: [] },
      ]);
      if (path === "/api/spaces") return reply(["shop", "other"].map(id => ({ id, name: id, kind: "project" })));
      if (path === "/api/plugins" || path === "/api/wiki/kinds" || path.endsWith("/shelved")) return reply([]);
      if (path === "/api/events") return route.fulfill({ status: 204 });
      if (path === "/api/runs") return reply({ runs: [] });
      if (path === "/api/references/resolve") {
        const href = url.searchParams.get("href");
        if (href === "omem://spaces/other/sources/渠道说明.md#L2-L3") return reply({ type: "source", fromSpace: "other", space: "shop", id: "detail", from: 2, to: 3 });
        if (href === "omem://spaces/retired/wiki/archive.md") return reply({ type: "page", fromSpace: "retired", space: "shop", slug: "rules/time" });
        if (href === "omem://spaces/shop/wiki/wrong.md") return reply({ type: "page", space: "other", slug: "wrong" });
        if (href === "omem://spaces/shop/sources/渠道说明.md#L2-L3") return reply({ type: "source", space: "shop", id: "detail", from: 2, to: 3 });
        if (href === "omem://spaces/shop/wiki/rules/time.md#例外") return reply({ type: "page", space: "shop", slug: "rules/time", fragment: "例外" });
        if (href === "omem://spaces/other/wiki/rules/time.md#例外") return reply({ type: "page", space: "other", slug: "rules/time", fragment: "例外" });
        return route.fulfill({ status: 404, json: { error: "不可展示的原因" } });
      }
      if (path === "/api/sources/detail") {
        if (url.searchParams.has("holder")) {
          holders.push(["holder", "from", "to"].map(k => url.searchParams.get(k)).join(","));
          return reply({ cite: { state: "moved", lines: [2, 3], current: [1, 2] } });
        }
        return reply({ href: "omem://spaces/shop/sources/渠道说明.md", source: { kind: "doc", uri: "渠道说明.md", spaceId: "shop", lines: 3 }, text: "一\n二\n三", lineStart: 1, lineEnd: 3 });
      }
      if (path.endsWith("/questions")) return reply({ counts: {}, lapsed: 0, questions: [] });
      if (path.endsWith("/sections")) return reply({ revision: "test", sections: [] });
      const pages = ["manual/start", "rules/time"].map(slug => ({ slug, title: slug, summary: "", kind: "guide", staleSources: 0, updatedAt: "2026-11-10" }));
      if (/^\/api\/wiki\/(shop|other)$/.test(path)) return reply({ pages, nav: [], stalePages: [], aliases: [] });
      const match = /^\/api\/wiki\/(shop|other)\/page\/(.+)$/.exec(path);
      if (!match) return route.fallback();
      const [, spaceId, slug] = match;
      return reply({ id: spaceId + "/" + slug, spaceId, slug, meta: { title: slug }, updatedAt: "2026-11-10",
        context: { backlinks: [], sources: [], missingLinks: [], history: [] },
        body: slug === "manual/start" ? body : "前文\n\n".repeat(40) + "## 例外\n\n" + spaceId + " 的例外\n\n[同级](./note.md)",
      });
    });
    await page.goto(origin + "/#/wiki/shop/manual/start");
    const article = page.locator("article"), drawer = page.locator(".drawer");
    const link = (name: string) => article.getByRole("link", { name, exact: true });
    await link("到账规则").waitFor();
    expect(await link("到账规则").getAttribute("href")).toBe("omem://spaces/shop/wiki/rules/time.md#例外");
    expect(await link("材料").getAttribute("href")).toBe("omem://spaces/shop/sources/渠道说明.md#L2-L3");
    expect(await link("无效协议").getAttribute("href")).toBe("#");
    expect(await link("错误").count()).toBe(0);
    expect(await link("旧写法").getAttribute("href")).toBe("#");
    expect(await link("旧写法").getAttribute("data-wiki")).toBe("rules/time");
    expect(await link("代码").getAttribute("data-uri")).toBe("demo.ts");
    expect(await link("行号").getAttribute("data-uri")).toBe("./README.md");
    expect(await link("行号").getAttribute("data-omem")).toBeNull();
    expect(await article.locator("code a").count()).toBe(0);
    expect(await article.locator("pre").innerText()).toContain("[[示例]]");
    expect(await link("越界").count() + await link("转义").count()).toBe(0);
    await link("不可见").click();
    await page.getByText("引用不存在或你没有查看权限。").waitFor();
    expect(await page.getByText("不可展示的原因").count()).toBe(0);
    await link("材料").click();
    await drawer.getByText("渠道说明.md", { exact: true }).first().waitFor();
    expect(holders).toEqual(["page:shop/manual/start,2,3"]);
    await drawer.getByRole("button", { name: "复制引用" }).click();
    expect(await copied()).toBe("omem://spaces/shop/sources/渠道说明.md#L1-L2");
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });
    await link("迁出原件").click();
    await drawer.getByText("渠道说明.md", { exact: true }).first().waitFor();
    expect(holders).toHaveLength(2);
    await page.keyboard.press("Escape");
    await link("错误改向").click();
    await page.getByText("引用不存在或你没有查看权限。").last().waitFor();
    expect(page.url()).toContain("/wiki/shop/manual/start");
    await article.getByRole("button", { name: "编辑", exact: true }).click();
    const draft = article.getByLabel("页面正文");
    await draft.fill(body + "\n\n临时草稿");
    await article.getByRole("radio", { name: "预览" }).click();
    await link("到账规则").click();
    await drawer.getByText("shop 的例外").waitFor();
    expect(await drawer.locator("h2").evaluate(el => el.getBoundingClientRect().top < innerHeight)).toBe(true);
    expect(await drawer.getByRole("link", { name: "同级" }).getAttribute("data-omem")).toBe("omem://spaces/shop/wiki/rules/note.md");
    await page.keyboard.press("Escape");
    await article.getByRole("radio", { name: "编辑" }).click();
    expect(await draft.inputValue()).toContain("临时草稿");
    await article.getByRole("button", { name: "取消" }).click();
    await link("另一空间").click();
    await article.getByText("other 的例外").waitFor();
    expect(await article.locator("h2").evaluate(el => el.getBoundingClientRect().top < innerHeight)).toBe(true);
    expect(decodeURIComponent(page.url())).toContain("/#/wiki/other/rules/time#例外");
    expect(await article.getByRole("button", { name: "编辑" }).count()).toBe(0);
    await article.getByRole("button", { name: "复制页链" }).click();
    expect(await copied()).toBe("omem://spaces/other/wiki/rules/time.md#例外");
    expect(await article.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await page.getByRole("button", { name: "目录", exact: true }).click();
    await page.getByRole("button", { name: "画像", exact: true }).click();
    await page.getByRole("button", { name: "复制引用 · 示例" }).click();
    expect(await copied()).toBe("omem://spaces/other/profiles/人物/示例");
    expect(await page.getByRole("button", { name: "复制引用 · 缺少地址" }).count()).toBe(0);
    await page.goto(origin + "/#/wiki/retired/archive?ref=archive#例外");
    await article.getByText("shop 的例外").waitFor();
    expect(decodeURIComponent(page.url())).toContain("/#/wiki/shop/rules/time?ref=archive#例外");
  });

  it("会话只按绝对地址打开画像和工作线，关闭抽屉后忽略迟到的解析", async () => {
    await notifications("[原消息](msg:first)");
    await page.route("**/api/messages/first", route => route.fulfill({ json: {
      text: "[笔记](./notes.md) [画像](omem://spaces/shop/profiles/人物/示例) [工作线](omem://spaces/shop/lines/示例) [口径](omem://spaces/shop/definitions/示例.md)",
    } }));
    await page.route("**/api/references/resolve?*", route => {
      const href = new URL(route.request().url()).searchParams.get("href")!;
      return route.fulfill({ json: href.includes("/profiles/") ? { type: "profile", space: "shop", title: "示例", subject: "person",
        facts: [{ id: "fact", aspect: "role", text: "负责核对订单", refs: [] }] } : { type: "line", space: "shop", id: "line" } });
    });
    await page.getByRole("link", { name: "原消息" }).click();
    const drawer = page.locator(".drawer");
    const note = drawer.getByRole("link", { name: "笔记" });
    expect(await note.getAttribute("data-omem")).toBeNull();
    expect(await note.getAttribute("data-uri")).toBe("./notes.md");
    await drawer.getByRole("link", { name: "画像" }).click();
    await drawer.getByText("负责核对订单").waitFor();
    expect(await drawer.getByRole("button", { name: "复制引用" }).getAttribute("href")).toBe("omem://spaces/shop/profiles/人物/示例");
    await page.keyboard.press("Escape");
    await drawer.getByRole("link", { name: "工作线" }).click();
    expect(await drawer.getByRole("link", { name: "在新标签页打开工作线" }).getAttribute("href")).toContain("/work/line");
    await page.keyboard.press("Escape");
    const late = await hold("/api/references/resolve?*");
    await drawer.getByRole("link", { name: "口径" }).click();
    await late.pending;
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });
    await late.reply({ type: "source", space: "shop", id: "expired" });
    expect(await drawer.count()).toBe(0);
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

  const requirement = { type: "requirement", id: "node", title: "退款规则", spaceId: "shop", snippet: "仅退已发货商品" };
  it("搜索需求点时写明类型，打开对应的需求节点", async () => {
    await notifications();
    await page.route("**/api/search?*", r => r.fulfill({ json: { hits: [requirement] } }));
    await page.route("**/api/requirements?*", r => r.fulfill({ json: { nodes: [] } }));
    await page.route("**/api/requirements/node", r => r.fulfill({ json: {
      node: { ...requirement, kind: "feature", confirmed: true, status: "active", body: "需求正文", refs: [], tests: [] },
      versions: [], path: [], links: [], children: [], works: [], testResults: [],
    } }));
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    await page.locator(".palette input").fill("退款");
    const row = page.locator(".palette .row-item").filter({ hasText: "退款规则" });
    expect(await row.locator(".badge").innerText()).toBe("需求");
    await row.click();
    await page.waitForURL("**/#/code/reqs/node");
    await page.getByText("需求正文").waitFor();
    expect(await page.locator(".drawer").count()).toBe(0);
  });

  it("全局搜索失败会提示重试，重试成功但没有结果才显示没命中", async () => {
    await notifications();
    const failed = await hold("/api/search?*");
    await page.keyboard.press("Control+k");
    await page.locator(".palette input").fill("改期");
    await failed.reply({ error: "暂时不可用" }, 503);
    expect(await page.locator(".palette").innerText()).not.toContain("没有直接命中");
    const retry = await hold("/api/search?*");
    await page.getByRole("button", { name: "重试" }).click();
    await retry.reply({ hits: [] });
    await page.getByText(/没有直接命中/).waitFor();
    expect(await page.locator(".palette [role=alert]").count()).toBe(0);
  });

  it("按编号或搜正文其中一路失败，仍能打开另一路结果", async () => {
    await notifications();
    await page.route("**/api/lookup?*", r => r.fulfill({ json: { hits: [{ type: "message", id: "msg123456", title: "原消息" }] } }));
    await page.keyboard.press("Meta+k");
    const input = page.locator(".palette input");
    const failed = await hold("/api/search?*");
    await input.fill("msg123456");
    await failed.reply({}, 503);
    expect(await page.locator(".palette [role=alert]").count()).toBe(1);
    expect(await page.locator(".id-hit").innerText()).toContain("原消息");
    const lookup = await hold("/api/lookup?*");
    const text = await hold("/api/search?*");
    await input.fill("msg987654");
    await lookup.reply({}, 503);
    await text.reply({ hits: [requirement] });
    expect(await page.locator(".palette [role=alert]").count()).toBe(1);
    expect(await page.locator(".palette").innerText()).toContain("退款规则");
    expect(await page.locator(".id-hit").count()).toBe(0);
  });

  it("Esc 只关命令面板，焦点回到抽屉。在全部空间选项上也能关闭", async () => {
    await notifications("[原消息](msg:first)");
    await page.route("**/api/messages/first", r => r.fulfill({ json: { text: "第一层" } }));
    await page.getByRole("link", { name: "原消息" }).click();
    await page.getByText("第一层").waitFor();
    for (const tab of [false, true]) {
      await page.keyboard.press("Control+k");
      await page.locator(".palette input").waitFor();
      if (tab) await page.keyboard.press("Tab");
      await page.keyboard.press("Escape");
      expect(await page.locator(".palette").count()).toBe(0);
      expect(await page.locator(".drawer:focus").count()).toBe(1);
    }
  });

  it("搜索已关闭时切换空间，不再发起旧查询", async () => {
    await page.clock.install();
    await notifications();
    const queries: string[] = [];
    await page.route("**/api/search?*", r => {
      queries.push(new URL(r.request().url()).searchParams.get("q")!);
      return r.fulfill({ json: { hits: [] } });
    });
    await page.keyboard.press("Control+k");
    await page.locator(".palette input").fill("旧词");
    await page.getByText(/没有直接命中/).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "打开菜单" }).click();
    await page.getByRole("combobox", { name: "当前空间" }).click();
    await page.getByRole("option", { name: /示例商城/ }).click();
    await page.locator(".space-pick").getByText("示例商城").waitFor();
    await page.clock.fastForward(500);
    await page.getByText("项目 A", { exact: true }).waitFor();
    expect(queries).toEqual(["旧词"]);
  });

  it("按方向键选到长列表末尾，当前结果仍在面板里看得见", async () => {
    await notifications();
    const hits = Array.from({ length: 14 }, (_, i) => ({ ...requirement, id: "n" + i, title: "规则 " + (i + 1) }));
    await page.route("**/api/search?*", r => r.fulfill({ json: { hits } }));
    await page.keyboard.press("Control+k");
    const input = page.locator(".palette input");
    await input.fill("规则");
    await page.getByText("规则 14", { exact: true }).waitFor();
    for (let i = 0; i < 14; i++) await input.press("ArrowDown");
    const active = page.locator(".palette .row-item.on");
    expect(await active.innerText()).toContain("规则 14");
    expect(await active.evaluate(el => el.getBoundingClientRect().bottom <= el.parentElement!.getBoundingClientRect().bottom + 1)).toBe(true);
  });

  const session = { login: { enabled: false, providers: [] }, restricted: false };
  it("从登录页返回时加载原页面，正在选字的回车和 Esc 都不操作搜索", async () => {
    await page.route("**/api/auth/session?*", r => r.fulfill({ json: { ...session, user: { status: "active" } } }));
    await notifications("", "/login?return=/notifications");
    await page.keyboard.press("Control+k");
    const input = page.locator(".palette input");
    await input.fill("问题");
    await input.dispatchEvent("compositionstart");
    await input.press("Enter");
    await input.press("Escape");
    expect(await input.count()).toBe(1);
    await input.dispatchEvent("compositionend");
    await input.press("Escape");
    expect(await input.count()).toBe(0);
  });

  it("登录页能弹出输入令牌对话框", async () => {
    await page.route("**/api/auth/session?*", r => r.fulfill({ json: session }));
    await page.goto(origin + "/#/login");
    await page.getByRole("button", { name: "输入令牌" }).click();
    const dialog = page.getByRole("alertdialog", { name: "使用访问令牌" });
    expect(await dialog.count()).toBe(1);
    await page.keyboard.press("Escape");
    expect(await dialog.count()).toBe(0);
  });

  it("命令行登录的确认码换了就重新读取，不能再对着旧信息确认", async () => {
    const calls: string[] = [];
    page.on("request", r => { if (r.url().includes("/api/")) calls.push(new URL(r.url()).pathname); });
    const info = { client: "示例设备", code: "first", user: { name: "测试成员" }, may: true };
    await page.route("**/api/auth/cli/info?*", r => r.fulfill({ json: info }));
    await page.goto(origin + "/#/cli-login?code=first");
    await page.getByText("first", { exact: true }).waitFor();
    const next = await hold("/api/auth/cli/info?code=second");
    await page.goto(origin + "/#/cli-login?code=second");
    await page.getByText("first", { exact: true }).waitFor({ state: "hidden" });
    expect(await page.getByRole("button", { name: "允许" }).count()).toBe(0);
    await next.reply({ ...info, code: "second" });
    await page.getByText("second", { exact: true }).waitFor();
    expect(calls).toEqual(["/api/auth/cli/info", "/api/auth/cli/info"]);
  });

  it("有本机令牌时打开只读分享也只读副本，之后能在同一标签页进入应用", async () => {
    await page.addInitScript(() => localStorage.setItem("omem-token", "demo"));
    const calls: string[] = [];
    page.on("request", r => { if (r.url().includes("/api/")) calls.push(new URL(r.url()).pathname); });
    await page.route("**/api/share/demo", r => r.fulfill({ json: share("只读") }));
    const opened = page.waitForRequest("**/api/share/demo");
    await page.goto(origin + "/#/share/demo");
    await page.getByRole("heading", { name: "只读" }).waitFor();
    expect((await opened).headers().authorization).toBeUndefined();
    expect(calls).toEqual(["/api/share/demo"]);
    await notifications();
    expect(calls.filter(p => p === "/api/me")).toHaveLength(1);
  });

  it("保存材料时重复按快捷键只发一次，失败后保留内容能重试", async () => {
    await notifications();
    const saves: string[] = [];
    page.on("request", r => { if (r.url().endsWith("/api/sources/text")) saves.push(r.postDataJSON().text); });
    const first = await hold("/api/sources/text");
    await page.keyboard.press("Control+j");
    const dialog = page.getByRole("dialog", { name: "保存材料" });
    const text = dialog.locator("textarea");
    await text.press("Control+Enter");
    expect(await dialog.count()).toBe(1);
    await text.fill("下周四交付");
    await text.press("Control+Enter");
    await first.pending;
    await dialog.press("Control+Enter");
    expect(await text.isEditable()).toBe(false);
    await first.reply({ error: "保存失败" }, 500);
    expect(saves).toEqual(["下周四交付"]);
    expect(await text.inputValue()).toBe("下周四交付");
    const retry = await hold("/api/sources/text");
    await text.fill("下周五交付");
    await text.press("Meta+Enter");
    await retry.reply({});
    expect(await dialog.count()).toBe(0);
    expect(saves).toEqual(["下周四交付", "下周五交付"]);
  });

  async function attachments(...contents: string[]) {
    await notifications();
    await page.keyboard.press("Control+j");
    const dialog = page.getByRole("dialog", { name: "保存材料" });
    await dialog.locator("input[type=file]").setInputFiles(contents.map(text => ({
      name: "说明.md", mimeType: "text/markdown", buffer: Buffer.from(text),
    })));
    return dialog;
  }
  const saved = { name: "说明.md", id: "saved" };
  const held = { name: "说明.md", held: true, error: "处理插件没有响应" };
  it("同名附件只重传待确认的，保存后留下失败的文件，不重发文字", async () => {
    const dialog = await attachments("book-one", "book-two", "book-three");
    const uploads: string[][] = [], queries: string[] = [], notes: unknown[] = [];
    await page.route("**/api/sources/upload?*", r => {
      queries.push(new URL(r.request().url()).search);
      uploads.push(r.request().postDataBuffer()!.toString().match(/book-\w+/g) ?? []);
      const results = uploads.length === 1 ? [saved, held, { name: "说明.md", error: "解析失败" }] : [saved];
      return r.fulfill({ json: { results } });
    });
    await page.route("**/api/sources/text", r => {
      notes.push(r.request().postDataJSON());
      return r.fulfill({ json: { ingestRun: null } });
    });
    await dialog.getByRole("checkbox").click();
    await dialog.locator("textarea").fill("三份附件");
    await dialog.press("Control+Enter");
    await page.getByRole("button", { name: "先存成仅私下" }).click();
    await page.waitForFunction(() => !document.querySelector('[role="dialog"][aria-busy="true"]'));
    expect(uploads).toEqual([["book-one", "book-two", "book-three"], ["book-two"]]);
    expect(await dialog.locator(".files .badge").count()).toBe(1);
    expect(await dialog.locator("textarea").inputValue()).toBe("");
    await dialog.press("Control+Enter");
    await dialog.waitFor({ state: "hidden" });
    expect(uploads[2]).toEqual(["book-three"]);
    expect(queries).toEqual(["?space=personal&ingest=0", "?space=personal&ingest=0&unseen=1", "?space=personal&ingest=0"]);
    expect(notes).toEqual([{ space: "personal", text: "三份附件", ingest: false }]);
  });

  it("取消先存成仅私下后保留未保存的附件", async () => {
    const dialog = await attachments("one", "two");
    const first = await hold("/api/sources/upload?*");
    await dialog.press("Control+Enter");
    await first.reply({ results: [saved, held] });
    await page.getByRole("alertdialog").getByRole("button", { name: "取消" }).click();
    expect(await dialog.locator(".files .badge").count()).toBe(1);
    expect(await dialog.getAttribute("aria-busy")).toBe("false");
  });

  it("手机端的长文件名不把移除和保存按钮挤出窗口", async () => {
    await notifications();
    await page.keyboard.press("Control+j");
    const dialog = page.getByRole("dialog", { name: "保存材料" });
    const name = "退款金额核验说明和上线前必读文档（含跨团队评审记录，未定稿）.md";
    await dialog.locator("input[type=file]").setInputFiles({ name, mimeType: "text/markdown", buffer: Buffer.from("content") });
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await dialog.locator("button").evaluateAll(buttons => buttons.every(button => button.getBoundingClientRect().right <= innerWidth))).toBe(true);
    await dialog.getByRole("button", { name: "移除 " + name }).click();
    expect(await dialog.locator(".files").count()).toBe(0);
  });

  it("附件成功但网址失败时只重试网址，切换页面空间不改草稿目标", async () => {
    const dialog = await attachments("one");
    const uploads: string[] = [], urls: unknown[] = [];
    await page.route("**/api/sources/upload?*", r => {
      uploads.push(new URL(r.request().url()).search);
      return r.fulfill({ json: { results: [saved] } });
    });
    await page.route("**/api/sources/url", r => {
      urls.push(r.request().postDataJSON());
      return r.fulfill(urls.length === 1 ? { status: 500, json: { error: "无法读取网页" } } : { json: { ingestRun: null } });
    });
    const url = "https://example.com/article";
    await dialog.locator("textarea").fill(url);
    const organize = dialog.getByRole("checkbox");
    await organize.click();
    expect(await organize.getAttribute("aria-checked")).toBe("false");
    await organize.press("Control+Enter");
    await page.getByText("无法读取网页", { exact: false }).waitFor();
    expect(await dialog.locator(".files .badge").count()).toBe(0);
    await dialog.press("Escape");
    await page.getByRole("button", { name: "打开菜单" }).click();
    await page.getByRole("combobox", { name: "当前空间" }).click();
    await page.getByRole("option", { name: /示例商城/ }).click();
    await page.locator(".space-pick").getByText("示例商城").waitFor();
    await page.keyboard.press("Control+j");
    expect(await dialog.locator("textarea").inputValue()).toBe(url);
    await dialog.press("Control+Enter");
    await dialog.waitFor({ state: "hidden" });
    expect(uploads).toEqual(["?space=personal&ingest=0"]);
    const request = { space: "personal", url, ingest: false };
    expect(urls).toEqual([request, request]);
  });

  it("离开登录页后，旧会话的结果不能把人从分享页带走", async () => {
    const old = await hold("/api/auth/session?*");
    await page.route("**/api/share/demo", r => r.fulfill({ json: share("新分享") }));
    await page.goto(origin + "/#/login?return=/notifications");
    await old.pending;
    await page.goto(origin + "/#/share/demo");
    await page.getByRole("heading", { name: "新分享" }).waitFor();
    await old.reply({ ...session, user: { status: "active" } });
    await page.waitForLoadState("networkidle");
    expect(new URL(page.url()).hash).toBe("#/share/demo");
  });

  it("离开登录页时取消尚未输入的令牌，不在下一页继续询问", async () => {
    await page.route("**/api/auth/session?*", r => r.fulfill({ json: session }));
    await page.goto(origin + "/#/login");
    await page.getByRole("button", { name: "输入令牌" }).click();
    await page.getByRole("alertdialog").waitFor();
    await notifications();
    expect(await page.getByRole("alertdialog").count()).toBe(0);
  });

  async function account() {
    const user = { id: "demo", name: "测试成员", role: "member", status: "active" };
    const data: Record<string, unknown> = {
      "/api/me": { ...user, perms: [], caps: [], spaceCaps: {}, spaces: ["personal"] },
      "/api/modules": [], "/api/modules/context": { activeContextIds: [] },
      "/api/spaces": [{ id: "personal", name: "个人空间", kind: "personal" }],
      "/api/plugins": [], "/api/notifications": { unread: 0 },
      "/api/auth/account": { user, via: "token", identities: [], sessions: [], providers: [] },
      "/api/auth/connections": { available: [], connections: [], may: false },
      "/api/auth/tokens": { tokens: [] }, "/api/me/sessions/settings": null, "/api/notify/outlets": { outlets: [] },
      "/api/credentials": { credentials: [] }, "/api/me/agent-accounts": { supported: false, backends: [] },
      "/api/ai/member-sources": { sources: [] }, "/api/ai/decision/thresholds/mine": { scenes: [] },
    };
    const calls: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (/^\/api\/(shares|settings)/.test(url.pathname)) calls.push(`${request.method()} ${url.pathname}${url.search}`);
    });
    await page.route(origin + "/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/events") return route.fulfill({ status: 204 });
      return path in data ? route.fulfill({ json: data[path] }) : route.fallback();
    });
    await page.goto(origin + "/#/account");
    await page.getByRole("heading", { name: "我的分享链接" }).waitFor();
    expect(calls).toEqual([]);
    return calls;
  }

  const link = { id: "one", title: "第一份", createdAt: "2026-12-21T10:00:00Z", origin: "评审", labels: [], views: 2 };
  it.each([1440, 390])("账号只能管理自己的分享，空筛选能继续往前翻，失败可重试（%i）", async width => {
    await page.setViewportSize({ width, height: 844 });
    const calls = await account();
    const next = "page-2";
    await page.route("**/api/shares", r => r.fulfill({ json: { shares: [{ ...link, expired: true }], hasMore: true, nextCursor: next, webUrl: false, expiryDays: 7 } }));
    await page.route("**/api/shares/two", r => r.fulfill({ json: { ok: true } }));
    await page.getByRole("button", { name: "查看和撤销" }).click();
    const more = page.getByRole("button", { name: "加载更早的分享" });
    await more.waitFor();
    expect(await page.getByText("没有有效的分享。", { exact: false }).count()).toBe(0);
    expect(await page.getByText(/去设备页填|新分享的有效期/).count()).toBe(0);
    await page.getByLabel("筛选分享").fill("旧分享");
    const older = await hold("/api/shares?cursor=" + next);
    await more.click();
    await older.reply({}, 503);
    const retry = await hold("/api/shares?cursor=" + next);
    await page.getByRole("alert").filter({ hasText: "读不到分享" }).getByRole("button", { name: "重试" }).click();
    await retry.reply({ shares: [{ ...link, id: "two", title: "旧分享" }], hasMore: false, nextCursor: null });
    const revoke = page.getByRole("button", { name: "撤销 旧分享" });
    await revoke.click();
    await page.getByRole("alertdialog").getByRole("button", { name: "取消" }).click();
    expect(calls.some(c => c.startsWith("DELETE"))).toBe(false);
    await revoke.click();
    await page.getByRole("alertdialog").getByRole("button", { name: "撤销" }).click();
    await revoke.waitFor({ state: "hidden" });
    await page.getByRole("radio", { name: "全部", exact: true }).click();
    await page.locator(".share .sh-status", { hasText: "已撤销" }).waitFor();
    await page.getByLabel("筛选分享").fill("");
    expect(await page.locator(".share.dead").count()).toBe(2);
    expect(calls).toEqual(["GET /api/shares", "GET /api/shares?cursor=page-2", "GET /api/shares?cursor=page-2", "DELETE /api/shares/two"]);
  });

  it("重新展开我的分享时忽略上一次的答复，兼容没有游标的服务", async () => {
    await account();
    const first = await hold("/api/shares");
    const button = page.locator(".row", { has: page.getByRole("heading", { name: "我的分享链接" }) }).getByRole("button");
    await button.click();
    await first.pending;
    await button.click();
    const current = await hold("/api/shares");
    await button.click();
    await current.reply({ shares: [link], webUrl: true, expiryDays: 0 });
    await first.reply({ shares: [{ ...link, title: "过时副本" }], hasMore: true, nextCursor: "old" });
    expect(await page.locator(".share .sh-title").allTextContents()).toEqual(["第一份"]);
    expect(await page.getByRole("button", { name: "加载更早的分享" }).count()).toBe(0);
  });
});
