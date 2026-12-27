import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs, { readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { askModel } from "../../../src/kernel/agent/backends/oneshot.ts";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { onLarkReaction, recordLarkSent } from "../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { larkAskParts } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { interactionForMessage, setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { configPath, loadConfig, saveConfig } from "../../../src/core/config.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { listNotifications, notify, setNotificationCard } from "../../../src/kernel/asks/notify.ts";
import { handleNegativeNotification } from "../../../src/kernel/asks/notify-reactions.ts";
import { listIgnoreRules } from "../../../src/kernel/asks/notify-lessons.ts";
import { mentionChannel, type MentionMessage } from "../../../src/loops/mentions/channel.ts";
import { noteAsk, noteDecision, noteDraft, noteHandling, noteOwnerAnswered } from "../../../src/loops/mentions/reply-learn.ts";
import { afterRefusal, draftStreak, endReplyRest, refusalStreak, REST_AFTER, REST_DAYS, replyRest, replyRests, suggestReplyPromotion } from "../../../src/loops/mentions/reply-ladder.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

vi.mock("../../../src/kernel/agent/backends/oneshot.ts", async (original) => ({ ...await original<typeof import("../../../src/kernel/agent/backends/oneshot.ts")>(), askModel: vi.fn() }));

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); vi.mocked(askModel).mockReset().mockResolvedValue(JSON.stringify({ rule: "项目 A 群的日常播报不再提醒" })); });
afterEach(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });

const msg = (id: string, text: string): MentionMessage => ({ id, sender: "小王", senderId: "ou_wang", atMs: Date.now(), text, topicId: null, quoted: null, sourceId: null, ref: null });
let seq = 0;
/** One draft for this kind of chat and what the owner did with it, `minutesAgo` ago. */
async function drafted(kind: "p2p" | "group", decision: "sent" | "edited" | "dropped", minutesAgo: number) {
  const n = ++seq;
  const chat = kind === "p2p" ? { chatId: "oc_wang", chatName: "小王", chatKind: kind, topicId: null } : { chatId: "oc_a", chatName: "项目 A 群", chatKind: kind, topicId: null };
  await noteAsk(app, "owner", `m${n}`, mentionChannel("lark"), chat, [msg(`om_${n}`, "灰度什么时候开始？")]);
  await noteHandling(app, `m${n}`, `h${n}`, "问灰度时间");
  await noteDraft(app, `h${n}`, "12-08 开始，先 5%");
  await noteDecision(app, `h${n}`, decision, decision === "dropped" ? null : decision === "sent" ? "12-08 开始，先 5%" : "下周一", decision === "dropped" ? "no-need" : null);
  await run(app.db, "update reply_samples set decided_at = ? where handle_run = ?", new Date(Date.now() - minutesAgo * 60_000).toISOString(), `h${n}`);
}
const mode = (kind: "p2p" | "group") => app.config.mentions.reply.lark[kind];

it("counts the drafts sent as they were, per kind of chat, back to the first one changed or not sent", async () => {
  await drafted("p2p", "sent", 50);
  await drafted("p2p", "edited", 40);
  await drafted("p2p", "sent", 30);
  await drafted("group", "dropped", 25);
  await drafted("p2p", "sent", 20);
  await drafted("group", "sent", 10);
  expect(await draftStreak(app, "owner", "lark", "p2p")).toBe(2);
  expect(await draftStreak(app, "owner", "lark", "group")).toBe(1);
});

it("asks once, after enough drafts in a row sent unchanged, whether such replies may go out by themselves; only the owner's yes changes the setting", async () => {
  app.config.mentions.reply.lark.p2p = "draft";
  app.config.mentions.reply.promoteAfter = 3;
  await drafted("p2p", "sent", 30);
  await drafted("p2p", "sent", 20);
  expect(await suggestReplyPromotion(app, "owner", "lark", "p2p")).toBeNull();
  await drafted("p2p", "sent", 10);
  // Group chats have their own count and their own setting.
  expect(await suggestReplyPromotion(app, "owner", "lark", "group")).toBeNull();
  const q = (await suggestReplyPromotion(app, "owner", "lark", "p2p"))!;
  // The question reaches the owner as a notification (no chat to put it in) a moment later.
  await vi.waitFor(async () => expect((await listNotifications(app, "owner")).map((n) => n.title)).toContain("有问题等你回答"));
  expect(q.question).toContain("最近 3 次给私聊里找你的人拟的回复，你都原样发了");
  expect(q.options.map((o) => o.label)).toEqual(["直接发，发完告诉我", "继续先给我看"]);
  // Not asked again within the month.
  expect(await suggestReplyPromotion(app, "owner", "lark", "p2p")).toBeNull();
  await answerAsk(app, q.id, { choice: 0, by: "owner" });
  expect(mode("p2p")).toBe("auto");
  expect(mode("group")).toBe("off");
  // Saved, not only in memory; and on record.
  expect(loadConfig(app.home).mentions.reply.lark.p2p).toBe("auto");
  expect((await getAsk(app, q.id)).result).toContain("设置 → 代你回复 → 有人找你");
  expect((await one<{ n: number }>(app.db, "select count(*) n from audit_events where action = 'mention-reply.promote'"))?.n).toBe(1);
});

