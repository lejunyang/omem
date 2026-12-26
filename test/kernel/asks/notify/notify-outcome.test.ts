import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import * as oneshot from "../../../../src/kernel/agent/backends/oneshot.ts";
import { reportDone, rungOf, setRung } from "../../../../src/kernel/asks/approval-ladder.ts";
import { one, run } from "../../../../src/core/db.ts";
import { labelOutcomes, outcomeBreakdown, outcomeLine, outcomeStats } from "../../../../src/kernel/asks/notify-outcome.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { triageMaterial } from "../../../../src/loops/mentions/triage.ts";
import type { MentionChannel } from "../../../../src/loops/mentions/channel.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { queryPlan } from "../../../db-backends.ts";
import { listNotifications, setNotificationCard } from "../../../../src/kernel/asks/notify.ts";
import { handleNegativeNotification } from "../../../../src/kernel/asks/notify-reactions.ts";
import { listIgnoreRules } from "../../../../src/kernel/asks/notify-lessons.ts";

// A spy on the loaded module, not a vi.mock factory: the factory loads the original module first, and what that
// load reaches (the channel modules' code, and through it the lesson path) would keep the unreplaced askModel.
const askModel = vi.spyOn(oneshot, "askModel");

let app: Awaited<ReturnType<typeof testApp>>;
const old = () => new Date(Date.now() - 72 * 3600_000).toISOString();
const after = (at: string, hours = 1) => new Date(Date.parse(at) + hours * 3600_000).toISOString();
beforeEach(async () => { app = await testApp(); vi.mocked(askModel).mockReset().mockResolvedValue('{"rule":""}'); });
afterEach(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
async function n(id: string, context = {}, read = false, at = old(), user = "owner") {
  await run(app.db, "insert into notifications(id, at, title, body, user_id, context, read_at) values(?,?,?,'',?,?,?)", id, at, id, user, JSON.stringify(context), read ? after(at) : null);
  return at;
}
async function feedback(message: string, polarity: string, at: string, extra: { actor?: string; removed?: string } = {}) {
  await run(app.db, "insert into feedback(id,message_id,actor_id,actor_kind,emoji,polarity,at,removed_at) values(?,?,?,?,?,?,?,?)", `${message}-${polarity}-${extra.actor ?? 'owner'}`, message, "ou_test", extra.actor ?? "owner", "emoji", polarity, at, extra.removed ?? null);
}
const outcome = async (id: string) => (await one<{ outcome: string | null }>(app.db, "select outcome from notifications where id = ?", id))?.outcome;

it("negative wins over acted, known and read; removed and other people's reactions do not count", async () => {
  const at = await n("negative", { larkMessageId: "m1", quiet: "你已经在飞书上看过或处理了，没有再推" }, true);
  await feedback("m1", "negative", after(at, 30));
  await feedback("m1", "ack", after(at));
  await n("removed", { larkMessageId: "m2" });
  await feedback("m2", "negative", after(at), { removed: after(at, 2) });
  await feedback("m2", "positive", after(at), { actor: "guest" });
  await labelOutcomes(app);
  expect(await outcome("negative")).toBe("negative");
  expect(await outcome("removed")).toBe("unread");
  await handleNegativeNotification(app, "negative");
});

it("catches up a missed report reaction when labelling negative, once", async () => {
  await setRung(app, "lark_write", "report");
  await reportDone(app, { userId: "owner", who: "助理" }, "lark_write", {}, { text: "已更新", isError: false });
  const report = (await listNotifications(app, "owner"))[0];
  await setNotificationCard(app, report.id, "missed-report");
  await run(app.db, "update notifications set at = ? where id = ?", old(), report.id);
  await feedback("missed-report", "negative", after(old()));
  expect(await labelOutcomes(app)).toBe(1);
  expect(await outcome(report.id)).toBe("negative");
  expect(rungOf(app, "lark_write")).toBe("ask");
  await handleNegativeNotification(app, report.id);
  expect(await labelOutcomes(app)).toBe(0);
  expect(await listNotifications(app, "owner")).toHaveLength(2);
  expect(askModel).not.toHaveBeenCalled();
});

it("catches up a missed ordinary reaction through the shared lesson path, once", async () => {
  const rule = "项目 A 群内未点名本人且没有期限的日常进展不再提醒";
  vi.mocked(askModel).mockResolvedValue(JSON.stringify({ rule }));
  const at = await n("missed", { pushed: { channel: "lark", messageId: "missed-card" } });
  await feedback("missed-card", "negative", after(at));
  await labelOutcomes(app);
  await handleNegativeNotification(app, "missed");
  expect(await outcome("missed")).toBe("negative");
  expect(await listIgnoreRules(app, "owner")).toHaveLength(1);
  expect((await listNotifications(app, "owner")).find((r) => r.id === "missed")?.ignoreRule?.rule).toBe(rule);
  expect((await listNotifications(app, "owner")).find((r) => r.id !== "missed")?.urgency).toBe("later");
  expect(await labelOutcomes(app)).toBe(0);
  expect(askModel).toHaveBeenCalledOnce();
  expect(await listNotifications(app, "owner")).toHaveLength(2);
});

it.each(["positive", "ack"])("%s within 24 hours is acted and beats known/read", async (polarity) => {
  const at = await n("yes", { pushed: { channel: "lark", messageId: "m" }, quiet: "你已经在飞书上看过或处理了，没有再推" }, true);
  await feedback("m", polarity, after(at, 24));
  await labelOutcomes(app);
  expect(await outcome("yes")).toBe("acted");
});

it("owner card actions count, including SQLite datetime; other actors and late actions do not", async () => {
  const at = await n("clicked", { larkMessageId: "m" });
  await n("late", { larkMessageId: "late" }); await n("other", { larkMessageId: "other" });
  for (const [id, when, by] of [["m", after(at), "owner"], ["late", after(at, 25), "owner"], ["other", after(at), "ou_other"]])
    await run(app.db, "insert into card_interactions(id,message_id,purpose,created_at,handled_at,handled_by) values(?,?,'agent',?,?,?)", id, id, at, when.replace("T", " ").slice(0, 19), by);
  await labelOutcomes(app);
  expect(await outcome("clicked")).toBe("acted"); expect(await outcome("late")).toBe("unread"); expect(await outcome("other")).toBe("unread");
});

it("user item events and the owner's source-chat messages within 24 hours count", async () => {
  const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "核对退款" }, "agent");
  const at = await n("item", { entityId: item.id });
  await run(app.db, "insert into item_events(item_id,at,kind,text,actor) values(?,?,'note','已核对','user')", item.id, after(at));
  const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_team", title: "项目 A", text: "排期" });
  await n("chat", { sourceRefs: [`src:${source.id}#L1-L1`] });
  await run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values('own','oc_team','owner','已核对',?)", Date.parse(after(at)));
  await labelOutcomes(app);
  expect(await outcome("item")).toBe("acted"); expect(await outcome("chat")).toBe("acted");
});

