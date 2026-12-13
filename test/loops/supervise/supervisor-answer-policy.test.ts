import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { createUser, updateUser } from "../../../src/core/users.ts";
import { one, run } from "../../../src/core/db.ts";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { confirmLongTaskBrief, getLongTask, startLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { askFollowAi, submitSupervisorReport } from "../../../src/loops/supervise/supervisor-report.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

it.each(["supervisor-questions", "supervisor-brief", "supervisor-ai"])("%s 只由仍启用的任务主人回答", async handler => {
  const app = testApp();
  apps.push(app);
  createUser(app, { id: "member", name: "小王" });
  createUser(app, { id: "admin", name: "小林", role: "admin" });
  app.config.agents.profiles.push({ id: "stub", transport: "acp", command: process.execPath, args: ["test/fake-acp-agent.ts"], env: {}, idleTimeoutMs: 60000 });
  let task = startLongTask(app, { userId: "member", spaceId: "personal-member", goal: "核对项目 A 的说明", ai: { profile: "stub" } });
  const report = { stage: "核对", status: "on-track" as const, goalCheck: [], decisions: [], actions: [], askOwner: [], progress: { done: [], doing: [], next: [] } };
  if (handler !== "supervisor-brief") {
    confirmLongTaskBrief(app, task.id, { doneWhen: ["验收通过"] });
    task = getLongTask(app, task.id);
  }
  if (handler === "supervisor-ai") askFollowAi(app, task);
  else {
    const lead = createRun(app, { userId: task.userId, kind: "supervise", title: "核对", input: { longTaskId: task.id } });
    run(app.db, "update runs set status='running' where id=?", lead.id);
    await submitSupervisorReport(app, lead.id, handler === "supervisor-brief"
      ? { ...report, brief: { doneWhen: ["验收通过"], scope: [], outOfScope: [] } }
      : { ...report, askOwner: [{ question: "保留示例吗？", options: ["保留", "删除"], prefer: "保留", why: "用于验收" }] });
  }
  const ask = listAsks(app, { conversationId: task.threadId }).find(a => a.handler === handler)!;
  expect(ask.answerers).toEqual(["member"]);
  expect(JSON.parse(one<{ context: string }>(app.db, "select context from asks where id=?", ask.id)!.context)).not.toHaveProperty("larkApprover");
  const value = handler === "supervisor-ai" ? { profile: "stub" }
    : handler === "supervisor-brief" ? { doneWhen: "验收通过", mustAsk: "修改范围", hours: 2, codeRounds: 3, dailyWakes: 4 }
    : { q0: "保留" };
  for (const by of ["owner", "admin"]) {
    await expect(answerAsk(app, ask.id, { by, value })).rejects.toMatchObject({ status: 403 });
    expect(getAsk(app, ask.id).status).toBe("pending");
  }
  updateUser(app, "member", { disabled: true });
  await expect(answerAsk(app, ask.id, { by: "member", value })).rejects.toMatchObject({ status: 403 });
  expect(getAsk(app, ask.id).status).toBe("pending");
  updateUser(app, "member", { disabled: false });
  await answerAsk(app, ask.id, { by: "member", value });
  expect(getAsk(app, ask.id)).toMatchObject({ status: "answered", answeredBy: "member" });
  const current = getLongTask(app, task.id);
  if (handler === "supervisor-brief") expect(current).toMatchObject({ status: "active", brief: { doneWhen: ["验收通过"], scope: [], outOfScope: [] }, budget: { hours: 2 } });
  if (handler === "supervisor-ai") expect(current.ai.profile).toBe("stub");
  if (handler === "supervisor-questions") expect(current.supplements.at(-1)?.text).toBe("保留示例吗？：保留");
});
