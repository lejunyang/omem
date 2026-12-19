import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { recordLarkSent } from "../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import { previewMentionClaims } from "../../../src/app/replay/mention-claims.ts";
import { larkMentionReplaySource, queueMention } from "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { recordInteraction } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { persistChatMessages, type LarkMessage } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { routeWatchedMessages } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { dbBackend, one, run, sqliteExec } from "../../../src/core/db.ts";
import { createUser, OWNER } from "../../../src/core/users.ts";
import { createAsk } from "../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { noteHandling } from "../../../src/kernel/runs/handling.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import type { AttentionClaim, AttentionKey } from "../../../src/kernel/channels/attention-evidence.ts";
import { attentionPrecheck } from "../../../src/loops/mentions/attention-claim.ts";
import { FOLLOW_WAIT_MS } from "../../../src/loops/mentions/handling.ts";
import { endJudging, markAddressed, recordFiring, saveRule, startJudging } from "../../../src/loops/rules/store.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const host = "ou_self";
const group = { id: "oc_group", name: "Synthetic group", kind: "group" } as const;
const t = Date.parse("2026-12-19T01:01:00Z");
const unproven = { action: "continue", reason: "unproven" };
const event = (id: string, text = "release alert"): LarkMessage => ({
  message_id: "om_" + id, chat_id: group.id, thread_id: "omt_" + id, msg_type: "text", content: text,
  create_time: String(t - 1000), sender: { id: "ou_sender", name: "Synthetic sender", sender_type: "user" }, mentions: [{ id: host }],
});