it("本人确认自动回复遇到设置冲突或写入失败，仍按草稿处理，原卡重试只升一次", async ({ onTestFinished }) => {
  const owner = "ou_owner", message = "om_promote";
  Object.assign(testLarkConfig(app), { appId: "cli_test", ownerOpenId: owner });
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  app.config.mentions.reply = { promoteAfter: 1, lark: { ...app.config.mentions.reply.lark, p2p: "draft", p2pVia: "signed" } };
  await saveConfig(app.config, app.home);
  const path = configPath(app.home), saved = readFileSync(path, "utf8");
  const create = vi.fn(async () => ({ code: 0, data: { message_id: message } }));
  const patch = vi.fn(async () => ({ code: 0, data: {} }));
  setLarkClient({ im: { message: { create, patch } } });
  const parts = larkAskParts(app, () => owner);
  const unregister = registerChannel(app, larkChannelInstance(app, "main", { ...parts, notice: false }));
  onTestFinished(() => { unregister(); parts.unregister(); setLarkClient(null); });
  await drafted("p2p", "sent", 1);
  const q = (await suggestReplyPromotion(app, "owner", "lark", "p2p"))!;
  const card = () => interactionForMessage(app, message);
  await expect.poll(card).toMatchObject({ status: "open", payload: { askId: q.id } });
  const click = () => handleCardAction(app, { open_message_id: message, operator: { open_id: owner }, action: { name: "opt_0" } });
  const audits = async () => (await one<{ n: number }>(app.db, "select count(*) n from audit_events where action = 'mention-reply.promote'"))!.n;
  const pending = async () => {
    expect(mode("p2p")).toBe("draft");
    expect(await getAsk(app, q.id)).toMatchObject({ status: "pending", consumed: false, answeredBy: null });
    expect(await card()).toMatchObject({ status: "open" });
    expect(await audits()).toBe(0);
    expect(patch).not.toHaveBeenCalled();
  };

  writeFileSync(path, "{");
  await expect(answerAsk(app, q.id, { choice: 0, by: "owner" })).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(path, "utf8")).toBe("{");
  await pending();
  writeFileSync(path, saved);

  const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("配置写入失败"); });
  syncBuiltinESMExports();
  try {
    expect((await click()).toast).toMatchObject({ type: "error", content: "配置写入失败" });
  } finally { rename.mockRestore(); syncBuiltinESMExports(); }
  expect(readFileSync(path, "utf8")).toBe(saved);
  await pending();

  await Promise.all([click(), click()]);
  await expect.poll(card).toMatchObject({ status: "done" });
  expect(await getAsk(app, q.id)).toMatchObject({ status: "answered", answeredBy: "owner", choice: 0 });
  expect(await audits()).toBe(1);
  expect(mode("p2p")).toBe("auto");
  expect(loadConfig(app.home).mentions.reply.lark).toMatchObject({ p2p: "auto", p2pVia: "signed" });
  expect(create).toHaveBeenCalledOnce();
  await expect.poll(() => patch.mock.calls.length).toBe(1);
  await expect.poll(async () => (await getAsk(app, q.id)).result).toContain("设置 → 代你回复 → 有人找你");
  expect(JSON.stringify(patch.mock.calls)).not.toContain("设置 → 代你回复 → 有人找你");
});

