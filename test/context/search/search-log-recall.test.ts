import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp, readyHome } from "../../helpers.ts";
import { failWrites } from "../../db-backends.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { search } from "../../../src/context/search/search.ts";
import { searchRun } from "../../../src/context/search/trace.ts";
import { beginSearchLog, type SearchResult } from "../../../src/context/search/search-log.ts";
import { searchFunnel } from "../../../src/loops/insights/search-funnel.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createRun, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { boot } from "../../../src/main.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const app of apps.splice(0)) app.db.close(); });
async function setup(userId = "owner") {
  const app = await testApp(); apps.push(app);
  if (userId !== "owner") await createUser(app, { id: userId, name: "项目成员" });
  const spaceId = personalSpaceId(userId);
  const r = await createRun(app, { kind: "ask", title: "查报销约定", spaceId, userId });
  await beginSearchLog(app, { id: r.id, kind: r.kind, input: {}, userId, spaceId });
  const ctx: ToolContext = { app, runId: r.id, spaceId, userId, actor: "agent", spaces: null, tools: null };
  return { app, ctx };
}
async function memory(app: Awaited<ReturnType<typeof testApp>>, content: string, extra: Partial<Parameters<typeof remember>[1]> = {}) {
  return remember(app, { spaceId: "personal", kind: "fact", content, createdBy: "user", ...extra });
}
async function rows(app: Awaited<ReturnType<typeof testApp>>) {
  return all<{ results: string; opened: string; cited: string; query: string; spaces: number; opened_other: number }>(app.db, "select * from search_log order by rowid");
}
async function recall(ctx: ToolContext, args: Record<string, unknown>) {
  const result = await searchRun.run(ctx.runId!, () => callTool(ctx, "recall", args));
  expect(result.isError, result.text).toBe(false);
  return result.text;
}

