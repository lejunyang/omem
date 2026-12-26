import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { overflowIssues } from "../../../scripts/overflow-check.ts";

const origin = "http://fixture.invalid";
const presets = [{ id: "personal-notes", label: "个人笔记" }, { id: "team-development", label: "团队研发" }, { id: "on-call", label: "值班" }];
const revision = (version: number) => String(version).repeat(64);
const kind = (id: string, label: string) => ({
  id, label, owner: id, requires: [], switchable: true, configuredEnabled: true,
  effectiveEnabled: true, effectiveReason: null, nextEnabled: true, nextReason: null,
});

const active = { status: 200, body: { activeContextIds: ["sources", "pages", "metrics"] } };
async function fixture(page: Page, access: "owner" | "edit" | "view" | "none", runtime: { status: number; body: unknown } = active) {
  const calls: string[] = [], writes: unknown[] = [], errors: string[] = [];
  const view = access !== "none", edit = access === "owner" || access === "edit";
  let enabled = false, version = 1, presetId: string | null = null;
  const context = () => ({
    restartRequired: enabled, unknown: [], refused: [], kinds: [
      { ...kind("sources", "材料"), switchable: false },
      { ...kind("memory", "记忆"), configuredEnabled: enabled, effectiveEnabled: false, effectiveReason: "config", nextEnabled: enabled, nextReason: enabled ? null : "config" },
      { ...kind("pages", "页面"), owner: "wiki" },
      { ...kind("items", "事项"), effectiveEnabled: false, effectiveReason: "module", nextEnabled: false, nextReason: "module", blockedBy: "items" },
      { ...kind("lines", "工作线"), effectiveEnabled: false, effectiveReason: "requires items", nextEnabled: false, nextReason: "requires items", requires: ["items"] },
    ],
  });
  const data: Record<string, unknown> = {
    "/api/me": { id: "demo", role: access === "owner" ? "owner" : "member", spaces: null, perms: [], modulesOff: [],
      caps: [...(view ? ["settings.system.view"] : []), ...(edit ? ["settings.system.edit"] : [])],
      spaceCaps: { "wiki.view": "*", "memories.view": "*", "items.view": "*" } },
    "/api/modules": ["memory", "wiki", "lines", "telegram", "onebot", "metrics"].map(id => ({ id, label: id })),
    "/api/memory-folders": { folders: [], unfiled: {} },
    "/api/wiki/personal": { nav: [], pages: [], aliases: [], stalePages: [] }, "/api/runs": { runs: [] },
    "/api/wiki/personal/sections": { sections: [], problems: [] },
    "/api/spaces": [{ id: "personal", kind: "personal", name: "个人空间", settings: {} }],
    "/api/spaces/personal": { guide: "", content: [] }, "/api/access/roles": { roles: [] },
    "/api/auth/account": { user: { id: "demo", role: "owner", name: "小林" }, via: "local", identities: [], sessions: [],
      providers: [{ id: "lark", label: "飞书登录" }, { id: "sample", label: "示例登录" }] },
    "/api/auth/connections": { available: [], connections: [], may: true }, "/api/auth/watches": { watches: [] },
    "/api/auth/tokens": { tokens: [] }, "/api/me/sessions/settings": null,
    "/api/credentials": { credentials: [] }, "/api/me/agent-accounts": { supported: false, owner: true, backends: [] },
    "/api/ai/member-sources": { sources: [] },
    "/api/settings/sections": { keys: {}, ownerOnly: [], sections: { system: { view, edit } } },
    "/api/settings": { config: { auth: {}, telegram: {}, onebot: {}, lark: { capture: {}, guests: {}, commands: {}, invite: {} }, mentions: {}, agents: {}, replies: {} } },
    "/api/notifications": { unread: 0 }, "/api/remote": null, "/api/requirements": { nodes: [] },
  };
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error" && /TypeError|ReferenceError/.test(message.text())) errors.push(message.text()); });
  page.setDefaultTimeout(6000);
  await page.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    if (path === "/" || path.startsWith("/assets/")) return route.fulfill({ path: `web/dist${path === "/" ? "/index.html" : path}` });
    if (path === "/api/events") return route.fulfill({ status: 204 });
    calls.push(path);
    const json = (body: unknown, status = 200) => route.fulfill({ json: body, status });
    if (request.method() !== "GET") writes.push([path, request.postDataJSON()]);
    if (path === "/api/modules/context") return json(runtime.body, runtime.status);
    if (path === "/api/context") {
      if (request.method() === "PUT") enabled = request.postDataJSON().enabled;
      return json(context());
    }
    if (path === "/api/presets") return json({ presets, presetId });
    if (path.endsWith("/preview")) {
      const id = path.split("/")[3], blocking = id === "personal-notes";
      return json({ presetId: id, revision: revision(version), status: blocking ? "blocked" : "ready", requiresRestart: true,
        changes: [{ phase: "config", path: "context.memory", previous: false, next: true }, { phase: "schedules", path: "memory-review", previous: null, next: false }],
        conflicts: [{ phase: "config", path: "context.memory", code: blocking ? "unavailable" : "override", blocking }],
        warnings: ["existing-reply-authorization"], channels: [{ id: "lark", connected: false }],
      });
    }
    if (path.endsWith("/apply")) {
      if (version++ === 1) return json({ error: "预设涉及的设置已变化，请重新预览" }, 409);
      presetId = path.split("/")[3];
      return json({ status: "saved", requiresRestart: true, scheduleChanges: 1, skipped: [] });
    }
    return json(path in data ? data[path] : []);
  });
  return { calls, writes, errors };
}