it("leaves the setting alone on a no, when asking is turned off, and when replies are not on drafts", async () => {
  app.config.mentions.reply.lark.group = "draft";
  app.config.mentions.reply.promoteAfter = 2;
  await drafted("group", "sent", 20);
  await drafted("group", "sent", 10);
  app.config.mentions.reply.promoteAfter = 0;
  expect(await suggestReplyPromotion(app, "owner", "lark", "group")).toBeNull();
  app.config.mentions.reply.promoteAfter = 2;
  app.config.mentions.reply.lark.group = "off";
  expect(await suggestReplyPromotion(app, "owner", "lark", "group")).toBeNull();
  app.config.mentions.reply.lark.group = "draft";
  const q = (await suggestReplyPromotion(app, "owner", "lark", "group"))!;
  // The question reaches the owner as a notification (no chat to put it in) a moment later.
  await vi.waitFor(async () => expect((await listNotifications(app, "owner")).map((n) => n.title)).toContain("有问题等你回答"));
  await answerAsk(app, q.id, { choice: 1, by: "owner" });
  expect(mode("group")).toBe("draft");
});

/** A handling that answered its asker (by itself or from the owner's click), and the reminder that told the owner. */
async function reminded(by: "auto" | "owner") {
  const r = await createRun(app, { userId: "owner", kind: "agent", title: "小王在私聊里找你", input: { mention: { channel: "lark", from: "m0", chatId: "oc_wang", chatName: "小王", chatKind: "p2p", topicId: null, messageIds: ["om_1"], lastMessageId: "om_1", senderId: "ou_wang", senderName: "小王", refs: [], reply: by === "auto" ? "auto" : "draft", what: "问灰度时间", urgency: "normal" } } });
  await setRunOutput(app, r.id, { mentionReply: { via: "group", by, at: new Date().toISOString(), messageId: "om_reply", chatId: "oc_three", where: "你、小王和机器人的群" } });
  const n = await notify(app, { userId: "owner", title: "小王问灰度时间", body: "12-08 开始。\n（已替你回复对方：你、小王和机器人的群）", runId: r.id });
  await setNotificationCard(app, n.id, `${n.id}_card`);
  await recordLarkSent(app, { messageId: `${n.id}_card`, purpose: "notification", bot: "main" });
  return n;
}
const dislike = (n: { id: string }) => onLarkReaction(app, "main", { message_id: `${n.id}_card`, reaction_type: { emoji_type: "THUMBSDOWN" }, operator_type: "user", user_id: { open_id: "ou_owner" } }, "created", () => "owner");

it("goes back to drafts at once when the owner dislikes a reminder of a reply sent by itself, without drawing an ignore rule from it", async () => {
  app.config.mentions.reply.lark.p2p = "auto";
  app.config.mentions.reply.promoteAfter = 2;
  await drafted("p2p", "sent", 30);
  await drafted("p2p", "sent", 20);
  const n = await reminded("auto");
  await dislike(n);
  await handleNegativeNotification(app, n.id);
  expect(mode("p2p")).toBe("draft");
  expect(loadConfig(app.home).mentions.reply.lark.p2p).toBe("draft");
  const told = (await listNotifications(app, "owner")).filter((x) => x.id !== n.id);
  expect(told).toHaveLength(1);
  expect(told[0]).toMatchObject({ title: "替你回复改回先给你看草稿", urgency: "later" });
  expect(told[0].body).toContain("你对替你回复 小王 的那条表示了不满意");
  expect(vi.mocked(askModel)).not.toHaveBeenCalled();
  expect(await listIgnoreRules(app, "owner")).toHaveLength(0);
  expect(await all(app.db, "select 1 from audit_events where action = 'mention-reply.demote'")).toHaveLength(1);
  // The count starts again: the earlier unchanged drafts no longer lead to the question.
  expect(await draftStreak(app, "owner", "lark", "p2p")).toBe(0);
  expect(await suggestReplyPromotion(app, "owner", "lark", "p2p")).toBeNull();
  // The same reaction delivered again changes nothing more.
  app.config.mentions.reply.lark.p2p = "auto";
  await dislike(n);
  await handleNegativeNotification(app, n.id);
  expect(mode("p2p")).toBe("auto");
});

it("treats a disliked reminder as before when the reply was the owner's own click", async () => {
  app.config.mentions.reply.lark.p2p = "auto";
  const n = await reminded("owner");
  await dislike(n);
  await handleNegativeNotification(app, n.id);
  expect(mode("p2p")).toBe("auto");
  expect(await listIgnoreRules(app, "owner")).toHaveLength(1);
});

