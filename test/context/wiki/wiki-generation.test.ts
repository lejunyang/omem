import { resolve } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { createRun, listRuns, startWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { one, run, dbTurn } from "../../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { generateWiki } from "../../../src/context/wiki/generate.ts";
import { nominate } from "../../../src/context/wiki/distill.ts";
import { pageChecks } from "../../../src/context/wiki/verify.ts";
import { pageBase, pageExists, writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
for (const id of ["project", "materials", "excluded"]) await createSpace(app, { id, name: id, kind: "project" });
await relateSpaces(app, "project", "materials", { origin: "owner" });
await relateSpaces(app, "project", "excluded", { origin: "owner" });
await createUser(app, { id: "reader", name: "用户" });
await addMember(app, "project", "reader", "editor");
await addMember(app, "materials", "reader", "reader");
// The caller can read excluded, but did not include it in this generation.
await addMember(app, "excluded", "reader", "reader");
await importText(app, "materials", { uri: "README.md", text: "项目 A 的示例材料" });
// 已经有页面的空间直接规划和写作；还没有页面的先交目录提纲（outline/outline-flow.test.ts）。
await writePage(app, "project", "about", { meta: { title: "关于", summary: "" }, body: "项目 A 是示例。" }, { actor: "user" });
app.config.agents.default = "fake";
app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "wiki" } })];
const server = await startServer(app, { port: 0, quiet: true });
afterAll(() => server.close());
const ctx: ToolContext = { app, runId: null, spaceId: "project", spaces: ["project", "materials"], writable: ["project"], tools: new Set(["generate_wiki", "read_run"]), actor: "agent", userId: "reader" };

it("rejects inaccessible inputs, read-only targets and missing tool permissions before enqueueing", async () => {
  for (const [context, args] of [
    [ctx, { space: "materials" }],
    [ctx, { source_spaces: ["excluded"] }],
    [{ ...ctx, spaces: null, writable: undefined }, { space: "personal" }],
    [{ ...ctx, tools: new Set() }, {}],
    [ctx, { space: "missing" }],
  ] as [ToolContext, Record<string, unknown>][]) {
    expect((await callTool(context, "generate_wiki", args)).isError).toBe(true);
  }
  expect(await listRuns(app)).toHaveLength(0);
});

it("runs planning and writing through ACP/MCP, preserving requirements, user and read/write boundaries", async () => {
  const origin = await createRun(app, { userId: "owner", kind: "ask", spaceId: "project", title: "发起问答" });
  await run(app.db, "update runs set status = 'done' where id = ?", origin.id);
  const focus = "当前代码优先，旧文档需辨别，使用流程图，草稿只作线索。";
  const receipt = await callTool({ ...ctx, runId: origin.id }, "generate_wiki", { focus, source_spaces: ["materials"] });
  expect(receipt.isError).toBe(false);
  expect(receipt.text).toContain("尚未生成完成");
  const plan = (await listRuns(app, { parentId: origin.id }))[0];
  expect(plan).toMatchObject({ kind: "wiki-plan", input: { focus, autoWrite: true, readSpaces: ["project", "materials"] } });
  await startWorker(app);
  const planned = await waitForRun(app, plan.id);
  expect(planned.status, planned.error ?? "").toBe("done");
  const children = await listRuns(app, { parentId: plan.id });
  expect(children).toHaveLength(1);
  const written = await waitForRun(app, children[0].id);
  expect(written.status, written.error ?? "").toBe("done");
  expect(written.input).toMatchObject({ instructions: focus, readSpaces: ["project", "materials"] });
  expect(written.output).toMatchObject({ page: "project/overview", published: true, draft: { slug: "overview" } });
  expect((await pageChecks(app, "project", "overview"))[0]).toMatchObject({ runId: written.id, status: written.output.check });
  for (const run of [planned, written]) {
    expect((await one<{ user_id: string }>(app.db, "select user_id from runs where id = ?", run.id))?.user_id).toBe("reader");
    const result = JSON.parse(String(run.output.summary));
    expect(result.prompt).toContain(focus);
    expect(result.read.isError).not.toBe(true);
    expect(result.blockedRead.isError).toBe(true);
    expect(result.blockedWrite.isError).toBe(true);
    expect(result.written.isError).not.toBe(true);
  }
  expect(pageExists(app, "project", "index")).toBe(true);
  expect(pageExists(app, "project", "overview")).toBe(true);
  expect(pageExists(app, "materials", "forbidden")).toBe(false);
  expect((await callTool(ctx, "read_run", { run_id: plan.id })).text).toContain(`[wiki-write/done]`);
}, 60000);

