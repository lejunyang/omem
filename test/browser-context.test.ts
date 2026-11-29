import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { boot } from "../src/main.ts";
import { createSpace } from "../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../src/core/users.ts";
import { all, run } from "../src/core/db.ts";
import { upsertSource } from "../src/sources/store.ts";
import { setVisibility } from "../src/auth/visibility.ts";
import { writePage } from "../src/wiki/store.ts";
import { remember } from "../src/memory/store.ts";
import { searchLatency, searchRun } from "../src/search/trace.ts";
import { browserContext } from "../src/search/browser-context.ts";
import { browserHostRanges, browserContentQuery, normalizeBrowserUrl } from "../src/search/browser-url.ts";
import { browserSkillQuery, browserSourceQuery, registerBrowserUrlFunctions, type BrowserContextResult } from "../src/search/browser-context-query.ts";
import * as searching from "../src/search/search.ts";
import * as embeddings from "../src/search/embeddings.ts";
import * as providers from "../src/search/providers.ts";
import * as reranking from "../src/search/rerank.ts";
import * as jobs from "../src/agents/jobs.ts";
import { clipSchema, saveClip } from "../src/sources/clips.ts";

describe("browser URL comparison", () => {
  it.each([
    ["https://SHOP.example.com/orders///#section", "https://shop.example.com/orders"],
    ["https://shop.example.com/?utm_source=a&UTM_medium=b&spm=c&from=d&share_token=e&fbclid=f&gclid=g&msclkid=h", "https://shop.example.com/"],
    ["https://shop.example.com/order?b=2&a=1&a=3", "https://shop.example.com/order?a=1&a=3&b=2"],
    ["https://shop.example.com:443/order/#/refund///?access_token=hidden", "https://shop.example.com/order#/refund"],
    ["https://shop.example.com/#!/orders?secret=hidden", "https://shop.example.com/#!/orders"],
    ["https://user:password@SHOP.example.com/order?api_key=hidden&q=refund", "https://shop.example.com/order?api_key=%5BREDACTED%5D&q=refund"],
    ["https://shop.example.com/order?code=hidden&redirect_uri=hidden", "https://shop.example.com/order?code=%5BREDACTED%5D&redirect_uri=%5BREDACTED%5D"],
    ["https://shop.example.com/order#access_token=hidden", "https://shop.example.com/order"],
    ["http://shop.example.com:8080/order", "http://shop.example.com:8080/order"],
    ["file:///tmp/page", null], ["javascript:alert(1)", null], ["not a URL", null],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeBrowserUrl(input)).toBe(expected);
    if (expected) expect(normalizeBrowserUrl(expected)).toBe(expected);
  });
  it("keeps different front-end routes and application parameters distinct", () => {
    expect(normalizeBrowserUrl("https://shop.example.com/#/a")).not.toBe(normalizeBrowserUrl("https://shop.example.com/#/b"));
    expect(normalizeBrowserUrl("https://shop.example.com/?id=1")).not.toBe(normalizeBrowserUrl("https://shop.example.com/?id=2"));
    expect(normalizeBrowserUrl("https://shop.example.com/?token=one")).toBe(normalizeBrowserUrl("https://shop.example.com/?token=two"));
  });
  it("skips uninformative titles and only adds headings to useful titles", () => {
    for (const title of [undefined, "", "退款", "首页", "登录", "LOGIN", "Sign in", "Welcome", "New tab"]) expect(browserContentQuery(title, "有信息的一级标题")).toBeNull();
    expect(browserContentQuery(" 退款处理流程 ", " 操作步骤 ")).toBe("退款处理流程 操作步骤");
  });
});

