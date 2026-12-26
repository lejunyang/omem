import { afterEach, beforeEach, expect, it } from "vitest";
import { createRun, getRun, listRuns, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { claimSteering } from "../../../src/loops/chat/steer.ts";
import { threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setOwnerInChatForTests } from "../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { routeWatchedMessages } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { deliverRequestedLooks, escalate, settle } from "../../../src/loops/intake/listen-first-look.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { run } from "../../../src/core/db.ts";
import { handlingOf } from "../../../src/kernel/runs/handling.ts";
import { OWNER } from "../../../src/core/users.ts";
import { now } from "../../../src/core/util.ts";
import { runActions } from "../../../src/loops/rules/actions.ts";
import { earlierLooksContext, evidenceLines, splitFirstLookText } from "../../../src/kernel/agent/first-look/first-look-material.ts";
import { deliverDeep, deliverFirst, type FirstLookInput, type Outcome } from "../../../src/kernel/agent/first-look/first-look.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import { saveSituation } from "../../../src/loops/situations/settings.ts";
import { startSituation } from "../../../src/loops/situations/instances.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const sent: { op: string; content: string }[] = [];
const chat = { id: "oc_export", name: "项目 A", kind: "group" } as const;
const outcome: Outcome = { outcome: "answered", text: "导出用了旧模板。", evidence: "任务页记录", next: "核对模板版本", reason: "已查任务记录", by: "model" };

beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).ownerOpenId = "ou_owner";
  sent.length = 0;
  const send = (op: string) => async (args: unknown) => {
    sent.push({ op, content: JSON.stringify(args) });
    return { code: 0, data: { message_id: `om_card_${sent.length}` } };
  };
  setLarkClient({ request: send("ephemeral"), im: { message: { create: send("dm"), reply: send("reply"), patch: send("patch") } } } as never);
  setOwnerInChatForTests(chat.id, true);
});

afterEach(() => {
  setLarkClient(null);
  app.db.close();
});

const click = (messageId: string, action: string, who = "ou_owner") => handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: messageId }, action: { value: { action } } });
const submit = (messageId: string, direction: string, who = "ou_owner") => handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: messageId }, action: { name: "submit", form_value: { direction } } });

async function ruleLook(firstTo: "dm" | "ephemeral" | "chat", first: Outcome) {
  const rule = await saveRule(app, { name: "核对导出", description: "导出失败先核对", enabled: true, trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "导出" }, judge: "code", actions: [{ type: "agent", spec: "assistant", reply: "auto", firstLook: true, firstTo }] } as never, "user", OWNER);
  const event: RuleEvent = { key: "lark:om_export", kind: "message", at: now(), via: "bot", chat, sender: { name: "小王", kind: "user" }, message: { id: "om_export", text: "导出失败", type: "text", mentionsOwner: false, mentionsBot: false } };
  const [queued] = await runActions(app, rule, event, "");
  const look = await getRun(app, queued.runId!);
  const input = look.input as unknown as FirstLookInput;
  const delivered = await deliverFirst(app, look, input, input.messages, first);
  await setRunOutput(app, look.id, { delivered, firstLookResult: first, outcome: first.outcome });
  await run(app.db, "update runs set status = 'done' where id = ?", look.id);
  return { look, delivered };
}

it("私聊卡片只让本人交接一次，旧预查没有全文时链接运行", async () => {
  const { look, delivered } = await ruleLook("dm", outcome);
  await run(app.db, "update runs set input = json_set(input, '$.probes', json('[\"old-probe\"]')) where id = ?", look.id);
  expect(sent[0].content).toContain("接着查");
  expect((await click(delivered.messageId!, "continue", "ou_other")).toast.type).toBe("error");
  const attempts = await Promise.all([click(delivered.messageId!, "continue"), click(delivered.messageId!, "continue")]);
  const accepted = attempts.filter((attempt) => attempt.toast.content === "已交给深查");
  expect(accepted).toHaveLength(1);
  expect(JSON.stringify(accepted[0].card)).toContain("不用查了");
  expect(JSON.stringify(accepted[0].card)).not.toContain('"action":"continue"');
  const [deep] = await listRuns(app, { parentId: look.id, kind: "agent" });
  expect(await listRuns(app, { parentId: look.id, kind: "agent" })).toHaveLength(1);
  for (const part of ["本人要求接着查", outcome.text, outcome.evidence!, outcome.next!, outcome.reason!, `预查结果见帮你回复运行 ${look.id}`]) expect(deep.input.task).toContain(part);
  expect((await handlingOf(app, "om_export")).map((entry) => entry.decision)).toEqual(["drafted", "handed"]);
  expect((await click(delivered.messageId!, "stop")).toast.content).toBe("已停下深查");
  expect((await getRun(app, deep.id)).status).toBe("cancelled");
});

