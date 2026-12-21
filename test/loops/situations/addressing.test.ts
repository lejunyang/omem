import { describe, expect, it } from "vitest";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { botRuleMessage } from "../../../src/adapters/channels/lark/bot/rule-events.ts";
import { capturedRuleMessage } from "../../../src/adapters/channels/lark/lark-personal.ts";
import { expireDuplicateDrafts } from "../../../src/adapters/channels/lark/cards/situation-drafts.ts";
import { getInteraction, recordInteraction } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { dispatchRuleEvent, eventFromRow, replyCandidates } from "../../../src/loops/rules/engine.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { leaveToOthers, otherTarget } from "../../../src/loops/situations/addressing.ts";
import { listSituations, routeSituation } from "../../../src/loops/situations/instances.ts";
import { saveSituation, situationRuleId } from "../../../src/loops/situations/settings.ts";

const chat = { id: "oc_demo", name: "项目 A", kind: "group" } as const;
async function setup() {
  const app = testApp();
  testLarkConfig(app).appId = "cli_test";
  testLarkConfig(app).ownerOpenId = "ou_self";
  const { context: c } = await saveSituation(app, "owner", {
    name: "核对进度", note: "看看问题进展", knobs: { reply: "draft", instanceKey: "chat", firstLook: true, probes: ["项目进度"], windowMinutes: 30 },
    rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "进度" } },
  });
  const at = Date.now();
  const signal = (id: string, mentions: string[] = [], extra: Partial<RuleEvent["message"]> = {}): RuleEvent => ({
    key: "lark:" + id, via: "bot", bot: "main", at: new Date(at).toISOString(), kind: "message", chat,
    sender: { kind: "user", id: "ou_asker", name: "小王" },
    message: { id, type: "text", text: "进度如何", topicId: "topic", mentions, mentionsBot: false, mentionsOwner: mentions.includes("ou_self"), ...extra },
  });
  const rounds = () => listSituations(app, "owner", { contextId: c.id });
  return { app, c, at, signal, rounds, route: (e: RuleEvent) => routeSituation(app, c, e, situationRuleId(c.id)) };
}

