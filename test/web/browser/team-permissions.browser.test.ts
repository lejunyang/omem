import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { build } from "vite";
import vue from "@vitejs/plugin-vue";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkWikiPlanning } from "./wiki-planning.ts";
import { sdkAlias } from "../../../web/vite-plugin-pages.ts";

const executable = process.env.CHROMIUM || chromium.executablePath();
const entry = `
import { createApp } from "vue";
import { createRouter, createWebHashHistory } from "vue-router";
import App from "./src/App.vue";
import Insights from "./src/modules/insights/views/Insights.vue";
import Wiki from "./src/modules/wiki/views/Wiki.vue";
import Agents from "./src/modules/agent/views/Agents.vue";
import Settings from "./src/modules/settings/views/Settings.vue";
import { state } from "./src/store.ts";
import { runningModules } from "./src/lib/caps.ts";
import "./src/styles.css";
const router = createRouter({history:createWebHashHistory(), routes: [
  {path:"/insights", component: Insights}, {path:"/wiki/:space?/:slug(.*)*", component: Wiki},
  {path:"/agents",component:Agents}, {path:"/settings",component:Settings},
  {path:"/:rest(.*)",component:{render(){return null}}}
]});
window.addEventListener("fixture-update", ({detail}) => {
  if (detail.me) Object.assign(state.me, detail.me);
  if (detail.modules) runningModules.value = detail.modules.map(id => ({id}));
});
createApp(App).use(router).mount("#app");
`;
const spaceCaps = { "wiki.view": ["a"], "wiki.review.view": ["a"] };
const modules = ["insights", "metrics", "wiki", "skills"];
const totals = { runs: 3, reportedRuns: 2, inputTokens: 0, outputTokens: 12, totalTokens: 12 };
const missing = { runs: 1, reportedRuns: 0, inputTokens: null, outputTokens: null, totalTokens: null };
const api = "/api/insights/usage";
const base = "http://fixture.invalid/";
const demo = { id: "sample", role: "member", name: "小林", perms: [], spaces: ["a", "b"], manages: [] as string[], wiki: [] as string[], caps: [] as string[], spaceCaps: {} };
type Viewer = Partial<typeof demo>;
const role = { name: "项目协作", scope: "global", description: "", permissions: ["listen.own", "skills.own", "agents.view"] };
const keys = ["listen.own", "skills.own", "agents.view", ...Array.from({ length: 62 }, (_, i) => "work.sample" + i), "insights.all.view", "metrics.edit", "wiki.review.view"];
const catalog = keys.map(key => ({ key, area: key.slice(0, key.lastIndexOf(".")), name: key, description: "", presets: [],
  scope: key.startsWith("wiki.") || key.startsWith("metrics.") ? "space" : "global", assignment: key.endsWith(".own") ? "member-assist" : "role", explicitOnly: key === "insights.all.view" }));