const testBuiltWeb = process.env.OMEM_TEST_BUILT_WEB === "1";
const built = it.runIf(testBuiltWeb);
// Each browser.newPage() owns a fresh context. Closing the page discards its cookies, routes and storage.
let browser: Browser;
beforeAll(async () => {
  if (testBuiltWeb) browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
}, 30_000);
afterAll(async () => { await browser?.close(); });

built.each([1440, 390])("普通成员有记忆和 Wiki 权限，模块都开，仅记忆种类关闭（%i）", async width => {
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  try {
    const { calls, writes, errors } = await fixture(page, "none");
    const memory = ".side a[href='#/memory']";
    await page.addInitScript(selector => {
      new MutationObserver(() => {
        if (document.querySelector(selector)) document.documentElement.dataset.memoryShown = "yes";
      }).observe(document, { childList: true, subtree: true });
    }, memory);
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/modules/context", async route => { await waiting; await route.fallback(); }, { times: 1 });
    const pending = page.waitForRequest("**/api/modules/context");
    const modules = page.waitForResponse("**/api/modules");
    await page.goto(`${origin}/#/memory`);
    await pending;
    await (await modules).finished();
    await page.getByRole("status", { name: "加载中" }).waitFor();
    expect(await page.locator(".side nav a, main h1").count()).toBe(0);
    expect(new URL(page.url()).hash).toBe("#/memory");
    release();
    await page.waitForURL(url => url.hash === "#/ask");
    const wiki = page.locator(".side a[href='#/wiki']");
    await wiki.waitFor({ state: "attached" });
    if (width === 390) await page.getByRole("button", { name: "打开菜单" }).click();
    await wiki.click();
    await page.getByText(/还没有 Wiki/).waitFor();
    expect(await page.locator("html").getAttribute("data-memory-shown")).toBeNull();
    expect(calls.filter(path => path === "/api/modules/context")).toHaveLength(1);
    expect(calls).toContain("/api/wiki/personal");
    expect(calls.filter(path => /^\/api\/(memories|memory-|settings|presets|context)/.test(path))).toEqual([]);
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await page.close(); }
}, 30_000);