describe("POST /api/browser/context", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-browser-context-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ auth: { enabled: true } }));
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  afterAll(() => server.close());
  afterEach(() => vi.restoreAllMocks());
  createSpace(app, { id: "project-a", name: "项目 A" });
  createSpace(app, { id: "project-b", name: "项目 B" });
  createUser(app, { id: "member-a", name: "小王" });
  addMember(app, "project-a", "member-a", "contributor");
  const token = createApiToken(app, "member-a", "browser");
  const source = (uri: string, spaceId = "project-a", meta = {}, kind: "web" | "image" | "note" = "web") =>
    upsertSource(app, { spaceId, uri, title: "退款操作说明", text: "退款处理流程和操作步骤", meta, kind }).id;
  const post = (body: unknown, member = false) => fetch(`${app.baseUrl}/api/browser/context`, {
    method: "POST", headers: { "content-type": "application/json", ...(member ? { authorization: `Bearer ${token}`, "x-forwarded-for": "203.0.113.9" } : {}) }, body: JSON.stringify(body),
  });
  const get = async (url: string, member = false) => {
    const response = await post({ url }, member);
    expect(response.status).toBe(200);
    return response.json() as Promise<BrowserContextResult>;
  };
  const group = (result: BrowserContextResult, id: string) => result.groups.find(g => g.id === id);
  const itemIds = (result: BrowserContextResult, id: string) => group(result, id)?.items.map(i => "id" in i ? i.id : i.name) ?? [];

  it("finds normalized and original addresses, same hosts across http/https, and excludes lookalikes", async () => {
    const exact = source("https://shop.example.com/refund");
    const original = source("https://SHOP.example.com/refund///?utm_source=mail#section");
    const other = source("http://shop.example.com/orders");
    const port = source("https://shop.example.com:8443/history");
    source("https://shop.example.com.evil.test/refund");
    source("https://sub.shop.example.com/refund");
    const result = await get("https://shop.example.com/refund/?from=share#section");
    expect(itemIds(result, "url-sources")).toEqual(expect.arrayContaining([exact, original]));
    expect(group(result, "url-sources")?.total).toBe(2);
    expect(itemIds(result, "site-sources")).toEqual(expect.arrayContaining([other, port]));
    expect(group(result, "site-sources")?.total).toBe(2);
    expect(group(result, "url-sources")?.items[0]).toMatchObject({ type: "source", ref: expect.stringMatching(/^src:/), kind: "web", spaceId: "project-a", updatedAt: expect.any(String) });
  });
  it("compares redacted query values and preserves route identity", async () => {
    const exact = source("https://routes.example.com/app?token=old#/orders");
    const other = source("https://routes.example.com/app?token=new#/refund");
    const result = await get("https://routes.example.com/app?token=different&utm_medium=mail#/orders");
    expect(itemIds(result, "url-sources")).toEqual([exact]);
    expect(itemIds(result, "site-sources")).toEqual([other]);
  });
  it("finds clip images and notes by pageUrl, including newly saved text-only clips", async () => {
    source("clip/example/image.png", "project-a", { pageUrl: "https://CLIPS.example.com/page/?utm_source=mail" }, "image");
    const ingest = vi.spyOn(jobs, "scheduleIngest").mockReturnValue(null);
    const clip = await saveClip(app, "owner", clipSchema.parse({ mode: "source", space: "project-a", title: "操作说明", text: "退款操作", pageUrl: "https://clips.example.com/page" }));
    expect(ingest).toHaveBeenCalled();
    const result = await get("https://clips.example.com/page#part");
    expect(group(result, "url-sources")?.total).toBe(2);
    expect(itemIds(result, "url-sources")).toContain("sourceId" in clip ? clip.sourceId : "");
    expect(itemIds(await get("http://clips.example.com/other"), "site-sources")).toHaveLength(2);
  });
  it("finds Wiki citations from all matching originals, including those beyond the displayed five", async () => {
    const ids = Array.from({ length: 7 }, (_, i) => source(`https://wiki.example.com/page${i}`));
    writePage(app, "project-a", "refund/guide", { meta: { title: "退款指南" }, body: `[操作](src:${ids[6]}#L1-L1)\n[重复](src:${ids[6]}#L1-L1)` }, { commit: false });
    const result = await get("https://wiki.example.com/page0");
    expect(group(result, "site-sources")).toMatchObject({ total: 6, items: expect.any(Array) });
    expect(group(result, "site-sources")?.items).toHaveLength(5);
    expect(group(result, "wiki")).toMatchObject({ total: 1, items: [{ type: "page", id: "project-a/refund/guide", slug: "refund/guide", title: "退款指南", spaceId: "project-a" }] });
  });
  it("scopes originals, Wiki pages and counts to the member's capabilities and visibility", async () => {
    const visible = source("https://private.example.com/page");
    const hidden = source("https://private.example.com/page", "project-b");
    const restricted = source("https://private.example.com/restricted");
    setVisibility(app, restricted, "restricted");
    writePage(app, "project-b", "private", { meta: { title: "另一空间的说明" }, body: `[操作](src:${visible}#L1-L1)` }, { commit: false });
    const result = await get("https://private.example.com/page", true);
    expect(itemIds(result, "url-sources")).toEqual([visible]);
    expect(group(result, "url-sources")?.total).toBe(1);
    expect(result.groups).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(hidden);
    expect(JSON.stringify(result)).not.toContain("project-b");
  });
  it("uses local search for useful titles and omits already cited pages", async () => {
    const id = source("https://related.example.com/page");
    writePage(app, "project-a", "refund/cited", { meta: { title: "退款处理流程" }, body: `退款处理流程\n[操作](src:${id}#L1-L1)` }, { commit: false });
    writePage(app, "project-a", "refund/similar", { meta: { title: "退款处理流程" }, body: "退款处理流程和操作步骤" }, { commit: false });
    const memory = remember(app, { spaceId: "project-a", kind: "fact", subject: "退款处理流程", content: "退款处理流程需要核对订单状态", createdBy: "user" });
    remember(app, { spaceId: "project-b", kind: "fact", subject: "退款处理流程", content: "另一空间退款处理流程", createdBy: "user" });
    const spy = vi.spyOn(searching, "search");
    const vector = vi.spyOn(embeddings, "vectorSearch");
    const retrieve = vi.spyOn(providers, "retrieve");
    const rerank = vi.spyOn(reranking, "rerankScores");
    const response = await post({ url: "https://related.example.com/page", title: "退款处理流程", heading: "操作步骤" }, true);
    const result = await response.json() as BrowserContextResult;
    expect(itemIds(result, "related")).toEqual(expect.arrayContaining(["project-a/refund/similar", memory.id]));
    expect(itemIds(result, "related")).not.toContain("project-a/refund/cited");
    expect(group(result, "related")?.items.every(i => "spaceId" in i && i.spaceId === "project-a")).toBe(true);
    expect(spy).toHaveBeenCalledWith(app, "退款处理流程 操作步骤", expect.objectContaining({ record: false, routes: { vector: false, symbol: false, plugins: false }, rerank: false, types: ["page", "memory"] }));
    expect(searchLatency(app)).toEqual([]);
    expect(vector).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
    expect(rerank).not.toHaveBeenCalled();
  });
  it("caps related results at five and counts the retrieved candidates", async () => {
    for (let i = 0; i < 8; i++) writePage(app, "project-a", `delivery/guide-${i}`, { meta: { title: "配送说明 deliverycontext" }, body: "deliverycontext 配送操作步骤" }, { commit: false });
    const response = await post({ url: "https://delivery.example.com/page", title: "deliverycontext" });
    const result = await response.json() as BrowserContextResult;
    expect(group(result, "related")?.total).toBe(8);
    expect(group(result, "related")?.items).toHaveLength(5);
  });
  it("returns skills from this host only while respecting deletion, drafts, switches and recording ownership", async () => {
    for (const name of ["refund-guide", "disabled-guide", "draft-guide", "group-off-guide", "other-guide", "member-guide"]) {
      mkdirSync(join(app.libraryDir, "_skills", name), { recursive: true });
      writeFileSync(join(app.libraryDir, "_skills", name, "SKILL.md"), `---\ndescription: 退款操作说明\n${name === "draft-guide" ? "status: draft\n" : ""}---\n\n操作步骤\n`);
    }
    writeFileSync(join(app.libraryDir, "skill-groups.json"), JSON.stringify({ groups: { off: { enabled: false } }, skills: { "disabled-guide": { enabled: false }, "group-off-guide": { group: "off" } } }));
    for (const [i, name] of ["refund-guide", "disabled-guide", "draft-guide", "group-off-guide", "deleted-guide", "other-guide", "member-guide", "refund-guide"].entries()) {
      run(app.db, "insert into remote_recordings(id,kind,target,status,dir,skill,user_id,created_at) values(?,'browser',?,'done','recordings',?,?,?)",
        `recording-${i}`, name === "other-guide" ? "https://other.example.com/" : "http://SKILLS.example.com/refund", name, name === "member-guide" ? "member-a" : "owner", "2026-11-29T00:00:00Z");
    }
    const result = await get("https://skills.example.com/page");
    expect(itemIds(result, "skills")).toEqual(expect.arrayContaining(["refund-guide", "member-guide"]));
    expect(group(result, "skills")?.total).toBe(2);
    expect(itemIds(await get("https://skills.example.com/page", true), "skills")).toEqual(["member-guide"]);
  });
  it("returns an empty list and skips search when there is no useful title", async () => {
    const spy = vi.spyOn(searching, "search");
    expect(await get("https://empty.example.com/page")).toEqual({ groups: [] });
    expect(spy).not.toHaveBeenCalled();
  });
  it("rejects non-http(s) addresses, missing URLs and overlong fields", async () => {
    for (const body of [{}, { url: "file:///tmp/page" }, { url: "javascript:alert(1)" }, { url: "https://shop.example.com/" + "x".repeat(2000) }, { url: "https://shop.example.com/", title: "x".repeat(301) }, { url: "https://shop.example.com/", heading: "x".repeat(301) }]) expect((await post(body)).status).toBe(400);
  });
  it("requires search.use even when the member can view originals", async () => {
    const set = (overrides: unknown[]) => fetch(`${app.baseUrl}/api/members/member-a/capabilities`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ preset: "member", overrides }),
    });
    expect((await set([{ capability: "search.use", scope_kind: "global", effect: "deny" }])).status).toBe(200);
    try { expect((await post({ url: "https://private.example.com/page" }, true)).status).toBe(403); }
    finally { await set([]); }
  });
  it("keeps other groups on search timeout and writes no sources, runs or run events", async () => {
    source("https://timeout.example.com/page");
    vi.spyOn(searching, "search").mockImplementation(() => new Promise(() => {}));
    const counts = () => ["sources", "runs", "run_events"].map(table => all<{ n: number }>(app.db, `select count(*) n from ${table}`)[0].n);
    const before = counts();
    const start = performance.now();
    const result = await searchRun.run("unused-run", () => browserContext(app, "owner", { url: "https://timeout.example.com/page", title: "退款处理流程" }));
    expect(group(result, "url-sources")?.total).toBe(1);
    expect(group(result, "related")).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1500);
    expect(counts()).toEqual(before);
    expect(searchLatency(app)).toEqual([]);
  });
  it("uses indexes for exact URI, host ranges and pageUrl in the actual query", () => {
    registerBrowserUrlFunctions(app.db);
    const query = browserSourceQuery("https://shop.example.com/refund", { sources: ["project-a"], pages: ["project-a"], manages: [], userId: "member-a" });
    const details = all<{ detail: string }>(app.db, `explain query plan ${query.sql}`, ...query.params).map(r => r.detail).join("\n");
    expect(details).toMatch(/SEARCH sources USING INDEX sources_uri \(uri=\?\)/);
    expect(details).toMatch(/SEARCH sources USING (?:COVERING )?INDEX sources_uri_browser \(uri>\? AND uri<\?\)/);
    expect(details).toMatch(/SEARCH sources USING (?:COVERING )?INDEX sources_page_url \(<expr>>\? AND <expr><\?\)/);
    expect(details).toMatch(/SEARCH c USING INDEX page_cites_source/);
    expect(details).not.toMatch(/SCAN sources/);
    const skills = browserSkillQuery("https://skills.example.com/page", "member-a");
    const skillPlan = all<{ detail: string }>(app.db, `explain query plan ${skills.sql}`, ...skills.params).map(r => r.detail).join("\n");
    expect(skillPlan).toMatch(/SEARCH remote_recordings USING (?:COVERING )?INDEX remote_recordings_target \(target>\? AND target<\?\)/);
    expect(skillPlan).not.toMatch(/SCAN remote_recordings/);
    expect(browserHostRanges("shop.example.com")).toHaveLength(2);
  });
});
