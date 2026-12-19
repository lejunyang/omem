import { afterAll, expect, it } from "vitest";
import { callTool, revokeToolToken, toolContextForToken, type ToolContext } from "../../../src/agents/tools.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { pageExists, readPage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

const app = testApp();
const spaceId = "personal";
const source = importText(app, spaceId, { title: "差旅制度", text: "报销单由财务审核。" });
const page = { page: "guide/expense", title: "报销审核", summary: "谁审核", body: `报销单由财务审核。[制度](src:${source.id}#L1)` };
const server = await startServer(app, { port: 0, quiet: true });
afterAll(async () => { await server.close(); app.db.close(); });
const ctx: ToolContext = { app, actor: "agent", role: "ingest", userId: "owner", runId: null, spaceId, spaces: [spaceId], tools: null, agentProfile: "fake", model: "writer-a" };

it("收录只能更新已有页，写作角色可以新建。目录页也要经过写作角色", async () => {
  for (const args of [page, { ...page, kind: "index", page: "guide/index" }]) {
    const denied = await callTool(ctx, "write_page", args);
    expect(denied).toMatchObject({ isError: true, text: expect.stringContaining("nominate_distill") });
    expect(pageExists(app, spaceId, args.page)).toBe(false);
  }
  const saved = await callTool({ ...ctx, role: "wiki-writer" }, "write_page", page);
  expect(saved.isError, saved.text).toBe(false);
  expect((await callTool(ctx, "write_page", { ...page, body: "差旅报销交财务审核。" })).isError).toBe(false);
  expect(readPage(app, spaceId, page.page).body.trim()).toBe("差旅报销交财务审核。");
});

it("本人在对话里提名新页，回执里有提名编号、状态和查看位置", async () => {
  const ask = createRun(app, { userId: "owner", kind: "ask", title: "写一页报销流程", spaceId });
  run(app.db, "update runs set status = 'done' where id = ?", ask.id);
  const prep = prepareRun(app, { actor: { role: "assistant" }, userId: "owner", spaceId, runId: ask.id, scene: { kind: "ask", chat: true } });
  try {
    expect(prep.tools.has("write_page")).toBe(false);
    expect(prep.tools.has("nominate_distill")).toBe(true);
    const result = await callTool(toolContextForToken(app, prep.token)!, "nominate_distill", {
      kind: "knowledge", conclusion: "差旅报销流程", detail: "差旅结束后提交报销单，财务负责审核申请人的报销单。", refs: [`src:${source.id}#L1`],
    });
    expect(result.isError, result.text).toBe(false);
    const row = one<{ id: string; status: string }>(app.db, "select id,status from distill_nominations where run_id = ?", ask.id)!;
    expect(row.status).toBe("pending");
    expect(result.text).toContain(`已提名 ${row.id}（待写）`);
    expect(result.text).toContain("数据 → 知识 → 留下了什么");
  } finally { revokeToolToken(prep.token); }
});

it("网页手工新建和编辑不受 Agent 规则限制", async () => {
  for (const body of ["初稿", "修订"]) {
    const res = await server.inject({ method: "PUT", url: "/api/wiki/personal/page/manual", payload: { title: "手写页", body } });
    expect(res.statusCode, res.body).toBe(200);
    expect(readPage(app, spaceId, "manual").body.trim()).toBe(body);
  }
});

it("同一次提交有多个错误也只计一次，按角色和模型分列，记忆统计单独计算", async () => {
  for (const [role, model] of [["wiki-writer", "model-a"], ["wiki-writer", "model-b"], ["wiki-linter", "model-a"]]) {
    const result = await callTool({ ...ctx, role, model }, "write_page", { ...page, page: "empty", body: "# 标题" });
    expect(result.isError).toBe(true);
  }
  const rows = all<{ codes: string }>(app.db, "select codes from memory_rejections where tool = 'write_page' and model = 'model-b'");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].codes)).toEqual(expect.arrayContaining(["empty", "no-source"]));
  const res = await server.inject("/api/memory-quality?days=7");
  expect(res.statusCode).toBe(200);
  const { stats, rejections, wikiRejections } = res.json();
  expect(stats).toEqual([]);
  expect(rejections).toEqual([]);
  expect(wikiRejections).toEqual(expect.arrayContaining([
    { role: "wiki-writer", backend: "fake", model: "model-a", rejected: 1 },
    { role: "wiki-writer", backend: "fake", model: "model-b", rejected: 1 },
    { role: "wiki-linter", backend: "fake", model: "model-a", rejected: 1 },
  ]));
});
