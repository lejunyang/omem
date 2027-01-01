import { seqEach, seqMap } from "../../../../src/core/seq.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { boot } from "../../../../src/main.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { all, run } from "../../../../src/core/db.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { setVisibility, sourceVisible } from "../../../../src/kernel/identity/visibility.ts";
import * as authProviders from "../../../../src/kernel/identity/connections/providers.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { searchLatency, searchRun } from "../../../../src/context/search/trace.ts";
import { browserContext } from "../../../../src/context/search/browser/browser-context.ts";
import { browserHostRanges, browserContentQuery, normalizeBrowserUrl } from "../../../../src/context/search/browser/browser-url.ts";
import { browserCitedQuery, browserSkillQuery, browserSourceQuery, type BrowserContextResult } from "../../../../src/context/search/browser/browser-context-query.ts";
import * as searching from "../../../../src/context/search/search.ts";
import * as embeddings from "../../../../src/context/search/vectors/embeddings.ts";
import * as providers from "../../../../src/context/search/providers.ts";
import * as reranking from "../../../../src/context/search/rerank.ts";
import * as jobs from "../../../../src/kernel/agent/jobs.ts";
import { clipSchema, saveClip } from "../../../../src/context/sources/intake/clips.ts";
import { pgMode, testHome } from "../../../helpers.ts";
import { mysqlMode } from "../../../test-database.ts";
import { queryPlan, postgresPlan, sqlitePlan, usesIndex } from "../../../db-backends.ts";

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
  const home = await testHome({ auth: { enabled: true } }, "omem-browser-context-");
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  afterAll(() => server.close());
  afterEach(() => vi.restoreAllMocks());
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await createUser(app, { id: "member-a", name: "小王" });
  await addMember(app, "project-a", "member-a", "contributor");
  const token = await createApiToken(app, "member-a", "browser");
  const source = async (uri: string, spaceId = "project-a", meta = {}, kind: "web" | "image" | "note" = "web") =>
    (await upsertSource(app, { spaceId, uri, title: "退款操作说明", text: "退款处理流程和操作步骤", meta, kind })).id;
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
    const exact = await source("https://shop.example.com/refund");
    const original = await source("https://SHOP.example.com/refund///?utm_source=mail#section");
    const other = await source("http://shop.example.com/orders");
    const port = await source("https://shop.example.com:8443/history");
    await source("https://shop.example.com.evil.test/refund");
    await source("https://sub.shop.example.com/refund");
    const result = await get("https://shop.example.com/refund/?from=share#section");
    expect(itemIds(result, "url-sources")).toEqual(expect.arrayContaining([exact, original]));
    expect(group(result, "url-sources")?.total).toBe(2);
    expect(itemIds(result, "site-sources")).toEqual(expect.arrayContaining([other, port]));
    expect(group(result, "site-sources")?.total).toBe(2);
    expect(group(result, "url-sources")?.items[0]).toMatchObject({ type: "source", ref: expect.stringMatching(/^src:/), kind: "web", spaceId: "project-a", updatedAt: expect.any(String) });
  });
  it("compares redacted query values and preserves route identity", async () => {
    const exact = await source("https://routes.example.com/app?token=old#/orders");
    const other = await source("https://routes.example.com/app?token=new#/refund");
    const result = await get("https://routes.example.com/app?token=different&utm_medium=mail#/orders");
    expect(itemIds(result, "url-sources")).toEqual([exact]);
    expect(itemIds(result, "site-sources")).toEqual([other]);
  });
  it("finds clip images and notes by pageUrl, including newly saved text-only clips", async () => {
    await source("clip/example/image.png", "project-a", { pageUrl: "https://CLIPS.example.com/page/?utm_source=mail" }, "image");
    const ingest = vi.spyOn(jobs, "scheduleIngest").mockResolvedValue(null);
    const clip = await saveClip(app, "owner", clipSchema.parse({ mode: "source", space: "project-a", title: "操作说明", text: "退款操作", pageUrl: "https://clips.example.com/page" }));
    expect(ingest).toHaveBeenCalled();
    const result = await get("https://clips.example.com/page#part");
    expect(group(result, "url-sources")?.total).toBe(2);
    expect(itemIds(result, "url-sources")).toContain("sourceId" in clip ? clip.sourceId : "");
    expect(itemIds(await get("http://clips.example.com/other"), "site-sources")).toHaveLength(2);
  });
  it("finds Wiki citations from all matching originals, including those beyond the displayed five", async () => {
    const ids = await seqMap(Array.from({ length: 7 }), (_, i) => source(`https://wiki.example.com/page${i}`));
    await writePage(app, "project-a", "refund/guide", { meta: { title: "退款指南" }, body: `[操作](src:${ids[6]}#L1-L1)\n[重复](src:${ids[6]}#L1-L1)` }, { commit: false });
    const result = await get("https://wiki.example.com/page0");
    expect(group(result, "site-sources")).toMatchObject({ total: 6, items: expect.any(Array) });
    expect(group(result, "site-sources")?.items).toHaveLength(5);
    expect(group(result, "wiki")).toMatchObject({ total: 1, items: [{ type: "page", id: "project-a/refund/guide", slug: "refund/guide", title: "退款指南", spaceId: "project-a" }] });
  });
  it("scopes originals, Wiki pages and counts to the member's capabilities and visibility", async () => {
    const visible = await source("https://private.example.com/page");
    const hidden = await source("https://private.example.com/page", "project-b");
    const restricted = await source("https://private.example.com/restricted");
    await setVisibility(app, restricted, "restricted");
    await writePage(app, "project-b", "private", { meta: { title: "另一空间的说明" }, body: `[操作](src:${visible}#L1-L1)` }, { commit: false });
    const result = await get("https://private.example.com/page", true);
    expect(itemIds(result, "url-sources")).toEqual([visible]);
    expect(group(result, "url-sources")?.total).toBe(1);
    expect(result.groups).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(hidden);
    expect(JSON.stringify(result)).not.toContain("project-b");
  });
  it.each(["space", "source"])("filters cached Lark denials before source counts and Wiki citations (%s)", async mode => {
    const spaceId = `lark-${mode}`;
    const base = `https://${mode === "space" ? "tenant" : "other-tenant"}.larkoffice.com`;
    await createSpace(app, { id: spaceId, name: "文档空间" });
    await updateSpace(app, spaceId, { settings: { larkAccess: mode === "space" } });
    await addMember(app, spaceId, "member-a", "manager");
    const doc = async (name: string, uri = `${base}/docx/${name}`) => {
      const id = (await upsertSource(app, { spaceId, uri, kind: "doc", title: name, text: "文档正文", meta: { documentId: name } })).id;
      if (mode === "source") await setVisibility(app, id, "lark-access");
      return id;
    };
    const deniedExact = await doc("denied-exact");
    const deniedSite = await doc("denied-site");
    const allowedExact = await doc("allowed-exact", `${base}/docx/denied-exact?utm_source=mail`);
    const allowedSite = await doc("allowed-site");
    const unknown = await doc("unknown");
    const expired = await doc("expired");
    const recent = new Date().toISOString();
    for (const [id, user, allowed, checkedAt] of [
      [deniedExact, "member-a", 0, recent], [deniedSite, "member-a", 0, recent],
      [allowedExact, "member-a", 1, recent], [allowedSite, "member-a", 1, recent],
      [expired, "member-a", 0, new Date(Date.now() - 2 * 86400_000).toISOString()],
      [deniedExact, "owner", 0, recent], [deniedSite, "owner", 0, recent],
      [allowedExact, "owner", 0, recent], [allowedSite, "owner", 0, recent],
      [unknown, "owner", 0, recent],
    ] as const) await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,?,?)", id, user, allowed, checkedAt);
    for (const [slug, id] of [["exact-only", deniedExact], ["site-only", deniedSite], ["visible", allowedSite]]) {
      await writePage(app, spaceId, slug, { meta: { title: slug }, body: `[文档](src:${id}#L1-L1)` }, { commit: false });
    }
    expect(await sourceVisible(app, "member-a", deniedExact)).toBe(false);
    expect(await sourceVisible(app, "member-a", allowedExact)).toBe(true);
    expect(await sourceVisible(app, "member-a", unknown)).toBe("check");
    expect(await sourceVisible(app, "member-a", expired)).toBe("check");
    const ask = vi.spyOn(authProviders, "authFetch");
    const accessBefore = await all(app.db, "select * from source_access order by source_id,user_id");
    const exact = await get(`${base}/docx/denied-exact`, true);
    expect(itemIds(exact, "url-sources")).toEqual([allowedExact]);
    expect(group(exact, "url-sources")?.total).toBe(1);
    expect(itemIds(exact, "site-sources")).toEqual(expect.arrayContaining([allowedSite, unknown, expired]));
    expect(group(exact, "site-sources")?.total).toBe(3);
    expect(itemIds(exact, "wiki")).toEqual([`${spaceId}/visible`]);
    expect(group(exact, "wiki")?.total).toBe(1);
    const site = await get(`${base}/uncollected`, true);
    expect(group(site, "url-sources")).toBeUndefined();
    expect(group(site, "site-sources")?.total).toBe(4);
    expect(itemIds(site, "site-sources")).toEqual(expect.arrayContaining([allowedExact, allowedSite, unknown, expired]));
    expect(itemIds(site, "wiki")).toEqual([`${spaceId}/visible`]);
    expect(group(site, "wiki")?.total).toBe(1);
    for (const result of [exact, site]) {
      for (const hidden of [deniedExact, deniedSite, "denied-exact", "denied-site", "exact-only", "site-only"]) expect(JSON.stringify(result)).not.toContain(hidden);
    }
    const owner = await get(`${base}/docx/denied-exact`);
    expect(itemIds(owner, "url-sources")).toEqual(expect.arrayContaining([deniedExact, allowedExact]));
    expect(group(owner, "url-sources")?.total).toBe(2);
    expect(group(owner, "site-sources")?.total).toBe(4);
    expect(itemIds(owner, "wiki")).toEqual(expect.arrayContaining([`${spaceId}/exact-only`, `${spaceId}/site-only`, `${spaceId}/visible`]));
    expect(group(owner, "wiki")?.total).toBe(3);
    expect(ask).not.toHaveBeenCalled();
    expect(await all(app.db, "select * from source_access order by source_id,user_id")).toEqual(accessBefore);
  });
  it("ignores denial caches outside Lark access checks and for other members", async () => {
    const base = "https://cache.example.com";
    await createSpace(app, { id: "cache-docs", name: "文档空间" });
    await updateSpace(app, "cache-docs", { settings: { larkAccess: true } });
    await addMember(app, "cache-docs", "member-a", "contributor");
    const ids = [
      await source(`${base}/web`, "cache-docs", { documentId: "web" }),
      (await upsertSource(app, { spaceId: "cache-docs", uri: `${base}/without-token`, kind: "doc", title: "普通文档", text: "正文" })).id,
      (await upsertSource(app, { spaceId: "project-a", uri: `${base}/space-visible`, kind: "doc", title: "空间可见文档", text: "正文", meta: { documentId: "space-visible" } })).id,
      (await upsertSource(app, { spaceId: "cache-docs", uri: `${base}/other-member`, kind: "doc", title: "其他成员的缓存", text: "正文", meta: { documentId: "other-member" } })).id,
    ];
    await seqEach(ids, (id, i) => run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,0,?)", id, i === 3 ? "other-member" : "member-a", new Date().toISOString()));
    for (const id of ids) expect(await sourceVisible(app, "member-a", id)).not.toBe(false);
    const result = await get(`${base}/uncollected`, true);
    expect(itemIds(result, "site-sources")).toEqual(expect.arrayContaining(ids));
    expect(group(result, "site-sources")?.total).toBe(ids.length);
  });
  it("returns no source or Wiki group when the only pageUrl candidate is denied", async () => {
    const url = "https://denied.example.com/page";
    const id = (await upsertSource(app, { spaceId: "project-a", uri: "clip/denied-document", kind: "doc", title: "受限文档", text: "正文", meta: { documentId: "denied", pageUrl: url } })).id;
    await setVisibility(app, id, "lark-access");
    await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,'member-a',0,?)", id, new Date().toISOString());
    await writePage(app, "project-a", "denied-document", { meta: { title: "受限文档说明" }, body: `[文档](src:${id}#L1-L1)` }, { commit: false });
    expect(await get(url, true)).toEqual({ groups: [] });
    expect(await get("http://denied.example.com/other", true)).toEqual({ groups: [] });
    expect(itemIds(await get(url), "url-sources")).toEqual([id]);
  });
  it("uses local search for useful titles and omits already cited pages", async () => {
    const id = await source("https://related.example.com/page");
    await writePage(app, "project-a", "refund/cited", { meta: { title: "退款处理流程" }, body: `退款处理流程\n[操作](src:${id}#L1-L1)` }, { commit: false });
    await writePage(app, "project-a", "refund/similar", { meta: { title: "退款处理流程" }, body: "退款处理流程和操作步骤" }, { commit: false });
    const memory = await remember(app, { spaceId: "project-a", kind: "fact", subject: "退款处理流程", content: "退款处理流程需要核对订单状态", createdBy: "user" });
    await remember(app, { spaceId: "project-b", kind: "fact", subject: "退款处理流程", content: "另一空间退款处理流程", createdBy: "user" });
    const spy = vi.spyOn(searching, "search");
    const vector = vi.spyOn(embeddings, "vectorSearch");
    const retrieve = vi.spyOn(providers, "retrieve");
    const rerank = vi.spyOn(reranking, "rerankScores");
    const response = await post({ url: "https://related.example.com/page", title: "退款处理流程", heading: "操作步骤" }, true);
    const result = await response.json() as BrowserContextResult;
    expect(itemIds(result, "related")).toEqual(expect.arrayContaining(["project-a/refund/similar", memory.id]));
    expect(itemIds(result, "related")).not.toContain("project-a/refund/cited");
    expect(group(result, "related")?.items.every(i => "spaceId" in i && i.spaceId === "project-a")).toBe(true);
    expect(spy).toHaveBeenCalledWith(app, "退款处理流程 操作步骤", expect.objectContaining({ record: false, routes: { vector: false, asks: false, symbol: false, plugins: false }, rerank: false, types: ["page", "memory"] }));
    expect(searchLatency(app)).toEqual([]);
    expect(vector).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
    expect(rerank).not.toHaveBeenCalled();
  });
  it("caps related results at five and counts the retrieved candidates", async () => {
    for (let i = 0; i < 8; i++) await writePage(app, "project-a", `delivery/guide-${i}`, { meta: { title: "配送说明 deliverycontext" }, body: "deliverycontext 配送操作步骤" }, { commit: false });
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
      await run(app.db, "insert into remote_recordings(id,kind,target,status,dir,skill,user_id,created_at) values(?,'browser',?,'done','recordings',?,?,?)",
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
    await source("https://timeout.example.com/page");
    vi.spyOn(searching, "search").mockImplementation(() => new Promise(() => {}));
    const counts = () => seqMap(["sources", "runs", "run_events"], async table => (await all<{ n: number }>(app.db, `select count(*) n from ${table}`))[0].n);
    const before = await counts();
    const start = performance.now();
    const result = await searchRun.run("unused-run", () => browserContext(app, "owner", { url: "https://timeout.example.com/page", title: "退款处理流程" }));
    expect(group(result, "url-sources")?.total).toBe(1);
    expect(group(result, "related")).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1500);
    expect(await counts()).toEqual(before);
    expect(searchLatency(app)).toEqual([]);
  });
  it("uses indexes for exact URI, host ranges and pageUrl in the actual query", async () => {
    const query = browserSourceQuery("https://shop.example.com/refund", { sources: ["project-a"], pages: ["project-a"], manages: [], userId: "member-a", privateOf: "member-a" });
    const cited = browserCitedQuery(["src-a", "src-b"], { sources: ["project-a"], pages: ["project-a"], manages: [], userId: "member-a", privateOf: "member-a" });
    const skills = browserSkillQuery("https://skills.example.com/page", "member-a");
    if (mysqlMode) {
      await queryPlan(app.db, query.sql, query.params, ["sources_uri", "sources_uri_browser", "sources_page_url"]);
      await queryPlan(app.db, cited.sql, cited.params, ["page_cites_source"]);
      await queryPlan(app.db, skills.sql, skills.params, ["remote_recordings_target"]);
      return;
    }
    if (pgMode) {
      // 单独跑这条也要有 URI 统计，空表上优化器会扫整个主机索引再过滤原地址。
      await source("https://plan.example.test/other");
      const sourcePlan = (await postgresPlan(app.db, query.sql, query.params, ["sources_uri", "sources_uri_browser", "sources_page_url"]))!;
      for (const index of ["sources_uri", "sources_uri_browser", "sources_page_url"]) expect(usesIndex(sourcePlan, index), sourcePlan).toBe(true);
      // spaces 只有几十行，按 kind、owner_id 过滤时顺序扫描即可。
      expect(sourcePlan).not.toMatch(/Seq Scan on (sources|source_access)\b/);
      const citedPg = (await postgresPlan(app.db, cited.sql, cited.params, ["page_cites_source"]))!;
      expect(usesIndex(citedPg, "page_cites_source"), citedPg).toBe(true);
      expect(citedPg).not.toMatch(/Seq Scan on pages\b/);
      const skillPg = (await postgresPlan(app.db, skills.sql, skills.params, ["remote_recordings_target"]))!;
      expect(usesIndex(skillPg, "remote_recordings_target"), skillPg).toBe(true);
      return;
    }
    const details = (await sqlitePlan(app.db, query.sql, ...query.params))!.join("\n");
    expect(details).toMatch(/SEARCH sources USING INDEX sources_uri \(uri=\?\)/);
    expect(details).toMatch(/SEARCH sources USING (?:COVERING )?INDEX sources_uri_browser \(uri>\? AND uri<\?\)/);
    expect(details).toMatch(/SEARCH sources USING (?:COVERING )?INDEX sources_page_url \(<expr>>\? AND <expr><\?\)/);
    expect(details).toMatch(/SEARCH a USING INDEX sqlite_autoindex_source_access_1 \(source_id=\? AND user_id=\?\)/);
    expect(details).toMatch(/SEARCH d USING INDEX sqlite_autoindex_sources_1 \(id=\?\)/);
    expect(details).toMatch(/SEARCH p USING INDEX sqlite_autoindex_spaces_1 \(id=\?\)/);
    expect(details).not.toMatch(/SCAN (?:a|d|p)\b/);
    expect(details).not.toMatch(/SCAN sources/);
    const citedPlan = (await sqlitePlan(app.db, cited.sql, ...cited.params))!.join("\n");
    expect(citedPlan).toMatch(/SEARCH c USING (?:COVERING )?INDEX page_cites_source/);
    expect(citedPlan).not.toMatch(/SCAN p\b/);
    const skillPlan = (await sqlitePlan(app.db, skills.sql, ...skills.params))!.join("\n");
    expect(skillPlan).toMatch(/SEARCH remote_recordings USING (?:COVERING )?INDEX remote_recordings_target \(target>\? AND target<\?\)/);
    expect(skillPlan).not.toMatch(/SCAN remote_recordings/);
    expect(browserHostRanges("shop.example.com")).toHaveLength(2);
  });
});