it.each([
  ["旧做法等提高上限后接着查", "legacy"],
  ["共用阶梯到上限仍可接着查", "shared"],
] as const)("%s，关注被拿空的批次另起，结论只回个人卡片", async (_, ladder) => {
  app.config.firstLook.ladder = ladder;
  const context = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A", chats: [chat.id], knobs: { listen: "all", reply: "none", firstLook: true, firstTo: "ephemeral", perDay: 1 } });
  await routeWatchedMessages(app, chat.id, chat.name, [{ id: "om_export", time: String(Date.now()), sender: "小王", text: "导出失败" }]);
  const [look] = await listRuns(app, { kind: "first-look" });
  const [oldBatch] = await listRuns(app, { kind: "ask" });
  const input = look.input as unknown as FirstLookInput;
  const delivered = await deliverFirst(app, look, input, input.messages, outcome);
  await settle(app, look, input, input.messages, outcome, delivered, []);
  await setRunOutput(app, look.id, { delivered, firstLookResult: outcome, outcome: outcome.outcome });
  await run(app.db, "update runs set status = 'done' where id = ?", look.id);
  expect((await getRun(app, oldBatch.id)).status).toBe("cancelled");
  const active = await createRun(app, { userId: "owner", kind: "ask", title: "正在处理的一批", lane: context.conversationId, input: { conversationId: context.conversationId } });
  await run(app.db, "update runs set status = 'running' where id = ?", active.id);
  if (ladder === "legacy") {
    expect((await click(delivered.messageId!, "continue")).toast.content).toContain("这个关注每天的上限");
    await saveContext(app, { id: context.id, kind: "place", knobs: { perDay: 2 } });
  }
  expect((await click(delivered.messageId!, "continue")).toast.content).toBe("已交给深查");
  const deepId = ((await getRun(app, look.id)).output.deep as { runId: string }).runId;
  expect(deepId).not.toBe(oldBatch.id);
  const batch = await getRun(app, deepId);
  const messages = (await threadMessages(app, context.conversationId!)).filter((message) => (batch.input.messageIds as string[]).includes(message.id));
  expect(messages[0].text).toContain("本人要求接着查");
  expect(messages[0].text).toContain(outcome.text);
  expect(messages[0].text).toContain(outcome.evidence);
  expect(await claimSteering(app, active.id)).toBeNull();
  await deliverRequestedLooks(app, batch, messages, "已核对：模板需要更新。");
  expect(sent.map((entry) => entry.op)).toEqual(["ephemeral", "ephemeral"]);
  expect(sent.at(-1)!.content).toContain("深查结论");
  expect(sent.at(-1)!.content).not.toContain("发给大家");
});

it("关注自己接着查的，查完把结论补到本人的卡片；这一批自己发过话的只收卡片", async () => {
  const context = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A", chats: [chat.id], knobs: { listen: "all", reply: "none", firstLook: true, firstTo: "ephemeral", perDay: 5 } });
  const still: Outcome = { ...outcome, outcome: "escalate", text: "还要看导出日志，我继续核。" };
  for (const [i, spoke] of [false, true].entries()) {
    sent.length = 0;
    await routeWatchedMessages(app, chat.id, chat.name, [{ id: `om_export_${i}`, time: String(Date.now()), sender: "小王", text: "导出失败" }]);
    const look = (await listRuns(app, { kind: "first-look" })).find((r) => (r.input as unknown as FirstLookInput).messages.some((m) => m.id === `om_export_${i}`))!;
    const input = look.input as unknown as FirstLookInput;
    const delivered = await deliverFirst(app, look, input, input.messages, still);
    const deep = await escalate(app, look, input, input.messages, delivered, [], { outcome: still, results: [] });
    await setRunOutput(app, look.id, { delivered, firstLookResult: still, outcome: still.outcome, deep: { runId: deep.runId } });
    await run(app.db, "update runs set status = 'done' where id = ?", look.id);
    const batch = await getRun(app, deep.runId!);
    const messages = (await threadMessages(app, context.conversationId!)).filter((message) => (batch.input.messageIds as string[]).includes(message.id));
    if (spoke) await run(app.db, "insert into lark_sent(message_id, chat_id, run_id, purpose, at) values (?, ?, ?, 'answer', ?)", "om_batch_reply", chat.id, batch.id, now());
    await deliverRequestedLooks(app, batch, messages, "导出模板过期，已查到日志。");
    expect(sent.map((entry) => entry.op)).toEqual(spoke ? ["ephemeral"] : ["ephemeral", "ephemeral"]);
    if (!spoke) expect(sent.at(-1)!.content).toContain("导出模板过期");
    expect((await getRun(app, look.id)).output.deepDelivered).toMatchObject({ runId: batch.id, quiet: spoke });
  }
});

