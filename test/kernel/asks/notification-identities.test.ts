import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { all } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { policySchema } from "../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { expireCommandAsks } from "../../../src/kernel/agent/commands/command-gate.ts";
import { policyScope, waitForPolicy } from "../../../src/kernel/agent/prompt/ai-policy.ts";
import { flushTroubles, reportTrouble } from "../../../src/kernel/agent/run/run-trouble.ts";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { createAsk } from "../../../src/kernel/asks/asks.ts";
import { notify, notifyRecurring } from "../../../src/kernel/asks/notify.ts";
import { failureReply } from "../../../src/kernel/channels/common.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(async () => {
  await setImmediate();
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  const userId = (await createUser(app, { id: "reader", name: "小林" })).id;
  const run = await createRun(app, { userId, kind: "ingest", title: "整理", spaceId: personalSpaceId(userId) });
  const sent = () => all<{ user_id: string; title: string; body: string }>(app.db, "select user_id,title,body from notifications");
  return { app, userId, run, sent };
}

it("普通通知和连续提醒缺少收件人时都不写库", async () => {
  const { app, sent } = await setup();
  // @ts-expect-error Untyped callers must also supply a recipient.
  await expect(() => notify(app, { title: "结果" })).rejects.toThrow(/收件人/);
  await expect(() => notifyRecurring(app, "daily", { userId: " ", title: "结果" })).rejects.toThrow(/收件人/);
  expect(await sent()).toEqual([]);
});

it("相同原因的提醒只合并同一个人的记录", async () => {
  const { app, userId } = await setup();
  const repeat = (to: string) => notifyRecurring(app, "daily", { userId: to, title: "检查结果" });
  expect((await repeat("owner")).times).toBe(1);
  expect((await repeat(userId)).times).toBe(1);
  expect((await repeat(userId)).times).toBe(2);
  expect((await repeat("owner")).times).toBe(2);
});

it("成员等模型超时后，提醒回到该次运行的用户", async () => {
  const { app, userId, run, sent } = await setup();
  app.config.agents.policy = policySchema.parse({ classes: { routine: { use: ["cheap"], strict: true } } });
  await setRunOutput(app, run.id, { aiPolicyWaitUntil: Date.now() - 1 });
  await expect(waitForPolicy(app, policyScope(app, "ingest")!, run.id)).rejects.toThrow(/等待 AI 超时/);
  expect(await sent()).toMatchObject([{ title: expect.stringMatching(/^等不到 AI：/), user_id: userId }]);
});

it("命令审批过期且已没有会话接收回执时，结果归发起人", async () => {
  const { app, userId, run, sent } = await setup();
  await createAsk(app, { runId: run.id, userId: "owner", kind: "approval", question: "是否执行检查？",
    context: { handler: "command-gate", command: "echo", args: ["demo"], cwd: ".", approverName: "本人", rule: "检查",
      expiresAt: new Date(Date.now() - 1000).toISOString(), expireHours: 1 } });
  expect(await expireCommandAsks(app)).toBe(1);
  expect((await sent()).filter(n => n.title === "命令审批有了结果")).toMatchObject([{ user_id: userId }]);
});

it("命令回执记住申请时的受益人，不把另一人的命令带回原运行", async () => {
  const { app, userId, sent } = await setup();
  const parent = await createRun(app, { userId: "owner", kind: "agent", title: "规则", spaceId: "personal" });
  await createAsk(app, { runId: parent.id, userId: "owner", kind: "approval", question: "是否执行检查？",
    context: { handler: "command-gate", command: "echo", args: ["私有参数"], cwd: ".", approverName: "本人", rule: "检查",
      beneficiaryId: userId, member: "owner", expiresAt: new Date(Date.now() - 1000).toISOString(), expireHours: 1 } });
  expect(await expireCommandAsks(app)).toBe(1);
  expect((await sent()).filter(n => n.title === "命令审批有了结果")).toEqual([
    { user_id: userId, title: "命令审批有了结果", body: "这次审批已结束，原运行的详情不可见。" },
  ]);
});

it("相同的故障来自多个人时，只发实例主人能看的那几次", async () => {
  const { app, run, sent } = await setup();
  const shared = await createRun(app, { userId: "owner", kind: "ask", title: "检查", spaceId: "personal", input: { spaces: ["personal"] } });
  await reportTrouble(app, shared.id, { area: "sandbox", signature: "test-mixed", line: "自有运行出错" });
  await reportTrouble(app, run.id, { area: "sandbox", signature: "test-mixed", line: "他人运行出错" });
  app.config.members.ownerSeesPersonal = false;
  await flushTroubles(app);
  const rows = (await sent()).filter(n => n.user_id === "owner");
  expect(rows).toHaveLength(1);
  expect(rows[0].body).toContain("自有运行出错");
  expect(rows[0].body).toContain(shared.id);
  expect(rows[0].body).not.toContain("他人运行出错");
  expect(rows[0].body).not.toContain(run.id);
});

it("实例主人不能看个人空间时，渠道错误和已排队的命令诊断也不转给他", async () => {
  const { app, run, userId, sent } = await setup();
  await reportTrouble(app, run.id, { area: "sandbox", signature: "test-private", line: "个人运行出错" });
  app.config.members.ownerSeesPersonal = false;
  const reply = await failureReply(app, run.id, "个人运行出错", { userId, text: "检查" });
  await flushTroubles(app);
  expect(reply).not.toMatch(/个人运行出错|已经告诉/);
  expect((await sent()).filter(n => n.user_id === "owner")).toEqual([]);
});
