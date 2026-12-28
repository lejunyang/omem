import { expect, it, vi } from "vitest";
import { ownerSaid } from "../../../src/kernel/agent/credentials/credential-execution.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { commandGate } from "../../../src/kernel/agent/commands/command-gate.ts";
import { registerCredential } from "../../../src/kernel/agent/credentials/credentials.ts";
import type { CredentialCommand } from "../../../src/kernel/agent/credentials/credential-registry.ts";
import { frontWork, useOwnerLogin } from "../../../src/loops/chat/front-desk.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { createUser } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";
import { run as dbRun, all } from "../../../src/core/db.ts";

it("本人在会话里说用自己的登录：替同事回答的那一轮之后不再逐条问，等着的卡片一并批准；别人说的不算", async () => {
  const app = await testApp();
  await createUser(app, { id: "member", name: "小林" });
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_group" });
  const asked = await addMessage(app, thread.id, "user", "帮忙查一下项目 A 的配置", null, { asker: "小王", askerId: "ou_x", larkSenderId: "ou_x" });
  const working = await createRun(app, { userId: "owner", kind: "ask", title: "同事提问", lane: thread.id, input: { conversationId: thread.id, messageIds: [asked] },
    trigger: { via: "chat", by: { key: "lark:ou_x", name: "小王" } } });
  await dbRun(app.db, "update runs set status='running', started_at=? where id=?", new Date().toISOString(), working.id);
  const front = async (meta: Record<string, unknown>, userId?: string) => {
    const message = await addMessage(app, thread.id, "user", "换我的权限，别一条条申请了", null, meta);
    const run = await createRun(app, { kind: "front", title: "前台", userId: userId ?? "owner", input: { conversationId: thread.id, messageIds: [message], workingRunId: working.id } });
    await dbRun(app.db, "update runs set status='running' where id=?", run.id);
    return getRun(app, run.id);
  };
  const ctx = { app, runId: working.id, userId: "owner", commandHomeUser: null, commandTurn: "turn", actor: "agent" as const, role: "assistant", spaces: [], tools: null, spaceId: "" };
  const name = "sample";
  const judge = vi.fn<NonNullable<CredentialCommand["judge"]>>(() => null);
  const drop = await registerCredential("fixture", { id: "account", name: "示例", login: async () => ({ user: "sample" }), provides: { commands: [{ name, judge }] } });
  const pending = () => listAsks(app, { status: "pending" });
  try {
    // A call waiting on its card when the owner speaks.
    const waiting = commandGate(app, ctx, { command: name, args: ["get", "a"], cwd: app.home });
    await vi.waitFor(async () => expect(await pending()).toHaveLength(1), { timeout: 5000 });
    // The colleague or a member saying it changes nothing.
    expect(await useOwnerLogin(app, await front({ asker: "小王", askerId: "ou_x", larkSenderId: "ou_x" }))).toContain("不是主人发的");
    expect(await useOwnerLogin(app, await front({ userId: "member" }, "member"))).toContain("不是主人发的");
    expect((await getRun(app, working.id)).output.ownerLogin).toBeUndefined();
    expect(await pending()).toHaveLength(1);
    // The owner's own message.
    const said = await useOwnerLogin(app, await front({}));
    expect(said).toContain("等着的 1 张审批卡片已批准");
    expect((await waiting).decision).toBe("allow");
    expect((await getRun(app, working.id)).output.ownerLogin).toMatchObject({ frontRunId: expect.any(String) });
    expect((await commandGate(app, ctx, { command: name, args: ["change", "b"], cwd: app.home })).decision).toBe("allow");
    expect(await pending()).toHaveLength(0);
    const audits = await all<{ action: string }>(app.db, "select action from audit_events where action in ('credentials.owner-login','credentials.command') order by id");
    expect(audits.map(a => a.action)).toEqual(["credentials.owner-login", "credentials.command"]);
    // A write the plugin holds still asks the owner.
    judge.mockReturnValue({ action: "approve", approver: "caller", reason: "写入" });
    const held = commandGate(app, ctx, { command: name, args: ["update", "a"], cwd: app.home });
    await vi.waitFor(async () => expect(await pending()).toHaveLength(1), { timeout: 5000 });
    await answerAsk(app, (await pending())[0]!.id, { by: "owner", approved: false });
    expect((await held).decision).toBe("deny");
    // The owner's own turn has nothing to lend.
    const own = await createRun(app, { userId: "owner", kind: "ask", title: "本人提问", lane: thread.id, input: { conversationId: thread.id, messageIds: [await addMessage(app, thread.id, "user", "查一下", null, {})] } });
    await dbRun(app.db, "update runs set status='running' where id=?", own.id);
    const message = await addMessage(app, thread.id, "user", "用我的权限", null, {});
    const ownFront = await createRun(app, { userId: "owner", kind: "front", title: "前台", input: { conversationId: thread.id, messageIds: [message], workingRunId: own.id } });
    await dbRun(app.db, "update runs set status='running' where id=?", ownFront.id);
    expect(await useOwnerLogin(app, await getRun(app, ownFront.id))).toContain("没有替同事或成员干活的工作轮");
  } finally { drop(); app.db.close(); }
}, 20000);