it("asks the page gate over ACP/MCP before the first check of a page nobody named", async () => {
  await createSpace(app, { id: "desk", name: "desk", kind: "project" });
  const brief = { slug: "overview", title: "概览", kind: "guide", question: "如何开始？", outline: "以示例说明", entry_points: [] };
  const writing = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "desk", title: "写作：概览", input: { brief, gate: true, readSpaces: ["desk", "materials"] } });
  await startWorker(app);
  const finished = await waitForRun(app, writing.id);
  expect(finished.status, finished.error ?? "").toBe("done");
  expect(finished.output).toMatchObject({ published: true, check: "passed", gates: { overview: { verdict: "keep", reason: "值班的人会来查" } } });
}, 60000);

it("lets a checked distillation writer read the numbered query evidence over ACP/MCP", async () => {
  const { recordCommand } = await import("../../../src/loops/improve/evals/tape.ts");
  const evidence = await createRun(app, { userId: "owner", kind: "ask", spaceId: "materials", title: "查退款失败" });
  await run(app.db, "update runs set status = 'done' where id = ?", evidence.id);
  recordCommand(app, evidence.id, { command: "demo-cli", args: ["logs", "--since", "20m"], code: 0, stdout: "REFUND_IN_PROGRESS", stderr: "" });
  const { id } = await nominate(app, { userId: "owner", origin: "run", runId: evidence.id, space: "project", kind: "knowledge", conclusion: "退款要先查单据状态" });
  const writing = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "project", title: "沉淀：退款查询", input: {
    brief: { slug: "refund-query", title: "退款查询", kind: "guide", question: "怎么查？", outline: "按查对的路径写", entry_points: [] },
    distillEvidence: true, distill: [id], readSpaces: ["project", "materials"], instructions: `核实排查的依据 run:${evidence.id}`,
  } });
  await run(app.db, "update distill_nominations set write_run = ? where id = ?", writing.id, id);
  await startWorker(app);
  const finished = await waitForRun(app, writing.id);
  expect(finished.status, finished.error ?? "").toBe("done");
  expect(finished.output.check).toBe("passed");
  await vi.waitFor(async () => expect(await one(app.db, "select status, result from distill_nominations where id = ?", id))
    .toEqual({ status: "written", result: '["page:project/refund-query"]' }));
  const writer = JSON.parse(String(finished.output.summary));
  expect(writer.names).toContain("read_run");
  expect(writer.names).not.toContain("save_skill");
  expect(writer.evidence.isError).not.toBe(true);
  expect(JSON.stringify(writer.evidence.content)).toContain("REFUND_IN_PROGRESS");
}, 60000);

it("supports plan-only HTTP and CLI entry with the same scope defaults", async () => {
  const index = pageBase(app, "project", "index");
  const response = await server.inject({ method: "POST", url: "/api/wiki/project/plan", payload: { focus: "只规划", autoWrite: false } });
  expect(response.statusCode).toBe(200);
  const web = response.json();
  const cli = await generateWiki(app, { userId: "owner", spaceId: "project", focus: "只规划", autoWrite: false });
  expect(web.input).toEqual(cli.input);
  for (const queued of [web, cli]) {
    const plan = await waitForRun(app, queued.id);
    expect(plan.status, plan.error ?? "").toBe("done");
    expect(await listRuns(app, { parentId: plan.id })).toHaveLength(0);
  }
  expect(pageBase(app, "project", "index")).toBe(index);
  const result = await server.inject({ method: "GET", url: "/api/wiki/project/planning?run=" + web.id });
  expect(result.statusCode).toBe(200);
  const { plan } = result.json();
  expect(plan).toMatchObject({ id: web.id, status: "done", pages: [{ slug: "overview", scheduled: false }] });
  const forged = await server.inject({ method: "POST", url: "/api/wiki/project/planning/write",
    payload: { runId: web.id, revision: plan.revision, slugs: ["forged"] } });
  expect(forged.statusCode).toBe(400);
  const branches = await server.inject({ method: "GET", url: "/api/wiki/project/planning/branches" });
  expect(branches.statusCode).toBe(200);
  expect(branches.json()).toMatchObject({ sourceSpace: "project", branches: expect.any(Array) });
}, 60000);

