import { afterEach, beforeEach, expect, it } from "vitest";
import { answeredDirectly, routeWatchedMessages } from "../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { queueMention } from "../../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { createUser } from "../../../../src/core/users.ts";
import { cancelRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { messageClaims, noteHandling } from "../../../../src/kernel/runs/handling.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { claimReply } from "../../../../src/loops/intake/watch-trial.ts";
import { mentionChannel } from "../../../../src/loops/mentions/channel.ts";
import { dispatchRuleEvent } from "../../../../src/loops/rules/engine.ts";
import { claimEvent, markAddressed, recordFiring, saveRule } from "../../../../src/loops/rules/store.ts";
import { saveSituation, situationRuleId } from "../../../../src/loops/situations/settings.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); });
afterEach(async () => {
  syncModules({});
  await app.events.emit("close");
  app.db.close();
});

const chat = { id: "oc_project", name: "项目 A", kind: "group" as const };
const query = { channel: "lark", messageId: "om_project", userId: "owner", entry: "mention", chatId: chat.id, since: new Date().toISOString() } as const;
const key = `lark:${query.messageId}`;
const conditions = { field: "message.text", op: "contains", value: "验收" } as const;
const message = { id: query.messageId, text: "何时验收？", sender: "小王", senderId: "ou_wang", topicId: null, quoted: null, ref: null, sourceId: null };
const watch = { userId: query.userId, kind: "place" as const, chats: [chat.id], name: chat.name };
const route = () => routeWatchedMessages(app, chat.id, chat.name, [{ id: message.id, text: message.text, sender: message.sender, time: new Date().toISOString() }]);
const dispatch = () => dispatchRuleEvent(app, {
  key, kind: "message", at: new Date().toISOString(), via: "test", chat,
  sender: { id: message.senderId, name: message.sender, kind: "user" },
  message: { id: message.id, text: message.text, type: "text", mentionsOwner: true, mentionsBot: false },
});

async function agentRule(waitMinutes: number) {
  return saveRule(app, {
    name: "验收时间", description: "查验收时间", enabled: true, trigger: { event: "message", waitMinutes }, conditions,
    actions: [{ type: "agent", spec: "assistant", task: "查验收时间", ownTopic: false, reply: "none" }],
  });
}

async function fire(ruleId: string, eventKey: string, ok: boolean) {
  await claimEvent(app, ruleId, eventKey);
  await recordFiring(app, { ruleId, eventKey, summary: message.text, judgedBy: "code", reason: "命中验收", results: [{ action: "agent", ok, detail: "" }] });
}

it("当场回答的 @bot 标记与关注收到的 direct 记录各自可查", async () => {
  expect(await messageClaims(app, query).holder()).toBeNull();
  expect(await answeredDirectly(app, chat.id, message.id)).toBe(false);
  await markAddressed(app, key);
  const rule = messageClaims(app, { ...query, entry: "rule" });
  expect(await rule.addressed()).toBe(true);
  expect(await rule.claimedByRule()).toBe(false);
  expect(await rule.delivery()).toBeNull();
  expect(await rule.yieldTo()).toMatchObject({ actor: "direct", decision: "taken" });
  await saveContext(app, watch);
  expect(await messageClaims(app, query).watched()).toBe(true);
  await answeredDirectly(app, chat.id, message.id);
  expect(await messageClaims(app, query).delivery()).toMatchObject({ actor: "direct", readOnly: false });
});

it.each([true, false])("规则交给 Agent，点火记录保留动作成败（成功为 %s）", async (ok) => {
  const rule = await agentRule(0);
  await fire(rule.id, key, ok);
  const claims = messageClaims(app, { ...query, entry: "watch" });
  expect(await claims.claimedByRule()).toBe(true);
  expect(await claims.rule()).toMatchObject({ ruleId: rule.id, key, firingId: expect.any(Number), waiting: false });
  if (ok) expect(await claims.yieldTo()).toMatchObject({ actor: "rule", decision: "handed", by: rule.id });
  else {
    expect((await claims.rule())?.failed).toBe(true);
    expect(await claims.holder()).toBeNull();
  }
});

it("有人找你也查跟话题和按群点火的规则，机器人只看原消息的认领", async () => {
  const rule = await agentRule(0);
  await fire(rule.id, `chat:${chat.id}`, true);
  expect((await messageClaims(app, query).rule())?.key).toBe(`chat:${chat.id}`);
  expect(await messageClaims(app, { ...query, since: "2999-01-01T00:00:00.000Z" }).rule()).toBeNull();
  await fire(rule.id, `follow:${key}`, true);
  expect((await messageClaims(app, query).rule())?.key).toBe(`follow:${key}`);
  expect(await messageClaims(app, { ...query, entry: "direct" }).claimedByRule()).toBe(false);
});

it("先有一条规则拟了草稿，后来的规则接手也不替换台账首条。现状如此，后续切片会改", async () => {
  await noteHandling(app, { event: message.id, actor: "rule", decision: "drafted", runId: "run_draft" });
  const rule = await agentRule(0);
  await fire(rule.id, key, true);
  const claims = messageClaims(app, { ...query, entry: "watch" });
  expect(await claims.holder()).toMatchObject({ actor: "rule", decision: "drafted", runId: "run_draft" });
  expect(await claims.yieldTo()).toBeNull();
  expect((await claims.rule())?.ruleId).toBe(rule.id);
  syncModules({ modules: { disabled: ["rules"] } });
  expect(await messageClaims(app, query).rule()).toBeNull();
  expect(await messageClaims(app, query).claimedByRule()).toBe(false);
  expect((await messageClaims(app, query).toldOwner())?.runId).toBe("run_draft");
});

it("现状 1，后续切片会改。规则还在等，关注批次照常回复", async () => {
  const rule = await agentRule(10);
  await dispatch();
  const claims = messageClaims(app, { ...query, entry: "watch" });
  expect(await claims.rule()).toMatchObject({ ruleId: rule.id, key, waiting: true });
  expect(await claims.holder()).toMatchObject({ actor: "rule", decision: "taken" });
  expect(await claims.yieldTo()).toBeNull();
});

it("现状 2，后续切片会改。规则已给本人看草稿，关注仍排帮你回复", async () => {
  const c = await saveContext(app, { ...watch, knobs: { firstLook: true, reply: "draft" } });
  await noteHandling(app, { event: message.id, actor: "rule", decision: "drafted", runId: "run_rule" });
  await route();
  const claims = messageClaims(app, { ...query, entry: "watch" });
  expect(await claims.toldOwner()).toMatchObject({ actor: "rule", decision: "drafted", runId: "run_rule" });
  expect(await claims.yieldTo()).toBeNull();
  expect(await claims.delivery()).toMatchObject({ actor: "watch", by: c.id, readOnly: false });
  expect(await listRuns(app, { kind: "first-look" })).toMatchObject([{ status: "queued", input: { source: "listen", messages: [{ id: message.id }] } }]);
});

it("现状 3，后续切片会改。持续跟进接手，有人找你只等该轮的帮你回复", async () => {
  const { context } = await saveSituation(app, query.userId, {
    name: "验收", note: "核对时间", rule: { judge: "code", conditions }, knobs: { firstLook: true, instanceKey: "chat" },
  });
  await dispatch();
  const [look] = await listRuns(app, { kind: "first-look" });
  const claims = messageClaims(app, query);
  expect(await claims.situation()).toMatchObject({ actor: "situation", instanceId: expect.any(String), runId: look.id });
  expect(await claims.holder()).toMatchObject({ actor: "rule", decision: "handed", by: situationRuleId(context.id) });
  expect(await claims.claimedByRule()).toBe(false);
  expect(await claims.rule()).toBeNull();
  syncModules({ modules: { disabled: ["situations"] } });
  expect((await messageClaims(app, query).situation())?.runId).toBe(look.id);
  expect(await messageClaims(app, { ...query, messageId: "om_other" }).situation()).toBeNull();
  syncModules({});
  await cancelRun(app, look.id);
  const after = messageClaims(app, query);
  expect(await after.situation()).toMatchObject({ actor: "situation", runId: null });
  expect(await after.toldOwner()).toBeNull();
  expect(await mentionChannel("lark").takenElsewhere(app, "owner", chat.id, { ...message, atMs: Date.now() })).toBe(false);
});

it("现状 4，后续切片会改。只读关注收到消息，有人找你仍会接手", async () => {
  const c = await saveContext(app, { ...watch, knobs: { reply: "none" } });
  await route();
  const claims = messageClaims(app, query);
  expect(await claims.delivery()).toMatchObject({ actor: "watch", by: c.id, readOnly: true });
  expect(await claims.replyContext()).toBeNull();
  expect(await claims.holder()).toBeNull();
  expect(await mentionChannel("lark").takenElsewhere(app, "owner", chat.id, { ...message, atMs: Date.now() })).toBe(false);
  app.config.mentions.enabled = true;
  await queueMention(app, chat, [{ message_id: message.id, msg_type: "text", content: message.text, create_time: String(Date.now()),
    sender: { id: message.senderId, sender_type: "user" }, mentions: [{ id: "ou_owner" }] }], "ou_owner");
  expect(await messageClaims(app, query).holder()).toMatchObject({ actor: "mention", decision: "taken" });
});

it("能回复的群关注按人查询，关闭关注后仍能读到已答和草稿记录", async () => {
  const member = await createUser(app, { id: "member", name: "小林" });
  const c = await saveContext(app, { ...watch, knobs: { reply: "draft" } });
  expect(await messageClaims(app, query).replyContext()).toBe(c.id);
  expect(await messageClaims(app, { ...query, userId: member.id }).replyContext()).toBeNull();
  await route();
  expect(await messageClaims(app, query).holder()).toMatchObject({ actor: "watch", by: c.id, decision: "taken" });
  await claimReply(app, c, message.id);
  await noteHandling(app, { event: "om_reply", actor: "watch", decision: "replied", by: c.id });
  syncModules({ modules: { disabled: ["intake"] } });
  expect(await messageClaims(app, query).replyContext()).toBeNull();
  expect(await messageClaims(app, query).toldOwner()).toMatchObject({ actor: "watch", decision: "drafted", by: c.id });
  expect(await messageClaims(app, { ...query, messageId: "om_reply" }).toldOwner()).toMatchObject({ actor: "watch", decision: "replied", by: c.id });
});