describe.skipIf(!existsSync(executable))("team access in the web app with intercepted APIs", () => {
  let browser: Browser;
  const files = new Map<string, { body: string | Buffer; contentType: string }>();
  beforeAll(async () => {
    const input = resolve("web/fixture.js");
    const result = await build({
      configFile: false, publicDir: false, logLevel: "error", resolve: { alias: sdkAlias },
      plugins: [vue(), { name: "team-fixture", resolveId: id => id === input ? input : null, load: id => id === input ? entry : null }],
      build: { write: false, minify: false, target: "es2022", cssCodeSplit: false, rollupOptions: { input, output: { entryFileNames: "fixture.js", assetFileNames: "[name][extname]" } } },
    });
    const built = Array.isArray(result) ? result[0] : result;
    if (!("output" in built)) throw new Error("Missing web assets");
    for (const file of built.output) files.set("/" + file.fileName, file.type === "chunk" ? { body: file.code, contentType: "text/javascript" }
      : { body: Buffer.from(file.source), contentType: file.fileName.endsWith(".css") ? "text/css" : "application/octet-stream" });
    browser = await chromium.launch({ executablePath: executable });
  }, 90000);
  afterAll(async () => { await browser?.close(); });

  async function open(path: string, initial: Viewer, lang = "zh-CN") {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", serviceWorkers: "block" });
    page.setDefaultTimeout(6000);
    const me = { ...demo, ...initial };
    const calls: string[] = [], errors: string[] = [], saves: { permissions: string[] }[] = [];
    const update = async (change: { me?: Viewer; modules?: string[] }) => {
      Object.assign(me, change.me);
      await page.evaluate(detail => window.dispatchEvent(new CustomEvent("fixture-update", { detail })), change);
    };
    page.on("pageerror", err => errors.push(err.message));
    await page.route("**/*", async route => {
      const req = route.request();
      const { origin, pathname: p, searchParams: q, search } = new URL(req.url());
      if (origin + "/" !== base) return route.abort();
      if (p === "/") return route.fulfill({ contentType: "text/html", body: `<html lang="${lang}"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/style.css"><body><div id="app"></div><script type="module" src="/fixture.js"></script></body></html>` });
      if (files.has(p)) return route.fulfill(files.get(p)!);
      if (!p.startsWith("/api/")) return route.abort();
      calls.push(p + search);
      const json = (json: unknown) => route.fulfill({ json });
      if (p === "/api/me") return json(me);
      if (p === "/api/modules") return json(modules.map(id => ({ id })));
      if (p === "/api/modules/context") return json({ activeContextIds: ["pages", "metrics", "skills"] });
      if (p === "/api/spaces") return json([{ id: "a", name: "项目 A", kind: "project" }, { id: "b", name: "项目 B", kind: "project" }]);
      if (p === "/api/notifications") return json({ unread: 0 });
      if (p === api) return json({ scope: q.get("scope"), from: q.get("from") || "2026-11-23", to: q.get("to") || "2026-12-22", timezone: "Asia/Tokyo",
        canViewAll: me.role === "owner" || me.caps.includes("insights.all.view"), totals, daily: [{ day: "2026-12-22", ...missing }],
        models: [{ model: "sample-model", ...totals }], members: [{ name: "小王", ...totals }, { name: "小王", ...missing }] });
      if (p === "/api/insights/overview") return json({ groups: [], index: [], keys: [], owner: false, scenes: [], generatedAt: "2026-12-22" });
      if (p === "/api/metrics") return json(["a", "b"].map(id => ({ id, spaceId: id, name: "指标" + id, unit: "次", why: "测试指标", source: "demo", query: "", status: "proposed", schedule: "daily", spark: [], createdAt: "2026-12-22" })));
      if (p === "/api/metrics/scripts") return json([]);
      if (p.startsWith("/api/metrics/")) return json({ charts: [], points: [], table: { labels: [], series: [] } });
      if (p === "/api/wiki/a") return json({ pages: [], aliases: [], stalePages: [], nav: [] });
      if (p === "/api/wiki/a/sections") return json({ sections: [], problems: [] });
      if (p === "/api/wiki/a/questions") {
        const last = q.get("offset") === "50", query = q.get("q"), lapsed = q.get("status") === "lapsed";
        const questions = Array.from({ length: query || last || lapsed ? 1 : 50 }, (_, i) => ({
          id: "q" + (last ? 50 : i), page: "demo", question: lapsed ? "过期的问题" : last || query ? "验收用哪份合同？" : i ? `节点 ${i}` : "何时验收？",
          status: lapsed ? "lapsed" : "open", refs: [],
        }));
        return json({ counts: { demo: 51 }, total: query || lapsed ? 1 : 51, questions: q.get("limit") === "0" ? [] : questions });
      }
      if (p === "/api/wiki/a/coverage") return json({ total: 2, covered: 1, uncovered: [], perSpace: 1 });
      if (p === "/api/skills") return json([{ name: "demo", description: "测试说明", group: "test", status: "active" }, { name: "private", status: "draft" }]);
      if (p === "/api/skills/demo") return json({ name: "demo", status: "active", body: "已发布的测试正文" });
      if (p === "/api/settings/sections") return json({ sections: { members: { view: me.caps.includes("settings.members.view"), edit: me.caps.includes("settings.members.edit") } }, keys: { members: "members" }, ownerOnly: ["auth"] });
      if (p === "/api/settings") return json({ config: { members: { librarySpace: "a" } } });
      if (p === "/api/access/roles" && req.method() === "GET") return json({ roles: [{ ...role, id: "basic", builtin: true }, { ...role, id: "custom", builtin: false }], global: {}, space: {} });
      if (p.startsWith("/api/access/roles") && req.method() !== "GET") { saves.push(req.postDataJSON()); return json({}); }
      if (p === "/api/capabilities") return json(catalog);
      if (p === "/api/members/assist") return json({ defaults: { listen: true, skills: false, uses: [] }, people: {}, members: [] });
      if (p === "/api/users") return json([{ id: "m", name: "小夏", status: "active", role: "member", canEditMemberships: true, identities: [], spaces: [
        { space: "personal-project", name: "项目组", kind: "project", role: "reader" },
        { space: "mine", name: "个人资料", kind: "personal", role: "manager" },
        { space: "b", name: "项目 B", kind: "project", role: "reader" },
      ] }]);
      if (p === "/api/members/m/capabilities") return json({ preset: "member", overrides: [], effective: {} });
      if (p === "/api/credentials/all" || p === "/api/agent-accounts" || p === "/api/remote") return route.fulfill({ status: 403, json: {} });
      if (p === "/api/events") return route.abort();
      return json([]);
    });
    await page.goto(base + "#" + path);
    const done = async () => { await page.close(); expect(errors).toEqual([]); };
    return { page, calls, saves, update, done };
  }

  async function checkLayout(page: Page) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.locator(".usage, .editor").first().evaluate(el => el.scrollWidth - el.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    }
  }

  it("defaults to self, isolates aggregate deep links, and drops a late response after revocation", async () => {
    const { page, calls, update, done } = await open("/insights", { caps: ["insights.all.view"] });
    await page.getByText("sample-model").waitFor();
    expect(calls.filter(c => c.startsWith("/api/insights"))).toEqual([api + "?scope=self"]);
    expect(await page.locator('a[href="#/insights"]').count()).toBeGreaterThan(0);
    expect(await page.getByText("小王").count()).toBe(0);
    expect(await page.getByText("工作指标").count()).toBe(0);
    await page.goto(base + "#/insights?scope=all&from=2026-12-01&to=2026-12-22&detail=run&tab=omem");
    await page.getByText("小王").first().waitFor();
    expect(calls).toContain(api + "?scope=all&from=2026-12-01&to=2026-12-22");
    expect(await page.getByText("小王").count()).toBe(2);
    expect(await page.locator(".breakdown a,.breakdown button").count()).toBe(0);
    expect(await page.getByRole("table", { name: "成员" }).innerText()).toContain("未上报");
    expect(await page.getByRole("cell", { name: "0", exact: true }).count()).toBeGreaterThan(0);
    await checkLayout(page);
    let release!: () => void;
    const late = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/usage?scope=all*", async route => {
      await late;
      await route.fulfill({ json: { scope: "all", canViewAll: true, totals, daily: [], models: [], members: [{ name: "迟到结果", ...totals }] } });
    });
    const waiting = page.waitForRequest("**/usage?scope=all");
    await page.getByText("最近 30 天").click();
    await waiting;
    expect(await page.getByText("小王").count()).toBe(0);
    await update({ me: { caps: [], spaceCaps: { "metrics.view": ["a"] } } });
    await page.getByText("sample-model").waitFor();
    const received = page.waitForResponse("**/usage?scope=all");
    release();
    await received;
    await page.goto(base + "#/insights?scope=all&detail=secret");
    await page.waitForURL(/scope=self/);
    expect(await page.getByText("迟到结果").count()).toBe(0);
    expect(await page.getByText("所有成员").count()).toBe(0);
    expect(calls.filter(c => /^\/api\/(insights|metrics|runs)/.test(c)).every(c => c.startsWith(api))).toBe(true);
    await update({ modules: ["metrics"] });
    await page.getByText("指标a").waitFor();
    expect(await page.getByText("我的用量").count()).toBe(0);
    await update({ modules: [] });
    await page.waitForURL(/#\/ask$/);
    expect(await page.locator('a[href="#/insights"]').count()).toBe(0);
    await done();
  });

  it("checks each space before offering decisions or changing collection", async () => {
    const { page, calls, update, done } = await open("/insights?tab=work", { spaceCaps: { "metrics.view": "*", "metrics.edit": ["a"] } });
    await page.getByText("指标b").click();
    await page.getByRole("region", { name: "指标b的详情" }).waitFor();
    expect(await page.locator(".md-acts,.c-group-head button,.confirm-head button").count()).toBe(0);
    expect(await page.locator(".c-acts").count()).toBe(1);
    expect(calls).not.toContain("/api/metrics/scripts");
    await page.getByText("指标a").click();
    await page.getByRole("button", { name: "改", exact: true }).click();
    await page.locator(".edit").waitFor();
    await update({ me: { spaceCaps: {} } });
    await page.getByText("sample-model").waitFor();
    expect(await page.locator(".edit,.metrics-board").count()).toBe(0);
    expect(calls).not.toContain("/api/metrics/files");
    const overview = page.waitForResponse("**/insights/overview*");
    await page.getByText("omem 自己", { exact: true }).click();
    await overview;
    await done();
  });

  it("keeps Wiki review read-only and never probes review endpoints for readers", async () => {
    const { page, calls, update, done } = await open("/wiki/a?questions=1", { spaceCaps: { "wiki.view": ["a"] } });
    await page.getByText("「项目 A」还没有 Wiki").waitFor();
    expect(calls.some(c => /questions|corrections|coverage|\/runs/.test(c))).toBe(false);
    await update({ me: { spaceCaps } });
    await page.getByText("何时验收？").waitFor();
    expect(await page.getByText(/我知道答案|重新核对|不用管|现在写这几份/).count()).toBe(0);
    await update({ me: { wiki: ["a"] } });
    await page.getByText("我知道答案").first().waitFor();
    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await page.getByText("验收用哪份合同？").waitFor();
    expect(await page.getByRole("button", { name: "下一页", exact: true }).isDisabled()).toBe(true);
    await page.getByRole("searchbox", { name: "筛选未决问题和过期问题" }).fill("合同");
    await page.getByText("共 1 条", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "下一页", exact: true }).count()).toBe(0);
    await page.getByRole("searchbox", { name: "筛选未决问题和过期问题" }).fill("");
    await page.getByText("何时验收？").waitFor();
    await update({ me: { wiki: [], spaceCaps: { "wiki.view": ["a"] } } });
    await page.getByText("何时验收？").waitFor({ state: "detached" });
    expect(await page.locator(".coverage").count()).toBe(0);
    await done();
  });

  it("Wiki 目录先检查再整理，冲突后按新预览提交，撤销写权限后关闭操作", async () => {
    const { page, update, done } = await open("/wiki/a", { wiki: ["a"], spaceCaps: { "wiki.view": ["a"] } });
    await page.getByText("「项目 A」还没有 Wiki").waitFor();
    expect(await page.getByRole("button", { name: "整理目录" }).count()).toBe(0);
    const row = { title: "退款规则", slug: "old/refund", flags: ["misplaced", "duplicate"], section: "规则", folder: "rules" };
    let revision = 0, fail = true;
    const posts: unknown[] = [];
    await page.route(base + "api/wiki/a**", async route => {
      const { pathname, searchParams } = new URL(route.request().url());
      const json = (json: unknown) => route.fulfill({ json });
      if (pathname === "/api/wiki/a") return json({ pages: [row], nav: [], stalePages: [], aliases: [] });
      if (pathname.endsWith("/sections") && searchParams.get("view") === "summary") return json({ count: 1, names: ["规则"], problemCount: 0 });
      if (pathname.endsWith("/sections")) return json({ sections: [{ name: "规则", id: "rules", folder: revision ? "rules/v1" : "rules", readers: [], answers: "怎么退", when: "退货", kind: "guide", body: "规则", pages: 1 }], problems: [] });
      if (pathname.endsWith("/sections/rules")) {
        revision++;
        return json({});
      }
      if (pathname.endsWith("/organization")) {
        if (fail) return route.fulfill({ status: 503, json: { error: "暂时无法检查" } });
        const filtered = searchParams.get("filter") === "duplicate";
        return json({ base: "v" + revision, total: 4, matches: filtered ? 1 : 2, misplaced: 1, unfiled: 0, flat: 1, duplicate: 1,
          rows: [{ ...row, folder: "rules/v" + revision }, ...(filtered ? [] : [{ title: "退款到账", slug: "refund", flags: ["flat"] }])] });
      }
      if (pathname.endsWith("/organize")) {
        posts.push(route.request().postDataJSON());
        if (revision++ === 1) return route.fulfill({ status: 409, json: { error: "提纲已变化。" } });
        return json({ id: "run" });
      }
      return route.fallback();
    });
    await page.reload();
    await page.getByRole("button", { name: "整理目录" }).click();
    const check = page.locator(".organization");
    await check.getByText(/暂时无法检查/).waitFor();
    fail = false;
    await check.getByRole("button", { name: "重新检查" }).click();
    await check.getByText("已检查 4 页，2 页有提示").waitFor();
    await page.locator(".sec").getByRole("button", { name: "改", exact: true }).click();
    await page.getByLabel("页面放在哪个目录").fill("rules/v1");
    await page.locator(".editing").getByRole("button", { name: "保存", exact: true }).click();
    await check.getByText(/rules\/v1/).waitFor();
    expect(posts).toEqual([]);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 850 });
      expect(await check.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await check.getByRole("radio", { name: "同名候选 1" }).click();
    await check.getByText("第 1–1 页，共 1 页").waitFor();
    expect(await check.getByText("退款到账").count()).toBe(0);
    await check.getByLabel("整理要求").fill(" 按原因分目录 ");
    const start = check.getByRole("button", { name: "开始整理" });
    await start.click();
    await check.getByText(/提纲已变化/).waitFor();
    await check.getByText(/rules\/v2/).waitFor();
    await start.evaluate(el => { if (el instanceof HTMLButtonElement) { el.click(); el.click(); } });
    await check.getByText("正在整理目录").waitFor();
    expect(posts).toEqual([{ base: "v1", focus: "按原因分目录" }, { base: "v2", focus: "按原因分目录" }]);
    await update({ me: { wiki: [] } });
    await check.waitFor({ state: "detached" });
    await done();
  });

  it("Wiki 先规划后选页，过期重看，继续调查只传所选业务范围", async () => {
    const { page, update, done } = await open("/wiki/a", { wiki: ["a"], spaceCaps: { "wiki.view": ["a"], "sources.view": ["a"] } });
    await page.getByText("「项目 A」还没有 Wiki").waitFor();
    await checkWikiPlanning(page, base);
    await update({ me: { spaceCaps: { "wiki.view": ["a"] } } });
    await page.getByRole("button", { name: "选择材料分支" }).waitFor({ state: "detached" });
    await update({ me: { wiki: [] } });
    await page.locator(".planning").waitFor({ state: "detached" });
    await done();
  });

  it("opens only published shared skill bodies and clears them on revocation", async () => {
    const { page, calls, update, done } = await open("/agents?tab=skills&name=private&group=test", { caps: ["agents.view"] });
    await page.getByText("没有这个技能，或你读不到它。").waitFor();
    await page.getByText("demo", { exact: true }).click();
    await page.getByText("已发布的测试正文").waitFor();
    expect(calls.filter(c => /skills|skill-groups/.test(c))).toEqual(["/api/skills", "/api/skills/demo"]);
    expect(await page.locator(".detail textarea,.detail button").count()).toBe(0);
    await update({ me: { caps: [] } });
    await page.waitForURL(/#\/ask$/);
    expect(await page.getByText("已发布的测试正文").count()).toBe(0);
    await done();
  });

  it("shows configuration without loading the roster and reserves role creation for the owner", async () => {
    const { page, calls, update, done } = await open("/settings?tab=members", { caps: ["settings.members.view"] });
    await page.locator("#set-member-library.set-ro").waitFor();
    expect(calls.some(c => /users|invites|members\/|capabilities|access\/roles|credentials|agent-accounts/.test(c))).toBe(false);
    await update({ me: { caps: ["settings.members.view", "settings.members.edit"] } });
    await page.locator("#set-member-library:not(.set-ro)").waitFor();
    expect(calls).not.toContain("/api/users");
    const before = calls.length;
    await update({ me: { caps: ["settings.members"] } });
    await page.getByText("小夏", { exact: true }).waitFor();
    expect(calls.slice(before).some(c => /auth\/providers|credentials|agent-accounts|\/api\/settings$|\/members\/assist/.test(c))).toBe(false);
    await page.getByRole("button", { name: "展开", exact: true }).last().click();
    expect(await page.locator(".roles button").count()).toBe(0);
    await done();
  });

  it("uses the actual space type and current management scope for member changes", async () => {
    const { page, done } = await open("/settings?tab=members", { caps: ["settings.members"], manages: ["personal-project", "mine"] });
    await page.locator("#member-m .person-row").click();
    const row = page.locator("#member-m");
    expect(await row.getByLabel("项目组里的角色").count()).toBe(1);
    expect(await row.getByLabel("个人资料里的角色").count()).toBe(0);
    expect(await row.getByLabel("移出 个人资料").count()).toBe(0);
    expect(await row.getByLabel("移出 项目 B").count()).toBe(0);
    expect(await row.getByTitle("改 小夏 的邮箱").count()).toBe(0);
    const removed = page.waitForRequest("**/api/users/m/spaces");
    await row.getByLabel("移出 项目组").click();
    expect((await removed).postDataJSON()).toEqual({ space: "personal-project", role: null });
    await done();
  });

  it("uses real assistant defaults, accepts more than 60 choices and preserves old role data only for edits", async () => {
    const { page, saves, done } = await open("/settings?tab=members", { role: "owner" });
    await page.getByText("小夏", { exact: true }).waitFor();
    await page.getByRole("button", { name: "展开", exact: true }).last().click();
    await page.locator(".roles").getByText("编辑", { exact: true }).click();
    await page.getByText("listen.own · 默认开").waitFor();
    await page.getByText("skills.own · 默认关").waitFor();
    const editor = page.locator(".editor");
    expect(await editor.getByRole("checkbox").count()).toBe(keys.length - 2);
    await editor.getByRole("checkbox", { name: "insights.all.view" }).click();
    await checkLayout(page);
    await editor.getByText("保存", { exact: true }).click();
    await editor.waitFor({ state: "detached" });
    expect(saves[0].permissions).toEqual([...role.permissions, "insights.all.view"]);
    await page.locator(".roles").getByText("复制", { exact: true }).click();
    await editor.getByText("保存", { exact: true }).click();
    await editor.waitFor({ state: "detached" });
    expect(saves[1].permissions).toEqual(["agents.view"]);
    await done();
  });

  it("shows English usage labels for the owner and never opens a member detail", async () => {
    const { page, calls, done } = await open("/insights?tab=usage&scope=all&detail=run", { role: "owner" }, "en");
    await page.getByText("All members").waitFor();
    await page.getByRole("table", { name: "Member" }).waitFor();
    expect(calls.filter(c => c.startsWith("/api/insights"))).toEqual([api + "?scope=all"]);
    await done();
  });
});
