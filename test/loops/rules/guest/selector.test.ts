import { afterEach, expect, it, vi } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import * as oneshot from "../../../../src/kernel/agent/backends/oneshot.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { evaluate, eventReader } from "../../../../src/loops/rules/conditions.ts";
import { dispatchRuleEvent, eventFromRow, selectGuestRule } from "../../../../src/loops/rules/engine.ts";
import { listFirings, markAddressed, saveRule } from "../../../../src/loops/rules/store.ts";
import { actionSchema, type Condition, type RuleEvent, type RuleInput } from "../../../../src/loops/rules/types.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const app of apps.splice(0)) app.db.close();
});

async function fixture() {
  const app = await testApp();
  apps.push(app);
  saveAgentSpec(app, { name: "project-help", description: "项目 A 答疑", prompt: "查阅使用说明。", guest: {}, tools: ["search"] }, "user");
  return app;
}

function question(id: string): RuleEvent {
  return {
    key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "bot",
    chat: { id: "oc_project", name: "项目 A 答疑", kind: "group", users: 1 },
    sender: { id: "ou_guest", name: "小王", kind: "user", guest: true },
    message: { id, type: "text", text: "怎样查进度？", mentionsBot: true, mentionsOwner: false },
  };
}

const guest = { type: "guest", spec: "project-help" } as const;
const rule: RuleInput = {
  name: "答疑", description: "处理访客提问", enabled: true,
  conditions: { all: [{ field: "sender.guest", op: "is", value: true }, { field: "chat.name", op: "matches", value: "答疑$" }] },
  actions: [guest],
};

it("保存时检查访客档案，只有交接动作默认先确认", async () => {
  const app = await fixture();
  saveAgentSpec(app, { name: "helper", description: "日常答疑", prompt: "处理提问。" }, "user");
  await expect(() => saveRule(app, { ...rule, actions: [{ type: "guest", spec: "helper" }] })).rejects.toThrow(/guest 段/);
  expect(actionSchema.parse({ type: "agent" })).toMatchObject({ reply: "none" });
  expect(actionSchema.parse({ type: "agent", handover: true })).toMatchObject({ reply: "draft" });
  expect(actionSchema.parse({ type: "agent", handover: { thread: "continue" } })).toMatchObject({ reply: "draft" });
  expect(actionSchema.parse({ type: "agent", handover: { thread: "new" }, reply: "auto" })).toMatchObject({ reply: "auto" });
});

it("访客直接提问只选第一份命中档案，其他动作不执行，采集到同一条消息也让开", async () => {
  const app = await fixture();
  const ordinary = await saveRule(app, { ...rule, conditions: { field: "sender.kind", op: "equals", value: "user" }, actions: [{ type: "notify" }] });
  const first = await saveRule(app, { ...rule, actions: [{ type: "notify" }, guest] });
  const second = await saveRule(app, rule);
  const e = question("om_1");
  await markAddressed(app, e.key);
  expect(await selectGuestRule(app, e)).toEqual({ spec: guest.spec, ruleId: first.id });
  await dispatchRuleEvent(app, { ...e, via: "capture" });
  expect(await listFirings(app, ordinary.id)).toEqual([]);
  expect(await listFirings(app, first.id)).toMatchObject([{ results: [{ action: "guest", ok: true, detail: expect.stringContaining(guest.spec) }] }]);
  expect(await listFirings(app, second.id)).toEqual([]);
  const audits = (await auditLog(app)).filter(a => a.action === "rule.guest");
  expect(audits).toMatchObject([{ target: first.id, detail: { guestSpec: guest.spec, messageId: "om_1" } }]);
  expect(JSON.stringify(audits)).not.toContain(e.message!.text);

  const talk = question("om_talk");
  talk.message!.mentionsBot = false;
  expect(await selectGuestRule(app, talk)).toBeUndefined();
  await dispatchRuleEvent(app, talk);
  expect(await listFirings(app, ordinary.id)).toMatchObject([{ eventKey: talk.key }]);
  expect((await listFirings(app, first.id))[0].results.map(a => a.action)).toEqual(["notify"]);
  expect(await listFirings(app, second.id)).toEqual([]);
});

it("访客判断用规则原来的模型和每小时次数，普通消息不花访客规则的次数", async () => {
  const app = await fixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  const ask = vi.spyOn(oneshot, "askModel").mockResolvedValue(JSON.stringify({ match: true, reason: "是答疑群" }));
  const ai = await saveRule(app, { ...rule, judge: "ai", judgeWith: "general", conditions: null });
  const talk = question("om_talk");
  talk.message!.mentionsBot = false;
  await dispatchRuleEvent(app, talk);
  expect(ask).not.toHaveBeenCalled();
  for (let i = 0; i < 60; i++) expect((await selectGuestRule(app, question(`om_${i}`)))?.ruleId).toBe(ai.id);
  expect(await selectGuestRule(app, question("om_limit"))).toBeUndefined();
  expect(ask).toHaveBeenCalledTimes(60);
  expect(ask.mock.calls[0][2]).toMatchObject({ task: "rule-judge", userId: "owner" });
});

