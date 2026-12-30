import { afterEach, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { beginSearchLog, recordSearch } from "../../../src/context/search/search-log.ts";
import { searchRun } from "../../../src/context/search/trace.ts";
import * as importer from "../../../src/context/sources/import.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { syncSpace } from "../../../src/context/wiki/jobs/pages.ts";
import { readPage, confirmPage, listPages, staleDetail, writePage } from "../../../src/context/wiki/store.ts";
import { runWikiUpkeep, SETTLE_MS, upkeepStatus } from "../../../src/context/wiki/upkeep.ts";
import { one, run } from "../../../src/core/db.ts";
import { updateSpace } from "../../../src/core/spaces.ts";
import { createRun, listRuns, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";

const day = 86_400_000;
const notice = "这页引用的材料之后有更新，正在重新核对";
const spaceId = "personal";
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  const start = new Date().setUTCHours(10, 0, 0, 0);
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const doc = (text: string) => upsertSource(app, { spaceId, kind: "doc", uri: "guide.md", title: "差旅报销制度", text });
  const { id } = await doc("出差后七天内提交。");
  const cite = `[制度](src:${id}#L1-L1)`;
  const page = (slug: string, kind = "guide") => writePage(app, spaceId, slug,
    { meta: { title: slug, kind }, body: `出差后七天内提交。${cite}` }, { commit: false });
  const change = async () => {
    vi.setSystemTime(start + 1000);
    await doc("出差后三天内提交。");
    vi.setSystemTime(start + 1000 + SETTLE_MS);
  };
  const ctx: ToolContext = { app, userId: "owner", spaceId, runId: null, actor: "agent", spaces: null, tools: null };
  const hits = async (slug: string) => {
    const ask = await createRun(app, { userId: ctx.userId, kind: "ask", spaceId, title: "报销期限" });
    await beginSearchLog(app, { ...ask, userId: ctx.userId });
    await searchRun.run(ask.id, () => recordSearch(app, "报销期限", [spaceId], [
      { type: "page", id: `${spaceId}/${slug}`, spaceId, path: slug, title: slug, snippet: "报销", score: 1, via: ["全文"] },
    ]));
    return ask.id;
  };
  const lints = () => listRuns(app, { kind: "wiki-lint" });
  return { app, ctx, page, change, hits, lints, start, cite, id };
}

it("近 30 天内读过或检索返回的知识页照旧巡检，闲置页保留引用变化和原文", async () => {
  const { app, ctx, page, change, hits, lints, start, id } = await setup();
  for (const slug of ["read", "hit", "old", "idle"]) await page(slug);
  vi.setSystemTime(start - 31 * day);
  await callTool(ctx, "read_page", { page: "old" });
  await hits("old");
  vi.setSystemTime(start - 29 * day);
  await callTool(ctx, "read_page", { page: "read" });
  await hits("hit");
  await change();
  expect((await upkeepStatus(app, spaceId)).waiting).toBe(2);
  expect(await runWikiUpkeep(app)).toMatchObject([{ kind: "wiki-lint", pages: 2 }]);
  expect((await lints())[0].input).toEqual({ pages: ["hit", "read"], recheck: [], auto: true });
  const changed = (await staleDetail(app, spaceId)).find(p => p.slug === "idle");
  expect(changed?.sources).toMatchObject([{ id, updatedAt: new Date(start + 1000).toISOString() }]);
  expect((await listPages(app, spaceId)).find(p => p.slug === "old")?.staleSources).toBe(1);
  expect((await callTool(ctx, "read_page", { page: "read" })).text).not.toContain(notice);
  expect((await callTool(ctx, "read_page", { page: "idle" })).text).toContain(notice);
  expect(await lints()).toHaveLength(2);
});

it("read_page 首次打开只排一次，巡检写回后引用和提示一起恢复", async () => {
  const { app, ctx, page, change, lints, cite } = await setup();
  const slug = "guides/expense";
  await page(slug);
  await change();
  expect(await runWikiUpkeep(app)).toEqual([]);
  expect((await callTool({ ...ctx, role: "wiki-linter" }, "read_page", { page: slug })).text).not.toContain(notice);
  expect(await lints()).toEqual([]);
  for (let i = 0; i < 2; i++) {
    const read = await callTool(ctx, "read_page", { page: slug });
    expect(read.text).toContain("出差后七天内提交。");
    expect(read.text).toContain(notice);
  }
  expect(await lints()).toHaveLength(1);
  const [lint] = await lints();
  expect(lint.input).toEqual({ pages: [slug], recheck: [], auto: true, onUse: true });
  expect(await runUser(app, lint.id)).toBe(ctx.userId);
  await run(app.db, "update runs set status = 'running' where id = ?", lint.id);
  expect((await callTool(ctx, "read_page", { page: slug })).text).toContain(notice);
  const written = await callTool({ ...ctx, role: "wiki-linter", runId: lint.id }, "write_page",
    { base: (await readPage(app, spaceId, slug)).revision, page: slug, title: "差旅报销", summary: "报销期限", body: `出差后三天内提交。${cite}` });
  expect(written.isError, written.text).toBe(false);
  expect(await staleDetail(app, spaceId)).toEqual([]);
  const read = await callTool(ctx, "read_page", { page: slug });
  expect(read.text).toContain("出差后三天内提交。");
  expect(read.text).not.toContain(notice);
  expect(await lints()).toHaveLength(1);
});

it("引用过期后只搜到不触发，下一轮巡检也等到打开才排", async () => {
  const { app, ctx, page, change, hits, lints } = await setup();
  await page("expense");
  await change();
  expect(await runWikiUpkeep(app)).toEqual([]);
  const runId = await hits("expense");
  const opened = async () => JSON.parse((await one<{ opened: string }>(app.db, "select opened from search_log where run_id = ?", runId))!.opened);
  expect(await opened()).toEqual([]);
  expect(await runWikiUpkeep(app)).toEqual([]);
  expect(await lints()).toHaveLength(0);
  const result = await callTool({ ...ctx, runId }, "read_page", { page: "expense" });
  expect(result.text).toContain(notice);
  expect(await opened()).toEqual(["page:personal/expense"]);
  expect(await lints()).toHaveLength(1);
  expect((await lints())[0].input).toMatchObject({ pages: ["expense"], onUse: true });
});

it("网页打开现有内容触发一次，确认后清掉提示，关闭自动检查的空间照旧", async () => {
  const { app, page, change, lints } = await setup();
  await page("expense");
  await page("other");
  await change();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const open = async (slug: string) => (await server.inject(`/api/wiki/personal/page/${slug}`)).json();
    expect((await server.inject("/api/wiki/personal")).json()).toMatchObject({ stale: 2, upkeep: { waiting: 0 } });
    expect(await lints()).toEqual([]);
    for (let i = 0; i < 2; i++) expect(await open("expense")).toMatchObject({ notice, body: expect.stringContaining("出差后七天内提交。") });
    await confirmPage(app, spaceId, "expense");
    expect(await open("expense")).not.toHaveProperty("notice");
    await updateSpace(app, spaceId, { settings: { autoLint: false } });
    expect(await open("other")).not.toHaveProperty("notice");
    expect(await lints()).toHaveLength(1);
  } finally { await server.close(); }
});

