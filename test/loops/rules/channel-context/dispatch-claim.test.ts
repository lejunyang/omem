import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchLarkMessages } from "../../../../src/adapters/channels/lark/messages/dispatch.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { cancelRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import * as scenes from "../../../../src/kernel/asks/decision-log.ts";
import { listNotifications } from "../../../../src/kernel/asks/notify.ts";
import type { ChannelEvent } from "../../../../src/kernel/channels/events.ts";
import { claimMessage, messageClaims } from "../../../../src/kernel/runs/handling.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { watchRunClaims } from "../../../../src/loops/intake/watch-trial.ts";
import { channelAction } from "../../../../src/loops/rules/actions.ts";
import { ruleContext, type RuleContextChannel } from "../../../../src/loops/rules/channel-points.ts";
import * as compile from "../../../../src/loops/rules/compile.ts";
import { setDiscussionForTests } from "../../../../src/loops/rules/context.ts";
import { fireAfterWait } from "../../../../src/loops/rules/engine.ts";
import { pollFastRules } from "../../../../src/loops/rules/fast.ts";
import { listFirings, saveRule } from "../../../../src/loops/rules/store.ts";
import { listSituations } from "../../../../src/loops/situations/instances.ts";
import { saveSituation } from "../../../../src/loops/situations/settings.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const chat = { id: "oc_project", name: "项目 A", kind: "group" as const };
const sender = { id: "ou_wang", name: "小王", kind: "user" as const };
const conditions = { field: "message.text", op: "contains", value: "验收" } as const;
const agent = { type: "agent", spec: "assistant", reply: "auto" } as const;
const rule = { name: "查验收时间", description: "通知群里验收时间", enabled: true, conditions, actions: [agent] };
const owner = "ou_owner";

