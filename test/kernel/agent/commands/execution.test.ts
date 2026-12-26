import { dbLater, run } from "../../../../src/core/db.ts";
import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { executionArgs, validateExecution, type Execution } from "../../../../src/kernel/agent/execution.ts";
import { prepareRun, runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { readAgentSpec, saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { createRun, runUser, getRun, listRuns, __testHandlers, addRunEvent, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { startAgentWork, refreshWork, queueAgentRound, saveWork } from "../../../../src/context/work/agent-work.ts";
import { codeChainFor, queueNextCodeRound } from "../../../../src/loops/coding/tasks/code-chain.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { sameJson } from "../../../../src/core/util.ts";
import { cachedProbe, saveProbe } from "../../../../src/loops/improve/probe.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const ownerScope = { spaces: ["personal"], userId: "owner", denyTools: [], lark: { chats: [] } };

async function fixture() {
  const app = await testApp();
  for (const id of ["first", "second"]) app.config.agents.profiles.push({ id, name: id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_TRAE: "1", FAKE_QUEUE: "1" }, idleTimeoutMs: 60000, model: "m1" });
  app.config.agents.default = "first";
  saveAgentSpec(app, { name: "specialist", description: "示例档案", prompt: "完成任务", agent: "first", model: "m2", effort: "high", tools: ["search"], spaces: ["personal"] }, "user");
  for (const id of ["first", "second"]) await saveProbe(app, id, { at: new Date().toISOString(), agent: id, models: ["m1", "m2", "m3"], efforts: ["low", "high", "xhigh"], effortsByModel: { m1: [], m2: ["low", "high"], m3: ["low", "xhigh"] } });
  return app;
}
const choice: Execution = { profile: "second", model: "m3", effort: "xhigh", source: "auto", reason: "复杂分析" };

describe("temporary AI choices", () => {
  it("keeps spec defaults and permissions while applying per-run model and effort", async () => {
    const app = await fixture(); app.baseUrl = "http://127.0.0.1:1";
    const spec = readAgentSpec(app, "specialist");
    const prepare = (execution?: Execution) => prepareRun(app, { actor: { spec }, runId: null, spaceId: "personal", ...executionArgs(execution) });
    const base = await prepare(); const changed = await prepare(choice); const same = await prepare({ ...choice, profile: "first" });
    expect(base.profile).toMatchObject({ id: "first", model: "m2", effort: "high" });
    expect(changed.profile).toMatchObject({ id: "second", model: "m3", effort: "xhigh" });
    expect(same.profile).toMatchObject({ id: "first", model: "m3", effort: "xhigh" });
    expect((await toolContextForToken(app, changed.token))?.tools).toEqual((await toolContextForToken(app, base.token))?.tools);
    expect((await toolContextForToken(app, changed.token))?.spaces).toEqual(["personal"]);
    expect(changed.allowWrites).toBe(false);
    expect(readAgentSpec(app, "specialist")).toEqual(spec);
    for (const p of [base, changed, same]) await revokeToolToken(p.token);
    const other = await prepare({ ...choice, model: undefined, effort: undefined });
    expect(other.profile).toMatchObject({ id: "second", model: "m1" });
    expect(other.profile.effort).toBeUndefined(); await revokeToolToken(other.token);
  });

  it("enforces automatic selection switch and detected backend/model/effort capabilities", async () => {
    const app = await fixture();
    expect(await validateExecution(app, choice, "owner")).toEqual(choice);
    await expect(() => validateExecution(app, { ...choice, profile: "missing" }, "owner")).rejects.toThrow(/不可用/);
    await expect(() => validateExecution(app, { ...choice, model: "unknown" }, "owner")).rejects.toThrow(/检测结果/);
    await expect(() => validateExecution(app, { ...choice, model: "m1" }, "owner")).rejects.toThrow(/思考强度/);
    await expect(() => validateExecution(app, { ...choice, effort: "high" }, "owner")).rejects.toThrow(/思考强度/);
    // Codex takes the level at launch: a model its stale catalog lists without levels still takes one.
    app.config.agents.profiles.push({ id: "codex", name: "codex", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000, model: "m1" });
    await saveProbe(app, "codex", { at: new Date().toISOString(), agent: "codex", models: ["m1", "m2"], efforts: ["low", "high"], effortsByModel: { m1: [], m2: ["low"] } });
    expect((await validateExecution(app, { ...choice, profile: "codex", model: "m1", effort: "high" }, "owner"))?.effort).toBe("high");
    await expect(() => validateExecution(app, { ...choice, profile: "codex", model: "m2", effort: "high" }, "owner")).rejects.toThrow(/思考强度/);
    app.config.agents.routing.automatic = false;
    await expect(() => validateExecution(app, choice, "owner")).rejects.toThrow(/关闭/);
    expect((await validateExecution(app, { ...choice, source: "user" }, "owner"))?.profile).toBe("second");
  });

  it("persists choices for ordinary delegation and independent work rounds", async () => {
    const app = await fixture();
    const t = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "任务", input: { conversationId: t.id } });
    const ctx = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const };
    expect((await callTool(ctx, "run_agent", { name: "specialist", task: "分析", execution: choice })).isError).toBe(false);
    expect((await listRuns(app, { parentId: r.id }))[0].input.execution).toEqual(choice);
    expect((await callTool(ctx, "run_agent", { name: "specialist", task: "分析", own_topic: true, execution: choice })).isError).toBe(false);
    const children = await listRuns(app, { parentId: r.id });
    expect(children.some((r) => r.input.agentWorkId && sameJson(r.input.execution, choice))).toBe(true);
    expect((await callTool(ctx, "run_agent", { work_id: r.id, task: "再核对", execution: { ...choice, model: "m2", effort: "low" } })).isError).toBe(false);
    expect((await listRuns(app, { parentId: r.id })).some((r) => (r.input.execution as Execution)?.model === "m2")).toBe(true);
  });

  it("gives generate_wiki a model and switches the AI of queued, running and failed runs with their children", async () => {
    const app = await fixture(); app.baseUrl = "http://127.0.0.1:1";
    const ctx = { userId: "owner", app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const };
    expect((await callTool(ctx, "generate_wiki", { space: "personal", execution: choice })).isError).toBe(false);
    const plan = (await listRuns(app, { kind: "wiki-plan" }))[0];
    expect(plan.input.ai).toEqual(choice);
    // A run's own choice is what runRole uses when the handler passes none.
    const write = await createRun(app, { userId: await runUser(app, plan.id), kind: "wiki-write", spaceId: "personal", title: "写作", input: { ai: choice }, parentId: plan.id });
    const r = await runRole(app, { role: "wiki-writer", spaceId: "personal", task: "写", runId: write.id });
    expect(r.ai).toMatchObject({ profile: "second", model: "m3", effort: "xhigh" });
    expect((await getRun(app, write.id)).ai).toEqual({ profile: "second", model: "m3", effort: "xhigh", account: { holder: "owner" } }); // shown with the run
    const { queueReason } = await import("../../../../src/kernel/agent/run/runs.ts");
    expect(await queueReason(app, await getRun(app, plan.id))).toMatch(/等后台任务空位：同时最多 [0-9]+ 个/);
    const later = await createRun(app, { userId: "owner", kind: "wiki-lint", spaceId: "personal", title: "稍后", notBefore: new Date(Date.now() + 3600_000).toISOString() });
    expect(await queueReason(app, later)).toMatch(/^定时/);

    const failed = await createRun(app, { userId: await runUser(app, plan.id), kind: "wiki-write", spaceId: "personal", title: "写作 2", input: {}, parentId: plan.id });
    await run(app.db, "update runs set status = 'failed' where id = ?", failed.id);
    const other = { ...choice, model: "m2", effort: "low" };
    const res = await callTool(ctx, "switch_run_ai", { run_id: plan.id, execution: other });
    expect(res.isError).toBe(false);
    expect((await getRun(app, plan.id)).input.ai).toEqual(other);
    expect((await getRun(app, write.id)).input.ai).toEqual(other);
    const retried = (await listRuns(app, { parentId: plan.id })).find((x) => x.title === "写作 2" && x.status === "queued")!;
    expect(retried.input.ai).toEqual(other);
    // A conversation turn: the conversation itself moves to the new AI, so the turn queued again runs on it.
    const { createThread, findThread } = await import("../../../../src/kernel/agent/session/threads.ts");
    const conv = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner" });
    const turn = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "换个 AI 再试", input: { conversationId: conv.id, messageIds: [] } });
    await run(app.db, "update runs set status = 'failed' where id = ?", turn.id);
    expect((await callTool(ctx, "switch_run_ai", { run_id: turn.id, execution: other })).isError).toBe(false);
    expect((await findThread(app, conv.id))!.settings).toMatchObject({ profile: other.profile, model: "m2", effort: "low" });
    // The old turn points at the one that does it again: a chat channel waiting on it follows (channels/common.ts).
    const again = (await listRuns(app, {})).find((x) => x.kind === "ask" && x.id !== turn.id && x.input.conversationId === conv.id)!;
    expect((await getRun(app, turn.id)).output.replacedBy).toBe(again.id);
    const code = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "改", input: { task: "改" } });
    expect((await callTool(ctx, "switch_run_ai", { run_id: code.id, execution: other })).text).toContain("continue_code_run");
  });

  it("reuses a conversation's running turn when the replacement asks for the same AI", async () => {
    const app = await fixture();
    const requested = { profile: "second", source: "user", reason: "换到另一个后端" };
    app.config.agents.roleModels.assistant = { second: { model: "m2", effort: "low" } };
    const thread = await createThread(app, { userId: "owner", channel: "lark", spaceId: "personal" });
    const original = await createRun(app, { userId: "owner", kind: "ask", title: "换到另一个后端", spaceId: "personal", lane: thread.id, input: { conversationId: thread.id, messageIds: ["msg-switch"] } });
    const start = async (id: string, ai: NonNullable<typeof original.ai>) =>
      await run(app.db, "update runs set status = 'running', ai = ? where id = ?", JSON.stringify(ai), id);
    const switchAI = (id: string, execution = requested) => callTool(
      { userId: "owner", app, runId: id, spaceId: "personal", spaces: null, tools: null, actor: "agent" },
      "switch_run_ai", { run_id: id, execution },
    );
    await start(original.id, { profile: "first", model: "m1" });
    expect((await switchAI(original.id, { ...requested, profile: "first" })).text).toContain("first · m1，本轮无需重开");
    expect((await getRun(app, original.id)).output.replacedBy).toBeUndefined();
    const replies = await Promise.all([switchAI(original.id), switchAI(original.id)]);
    const replacement = String((await getRun(app, original.id)).output.replacedBy);
    expect(replies.map((r) => r.text)).toEqual(expect.arrayContaining([
      expect.stringContaining(`重新排队为 ${replacement}`),
      expect.stringContaining(`已由 ${replacement} 接手`),
    ]));
    expect((await getRun(app, replacement)).input).toMatchObject({ ai: requested, messageIds: ["msg-switch"] });
    await start(replacement, { profile: "second", model: "m2", effort: "low" });
    const explicit = { ...requested, model: "m2", effort: "low", reason: "确认会话已经在用这个 AI" };
    for (const execution of [explicit, requested]) {
      const reply = await switchAI(replacement, execution);
      expect(reply.isError).toBe(false);
      expect(reply.text).toContain("second · m2 · low，本轮无需重开");
    }
    expect((await getRun(app, replacement)).status).toBe("running");
    expect((await getRun(app, replacement)).output.replacedBy).toBeUndefined();
    expect(await listRuns(app, { kind: "ask" })).toHaveLength(2);

    // Even if this attempt fell back, replaying the switch command must not start it again.
    await start(replacement, { profile: "first", model: "m1" });
    expect((await switchAI(replacement)).text).toContain("本轮实际使用 first · m1");
    expect((await getRun(app, replacement)).output.replacedBy).toBeUndefined();

    // A different effort on the same backend still switches the turn.
    const changed = { ...explicit, effort: "high" };
    expect((await switchAI(replacement, changed)).isError).toBe(false);
    const latest = String((await getRun(app, replacement)).output.replacedBy);
    expect((await getRun(app, latest)).input.ai).toEqual(changed);
    expect(await listRuns(app, { kind: "ask" })).toHaveLength(3);
  });

  it("uses the assistant role without creating a profile and retains the caller's limits", async () => {
    const app = await fixture(); const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
      const parent = await createRun(app, { userId: "owner", kind: "ask", title: "临时任务", spaceId: "personal", input: { conversationId: t.id } });
      const result = await callTool({ userId: "owner", app, runId: parent.id, spaceId: "personal", spaces: ["personal"], tools: new Set(["run_agent", "search"]), actor: "agent", larkChats: ["chat-a"] }, "run_agent", { name: "assistant", task: "核对", execution: choice });
      expect(result.isError).toBe(false);
      const child = (await listRuns(app, { parentId: parent.id }))[0];
      const scope = child.input.assistantScope as { spaces: string[]; denyTools: string[]; lark: { chats: string[] } };
      expect(scope.spaces).toEqual(["personal"]); expect(scope.denyTools).toContain("run_agent"); expect(scope.denyTools).toContain("lark_send");
      const prep = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId: child.id, ...scope, ...executionArgs(choice) });
      expect((await toolContextForToken(app, prep.token))?.tools?.has("lark_send")).toBe(false); await revokeToolToken(prep.token);
      const output = await __testHandlers.get("agent")!({ app, run: child, signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, child.id, type, data)), output: (data) => setRunOutput(app, child.id, data) });
      expect(output).toMatchObject({ answer: "queued-ok m3", ai: { profile: "second", model: "m3", effort: "xhigh" } });
      expect(() => readAgentSpec(app, "assistant")).toThrow();
    } finally { await server.close(); }
  }, 60000);

  it("resumes a matching AI but opens a fresh session when returning to the profile default", async () => {
    const app = await fixture();
    for (const p of app.config.agents.profiles) p.env = { FAKE_MODE: "thread", FAKE_TRAE: "1" };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
      const parent = await createRun(app, { userId: "owner", kind: "ask", title: "工作", spaceId: "personal", input: { conversationId: t.id } });
      const first = await startAgentWork(app, { assistantScope: ownerScope, askRunId: parent.id, rootConversationId: t.id, spaceId: "personal", title: "工作", agent: "specialist", task: "第一轮", startMessage: "核对", execution: choice });
      async function finish(id: string) {
        const out = await __testHandlers.get("agent")!({ app, run: await getRun(app, id), signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output: (data) => setRunOutput(app, id, data) }) as Record<string, unknown>;
        await setRunOutput(app, id, out); await run(app.db, "update runs set status='done' where id=?", id);
        const work = (await refreshWork(app, parent.id))!; work.rounds.find((r) => r.runId === id)!.status = "done"; await saveWork(app, work, [parent.id, ...work.rounds.map((r) => r.runId)]);
        return JSON.parse(String(out.answer)) as { resumed: boolean };
      }
      expect((await finish(first.runId)).resumed).toBe(false);
      const second = await queueAgentRound(app, (await refreshWork(app, parent.id))!, { assistantScope: ownerScope, agent: "specialist", task: "第二轮", execution: choice });
      expect((await finish(second)).resumed).toBe(true);
      const third = await queueAgentRound(app, (await refreshWork(app, parent.id))!, { assistantScope: ownerScope, agent: "specialist", task: "第三轮" });
      expect((await finish(third)).resumed).toBe(false);
      expect((await getRun(app, third)).output.ai).toMatchObject({ profile: "first", model: "m2", effort: "high" });
    } finally { await server.close(); }
  }, 60000);

  it("carries coding and review choices to later rounds independently", async () => {
    const app = await fixture(); const t = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const parent = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "编码", input: { conversationId: t.id } });
    const review = { ...choice, profile: "first", model: "m2", effort: "low" };
    const first = await createRun(app, { userId: await runUser(app, parent.id), kind: "code", spaceId: "personal", title: "编码", input: { task: "修改", execution: choice, reviewExecution: review }, parentId: parent.id });
    await run(app.db, "update runs set status='running' where id=?", first.id);
    const chain = (await codeChainFor(app, first))!;
    const next = (await queueNextCodeRound(app, chain, "修正", { resumeSessionId: "session-a" }))!;
    expect(next.run.input).toMatchObject({ execution: choice, reviewExecution: review, resumeSessionId: "session-a" });
    await run(app.db, "update runs set status='done' where id=?", next.run.id);
    const third = (await queueNextCodeRound(app, next.chain, "换编码模型", { manual: true, execution: review, resumeSessionId: "session-a" }))!;
    expect(third.run.input).toMatchObject({ execution: review, reviewExecution: review });
    expect(third.run.input.resumeSessionId).toBeUndefined();
  });

  it("dispatches the selected model over real ACP for specs and built-in roles; HTTP defaults stay compatible", async () => {
    const app = await fixture(); const server = await startServer(app, { port: 0, quiet: true });
    try {
      const saved = await server.inject({ method: "PUT", url: "/api/roles/reviewer/defaults", payload: { agent: "first", profile: "first", model: "m2", effort: "low" } });
      expect(saved.statusCode).toBe(200);
      expect((await server.inject("/api/roles/reviewer")).json().defaults).toMatchObject({ agent: "first", byBackend: { first: { model: "m2", effort: "low" } } });
      expect(app.config.agents.roleModels.reviewer.first.model).toBe("m2");
      for (const spec of [undefined, readAgentSpec(app, "specialist")]) {
        const events: string[] = [];
        const result = await runRole(app, { role: "reviewer", spec, spaceId: "personal", task: "只回复选中的模型", runId: null, execution: choice, onEvent: (e) => { if (e.type === "text") events.push(e.text); } });
        expect(result.profileId).toBe("second"); expect(events.join("")).toContain("queued-ok m3");
      }
      // The backend renamed a model: the last probe's display name for the old ID is what it lists now.
      await saveProbe(app, "second", { at: new Date().toISOString(), agent: "second", models: ["old-m3"], efforts: ["xhigh"], modelNames: { "old-m3": "m3" } });
      const renamed: string[] = [];
      await runRole(app, { role: "reviewer", spaceId: "personal", task: "只回复选中的模型", runId: null, execution: { ...choice, model: "old-m3" }, onEvent: (e) => { if (e.type === "text" || e.type === "status") renamed.push(e.text); } });
      expect(renamed.join("\n")).toMatch(/现在把模型 old-m3 叫作 m3/);
      expect(renamed.join("")).toContain("queued-ok m3");
      await saveProbe(app, "second", { at: new Date().toISOString(), agent: "second", models: ["removed-model"], efforts: [] });
      // The last probe listed a model the backend no longer has: its models are detected again at once, and
      // the run fails saying the model is gone instead of waiting for a catalog that will not bring it back.
      const { setCatalogRetryForTests } = await import("../../../../src/kernel/agent/acp/acp.ts");
      const waits = setCatalogRetryForTests({ named: [60_000], other: [60_000] });
      try {
        const started = Date.now();
        await expect(runRole(app, { role: "reviewer", spaceId: "personal", task: "核对", runId: null, execution: { ...choice, model: "removed-model", effort: undefined } })).rejects.toThrow(/removed-model 不可用：刚重新检测过/);
        expect(Date.now() - started).toBeLessThan(30_000);
        expect((await cachedProbe(app, "second"))?.models).toContain("m3");
      } finally { setCatalogRetryForTests(waits); }
      await saveProbe(app, "second", { at: new Date().toISOString(), agent: "second", models: ["m1", "m2", "m3"], efforts: ["xhigh"] });
      const result = await callTool({ userId: "owner", app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" }, "ask_agent", { name: "specialist", question: "检查", execution: choice });
      expect(result.isError).toBe(false); expect(result.text).toContain("queued-ok m3");
      expect((await listRuns(app, { kind: "agent" })).some((r) => (r.input.execution as Execution)?.model === "m3")).toBe(true);
    } finally { await server.close(); }
  }, 60000);
});