built.each([
  { name: "记忆开启", status: 200, body: { activeContextIds: [...active.body.activeContextIds, "memory"] }, outcome: "open" },
  { name: "生效列表为空", status: 200, body: { activeContextIds: [] }, outcome: "redirect" },
  // 读不到生效列表不拦住页面：种类都按开着，右下角提示一次。
  { name: "接口不在", status: 404, body: { error: "未找到接口" }, outcome: "notice" },
  { name: "读取被拒", status: 403, body: { error: "无权读取" }, outcome: "notice" },
  { name: "读取失败", status: 503, body: { error: "暂时不可用" }, outcome: "notice" },
  { name: "响应缺少列表", status: 200, body: {}, outcome: "notice" },
])("普通成员冷启动直达记忆：$name", async runtime => {
  const page = await browser.newPage();
  try {
    const { calls, writes, errors } = await fixture(page, "none", runtime);
    await page.goto(`${origin}/#/memory`);
    const opens = runtime.outcome === "open" || runtime.outcome === "notice";
    if (opens) {
      await page.getByRole("heading", { name: "记忆", exact: true }).waitFor();
      await expect.poll(() => calls).toContain("/api/memories");
    } else {
      await page.waitForURL(url => url.hash === "#/ask");
      await page.locator(".side a[href='#/ask']").waitFor();
    }
    expect(await page.locator(".toast.error", { hasText: "没取到哪些知识种类开着" }).count()).toBe(runtime.outcome === "notice" ? 1 : 0);
    expect(await page.locator("main .err").count()).toBe(0);
    expect(await page.locator(".side a[href='#/memory'], .side a[href='#/wiki']").count()).toBe(opens ? 2 : 0);
    expect(await page.locator(".side a[href='#/items'], .side a[href='#/settings']").count()).toBe(0);
    if (!opens) expect(calls).not.toContain("/api/memories");
    expect(calls).toContain("/api/modules/context");
    expect(calls).not.toContain("/api/context");
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await page.close(); }
}, 30_000);