it("signed automatic replies, late reactions, and agent item changes are not owner actions", async () => {
  testLarkConfig(app).commands.signature = "由助理代回";
  const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_signed", title: "项目 B", text: "排期" });
  const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "核对排期" }, "agent");
  const at = await n("automatic", { sourceRefs: [`src:${source.id}#L1`], larkMessageId: "late-ack", entityId: item.id });
  await run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values('signed','oc_signed','owner','已收到，由助理代回',?)", Date.parse(after(at)));
  await feedback("late-ack", "ack", after(at, 25));
  await run(app.db, "insert into item_events(item_id,at,kind,text,actor) values(?,?,'note','已查清','agent')", item.id, after(at));
  await labelOutcomes(app); expect(await outcome("automatic")).toBe("unread");
});

it("known beats read; ignore-rule quiet is not known; read and unread are separate", async () => {
  await n("known", { quiet: "你已经在飞书上看过或处理了，没有再推" }, true);
  await n("ignore", { quiet: "按你的免提醒规则没有推到飞书" });
  await n("read", {}, true); await n("unread"); await labelOutcomes(app);
  expect(await seqMap(["known", "ignore", "read", "unread"], outcome)).toEqual(["known", "unread", "read", "unread"]);
});

it("waits 48 hours, skips silent/replaced/bundle lists and non-owner; bounded and idempotent", async () => {
  await n("fresh", {}, false, new Date().toISOString()); await n("silent", { urgency: "silent" }); await n("replaced", { replacedBy: "next" });
  await n("list", { bundle: ["a"] }); await n("member", {}, false, old(), "other");
  await n("bundled", { pushed: { channel: "bundle" } }); await n("remaining");
  expect(await labelOutcomes(app, { limit: 1 })).toBe(1);
  expect(await labelOutcomes(app)).toBe(1); expect(await labelOutcomes(app)).toBe(0);
  expect(await outcome("bundled")).toBe("bundled");
  expect(await seqMap(["fresh", "silent", "replaced", "list", "member"], outcome)).toEqual([null, null, null, null, null]);
});

