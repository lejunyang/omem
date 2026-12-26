import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { answerAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { commandGate, decideCommandCard, expireCommandAsks } from "../../../../../src/kernel/agent/commands/command-gate.ts";
import { commandApprovals } from "../../../../../src/kernel/agent/commands/channel-points.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

/**
 * With the Feishu module off nobody draws the command rules' cards (hooks/command-cards.ts is not counted): the
 * approval is still an ask the web lists and answers, and the command runs once it is approved. The credential
 * question has no Feishu either (the owner's decision of 12-18): it is still asked and answered on the web, without
 * 进入群聊 and without a reminder in the source group.
 */
let app: Awaited<ReturnType<typeof testApp>>;
const sent: unknown[] = [];
beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.modules.disabled = ["lark"];
  syncModules(app.config);
  sent.length = 0;
  setLarkClient({ im: { message: { create: async (a: unknown) => (sent.push(a), { code: 0, data: { message_id: "om_x" } }), patch: async (a: unknown) => (sent.push(a), { code: 0 }) } } } as never);
  app.config.security.operationRules = [{ id: "deploy", revision: 1, enabled: true, title: "发布前要批准", action: "approve",
    match: { kind: "command", executable: "acmectl" }, approval: { approver: "owner", waitSeconds: 1 } }];
});
afterEach(() => { vi.restoreAllMocks(); setLarkClient(null); syncModules({}); app.db.close(); });

it("飞书模块关着：命令审批的提问照样建、网页上能批、批完命令照样执行，不发飞书消息", async () => {
  expect(commandApprovals()).toBeUndefined();
  const runId = (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "示例任务", input: {} })).id;
  await run(app.db, "update runs set status='running' where id=?", runId);
  const ctx = { app, runId, userId: "owner", commandHomeUser: "owner", actor: "agent" as const, commandTurn: "turn-1", spaces: [], tools: null, spaceId: "personal" };
  const call = () => commandGate(app, ctx, { command: "acmectl", args: ["deploy"], cwd: "/srv/project-a" });
  const first = await call();
  expect(first).toMatchObject({ decision: "pending" });
  const ask = await getAsk(app, first.askId!);
  expect(ask).toMatchObject({ status: "pending", userId: "owner", kind: "approval" });
  expect(ask.question).toContain("Agent 要执行受保护的命令");
  await vi.waitFor(async () => expect((await all<{ title: string }>(app.db, "select title from notifications")).map((n) => n.title)).toContain("有操作等你批准"));
  await answerAsk(app, ask.id, { by: "owner", approved: true, choice: 0 });
  expect((await getAsk(app, ask.id)).status).toBe("answered");
  expect((await call()).decision).toBe("allow");
  expect(sent).toEqual([]);
  expect(await all(app.db, "select id from card_interactions")).toEqual([]);
});

it("飞书模块关着：审批人写成 lark:<本人的名字> 时仍认作本人，网页上给三个范围、选“以后按这条规则放行”生效（和 2af782d69 一样）", async () => {
  await run(app.db, "insert into lark_people (bot_open_id, name, updated_at) values (?, ?, ?)", "ou_owner", "本人甲", new Date().toISOString());
  app.config.security.operationRules[0].approval!.approver = "lark:本人甲";
  const runId = (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "示例任务", input: {} })).id;
  await run(app.db, "update runs set status='running' where id=?", runId);
  const ctx = { app, runId, userId: "owner", commandHomeUser: "owner", actor: "agent" as const, commandTurn: "turn-1", spaces: [], tools: null, spaceId: "personal" };
  const call = () => commandGate(app, ctx, { command: "acmectl", args: ["deploy"], cwd: "/srv/project-a" });
  const first = await call();
  const ask = await getAsk(app, first.askId!);
  const c = JSON.parse((await one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id))!.context);
  // Values printed by the same case on 2af782d69, before the move.
  expect({ userId: ask.userId, ownerLark: c.ownerLark, ownerChoices: c.ownerChoices, lark: c.lark, approverName: c.approverName }).toEqual({
    userId: "owner", ownerLark: "ou_owner", ownerChoices: true, lark: { id: "ou_owner", idType: "open_id" }, approverName: "本人甲" });
  expect(ask.options).toEqual([{ label: "只这一次" }, { label: "这次运行里的同类操作" }, { label: "以后按这条规则放行" }]);
  await answerAsk(app, ask.id, { by: "owner", approved: true, choice: 2 });
  expect((await getAsk(app, ask.id)).status).toBe("answered");
  expect((await call()).decision).toBe("allow");
  expect(sent).toEqual([]);
});

