import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { registerLongTaskRoutes } from "../../../src/loops/supervise/long-tasks-http.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import "../../../src/kernel/agent/jobs.ts";
import { __testHandlers as handlers, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import * as agentWork from "../../../src/context/work/agent-work.ts";
import { onWorkRunSettled, queueAgentRound, refreshWork, saveWork, startAgentWork } from "../../../src/context/work/agent-work.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { confirmLongTaskBrief } from "../../../src/loops/supervise/long-tasks.ts";
import { submitSupervisorReport } from "../../../src/loops/supervise/supervisor-report.ts";
import { reportSchema } from "../../../src/loops/supervise/supervisor-schema.ts";
import { setWebFetchForTests } from "../../../src/adapters/web-search/http.ts";
import { pollWebResearch } from "../../../src/adapters/web-search/research.ts";
import { createUser, addMember } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { getRun, createRun, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { createThread, getThread } from "../../../src/kernel/agent/session/threads.ts";
import { runCommand } from "../../../src/loops/chat/commands.ts";
import { getLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { delegatableRole } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { callTool, revokeToolToken } from "../../../src/agents/tools.ts";
import { roleGroupOf } from "../../../src/core/config.ts";
import { setWebKey } from "../../../src/adapters/web-search/keys.ts";
import { researchStatus } from "../../../src/adapters/web-search/research.ts";
import { sourceText } from "../../../src/context/sources/store.ts";
import { supervisorFacts, supervisorHours, supervisorRounds } from "../../../src/loops/supervise/supervisor.ts";
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
async function setup() {
  const app = await testApp(); apps.push(app); app.baseUrl = "http://127.0.0.1:4317";
  app.config.agents.profiles.push({ id: "demo", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  app.config.agents.tiers.strong = { profile: "demo" }; return app;
}
afterEach(() => { vi.restoreAllMocks(); setWebFetchForTests(null); apps.splice(0).forEach(app => app.db.close()); });

describe("researcher role and command", () => {
  it("declares tools that exist, reads its skill, and belongs to research", async () => {
    const app = await setup(); const role = loadRole("researcher", app);
    expect(role.skills).toContain("research"); expect(role.tools).toEqual(expect.arrayContaining(["web_search", "web_read", "web_research", "read_source", "import_url", "write_file", "recall", "remember", "ask_user", "write_page", "read_skill"]));
    expect(roleGroupOf("researcher")?.id).toBe("research"); expect(delegatableRole("researcher")).toBe(true); expect(delegatableRole("guest")).toBe(false);
    const prep = await prepareRun(app, { actor: { role: "researcher" }, runId: null, spaceId: "personal" });
    expect(prep.label).toBe("researcher"); expect(prep.tools.has("web_search")).toBe(false); expect(prep.tools.has("web_read")).toBe(true); await revokeToolToken(prep.token);
  });
  it("/调研 creates an active long task and queues researcher with the original conversation as root", async () => {
    const app = await setup(); const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const answer = await runCommand(app, thread, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    expect(answer).toMatch(/已交给调研角色/); expect(answer).toContain("#/ask/");
    const row = (await one<{ id: string }>(app.db, "select id from long_tasks where goal=?", "比较数据库"))!;
    const task = await getLongTask(app, row.id); expect(task).toMatchObject({ status: "active", goal: "比较数据库", sourceKind: "agentWork" });
    expect((await getThread(app, task.threadId)).parentId).toBe(thread.id);
    const worker = await seqMap(await all<{ id: string }>(app.db, "select id from runs where json_extract(input,'$.spec')='researcher'"), r => getRun(app, r.id));
    expect(worker).toHaveLength(1); expect(worker[0]).toMatchObject({ status: "queued", input: { spec: "researcher", longTaskId: task.id, threadId: task.threadId, assistantScope: { userId: "owner", spaces: ["personal"] } } });
    expect((worker[0].output.agentWork as { rootConversationId: string }).rootConversationId).toBe(thread.id);
  });
  it("run_agent accepts the declared researcher role and preserves permission ceilings", async () => {
    const app = await setup(); const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const origin = await createRun(app, { userId: "owner", kind: "ask", title: "Question", spaceId: "personal", input: { conversationId: thread.id } });
    const ctx = { app, runId: origin.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["run_agent", "read_source", "web_read"]), actor: "agent" as const, role: "assistant", userId: "owner" };
    const r = await callTool(ctx, "run_agent", { name: "researcher", task: "Compare databases" }); expect(r.isError).toBe(false);
    const row = (await one<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='agent'", origin.id))!;
    const worker = await getRun(app, row.id); expect(worker.input.spec).toBe("researcher");
    expect(worker.input.assistantScope).toMatchObject({ userId: "owner", spaces: ["personal"], denyTools: expect.arrayContaining(["web_research", "write_page"]) });
    expect((await callTool(ctx, "run_agent", { name: "wiki-writer", task: "write" })).isError).toBe(true);
  });
  it("runs the queued worker with researcher, then hands the completed report back to the original conversation", async () => {
    const app = await setup(); const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    await runCommand(app, thread, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    const task = await getLongTask(app, (await one<{ id: string }>(app.db, "select id from long_tasks"))!.id);
    const worker = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='agent'"))!.id);
    const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "结论与报告", profileId: "demo", ai: { profile: "demo" }, agent: "demo", sessionId: "research-session", stopReason: "end_turn" });
    const ctx = { app, run: worker, signal: new AbortController().signal, event: () => {}, output: () => {} };
    const result = await handlers.get("agent")!(ctx);
    expect(role.mock.calls[0][1]).toMatchObject({ role: "researcher", userId: "owner", readScope: ["personal"] });
    await setRunOutput(app, worker.id, result!); await run(app.db, "update runs set status='done' where id=?", worker.id);
    const settled = (await onWorkRunSettled(app, await getRun(app, worker.id)))!;
    expect((await getRun(app, settled.coordinateRunId!)).kind).toBe("supervise");
    await confirmLongTaskBrief(app, task.id, { doneWhen: ["核对来源并交报告"] });
    const reportRun = settled.coordinateRunId!;
    await run(app.db, "update runs set status='running' where id=?", reportRun);
    const report = reportSchema.parse({ stage: "报告", status: "done", goalCheck: ["已核对来源"], progress: { done: ["结论与报告 [原文](src:demo#L1-L2)"], doing: [], next: [] }, decisions: [], actions: [], askOwner: [] });
    await submitSupervisorReport(app, reportRun, report);
    expect((await getLongTask(app, task.id)).status).toBe("done");
    const wakes = await all<{ id: string }>(app.db, "select id from runs where kind='wake' and parent_id=?", reportRun);
    expect(wakes).toHaveLength(1);
    expect((await getRun(app, wakes[0].id)).input).toMatchObject({ target: { conversationId: thread.id }, childReport: { report: expect.stringContaining("结论与报告") } });
    await expect(submitSupervisorReport(app, reportRun, report)).rejects.toThrow();
    expect(await all(app.db, "select id from runs where kind='wake' and parent_id=?", reportRun)).toHaveLength(1);
  });
  it("async research resumes its specialist with the original tool and space ceiling", async () => {
    const app = await setup(); app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const origin = await createRun(app, { kind: "agent", title: "Research", spaceId: "personal", userId: "owner", input: { spec: "researcher", threadId: thread.id,
      assistantScope: { userId: "owner", spaces: ["personal"], readScope: ["personal"], denyTools: ["write_page"], lark: { chats: [] } } } });
    await run(app.db, "update runs set status='done' where id=?", origin.id);
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    const ctx = { app, runId: origin.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["web_research", "read_source"]), actor: "agent" as const, role: "researcher", userId: "owner" };
    const started = await callTool(ctx, "web_research", { question: "Compare databases" }); expect(started.isError).toBe(false);
    await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01'");
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Report", grounding: [] } }));
    await pollWebResearch(app);
    const next = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='agent'", origin.id))!.id);
    expect(next.input).toMatchObject({ spec: "researcher", threadId: thread.id, resumeFromRun: origin.id,
      assistantScope: { readScope: ["personal"], denyTools: ["write_page"] }, denyTools: expect.arrayContaining(["write_page", "run_agent"]) });
    expect(await all(app.db, "select id from runs where kind='wake' and parent_id=?", origin.id)).toHaveLength(0);
    await pollWebResearch(app);
    expect(await all(app.db, "select id from runs where parent_id=? and kind='agent'", origin.id)).toHaveLength(1);
  });
  it("delegates from personal to a project, writes the report there and returns through researcher to the original conversation", async () => {
    const app = await setup(); await createSpace(app, { id: "project-a", name: "Project A" });
    app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const ask = await createRun(app, { userId: "owner", kind: "ask", title: "Question", spaceId: "personal", input: { conversationId: root.id } });
    const ctx = { app, runId: ask.id, spaceId: "personal", spaces: ["personal", "project-a"], writable: ["personal", "project-a"],
      tools: new Set(["run_agent", "web_research", "read_source"]), actor: "agent" as const, role: "assistant", userId: "owner" };
    expect((await callTool(ctx, "run_agent", { name: "researcher", space: "project-a", task: "Compare databases" })).isError).toBe(false);
    const worker = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='agent'", ask.id))!.id);
    expect(worker).toMatchObject({ spaceId: "project-a", input: { threadId: root.id } });
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    const started = await callTool({ ...ctx, runId: worker.id, spaceId: "project-a", role: "researcher" }, "web_research", { question: "Compare databases" });
    expect(started.isError).toBe(false);
    const id = (await one<{ id: string }>(app.db, "select id from web_research_tasks"))!.id;
    await run(app.db, "update runs set status='done' where id in (?,?)", ask.id, worker.id);
    await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01' where id=?", id);
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Database comparison", grounding: [] } }));
    await pollWebResearch(app);
    const done = await researchStatus(app, id, "owner");
    expect(done).toMatchObject({ space: "project-a", threadId: root.id, status: "completed", deliveredAt: expect.any(String) });
    expect((await one<{ space_id: string }>(app.db, "select space_id from sources where id=?", done.reportId!))!.space_id).toBe("project-a");
    expect(await sourceText(app, done.reportId!)).toContain("Database comparison");
    const resumed = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='agent'", worker.id))!.id);
    expect(resumed).toMatchObject({ spaceId: "project-a", input: { spec: "researcher", threadId: root.id, resumeFromRun: worker.id,
      assistantScope: worker.input.assistantScope, denyTools: expect.arrayContaining(["write_page"]) } });
    vi.spyOn(runner, "runRole").mockResolvedValue({ text: "数据库比较结论", profileId: "demo", ai: { profile: "demo" }, agent: "demo", stopReason: "end_turn" });
    await handlers.get("agent")!({ app, run: resumed, signal: new AbortController().signal, event: () => {}, output: () => {} });
    expect((await one<{ text: string }>(app.db, "select text from messages where conversation_id=? and json_extract(meta,'$.runId')=?", root.id, resumed.id))!.text).toContain("数据库比较结论");
  });
  it("waits for the specialist to finish before resuming async research and charges the resumed work round", async () => {
    const app = await setup(); app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    await runCommand(app, root, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    const task = await getLongTask(app, (await one<{ id: string }>(app.db, "select id from long_tasks"))!.id);
    const worker = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='agent'"))!.id);
    await run(app.db, "update runs set status='running' where id=?", worker.id);
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    const ctx = { app, runId: worker.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["web_research", "read_source"]), actor: "agent" as const, role: "researcher", userId: "owner" };
    expect((await callTool(ctx, "web_research", { question: "Compare databases" })).isError).toBe(false);
    await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01'");
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Report", grounding: [] } }));
    await pollWebResearch(app);
    expect(await all(app.db, "select id from runs where kind='agent'")).toHaveLength(1);
    expect((await one<{ delivered_at: string | null }>(app.db, "select delivered_at from web_research_tasks"))!.delivered_at).toBeNull();
    await run(app.db, "update runs set status='done' where id=?", worker.id);
    const settled = (await onWorkRunSettled(app, await getRun(app, worker.id)))!;
    await confirmLongTaskBrief(app, task.id, { doneWhen: ["核对报告"] });
    const { supervisorFacts } = await import("../../../src/loops/supervise/supervisor.ts");
    expect((await supervisorFacts(app, task)).active).toBe(1);
    await run(app.db, "update runs set status='running' where id=?", settled.coordinateRunId!);
    const report = reportSchema.parse({ stage: "报告", status: "done", goalCheck: [], progress: { done: [], doing: [], next: [] }, decisions: [], actions: [], askOwner: [] });
    await expect(submitSupervisorReport(app, settled.coordinateRunId!, report)).rejects.toThrow("仍有运行");
    await pollWebResearch(app);
    const work = (await getRun(app, task.sourceId!)).output.agentWork as { rounds: { runId: string; agent: string }[]; runs: number };
    expect(work.runs).toBe(2); expect(work.rounds).toHaveLength(2);
    expect((await getRun(app, work.rounds[1].runId)).input).toMatchObject({ spec: "researcher", longTaskId: task.id, resumeFromRun: worker.id, denyTools: expect.arrayContaining(["write_page"]) });
    await pollWebResearch(app); expect(await all(app.db, "select id from runs where kind='agent'")).toHaveLength(2);
  });
  it.each(["rounds", "hours"])("delivers a finished async report to the follow-up when the %s budget is exhausted", async budget => {
    const app = await setup(); app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    if (budget === "rounds") app.config.agents.autoAdvance.codeRoundsMax = 1;
    const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    await runCommand(app, root, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    const taskId = (await one<{ id: string }>(app.db, "select id from long_tasks"))!.id;
    const worker = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='agent'"))!.id);
    const ctx = { app, runId: worker.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["web_research", "read_source"]), actor: "agent" as const, role: "researcher", userId: "owner" };
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    expect((await callTool(ctx, "web_research", { question: "Compare databases" })).isError).toBe(false);
    const researchId = (await one<{ id: string }>(app.db, "select id from web_research_tasks"))!.id;
    await run(app.db, "update runs set status='done' where id=?", worker.id);
    if (budget === "hours") {
      const ago = new Date(Date.now() - 3600_000).toISOString();
      await run(app.db, "update long_tasks set created_at=?,budget=json_set(budget,'$.hours',0.5) where id=?", ago, taskId);
      await run(app.db, "update runs set started_at=?,finished_at=? where id=?", ago, new Date().toISOString(), worker.id);
    }
    const task = await getLongTask(app, taskId), before = await supervisorHours(app, task);
    await onWorkRunSettled(app, await getRun(app, worker.id));
    expect((await supervisorFacts(app, task)).active).toBe(1);
    await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01' where id=?", researchId);
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Database comparison", grounding: [] } }));
    await pollWebResearch(app);
    const done = await researchStatus(app, researchId, "owner");
    expect(done).toMatchObject({ status: "completed", deliveredAt: expect.any(String), reportId: expect.any(String) });
    const follow = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='supervise' and status='queued'"))!.id);
    expect(follow.input).toMatchObject({ longTaskId: taskId, threadId: task.threadId, spaces: ["personal"] });
    const events = follow.input.events as { note: string }[];
    expect(events.some(e => e.note.includes(`#/sources/${done.reportId}`) && e.note.includes(budget === "rounds" ? "1 个工作轮次" : "0.5 小时"))).toBe(true);
    expect((await supervisorFacts(app, task)).active).toBe(0);
    expect((await supervisorRounds(app, task)).total).toBe(1); expect(await supervisorHours(app, task)).toBeCloseTo(before);
    expect(((await getRun(app, task.sourceId!)).output.agentWork as { runs: number }).runs).toBe(1);
    await pollWebResearch(app); expect(await all(app.db, "select id from runs where kind='agent'")).toHaveLength(1);
    await confirmLongTaskBrief(app, taskId, { doneWhen: ["核对报告"] });
    await run(app.db, "update runs set status='running' where id=?", follow.id);
    await submitSupervisorReport(app, follow.id, reportSchema.parse({ stage: "报告", status: "done", goalCheck: ["已核对报告"],
      progress: { done: [`数据库比较 [报告](src:${done.reportId}#L1-L4)`], doing: [], next: [] }, decisions: [], actions: [], askOwner: [] }));
    expect(await getLongTask(app, taskId)).toMatchObject({ status: "done", budget: task.budget });
    expect((await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='wake' and parent_id=?", follow.id))!.id)).input).toMatchObject({ target: { conversationId: root.id } });
  });
  it.each(["paused", "done"])("receives async results only through a valid %s follow-up", async status => {
    const app = await setup(); app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    await runCommand(app, root, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    const task = await getLongTask(app, (await one<{ id: string }>(app.db, "select id from long_tasks"))!.id);
    const worker = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='agent'"))!.id);
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    expect((await callTool({ app, runId: worker.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["web_research"]), actor: "agent", role: "researcher", userId: "owner" }, "web_research", { question: "Compare databases" })).isError).toBe(false);
    const id = (await one<{ id: string }>(app.db, "select id from web_research_tasks"))!.id;
    await run(app.db, "update runs set status='done' where id=?", worker.id);
    await run(app.db, "update runs set status='cancelled' where kind='supervise'");
    await run(app.db, "update long_tasks set status=? where id=?", status, task.id);
    await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01' where id=?", id);
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Report", grounding: [] } }));
    if (status === "paused") {
      await pollWebResearch(app);
      const done = await researchStatus(app, id, "owner");
      expect(done).toMatchObject({ status: "completed", deliveredAt: expect.any(String) });
      expect(JSON.parse((await one<{ state: string }>(app.db, "select state from long_tasks where id=?", task.id))!.state).pausedEvents).toEqual(expect.arrayContaining([expect.objectContaining({ note: expect.stringContaining(`#/sources/${done.reportId}`) })]));
    } else {
      const wake = vi.fn(); await pollWebResearch(app, { wake });
      expect(await researchStatus(app, id, "owner")).toMatchObject({ status: "completed", reportId: expect.any(String), deliveredAt: null,
        deliveryCancelledAt: expect.any(String), deliveryError: expect.stringContaining("已完成") });
      expect((await supervisorFacts(app, await getLongTask(app, task.id))).active).toBe(0);
      await pollWebResearch(app, { wake }); expect(wake).not.toHaveBeenCalled();
    }
    expect(await all(app.db, "select id from runs where kind='agent'")).toHaveLength(1);
    expect(await all(app.db, "select id from runs where kind='supervise' and status='queued'")).toHaveLength(0);
  });
  it("ends a long task waiting for an external report through the actual API and still delivers the next research", async () => {
    const app = await setup(); app.config.agents.autoAdvance.codeRoundsMax = 1;
    app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    const start = async (question: string) => {
      await runCommand(app, root, `/调研 ${question}`, { channel: "web", text: `/调研 ${question}`, userId: "owner" });
      const task = await getLongTask(app, (await one<{ id: string }>(app.db, "select id from long_tasks where goal=?", question))!.id);
      const worker = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='agent' and json_extract(input,'$.longTaskId')=?", task.id))!.id);
      const started = await callTool({ app, runId: worker.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["web_research"]), actor: "agent", role: "researcher", userId: "owner" }, "web_research", { question });
      expect(started.isError).toBe(false);
      const research = (await one<{ id: string }>(app.db, "select id from web_research_tasks where run_id=?", worker.id))!;
      await run(app.db, "update runs set status='done' where id=?", worker.id);
      await onWorkRunSettled(app, await getRun(app, worker.id));
      return { task, research };
    };
    const old = await start("比较数据库");
    expect((await supervisorFacts(app, old.task)).active).toBe(1);
    const server = Fastify(); registerLongTaskRoutes(server, app, () => "owner");
    try {
      const response = await server.inject({ method: "PATCH", url: `/api/long-tasks/${old.task.id}`, payload: { action: "end" } });
      expect(response.statusCode).toBe(200); expect(response.json().status).toBe("ended");
    } finally { await server.close(); }
    const before = await all(app.db, "select id,input from runs where json_extract(input,'$.longTaskId')=?", old.task.id);
    const next = await start("比较存储方案");
    await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01' where id=?", old.research.id);
    await run(app.db, "update web_research_tasks set next_poll_at='2001-01-01' where id=?", next.research.id);
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Database comparison report", grounding: [] } }));
    await pollWebResearch(app);
    const cancelled = await researchStatus(app, old.research.id, "owner"), delivered = await researchStatus(app, next.research.id, "owner");
    expect(cancelled).toMatchObject({ status: "completed", deliveredAt: null, deliveryCancelledAt: expect.any(String), deliveryError: expect.stringContaining("已结束") });
    expect(await sourceText(app, cancelled.reportId!)).toContain("Database comparison report");
    expect(delivered).toMatchObject({ status: "completed", deliveredAt: expect.any(String), deliveryCancelledAt: null });
    const follow = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='supervise' and status='queued' and json_extract(input,'$.longTaskId')=?", next.task.id))!.id);
    expect(follow.input.events).toEqual(expect.arrayContaining([expect.objectContaining({ note: expect.stringContaining(`#/sources/${delivered.reportId}`) })]));
    expect((await supervisorFacts(app, await getLongTask(app, old.task.id))).active).toBe(0);
    expect(await all(app.db, "select id,input from runs where json_extract(input,'$.longTaskId')=?", old.task.id)).toEqual(before);
    const wake = vi.fn(); await pollWebResearch(app, { wake }); expect(wake).not.toHaveBeenCalled();
  });
  it.each(["ended", "done"])("delivers new direct and delegated research in a %s long-task conversation", async status => {
    const app = await setup(); app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    await runCommand(app, root, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    const task = await getLongTask(app, (await one<{ id: string }>(app.db, "select id from long_tasks"))!.id);
    await run(app.db, "update runs set status='done' where kind='agent'");
    if (status === "ended") {
      const server = Fastify(); registerLongTaskRoutes(server, app, () => "owner");
      try {
        const response = await server.inject({ method: "PATCH", url: `/api/long-tasks/${task.id}`, payload: { action: "end" } });
        expect(response.statusCode).toBe(200); expect(response.json().status).toBe("ended");
      } finally { await server.close(); }
    } else await run(app.db, "update long_tasks set status='done' where id=?", task.id);
    const oldRuns = await all(app.db, "select id,input from runs where json_extract(input,'$.longTaskId')=?", task.id);
    for (const delegated of [false, true]) {
      const received = await receive(app, { conversationId: task.threadId, channel: "web", userId: "owner", text: "比较新的存储方案" });
      expect(received.runId).toEqual(expect.any(String));
      let origin = await getRun(app, received.runId!);
      expect(origin).toMatchObject({ kind: "ask" }); expect(origin.input.longTaskId).toBeUndefined();
      const ctx = { app, runId: origin.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"],
        tools: new Set(["run_agent", "web_research", "read_source"]), actor: "agent" as const, role: "assistant", userId: "owner" };
      if (delegated) {
        expect((await callTool(ctx, "run_agent", { name: "researcher", task: "比较新的存储方案" })).isError).toBe(false);
        origin = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='agent'", origin.id))!.id);
        expect(origin.input.longTaskId).toBeUndefined();
      }
      setWebFetchForTests(async () => Response.json({ id: "remote-new" }));
      expect((await callTool({ ...ctx, runId: origin.id, role: delegated ? "researcher" : "assistant" }, "web_research", { question: "比较新的存储方案" })).isError).toBe(false);
      await run(app.db, "update runs set status='done' where id in (?,?)", received.runId!, origin.id);
      const id = (await one<{ id: string }>(app.db, "select id from web_research_tasks where run_id=?", origin.id))!.id;
      await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01' where id=?", id);
      setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "New comparison report", grounding: [] } }));
      await pollWebResearch(app);
      const delivered = await researchStatus(app, id, "owner");
      expect(delivered).toMatchObject({ status: "completed", deliveredAt: expect.any(String), deliveryCancelledAt: null, deliveryError: null, nextDeliveryAt: null });
      const next = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where parent_id=? and kind=?", origin.id, delegated ? "agent" : "wake"))!.id);
      expect(next.input).toMatchObject(delegated ? { spec: "researcher", threadId: task.threadId, resumeFromRun: origin.id } : { target: { conversationId: task.threadId } });
      expect(delegated ? next.input.task : next.input.note).toContain(`#/sources/${delivered.reportId}`);
      await run(app.db, "update runs set status='done' where id=?", next.id);
      await pollWebResearch(app);
      expect(await all(app.db, "select id from runs where parent_id=? and kind=?", origin.id, delegated ? "agent" : "wake")).toHaveLength(1);
    }
    expect(await all(app.db, "select id,input from runs where json_extract(input,'$.longTaskId')=?", task.id)).toEqual(oldRuns);
  });
  it.each(["hard-limit", "queue-error"])("hands a report and the %s reason to the follow-up once and delivers the next report", async failure => {
    const app = await setup(); app.config.agents.autoAdvance.codeRoundsMax = 40;
    app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    await runCommand(app, root, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    const task = await getLongTask(app, (await one<{ id: string }>(app.db, "select id from long_tasks"))!.id);
    let worker = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='agent'"))!.id);
    if (failure === "hard-limit") {
      for (let i = 1; i < 30; i++) {
        await run(app.db, "update runs set status='done' where id=?", worker.id);
        const id = await queueAgentRound(app, (await refreshWork(app, task.sourceId!))!, { agent: "researcher", task: "继续核对", spaceId: "personal",
          assistantScope: worker.input.assistantScope as agentWork.AssistantScope, queuedBy: worker.id }, task.id);
        worker = await getRun(app, id);
      }
    }
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    const ctx = { app, runId: worker.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["web_research"]), actor: "agent" as const, role: "researcher", userId: "owner" };
    expect((await callTool(ctx, "web_research", { question: "比较数据库" })).isError).toBe(false);
    const id = (await one<{ id: string }>(app.db, "select id from web_research_tasks where run_id=?", worker.id))!.id;
    await run(app.db, "update runs set status='done' where id=?", worker.id);
    const nextOrigin = await createRun(app, { kind: "ask", title: "下一件调研", spaceId: "personal", userId: "owner", input: { conversationId: root.id } });
    expect((await callTool({ ...ctx, runId: nextOrigin.id, role: "assistant" }, "web_research", { question: "比较另一种存储" })).isError).toBe(false);
    const nextId = (await one<{ id: string }>(app.db, "select id from web_research_tasks where run_id=?", nextOrigin.id))!.id;
    await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01',updated_at='2000-01-01' where id=?", id);
    await run(app.db, "update web_research_tasks set next_poll_at='2001-01-01' where id=?", nextId);
    const count = failure === "hard-limit" ? 30 : 1;
    expect((await refreshWork(app, task.sourceId!))!.runs).toBe(count);
    const reason = failure === "hard-limit" ? "多 Agent 循环已达上限 30 轮" : "工作会话不可用";
    if (failure === "queue-error") vi.spyOn(agentWork, "queueAgentRound").mockImplementationOnce(async () => {
      await createRun(app, { userId: await runUser(app, worker.id), kind: "agent", title: "Partial continuation", parentId: worker.id });
      throw new Error(reason);
    });
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Database comparison report", grounding: [] } }));
    await pollWebResearch(app);
    const delivered = await researchStatus(app, id, "owner");
    expect(delivered).toMatchObject({ status: "completed", deliveredAt: expect.any(String), deliveryError: null, nextDeliveryAt: null });
    expect((await researchStatus(app, nextId, "owner")).deliveredAt).toEqual(expect.any(String));
    const follow = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='supervise' and status='queued' and json_extract(input,'$.longTaskId')=?", task.id))!.id);
    expect(follow.input.events).toEqual(expect.arrayContaining([expect.objectContaining({ note: expect.stringContaining(reason) })]));
    expect(follow.input.events).toEqual(expect.arrayContaining([expect.objectContaining({ note: expect.stringContaining(`#/sources/${delivered.reportId}`) })]));
    expect(await all(app.db, "select id from runs where title='Partial continuation'")).toHaveLength(0);
    expect((await refreshWork(app, task.sourceId!))!.runs).toBe(count); expect((await supervisorRounds(app, task)).total).toBe(count);
    expect((await supervisorFacts(app, task)).active).toBe(0);
    const before = (await getRun(app, follow.id)).input.events;
    await pollWebResearch(app); expect((await getRun(app, follow.id)).input.events).toEqual(before);
    if (failure === "hard-limit") {
      await confirmLongTaskBrief(app, task.id, { doneWhen: ["核对报告并交回"] });
      await run(app.db, "update runs set status='running' where id=?", follow.id);
      await submitSupervisorReport(app, follow.id, reportSchema.parse({ stage: "报告", status: "done", goalCheck: ["已核对报告"],
        progress: { done: [`比较结论 [报告](src:${delivered.reportId}#L1-L4)`], doing: [], next: [] }, decisions: [], actions: [], askOwner: [] }));
      expect((await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='wake' and parent_id=?", follow.id))!.id)).input).toMatchObject({ target: { conversationId: root.id } });
    }
  });
  it("returns a report to the originating conversation when an unfollowed work cannot continue", async () => {
    const app = await setup(); app.config.longTasks.auto.agentWork = false;
    app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const ask = await createRun(app, { userId: "owner", kind: "ask", title: "比较数据库", spaceId: "personal", input: { conversationId: root.id } });
    const started = await startAgentWork(app, { askRunId: ask.id, rootConversationId: root.id, spaceId: "personal", title: "比较数据库",
      agent: "researcher", task: "比较数据库", startMessage: "比较数据库", assistantScope: { userId: "owner", spaces: ["personal"], denyTools: [], lark: { chats: [] } } });
    const worker = await getRun(app, started.runId);
    expect(await all(app.db, "select id from long_tasks")).toHaveLength(0);
    const work = (await refreshWork(app, ask.id))!;
    await saveWork(app, { ...work, runs: 30 }, [ask.id, worker.id]);
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    expect((await callTool({ app, runId: worker.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["web_research"]), actor: "agent", role: "researcher", userId: "owner" }, "web_research", { question: "比较数据库" })).isError).toBe(false);
    const id = (await one<{ id: string }>(app.db, "select id from web_research_tasks"))!.id;
    await run(app.db, "update runs set status='done' where id in (?,?)", ask.id, worker.id);
    await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01' where id=?", id);
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Database comparison report", grounding: [] } }));
    await pollWebResearch(app);
    const delivered = await researchStatus(app, id, "owner");
    expect(delivered).toMatchObject({ deliveredAt: expect.any(String), deliveryError: null, nextDeliveryAt: null });
    const wake = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='wake' and parent_id=?", worker.id))!.id);
    expect(wake.input).toMatchObject({ target: { conversationId: root.id }, note: expect.stringContaining("多 Agent 循环已达上限 30 轮") });
    expect(wake.input.note).toContain(`#/sources/${delivered.reportId}`);
    await pollWebResearch(app); expect(await all(app.db, "select id from runs where kind='wake' and parent_id=?", worker.id)).toHaveLength(1);
  });
  it("rejects readers and does not leave partial tasks when the follow-up AI is missing", async () => {
    const app = await setup(); await createUser(app, { id: "reader-a", name: "Reader A", role: "member" }); await createSpace(app, { id: "project-a", name: "Project A" }); await addMember(app, "project-a", "reader-a", "reader");
    const reader = await createThread(app, { spaceId: "project-a", channel: "web", userId: "reader-a" });
    expect(await runCommand(app, reader, "/调研 question", { channel: "web", text: "/调研 question", userId: "reader-a" })).toContain("权限");
    app.config.agents.profiles = [];
    const owner = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    expect(await runCommand(app, owner, "/调研 question", { channel: "web", text: "/调研 question", userId: "owner" })).toContain("AI");
    expect(await all(app.db, "select id from long_tasks")).toHaveLength(0);
    expect(await all(app.db, "select id from runs")).toHaveLength(0);
  });
  it("rejects missing questions and requests from someone speaking for another person", async () => {
    const app = await setup(); const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    expect(await runCommand(app, thread, "/调研", { userId: "owner", channel: "web", text: "/调研" })).toContain("用法");
    expect(await runCommand(app, thread, "/调研 question", { userId: "owner", channel: "web", text: "/调研 question", asker: "colleague" })).toContain("自己的会话");
    expect(await all(app.db, "select id from long_tasks")).toHaveLength(0);
  });
});