it("stats filter by run kind and cited chat; breakdown includes titles and only top 20 chats", async () => {
  const at = old();
  await run(app.db, "insert into runs(id,kind,status,title,created_at) values('r','heartbeat','done','巡检',?)", at);
  const s = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_team", title: "项目 A", text: "排期" });
  await n("h", { runId: "r", sourceRefs: [`src:${s.id}#L1`, `src:${s.id}#L2`] }, true);
  await n("host"); await labelOutcomes(app);
  expect(await outcomeStats(app, { userId: "owner", sender: "heartbeat" })).toMatchObject({ sent: 1, read: 1, unread: 0 });
  expect(await outcomeStats(app, { userId: "owner", sourceId: s.id })).toMatchObject({ sent: 1, read: 1 });
  expect(await outcomeStats(app, { userId: "owner", sender: "host" })).toMatchObject({ sent: 1, unread: 1 });
  expect((await outcomeStats(app, { userId: "owner", days: 1 })).sent).toBe(0);
  expect((await outcomeBreakdown(app, "owner")).sources[0]).toMatchObject({ title: "项目 A", sourceId: s.id, sent: 1 });
  for (let i = 0; i < 22; i++) {
    const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: `lark:oc_${i}`, title: `会话 ${i}`, text: "材料" });
    await n(`n${i}`, { sourceRefs: [`src:${source.id}#L1`] });
  }
  await labelOutcomes(app); expect((await outcomeBreakdown(app, "owner")).sources).toHaveLength(20);
});

it("outcomeLine stays empty below five; otherwise gives the six counts", () => {
  const stats = { sent: 4, acted: 1, known: 1, read: 1, unread: 1, negative: 1 };
  expect(outcomeLine(stats)).toBe("");
  expect(outcomeLine({ ...stats, sent: 5 })).toBe("近 30 天发了 5 条：本人处理了 1 条，本人先一步已经知道 1 条，只看了 1 条，没看 1 条，表示过反感 1 条");
});

it("large-table evidence lookups use indexes", async () => {
  for (const [sql, params] of [
    ["select id, title, uri, meta from sources where id = ? and kind = 'chat'", ["s"]],
    ["select 1 from lark_messages where chat_id = ? and create_ms >= ? and create_ms <= ? and sender_kind = 'owner' and msg_type in ('text','post') and trim(content) != '' and (? = '' or instr(content, ?) = 0) limit 1", ["oc_team", 0, Date.now(), "签名", "签名"]],
    ["select 1 from item_events where item_id = ? and actor = 'user' and at >= ? and at <= ? limit 1", ["i", "", "z"]],
    ["select id, at, read_at, context from notifications indexed by notifications_outcome_pending where outcome is null and at < ? and user_id = 'owner' and coalesce(json_extract(context, '$.urgency'), '') != 'silent' and json_extract(context, '$.replacedBy') is null and json_extract(context, '$.bundle') is null order by at limit ?", [old(), 300]],
  ] as const) {
    const plan = await queryPlan(app.db, sql, [...params]);
    if (plan.sqlite !== null) { expect(plan.sqlite).toMatch(/SEARCH .*USING .*INDEX/); expect(plan.sqlite).not.toMatch(/SCAN (sources|lark_messages|item_events|notifications)\b/); }
    else if (plan.mysql) expect(plan.mysql.some(r => r.possible_keys || r.Extra?.includes("const")), sql).toBe(true);
    else { expect(plan.postgres, sql).toMatch(/Index Cond: /); expect(plan.postgres, sql).not.toMatch(/Seq Scan on (sources|lark_messages|item_events|notifications)\b/); }
  }
});

it("mention triage receives this chat's reaction sentence only from five labelled notifications", async () => {
  const channel: MentionChannel = { id: "test", label: "测试渠道", messages: () => [], inChat: () => true, spaceOf: () => "personal", ownerSeen: async () => false, takenElsewhere: () => false, ruleKey: (id) => id, talkAround: () => "", senderLine: (_app, _user, m) => m.sender, handedLines: () => [], ownerConversation: () => null, readHint: "" };
  const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_triage", title: "项目 A", text: "退款核对" });
  const input = { chatId: "oc_triage", chatName: "项目 A", chatKind: "group" as const, topicId: null, spaceId: "personal", messages: [{ id: "m", sender: "小王", senderId: null, atMs: Date.now(), text: "退款核对", topicId: null, quoted: null, sourceId: source.id, ref: `src:${source.id}#L1` }] };
  for (let i = 0; i < 4; i++) await n(`triage${i}`, { sourceRefs: [`src:${source.id}#L1`] });
  await labelOutcomes(app);
  expect((await triageMaterial(app, "owner", channel, input))["本人对这个会话里以往提醒的反应"]).toBeUndefined();
  await n("triage4", { sourceRefs: [`src:${source.id}#L1`] }); await labelOutcomes(app);
  expect((await triageMaterial(app, "owner", channel, input))["本人对这个会话里以往提醒的反应"]).toContain("近 30 天发了 5 条");
});
