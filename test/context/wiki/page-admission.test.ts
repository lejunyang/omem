import { afterAll, expect, it } from "vitest";
import { callTool, revokeToolToken, toolContextForToken, type ToolContext } from "../../../src/agents/tools.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { pageExists, readPage } from "../../../src/context/wiki/store.ts";
import { insights } from "../../../src/loops/insights/insights.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
const spaceId = "personal";
const source = await importText(app, spaceId, { title: "差旅制度", text: "报销单由财务审核。" });
const page = { page: "guide/expense", title: "报销审核", summary: "谁审核", body: `报销单由财务审核。[制度](src:${source.id}#L1)` };
const server = await startServer(app, { port: 0, quiet: true });
afterAll(async () => { await server.close(); app.db.close(); });
const ctx: ToolContext = { app, actor: "agent", role: "ingest", userId: "owner", runId: null, spaceId, spaces: [spaceId], tools: null, agentProfile: "fake", model: "writer-a" };

it("近况整理角色可以首次创建工作近况，保留带日期的流水记录", async () => {
  const body = "2026-12-01 小王反馈项目 A 已上线。";
  const saved = await callTool({ ...ctx, role: "work-state" }, "write_page", {
    page: "state/work", kind: "topic", title: "工作近况", summary: "项目进展", body,
  });
  expect(saved.isError, saved.text).toBe(false);
  expect((await readPage(app, spaceId, "state/work")).body.trim()).toBe(body);
});

it("规划角色可以直接新建只有导航链接的目录页", async () => {
  const body = "- [[guide/expense|报销审核]]";
  const saved = await callTool({ ...ctx, role: "wiki-planner" }, "write_page", {
    page: "guide/index", kind: "index", title: "指南", summary: "指南目录", body,
  });
  expect(saved.isError, saved.text).toBe(false);
  expect((await readPage(app, spaceId, "guide/index")).body.trim()).toBe(body);
});

it("人物卡和案例页按路径或类型直接建页，引用仍须有效", async () => {
  for (const [page, kind] of [["people/wang", "page"], ["team/lin", "person"], ["cases/errors", "page"], ["refund", "case"]]) {
    const args = { page, kind, title: page, summary: "示例", body: "记录" };
    const saved = await callTool(ctx, "write_page", args);
    expect(saved.isError, saved.text).toBe(false);
    const bad = await callTool(ctx, "write_page", { ...args, body: `[制度](src:${source.id}#L99)` });
    expect(bad.text).toContain("超出材料范围");
  }
});

it("非写作角色新建有出处的普通知识页仍须提名", async () => {
  const denied = await callTool(ctx, "write_page", { ...page, page: "guide/new" });
  expect(denied).toMatchObject({ isError: true, text: expect.stringContaining("nominate_distill") });
  expect(pageExists(app, spaceId, "guide/new")).toBe(false);
});

it("写作角色新建知识页后，收录角色可以更新", async () => {
  const saved = await callTool({ ...ctx, role: "wiki-writer" }, "write_page", page);
  expect(saved.isError, saved.text).toBe(false);
  expect((await callTool(ctx, "write_page", { ...page, body: "差旅报销交财务审核。" })).isError).toBe(false);
  expect((await readPage(app, spaceId, page.page)).body.trim()).toBe("差旅报销交财务审核。");
});

it("主助手自己没有 write_page：提名新页的回执里有提名编号、状态和查看位置", async () => {
  const ask = await createRun(app, { userId: "owner", kind: "ask", title: "写一页报销流程", spaceId });
  await run(app.db, "update runs set status = 'done' where id = ?", ask.id);
  const prep = await prepareRun(app, { actor: { role: "assistant" }, userId: "owner", spaceId, runId: ask.id, scene: { kind: "ask", chat: true } });
  try {
    expect(prep.tools.has("write_page")).toBe(false);
    expect(prep.tools.has("nominate_distill")).toBe(true);
    const result = await callTool((await toolContextForToken(app, prep.token))!, "nominate_distill", {
      kind: "knowledge", conclusion: "差旅报销流程", detail: "差旅结束后提交报销单，财务负责审核申请人的报销单。", refs: [`src:${source.id}#L1`],
    });
    expect(result.isError, result.text).toBe(false);
    const row = (await one<{ id: string; status: string }>(app.db, "select id,status from distill_nominations where run_id = ?", ask.id))!;
    expect(row.status).toBe("pending");
    expect(result.text).toContain(`已提名 ${row.id}（待写）`);
    expect(result.text).toContain("数据 → 知识 → 留下了什么");
  } finally { await revokeToolToken(prep.token); }
});