it("成员的一轮进行中本人插话：先到前台（不干等那一轮结束）；说用我的权限后，那一轮的只读命令改用本人的登录", async () => {
  const app = await testApp();
  try {
    await createUser(app, { id: "member", name: "小林" });
    const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_group2" });
    const asked = await addMessage(app, thread.id, "user", "查一下这几个号", null, { userId: "member" });
    // The member waits on this turn (inbox.ts marks such a turn `answer`).
    const working = await createRun(app, { kind: "ask", title: "成员提问", userId: "member", lane: thread.id, input: { conversationId: thread.id, messageIds: [asked], userId: "member", answer: true } });
    await dbRun(app.db, "update runs set status='running', started_at=? where id=?", new Date().toISOString(), working.id);
    // Just started, and the owner speaks: the front desk takes it. The member's own follow-up still steers in.
    expect((await frontWork(app, thread, { userId: "owner", text: "用我的权限吧", channel: "lark" }, "owner")).map(r => r.id)).toEqual([working.id]);
    expect(await frontWork(app, thread, { userId: "member", text: "补充一下", channel: "lark" }, "member")).toEqual([]);
    const message = await addMessage(app, thread.id, "user", "用我的权限吧", null, {});
    const front = await createRun(app, { userId: "owner", kind: "front", title: "前台", input: { conversationId: thread.id, messageIds: [message], workingRunId: working.id } });
    await dbRun(app.db, "update runs set status='running' where id=?", front.id);
    expect(await useOwnerLogin(app, await getRun(app, front.id))).toContain("之后的只读命令直接用");
    expect((await getRun(app, working.id)).output.ownerLogin).toMatchObject({ frontRunId: front.id });
    // The member saying it changes nothing.
    const theirs = await addMessage(app, thread.id, "user", "用主人的权限", null, { userId: "member" });
    const memberFront = await createRun(app, { kind: "front", title: "前台", userId: "member", input: { conversationId: thread.id, messageIds: [theirs], workingRunId: working.id } });
    await dbRun(app.db, "update runs set status='running' where id=?", memberFront.id);
    expect(await useOwnerLogin(app, await getRun(app, memberFront.id))).toContain("不是主人发的");
  } finally { app.db.close(); }
});

it("成员只能替当前会话自己的工作轮申请，持有人答复时再检查工作轮", async () => {
  const app = await testApp();
  try {
    app.config.approvals.waitSeconds = 0;
    const userId = "member", spaceId = "personal-member";
    await createUser(app, { id: userId, name: "小林" });
    const thread = await createThread(app, { userId, spaceId, channel: "web" });
    const message = await addMessage(app, thread.id, "user", "这次可以借账号查一下吗", null, { userId });
    const input = { conversationId: thread.id, messageIds: [message], userId };
    const working = await createRun(app, { kind: "ask", title: "查报销进度", userId, spaceId, lane: thread.id, input });
    const front = await createRun(app, { kind: "front", title: "申请", userId, spaceId, input: { ...input, workingRunId: working.id } });
    await dbRun(app.db, "update runs set status='running' where id in (?,?)", working.id, front.id);
    const ctx = { app, actor: "agent" as const, runId: front.id, role: "front-desk", userId, spaceId, spaces: [spaceId], tools: null };
    const request = (id: string) => callTool(ctx, "use_owner_login", { run_id: id, purpose: "只查报销进度" });
    expect((await request(front.id)).isError).toBe(true);
    const pending = await request(working.id);
    expect(pending.isError, pending.text).toBe(false);
    const [ask] = await listAsks(app, { status: "pending" });
    expect(ask.userId).toBe("owner");
    expect(ask.question).toContain("只查报销进度");
    expect((await getRun(app, working.id)).output.ownerLogin).toBeUndefined();
    await expect(answerAsk(app, ask.id, { by: userId, approved: true })).rejects.toThrow();
    await dbRun(app.db, "update runs set status='done' where id=?", front.id);
    await answerAsk(app, ask.id, { by: "owner", approved: true });
    expect((await getRun(app, working.id)).output.ownerLogin).toMatchObject({ requestedBy: userId, approvedBy: "owner" });
    expect(await ownerSaid(app, working.id, userId)).toBe(true);
    expect(await ownerSaid(app, working.id, "someone-else")).toBe(false);
    await dbRun(app.db, "update runs set status='done' where id=?", working.id);
    expect(await ownerSaid(app, working.id, userId)).toBe(false);
  } finally { app.db.close(); }
});