describe("recall search accounting", () => {
  it("records only the final folder, tag, subject and profile matches with their original scores and routes", async () => {
    const { app, ctx } = await setup();
    const base = { folder: "工作/报销", tags: ["凭据"], subject: "差旅" };
    const shared = await memory(app, "报销制度要求留车票", base);
    const own = await memory(app, "报销制度要求留发票", { ...base, agent: "investigator" });
    for (const [i, extra] of [{ folder: "生活" }, { tags: ["其他"] }, { subject: "采购" }, { agent: "other-profile" }].entries())
      await memory(app, `报销制度的其他约定 ${i}`, { ...base, ...extra });
    const hits = await search(app, "报销制度", { userId: "owner", spaces: ["personal"], types: ["memory"], limit: 100 });
    const expected = hits.filter(h => h.id === shared.id || h.id === own.id);
    expect(hits).toHaveLength(6);
    const text = await recall(ctx, { query: " *报销制度?%  ", space: "personal", folder: "工作", tag: "凭据", subject: "差旅", agent: "investigator" });
    expect(await rows(app)).toHaveLength(1);
    expect((await rows(app))[0]).toMatchObject({ query: "报销制度", spaces: 1, opened_other: 0 });
    expect(JSON.parse((await rows(app))[0].results)).toEqual(expected.map((h, i) => ({ kind: "memory", ref: `mem:${h.id}`, space: h.spaceId, rank: i + 1, score: h.score, via: h.via })));
    expect(JSON.parse((await rows(app))[0].opened)).toEqual(expected.map(h => `mem:${h.id}`));
    expect((await all<{ ref: string }>(app.db, "select ref from search_seen order by ref")).map(h => h.ref)).toEqual(expected.map(h => `mem:${h.id}`).sort());
    for (const h of hits) expect(text.includes(h.id)).toBe(expected.includes(h));
  });

  it("keeps capability-hidden member memories out of recall records and first hits", async () => {
    const { app, ctx } = await setup("reader");
    await createSpace(app, { id: "team", name: "项目 A" });
    await addMember(app, "team", "reader", "reader");
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('reader','memories.view','space','team','deny',current_timestamp,'owner')");
    const visible = await memory(app, "报销制度的个人约定", { spaceId: ctx.spaceId! });
    const hidden = await memory(app, "报销制度的团队约定", { spaceId: "team" });
    const text = await recall(ctx, { query: "报销制度" });
    expect(text).toContain(visible.id);
    expect(text).not.toContain(hidden.id);
    expect(await rows(app)).toHaveLength(1);
    expect(JSON.parse((await rows(app))[0].results)).toEqual([expect.objectContaining({ ref: `mem:${visible.id}`, rank: 1 })]);
    expect(await all(app.db, "select ref from search_seen")).toEqual([{ ref: `mem:${visible.id}` }]);
  });

  it("records ten of the final twenty returned memories and attributes opens to the recall rather than the preceding search", async () => {
    const { app, ctx } = await setup();
    for (let i = 0; i < 24; i++) await memory(app, `报销制度约定 ${i}`);
    await searchRun.run(ctx.runId!, () => callTool(ctx, "search", { query: "不存在的材料", scope: "pages" }));
    const expected = await search(app, "报销制度", { userId: "owner", types: ["memory"], limit: 100 });
    const text = await recall(ctx, { query: "报销制度", subject: "" });
    expect(await rows(app)).toHaveLength(2);
    expect((await rows(app))[0]).toMatchObject({ opened: "[]", opened_other: 0 });
    const logged = JSON.parse((await rows(app))[1].results) as SearchResult[];
    expect(logged.map(h => h.ref)).toEqual(expected.slice(0, 10).map(h => `mem:${h.id}`));
    expect(logged.map(h => h.rank)).toEqual([1,2,3,4,5,6,7,8,9,10]);
    expect(expected.filter(h => text.includes(h.id))).toHaveLength(20);
    expect(JSON.parse((await rows(app))[1].opened)).toEqual(logged.map(h => h.ref));
    expect((await rows(app))[1].opened_other).toBe(0);
    expect(await all(app.db, "select ref from search_seen")).toHaveLength(10);
  });

  it("records an empty final query result, but leaves directory browsing, background and no-run recall out", async () => {
    const { app, ctx } = await setup();
    await memory(app, "报销制度要留凭据");
    expect(await recall(ctx, { query: "报销制度", folder: "其他" })).toBe("没有相关记忆。");
    expect(await rows(app)).toHaveLength(1);
    expect((await rows(app))[0]).toMatchObject({ results: "[]", opened: "[]", opened_other: 0 });
    expect(await all(app.db, "select * from search_seen")).toEqual([]);
    await recall(ctx, { folder: "未归档" });
    await recall(ctx, { query: " *?% " });
    expect((await rows(app))[0]).toMatchObject({ opened: "[]", opened_other: 1 });
    const background = await createRun(app, { userId: "owner", kind: "agent", title: "整理", spaceId: "personal" });
    await beginSearchLog(app, { id: background.id, kind: background.kind, input: {}, userId: "owner", spaceId: "personal" });
    await recall({ ...ctx, runId: background.id }, { query: "报销制度" });
    await callTool({ ...ctx, runId: null }, "recall", { query: "报销制度" });
    expect(await rows(app)).toHaveLength(1);
  });

  it("still returns the recalled memory when recording fails", async () => {
    const { app, ctx } = await setup();
    const m = await memory(app, "报销制度要留凭据");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await failWrites(app.db, "search_log", "insert", "fixture failure");
    expect(await recall(ctx, { query: "报销制度" })).toContain(m.id);
    expect(warn).toHaveBeenCalled();
    expect(await rows(app)).toEqual([]);
  });

  it("counts recall-only answers in found, opened, cited and lifetime first hits through fake ACP/MCP", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-recall-log-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "search-log", FAKE_SEARCH_STEPS: JSON.stringify([{ name: "recall", arguments: { query: "报销制度" } }]) } }] }, sessions: { mergeMs: 0 } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const m = await memory(app, "报销制度要留凭据");
      await run(app.db, "update memories set created_at = '2026-10-01T00:00:00.000Z' where id = ?", m.id);
      app.config.agents.profiles[0].env!.FAKE_SEARCH_ANSWER = `按 [记忆](mem:${m.id}) 留凭据。`;
      const r = await receive(app, { userId: "owner", channel: "web", chatId: "recall", text: "查报销制度", mergeMs: 0 });
      expect((await waitForRun(app, r.runId!)).error).toBeNull();
      await vi.waitFor(async () => expect(JSON.parse((await rows(app))[0].cited)).toEqual([`mem:${m.id}`]));
      expect(await rows(app)).toHaveLength(1);
      expect((await rows(app))[0]).toMatchObject({ opened: JSON.stringify([`mem:${m.id}`]), opened_other: 0 });
      const funnel = await searchFunnel(app, { from: "2026-10-01T00:00:00.000Z", to: new Date(Date.now() + 1000).toISOString(), spaces: ["personal"] });
      expect(funnel.byKind.memory).toEqual({ total: 1, found: 1, opened: 1, cited: 1, neverFound: 0 });
      expect(funnel.neverFound).toEqual([]);
      expect(await all(app.db, "select ref from search_seen")).toEqual([{ ref: `mem:${m.id}` }]);
    } finally { stopWorker(); await releaseAll(); await server.close(); app.db.close(); }
  }, 60000);
});