it("目录、工作近况、人物卡和案例页沿用原巡检", async () => {
  const { app, page, change, lints } = await setup();
  const slugs = ["cases/a", "guides/index", "people/wang", "state/work"];
  for (const slug of slugs) await page(slug);
  await page("handbook", "index");
  await page("team/lin", "person");
  await page("expense");
  await change();
  await runWikiUpkeep(app);
  expect((await lints())[0].input.pages).toEqual([...slugs, "handbook", "team/lin"].sort());
});

it("目录同步只给活跃页排检查，全部闲置时不排", async () => {
  const { app, ctx, page, change, lints, id } = await setup();
  await page("idle");
  await page("read");
  await change();
  vi.spyOn(importer, "syncDirectorySpace").mockResolvedValue({ updated: 1, created: 0, removed: 0, unchanged: 0, skipped: [], sourceIds: [id] });
  const sync = await createRun(app, { kind: "sync", spaceId, userId: ctx.userId, title: "同步" });
  const execute = () => syncSpace({ app, run: sync, signal: new AbortController().signal, event() {}, output() {} });
  await execute();
  expect(await lints()).toEqual([]);
  await run(app.db, "insert into page_reads(space_id,slug,day,n) values(?,?,?,1)", spaceId, "read", new Date().toISOString().slice(0, 10));
  await execute();
  expect(await lints()).toMatchObject([{ parentId: sync.id, input: { pages: ["read"] } }]);
  await confirmPage(app, spaceId, "read");
  expect((await callTool(ctx, "read_page", { page: "idle" })).text).toContain(notice);
  await execute();
  expect(await lints()).toHaveLength(2);
});
