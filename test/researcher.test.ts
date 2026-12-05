import { afterEach, describe, expect, it, vi } from "vitest";
import * as runner from "../src/agents/runner.ts";
import "../src/agents/jobs.ts";
import { __testHandlers as handlers, setRunOutput } from "../src/agents/runs.ts";
import { onWorkRunSettled } from "../src/agents/agent-work.ts";
import { confirmLongTaskBrief } from "../src/agents/long-tasks.ts";
import { submitSupervisorReport } from "../src/agents/supervisor-report.ts";
import { reportSchema } from "../src/agents/supervisor-schema.ts";
import { setWebFetchForTests } from "../src/web/http.ts";
import { pollWebResearch } from "../src/web/research.ts";
import { createUser, addMember } from "../src/core/users.ts";
import { createSpace } from "../src/core/spaces.ts";
import { testApp } from "./helpers.ts";
import { all, one, run } from "../src/core/db.ts";
import { getRun, createRun } from "../src/agents/runs.ts";
import { createThread, getThread } from "../src/agents/threads.ts";
import { runCommand } from "../src/agents/commands.ts";
import { getLongTask } from "../src/agents/long-tasks.ts";
import { delegatableRole } from "../src/agents/builtin-roles.ts";
import { loadRole, prepareRun } from "../src/agents/runner.ts";
import { callTool, revokeToolToken } from "../src/agents/tools.ts";
import { roleGroupOf } from "../src/core/config.ts";
import { setWebKey } from "../src/web/keys.ts";
const apps: ReturnType<typeof testApp>[] = [];
function setup() {
  const app = testApp(); apps.push(app); app.baseUrl = "http://127.0.0.1:4317";
  app.config.agents.profiles.push({ id: "demo", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  app.config.agents.tiers.strong = { profile: "demo" }; return app;
}
afterEach(() => { vi.restoreAllMocks(); setWebFetchForTests(null); apps.splice(0).forEach(app => app.db.close()); });

describe("researcher role and command", () => {
  it("declares tools that exist, reads its skill, and belongs to research", () => {
    const app = setup(); const role = loadRole("researcher", app);
    expect(role.skills).toContain("research"); expect(role.tools).toEqual(expect.arrayContaining(["web_search", "web_read", "web_research", "read_source", "import_url", "write_file", "recall", "remember", "ask_user", "write_page", "read_skill"]));
    expect(roleGroupOf("researcher")?.id).toBe("research"); expect(delegatableRole("researcher")).toBe(true); expect(delegatableRole("guest")).toBe(false);
    const prep = prepareRun(app, { actor: { role: "researcher" }, runId: null, spaceId: "personal" });
    expect(prep.label).toBe("researcher"); expect(prep.tools.has("web_search")).toBe(false); expect(prep.tools.has("web_read")).toBe(true); revokeToolToken(prep.token);
  });
  it("/调研 creates an active long task and queues researcher with the original conversation as root", async () => {
    const app = setup(); const thread = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const answer = await runCommand(app, thread, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    expect(answer).toMatch(/已交给调研角色/); expect(answer).toContain("#/ask/");
    const row = one<{ id: string }>(app.db, "select id from long_tasks where goal=?", "比较数据库")!;
    const task = getLongTask(app, row.id); expect(task).toMatchObject({ status: "active", goal: "比较数据库", sourceKind: "agentWork" });
    expect(getThread(app, task.threadId).parentId).toBe(thread.id);
    const worker = all<{ id: string }>(app.db, "select id from runs where json_extract(input,'$.spec')='researcher'").map(r => getRun(app, r.id));
    expect(worker).toHaveLength(1); expect(worker[0]).toMatchObject({ status: "queued", input: { spec: "researcher", longTaskId: task.id, threadId: task.threadId, assistantScope: { userId: "owner", spaces: ["personal"] } } });
    expect((worker[0].output.agentWork as { rootConversationId: string }).rootConversationId).toBe(thread.id);
  });
  it("run_agent accepts the declared researcher role and preserves permission ceilings", async () => {
    const app = setup(); const thread = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const origin = createRun(app, { kind: "ask", title: "Question", spaceId: "personal", input: { conversationId: thread.id } });
    const ctx = { app, runId: origin.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["run_agent", "read_source", "web_read"]), actor: "agent" as const, role: "assistant", userId: "owner" };
    const r = await callTool(ctx, "run_agent", { name: "researcher", task: "Compare databases" }); expect(r.isError).toBe(false);
    const row = one<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='agent'", origin.id)!;
    const worker = getRun(app, row.id); expect(worker.input.spec).toBe("researcher");
    expect(worker.input.assistantScope).toMatchObject({ userId: "owner", spaces: ["personal"], denyTools: expect.arrayContaining(["web_research", "write_page"]) });
    expect((await callTool(ctx, "run_agent", { name: "wiki-writer", task: "write" })).isError).toBe(true);
  });
  it("runs the queued worker with researcher, then hands the completed report back to the original conversation", async () => {
    const app = setup(); const thread = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    await runCommand(app, thread, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    const task = getLongTask(app, one<{ id: string }>(app.db, "select id from long_tasks")!.id);
    const worker = getRun(app, one<{ id: string }>(app.db, "select id from runs where kind='agent'")!.id);
    const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "结论与报告", profileId: "demo", ai: { profile: "demo" }, agent: "demo", sessionId: "research-session", stopReason: "end_turn" });
    const ctx = { app, run: worker, signal: new AbortController().signal, event: () => {}, output: () => {} };
    const result = await handlers.get("agent")!(ctx);
    expect(role.mock.calls[0][1]).toMatchObject({ role: "researcher", userId: "owner", readScope: ["personal"] });
    setRunOutput(app, worker.id, result!); run(app.db, "update runs set status='done' where id=?", worker.id);
    const settled = onWorkRunSettled(app, getRun(app, worker.id))!;
    expect(getRun(app, settled.coordinateRunId!).kind).toBe("supervise");
    confirmLongTaskBrief(app, task.id, { doneWhen: ["核对来源并交报告"] });
    const reportRun = settled.coordinateRunId!;
    run(app.db, "update runs set status='running' where id=?", reportRun);
    const report = reportSchema.parse({ stage: "报告", status: "done", goalCheck: ["已核对来源"], progress: { done: ["结论与报告 [原文](src:demo#L1-L2)"], doing: [], next: [] }, decisions: [], actions: [], askOwner: [] });
    await submitSupervisorReport(app, reportRun, report);
    expect(getLongTask(app, task.id).status).toBe("done");
    const wakes = all<{ id: string }>(app.db, "select id from runs where kind='wake' and parent_id=?", reportRun);
    expect(wakes).toHaveLength(1);
    expect(getRun(app, wakes[0].id).input).toMatchObject({ target: { conversationId: thread.id }, childReport: { report: expect.stringContaining("结论与报告") } });
    await expect(submitSupervisorReport(app, reportRun, report)).rejects.toThrow();
    expect(all(app.db, "select id from runs where kind='wake' and parent_id=?", reportRun)).toHaveLength(1);
  });
  it("async research resumes its specialist with the original tool and space ceiling", async () => {
    const app = setup(); app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const thread = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const origin = createRun(app, { kind: "agent", title: "Research", spaceId: "personal", userId: "owner", input: { spec: "researcher", threadId: thread.id,
      assistantScope: { userId: "owner", spaces: ["personal"], readScope: ["personal"], denyTools: ["write_page"], lark: { chats: [] } } } });
    run(app.db, "update runs set status='done' where id=?", origin.id);
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    const ctx = { app, runId: origin.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["web_research", "read_source"]), actor: "agent" as const, role: "researcher", userId: "owner" };
    const started = await callTool(ctx, "web_research", { question: "Compare databases" }); expect(started.isError).toBe(false);
    run(app.db, "update web_research_tasks set next_poll_at='2000-01-01'");
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Report", grounding: [] } }));
    await pollWebResearch(app);
    const next = getRun(app, one<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='agent'", origin.id)!.id);
    expect(next.input).toMatchObject({ spec: "researcher", threadId: thread.id, resumeFromRun: origin.id,
      assistantScope: { readScope: ["personal"], denyTools: ["write_page"] }, denyTools: expect.arrayContaining(["write_page", "run_agent"]) });
    expect(all(app.db, "select id from runs where kind='wake' and parent_id=?", origin.id)).toHaveLength(0);
    await pollWebResearch(app);
    expect(all(app.db, "select id from runs where parent_id=? and kind='agent'", origin.id)).toHaveLength(1);
  });
  it("waits for the specialist to finish before resuming async research and charges the resumed work round", async () => {
    const app = setup(); app.config.web.search.providers = [{ id: "exa", enabled: true }]; setWebKey(app.home, "exa", "fake-key");
    const root = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    await runCommand(app, root, "/调研 比较数据库", { channel: "web", text: "/调研 比较数据库", userId: "owner" });
    const task = getLongTask(app, one<{ id: string }>(app.db, "select id from long_tasks")!.id);
    const worker = getRun(app, one<{ id: string }>(app.db, "select id from runs where kind='agent'")!.id);
    run(app.db, "update runs set status='running' where id=?", worker.id);
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    const ctx = { app, runId: worker.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: new Set(["web_research", "read_source"]), actor: "agent" as const, role: "researcher", userId: "owner" };
    expect((await callTool(ctx, "web_research", { question: "Compare databases" })).isError).toBe(false);
    run(app.db, "update web_research_tasks set next_poll_at='2000-01-01'");
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Report", grounding: [] } }));
    await pollWebResearch(app);
    expect(all(app.db, "select id from runs where kind='agent'")).toHaveLength(1);
    expect(one<{ delivered_at: string | null }>(app.db, "select delivered_at from web_research_tasks")!.delivered_at).toBeNull();
    run(app.db, "update runs set status='done' where id=?", worker.id);
    const settled = onWorkRunSettled(app, getRun(app, worker.id))!;
    confirmLongTaskBrief(app, task.id, { doneWhen: ["核对报告"] });
    const { supervisorFacts } = await import("../src/agents/supervisor.ts");
    expect(supervisorFacts(app, task).active).toBe(1);
    run(app.db, "update runs set status='running' where id=?", settled.coordinateRunId!);
    const report = reportSchema.parse({ stage: "报告", status: "done", goalCheck: [], progress: { done: [], doing: [], next: [] }, decisions: [], actions: [], askOwner: [] });
    await expect(submitSupervisorReport(app, settled.coordinateRunId!, report)).rejects.toThrow("仍有运行");
    await pollWebResearch(app);
    const work = getRun(app, task.sourceId!).output.agentWork as { rounds: { runId: string; agent: string }[]; runs: number };
    expect(work.runs).toBe(2); expect(work.rounds).toHaveLength(2);
    expect(getRun(app, work.rounds[1].runId).input).toMatchObject({ spec: "researcher", longTaskId: task.id, resumeFromRun: worker.id, denyTools: expect.arrayContaining(["write_page"]) });
    await pollWebResearch(app); expect(all(app.db, "select id from runs where kind='agent'")).toHaveLength(2);
  });
  it("rejects readers and does not leave partial tasks when the follow-up AI is missing", async () => {
    const app = setup(); createUser(app, { id: "reader-a", name: "Reader A", role: "member" }); createSpace(app, { id: "project-a", name: "Project A" }); addMember(app, "project-a", "reader-a", "reader");
    const reader = createThread(app, { spaceId: "project-a", channel: "web", userId: "reader-a" });
    expect(await runCommand(app, reader, "/调研 question", { channel: "web", text: "/调研 question", userId: "reader-a" })).toContain("权限");
    app.config.agents.profiles = [];
    const owner = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    expect(await runCommand(app, owner, "/调研 question", { channel: "web", text: "/调研 question", userId: "owner" })).toContain("AI");
    expect(all(app.db, "select id from long_tasks")).toHaveLength(0);
    expect(all(app.db, "select id from runs")).toHaveLength(0);
  });
  it("rejects missing questions and requests from someone speaking for another person", async () => {
    const app = setup(); const thread = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    expect(await runCommand(app, thread, "/调研", { channel: "web", text: "/调研" })).toContain("用法");
    expect(await runCommand(app, thread, "/调研 question", { channel: "web", text: "/调研 question", asker: "colleague" })).toContain("自己的会话");
    expect(all(app.db, "select id from long_tasks")).toHaveLength(0);
  });
});