it("网页手工新建和编辑不受 Agent 规则限制", async () => {
  for (const body of ["初稿", "修订"]) {
    const res = await server.inject({ method: "PUT", url: "/api/wiki/personal/page/manual", payload: { title: "手写页", body } });
    expect(res.statusCode, res.body).toBe(200);
    expect((await readPage(app, spaceId, "manual")).body.trim()).toBe(body);
  }
});

it("同一次提交有多个错误也只计一次，按角色和模型分列，记忆统计单独计算", async () => {
  for (const [role, model] of [["wiki-writer", "model-a"], ["wiki-writer", "model-b"], ["wiki-linter", "model-a"]]) {
    const result = await callTool({ ...ctx, role, model }, "write_page", { ...page, page: "empty", body: "# 标题" });
    expect(result.isError).toBe(true);
  }
  const rows = await all<{ codes: string }>(app.db, "select codes from memory_rejections where tool = 'write_page' and model = 'model-b'");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].codes)).toEqual(expect.arrayContaining(["empty", "no-source"]));
  const res = await server.inject("/api/memory-quality?days=7");
  expect(res.statusCode).toBe(200);
  const { stats, rejections } = res.json();
  expect(stats).toEqual([]);
  expect(rejections).toEqual([]);
  const day = (offset: number) => new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
  const shown = (await insights(app, "owner", { from: day(-1), to: day(1) }, { sections: ["distill"] })).sections[0];
  // Earlier cases in this file were turned back too: only these three rows are checked.
  const total = (await one<{ n: number }>(app.db, "select count(*) as n from memory_rejections where tool = 'write_page'"))!.n;
  expect(shown.metrics.find(m => m.key === "distill:refused")?.value).toBe(total);
  const chart = shown.charts.find(x => x.title.startsWith("被退回的页面写入"))!;
  const count = (role: string, model: string) => chart.series[0].values[chart.labels.findIndex(l => l.startsWith(role) && l.includes(model))];
  expect([count("wiki-writer", "model-a"), count("wiki-writer", "model-b"), count("wiki-linter", "model-a")]).toEqual([1, 1, 1]);
});

it("有人在对话里要这一页时直接新建（回答的那一轮和它交办出去的运行），后台运行里仍须提名", async () => {
  const answer = await createRun(app, { userId: "owner", kind: "ask", title: "建一页发票流程", spaceId, input: { answer: true } });
  const background = await createRun(app, { userId: "owner", kind: "ask", title: "后台跟进", spaceId });
  const args = { page: "guide/invoice", title: "发票开具", summary: "多久开出来", body: `发票在申请后三个工作日内开出，寄到登记的地址。[制度](src:${source.id}#L1)` };
  const denied = await callTool({ ...ctx, role: "assistant", runId: background.id }, "write_page", args);
  expect(denied).toMatchObject({ isError: true, text: expect.stringContaining("nominate_distill") });
  const saved = await callTool({ ...ctx, role: "assistant", runId: answer.id }, "write_page", args);
  expect(saved.isError, saved.text).toBe(false);
  expect(pageExists(app, spaceId, "guide/invoice")).toBe(true);
  // The answering run handed the writing on: the agent it started may create the page too.
  const handed = await createRun(app, { userId: "owner", kind: "agent", title: "写发票寄送", spaceId, parentId: answer.id });
  const child = await callTool({ ...ctx, role: "researcher", runId: handed.id }, "write_page",
    { page: "guide/invoice-post", title: "发票寄送", summary: "寄到哪", body: `纸质发票只寄到登记过的公司地址，电子发票发到申请人的邮箱。[制度](src:${source.id}#L1)` });
  expect(child.isError, child.text).toBe(false);
  // The shape checks still apply to a page asked for in the conversation.
  const empty = await callTool({ ...ctx, role: "assistant", runId: answer.id }, "write_page", { ...args, page: "guide/blank", body: "无" });
  expect(empty.isError).toBe(true);
});
