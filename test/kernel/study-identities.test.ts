import { resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { scheduleReplays, selectQuestions } from "../../src/loops/improve/replay.ts";
import { __testHandlers, createRun, getRun, listRuns, type Run } from "../../src/kernel/agent/run/runs.ts";
import { addMessage, ensureConversation } from "../../src/kernel/agent/session/threads.ts";
import { saveRole } from "../../src/kernel/identity/permissions.ts";
import { one, run } from "../../src/core/db.ts";
import { runPeerCommand } from "../../src/kernel/peers/peer-exec.ts";
import { createApiToken, createUser } from "../../src/core/users.ts";
import { collectCase, collectNightly, listCases } from "../../src/loops/improve/evals/cases.ts";
import { startEval } from "../../src/loops/improve/evals/run.ts";
import { caseQuestions } from "../../src/loops/improve/evals/turns.ts";
import { startServer } from "../../src/app/http/server.ts";
import { testApp } from "../helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

function setup() {
  const app = testApp();
  apps.push(app);
  app.config.agents.profiles = [{ id: "sample", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 60_000 }];
  app.config.agents.default = "sample";
  app.config.agents.roles["replay-judge"] = "sample";
  app.config.agents.roles["eval-judge"] = "sample";
  createUser(app, { id: "editor", name: "编辑成员" });
  const parent = createRun(app, { kind: "agent", title: "成员问答", userId: "editor" });
  const conversationId = ensureConversation(app, { spaceId: "personal" });
  const ask = (text: string, origin: "owner" | "member" | "old" | "delegated") => {
    const userId = origin === "member" || origin === "old" ? "editor" : "owner";
    const mid = addMessage(app, conversationId, "user", text);
    const job = createRun(app, { kind: "ask", spaceId: "personal", userId, title: text,
      parentId: origin === "old" ? parent.id : null, input: { conversationId, messageIds: [mid] } });
    addMessage(app, conversationId, "assistant", "查到了", job.id);
    const at = new Date().toISOString();
    run(app.db, "update runs set status='done',finished_at=?,output=?,ai=?,user_id=?,beneficiary_id=? where id=?",
      at, JSON.stringify({ answer: "查到了" }), JSON.stringify({ profile: "sample", model: "sample", effort: "medium" }),
      origin === "old" ? null : userId, origin === "old" ? null : origin === "delegated" ? "editor" : userId, job.id);
    run(app.db, "insert into feedback(id,channel,message_id,run_id,actor_id,actor_kind,emoji,polarity,at) values(?,'lark',?,?,'sample','owner','ThumbsDown','negative',?)",
      "feedback-" + job.id, mid, job.id, at);
    return job;
  };
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  return { app, ask, handle };
}

it("手动复盘、自动选题与评测收题排除成员、沿父运行继承的成员和临时受益人", async () => {
  const { app, ask } = setup();
  const jobs = [ask("成员的一轮", "member"), ask("旧子运行", "old"), ask("为成员代办", "delegated")];
  for (const job of jobs) {
    await expect(scheduleReplays(app, { runId: job.id, axis: "R1" }, "owner")).rejects.toMatchObject({ status: 404 });
    expect(() => caseQuestions(app, job.id, undefined, "owner")).toThrow(/没有这次运行/);
  }
  expect(await selectQuestions(app, { max: 10 })).toEqual([]);
  expect(listRuns(app, { kind: "replay" })).toHaveLength(0);
  collectNightly(app);
  expect(listCases(app, { userId: "owner" })).toHaveLength(0);
});

it("同一会话里，哪怕只有一轮换了受益人，也不能跨过它收集评测", () => {
  const { app, ask } = setup();
  const first = ask("第一轮", "owner");
  ask("第二轮", "delegated");
  const last = ask("第三轮", "owner");
  expect(caseQuestions(app, first.id, undefined, "owner").questions.map(q => q.run.id)).toEqual([first.id]);
  expect(caseQuestions(app, last.id, undefined, "owner").questions.map(q => q.run.id)).toEqual([last.id]);
  expect(caseQuestions(app, last.id, undefined, "owner").anchor.context).not.toContain("第二轮");
});

it("管理者可以启动常规批次，但不能冒用本人选择问题或处理本人的建议", async () => {
  const { app, ask } = setup();
  const base = ask("退款流程", "owner");
  saveRole(app, { id: "coordinator", scope: "global", name: "档案管理者", permissions: ["agents.manage"] });
  createUser(app, { id: "manager", name: "管理者", role: "coordinator" });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + createApiToken(app, "manager") };
    const post = (url: string, payload: Record<string, unknown>) => server.inject({ method: "POST", url, headers, payload });
    expect((await post("/api/replays/run", { runId: base.id, userId: "owner" })).statusCode).toBe(403);
    expect((await post("/api/replay-effects/resample01/adopt", { by: "owner" })).statusCode).toBe(403);
    await expect(runPeerCommand(app, "replay-run", { run_id: base.id, userId: "owner" }, { user: "manager", token: "" }))
      .rejects.toMatchObject({ status: 403 });
    expect(listRuns(app, { kind: "replay" })).toHaveLength(0);
    expect((await post("/api/replays/run", {})).statusCode).toBe(200);
  } finally { await server.close(); }
});

it("复盘入队后再查原问答，不能让错误的后台任务运行或继续排队", async () => {
  const { app, ask, handle } = setup();
  const base = ask("退款需要多久", "owner");
  const { runs } = await scheduleReplays(app, { runId: base.id, axis: "R1" }, "owner");
  const replay = getRun(app, runs[0]);
  expect(one(app.db, "select user_id from runs where id=?", replay.id)).toEqual({ user_id: "owner" });
  run(app.db, "update runs set beneficiary_id=? where id=?", "editor", base.id);
  await expect(handle(replay)).rejects.toMatchObject({ status: 404 });
  expect(listRuns(app, { parentId: replay.id })).toHaveLength(0);
  expect(one(app.db, "select id from replays where task_run_id=?", replay.id)).toBeUndefined();
});

it("评测任务与题集要属于同一用户，成员运行不能拿走本人的评测", async () => {
  const { app, ask, handle } = setup();
  const base = ask("退款怎么办理", "owner");
  const item = await collectCase(app, base.id, { userId: "owner", by: "owner", scope: "turn" });
  const input = { userId: "owner", caseIds: [item.id], configs: [{ label: "原配置" }] };
  expect(() => startEval(app, { ...input, userId: "editor" })).toThrow(/本人/);
  const trial = startEval(app, input);
  expect(one(app.db, "select user_id,space_id from runs where id=?", trial.runId)).toEqual({ user_id: "owner", space_id: "personal" });
  run(app.db, "update runs set user_id='editor' where id=?", trial.runId);
  await expect(handle(getRun(app, trial.runId))).rejects.toMatchObject({ status: 403 });
  expect(one(app.db, "select status from eval_runs where id=?", trial.id)).toEqual({ status: "queued" });
});