it("飞书模块关着：过期和卡片上的决定不抛新的异常，只是没有卡可改", async () => {
  const runId = (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "示例任务", input: {} })).id;
  await run(app.db, "update runs set status='running' where id=?", runId);
  const ctx = { app, runId, userId: "owner", commandHomeUser: "owner", actor: "agent" as const, commandTurn: "turn-1", spaces: [], tools: null, spaceId: "personal" };
  const a = await commandGate(app, ctx, { command: "acmectl", args: ["deploy", "a"], cwd: "/srv/project-a" });
  const b = await commandGate(app, ctx, { command: "acmectl", args: ["deploy", "b"], cwd: "/srv/project-a" });
  await expect(decideCommandCard(app, { askId: a.askId }, false, "owner")).resolves.toMatchObject({ runId, state: { kind: "declined" } });
  await run(app.db, "update asks set context=json_set(context,'$.expiresAt',?) where id=?", "2000-01-01T00:00:00.000Z", b.askId!);
  await expect(expireCommandAsks(app)).resolves.toBe(1);
  expect((await getAsk(app, b.askId!)).status).toBe("cancelled");
  expect(sent).toEqual([]);
});

it("飞书模块关着：凭据确认照样建、网页上能答，但不给进入群聊、不记来源群，也不在群里提醒", async () => {
  const { createUser, linkIdentity } = await import("../../../../../src/core/users.ts");
  const { createThread } = await import("../../../../../src/kernel/agent/session/threads.ts");
  const { confirmCredential } = await import("../../../../../src/kernel/agent/credentials/credential-confirm.ts");
  const { listAsks } = await import("../../../../../src/kernel/asks/asks.ts");
  const record = (api: string) => async (a: unknown) => (sent.push({ api, a }), { code: 0, data: { message_id: "om_" + sent.length } });
  const members = vi.fn(async () => ({ data: { items: [{ member_id: "ou_holder" }], has_more: false } }));
  setLarkClient({ im: { message: { create: record("create"), reply: record("reply"), patch: record("patch") }, chatMembers: { get: members } }, request: record("request") } as never);
  await createUser(app, { id: "holder", name: "持有人甲" });
  await linkIdentity(app, "holder", "lark", "ou_holder");
  const thread = await createThread(app, { userId: "owner", title: "核对项目 A", key: "oc_trigger#topic", channel: "lark", spaceId: "personal", settings: { group: true } });
  const r = await createRun(app, { userId: "owner", kind: "ask", title: "核对项目", input: { conversationId: thread.id } });
  const controller = new AbortController();
  const waiting = confirmCredential(app, r.id, "owner", "holder", "sample:key", "project:A", "sample show 'project A'", controller.signal);
  await vi.waitFor(async () => expect(await listAsks(app, { userId: "holder", status: "pending" })).toHaveLength(1));
  const ask = (await listAsks(app, { userId: "holder", status: "pending" }))[0];
  expect(ask.ui?.actions).toBeUndefined();
  const context = JSON.parse((await one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id))!.context);
  expect(context).toMatchObject({ handler: "credential-confirm", askedBy: "owner", fromRun: r.id });
  expect(context).not.toHaveProperty("chatThread");
  await answerAsk(app, ask.id, { by: "holder", approved: true, choice: 0 });
  await expect(waiting).resolves.toBe(true);
  // The decision and its audit are the kernel's, as before.
  expect(await all<{ actor: string; action: string }>(app.db, "select actor, action from audit_events where action = 'credentials.confirm'")).toEqual([{ actor: "owner", action: "credentials.confirm" }]);
  // Nothing went to Feishu: no member list read, no card in the group, no private card.
  expect(members).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
  expect(await all(app.db, "select id from card_interactions")).toEqual([]);
});
