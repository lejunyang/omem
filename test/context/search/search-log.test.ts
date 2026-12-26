import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { testApp, readyHome, readyTextSearch, rested } from "../../helpers.ts";
import { dropFailure, failWrites } from "../../db-backends.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { search, type Hit } from "../../../src/context/search/search.ts";
import { beginSearchLog, finishSearchLog, isSearchAnswer, pruneSearchLog, recordSearch, recordSearchCites, recordSearchOpen, searchAside, type SearchResult } from "../../../src/context/search/search-log.ts";
import { setRerankerForTests } from "../../../src/context/search/rerank.ts";
import { searchRun } from "../../../src/context/search/trace.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { addMessage, resolveThread } from "../../../src/kernel/agent/session/threads.ts";
import { createRun, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { boot } from "../../../src/main.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
async function setup() { const app = await testApp(); apps.push(app); return app; }
afterEach(async () => { await rested(); vi.restoreAllMocks(); for (const app of apps.splice(0)) app.db.close(); });
const hit = (type: Hit["type"], id: string, extra: Partial<Hit> = {}): Hit => ({ type, id, spaceId: "personal", title: id, path: id, snippet: "线索", score: 1, via: ["全文"], ...extra });
async function begin(app: Awaited<ReturnType<typeof setup>>, id = "turn", kind = "ask", input = {}) {
  if (!await one(app.db, "select id from runs where id = ?", id)) {
    const r = await dbTurn(async () => {
      const r = await createRun(app, { userId: "owner", kind: "ask", title: "测试", spaceId: "personal" });
      await run(app.db, "update runs set id = ? where id = ?", id, r.id);
      return r;
    });
  }
  await beginSearchLog(app, { id, kind, input, userId: "owner", spaceId: "personal" });
}
async function log(app: Awaited<ReturnType<typeof setup>>) { return (await one<{ results: string; opened: string; cited: string; opened_other: number; query: string }>(app.db, "select * from search_log order by rowid desc"))!; }

describe("search log", () => {
  it("tells the searches nobody waits for from those of an answer and of a rule's run", async () => {
    const app = await setup();
    await begin(app);
    await begin(app, "rule", "agent", { rule: { id: "r" } });
    await begin(app, "page", "wiki-write");
    const aside = (id: string) => searchRun.run(id, () => searchAside(app));
    expect([aside("turn"), aside("rule"), aside("page"), searchAside(app)]).toEqual([false, false, true, false]);
  });

  it("downranks only after ten answer results in thirty days and restores the page on open", async () => {
    const app = await setup();
    await begin(app);
    for (const slug of ["first", "other"]) await writePage(app, "personal", slug,
      { meta: { title: "差旅指南" }, body: "报销流程和住宿凭证" }, { actor: "agent", commit: false });
    const find = (limit = 2) => search(app, "报销流程", { userId: "owner", types: ["page"], limit });
    const answer = (limit = 2) => searchRun.run("turn", () => find(limit));
    const show = (hits: Hit[]) => searchRun.run("turn", () => recordSearch(app, "报销流程", ["personal"], hits));
    await readyTextSearch(app);
    // 读取进程用真实时间判断期限，启动完再固定查询时间。
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const baseline = await find();
    expect(baseline).toHaveLength(2);
    const [first, other] = baseline;
    const at = Date.now();
    vi.setSystemTime(at - 31 * 86400_000);
    await show([first]);
    vi.setSystemTime(at);
    for (let i = 0; i < 9; i++) await show(baseline);
    await show([other]);
    await recordSearchOpen(app, "turn", `page:${other.id}`);
    expect(await answer()).toEqual(baseline);
    await show([first]);
    expect(await answer()).toEqual([other, { ...first, score: first.score * 0.7 }]);
    expect(await answer(1)).toEqual([other]);
    expect(await find()).toEqual(baseline);
    await begin(app, "upkeep", "ingest");
    expect(await searchRun.run("upkeep", () => find())).toEqual(baseline);
    await recordSearchOpen(app, "turn", `page:${first.id}`);
    expect(await answer()).toEqual(baseline);
    vi.setSystemTime(at + 86400_000);
    expect(await answer()).toEqual(baseline);
  });

  it("spares exact titles and aliases, applies the weight to reranking and restores cited pages", async () => {
    const app = await setup();
    await begin(app);
    await writePage(app, "personal", "guide", { meta: { title: "差旅指南", aliases: ["报销规定"] }, body: "报销规定和住宿凭证" }, { actor: "agent", commit: false });
    await writePage(app, "personal", "other", { meta: { title: "差旅费用" }, body: "报销规定和住宿凭证" }, { actor: "agent", commit: false });
    const find = (q: string) => search(app, q, { userId: "owner", types: ["page"] });
    const answer = (q: string) => searchRun.run("turn", () => find(q));
    const guide = hit("page", "personal/guide", { path: "guide" });
    for (let i = 0; i < 10; i++) await searchRun.run("turn", () => recordSearch(app, "住宿凭证", ["personal"], [guide]));
    await readyTextSearch(app);
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); setRerankerForTests(null); });
    for (const q of ["差旅指南", "报销规定"]) {
      const baseline = await find(q);
      expect(baseline.some(h => h.id === guide.id)).toBe(true);
      expect(await answer(q)).toEqual(baseline);
    }
    app.config.rerank.enabled = true;
    setRerankerForTests((_q, passages) => passages.map(p => p.startsWith("guide\n") ? 0.9 : 0.8));
    const baseline = await find("住宿凭证");
    expect(baseline.map(h => h.path)).toEqual(["guide", "other"]);
    expect((await answer("住宿凭证")).map(h => [h.path, h.rerank])).toEqual([["other", 0.8], ["guide", 0.9]]);
    setRerankerForTests((_q, passages) => passages.map(p => p.startsWith("guide\n") ? -0.8 : -0.9));
    expect((await answer("住宿凭证")).map(h => h.path)).toEqual(["other", "guide"]);
    setRerankerForTests((_q, passages) => passages.map(p => p.startsWith("guide\n") ? 0.9 : 0.8));
    await recordSearchCites(app, "turn", "见 [[guide]]");
    await finishSearchLog(app, "turn");
    await begin(app);
    expect(await answer("住宿凭证")).toEqual(baseline);
    vi.setSystemTime(Date.now() + 86400_000);
    expect(await answer("住宿凭证")).toEqual(baseline);
  });

  it("leaves directories, other page classes, memories and sources at their original scores", async () => {
    const app = await setup();
    await begin(app);
    for (const [slug, kind] of [["guide/index", "index"], ["cases/example", "page"], ["state/work", "page"], ["card", "person"]])
      await writePage(app, "personal", slug, { meta: { title: "差旅", kind }, body: "住宿凭证" }, { actor: "agent", commit: false });
    await remember(app, { spaceId: "personal", kind: "fact", content: "报销要留住宿凭证", createdBy: "user" });
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "policy", title: "制度", text: "住宿凭证" });
    const find = () => search(app, "住宿凭证", { userId: "owner" });
    await readyTextSearch(app);
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const baseline = await find();
    expect(baseline.map(h => h.type).sort()).toEqual(["chunk", "memory", "page", "page", "page", "page"]);
    for (let i = 0; i < 10; i++) await searchRun.run("turn", () => recordSearch(app, "住宿凭证", ["personal"], baseline));
    expect(await searchRun.run("turn", find)).toEqual(baseline);
  });

  it("records answering searches once, with top ten refs, ranks, scores and query length", async () => {
    const app = await setup(); await begin(app);
    const hits = [hit("page", "personal/guide", { path: "guide" }), hit("chunk", "c", { sourceId: "s" }), hit("memory", "m"), hit("requirement", "q"), ...Array.from({ length: 9 }, (_, i) => hit("memory", `m${i}`))];
    await searchRun.run("turn", () => recordSearch(app, "问".repeat(600), ["personal"], hits));
    const results = JSON.parse((await log(app)).results) as SearchResult[];
    expect(results).toHaveLength(10);
    expect(results.map(h => h.rank)).toEqual([1,2,3,4,5,6,7,8,9,10]);
    expect(results.slice(0,4).map(h => h.ref)).toEqual(["page:personal/guide", "src:s", "mem:m", "requirement:q"]);
    expect(results[0]).toMatchObject({ space: "personal", score: 1, via: ["全文"] });
    expect((await log(app)).query).toHaveLength(500);
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "guide", title: "材料", text: "示例报销制度" });
    await readyTextSearch(app);
    const without = await search(app, "报销制度", { userId: "owner", routes: { vector: false, plugins: false } });
    const withLog = await searchRun.run("turn", () => search(app, "报销制度", { userId: "owner", routes: { vector: false, plugins: false } }));
    expect(withLog).toEqual(without);
    expect(await all(app.db, "select * from search_log")).toHaveLength(1);
    const ctx = { app, runId: "turn", spaceId: "personal", userId: "owner", actor: "agent" as const, spaces: null, tools: null };
    const returned = await searchRun.run("turn", () => callTool(ctx, "search", { query: "报销制度" }));
    expect(returned.isError).toBe(false);
    expect(returned.text).toContain(without[0].sourceId);
    expect(await all(app.db, "select * from search_log")).toHaveLength(2);
  });

  it("leaves upkeep, background and searches without a run out", async () => {
    const app = await setup();
    await readyTextSearch(app);
    for (const kind of ["ingest", "dream", "wiki-write", "outcome-review", "mention", "code", "agent", "replay-arm"]) {
      await begin(app, kind, kind);
      await searchRun.run(kind, () => callTool({ app, runId: kind, spaceId: "personal", userId: "owner", actor: "agent", spaces: null, tools: null }, "search", { query: "空查询" }));
    }
    await search(app, "空查询", { userId: "owner" });
    await callTool({ app, runId: null, spaceId: "personal", userId: "owner", actor: "agent", spaces: null, tools: null }, "search", { query: "空查询" });
    expect(await all(app.db, "select * from search_log")).toEqual([]);
    for (const kind of ["ask", "front", "first-look", "guest", "lark-command"]) expect(isSearchAnswer(kind)).toBe(true);
    expect(isSearchAnswer("agent", { mention: {} })).toBe(true);
    expect(isSearchAnswer("agent", { spec: "assistant", lineNext: {} })).toBe(true);
    expect(isSearchAnswer("agent", { spec: "assistant", listenAssist: {} })).toBe(true);
    expect(isSearchAnswer("agent", { spec: "assistant" })).toBe(false);
    expect(isSearchAnswer("ask", { wake: true })).toBe(false);
    expect(isSearchAnswer("ask", { spec: "wiki-writer" })).toBe(false);
  });

  it("attributes opens to the most recent matching search, and outside reads to the latest search", async () => {
    const app = await setup(); await begin(app);
    await searchRun.run("turn", () => recordSearch(app, "一", [], [hit("memory", "m"), hit("chunk", "c", { sourceId: "s" })]));
    await searchRun.run("turn", () => recordSearch(app, "二", [], [hit("memory", "m"), hit("page", "personal/guide", { path: "guide" })]));
    await recordSearchOpen(app, "turn", "mem:m"); await recordSearchOpen(app, "turn", "mem:m");
    await recordSearchOpen(app, "turn", "page:personal/guide", ["src:s"]);
    await recordSearchOpen(app, "turn", "src:other"); await recordSearchOpen(app, "turn", "src:other");
    const rows = await all<{ opened: string; opened_other: number }>(app.db, "select opened, opened_other from search_log order by rowid");
    expect(rows.map(r => JSON.parse(r.opened))).toEqual([["src:s"], ["mem:m", "page:personal/guide"]]);
    expect(rows.map(r => r.opened_other)).toEqual([0,1]);
    await recordSearchOpen(app, "another", "mem:m");
    expect((await log(app)).opened_other).toBe(1);
  });

  it("hooks page, whole-source and memory reads, then fills citations from the answer and clears the turn", async () => {
    const app = await setup();
    const source = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "policy", title: "制度", text: "差旅报销制度" });
    const mem = await remember(app, { spaceId: "personal", kind: "fact", content: "报销要留凭据", createdBy: "user" });
    await writePage(app, "personal", "guide", { meta: { title: "报销", kind: "page" }, body: `[制度](src:${source.id}#L1-L1)` });
    const r = await createRun(app, { userId: "owner", kind: "ask", title: "查报销", spaceId: "personal" }); await begin(app, r.id);
    await searchRun.run(r.id, () => recordSearch(app, "报销", ["personal"], [hit("page", "personal/guide", { path: "guide" }), hit("memory", mem.id), hit("chunk", "c", { sourceId: source.id })]));
    const ctx = { app, runId: r.id, spaceId: "personal", userId: "owner", actor: "agent" as const, spaces: null, tools: null };
    await callTool(ctx, "read_page", { page: "guide" });
    await callTool(ctx, "read_source", { source: source.id });
    await callTool(ctx, "read_source", { source: `mem:${mem.id}` });
    expect(new Set(JSON.parse((await log(app)).opened))).toEqual(new Set(["page:personal/guide", `mem:${mem.id}`, `src:${source.id}`]));
    const thread = await resolveThread(app, { userId: "owner", channel: "web", chatId: "test", spaceId: "personal" });
    await addMessage(app, thread.thread.id, "assistant", `[[guide]] [制度](src:${source.id}#L1-L1) [记忆](mem:${mem.id})`, r.id);
    await finishSearchLog(app, r.id);
    expect(new Set(JSON.parse((await log(app)).cited))).toEqual(new Set(["page:personal/guide", `mem:${mem.id}`, `src:${source.id}`]));
    await recordSearchOpen(app, r.id, "src:later");
    expect((await log(app)).opened_other).toBe(0);
  });

  it("isolates recording failures from retrieval and deletes one retention batch while preserving first hits", async () => {
    const app = await setup(); await begin(app);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = await failWrites(app.db, "search_log", "insert", "fixture failure");
    const result = await searchRun.run("turn", () => callTool({ app, runId: "turn", spaceId: "personal", userId: "owner", actor: "agent", spaces: null, tools: null }, "search", { query: "空查询" }));
    expect(result.isError).toBe(false);
    expect(result.text).toContain("没有命中");
    expect(warn).toHaveBeenCalled();
    await dropFailure(app.db, "search_log", failure);
    await searchRun.run("turn", () => recordSearch(app, "旧", [], [hit("memory", "m")]));
    await run(app.db, "update search_log set at = '2026-10-01T00:00:00.000Z'");
    expect(await pruneSearchLog(app, Date.parse("2026-12-25T00:00:00Z"))).toBe(0); // 85 days: kept for three months
    expect(await pruneSearchLog(app, Date.parse("2027-01-05T00:00:00Z"))).toBe(1);
    expect(await all(app.db, "select * from search_seen")).toHaveLength(1);
    await searchRun.run("turn", () => recordSearch(app, "新", [], []));
    expect(await pruneSearchLog(app)).toBe(0);
    await run(app.db, `with recursive n(x) as (select 1 union all select x + 1 from n where x < 2001)
      insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,spaces)
      select 'old-' || x, '2026-10-01T00:00:00.000Z', 'turn', 'owner', 'answer', '', 'hash', 1 from n`);
    expect(await pruneSearchLog(app, Date.parse("2027-01-05T00:00:00Z"))).toBe(2000);
    expect(await pruneSearchLog(app, Date.parse("2027-01-05T00:00:00Z"))).toBe(1);
    expect(await all(app.db, "select * from search_log")).toHaveLength(1);
  });

  it("records and completes a real ACP/MCP turn using the fake agent", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-search-log-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "search-log", FAKE_SEARCH_STEPS: JSON.stringify([{ name: "search", arguments: { query: "报销制度", scope: "pages" } }, { name: "read_page", arguments: { page: "guide" } }]), FAKE_SEARCH_ANSWER: "按 [[guide]] 办理。" } }] }, sessions: { mergeMs: 0 } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      await writePage(app, "personal", "guide", { meta: { title: "报销制度", kind: "page" }, body: "报销制度：提交凭据。" });
      await readyTextSearch(app);
      const r = await receive(app, { userId: "owner", channel: "web", chatId: "search", text: "查报销制度", mergeMs: 0 });
      const done = await waitForRun(app, r.runId!);
      expect(done.error).toBeNull();
      // Completion bookkeeping is in the worker's finally, immediately after done is published.
      await vi.waitFor(async () => expect(JSON.parse((await log(app)).cited)).toEqual(["page:personal/guide"]));
      expect(JSON.parse((await log(app)).opened)).toEqual(["page:personal/guide"]);
      expect(await all(app.db, "select * from search_log")).toHaveLength(1);
    } finally { stopWorker(); await releaseAll(); await server.close(); await rested(); app.db.close(); }
  }, 60000);
});