describe.each(["legacy", "shared"] as const)("single 认领，%s 阶梯", ladder => {
beforeEach(async () => {
  app = await testApp();
  app.config.firstLook.ladder = ladder;
  testLarkConfig(app).replyClaim = "single";
  app.config.mentions.enabled = true;
  setDiscussionForTests(async () => []);
});
afterEach(() => {
  setDiscussionForTests(null);
  vi.restoreAllMocks();
  app.db.close();
});

function incoming(id: string, text: string): ChannelEvent {
  return { kind: "message", via: "capture", chat, sender, at: new Date().toISOString(), key: `lark:${id}`,
    message: { id, text, type: "text", mentionsBot: false, mentionsOwner: true } };
}

async function fast(id: string) {
  const channel = ruleContext("lark") as Required<RuleContextChannel>;
  vi.spyOn(channel, "searchAvailable").mockResolvedValue(true);
  vi.spyOn(channel, "search").mockResolvedValue([incoming(id, "何时验收？")]);
  expect(await pollFastRules(app)).toBe(1);
}

async function capture(id: string, text = "何时验收？") {
  const event = incoming(id, text);
  const at = event.at;
  const judged = new Promise((heard) => { app.events.once("rules-judged", heard); });
  await dispatchLarkMessages(app, {
    route: "personal", chatId: chat.id, name: chat.name, kind: chat.kind, owner, userId: "owner",
    messages: [{ message_id: id, msg_type: "text", content: text, create_time: at, sender: { ...sender, sender_type: "user" }, mentions: [{ id: owner }] }],
    ruleEvents: async () => [event],
  });
  await judged;
  return event;
}

const claims = (messageId: string, entry: "watch" | "mention") => messageClaims(app, { channel: "lark", messageId, userId: "owner", entry });
const watch = () => saveContext(app, { userId: "owner", name: chat.name, chats: [chat.id], kind: "place", knobs: { reply: "draft" } });

it("原来等待中的规则挡不住关注批次，现在等完只交给规则的 Agent", async () => {
  await watch();
  const r = await saveRule(app, { ...rule, trigger: { event: "message", waitMinutes: 10 } });
  const e = await capture("om_wait");
  const batch = claims("om_wait", "watch");
  expect((await batch.delivery())?.actor).toBe("watch");
  expect(await batch.lease()).toMatchObject({ actor: "rule", status: "waiting" });
  expect(await batch.blocked()).toBe(true);
  expect(await listRuns(app, { kind: "agent" })).toHaveLength(0);
  expect(await listRuns(app, { kind: "rule-fire" })).toHaveLength(1);
  await fireAfterWait(app, r.id, e.key, e);
  expect(await listRuns(app, { kind: "agent" })).toMatchObject([{ input: { rule: { id: r.id } } }]);
  expect(await batch.blocked()).toBe(true);
});

it("原来认领到期就转给有人找你，现在规则起的运行还在排队就续着", async () => {
  await saveRule(app, rule);
  await capture("om_queued");
  const [job] = await listRuns(app, { kind: "agent" });
  expect(job.status).toBe("queued");
  const mention = claims("om_queued", "mention");
  const at = (await mention.lease())!.expiresAt;
  vi.spyOn(Date, "now").mockReturnValue(at + 60_000);
  expect(await mention.lease()).toMatchObject({ actor: "rule", status: "held" });
  expect((await mention.lease())!.expiresAt).toBeGreaterThan(at + 60_000);
  await cancelRun(app, job.id);
  vi.mocked(Date.now).mockReturnValue(at + 3600_000);
  expect((await mention.lease())?.actor).toBe("mention");
});

it("原来各条等待规则各自退让，现在一条被 unless 跳过，另一条判为不匹配后才交给关注", async () => {
  await watch();
  const model = vi.spyOn(compile, "aiJudge").mockResolvedValue({ match: false, reason: "略过" });
  const first = await saveRule(app, { ...rule, trigger: { event: "message", waitMinutes: 5, unless: ["answered"] } });
  const second = await saveRule(app, { ...rule, name: "再看验收", trigger: { event: "message", waitMinutes: 10 }, judge: "code+ai" });
  const e = await capture("om_wait_no");
  const batch = claims("om_wait_no", "watch");
  expect(model).not.toHaveBeenCalled();
  setDiscussionForTests(async () => [{ id: "om_answer", who: "小林", text: "我来答", at: Date.now(), kind: "user", topicId: null, parentId: "om_wait_no" }]);
  expect((await fireAfterWait(app, first.id, e.key, e)).summary).toContain("已经有人回复");
  expect(await batch.blocked()).toBe(true);
  await fireAfterWait(app, second.id, e.key, e);
  expect(model).toHaveBeenCalledTimes(1);
  expect((await batch.lease())?.actor).toBe("watch");
  expect(await batch.blocked()).toBe(false);
  expect(await listRuns(app, { kind: "agent" })).toHaveLength(0);
});

it("原来按点火记录判断动作失败，现在规则全失败就把认领交给下一入口", async () => {
  const r = await saveRule(app, { ...rule, actions: [{ ...agent, spec: "missing-profile" }] });
  await capture("om_failed");
  expect((await listFirings(app, r.id))[0].results).toMatchObject([{ action: "agent", ok: false }]);
  expect((await claims("om_failed", "mention").lease())?.actor).toBe("mention");
});

it("原来只通知的规则也会挤掉有人找你，现在通知动作不认领，未命中的答复规则也不认领", async () => {
  await saveRule(app, rule);
  await saveRule(app, { ...rule, conditions: { ...conditions, value: "明天" }, actions: [{ type: "notify" }] });
  await capture("om_notify", "明天几点开会？");
  expect((await claims("om_notify", "mention").lease())?.actor).toBe("mention");
  expect(await listNotifications(app, "owner")).toHaveLength(0);
});

it("原来快规则单独点火，现在采集认得它的等待，判为不匹配后交给关注", async () => {
  await watch();
  vi.spyOn(compile, "aiJudge").mockResolvedValue({ match: false, reason: "略过" });
  const r = await saveRule(app, { ...rule, judge: "code+ai", trigger: { event: "message", fast: true, waitMinutes: 5 } });
  await fast("om_fast");
  const batch = claims("om_fast", "watch");
  expect(await batch.lease()).toMatchObject({ actor: "rule", status: "waiting" });
  const e = await capture("om_fast");
  expect(await batch.blocked()).toBe(true);
  expect(await listRuns(app, { kind: "rule-fire" })).toHaveLength(1);
  await fireAfterWait(app, r.id, e.key, e);
  expect((await batch.lease())?.actor).toBe("watch");
});

it("原来快规则失败靠点火记录判断，现在先释放，采集才命中的另一条规则仍然接手", async () => {
  await saveRule(app, { ...rule, trigger: { event: "message", fast: true }, actions: [{ ...agent, spec: "missing-profile" }] });
  const ordinary = await saveRule(app, { ...rule, name: "普通规则" });
  await fast("om_fast_no");
  const mention = claims("om_fast_no", "mention");
  expect((await mention.lease())?.status).toBe("released");
  await capture("om_fast_no");
  expect((await mention.lease())?.actor).toBe("rule");
  expect(await listRuns(app, { kind: "agent" })).toMatchObject([{ input: { rule: { id: ordinary.id } } }]);
});

it("原来开启后续关注也算规则接手，现在照常开关注，本条仍交给有人找你", async () => {
  const begin = vi.spyOn(channelAction("watch"), "execute").mockResolvedValue(undefined);
  saveAgentSpec(app, { name: "project-helper", description: "项目 A", prompt: "跟进进度。" }, "user");
  await saveRule(app, { ...rule, actions: [{ type: "watch", spec: "project-helper" }] });
  await capture("om_after");
  expect(begin).toHaveBeenCalledOnce();
  expect((await claims("om_after", "mention").lease())?.actor).toBe("mention");
});

it("原来规则交给关注后只读批次记录，现在当场已答的消息仍可读，批次发卡时须让开", async () => {
  const c = await watch();
  const r = await saveRule(app, { ...rule, actions: [{ type: "context", context: c.id }] });
  await claimMessage(app, "owner", "om_context", { direct: true });
  await capture("om_context");
  expect((await listFirings(app, r.id))[0].results).toMatchObject([{ action: "context", ok: true }]);
  const [job] = await listRuns(app, { kind: "ask" });
  const [trigger] = await watchRunClaims(app, job, {});
  expect((await trigger.lease())?.actor).toBe("direct");
  expect(await trigger.blocked()).toBe(true);
});

it("原来只等持续跟进的帮你回复，现在跟进接手就让开，归属判为无关才交给有人找你", async () => {
  await saveSituation(app, "owner", { name: "验收", note: "核对日期", rule: { judge: "code", conditions } });
  await capture("om_first");
  expect(await listSituations(app, "owner")).toHaveLength(1);
  expect((await claims("om_first", "mention").lease())?.actor).toBe("situation");
  expect(await claims("om_first", "mention").blocked()).toBe(true);
  let held: string | undefined;
  const decide = vi.spyOn(scenes, "decideScene").mockImplementationOnce(async () => {
    held = (await claims("om_other", "mention").lease())?.actor;
    return { taken: "unrelated" } as never;
  });
  await capture("om_other");
  expect(decide).toHaveBeenCalledTimes(1);
  expect(held).toBe("situation");
  expect((await claims("om_other", "mention").lease())?.actor).toBe("mention");
});

it("原来同群另一个问题不唤醒持续跟进，现在也沿用原唤醒条件，没接手就交回", async () => {
  await saveSituation(app, "owner", { name: "验收", note: "核对日期", rule: { judge: "code", conditions }, knobs: { instanceKey: "chat" } });
  await capture("om_first");
  await capture("om_else", "明天几点开会？");
  expect((await claims("om_else", "mention").lease())?.actor).toBe("mention");
  expect(await listRuns(app, { kind: "ask" })).toHaveLength(1);
});
});
