import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import * as oneshot from "../../../../src/kernel/agent/backends/oneshot.ts";
import { approvalStreak, reportDone, rungOf, setRung } from "../../../../src/kernel/asks/approval-ladder.ts";
import { onLarkReaction, recordLarkSent } from "../../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import { handleCardAction } from "../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { recordInteraction } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { one, run } from "../../../../src/core/db.ts";
import { addNotificationSink, listNotifications, markPushed, notify, setNotificationCard } from "../../../../src/kernel/asks/notify.ts";
import { handleNegativeNotification } from "../../../../src/kernel/asks/notify-reactions.ts";
import { listIgnoreRules } from "../../../../src/kernel/asks/notify-lessons.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

// A spy on the loaded module, not a vi.mock factory: the factory loads the original module first, and what that
// load reaches (the channel modules' code, and through it the lesson path) would keep the unreplaced askModel.
const askModel = vi.spyOn(oneshot, "askModel");

let app: Awaited<ReturnType<typeof testApp>>;
const rule = "项目 A 群里没有点名本人、也没有期限的日常进度播报不再提醒";
beforeEach(async () => { app = await testApp(); vi.mocked(askModel).mockReset().mockResolvedValue(JSON.stringify({ rule })); });
afterEach(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
async function card(urgency: "normal" | "urgent" = "normal", userId = "owner") {
  const n = await notify(app, { title: "项目 A 的日常进展", body: "群里同步了今天的进度，没有要本人处理的事。", urgency, userId });
  await setNotificationCard(app, n.id, n.id + "_card");
  await recordLarkSent(app, { messageId: n.id + "_card", purpose: "notification", bot: "main" });
  return n;
}
async function react(messageId: string, who: "owner" | "member" | "guest" = "owner", kind: "created" | "deleted" = "created", emoji = "THUMBSDOWN") {
  return onLarkReaction(app, "main", { message_id: messageId, reaction_type: { emoji_type: emoji }, operator_type: "user", user_id: { open_id: `ou_${who}` } }, kind, () => who);
}
const notice = async (id: string) => (await listNotifications(app, "owner")).find((n) => n.id === id)!;

it("immediately demotes a disliked report, resets approvals, and tells the owner once even across repeated events", async () => {
  app.config.notify.learnFromReactions = false; // The safety fallback is independent of lesson learning.
  await setRung(app, "lark_write", "report");
  await run(app.db, "insert into asks(id,kind,question,status,tool,user_id,approved,created_at,answered_at) values('a','approval','写一行','answered','lark_write','owner',1,?,?)", new Date(Date.now() - 120_000).toISOString(), new Date(Date.now() - 60_000).toISOString());
  expect(await approvalStreak(app, "lark_write", "owner")).toBe(1);
  await reportDone(app, { userId: "owner", who: "助理" }, "lark_write", {}, { text: "写入一行", isError: false });
  const n = (await listNotifications(app, "owner"))[0];
  await setNotificationCard(app, n.id, "report-card");
  await react("report-card");
  expect(rungOf(app, "lark_write")).toBe("ask");
  expect(await approvalStreak(app, "lark_write", "owner")).toBe(0);
  expect((await listNotifications(app, "owner")).find((r) => r.id !== n.id)).toMatchObject({ urgency: "later", body: "你对「lark_write」做完后的汇报表示了不满意，这个工具改回每次先问你。在 设置 → 安全 可以改回去。" });
  await handleNegativeNotification(app, n.id);
  // After completed processing (and after the owner explicitly changes it back), a redelivery is inert.
  await setRung(app, "lark_write", "report");
  await react("report-card");
  await handleNegativeNotification(app, n.id);
  expect(rungOf(app, "lark_write")).toBe("report");
  expect(await listNotifications(app, "owner")).toHaveLength(2);
  expect(askModel).not.toHaveBeenCalled();
  expect(await listIgnoreRules(app, "owner")).toEqual([]);
});

it("uses the existing model path once for concurrent reactions, saves the rule, and tells the owner once", async () => {
  let finish!: (text: string) => void;
  vi.mocked(askModel).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const n = await card();
  const heard: string[] = [];
  const stop = addNotificationSink((r) => { heard.push(r.id); });
  try {
    await react(n.id + "_card");
    await vi.waitFor(() => expect(askModel).toHaveBeenCalledOnce());
    await react(n.id + "_card");
    const done = handleNegativeNotification(app, n.id);
    finish(JSON.stringify({ rule }));
    await done;
    expect(askModel).toHaveBeenCalledOnce();
    expect(vi.mocked(askModel).mock.calls[0][1]).toContain(n.body);
    expect(await listIgnoreRules(app, "owner")).toHaveLength(1);
    expect(await notice(n.id)).toMatchObject({ negativeHandledAt: expect.any(String), ignoreRule: { id: (await listIgnoreRules(app, "owner"))[0].id, rule } });
    expect((await listNotifications(app, "owner")).find((r) => r.id !== n.id)).toMatchObject({ urgency: "later", held: 1, body: `你对「${n.title}」这条提醒表示了不满意，以后这类不再提醒：${rule}。不对的话在通知页的忽略规则里删掉。` });
    expect(heard).toEqual([]); // The acknowledgement waits with other later notifications.
    await react(n.id + "_card");
    await handleNegativeNotification(app, n.id);
    expect(askModel).toHaveBeenCalledOnce();
    expect(await listNotifications(app, "owner")).toHaveLength(2);
  } finally { stop(); }
});

it("also finds a notification recorded only by pushed.messageId", async () => {
  const n = await notify(app, { userId: "owner", title: "项目 A 的进展" });
  await markPushed(app, n.id, "lark", "pushed-card");
  await react("pushed-card");
  await vi.waitFor(async () => expect((await notice(n.id)).ignoreRule?.rule).toBe(rule));
  expect(askModel).toHaveBeenCalledOnce();
});

it("records a one-off without a rule or an acknowledgement and never asks the model twice", async () => {
  vi.mocked(askModel).mockResolvedValue('{"rule":""}');
  const n = await card();
  await react(n.id + "_card");
  await vi.waitFor(async () => expect((await notice(n.id)).negativeHandledAt).toBeTruthy());
  await react(n.id + "_card");
  await handleNegativeNotification(app, n.id);
  expect((await notice(n.id)).ignoreRule).toBeNull();
  expect(askModel).toHaveBeenCalledOnce();
  expect(await listIgnoreRules(app, "owner")).toEqual([]);
  expect(await listNotifications(app, "owner")).toHaveLength(1);
});

it.each(["urgent", "off", "member", "guest", "positive", "deleted", "other-user"])("leaves %s notifications/reactions alone", async (reason) => {
  if (reason === "off") app.config.notify.learnFromReactions = false;
  const n = await card(reason === "urgent" ? "urgent" : "normal", reason === "other-user" ? "member" : "owner");
  await react(n.id + "_card", reason === "member" || reason === "guest" ? reason : "owner", reason === "deleted" ? "deleted" : "created", reason === "positive" ? "THUMBSUP" : "THUMBSDOWN");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(askModel).not.toHaveBeenCalled();
  expect(await listIgnoreRules(app, "owner")).toEqual([]);
  expect((await one<{ context: string }>(app.db, "select context from notifications where id = ?", n.id))?.context).not.toContain("negativeHandledAt");
  expect((await one<{ n: number }>(app.db, "select count(*) n from notifications"))?.n).toBe(1);
});

it("an explicit ignore and a later negative reaction share the same per-notification lesson", async () => {
  testLarkConfig(app).ownerOpenId = "ou_owner";
  const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "项目 A 进展" }, "agent");
  const n = await notify(app, { userId: "owner", title: "项目 A 今天的进展", entityId: item.id });
  const newer = await notify(app, { userId: "owner", title: "项目 A 明天的安排", entityId: item.id });
  await run(app.db, "update notifications set at = ? where id = ?", new Date(Date.now() + 1000).toISOString(), newer.id);
  await setNotificationCard(app, n.id, n.id + "_card");
  await recordInteraction(app, { messageId: n.id + "_card", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: ["ou_owner"], payload: { itemId: item.id, notificationId: n.id } });
  const clicked = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: n.id + "_card" }, action: { value: { action: `item:cancel:${item.id}` } } });
  expect(clicked.toast.type).toBe("success");
  await vi.waitFor(async () => expect((await notice(n.id)).ignoreRule?.rule).toBe(rule));
  expect((await notice(newer.id)).ignoreRule).toBeUndefined();
  await react(n.id + "_card");
  await handleNegativeNotification(app, n.id);
  expect(askModel).toHaveBeenCalledOnce();
  expect(await listIgnoreRules(app, "owner")).toHaveLength(1);
  expect(await listNotifications(app, "owner")).toHaveLength(2);
});