/** A draft for this kind of chat turned down: on its card with a reason, or answered by the owner before it reached them. */
async function refused(kind: "p2p" | "group", how: "no-need" | "self" | "wrong" | "preempted", minutesAgo: number) {
  const n = ++seq;
  const chat = kind === "p2p" ? { chatId: "oc_wang", chatName: "小王", chatKind: kind, topicId: null } : { chatId: "oc_a", chatName: "项目 A 群", chatKind: kind, topicId: null };
  await noteAsk(app, "owner", `m${n}`, mentionChannel("lark"), chat, [msg(`om_${n}`, "灰度什么时候开始？")]);
  await noteHandling(app, `m${n}`, `h${n}`, "问灰度时间");
  await noteDraft(app, `h${n}`, "12-08 开始，先 5%");
  if (how === "preempted") await noteOwnerAnswered(app, `h${n}`, { text: "下周", atMs: Date.now() }, true);
  else await noteDecision(app, `h${n}`, "dropped", null, how, how === "wrong" ? "日期查错了" : null);
  await run(app.db, "update reply_samples set decided_at = ? where handle_run = ?", new Date(Date.now() - minutesAgo * 60_000).toISOString(), `h${n}`);
}

it("rests drafts for a kind of chat after five in a row answered by the owner or not needed; 结论不对 or a sent one breaks the count", async () => {
  app.config.mentions.reply.lark.group = "draft";
  await refused("group", "self", 90);
  await refused("group", "preempted", 80);
  await drafted("group", "sent", 70);
  await refused("group", "no-need", 60);
  await refused("group", "preempted", 50);
  // Another kind of chat counts apart.
  await refused("p2p", "self", 45);
  await refused("group", "wrong", 40);
  expect(await refusalStreak(app, "owner", "lark", "group")).toBe(0);
  await refused("group", "self", 30);
  await refused("group", "preempted", 20);
  expect(await refusalStreak(app, "owner", "lark", "group")).toBe(2);
  // What the card says: how far from resting.
  expect(await afterRefusal(app, "owner", "lark", "group")).toMatchObject({ rested: null, left: REST_AFTER - 2 });
  expect((await afterRefusal(app, "owner", "lark", "group")).line).toContain("已经连续 2 次没用上，再有 3 次就先停 7 天不拟");
  await refused("group", "no-need", 15);
  await refused("group", "self", 10);
  await refused("group", "preempted", 5);
  const r = await afterRefusal(app, "owner", "lark", "group");
  expect(r.rested).toBeTruthy();
  expect(r.line).toContain(`${REST_DAYS} 天内群里找你的消息不再拟回复，只提醒你`);
  expect(await replyRest(app, "owner", "lark", "group")).toMatchObject({ why: expect.stringContaining("最近 5 条") });
  expect(await replyRests(app, "owner")).toHaveProperty("group");
  expect(await replyRests(app, "owner")).not.toHaveProperty("p2p");
  expect(await one(app.db, "select 1 from audit_events where action = 'mention-reply.rest'")).toBeTruthy();
  // Said once: the next refusal only says it already rests.
  expect(await afterRefusal(app, "owner", "lark", "group")).toMatchObject({ rested: null });
  expect((await afterRefusal(app, "owner", "lark", "group")).line).toContain("已经先不拟回复了");
  // Only on drafts: off or auto do not rest.
  expect(await afterRefusal(app, "owner", "lark", "p2p")).toMatchObject({ line: "", rested: null });
});

it("a rest ends by itself after its days, or at once on 还是继续拟; either way the count starts again", async () => {
  app.config.mentions.reply.lark.group = "draft";
  for (let i = 0; i < 5; i++) await refused("group", "self", 50 - i);
  expect((await afterRefusal(app, "owner", "lark", "group")).rested).toBeTruthy();
  expect(await endReplyRest(app, "owner", "lark", "group")).toBe(true);
  expect(await replyRest(app, "owner", "lark", "group")).toBeNull();
  expect(await refusalStreak(app, "owner", "lark", "group")).toBe(0);
  expect(await endReplyRest(app, "owner", "lark", "group")).toBe(false);
  expect(await one(app.db, "select 1 from audit_events where action = 'mention-reply.rest-end'")).toBeTruthy();
  // Past its days: gone, and only refusals after its end count.
  // (Turned down after 还是继续拟: a moment later.)
  for (let i = 0; i < 5; i++) await refused("group", "self", -(i + 1) / 60);
  expect((await afterRefusal(app, "owner", "lark", "group")).rested).toBeTruthy();
  const until = new Date(Date.now() - 60_000).toISOString();
  await run(app.db, "update kv set value = json_set(value, '$.until', ?) where key = 'reply_rest:lark:group'", until);
  expect(await replyRest(app, "owner", "lark", "group")).toBeNull();
  expect((await one<{ value: string }>(app.db, "select value from kv where key = 'reply_streak_reset:lark:group'"))?.value).toBe(until);
});