built.each([1440, 390])("知识开关、预设确认、关闭态与直达（%i）", async width => {
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  try {
    const { calls, writes, errors } = await fixture(page, "owner");
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/modules", async route => { await waiting; await route.fallback(); }, { times: 1 });
    const loading = page.waitForRequest("**/api/modules");
    await page.goto(`${origin}/#/settings?tab=context`);
    await loading;
    expect(await page.locator(".side a[href='#/memory'], #set-context, #set-presets").count()).toBe(0);
    release();
    const control = page.getByRole("switch", { name: "记忆", exact: true });
    await control.waitFor();
    expect(await page.getByRole("switch", { name: "材料" }).getAttribute("aria-disabled")).toBe("true");
    expect(await page.locator("#set-context").innerText()).toContain("需要事项");
    expect(await page.locator(".side a[href='#/memory']").count()).toBe(0);
    expect(await page.locator(".side a[href='#/wiki']").count()).toBe(1);
    await control.click();
    await page.locator("#set-context [role=status]").waitFor();
    expect(await control.getAttribute("aria-checked")).toBe("true");
    expect(await page.locator(".side a[href='#/memory']").count()).toBe(0);
    await control.click();
    await page.locator("#set-context [role=status]").waitFor({ state: "detached" });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("预览差异").click();
    await page.getByText("以下冲突", { exact: false }).waitFor();
    expect(await button("保存预设").isDisabled()).toBe(true);
    await page.getByRole("radio", { name: "团队研发" }).click();
    await button("预览差异").click();
    await page.getByText("覆盖已有设置").waitFor();
    await page.getByRole("radio", { name: "值班" }).click();
    expect(await button("保存预设").count()).toBe(0);
    await button("预览差异").click();
    await button("保存预设").waitFor();
    expect(await overflowIssues(page)).toEqual([]);
    for (const version of [1, 2]) {
      await button("保存预设").click();
      await page.getByRole("alertdialog").waitFor();
      expect(await page.getByRole("alertdialog").innerText()).toContain(revision(version).slice(0, 12));
      await button("确认保存").click();
      if (version === 1) {
        await page.getByText(/设置已变化/).waitFor();
        expect(await button("保存预设").count()).toBe(0);
        await button("重新预览").click();
      }
    }
    await page.getByText("上次保存：值班。").waitFor();
    await page.getByText(/预设已保存。请手动重启服务/).waitFor();
    expect(await page.getByText(/定时任务等待重启/).count()).toBe(0);
    expect(await overflowIssues(page)).toEqual([]);
    for (const [tab, card] of [["connect", "platforms"], ["lark", "telegram"], ["reply", "others"]]) {
      await page.goto(`${origin}/#/settings?tab=${tab}`);
      await page.locator(`#set-${card}`).waitFor({ state: "attached" });
      expect(await page.locator("#set-lark-docs, #set-lark-bot, #set-guests, #set-mentions, #set-commands, #set-invite").count()).toBe(0);
      if (tab === "lark") expect(await page.locator("#set-onebot").count()).toBe(1);
      expect(await overflowIssues(page)).toEqual([]);
    }
    await page.goto(`${origin}/#/settings?tab=spaces&space=personal`);
    await page.getByText(/材料变化后自动检查/).waitFor({ state: "attached" });
    expect(await page.getByLabel("这个空间的技能").count()).toBe(0);
    expect(calls).not.toContain("/api/skills");
    await page.goto(`${origin}/#/account?connect=lark&scopes=demo`);
    await page.getByText("示例登录").waitFor();
    expect(await page.getByText(/飞书登录|去飞书授权/).count()).toBe(0);
    for (const path of ["/memory", "/work/demo", "/rules", "/uidesign/specs", "/listen/demo", "/flows", "/items/demo/flow", "/sources/kb", "/code/demo"]) {
      await page.goto(`${origin}/?cold=${encodeURIComponent(path)}#${path}`);
      await page.waitForURL(url => url.hash === "#/ask");
    }
    await page.goto(`${origin}/#/insights?tab=omem`);
    const tabs = page.getByRole("radiogroup", { name: "看哪类数据" });
    await tabs.getByRole("radio", { name: "工作指标", exact: true, checked: true }).waitFor();
    expect(await tabs.getByRole("radio").count()).toBe(1);
    expect(await page.getByRole("radio", { name: "omem 自己" }).count()).toBe(0);
    expect(calls.filter(path => /^\/api\/(lark|mentions|listen|rules|work|flows|memories|uidesign|insights)(\/|$)/.test(path))).toEqual([]);
    expect(writes).toEqual([
      ["/api/context", { id: "memory", enabled: true }], ["/api/context", { id: "memory", enabled: false }],
      ["/api/presets/personal-notes/preview", {}], ["/api/presets/team-development/preview", {}],
      ...[1, 2].flatMap(version => [["/api/presets/on-call/preview", {}], ["/api/presets/on-call/apply", { revision: revision(version) }]]),
    ]);
    expect(errors).toEqual([]);
  } finally { await page.close(); }
}, 90_000);

built.each(["none", "view", "edit"] as const)("成员的系统设置权限：%s", async access => {
  const page = await browser.newPage();
  try {
    const { calls, writes, errors } = await fixture(page, access);
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/settings/sections", async route => { await promise; await route.fallback(); });
    const loading = access === "none" ? null : page.waitForRequest("**/api/settings/sections");
    await page.goto(`${origin}/#/settings?tab=context`);
    await loading;
    expect(await page.locator("#set-context, #set-presets").count()).toBe(0);
    expect(calls).not.toContain("/api/context");
    release();
    if (access === "none") {
      await page.waitForURL(url => url.hash === "#/ask");
      expect(calls).not.toContain("/api/context");
    } else {
      const control = page.getByRole("switch", { name: "记忆", exact: true });
      await control.waitFor();
      expect(await control.getAttribute("aria-disabled")).toBe(access === "view" ? "true" : null);
      await control.press("Space");
      if (access === "edit") await page.locator("#set-context [role=status]").waitFor();
    }
    expect(writes).toEqual(access === "edit" ? [["/api/context", { id: "memory", enabled: true }]] : []);
    expect(calls).not.toContain("/api/presets");
    expect(errors).toEqual([]);
  } finally { await page.close(); }
}, 30_000);
