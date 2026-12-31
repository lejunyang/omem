import { resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { scheduleReplays, selectQuestions } from "../../src/loops/improve/replay.ts";
import { __testHandlers, createRun, getRun, listRuns, type Run } from "../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread, ensureConversation } from "../../src/kernel/agent/session/threads.ts";
import { saveRole } from "../../src/kernel/identity/permissions.ts";
import { one, run } from "../../src/core/db.ts";
import { runPeerCommand } from "../../src/kernel/peers/peer-exec.ts";
import { createApiToken, createUser } from "../../src/core/users.ts";
import { callTool } from "../../src/agents/tools.ts";
import { upsertSource } from "../../src/context/sources/store.ts";
import { collectCase, collectNightly, deleteCase, getCase, listCases, loadFrozen, resolveSet } from "../../src/loops/improve/evals/cases.ts";
import { startEval } from "../../src/loops/improve/evals/run.ts";
import { caseQuestions } from "../../src/loops/improve/evals/turns.ts";
import { startServer } from "../../src/app/http/server.ts";
import { testApp } from "../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.agents.profiles = [{ id: "sample", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 60_000 }];
  app.config.agents.default = "sample";
  app.config.agents.roles["replay-judge"] = "sample";
  app.config.agents.roles["eval-judge"] = "sample";
  await createUser(app, { id: "editor", name: "编辑成员" });
  const parent = await createRun(app, { kind: "agent", title: "成员问答", userId: "editor" });
  const conversationId = await ensureConversation(app, { spaceId: "personal" });
  const ask = async (text: string, origin: "owner" | "member" | "old" | "delegated") => {
    const userId = origin === "member" || origin === "old" ? "editor" : "owner";
    const mid = await addMessage(app, conversationId, "user", text);
    const job = await createRun(app, { kind: "ask", spaceId: "personal", userId, title: text,
      parentId: origin === "old" ? parent.id : null, input: { conversationId, messageIds: [mid] } });
    await addMessage(app, conversationId, "assistant", "查到了", job.id);
    const at = new Date().toISOString();
    await run(app.db, "update runs set status='done',finished_at=?,output=?,ai=?,user_id=?,beneficiary_id=? where id=?",
      at, JSON.stringify({ answer: "查到了" }), JSON.stringify({ profile: "sample", model: "sample", effort: "medium" }),
      origin === "old" ? null : userId, origin === "old" ? null : origin === "delegated" ? "editor" : userId, job.id);
    await run(app.db, "insert into feedback(id,channel,message_id,run_id,actor_id,actor_kind,emoji,polarity,at) values(?,'lark',?,?,'sample','owner','ThumbsDown','negative',?)",
      "feedback-" + job.id, mid, job.id, at);
    return job;
  };
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  return { app, ask, handle };
}

it("手动复盘、自动选题与评测收题排除成员、沿父运行继承的成员和临时受益人", async () => {
  const { app, ask } = await setup();
  const jobs = [await ask("成员的一轮", "member"), await ask("旧子运行", "old"), await ask("为成员代办", "delegated")];
  for (const job of jobs) {
    await expect(scheduleReplays(app, { runId: job.id, axis: "R1" }, "owner")).rejects.toMatchObject({ status: 404 });
    await expect(() => caseQuestions(app, job.id, undefined, "owner")).rejects.toThrow(/没有这次运行/);
  }
  expect(await selectQuestions(app, { max: 10 })).toEqual([]);
  expect(await listRuns(app, { kind: "replay" })).toHaveLength(0);
  await collectNightly(app);
  expect(await listCases(app, { userId: "owner" })).toHaveLength(0);
});

it("同一会话里，哪怕只有一轮换了受益人，也不能跨过它收集评测", async () => {
  const { app, ask } = await setup();
  const first = await ask("第一轮", "owner");
  await ask("第二轮", "delegated");
  const last = await ask("第三轮", "owner");
  expect((await caseQuestions(app, first.id, undefined, "owner")).questions.map(q => q.run.id)).toEqual([first.id]);
  expect((await caseQuestions(app, last.id, undefined, "owner")).questions.map(q => q.run.id)).toEqual([last.id]);
  expect((await caseQuestions(app, last.id, undefined, "owner")).anchor.context).not.toContain("第二轮");
});

it("管理者可以启动常规批次，但不能冒用本人选择问题或处理本人的建议", async () => {
  const { app, ask } = await setup();
  const base = await ask("退款流程", "owner");
  await saveRole(app, { id: "coordinator", scope: "global", name: "档案管理者", permissions: ["agents.manage"] });
  await createUser(app, { id: "manager", name: "管理者", role: "coordinator" });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + await createApiToken(app, "manager") };
    const post = (url: string, payload: Record<string, unknown>) => server.inject({ method: "POST", url, headers, payload });
    expect((await post("/api/replays/run", { runId: base.id, userId: "owner" })).statusCode).toBe(403);
    expect((await post("/api/replay-effects/resample01/adopt", { by: "owner" })).statusCode).toBe(403);
    await expect(runPeerCommand(app, "replay-run", { run_id: base.id, userId: "owner" }, { user: "manager", token: "" }))
      .rejects.toMatchObject({ status: 403 });
    expect(await listRuns(app, { kind: "replay" })).toHaveLength(0);
    expect((await post("/api/replays/run", {})).statusCode).toBe(200);
  } finally { await server.close(); }
});