describe("B1 read-only replay of the real capture -> watch -> structured owner mention entry", () => {
  let app: ReturnType<typeof testApp>;
  const never = vi.fn(() => { throw new Error("No network in replay"); });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t);
    vi.stubGlobal("fetch", never);
    never.mockClear();
    app = testApp();
    testLarkConfig(app).ownerOpenId = host;
    testLarkConfig(app).appId = "cli_main";
  });
  afterEach(() => {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
    vi.useRealTimers();
    vi.unstubAllGlobals();
    expect(never).not.toHaveBeenCalled();
  });

  const watch = (pattern = "release", userId = OWNER, id = "ctx_test") =>
    saveContext(app, { id, userId, kind: "place", chats: [group.id], since: new Date(t - 60_000).toISOString(),
      knobs: { pattern, listen: "addressed", reply: "draft", backlog: "off", firstLook: false } });
  async function captured(messages: LarkMessage[]) {
    persistChatMessages(app, { chatId: group.id, name: group.name, spaceId: "personal", messages, owner: host });
    return routeWatchedMessages(app, group.id, group.name, messages.map(m => ({
      id: m.message_id, time: m.create_time, sender: m.sender!.name!, senderId: m.sender!.id,
      topicId: m.thread_id, text: String(m.content), mentions: [host],
    })), { ownerId: host });
  }
  function replay(messages: LarkMessage[], nowMs = t, waitStartedAtMs?: number) {
    // SQLite rejects accidental writes at the storage boundary. PG remains covered by the same host assertions.
    const sqlite = dbBackend(app.db) === "sqlite";
    if (sqlite) sqliteExec(app.db, "pragma query_only = on");
    try { return previewMentionClaims(app, larkMentionReplaySource(app, group, messages, host), { nowMs, waitStartedAtMs }); }
    finally { if (sqlite) sqliteExec(app.db, "pragma query_only = off"); }
  }
  const claimRun = (m: LarkMessage) => one<{ run_id: string | null }>(app.db, "select run_id from handled_messages where channel = 'lark' and message_id = ?", m.message_id)?.run_id;
  const state = () => Object.fromEntries([
    ["runs", one(app.db, "select count(*) n from runs")],
    ["notices", one(app.db, "select count(*) n from notifications")],
    ["claims", one(app.db, "select count(*) n from handled_messages")],
    ["sent", one(app.db, "select count(*) n from lark_sent")],
  ]);

  it("keeps a mixed explicit @ that the real watch filter rejected, with duplicate ingress IDs", async () => {
    watch();
    const signal = event("alert"), missed = event("question", "你好，能帮我看看这个问题吗？");
    expect(await captured([signal, missed])).toBe(1);
    expect(await captured([signal])).toBe(0); // capture and another delivery see the same external event
    expect(claimRun(missed)).toBeUndefined();
    expect(claimRun(signal)).toBeTruthy();
    const snapshot = state();
    const peopleOnly = { ...event("greeting"), mentions: [] };
    expect(replay([signal, missed, peopleOnly, { ...signal }, { ...event("future"), create_time: String(t + 1) }])).toEqual([
      { eventId: signal.message_id, legacyWatchSuppresses: true, precheck: { action: "wait", untilMs: t + FOLLOW_WAIT_MS } },
      { eventId: missed.message_id, legacyWatchSuppresses: true, precheck: unproven },
    ]);
    expect(state()).toEqual(snapshot);
    // This is still a shadow result. Existing production routing is unchanged.
    expect(queueMention(app, group, [missed], host)).toBeNull();
  });

  it("never rolls the wait forward; failed, paused, expired or revoked work cannot remain a holder", async () => {
    const c = watch();
    const m = event("lim");
    await captured([m]);
    const id = claimRun(m)!;
    expect(replay([m])[0].precheck).toMatchObject({ action: "wait" });
    expect(replay([m], t + 60_000, t - 60_000)[0].precheck).toEqual({ action: "wait", untilMs: t - 60_000 + FOLLOW_WAIT_MS });
    expect(replay([m], t + FOLLOW_WAIT_MS)[0].precheck).toEqual({ action: "continue", reason: "wait-expired" });
    expect(replay([{ ...m, thread_id: "omt_wrong" }])[0].precheck).toEqual(unproven);
    expect(replay([{ ...m, create_time: String(t - 500) }])[0].precheck).toEqual(unproven);
    expect(replay([{ ...m, deleted: true }])).toEqual([]);
    run(app.db, "update runs set scope='[]' where id=?", id);
    expect(replay([m])[0].precheck).toEqual(unproven);
    run(app.db, "update runs set scope=null, beneficiary_id='someone_else' where id=?", id);
    expect(replay([m])[0].precheck).toEqual(unproven);
    run(app.db, "update runs set beneficiary_id=? where id=?", OWNER, id);
    saveContext(app, { id: c.id, kind: c.kind, status: "paused" });
    expect(replay([m])[0].precheck).toEqual(unproven);
    saveContext(app, { id: c.id, kind: c.kind, status: "active", expiresAt: new Date(t).toISOString() });
    expect(replay([m])[0].precheck).toEqual(unproven);
    saveContext(app, { id: c.id, kind: c.kind, expiresAt: null });
    run(app.db, "update runs set status='failed' where id=?", id);
    expect(replay([m])[0].precheck).toEqual(unproven);
  });

  it("does not treat reservations, completed silent turns, other-member/joint turns or read-only watches as notice", async () => {
    const c = watch();
    const first = event("done"), another = event("else"), joint = event("joint"), read = event("read");
    await captured([first, another, joint, read]);
    const good = claimRun(first)!;
    run(app.db, "update runs set status='done' where id=?", good);
    expect(replay([first])[0].precheck).toEqual({ action: "continue", reason: "finished-without-receipt" });
    run(app.db, "update handled_messages set run_id=null where message_id=?", first.message_id);
    expect(replay([first])[0].precheck).toEqual(unproven);

    const member = createUser(app, { id: "member", name: "Synthetic member" });
    const foreign = watch("release", member.id, "ctx_other");
    run(app.db, "update handled_messages set rule=? where message_id=?", foreign.id, another.message_id);
    const triage = createRun(app, { userId: OWNER, kind: "listen-triage", title: "Synthetic joint intake", lane: "listen-triage:" + group.id, input: {} });
    run(app.db, "update handled_messages set run_id=? where message_id=?", triage.id, joint.message_id);
    run(app.db, "update handled_messages set rule=? where message_id=?", "read:" + c.id, read.message_id);
    expect(replay([another, joint, read]).map(x => x.precheck)).toEqual([unproven, unproven, unproven]);
  });

  it("requires the actual same-recipient private card receipt and leaves bot judgment/rules ahead", async () => {
    const c = watch();
    const m = event("card"), other = event("other_card");
    await captured([m, other]); // same watch batch, distinct effect key
    const id = claimRun(m)!;
    run(app.db, "update runs set status='done' where id=?", id);
    const payload = { contextId: c.id, chatId: group.id, runId: id, caseId: "demo_case", target: { replyTo: m.message_id } };
    const ask = createAsk(app, { userId: OWNER, conversationId: c.conversationId, runId: id, question: "Synthetic approval", context: { handler: "watch-draft", payload, notificationOnly: true } });
    const messageId = "om_ephemeral";
    const ci = recordInteraction(app, { messageId, chatId: group.id, conversationId: c.conversationId, runId: id, purpose: "ask", allowed: [host], bot: "main",
      payload: { ...payload, askId: ask.id, legacyPurpose: "watch-draft", ephemeral: 1 } });
    const noDelivery = { action: "continue", reason: "finished-without-receipt" };
    noteHandling(app, { event: m.message_id, actor: "watch", decision: "drafted", by: c.id, runId: id });
    expect(replay([m])[0].precheck).toEqual(noDelivery);
    recordLarkSent(app, { messageId, chatId: group.id, purpose: "card", bot: "main", runId: null, conversationId: null });
    run(app.db, "update card_interactions set allowed=? where id=?", JSON.stringify(["ou_other"]), ci);
    expect(replay([m])[0].precheck).toEqual(noDelivery);
    run(app.db, "update card_interactions set allowed=? where id=?", JSON.stringify([host]), ci);
    expect(replay([m, other]).map(x => x.precheck)).toEqual([{ action: "yield", receiptId: messageId }, noDelivery]);

    const key = "lark:" + m.message_id;
    startJudging(key);
    try { expect(replay([m])[0].precheck).toEqual({ action: "defer", reason: "rules-judging" }); }
    finally { endJudging(app, key); }
    const rule = saveRule(app, { name: "explicit first", description: "Synthetic owner mention rule", enabled: true,
      conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "notify" }] });
    recordFiring(app, { ruleId: rule.id, eventKey: key, summary: "Synthetic rule", judgedBy: "facts", reason: "fixed", results: [{ action: "notify", ok: true, detail: "" }] });
    expect(replay([m])[0].precheck).toEqual({ action: "defer", reason: "rule-claim" });
    markAddressed(app, "lark:" + other.message_id);
    expect(replay([other])[0].precheck).toEqual({ action: "defer", reason: "bot-addressed" });

    run(app.db, "update asks set status='cancelled' where id=?", ask.id);
    run(app.db, "delete from rule_firings where rule_id=?", rule.id);
    expect(replay([m])[0].precheck).toEqual(noDelivery);
  });
});

it("matches receipts on every part of the effect identity and rejects the future", () => {
  const key: AttentionKey = { channel: "generic", eventId: "event", chatId: "chat", topicId: "topic", occurredAtMs: 10, beneficiaryId: "person", effect: "private-attention" };
  const receipt = { key, runId: "run", messageId: "out", sentAtMs: 30 };
  const claim: AttentionClaim = { key, runId: "run", acceptedAtMs: 20, pending: false, receipt };
  const clock = { nowMs: 40, waitMs: 50 };
  expect(attentionPrecheck(key, claim, clock)).toEqual({ action: "yield", receiptId: "out" });
  for (const altered of [{ eventId: "other" }, { channel: "other" }, { chatId: "wrong" }, { topicId: null }, { occurredAtMs: 11 }, { beneficiaryId: "other" }]) {
    expect(attentionPrecheck(key, { ...claim, receipt: { ...receipt, key: { ...key, ...altered } } }, clock).action).toBe("continue");
  }
  for (const altered of [{ runId: "wrong" }, { sentAtMs: 19 }, { sentAtMs: 41 }, { messageId: "" }])
    expect(attentionPrecheck(key, { ...claim, receipt: { ...receipt, ...altered } }, clock).action).toBe("continue");
});