it("采集先看到机器人会回答的访客提问时，普通动作让开，混合规则留给机器人选档案", async () => {
  const app = await fixture();
  const ordinary = await saveRule(app, { ...rule, conditions: { field: "sender.kind", op: "equals", value: "user" }, actions: [{ type: "notify" }] });
  const mixed = await saveRule(app, { ...rule, actions: [guest, { type: "notify" }] });
  const e = question("om_first");
  await dispatchRuleEvent(app, { ...e, via: "capture", message: { ...e.message!, botWillAnswer: true } });
  await dispatchRuleEvent(app, question("om_direct"));
  expect(await listFirings(app, ordinary.id)).toEqual([]);
  expect(await listFirings(app, mixed.id)).toEqual([]);
  await markAddressed(app, e.key);
  expect(await selectGuestRule(app, e)).toEqual({ spec: guest.spec, ruleId: mixed.id });
  const member = question("om_member");
  await dispatchRuleEvent(app, { ...member, via: "capture", sender: { ...member.sender!, guest: false },
    message: { ...member.message!, botWillAnswer: true } });
  expect(await listFirings(app, ordinary.id)).toMatchObject([{ eventKey: member.key }]);
});

it("群里人数未知时取反仍未知，已知的 0 与 1 可以比较，其他字段保持旧语义", async () => {
  const e = question("om_1");
  const hasUser: Condition = { field: "chat.users", op: "gte", value: "1" };
  const visitor: Condition = { field: "sender.guest", op: "is", value: true };
  expect(await evaluate(hasUser, eventReader(e))).toBe(true);
  e.chat!.users = 0;
  expect(await evaluate({ not: hasUser }, eventReader(e))).toBe(true);
  delete e.chat!.users;
  const read = eventReader(e);
  expect(await evaluate(hasUser, read)).toBe(false);
  expect(await evaluate({ not: { all: [visitor, hasUser] } }, read)).toBe(false);
  expect(await evaluate({ not: { any: [hasUser, { not: visitor }] } }, read)).toBe(false);
  expect(await evaluate({ any: [hasUser, visitor] }, read)).toBe(true);
  expect(await evaluate({ not: { all: [hasUser, { not: visitor }] } }, read)).toBe(true);
  expect(await evaluate({ not: { field: "sender.email", op: "contains", value: "@" } }, read)).toBe(true);
});

it("试运行把成员与访客都保留为 user，群里人数包含本人", async () => {
  const app = await testApp();
  apps.push(app);
  const user = await createUser(app, { id: "reader", name: "小林" });
  await linkIdentity(app, user.id, "lark", "ou_reader");
  for (const id of ["owner", user.id])
    await run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values(?,?,?)", "oc_project", id, new Date().toISOString());
  const row = { message_id: "om_1", chat_id: "oc_project", thread_id: null, sender_name: "小王", sender_kind: "user", sender_id: "ou_guest",
    msg_type: "text", content: "项目进度", create_ms: Date.now(), mentions: "[]" };
  expect(await eventFromRow(app, row)).toMatchObject({ chat: { users: 2 }, sender: { kind: "user", guest: true } });
  expect((await eventFromRow(app, { ...row, sender_id: "ou_reader" })).sender).toMatchObject({ kind: "user", guest: false });
  expect((await eventFromRow(app, { ...row, sender_kind: "owner" })).sender).toMatchObject({ kind: "owner", guest: false });
  expect((await eventFromRow(app, { ...row, sender_kind: "app" })).sender).toMatchObject({ kind: "bot", guest: false });
});

it("进群规则能按新成员的类型和姓名匹配，原有新群规则不触发", async () => {
  const app = await testApp();
  apps.push(app);
  const input: RuleInput = { name: "进群提醒", description: "小林进群时通知我", enabled: true,
    trigger: { event: "member-added" }, actions: [{ type: "notify" }] };
  const everyone = await saveRule(app, input);
  const member = await saveRule(app, { ...input, conditions: { all: [
    { field: "chat.event", op: "equals", value: "member-added" },
    { field: "member.kind", op: "equals", value: "user" },
    { field: "member.name", op: "equals", value: "小林" },
  ] } });
  const other = await saveRule(app, { ...input, trigger: { event: "chat-new" }, conditions: { field: "chat.kind", op: "equals", value: "group" } });
  for (const kind of ["guest", "user", "owner"] as const) {
    await dispatchRuleEvent(app, { kind: "member-added", key: `joined:${kind}`, via: "bot", at: new Date().toISOString(),
      chat: { id: "oc_project", name: "项目 A 答疑", kind: "group", event: "member-added" }, member: { kind, name: "小林" } });
  }
  expect(await listFirings(app, everyone.id)).toHaveLength(3);
  expect(await listFirings(app, member.id)).toMatchObject([{ eventKey: "joined:user", summary: expect.stringContaining("小林") }]);
  expect(await listFirings(app, other.id)).toEqual([]);
});
