import { expect, it, vi } from "vitest";
import { answerAsk, cancelAsk, createAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { commandGate } from "../../../src/kernel/agent/commands/command-gate.ts";
import { answerOf, signalDecision } from "../../../src/kernel/agent/command-gate/requests.ts";
import { run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

it.each(["owner", "member"])("只有调用者 %s 能处理审批，包括没有飞书身份的成员", async member => {
  const app = await testApp();
  await createUser(app, { id: "member", name: "示例成员", role: "member" });
  app.config.security.operationRules = [{ enabled: true, id: "write", revision: 1, action: "approve",
    match: { kind: "command", executable: "sample" }, approval: { approver: "caller" } }];
  const ctx = { app, userId: member, spaces: [], spaceId: "", runId: null, tools: null, actor: "agent" as const };
  const call = { command: "sample", args: [], cwd: "/work" };
  try {
    expect((await commandGate(app, { ...ctx, role: "guest" }, call)).decision).toBe("deny");
    const decision = commandGate(app, ctx, call);
    const pending = async () => (await listAsks(app, { status: "pending", userId: member }))[0];
    await vi.waitFor(async () => expect((await pending())?.userId).toBe(member));
    const id = (await pending())!.id;
    await expect(answerAsk(app, id, { by: member === "owner" ? "member" : "owner", approved: true })).rejects.toThrow("调用者");
    await answerAsk(app, id, { by: member, approved: true });
    expect((await decision).decision).toBe("allow");
  } finally { app.db.close(); }
});

it("an answer that comes while the command is getting to its wait is neither missed nor taken for a used one", async () => {
  const app = await testApp();
  const open = async (context: object) => (await createAsk(app, { runId: null, conversationId: null, userId: "owner", kind: "approval",
    question: "示例命令", context: { handler: "command-gate", ruleId: "write", ...context } })).id;
  const answered = (id: string, approved: number) => run(app.db, "update asks set status='answered',approved=? where id=?", approved, id);
  const settled = async (answer: Promise<unknown>) => Promise.race([answer.then(() => true), new Promise(done => setTimeout(done, 100, false))]);
  try {
    // Signalled while the card's state is being read.
    const early = await open({}), first = answerOf(app, early, 5000);
    expect(signalDecision({ id: early, status: "answered", approved: true } as never)).toBe(true);
    expect((await first)?.approved).toBe(true);

    // Approved, with what it allows not written down yet: neither allowed nor refused until it is.
    const half = await open({});
    await answered(half, 1);
    const second = answerOf(app, half, 5000);
    expect(await settled(second)).toBe(false);
    await run(app.db, "update asks set context=json_set(context,'$.grantUntil','2099-01-01T00:00:00.000Z') where id=?", half);
    signalDecision({ id: half, status: "answered", approved: true } as never);
    expect((await second)?.approved).toBe(true);
    expect((await answerOf(app, half, 5000))?.approved).toBe(true);

    // Cancellation has no answer handler. All current callers wake, and later callers see the same outcome.
    const closed = await open({}), count = app.events.listenerCount("outlet-close");
    const a = answerOf(app, closed, 5000), b = answerOf(app, closed, 5000);
    expect(await settled(a)).toBe(false);
    await cancelAsk(app, closed, "任务已结束");
    for (const card of await Promise.all([a, b, answerOf(app, closed, 5000)]))
      expect(card).toMatchObject({ status: "cancelled", result: "任务已结束" });
    expect(app.events.listenerCount("outlet-close")).toBe(count);
    expect(await answerOf(app, half, 5000, AbortSignal.abort())).toBeNull();
    await cancelAsk(app, half);
    expect((await answerOf(app, half, 5000))?.approved).toBe(true);

    // A refusal grants nothing, so there is nothing more to wait for; nobody answering is null.
    const no = await open({});
    await answered(no, 0);
    expect((await answerOf(app, no, 5000))?.approved).toBe(false);
    expect(await answerOf(app, await open({}), 30)).toBeNull();
  } finally { app.db.close(); }
});