it("卡片上写方向接着查；正在查时补充给它，它没读到就带着方向再查一轮", async () => {
  const { look, delivered } = await ruleLook("ephemeral", { ...outcome, outcome: "escalate" });
  expect(sent[0].content).toContain("补充给它");
  // The helper does not start the deep run escalate would: an empty box starts it.
  expect((await submit(delivered.messageId!, "")).toast.content).toBe("已交给深查");
  const [first] = await listRuns(app, { parentId: look.id, kind: "agent" });
  expect((await submit(delivered.messageId!, "")).toast.type).toBe("error");
  const steered = await submit(delivered.messageId!, "查菜单接口的回包");
  expect(steered.toast.content).toBe("已补充给正在查的这一轮");
  expect(JSON.stringify(steered.card)).toContain("补充了方向：查菜单接口的回包");
  expect(await listRuns(app, { parentId: look.id, kind: "agent" })).toHaveLength(1);
  // It ended without reading the words: the next round starts with them and what it found.
  await run(app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ answer: "模板版本对得上。" }), first.id);
  await deliverDeep(app, await getRun(app, first.id), "模板版本对得上。");
  const rounds = await listRuns(app, { parentId: look.id, kind: "agent" });
  expect(rounds).toHaveLength(2);
  const next = rounds.find((r) => r.id !== first.id)!;
  for (const part of ["查菜单接口的回包", "上一轮接着查", "模板版本对得上。", outcome.evidence!]) expect(next.input.task).toContain(part);
  expect(sent.at(-1)!.content).toContain("深查结论");
  expect(sent.at(-1)!.content).toContain("接着查");
});

it("答完的卡片写了方向，深查任务照这个方向", async () => {
  const { look, delivered } = await ruleLook("dm", outcome);
  const r = await submit(delivered.messageId!, "只看 12 月以后的导出");
  expect(r.toast.content).toBe("已交给深查");
  const [deep] = await listRuns(app, { parentId: look.id, kind: "agent" });
  expect(deep.input.task).toContain("在卡片上写了要查的方向：\n只看 12 月以后的导出");
  expect(JSON.stringify(r.card)).toContain("让接着查：只看 12 月以后的导出");
});

it("有人在同一件事上 @ 机器人时带上帮你回复查到的，只给这件事的主人", async () => {
  const { look } = await ruleLook("ephemeral", outcome);
  const block = await earlierLooksContext(app, chat.id, ["om_other", "om_export"], OWNER);
  expect(block).toContain("这件事之前已经查过的");
  expect(block).toContain(outcome.text);
  expect(block).toContain(look.id);
  expect(await earlierLooksContext(app, chat.id, ["om_export"], "u_member")).toBe("");
  expect(await earlierLooksContext(app, "oc_elsewhere", ["om_export"], OWNER)).toBe("");
});

it("卡片只折叠能断句的长段，分享只发回复", async () => {
  const more = "先去任务页核对导出记录。".repeat(14);
  const text = `导出暂时不可用；${more}`;
  expect(splitFirstLookText(text)).toEqual({ lead: "导出暂时不可用；", more });
  for (const original of [`导出暂时不可用。\n- ${more}`, `- ${more}`, "长".repeat(121), "短。还有一句"]) expect(splitFirstLookText(original)).toEqual({ lead: original });
  const { delivered } = await ruleLook("ephemeral", { ...outcome, text });
  expect(sent[0].content).toContain("collapsible_panel");
  expect(sent[0].content).toContain("展开");
  expect((await click(delivered.messageId!, "share")).toast.content).toBe("已发到群里");
  expect(sent.at(-1)!.content).toContain(text);
  expect(sent.at(-1)!.content).not.toContain(outcome.evidence);
  expect(sent.at(-1)!.content).not.toContain("依据");
});

it("背景和依据紧跟触发的消息，长段拆成一行一条", async () => {
  const evidence = "案例页写明要用主体超管操作。手机号只是登录凭证；权限看账号在主体下的角色。缺 11:21 之前的对话，还不知道说的是哪个账号，需要往前读几条消息，确认那个手机号登录的是哪个账号、从哪个入口进的详情页。";
  expect(evidenceLines(evidence).split("\n")).toHaveLength(4);
  expect(evidenceLines("短依据。两句")).toBe("短依据。两句");
  await ruleLook("ephemeral", { ...outcome, evidence });
  const card = sent[0].content;
  expect(card.indexOf("小王")).toBeLessThan(card.indexOf("背景和依据"));
  expect(card.indexOf("背景和依据")).toBeLessThan(card.indexOf(outcome.text));
  expect(card).toContain("- 案例页写明要用主体超管操作。");
});

it("在群里公开答复或情境照常跟进时没有接着查", async () => {
  const { delivered } = await ruleLook("chat", outcome);
  expect(delivered.interactionId).toBeNull();
  expect(sent[0].content).not.toContain("接着查");
  const look = await createRun(app, { userId: "owner", kind: "first-look", title: "情境帮你回复" });
  // A real round of a follow-up rule (deliverFirst reads its settings: a shadow one sends nothing).
  const c = (await saveSituation(app, OWNER, { name: "项目 A 演练", note: "演练", rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "演练" } }, knobs: { batchMinutes: 0 } })).context;
  const { instance } = await startSituation(app, OWNER, c.id, "演练开始");
  const input: FirstLookInput = { source: "situation", userId: OWNER, messages: [], brief: "", probes: [], to: "dm", direct: false, situation: { instanceId: instance.id, contextId: c.id, name: "项目 A 演练", text: "演练开始", event: {} } };
  await deliverFirst(app, look, input, [], outcome);
  expect(sent.at(-1)!.content).toContain("照常跟进");
  expect(sent.at(-1)!.content).not.toContain("接着查");
});