it("exposes the entry to the assistant, keeps writers separate, and rejects a removed target scope", async () => {
  const assistant = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "project", runId: null, scene: { chat: true, kind: "ask" } });
  // Wiki 的操作步骤已移到 curate 分组帮助，主助手的入口由本轮工具清单决定。
  expect(assistant.tools.has("generate_wiki")).toBe(true);
  const writer = await prepareRun(app, { actor: { role: "wiki-writer" }, spaceId: "project", runId: null });
  expect(writer.tools.has("generate_wiki")).toBe(false);
  await expect(() => prepareRun(app, { actor: { role: "wiki-writer" }, spaceId: "project", runId: null, spaces: ["project"], readScope: ["materials"] })).rejects.toThrow("不能访问");
});

it("takes a plan with directory index and case pages, and an empty plan when nothing needs writing", async () => {
  const { issueToolToken, toolContextForToken } = await import("../../../src/agents/tools.ts");
  const { run } = await import("../../../src/core/db.ts");
  const planning = await dbTurn(async () => {
    const planning = await createRun(app, { userId: "owner", kind: "wiki-plan", spaceId: "project", title: "规划 Wiki 目录", input: {} });
    await run(app.db, "update runs set status = 'done' where id = ?", planning.id);
    return planning;
  });
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: planning.id, spaceId: "project", spaces: null, tools: null, actor: "agent" })))!;
  const page = { question: "怎么查？", outline: "按一次真实的排查讲", entry_points: ["materials:README.md"] };
  const r = await callTool(ctx, "submit_plan", { pages: [{ slug: "cases/index", title: "排查案例", kind: "index", ...page }, { slug: "cases/refund-timeout", title: "退款超时", kind: "case", ...page }] });
  expect(r.text).toContain("2 页");
  expect(JSON.parse((await one<{ output: string }>(app.db, "select output from runs where id = ?", planning.id))!.output).plan).toHaveLength(2);
  // The pages there are enough: an empty plan is recorded, so the run does not end as "no plan".
  expect((await callTool(ctx, "submit_plan", { pages: [] })).text).toContain("没有要写的页面");
  expect(JSON.parse((await one<{ output: string }>(app.db, "select output from runs where id = ?", planning.id))!.output).plan).toEqual([]);
});

it("sends named existing pages straight to a writer, without planning", async () => {
  const { writePage } = await import("../../../src/context/wiki/store.ts");
  await writePage(app, "project", "systems/refund", { meta: { title: "退款流程", kind: "concept" } as never, body: "# 退款流程\n\n按已发货行计算。" }, { commit: false });
  await expect(() => generateWiki(app, { userId: "owner", spaceId: "project", focus: "补上运费的算法", pages: ["systems/none"] })).rejects.toThrow(/没有页面/);
  await expect(() => generateWiki(app, { userId: "owner", spaceId: "project", pages: ["systems/refund"] })).rejects.toThrow(/改什么/);
  const before = (await listRuns(app, { limit: 200 })).length;
  const r = await generateWiki(app, { userId: "owner", spaceId: "project", focus: "补上运费的算法", pages: ["systems/refund"] });
  expect(r.kind).toBe("wiki-write");
  expect(r.input).toMatchObject({ brief: { slug: "systems/refund", title: "退款流程", kind: "concept" }, instructions: "补上运费的算法" });
  // One writing run, no planning run.
  expect((await listRuns(app, { limit: 200 })).length).toBe(before + 1);
});
