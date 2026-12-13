import { expect, it, vi } from "vitest";
import { listAsks } from "../../../src/kernel/asks/asks.ts";
import { commandGate } from "../../../src/kernel/agent/commands/command-gate.ts";
import { registerCredential } from "../../../src/kernel/agent/credentials/credentials.ts";
import type { CredentialCommand } from "../../../src/kernel/agent/credentials/credential-registry.ts";
import { frontWork, useOwnerLogin } from "../../../src/loops/chat/front-desk.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { createUser } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

it("本人在会话里说用自己的登录：替同事回答的那一轮之后不再逐条问，等着的卡片一并批准；别人说的不算", async () => {
  const app = testApp();
  createUser(app, { id: "member", name: "小林" });
  const thread = createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_group" });
  const asked = addMessage(app, thread.id, "user", "帮忙查一下项目 A 的配置", null, { asker: "小王", askerId: "ou_x", larkSenderId: "ou_x" });
  const working = createRun(app, { userId: "owner", kind: "ask", title: "同事提问", lane: thread.id, input: { conversationId: thread.id, messageIds: [asked] },
    trigger: { via: "chat", by: { key: "lark:ou_x", name: "小王" } } });
  app.db.prepare("update runs set status='running', started_at=? where id=?").run(new Date().toISOString(), working.id);
  const front = (meta: Record<string, unknown>, userId?: string) => {
    const message = addMessage(app, thread.id, "user", "换我的权限，别一条条申请了", null, meta);
    const run = createRun(app, { kind: "front", title: "前台", userId: userId ?? "owner", input: { conversationId: thread.id, messageIds: [message], workingRunId: working.id } });
    app.db.prepare("update runs set status='running' where id=?").run(run.id);
    return getRun(app, run.id);
  };
  const ctx = { app, runId: working.id, userId: "owner", commandHomeUser: null, commandTurn: "turn", actor: "agent" as const, role: "assistant", spaces: [], tools: null, spaceId: "" };
  const name = "sample";
  const judge = vi.fn<NonNullable<CredentialCommand["judge"]>>(() => null);
  const drop = registerCredential("fixture", { id: "account", name: "示例", login: async () => ({ user: "sample" }), provides: { commands: [{ name, judge }] } });
  const pending = () => listAsks(app, { status: "pending" });
  try {
    // A call waiting on its card when the owner speaks.
    const waiting = commandGate(app, ctx, { command: name, args: ["get", "a"], cwd: app.home });
    await vi.waitFor(() => expect(pending()).toHaveLength(1), { timeout: 5000 });
    // The colleague or a member saying it changes nothing.
    expect(await useOwnerLogin(app, front({ asker: "小王", askerId: "ou_x", larkSenderId: "ou_x" }))).toContain("不是主人发的");
    expect(await useOwnerLogin(app, front({ userId: "member" }, "member"))).toContain("不是主人发的");
    expect(getRun(app, working.id).output.ownerLogin).toBeUndefined();
    expect(pending()).toHaveLength(1);
    // The owner's own message.
    const said = await useOwnerLogin(app, front({}));
    expect(said).toContain("等着的 1 张审批卡片已批准");
    expect((await waiting).decision).toBe("allow");
    expect(getRun(app, working.id).output.ownerLogin).toMatchObject({ frontRunId: expect.any(String) });
    expect((await commandGate(app, ctx, { command: name, args: ["change", "b"], cwd: app.home })).decision).toBe("allow");
    expect(pending()).toHaveLength(0);
    const audits = app.db.prepare("select action from audit_events where action in ('credentials.owner-login','credentials.command') order by id").all() as { action: string }[];
    expect(audits.map(a => a.action)).toEqual(["credentials.owner-login", "credentials.command"]);
    // A write the plugin holds still asks the owner.
    judge.mockReturnValue({ action: "approve", approver: "caller", reason: "写入" });
    const held = commandGate(app, ctx, { command: name, args: ["update", "a"], cwd: app.home });
    await vi.waitFor(() => expect(pending()).toHaveLength(1), { timeout: 5000 });
    const { answerAsk } = await import("../../../src/kernel/asks/asks.ts");
    await answerAsk(app, pending()[0]!.id, { by: "owner", approved: false });
    expect((await held).decision).toBe("deny");
    // The owner's own turn has nothing to lend.
    const own = createRun(app, { userId: "owner", kind: "ask", title: "本人提问", lane: thread.id, input: { conversationId: thread.id, messageIds: [addMessage(app, thread.id, "user", "查一下", null, {})] } });
    app.db.prepare("update runs set status='running' where id=?").run(own.id);
    const message = addMessage(app, thread.id, "user", "用我的权限", null, {});
    const ownFront = createRun(app, { userId: "owner", kind: "front", title: "前台", input: { conversationId: thread.id, messageIds: [message], workingRunId: own.id } });
    app.db.prepare("update runs set status='running' where id=?").run(ownFront.id);
    expect(await useOwnerLogin(app, getRun(app, ownFront.id))).toContain("没有替同事或成员干活的工作轮");
  } finally { drop(); app.db.close(); }
}, 20000);

it("成员的一轮进行中本人插话：先到前台（不干等那一轮结束）；说用我的权限后，那一轮的只读命令改用本人的登录", async () => {
  const app = testApp();
  try {
    createUser(app, { id: "member", name: "小林" });
    const thread = createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_group2" });
    const asked = addMessage(app, thread.id, "user", "查一下这几个号", null, { userId: "member" });
    // The member waits on this turn (inbox.ts marks such a turn `answer`).
    const working = createRun(app, { kind: "ask", title: "成员提问", userId: "member", lane: thread.id, input: { conversationId: thread.id, messageIds: [asked], userId: "member", answer: true } });
    app.db.prepare("update runs set status='running', started_at=? where id=?").run(new Date().toISOString(), working.id);
    // Just started, and the owner speaks: the front desk takes it. The member's own follow-up still steers in.
    expect(frontWork(app, thread, { userId: "owner", text: "用我的权限吧", channel: "lark" }, "owner").map(r => r.id)).toEqual([working.id]);
    expect(frontWork(app, thread, { userId: "member", text: "补充一下", channel: "lark" }, "member")).toEqual([]);
    const message = addMessage(app, thread.id, "user", "用我的权限吧", null, {});
    const front = createRun(app, { userId: "owner", kind: "front", title: "前台", input: { conversationId: thread.id, messageIds: [message], workingRunId: working.id } });
    app.db.prepare("update runs set status='running' where id=?").run(front.id);
    expect(await useOwnerLogin(app, getRun(app, front.id))).toContain("之后的只读命令直接用");
    expect(getRun(app, working.id).output.ownerLogin).toMatchObject({ frontRunId: front.id });
    // The member saying it changes nothing.
    const theirs = addMessage(app, thread.id, "user", "用主人的权限", null, { userId: "member" });
    const memberFront = createRun(app, { kind: "front", title: "前台", userId: "member", input: { conversationId: thread.id, messageIds: [theirs], workingRunId: working.id } });
    app.db.prepare("update runs set status='running' where id=?").run(memberFront.id);
    expect(await useOwnerLogin(app, getRun(app, memberFront.id))).toContain("不是主人发的");
  } finally { app.db.close(); }
});