describe("按群跟进先看问题在找谁", () => {
  it("机器人、采集和重放保留具体收件人，点名找别人和同话题的后续不占回复、不建跟进、不跑预查", async () => {
    const { app, c, at, signal, rounds } = await setup();
    const first = botRuleMessage(app, "main", { chatId: chat.id, chatType: "group", messageId: "om_first", senderId: "ou_asker",
      senderName: "小王", text: "进度如何", mentionsBot: false, mentions: ["ou_other"], topicId: "topic", createTime: String(at) }, chat.name, "ou_self");
    const captured = await capturedRuleMessage(app, chat, { message_id: "om_capture", msg_type: "text", content: "进度如何",
      sender: { id: "ou_asker", name: "小王" }, create_time: String(at), mentions: [{ id: { open_id: "ou_other" } }], thread_id: "topic" }, "ou_self");
    const historic = eventFromRow(app, { message_id: "om_replay", chat_id: chat.id, msg_type: "text", sender_name: "小王", sender_id: "ou_asker",
      sender_kind: "user", content: "进度如何", create_ms: at, mentions: '[{"id":"ou_other"}]', thread_id: "topic" }, "ou_self");
    for (const e of [first, captured, historic]) {
      expect(e.message?.mentions).toEqual(["ou_other"]);
      expect(await replyCandidates(app, e)).not.toHaveProperty("situation");
      await dispatchRuleEvent(app, e);
    }
    expect(one(app.db, "select instance_id from situation_seen where context_id=? and key='lark:om_first'", c.id)).toEqual({ instance_id: null });
    await dispatchRuleEvent(app, signal("om_follow"));
    expect(rounds()).toEqual([]);
    expect(all(app.db, "select kind from runs where kind in ('first-look','ask')")).toEqual([]);
    expect(all(app.db, "select id from items")).toEqual([]);
    await dispatchRuleEvent(app, signal("om_own", ["ou_self", "ou_other"]));
    expect(rounds()).toHaveLength(1);
    expect(leaveToOthers(app, c, signal("om_back"))).toBe(false);
    expect(all(app.db, "select id from runs where kind='first-look'")).toHaveLength(1);
  });

  it("只让开对应话题或引用链，明确接手、过期和其他规则都独立", async () => {
    const { app, at, c, signal, route } = await setup();
    const first = signal("om_first", ["ou_other"]);
    expect((await route(first)).yielded).toBe(true);
    const outside = signal("om_outside", [], { topicId: null });
    expect(leaveToOthers(app, c, outside)).toBe(false);
    expect(leaveToOthers(app, c, signal("om_new", [], { topicId: "new" }))).toBe(false);
    expect(leaveToOthers(app, c, signal("om_later"))).toBe(true);
    expect(leaveToOthers(app, c, { ...signal("om_new"), at: new Date(at + 31 * 60_000).toISOString() })).toBe(false);
    expect(leaveToOthers(app, c, { ...signal("om_new"), sender: { kind: "owner", name: "小林" } })).toBe(false);
    expect(leaveToOthers(app, c, signal("om_direct", ["ou_other"], { mentionsBot: true }))).toBe(false);
    expect(leaveToOthers(app, c, signal("om_all", ["all"], { topicId: "new" }))).toBe(false);
    expect(leaveToOthers(app, c, { ...first, sender: { kind: "bot", name: "告警" } })).toBe(false);
    expect(leaveToOthers(app, c, { ...first, chat: { ...chat, kind: "p2p" } })).toBe(false);
    for (const override of [{ firstLook: false, reply: "none" as const }, { instanceKey: undefined }, { othersAsks: "handle" as const }, { forMember: "lin" }])
      expect(leaveToOthers(app, { ...c, knobs: { ...c.knobs, ...override } }, first)).toBe(false);
    expect((await route(signal("om_root", ["ou_other"], { topicId: null }))).yielded).toBe(true);
    expect((await route(signal("om_child", [], { parentId: "om_root", topicId: null }))).yielded).toBe(true);
    expect(leaveToOthers(app, c, signal("om_third", [], { parentId: "om_child", topicId: null }))).toBe(true);
  });

  it("原问题先到、话题号后到，不带 @ 的跟帖沿用原窗口；本人接手后再引用根消息也不让开", async () => {
    const { app, at, c, signal, rounds, route } = await setup();
    await route(signal("om_late", ["ou_other"], { topicId: null }));
    const later = (id: string, minutes: number, rootId?: string) =>
      ({ ...signal(id, [], { rootId }), at: new Date(at + minutes * 60_000).toISOString() });
    await route(later("om_reply", 5, "om_late"));
    await route(later("om_also", 20));
    expect(rounds()).toEqual([]);
    expect(leaveToOthers(app, c, later("om_expired", 31))).toBe(false);
    await route({ ...signal("om_took", ["ou_self"], { rootId: "om_late" }), at: later("om_took", 21).at });
    expect(leaveToOthers(app, c, later("om_followup", 22, "om_late"))).toBe(false);
    expect(rounds()).toHaveLength(1);
  });

  it("采集后来补齐了话题号，缺根消息的跟帖也能找到被点名的原问题", async () => {
    const { app, at, c, signal, route } = await setup();
    await route(signal("om_late", ["ou_other"], { topicId: null }));
    run(app.db, "insert into lark_messages(message_id,chat_id,thread_id,create_ms) values(?,?,?,?)", "om_late", chat.id, "topic", at);
    expect(leaveToOthers(app, c, signal("om_again"))).toBe(true);
    expect(leaveToOthers(app, c, signal("om_else", [], { topicId: "new" }))).toBe(false);
  });

  it("已绑定群后来找别人的消息不并入，旧版本留下的无关草稿在启动时失效", async () => {
    const { app, c, at, signal, rounds, route } = await setup();
    await route(signal("om_own", ["ou_self"]));
    const [i] = rounds();
    const count = () => all(app.db, "select id from messages where conversation_id=?", i.conversationId).length;
    const before = count();
    const other = signal("om_later", ["ou_other"]);
    expect(await replyCandidates(app, other)).not.toHaveProperty("situation");
    await route(other);
    await route(signal("om_continued"));
    expect(count()).toBe(before);
    for (const [id, who] of [["om_legacy", "ou_other"], ["om_ok", "ou_self"]]) {
      run(app.db, "insert into lark_messages(message_id,chat_id,mentions,create_ms) values(?,?,?,?)", id, chat.id, JSON.stringify([{ id: who }]), at);
      expect(otherTarget(app, c.id, chat.id, id)).toBe(id === "om_legacy");
      const card = recordInteraction(app, { messageId: "om_card_" + id, chatId: null, conversationId: i.conversationId, runId: null, purpose: "draft",
        allowed: ["ou_self"], payload: { target: { replyTo: id }, situationChat: chat.id, content: { text: "核对进度" } } });
      expireDuplicateDrafts(app);
      expect(getInteraction(app, card)?.status).toBe(id === "om_legacy" ? "expired" : "open");
    }
  });
});