it("复盘入队后再查原问答，不能让错误的后台任务运行或继续排队", async () => {
  const { app, ask, handle } = await setup();
  const base = await ask("退款需要多久", "owner");
  const { runs } = await scheduleReplays(app, { runId: base.id, axis: "R1" }, "owner");
  const replay = await getRun(app, runs[0]);
  expect(await one(app.db, "select user_id from runs where id=?", replay.id)).toEqual({ user_id: "owner" });
  await run(app.db, "update runs set beneficiary_id=? where id=?", "editor", base.id);
  await expect(handle(replay)).rejects.toMatchObject({ status: 404 });
  expect(await listRuns(app, { parentId: replay.id })).toHaveLength(0);
  expect(await one(app.db, "select id from replays where task_run_id=?", replay.id)).toBeUndefined();
});

it("评测任务与题集要属于同一用户，成员运行不能拿走本人的评测", async () => {
  const { app, ask, handle } = await setup();
  const base = await ask("退款怎么办理", "owner");
  const item = await collectCase(app, base.id, { userId: "owner", by: "owner", scope: "turn" });
  const input = { userId: "owner", caseIds: [item.id], configs: [{ label: "原配置" }] };
  await expect(() => startEval(app, { ...input, userId: "editor" })).rejects.toThrow(/本人/);
  const trial = await startEval(app, input);
  expect(await one(app.db, "select user_id,space_id from runs where id=?", trial.runId)).toEqual({ user_id: "owner", space_id: "personal" });
  await run(app.db, "update runs set user_id='editor' where id=?", trial.runId);
  await expect(handle(await getRun(app, trial.runId))).rejects.toMatchObject({ status: 403 });
  expect(await one(app.db, "select status from eval_runs where id=?", trial.id)).toEqual({ status: "queued" });
});

it("个人题库只收自己的会话与当前可读材料，撤权后不能读取旧快照", async () => {
  const { app, ask } = await setup();
  const userId = "editor", spaceId = "personal-editor";
  const thread = await createThread(app, { userId, spaceId, channel: "web" });
  const doc = (spaceId: string, title: string) => upsertSource(app, { spaceId, title, kind: "doc", uri: title + ".md", text: title });
  const own = await doc(spaceId, "自己的资料"), secret = await doc("personal", "其他人的资料");
  const mid = await addMessage(app, thread.id, "user", "怎么报销", null, { userId });
  const input = { conversationId: thread.id, messageIds: [mid] };
  const original = await createRun(app, { kind: "ask", title: "报销", userId, spaceId, input });
  const answer = `查阅 [说明](src:${own.id}#L1) 与 [补充](src:${secret.id}#L1)`;
  await addMessage(app, thread.id, "assistant", answer, original.id);
  await run(app.db, "update runs set status='done',finished_at=?,output=? where id=?", new Date().toISOString(), JSON.stringify({ answer }), original.id);
  const current = await createRun(app, { kind: "ask", title: "收题", userId, spaceId, input: { conversationId: thread.id } });
  const ctx = { app, runId: current.id, userId, spaceId, spaces: [spaceId], actor: "agent" as const, tools: null };
  const collect = (id: string) => callTool(ctx, "collect_eval_case", { run: id, reference: "查阅报销制度", rubric: ["说明步骤"] });
  expect((await collect(original.id)).isError).toBe(true);
  await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by)
    values('editor','improve.cases.edit','global','','allow',?,'owner')`, new Date().toISOString());
  expect((await collect((await ask("其他人", "owner")).id)).isError).toBe(true);
  const reply = await collect(original.id);
  expect(reply.isError, reply.text).toBe(false);
  const [c] = await listCases(app, { userId });
  expect((await resolveSet(app, "default", userId)).map(x => x.id)).toEqual([c.id]);
  expect(c.materials.access).toEqual([{ kind: "source", space: spaceId, id: own.id }]);
  expect(loadFrozen(app, c.id).tape).toEqual([]);
  const { saveDraft, readLabel } = await import("../../src/loops/improve/evals/knowledge/expectations.ts");
  const { runKnowledge, readReport } = await import("../../src/loops/improve/evals/knowledge/reports.ts");
  const criteria = (id: string) => ({
    base: null, family: "报销", query: "自己的资料", note: "补充报销依据",
    key: { required: [{ label: "报销步骤", anyOf: [{ kind: "source" as const, id }] }] },
  });
  await expect(saveDraft(app, userId, c.id, criteria(secret.id))).rejects.toMatchObject({ status: 404 });
  const extra = await doc(spaceId, "补充的核对材料");
  const label = await saveDraft(app, userId, c.id, criteria(extra.id));
  const trial = await runKnowledge(app, userId, { revision: label.id, arm: "text" });
  expect(trial.totals.tested).toBe(1);
  await expect(readLabel(app, "owner", label.id)).rejects.toMatchObject({ status: 404 });
  await expect(readReport(app, "owner", trial.id)).rejects.toMatchObject({ status: 404 });
  await run(app.db, "update sources set deleted_at=? where id=?", new Date().toISOString(), extra.id);
  expect((await readReport(app, userId, trial.id)).rows[0]).toMatchObject({ reason: "access", result: null });
  expect((await getCase(app, c.id, userId)).id).toBe(c.id);
  await expect(getCase(app, c.id, "owner")).rejects.toMatchObject({ status: 404 });
  await run(app.db, "update sources set deleted_at=? where id=?", new Date().toISOString(), own.id);
  expect(await listCases(app, { userId })).toEqual([]);
  expect(await resolveSet(app, "default", userId)).toEqual([]);
  await expect(getCase(app, c.id, userId)).rejects.toMatchObject({ status: 404 });
  await deleteCase(app, c.id, userId);
});
